const express = require('express');
const router = express.Router();
const userRepo = require('../postgres');
const aiService = require('../services/aiService');
const vectorStore = require('../services/vectorStore');
const metrics = require('../metrics');
const { authenticateToken } = require('../middleware/auth');
const { isRetryableAiError } = require('../utils/aiErrors');
const {
  parseLastPrayedQuestion,
  findPersonForName,
  newestPrayer,
  lastPrayedAnswer,
  parsePrayedForName,
  isUnknownName,
  notOnListAnswer,
} = require('../utils/lastPrayed');

// All routes require authentication
router.use(authenticateToken);

/**
 * One retry when OpenAI is busy or slow (e.g. right after a prayer request is saved, when its
 * background processing is making several OpenAI calls). Only retried while there is time left
 * for a second attempt inside the app's 90-second request timeout. Exposed for tests.
 */
const retrySettings = {
  delayMs: 1500,
  retryIfStartedWithinMs: 45000,
};

const MESSAGES = {
  busy:
    'ToHim is busy right now (this can happen just after you save a prayer request). ' +
    'Please try again in a few seconds.',
  failed: "Something went wrong while answering your question. Please try again.",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * "When did I last pray for Katie?" from the database (newest request or journal reflection).
 * Returns null, so the AI path answers instead, unless the question matches the strict pattern
 * and the name points at exactly one of the user's people.
 */
async function answerLastPrayed({ userId, query, timeZone }) {
  const name = parseLastPrayedQuestion(query);
  if (!name) return null;
  try {
    const person = findPersonForName(await userRepo.getAllPersons(userId), name);
    if (!person) return null;
    const [sessions, reflections] = await Promise.all([
      userRepo.getSessionsByPerson(userId, person.id),
      userRepo.getReflectionsForPerson(userId, person.id),
    ]);
    const newest = newestPrayer({ sessions, reflections, timeZone });
    return {
      path: 'last-prayed',
      answer: lastPrayedAnswer(person.full_name, newest),
      personId: person.id,
      personName: person.full_name,
    };
  } catch (error) {
    console.warn('[Queries] Last-prayed lookup failed; using the AI path:', error.message);
    return null;
  }
}

/**
 * "When did I pray for Jack?" when no person or group on the user's list matches Jack: a clear
 * "not on your prayer list" answer, without an OpenAI call. Returns null (so the AI path answers)
 * for anything that isn't a plain name, or that shares a word with a saved person or group.
 */
async function answerUnknownPerson({ userId, query }) {
  const name = parsePrayedForName(query);
  if (!name) return null;
  try {
    const [persons, groups] = await Promise.all([
      userRepo.getAllPersons(userId),
      userRepo.getAllGroups(userId),
    ]);
    if (!isUnknownName(name, persons, groups)) return null;
    return { path: 'unknown-person', answer: notOnListAnswer(name), personId: null, personName: null };
  } catch (error) {
    console.warn('[Queries] Unknown-person check failed; using the AI path:', error.message);
    return null;
  }
}

/** Answer a question: last-prayed lookup, group, vector search, then the legacy full-data path. */
async function answerQuestion({ userId, query, personId, timeZone }) {
  const lastPrayed = await answerLastPrayed({ userId, query, timeZone });
  if (lastPrayed) return lastPrayed;

  if (!personId) {
    const unknownPerson = await answerUnknownPerson({ userId, query });
    if (unknownPerson) return unknownPerson;
  }

  // GROUP QUERY: verify full member list from DB, then get enriched info for each person
  try {
    const lowerQuery = query.toLowerCase();
    const mentionsGroupWord = /\b(group|groups|mentors?|family|families|friends?|coworkers?|colleagues?|classmates?)\b/.test(lowerQuery);

    if (mentionsGroupWord) {
      const groups = await userRepo.getAllGroups(userId);
      let matchedGroup = null;

      for (const g of groups) {
        const nameLower = g.name.toLowerCase();
        if (lowerQuery.includes(nameLower)) {
          matchedGroup = g;
          break;
        }
      }

      if (matchedGroup) {
        const members = await userRepo.getPersonsInGroup(userId, matchedGroup.id);

        if (!members || members.length === 0) {
          return {
            path: 'group-empty',
            answer: `You don't have anyone in your ${matchedGroup.name} group yet. Add people to this group from their profile to see them here.`,
            personId: null,
            personName: null,
          };
        }

        // Batch load full data (sessions, metadata) for all members in 3 queries
        const personIds = members.map((m) => m.id);
        const membersWithData = await userRepo.getAllPersonDataForPersonIds(userId, personIds);

        const answer = await aiService.answerQueryAboutGroupMembers(
          query,
          matchedGroup.name,
          membersWithData
        );

        return { path: 'group', answer, personId: null, personName: null };
      }
    }
  } catch (groupError) {
    // Busy/slow AI: let the route retry. Anything else: fall through to the normal flow.
    if (isRetryableAiError(groupError)) throw groupError;
    console.warn('[Queries] Error handling group query:', groupError.message);
  }

  const useVector = vectorStore.isEnabled();

  // Minimum matches to use vector path; otherwise fall back to legacy (e.g. new account with no backfill)
  const MIN_VECTOR_MATCHES = 1;

  if (useVector) {
    console.log('[Queries] Using vector search path for query');
    try {
      const searchOptions = {};
      if (personId) {
        searchOptions.personId = personId;
      }

      const matches = await vectorStore.search(userId, query, {
        ...searchOptions,
        topK: 20,
      });
      console.log('[Queries] Vector search matches:', matches.length, 'for userId:', userId);
      const missingText = matches.filter(
        (m) => !String(m.metadata?.text || m.metadata?.chunk_text || '').trim()
      ).length;
      if (missingText > 0) {
        console.log(
          '[Queries] Matches without stored chunk text (hydrating from DB):',
          missingText,
          '/',
          matches.length
        );
      }

      if (matches.length >= MIN_VECTOR_MATCHES) {
        const answer = await aiService.answerQueryFromChunks(query, matches, userId);

        // Try to infer primary person from top match metadata
        let primaryPersonId = personId || null;
        if (!primaryPersonId) {
          const firstWithPerson = matches.find(
            (m) => m.metadata && m.metadata.personId
          );
          if (firstWithPerson) {
            primaryPersonId = firstWithPerson.metadata.personId;
          }
        }

        let personName = null;
        if (primaryPersonId) {
          try {
            const person = await userRepo.getPersonById(userId, primaryPersonId);
            personName = person?.full_name || null;
          } catch (personErr) {
            console.warn('[Queries] Failed to load person for vector result:', personErr.message);
          }
        }

        return { path: 'vector', answer, personId: primaryPersonId || null, personName };
      }

      // No or too few matches: this user likely has no vectors (e.g. different account / not backfilled)
      console.log('[Queries] Vector search returned no/few matches, using legacy path for userId:', userId);
    } catch (vectorError) {
      // Busy/slow AI: retry the question rather than running the heavier legacy path into the
      // same rate limit. Other search failures (e.g. Pinecone down) still fall back to legacy.
      if (isRetryableAiError(vectorError)) throw vectorError;
      console.error('[Queries] Vector search path failed, falling back to legacy path:', vectorError.message);
    }
  }

  // Legacy path: load full person data and let answerQuery build context
  let personData = null;
  let allPeopleData = null;

  if (personId) {
    console.log('[Queries] [Legacy] Person ID provided:', personId);
    personData = await userRepo.getAllPersonData(userId, Number(personId));
  } else {
    console.log('[Queries] [Legacy] No person ID, searching across all people...');
    const allPersons = await userRepo.getAllPersons(userId);

    allPeopleData = [];
    for (const person of allPersons) {
      // eslint-disable-next-line no-await-in-loop
      const data = await userRepo.getAllPersonData(userId, person.id);
      allPeopleData.push({ ...data, userId });
    }

    const matchedPerson = await aiService.findPersonFromQuery(query, allPersons, allPeopleData);

    if (matchedPerson) {
      console.log('[Queries] [Legacy] Matched person:', matchedPerson.full_name);
      personData = await userRepo.getAllPersonData(userId, matchedPerson.id);
      personData.userId = userId;
    } else {
      console.log('[Queries] [Legacy] No specific person matched, searching across all data');
    }
  }

  const answer = await aiService.answerQuery(query, personData, allPeopleData, userId);

  return {
    path: 'legacy',
    answer,
    personId: personData?.person?.id || null,
    personName: personData?.person?.full_name || null,
  };
}

// Answer a query
router.post('/', async (req, res) => {
  // Capture start time so we can compute latency in both success and error cases
  const startTime = Date.now();

  try {
    console.log('[Queries] POST /api/queries - Request received');

    const { query, personId } = req.body;

    if (!query) {
      metrics.recordQueryLatency(Date.now() - startTime, {
        success: false,
        path: 'validation',
        reason: 'missing_query',
      });
      return res.status(400).json({ error: 'Query is required' });
    }

    const userId = req.user.id;
    // Sent by the app (like sessions); older builds don't, and dates use the server's zone.
    const timeZone = typeof req.body.clientTimeZone === 'string' ? req.body.clientTimeZone : null;

    let result;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await answerQuestion({ userId, query, personId, timeZone });
        break;
      } catch (error) {
        const canRetry =
          attempts === 1 &&
          isRetryableAiError(error) &&
          Date.now() - startTime < retrySettings.retryIfStartedWithinMs;
        if (!canRetry) throw error;
        console.warn('[Queries] AI busy or slow; retrying once:', error.message);
        // eslint-disable-next-line no-await-in-loop
        await sleep(retrySettings.delayMs);
      }
    }

    metrics.recordQueryLatency(Date.now() - startTime, {
      success: true,
      path: result.path,
      attempts,
    });

    res.json({
      answer: result.answer,
      personId: result.personId,
      personName: result.personName,
    });
  } catch (error) {
    console.error('[Queries] Error processing query:', error.message || error);
    console.error('[Queries] Error stack:', error.stack);
    const busy = isRetryableAiError(error);

    // Record failed query latency using the captured startTime
    metrics.recordQueryLatency(Date.now() - startTime, {
      success: false,
      path: 'error',
      errorType: error.message || 'unknown',
    });

    // `error` is what the app shows; `details` stays for debugging in logs and dev tools.
    res.status(busy ? 503 : 500).json({
      error: busy ? MESSAGES.busy : MESSAGES.failed,
      code: busy ? 'ai_busy' : 'query_failed',
      details: error.message || 'Unknown error occurred',
    });
  }
});

module.exports = router;
module.exports.retrySettings = retrySettings;
