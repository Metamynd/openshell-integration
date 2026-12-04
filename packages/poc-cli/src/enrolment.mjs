// Enrolment definitions and local state for the POC tenant (build plan task 1.3).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCOPE = 'office_supplies.purchase';
export const STATE = 'state/enrolment.json';

/** Agent A's SOP replaces the onboarding default entirely, so it restates the default blocks and adds the RM300 escalation. */
export const AGENT_A_SOP = {
  title: 'POC Agent A controls',
  documentJson: {
    molecules: [
      { id: 'amount-known', name: 'Amount must be determinable', combinator: 'any', atoms: [{ id: 'a0', predicate: 'amount-unknown' }], decision: 'block', reasonCode: 'AMOUNT_NOT_DETERMINABLE' },
      { id: 'cap', name: 'Per-transaction cap', combinator: 'any', atoms: [{ id: 'a1', predicate: 'amount-over', config: { limit: 500, currency: ['MYR'] } }], decision: 'block', reasonCode: 'SOP_SPEND_CAP' },
      { id: 'approval-over-300', name: 'Approval over RM300', combinator: 'any', atoms: [{ id: 'a2', predicate: 'amount-over', config: { limit: 300, currency: ['MYR'] } }], decision: 'escalate', reasonCode: 'AMOUNT_ABOVE_APPROVAL_THRESHOLD' },
      { id: 'review', name: 'High-risk review', combinator: 'any', atoms: [{ id: 'a3', predicate: 'risk-at-or-above', config: { level: 'high' } }], decision: 'escalate', reasonCode: 'RISK_REVIEW' },
    ],
  },
};

// maxAmount is the cumulative budget and it never resets, so it is sized for many
// baseline and matrix runs (each allowed purchase is small). The per-transaction caps are
// the scenario's rules: A RM500 at OfficeMart, B RM200 at PaperCo.
export const AGENTS = /** @type {const} */ ([
  { key: 'A', signer: 'agentA', body: { name: 'POC Agent A (OfficeMart)', scope: SCOPE, network: 'testnet', currency: 'MYR', maxAmount: 20000, perTxnMax: 500, merchants: ['OfficeMart'], requirePayloadBinding: true, sop: AGENT_A_SOP } },
  { key: 'B', signer: 'agentB', body: { name: 'POC Agent B (PaperCo)', scope: SCOPE, network: 'testnet', currency: 'MYR', maxAmount: 20000, perTxnMax: 200, merchants: ['PaperCo'], requirePayloadBinding: true } },
]);

// Disposable agents for the authority matrix (tools/m4-authority.sh). Each run onboards them afresh, changes their
// mandates (limits, expiry, revocation) and leaves them revoked, so they never share history with A and B, and the
// spend-anomaly floor never sees their test amounts. C has A's controls (RM500 cap, escalation over RM300) for the
// approval, policy-change and revocation rows. D has a RM5 budget for the aggregate-cap race and the expiry rows.
export const DISPOSABLE_AGENTS = /** @type {const} */ ({
  C: { key: 'C', signer: 'agentC', body: { name: 'POC Agent C (authority matrix)', scope: SCOPE, network: 'testnet', currency: 'MYR', maxAmount: 5000, perTxnMax: 500, merchants: ['OfficeMart'], requirePayloadBinding: true, sop: { ...AGENT_A_SOP, title: 'POC Agent C controls' } } },
  D: { key: 'D', signer: 'agentD', body: { name: 'POC Agent D (authority matrix)', scope: SCOPE, network: 'testnet', currency: 'MYR', maxAmount: 5, perTxnMax: 2, merchants: ['OfficeMart'], requirePayloadBinding: true } },
});

/** @param {string} name */
export const signerDir = (name) => `state/signers/${name}`;
/** @param {string} key */
export const agentConfigPath = (key) => `state/agents/${key}.json`;

/** @returns {{ agents: Record<string, { agentDid: string, identityId: string, keyVerified: boolean, signer: string, policyId?: string | null, disposable?: boolean }>, serviceDid?: string, counterpartyId?: string, policyPublicKey?: string, apiBase?: string }} */
export function loadState() {
  return existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { agents: {} };
}

