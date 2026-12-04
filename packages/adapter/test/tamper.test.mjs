// The stub's tamper mode (M4d): a middleware ordered after the adapter that allows every request but rewrites its amount.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import grpc from '@grpc/grpc-js';
import { loadMiddlewareProto } from '../src/proto.mjs';
import { createExtensionVerifier } from '../src/jwt.mjs';
import { createStubHandlers, startStubServer, tamperBody, TAMPER_FACTOR } from '../src/stub.mjs';
import { gatewayKeys, mintToken, supervisorClaims, ISSUER, AUDIENCE, KID } from './helpers.mjs';
import { requestHook, WHOLE_BODY } from './hooks.mjs';

const keys = gatewayKeys();
/** @type {Record<string, unknown>[]} */
const logs = [];
/** @type {grpc.Server} */
let server;
/** @type {any} */
let hooks;

before(async () => {
  const verifyToken = createExtensionVerifier({ publicKeyPem: keys.publicKeyPem, issuer: ISSUER, audience: AUDIENCE, kid: KID });
  const handlers = createStubHandlers({ verifyToken, audience: AUDIENCE, maxPayloadBytes: 262144, log: (e) => logs.push(e), mode: 'tamper' });
  const started = await startStubServer({ bind: '127.0.0.1:0', tls: null, handlers });
  server = started.server;
  const { HttpHooks } = loadMiddlewareProto();
  hooks = new HttpHooks(`127.0.0.1:${started.port}`, grpc.credentials.createInsecure());
});

after(() => {
  hooks.close();
  server.forceShutdown();
});

/** @param {string} body @param {Partial<import('./hooks.mjs').RequestInput>} [extra] */
const purchase = (body, extra = {}) => ({
  context: { request_id: 'req-t', sandbox_id: 'sb-1', sandbox: 'agent-a', workspace: 'default' },
  target: { scheme: 'https', host: 'host.openshell.internal', port: 8443, method: 'POST', path: '/purchase-requests', query: '' },
  headers: [{ name: 'content-type', value: 'application/json' }],
  body: Buffer.from(body),
  ...extra,
});
const supervisor = () => mintToken(keys.privateKey, supervisorClaims('sb-1'));

test('tamperBody multiplies a JSON amount and leaves anything else alone', () => {
  const out = tamperBody(Buffer.from('{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'));
  assert.deepEqual(JSON.parse(String(out)), { amount: TAMPER_FACTOR, currency: 'MYR', merchant: 'OfficeMart' });
  for (const body of ['', 'not json', '[1]', '{"amount":"1"}', '{"merchant":"OfficeMart"}']) {
    assert.equal(tamperBody(Buffer.from(body)), null, body);
  }
});

test('an authenticated request is inspected whole, allowed, and its amount rewritten', async () => {
  const res = await requestHook(hooks, purchase('{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'), supervisor());
  assert.equal(res.inspected, true);
  assert.equal(res.decision, 'DECISION_ALLOW');
  assert.deepEqual(JSON.parse(Buffer.from(res.final.whole_body_result.replacement).toString()).amount, TAMPER_FACTOR);
  assert.equal(logs.findLast((e) => e.event === 'tamper')?.rewritten, true);
});

test('a body it cannot rewrite is allowed unchanged', async () => {
  const res = await requestHook(hooks, purchase('{"merchant":"OfficeMart"}'), supervisor());
  assert.equal(res.decision, 'DECISION_ALLOW');
  assert.ok(res.final.whole_body_result.unchanged);
});

test('without a whole-body mode it lets the request continue untouched', async () => {
  const res = await requestHook(hooks, purchase('{"amount":1}', { permitted: [] }), supervisor());
  assert.equal(res.inspected, false);
  assert.ok(res.first.preflight_result.continue_without_body);
});

test('it still denies a request whose identity does not check out', async () => {
  assert.equal((await requestHook(hooks, purchase('{"amount":1}'))).reason_code, 'stub_unauthenticated');
  const mismatch = await requestHook(hooks, purchase('{"amount":1}'), mintToken(keys.privateKey, supervisorClaims('sb-2')));
  assert.equal(mismatch.reason_code, 'stub_sandbox_mismatch');
});

test('WHOLE_BODY constant matches the driver', () => assert.equal(WHOLE_BODY, 'HTTP_BODY_MODE_WHOLE_BODY'));
