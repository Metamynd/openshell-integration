// Your own agents (skills/integrate-metamynd-openshell): the spec check that runs before any key is generated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAgentKey, checkMerchants, parseAgentSpec } from '../src/enrolment.mjs';

const spec = { name: 'Procurement agent', scope: 'office_supplies.purchase', currency: 'MYR', perTxnMax: 500, maxAmount: 5000, merchants: ['OfficeMart'] };

test('a valid spec becomes an onboarding body on testnet with payload binding required', () => {
  assert.deepEqual(parseAgentSpec(spec), { ...spec, network: 'testnet', requirePayloadBinding: true });
  const sop = { title: 'Controls', documentJson: { molecules: [] } };
  assert.deepEqual(parseAgentSpec({ ...spec, network: 'mainnet', sop }), { ...spec, network: 'mainnet', requirePayloadBinding: true, sop });
});

test('an empty or missing merchant list is refused, because a mandate with none allows every merchant', () => {
  for (const merchants of [[], undefined, null, 'OfficeMart']) {
    assert.throws(() => parseAgentSpec({ ...spec, merchants }), /every merchant/);
  }
  assert.throws(() => checkMerchants(['A', 'A'], 'm'), /twice/);
  assert.throws(() => checkMerchants(['A', ' '], 'm'), /non-empty/);
});

test('limits, currency, scope, network and unknown fields are checked', () => {
  const bad = [
    { perTxnMax: 0 }, { perTxnMax: -1 }, { maxAmount: Infinity }, { perTxnMax: 600, maxAmount: 500 }, { currency: 'myr' },
    { scope: 'purchase' }, { scope: 'Office.Purchase' }, { network: 'devnet' }, { name: '' }, { sop: { title: 'x' } }, { requirePayloadBinding: false },
  ];
  for (const extra of bad) assert.throws(() => parseAgentSpec({ ...spec, ...extra }), /agent spec/, JSON.stringify(extra));
  assert.throws(() => parseAgentSpec([]), /object/);
});

test('agent keys are checked, and the POC keys A-D are reserved', () => {
  assert.equal(checkAgentKey('procurement-1'), 'procurement-1');
  for (const key of ['A', 'b', 'C', 'd']) assert.throws(() => checkAgentKey(key), /reserved/);
  for (const key of ['', '1abc', 'a b', 'x'.repeat(33), '../etc']) assert.throws(() => checkAgentKey(key), /agent key/);
});

test('the skill template agent spec is valid', async () => {
  const { readFileSync } = await import('node:fs');
  const tpl = JSON.parse(readFileSync(new URL('../../../skills/integrate-metamynd-openshell/templates/agent-spec.json', import.meta.url), 'utf8'));
  assert.equal(parseAgentSpec(tpl).requirePayloadBinding, true);
});
