/**
 * Express "trust proxy" setting, so req.ip is each user's own address instead of the address of
 * the proxy in front of the server. Without it, every request on Render appears to come from
 * Render's load balancer, and per-IP rate limits (login, password reset) are shared by all users.
 *
 * TRUST_PROXY env var:
 *   unset / ""      -> 1 (one proxy hop: Render's load balancer)
 *   "2", "3", ...   -> that many hops (e.g. if a CDN is added in front)
 *   "false" / "0"   -> trust nothing (running with no proxy)
 *   "true"          -> trust every hop (NOT recommended: clients can then fake their IP)
 *   anything else   -> passed to Express as-is (e.g. "loopback" or an IP/subnet list)
 *
 * A hop count is used rather than `true` so a client can't dodge rate limits by sending its own
 * X-Forwarded-For header: Express takes the address the trusted proxy appended, not the first one.
 */
function trustProxySetting(env = process.env) {
  const raw = String(env.TRUST_PROXY ?? '').trim();
  if (raw === '') return 1;
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  if (/^\d+$/.test(raw)) return Number(raw) === 0 ? false : Number(raw);
  return raw;
}

function configureTrustProxy(app, env = process.env) {
  app.set('trust proxy', trustProxySetting(env));
  return app;
}

module.exports = { trustProxySetting, configureTrustProxy };
