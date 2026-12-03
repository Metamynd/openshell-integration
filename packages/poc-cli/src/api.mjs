// Small client for the hosted MetaMynd API (https://metamynd.ai/api/v1 by default).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

export class ApiError extends Error {
  /** @param {string} message @param {number} status @param {unknown} body @param {number | null} [retryAfterS] */
  constructor(message, status, body, retryAfterS = null) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfterS = retryAfterS;
  }
}

/** One owner login shared by every owner action in a matrix run (the login endpoint is rate-limited). Gitignored, 0600. */
export const OWNER_SESSION = 'state/owner-session.json';
export const OWNER_SESSION_MAX_AGE_MS = 10 * 60 * 1000;
/** Login attempts after a 429, each after the server's Retry-After (at most LOGIN_WAIT_MAX_S). The limit is waited out, never dodged. */
const LOGIN_RETRIES = 2;
const LOGIN_WAIT_MAX_S = 90;

/** @param {string | null} header @returns {number | null} */
export function retryAfterSeconds(header) {
  if (!header) return null;
  const n = Number(header);
  if (Number.isFinite(n) && n >= 0) return n;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
}

/**
 * A cached owner session if it is younger than the maximum age, else null.
 * @param {unknown} cached @param {number} [now]
 * @returns {string | null}
 */
export function freshSessionToken(cached, now = Date.now()) {
  const c = /** @type {{ accessToken?: unknown, savedAt?: unknown } | null} */ (cached);
  if (!c || typeof c.accessToken !== 'string' || !c.accessToken || typeof c.savedAt !== 'number') return null;
  const age = now - c.savedAt;
  return age >= 0 && age < OWNER_SESSION_MAX_AGE_MS ? c.accessToken : null;
}

/** @param {string} [base] */
export function createApi(base = process.env.MM_API ?? 'https://metamynd.ai/api/v1') {
  const root = base.replace(/\/$/, '');
  /** @type {string | undefined} */
  let token;

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {{ allow?: number[] }} [opts] non-2xx statuses to return rather than throw
   */
  async function call(method, path, body, opts = {}) {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok && !(opts.allow ?? []).includes(res.status)) {
      throw new ApiError(`${method} ${path} -> ${res.status}: ${json?.message ?? json?.data?.reasonCode ?? 'error'}`, res.status, json,
        retryAfterSeconds(res.headers.get('retry-after')));
    }
    return { status: res.status, json };
  }

  /** @param {string} username @param {string} password */
  async function login(username, password) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { json } = await call('POST', '/auth/login', { username, password });
        token = json?.data?.accessToken;
        if (!token) throw new ApiError('login returned no accessToken', 200, json);
        return;
      } catch (err) {
        const e = /** @type {ApiError} */ (err);
        if (e.status !== 429 || attempt >= LOGIN_RETRIES) throw err;
        const wait = Math.min(e.retryAfterS ?? 60, LOGIN_WAIT_MAX_S);
        console.error(`note  login rate-limited (429); waiting ${wait}s as the server asks`);
        await new Promise((r) => setTimeout(r, wait * 1000));
      }
    }
  }

  return {
    base: root,
    login,
    call,
    /**
     * Log in as the owner once per matrix run: reuse a session saved by an earlier step if it is still fresh, otherwise
     * log in and save it. `authed` retries a call once with a fresh login if a reused session was refused (401).
     * @param {string} username @param {string} password @param {string} [file]
     */
    async ownerSession(username, password, file = OWNER_SESSION) {
      let cached = null;
      try { cached = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; } catch { cached = null; }
      let reused = false;
      const fresh = freshSessionToken(cached);
      if (fresh) { token = fresh; reused = true; }
      const relogin = async () => {
        await login(username, password);
        writeFileSync(file, `${JSON.stringify({ accessToken: token, savedAt: Date.now() })}\n`, { mode: 0o600 });
        reused = false;
      };
      if (!reused) await relogin();
      /** @type {typeof call} */
      const authed = async (method, path, body, opts = {}) => {
        const res = await call(method, path, body, { ...opts, allow: [...(opts.allow ?? []), 401] });
        if (res.status !== 401 || !reused) {
          if (res.status === 401 && !(opts.allow ?? []).includes(401)) throw new ApiError(`${method} ${path} -> 401`, 401, res.json);
          return res;
        }
        await relogin();
        return call(method, path, body, opts);
      };
      return { authed, clear: () => rmSync(file, { force: true }) };
    },
  };
}
