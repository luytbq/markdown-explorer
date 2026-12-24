import crypto from 'node:crypto';

const SESSION_SECONDS = 7 * 24 * 60 * 60;

/**
 * Failed guesses are limited globally, not per client. Behind a tunnel every
 * request arrives from the tunnel's own loopback connection, so a per-address
 * limit would see one client and either never trip or lock out everybody.
 * A global limit refuses new sign-ins while it holds, but a session that
 * already exists keeps working, so the owner is never locked out of a tab they
 * already have open.
 */
const LIMITS = [
  { windowMs: 60 * 1000, max: 5 },
  { windowMs: 60 * 60 * 1000, max: 30 },
];
const LONGEST_WINDOW_MS = Math.max(...LIMITS.map((l) => l.windowMs));

export const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;

const digest = (text) => crypto.createHash('sha256').update(text, 'utf8').digest();

function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Sessions live in memory, so restarting the server signs everyone out. That is
 * the honest lifetime for a credential the server minted itself, and it means a
 * changed --password cannot leave an old session valid.
 */
export function createAuth({ password, mount = '', now = Date.now }) {
  if (typeof password !== 'string' || password === '') throw new Error('A password must not be empty');

  // Comparing digests gives timingSafeEqual two buffers of one length, whatever
  // was typed, so the comparison leaks neither the contents nor the length.
  const expected = digest(password);
  const sessions = new Map(); // token --> expiry in ms
  let failures = [];

  // Cookies ignore the port, so two instances on one machine would overwrite
  // each other's session under a shared name. The listening port tells them apart.
  const cookieName = (req) => `mdx-session-${req.socket.localPort}`;
  const cookie = (req, value, maxAge) =>
    `${cookieName(req)}=${value}; Path=${mount}/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

  function authenticated(req) {
    const token = readCookie(req, cookieName(req));
    if (!token) return false;
    const expiry = sessions.get(token);
    if (expiry === undefined) return false;
    if (expiry <= now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  /**
   * Seconds until another guess is accepted, or 0 if one is accepted now. A
   * limit holds while its max-th most recent failure is still inside the window.
   */
  function retryAfter() {
    const t = now();
    failures = failures.filter((at) => t - at < LONGEST_WINDOW_MS);
    let wait = 0;
    for (const { windowMs, max } of LIMITS) {
      const holding = failures[failures.length - max];
      if (holding !== undefined && t - holding < windowMs) {
        wait = Math.max(wait, Math.ceil((holding + windowMs - t) / 1000));
      }
    }
    return wait;
  }

  /**
   * One sign-in attempt: check the limit, compare, count a failure, all in one
   * synchronous call. Nothing may await between the check and the count. Every
   * request waiting at that await would pass a check made before the failures
   * it is about to add were counted, so a client that sends its headers, holds
   * a thousand bodies back and releases them together would get a thousand
   * guesses answered.
   *
   * Returns { retryAfter } while the limit holds, without comparing anything;
   * { cookie }, a Set-Cookie value, for the right password; {} for a wrong one.
   */
  function attempt(req, candidate) {
    const wait = retryAfter();
    if (wait > 0) return { retryAfter: wait };

    if (!crypto.timingSafeEqual(digest(candidate), expected)) {
      failures.push(now());
      return {};
    }
    const t = now();
    for (const [token, expiry] of sessions) if (expiry <= t) sessions.delete(token);

    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(token, t + SESSION_SECONDS * 1000);
    return { cookie: cookie(req, token, SESSION_SECONDS) };
  }

  /** Ends the request's session, and returns the Set-Cookie value that clears it. */
  function logout(req) {
    const token = readCookie(req, cookieName(req));
    if (token) sessions.delete(token);
    return cookie(req, '', 0);
  }

  return { authenticated, attempt, logout };
}

/**
 * Access by the token in the url the server printed, for a server without a
 * password. Every user on the machine can reach a loopback port, and a client
 * that is not a browser sets Origin and Content-Type to whatever it likes, so
 * those locks keep out other web pages and nobody else. The token is what the
 * user running the server has and another user on the machine does not.
 *
 * The page asked for with ?token= gets the token back as a cookie, so the rest
 * of the app, its fetches and its event stream, never carries it in a url.
 */
export function createTokenAuth({ token, mount = '' }) {
  // It goes into a Set-Cookie header as it is, so only url-safe characters.
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('A token must be 16 or more of A-Z a-z 0-9 _ -');
  const expected = digest(token);
  const cookieName = (req) => `mdx-token-${req.socket.localPort}`;
  const matches = (candidate) => crypto.timingSafeEqual(digest(candidate), expected);

  function authenticated(req) {
    const value = readCookie(req, cookieName(req));
    return value !== null && matches(value);
  }

  /** A Set-Cookie value for the right token, null for a wrong one. */
  function exchange(req, candidate) {
    if (!matches(candidate)) return null;
    // No Max-Age: the cookie ends with the browser session, and a host that keeps
    // one token across restarts keeps the tab it opened working.
    return `${cookieName(req)}=${token}; Path=${mount}/; HttpOnly; SameSite=Lax`;
  }

  return { authenticated, exchange };
}
