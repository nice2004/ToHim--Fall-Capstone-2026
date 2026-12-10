/**
 * "When did I last pray for Katie?" answered straight from the database: the newest saved prayer
 * request or journal reflection for that person. No OpenAI call and no search index, so it works
 * the moment a request is saved. Anything this can't answer safely (other wording, unknown or
 * ambiguous names) returns null and the question goes through the normal AI path.
 */
const { localYmd } = require('./relativeDates');

const NAME = "([\\p{L}][\\p{L}'’ .-]{0,60})";
// Whole-question patterns only; a question that merely contains these words is not matched.
const QUESTION_PATTERNS = [
  new RegExp(
    `^when did i (?:last|most recently) (?:pray for|record (?:a )?prayer request for|save (?:a )?prayer request for) ${NAME}$`,
    'iu'
  ),
  new RegExp(
    `^when was the last time (?:that )?i (?:prayed for|recorded (?:a )?prayer request for|saved (?:a )?prayer request for) ${NAME}$`,
    'iu'
  ),
];

const normalize = (text) => String(text || '').toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim();

/** The name asked about, or null if the question isn't a "when did I last pray for X" question. */
function parseLastPrayedQuestion(query) {
  const text = String(query || '').trim().replace(/\s+/g, ' ').replace(/[?.!]+$/, '').trim();
  for (const re of QUESTION_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const name = m[1].trim().replace(/[.'’-]+$/, '').trim();
      return name || null;
    }
  }
  return null;
}

/**
 * The one person this name refers to: an exact full-name match, else a first name only one person
 * has. Returns null when no one or more than one person matches, so nothing is guessed.
 */
function findPersonForName(persons, name) {
  const target = normalize(name);
  if (!target) return null;
  const byFullName = persons.filter((p) => normalize(p.full_name) === target);
  if (byFullName.length === 1) return byFullName[0];
  if (byFullName.length > 1) return null;
  const byFirstName = persons.filter((p) => normalize(p.first_name) === target);
  return byFirstName.length === 1 ? byFirstName[0] : null;
}

/** "Thursday, December 3, 2026" for a YYYY-MM-DD calendar day. */
function readableDay(ymd) {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

function excerptOf(text, max = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 60 ? cut.lastIndexOf(' ') : max).trim()}…`;
}

const instant = (value) => {
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The newest of the person's saved requests (`sessions`) and journal reflections, compared by the
 * user's calendar day and then by when it was saved. Requests are timestamps, shown in the user's
 * time zone; reflections already carry the user's own day (entry_date).
 */
function newestPrayer({ sessions = [], reflections = [], timeZone = null }) {
  const candidates = [
    ...sessions.map((s) => ({
      kind: 'request',
      day: localYmd(new Date(s.created_at), timeZone),
      at: instant(s.created_at),
      text: s.notes || s.transcript,
    })),
    ...reflections
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(String(r.entry_date)))
      .map((r) => ({ kind: 'reflection', day: String(r.entry_date), at: instant(r.created_at), text: r.excerpt })),
  ];
  candidates.sort((a, b) => b.day.localeCompare(a.day) || b.at - a.at);
  return candidates[0] || null;
}

function lastPrayedAnswer(personName, newest) {
  if (!newest) {
    return `You haven't saved a prayer request or journal reflection for ${personName} yet.`;
  }
  const when = readableDay(newest.day);
  const lead =
    newest.kind === 'reflection'
      ? `The last time you prayed for ${personName} was a journal reflection on ${when}.`
      : `The last time you prayed for ${personName} was when you saved a prayer request on ${when}.`;
  const excerpt = excerptOf(newest.text);
  return excerpt ? `${lead}\n\n“${excerpt}”` : lead;
}

module.exports = {
  parseLastPrayedQuestion,
  findPersonForName,
  newestPrayer,
  lastPrayedAnswer,
  readableDay,
};
