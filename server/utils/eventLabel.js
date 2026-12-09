/**
 * A short label for what is happening on a prayer request's date ("Exam", "Job interview",
 * "Mom's surgery"), shown next to the person's name on Home's Today/Tomorrow card.
 *
 * The server asks the model for a label first; this is the rule-based fallback, and the mobile
 * app keeps an identical copy (mobile/utils/eventLabel.js) for events saved before labels existed.
 * Change both copies together; server/tests/eventLabel.sync.test.js fails if their logic differs.
 */

const EVENT_WORDS = [
  'job interview', 'interview', 'final exam', 'final exams', 'midterm', 'midterms', 'exam', 'exams',
  'test', 'quiz', 'finals', 'surgery', 'operation', 'procedure', 'biopsy', 'scan', 'mri',
  'chemo', 'chemotherapy', 'treatment', 'therapy', 'appointment', 'checkup', 'check-up',
  'results', 'diagnosis', 'presentation', 'speech', 'recital', 'concert', 'performance',
  'audition', 'tryout', 'tryouts', 'game', 'match', 'tournament', 'race', 'competition',
  'flight', 'trip', 'move', 'moves', 'moving', 'wedding', 'funeral', 'memorial', 'birthday', 'anniversary',
  'graduation', 'ceremony', 'baptism', 'retreat', 'conference', 'meeting', 'deadline',
  'court date', 'hearing', 'trial', 'deployment', 'defense', 'first day', 'last day',
  'shift', 'visit', 'party', 'service', 'due date', 'delivery',
];

// Words that can sit in front of an event word without adding meaning ("an exam", "her exam").
const FILLER = new Set([
  'a', 'an', 'the', 'her', 'his', 'their', 'my', 'our', 'your', 'its', 'this', 'that', 'big',
  'has', 'have', 'had', 'is', 'for', 'of', 'to', 'on', 'at', 'with', 'about', 'upcoming', 'next',
  'she', 'he', 'they', 'i', 'we', 'before', 'after', 'during', 'until', 'got', 'gets', 'starts',
]);

// Relatives whose possessive changes the meaning ("Mom's surgery" is not Ella's surgery).
const RELATIVES = new Set([
  "mom's", "dad's", "mother's", "father's", "sister's", "brother's", "grandma's", "grandpa's",
  "grandmother's", "grandfather's", "aunt's", "uncle's", "cousin's", "son's", "daughter's",
  "husband's", "wife's", "friend's", "boss's", "baby's",
]);

const MAX_WORDS = 4;
const MAX_CHARS = 32;

const capitalize = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Drop date words and the person's own name; the card already shows both. */
function stripNoise(text, personName) {
  let out = String(text || '').replace(/[“”"]/g, '').trim();
  const names = String(personName || '').split(/\s+/).filter((n) => n.length > 1);
  for (const name of names) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(name)}(?:'s|’s)?\\b`, 'gi'), '');
  }
  out = out
    .replace(/\b(today|tonight|tomorrow|this (morning|afternoon|evening|week|weekend)|next week|on (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;—-]+|[\s,.:;—-]+$/g, '')
    .trim();
  return out;
}

/** Keep a label only if it is short and reads as a label, not a sentence. */
function cleanLabel(raw, personName) {
  const text = stripNoise(raw, personName).replace(/[.!?]+$/, '').trim();
  if (!text) return null;
  const words = text.split(/\s+/);
  if (words.length > MAX_WORDS || text.length > MAX_CHARS) return null;
  if (/^(i|i'm|i am|praying|pray|please)\b/i.test(text)) return null;
  return capitalize(text);
}

/**
 * Where the date phrase sits in the text, as [start, end) ranges. "Friday" does not count inside
 * "last Friday" (a different, past day) unless the phrase itself starts with "last".
 */
function findDatePhrase(source, datePhrase) {
  const phrase = String(datePhrase || '').replace(/’/g, "'").trim();
  if (!phrase) return [];
  const re = new RegExp(`\\b${escapeRegExp(phrase)}\\b`, 'gi');
  const spans = [];
  let m;
  while ((m = re.exec(source)) !== null) {
    if (!/^last\b/i.test(phrase) && /\blast\s+$/i.test(source.slice(0, m.index))) continue;
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/** Characters between two [start, end) ranges (0 if they touch or overlap). */
const gapBetween = ([s1, e1], [s2, e2]) => Math.max(0, s2 - e1, s1 - e2);

/**
 * Find a known event word in free text and return it as a label, keeping one meaningful word in
 * front of it ("chemistry exam", "Mom's surgery") but not filler ("has an exam" -> "Exam").
 * With a date phrase, the event word nearest that phrase wins, so "surgery last Friday and a
 * checkup Friday" labels the Friday event "Checkup". Without one, the first event word wins.
 */
function labelFromText(text, personName, datePhrase) {
  const source = String(text || '').replace(/’/g, "'");
  if (!source.trim()) return null;
  const anchors = findDatePhrase(source, datePhrase);
  const distance = (span) => (anchors.length ? Math.min(...anchors.map((a) => gapBetween(span, a))) : 0);
  let best = null;
  for (const word of EVENT_WORDS) {
    const re = new RegExp(`\\b${escapeRegExp(word)}\\b`, 'gi');
    let m;
    while ((m = re.exec(source)) !== null) {
      const candidate = { index: m.index, word: m[0], distance: distance([m.index, m.index + m[0].length]) };
      if (
        best === null ||
        candidate.distance < best.distance ||
        (candidate.distance === best.distance &&
          (candidate.index < best.index ||
            (candidate.index === best.index && candidate.word.length > best.word.length)))
      ) {
        best = candidate;
      }
      if (!anchors.length) break; // no date phrase: only the first occurrence of each word matters
    }
  }
  if (!best) return null;
  const before = source.slice(0, best.index).trim().split(/\s+/);
  const prev = (before[before.length - 1] || '').replace(/[^A-Za-z'-]/g, '');
  const prevLower = prev.toLowerCase();
  const names = String(personName || '').toLowerCase().split(/\s+/);
  const isOwnName = names.some((n) => n && (prevLower === n || prevLower === `${n}'s`));
  let label = best.word.toLowerCase();
  if (RELATIVES.has(prevLower)) {
    label = `${prev} ${label}`;
  } else if (prev && !FILLER.has(prevLower) && !isOwnName && !/'s$/i.test(prev) && /^[a-z-]+$/i.test(prev)) {
    label = `${prev.toLowerCase()} ${label}`;
  }
  return capitalize(label.replace(/^mri$/i, 'MRI').replace(/\bmri\b/i, 'MRI'));
}

/**
 * Best rule-based label from the extraction's date context, then the event summary.
 * `datePhrase` is the date as written ("Friday"); when given, the label comes from the words
 * nearest it rather than the first event word in the sentence.
 */
function fallbackEventLabel({ context, summary, personName, datePhrase } = {}) {
  return (
    labelFromText(context, personName, datePhrase) ||
    cleanLabel(context, personName) ||
    labelFromText(summary, personName, datePhrase) ||
    null
  );
}

module.exports = { cleanLabel, labelFromText, fallbackEventLabel };