/** @param {string} path @param {unknown} value */
export function writePrivateJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Your own agents (skills/integrate-metamynd-openshell): an operator-written spec file per agent, onboarded by
// `enrol.mjs agent <key> <spec.json>`. The POC's own keys are reserved: A and B are the demo agents, and the authority
// matrix deletes and re-creates C and D on every run.
export const RESERVED_AGENT_KEYS = /** @type {const} */ (['A', 'B', 'C', 'D']);
const AGENT_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SPEC_FIELDS = new Set(['name', 'scope', 'currency', 'perTxnMax', 'maxAmount', 'merchants', 'network', 'sop']);

/** @param {string} key */
export function checkAgentKey(key) {
  if (!AGENT_KEY.test(key)) throw new Error(`agent key must be a letter then up to 31 letters, digits, - or _ (got ${JSON.stringify(key)})`);
  if (/** @type {readonly string[]} */ (RESERVED_AGENT_KEYS).includes(key.toUpperCase())) {
    throw new Error(`agent key ${key} is reserved for the POC's own agents (${RESERVED_AGENT_KEYS.join(', ')}); pick another`);
  }
  return key;
}

/** @param {unknown} list @param {string} what */
export function checkMerchants(list, what) {
  if (!Array.isArray(list) || list.length === 0) {
    // A mandate with no merchant list lifts the merchant restriction entirely: every merchant is allowed.
    throw new Error(`${what} must list at least one merchant (in a MetaMynd mandate an empty list allows every merchant)`);
  }
  const seen = new Set();
  for (const m of list) {
    if (typeof m !== 'string' || !m.trim()) throw new Error(`${what}: every merchant must be a non-empty string`);
    if (seen.has(m)) throw new Error(`${what}: ${m} is listed twice`);
    seen.add(m);
  }
  return /** @type {string[]} */ (list);
}

/**
 * Validates an agent spec and returns the onboarding body (POST /onboarding/agent, without the public key).
 * Payload binding is always required: the purchasing gateway refuses a claim whose body differs from the authorized one.
 * @param {unknown} spec
 * @returns {Record<string, unknown>}
 */
export function parseAgentSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('agent spec must be a JSON object');
  const s = /** @type {Record<string, any>} */ (spec);
  const unknown = Object.keys(s).filter((k) => !SPEC_FIELDS.has(k));
  if (unknown.length) throw new Error(`agent spec: unknown field(s) ${unknown.join(', ')}`);
  if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 100) throw new Error('agent spec: name must be 1-100 characters');
  if (typeof s.scope !== 'string' || !/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(s.scope)) {
    throw new Error('agent spec: scope must be a dotted action name such as office_supplies.purchase (the same as the route\'s action)');
  }
  if (typeof s.currency !== 'string' || !/^[A-Z]{3}$/.test(s.currency)) throw new Error('agent spec: currency must be an ISO 4217 code such as MYR');
  for (const k of ['perTxnMax', 'maxAmount']) {
    if (typeof s[k] !== 'number' || !Number.isFinite(s[k]) || s[k] <= 0) throw new Error(`agent spec: ${k} must be a positive number`);
  }
  if (s.maxAmount < s.perTxnMax) throw new Error('agent spec: maxAmount (the total budget) must be at least perTxnMax');
  checkMerchants(s.merchants, 'agent spec: merchants');
  const network = s.network ?? 'testnet';
  if (network !== 'testnet' && network !== 'mainnet') throw new Error('agent spec: network must be testnet or mainnet');
  if (s.sop !== undefined && (!s.sop || typeof s.sop !== 'object' || typeof s.sop.title !== 'string'
    || !s.sop.documentJson || typeof s.sop.documentJson !== 'object')) {
    throw new Error('agent spec: sop must be { title, documentJson }');
  }
  return {
    name: s.name.trim(), scope: s.scope, network, currency: s.currency, maxAmount: s.maxAmount, perTxnMax: s.perTxnMax,
    merchants: s.merchants, requirePayloadBinding: true, ...(s.sop ? { sop: s.sop } : {}),
  };
}
