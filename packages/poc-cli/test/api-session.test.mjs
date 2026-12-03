import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OWNER_SESSION_MAX_AGE_MS, freshSessionToken, retryAfterSeconds } from '../src/api.mjs';

test('freshSessionToken: reuses a saved owner session only while it is young', () => {
  const now = 1_000_000_000;
  assert.equal(freshSessionToken({ accessToken: 't', savedAt: now - 1000 }, now), 't');
  assert.equal(freshSessionToken({ accessToken: 't', savedAt: now - OWNER_SESSION_MAX_AGE_MS }, now), null);
  assert.equal(freshSessionToken({ accessToken: 't', savedAt: now + 5000 }, now), null, 'a session from the future is not trusted');
  for (const bad of [null, {}, { accessToken: '', savedAt: now }, { accessToken: 't' }, { accessToken: 1, savedAt: now }]) {
    assert.equal(freshSessionToken(bad, now), null);
  }
});

test('retryAfterSeconds: seconds or an HTTP date, nothing otherwise', () => {
  assert.equal(retryAfterSeconds('30'), 30);
  assert.equal(retryAfterSeconds(null), null);
  assert.equal(retryAfterSeconds('soon'), null);
  const s = retryAfterSeconds(new Date(Date.now() + 20_000).toUTCString());
  assert.ok(s !== null && s >= 18 && s <= 21, String(s));
});
