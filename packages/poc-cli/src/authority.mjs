// Owner-side helpers for the authority matrix (tools/m4-authority.sh): what a person does at metamynd.ai mid-run,
// such as approving an escalation, changing a mandate's limits or expiry, or revoking it.

/**
 * "+<seconds>" (from now) or an ISO date-time, as an ISO date-time.
 * @param {string} arg
 * @param {number} [now]
 */
export function parseExpiry(arg, now = Date.now()) {
  const rel = /^\+(\d+)$/.exec(arg);
  if (rel) return new Date(now + Number(rel[1]) * 1000).toISOString();
  const t = /^\d{4}-\d{2}-\d{2}T/.test(arg) ? Date.parse(arg) : Number.NaN;
  if (Number.isNaN(t)) throw new Error(`expiry must be +<seconds> or an ISO date-time, got: ${arg}`);
  return new Date(t).toISOString();
}

const LIMIT_KEYS = new Set(['perTxnMax', 'maxAmount', 'merchants']);

/**
 * The body of POST /policy/agents/:ref/mandate-limits, from JSON text. Unknown keys are refused here rather than by the
 * API, so a typo in a matrix row fails loudly instead of changing nothing.
 * @param {string} text
 * @returns {{ perTxnMax?: number, maxAmount?: number, merchants?: string[] }}
 */
export function parseLimits(text) {
  /** @type {unknown} */
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`limits must be JSON, got: ${text}`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('limits must be a JSON object');
  const o = /** @type {Record<string, unknown>} */ (v);
  const keys = Object.keys(o);
  if (keys.length === 0) throw new Error('limits change nothing');
  for (const k of keys) if (!LIMIT_KEYS.has(k)) throw new Error(`unknown limit: ${k}`);
  for (const k of ['perTxnMax', 'maxAmount']) {
    if (k in o && !(typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] > 0)) throw new Error(`${k} must be a positive number`);
  }
  if ('merchants' in o && !(Array.isArray(o.merchants) && o.merchants.every((m) => typeof m === 'string' && m.length > 0))) {
    throw new Error('merchants must be an array of names');
  }
  return /** @type {any} */ (o);
}

/**
 * The mandate a limits or expiry change made current. Such a change reissues the agent's mandate under a new policyId,
 * and a later revocation must name that one, not the superseded original.
 * @param {any} json the API's response body
 * @returns {string | null} null when nothing was reissued (the values were already set)
 */
export function reissuedPolicyId(json) {
  const list = json?.data?.reissued;
  if (!Array.isArray(list) || list.length === 0) return null;
  if (list.length > 1) throw new Error(`expected one reissued mandate, got ${list.length}`);
  const id = list[0]?.policyId;
  if (typeof id !== 'string' || !id) throw new Error('the reissued mandate has no policyId');
  return id;
}

/**
 * The agent DID the adapter journaled for an escalation, from the adapter journal's JSON lines. owner.mjs resolves an
 * escalation only when this is a disposable agent's DID, so the matrix can never approve or deny a real agent's request.
 * @param {string} journalText the concatenated *.jsonl journal files
 * @param {string} escalationId
 * @returns {string | null}
 */
export function escalationAgent(journalText, escalationId) {
  /** @type {Set<string>} */
  const dids = new Set();
  for (const line of journalText.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.kind === 'request' && r.escalationId === escalationId && typeof r.agentDid === 'string') dids.add(r.agentDid);
  }
  if (dids.size > 1) throw new Error(`escalation ${escalationId} is journaled for more than one agent`);
  return dids.size ? [...dids][0] : null;
}

/**
 * One line for the matrix log: "<status> <message>", with the reason code when the API gave one.
 * @param {number} status
 * @param {any} json
 */
export function outcomeLine(status, json) {
  const reason = json?.data?.reasonCode;
  const message = String(json?.message ?? '').replace(/\s+/g, ' ').slice(0, 200);
  return `${status} ${message}${reason && reason !== message ? ` (${reason})` : ''}`;
}

/**
 * The agent's own SOP among those GET /sop/agents/:identityId returned: the one holding the per-transaction cap molecule
 * (id "cap", an amount-over atom). Throws unless exactly one does, so an edit can never land on the wrong document.
 * @param {unknown} sops
 * @returns {{ sopId: string, documentJson: any }}
 */
export function capSop(sops) {
  const found = (Array.isArray(sops) ? sops : []).filter((s) => s?.sopId && capAtom(s.documentJson));
  if (found.length !== 1) throw new Error(`expected exactly one SOP with a "cap" amount-over rule, found ${found.length}`);
  return found[0];
}

/** @param {any} doc */
function capAtom(doc) {
  const molecule = (doc?.molecules ?? []).find((/** @type {any} */ m) => m?.id === 'cap');
  return molecule?.atoms?.find((/** @type {any} */ a) => a?.predicate === 'amount-over') ?? null;
}

/**
 * A copy of the SOP document with its cap rule's limit set to `limit` (a positive number). The input is not changed.
 * @param {any} doc @param {number} limit
 */
export function withSopCap(doc, limit) {
  if (!(typeof limit === 'number' && Number.isFinite(limit) && limit > 0)) throw new Error(`the SOP cap must be a positive number, got: ${limit}`);
  const copy = structuredClone(doc);
  const atom = capAtom(copy);
  if (!atom) throw new Error('the SOP has no "cap" amount-over rule');
  atom.config = { ...atom.config, limit };
  return copy;
}

/**
 * Whether an SOP is assigned to this agent and no other (GET /sop/:sopId/agents), so editing it changes only that agent.
 * @param {unknown} links @param {string} identityId
 */
export function onlyAssignedTo(links, identityId) {
  const ids = new Set((Array.isArray(links) ? links : []).map((l) => l?.agentIdentityId));
  return ids.size === 1 && ids.has(identityId);
}
