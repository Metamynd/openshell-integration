// The integration skill's route templates (skills/integrate-metamynd-openshell/templates) load and agree with each other.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the integration skill route template loads, and its action and fields match the gateway template', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { loadRoutes } = await import('../src/routes.mjs');
  const dir = new URL('../../../skills/integrate-metamynd-openshell/templates/', import.meta.url);
  const [route] = loadRoutes(fileURLToPath(new URL('adapter-route.json', dir)));
  const [gw] = JSON.parse(readFileSync(new URL('gateway-routes.json', dir), 'utf8'));
  for (const k of /** @type {const} */ (['method', 'path', 'action'])) assert.equal(/** @type {any} */ (route)[k], gw[k], k);
  assert.deepEqual(route.valueFields, gw.valueFields);
  assert.deepEqual(route.allowedFields, gw.allowedFields);
});
