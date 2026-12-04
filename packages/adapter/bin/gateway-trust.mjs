#!/usr/bin/env node
// node packages/adapter/bin/gateway-trust.mjs <discovery.json> <jwks.json> <jwt-dir>
// Prints one "ok"/"FAIL" line per check (issuer, kid, key) and exits 1 on any FAIL. See src/gateway-trust.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareGatewayTrust } from '../src/gateway-trust.mjs';

const [discoveryFile, jwksFile, jwtDir] = process.argv.slice(2);
if (!discoveryFile || !jwksFile || !jwtDir) {
  console.error('usage: gateway-trust.mjs <discovery.json> <jwks.json> <jwt-dir>');
  process.exit(2);
}
/** @param {string} f */
const parse = (f) => {
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; }
};
const results = compareGatewayTrust({
  discovery: parse(discoveryFile),
  jwks: parse(jwksFile),
  expectedIssuer: process.env.OPENSHELL_JWT_ISSUER ?? 'openshell-gateway:openshell',
  kid: readFileSync(join(jwtDir, 'kid'), 'utf8').trim(),
  publicKeyPem: readFileSync(join(jwtDir, 'public.pem'), 'utf8'),
});
for (const r of results) console.log(`${r.ok ? 'ok   ' : 'FAIL '} F1 ${r.check}: ${r.detail}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
