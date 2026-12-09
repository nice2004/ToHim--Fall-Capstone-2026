/**
 * Whether an AI/search failure is temporary ("busy" or "timed out"), so trying again in a moment
 * is likely to work. Covers OpenAI SDK errors (status 429/5xx, its own timeouts) and the messages
 * aiService's callOpenAIWithTimeout rethrows ("rate limit exceeded", "request timed out").
 * Bad API keys, bad requests and our own bugs are not retryable.
 */
function isRetryableAiError(error) {
  if (!error) return false;
  const status = Number(error.status ?? error.statusCode);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (error.code === 'ETIMEDOUT' || error.code === 'ECONNRESET') return true;
  return /rate limit|timed out|timeout|overloaded|temporarily unavailable/i.test(String(error.message || ''));
}

module.exports = { isRetryableAiError };
