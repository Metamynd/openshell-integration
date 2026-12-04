// compareGatewayTrust: what the adapter pins versus what the gateway publishes (tools/fresh-install-check.sh, F1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { compareGatewayTrust } from '../src/gateway-trust.mjs';

const ISSUER = 'openshell-gateway:openshell';
const { publicKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'EdDSA', use: 'sig' };
const base = { discovery: { issuer: ISSUER }, jwks: { keys: [jwk] }, expectedIssuer: ISSUER, kid: 'k1', publicKeyPem };
/** @param {ReturnType<typeof compareGatewayTrust>} r */
const failed = (r) => r.filter((x) => !x.ok).map((x) => x.check);

test('a gateway that publishes the pinned issuer, kid and key passes every check', () => {
  const r = compareGatewayTrust(base);
  assert.deepEqual(r.map((x) => x.check), ['issuer', 'kid', 'key']);
  assert.deepEqual(failed(r), []);
});

test('a non-default gateway id is reported with the setting that fixes it', () => {
  const r = compareGatewayTrust({ ...base, discovery: { issuer: 'openshell-gateway:prod-1' } });
  assert.deepEqual(failed(r), ['issuer']);
  assert.match(r[0].detail, /OPENSHELL_JWT_ISSUER/);
});

test('a missing discovery document fails the issuer check', () => {
  assert.deepEqual(failed(compareGatewayTrust({ ...base, discovery: null })), ['issuer']);
});

test('a kid the gateway does not publish fails, and the key is not compared', () => {
  const r = compareGatewayTrust({ ...base, kid: 'k2' });
  assert.deepEqual(failed(r), ['kid']);
  assert.equal(r.length, 2);
  assert.deepEqual(failed(compareGatewayTrust({ ...base, jwks: null })), ['kid']);
});

test('a different key under the pinned kid fails', () => {
  const other = createPublicKey(generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
  const jwks = { keys: [{ ...other.export({ format: 'jwk' }), kid: 'k1' }] };
  assert.deepEqual(failed(compareGatewayTrust({ ...base, jwks })), ['key']);
});

test('a pinned key that is not Ed25519 fails', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.deepEqual(failed(compareGatewayTrust({ ...base, publicKeyPem: rsa })), ['key']);
});
