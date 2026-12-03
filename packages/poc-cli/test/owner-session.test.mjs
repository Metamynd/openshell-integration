import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApi, savedRefreshToken } from '../src/api.mjs';

// A stand-in for metamynd.ai: counts logins and refreshes, and accepts only the tokens it issued.
const seen = { login: 0, refresh: 0 };
let issued = 0;
const live = new Set();
let refreshable = true;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    /** @param {number} status @param {unknown} json */
    const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const mint = () => { issued += 1; const t = `access-${issued}`; live.add(t); return { accessToken: t, refreshToken: `refresh-${issued}` }; };
    if (req.url === '/auth/login') { seen.login += 1; return send(200, { success: true, data: mint() }); }
    if (req.url === '/auth/refresh-token') {
      seen.refresh += 1;
      const { refreshToken } = JSON.parse(body || '{}');
      return refreshable && /^refresh-\d+$/.test(refreshToken ?? '') ? send(200, mint()) : send(401, { message: 'Unauthorized' });
    }
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    return live.has(token) ? send(200, { data: { ok: true } }) : send(401, { message: 'Unauthorized' });
  });
});
let base = '';
const dir = mkdtempSync(join(tmpdir(), 'owner-session-'));
const file = join(dir, 'owner-session.json');
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined))); base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`; });
after(() => server.close());
const reset = () => { seen.login = 0; seen.refresh = 0; };

test('savedRefreshToken: only a non-empty string', () => {
  assert.equal(savedRefreshToken({ refreshToken: 'r' }), 'r');
  for (const bad of [null, {}, { refreshToken: '' }, { refreshToken: 1 }]) assert.equal(savedRefreshToken(bad), null);
});

test('first use logs in once and saves both tokens, 0600', async () => {
  reset();
  const { authed } = await createApi(base).ownerSession('u', 'p', file);
  assert.equal((await authed('GET', '/x')).status, 200);
  assert.deepEqual(seen, { login: 1, refresh: 0 });
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.match(saved.accessToken, /^access-/);
  assert.match(saved.refreshToken, /^refresh-/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a fresh saved session is reused with no login and no refresh', async () => {
  reset();
  const { authed } = await createApi(base).ownerSession('u', 'p', file);
  assert.equal((await authed('GET', '/x')).status, 200);
  assert.deepEqual(seen, { login: 0, refresh: 0 });
});

test('a stale saved session is renewed with its refresh token, not a login', async () => {
  reset();
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...saved, savedAt: Date.now() - 60 * 60 * 1000 }));
  const { authed } = await createApi(base).ownerSession('u', 'p', file);
  assert.equal((await authed('GET', '/x')).status, 200);
  assert.deepEqual(seen, { login: 0, refresh: 1 });
  assert.notEqual(JSON.parse(readFileSync(file, 'utf8')).refreshToken, saved.refreshToken, 'the rotated refresh token is saved');
});

test('a reused session the server refuses is renewed once by refresh', async () => {
  reset();
  live.clear();
  const { authed } = await createApi(base).ownerSession('u', 'p', file);
  assert.equal((await authed('GET', '/x')).status, 200);
  assert.deepEqual(seen, { login: 0, refresh: 1 });
});

test('a refused refresh falls back to one login', async () => {
  reset();
  refreshable = false;
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...saved, savedAt: 0 }));
  const { authed } = await createApi(base).ownerSession('u', 'p', file);
  assert.equal((await authed('GET', '/x')).status, 200);
  assert.deepEqual(seen, { login: 1, refresh: 1 });
  refreshable = true;
});
