import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capSop, escalationAgent, onlyAssignedTo, outcomeLine, parseExpiry, parseLimits, reissuedPolicyId, withSopCap } from '../src/authority.mjs';
import { AGENTS, DISPOSABLE_AGENTS } from '../src/enrolment.mjs';

test('parseExpiry: +seconds is relative to now; an ISO date-time is normalised', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  assert.equal(parseExpiry('+45', now), '2026-12-03T10:00:45.000Z');
  assert.equal(parseExpiry('2026-12-03T11:00:00+01:00', now), '2026-12-03T10:00:00.000Z');
  for (const bad of ['45', '-45', 'tomorrow', '', '2026-12-03']) assert.throws(() => parseExpiry(bad, now), /expiry must be/);
});

test('parseLimits: accepts only the three mandate limits, with valid values', () => {
  assert.deepEqual(parseLimits('{"perTxnMax":50}'), { perTxnMax: 50 });
  assert.deepEqual(parseLimits('{"maxAmount":50,"merchants":["OfficeMart"]}'), { maxAmount: 50, merchants: ['OfficeMart'] });
  assert.throws(() => parseLimits('{"perTxnMax":0}'), /positive/);
  assert.throws(() => parseLimits('{"pertxnmax":50}'), /unknown limit/);
  assert.throws(() => parseLimits('{}'), /change nothing/);
  assert.throws(() => parseLimits('[1]'), /JSON object/);
  assert.throws(() => parseLimits('{"merchants":[""]}'), /merchants/);
  assert.throws(() => parseLimits('not json'), /must be JSON/);
});

test('reissuedPolicyId: the one reissued mandate, none, or a refusal to guess', () => {
  assert.equal(reissuedPolicyId({ data: { reissued: [{ policyId: 'p-2' }] } }), 'p-2');
  assert.equal(reissuedPolicyId({ data: { reissued: [], unchanged: 1 } }), null);
  assert.equal(reissuedPolicyId(null), null);
  assert.throws(() => reissuedPolicyId({ data: { reissued: [{ policyId: 'a' }, { policyId: 'b' }] } }), /expected one/);
  assert.throws(() => reissuedPolicyId({ data: { reissued: [{}] } }), /no policyId/);
});

test('escalationAgent: the agent the adapter journaled for an escalation, never a guess', () => {
  const journal = [
    JSON.stringify({ kind: 'request', escalationId: 'e-1', agentDid: 'did:c' }),
    'not json',
    JSON.stringify({ kind: 'response', escalationId: 'e-1', agentDid: 'did:x' }),
    JSON.stringify({ kind: 'request', escalationId: 'e-1', agentDid: 'did:c' }),
    JSON.stringify({ kind: 'request', escalationId: 'e-2', agentDid: 'did:a' }),
    JSON.stringify({ kind: 'request', escalationId: 'e-3', agentDid: 'did:c' }),
    JSON.stringify({ kind: 'request', escalationId: 'e-3', agentDid: 'did:d' }),
  ].join('\n');
  assert.equal(escalationAgent(journal, 'e-1'), 'did:c');
  assert.equal(escalationAgent(journal, 'e-2'), 'did:a');
  assert.equal(escalationAgent(journal, 'e-9'), null);
  assert.throws(() => escalationAgent(journal, 'e-3'), /more than one agent/);
});

test('outcomeLine: status, message and a distinct reason code on one line', () => {
  assert.equal(outcomeLine(200, { message: 'Escalation approved' }), '200 Escalation approved');
  assert.equal(outcomeLine(409, { message: 'ALREADY_RESOLVED', data: { reasonCode: 'ALREADY_RESOLVED' } }), '409 ALREADY_RESOLVED');
  assert.equal(outcomeLine(409, { message: 'Not revoked', data: { reasonCode: 'ALREADY_REVOKED' } }), '409 Not revoked (ALREADY_REVOKED)');
  assert.equal(outcomeLine(500, null), '500 ');
});

test('disposable agents never share a key or signer with A and B, and D can afford exactly five RM1 purchases', () => {
  /** @type {Set<string>} */
  const keys = new Set(AGENTS.map((a) => a.key));
  /** @type {Set<string>} */
  const signers = new Set(AGENTS.map((a) => a.signer));
  for (const d of Object.values(DISPOSABLE_AGENTS)) {
    assert.ok(!keys.has(d.key), `${d.key} clashes with a persistent agent`);
    assert.ok(!signers.has(d.signer), `${d.signer} clashes with a persistent agent`);
  }
  assert.equal(DISPOSABLE_AGENTS.D.body.maxAmount, 5);
  // RM1 must stay under MetaMynd's default high-risk floor (70% of the per-transaction cap), or every purchase is held.
  assert.ok(1 < 0.7 * DISPOSABLE_AGENTS.D.body.perTxnMax);
  const approval = /** @type {any} */ (DISPOSABLE_AGENTS.C.body.sop.documentJson.molecules.find((m) => m.id === 'approval-over-300'));
  assert.equal(approval?.decision, 'escalate');
  assert.equal(approval?.atoms[0].config.limit, 300);
});

test('capSop: picks the one SOP with the "cap" amount-over rule, and refuses zero or several', () => {
  const doc = DISPOSABLE_AGENTS.C.body.sop.documentJson;
  const other = { sopId: 's-other', documentJson: { molecules: [{ id: 'kw', atoms: [{ predicate: 'keyword-match' }] }] } };
  assert.equal(capSop([other, { sopId: 's-c', documentJson: doc }]).sopId, 's-c');
  assert.throws(() => capSop([other]), /found 0/);
  assert.throws(() => capSop([{ sopId: 'a', documentJson: doc }, { sopId: 'b', documentJson: doc }]), /found 2/);
  assert.throws(() => capSop(null), /found 0/);
});

test('withSopCap: sets only the cap limit, on a copy', () => {
  const doc = DISPOSABLE_AGENTS.C.body.sop.documentJson;
  const edited = withSopCap(doc, 20);
  const cap = (/** @type {any} */ d) => d.molecules.find((/** @type {any} */ m) => m.id === 'cap').atoms[0].config;
  assert.deepEqual(cap(edited), { ...cap(doc), limit: 20 });
  assert.equal(cap(doc).limit, 500, 'the input is unchanged');
  assert.equal(edited.molecules.length, doc.molecules.length);
  for (const bad of [0, -1, Number.NaN, Infinity]) assert.throws(() => withSopCap(doc, bad), /positive number/);
  assert.throws(() => withSopCap({ molecules: [] }, 20), /no "cap"/);
});

test('onlyAssignedTo: true only when the agent is the sole assignee', () => {
  assert.equal(onlyAssignedTo([{ agentIdentityId: 'c' }], 'c'), true);
  assert.equal(onlyAssignedTo([{ agentIdentityId: 'c' }, { agentIdentityId: 'c' }], 'c'), true, 'one agent on two networks');
  assert.equal(onlyAssignedTo([{ agentIdentityId: 'c' }, { agentIdentityId: 'a' }], 'c'), false);
  assert.equal(onlyAssignedTo([], 'c'), false);
  assert.equal(onlyAssignedTo(null, 'c'), false);
});
