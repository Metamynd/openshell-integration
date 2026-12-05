// M5 task 5.1: join one purchase across all four evidence sources (design §7).
//   OpenShell OCSF  --(exact: metadata.correlation_uid == request_id, from OCSF-JSON on OpenShell v0.1.11+;
//                      fallback: sandbox + time window over the shorthand log)-->
//   adapter journal (request_id, agent, authorizationId, MetaMynd eventId)  -->
//   MetaMynd evidence (GET /evidence/:eventId -> decision digest, anchoring; trust-graph evidence path;
//                      public Merkle inclusion proof)  -->
//   purchasing ledger (Idempotency-Key = authorizationId)
// Usage: node packages/poc-cli/bin/evidence.mjs --since <iso> --log <sandbox>=<file> [--log ...]
//          [--ocsf-json <sandbox>=<file> ...] [--require-exact] [--out <path prefix>]
//   --ocsf-json: the supervisor's OCSF-JSON lines for that sandbox; its decisions are joined exactly.
//   --require-exact: fail unless every decision joined by correlation_uid.
// Env: MM_USERNAME, MM_PASSWORD, MM_API (optional), LEDGER_TOKEN. Writes <prefix>.{json,md}, by default docs/report/runs/m5-evidence.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createApi } from '../src/api.mjs';
import { byCorrelationUid, exactJoin, parseOcsfJson, parseShorthand, windowJoin } from '../src/ocsf-join.mjs';

const args = process.argv.slice(2);
const since = args[args.indexOf('--since') + 1];
if (!since) throw new Error('--since <iso timestamp> is required');
/** @type {Map<string, string>} sandbox name -> log file */
const logs = new Map();
/** @type {Map<string, string>} sandbox name -> OCSF-JSON file */
const jsonLogs = new Map();
args.forEach((a, i) => {
  if (a === '--log' || a === '--ocsf-json') { const [n, f] = args[i + 1].split('='); (a === '--log' ? logs : jsonLogs).set(n, f); }
});
const requireExact = args.includes('--require-exact');

// ---- adapter journal
const journal = readdirSync('state/journal').filter((f) => f.endsWith('.jsonl'))
  .flatMap((f) => readFileSync(`state/journal/${f}`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  .filter((r) => r.ts >= since);
const responses = new Map(journal.filter((r) => r.kind === 'response').map((r) => [r.requestId, r.statusCode]));
const requests = journal.filter((r) => r.kind === 'request' && r.action);

// ---- OpenShell OCSF: OCSF-JSON per sandbox (exact join), else shorthand lines (window join)
/** @type {Map<string, Map<string, any[]>>} sandbox name -> correlation_uid -> events */
const exact = new Map();
for (const [name, file] of jsonLogs) {
  const index = byCorrelationUid(parseOcsfJson(readFileSync(file, 'utf8')));
  if (index.size > 0) exact.set(name, index);
  else console.log(`warn  no OCSF-JSON events with a correlation_uid in ${file}; ${name} falls back to the time window`);
}
/** @type {Map<string, Array<{ t: number, line: string }>>} */
const shorthand = new Map();
for (const [name, file] of logs) shorthand.set(name, parseShorthand(readFileSync(file, 'utf8')));
/** @param {any} r a journaled request */
function ocsfFor(r) {
  const index = exact.get(r.sandboxName);
  return index ? exactJoin(r, index) : windowJoin(r, shorthand.get(r.sandboxName) ?? []);
}

// ---- ledger
const ledgerRes = await fetch('http://127.0.0.1:18080/ledger', { headers: { 'x-ledger-token': process.env.LEDGER_TOKEN ?? '' } });
const ledger = ledgerRes.ok ? (await ledgerRes.json()).purchases : [];
const byKey = new Map(ledger.map((/** @type {any} */ p) => [p.idempotencyKey, p]));

// ---- MetaMynd
const api = createApi();
const { authed } = await api.ownerSession(/** @type {string} */ (process.env.MM_USERNAME), /** @type {string} */ (process.env.MM_PASSWORD));
/** @param {any} obj @param {RegExp} re */
const pick = (obj, re) => {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (re.test(k) && (typeof v === 'string' || typeof v === 'number')) return v;
    if (v && typeof v === 'object') { const x = pick(v, re); if (x !== undefined) return x; }
  }
  return undefined;
};
/** @param {string} eventId */
async function metamynd(eventId) {
  const ev = await authed('GET', `/evidence/${encodeURIComponent(eventId)}`, undefined, { allow: [400, 401, 403, 404] });
  const digest = pick(ev.json?.data, /decision_?digest/i);
  const path = digest ? await authed('GET', `/trust-graph/decision/${encodeURIComponent(String(digest))}/evidence-path`, undefined, { allow: [400, 401, 403, 404, 409, 500] }) : null;
  const proofRes = await fetch(`${api.base}/magp/evidence/${encodeURIComponent(eventId)}/proof`);
  const proof = await proofRes.json().catch(() => null);
  return {
    event: ev.status,
    decision: pick(ev.json?.data, /^decision$/i),
    anchorStatus: pick(ev.json?.data, /anchor_?status/i),
    digest: digest ? String(digest).slice(0, 16) : undefined,
    evidencePath: path?.status,
    proof: proofRes.status,
    root: pick(proof?.data, /root/i) !== undefined,
  };
}

const rows = [];
for (const r of requests) {
  const status = responses.get(r.requestId);
  const mm = r.eventId ? await metamynd(r.eventId) : null;
  const purchase = r.authorizationId ? byKey.get(r.authorizationId) : undefined;
  const os = ocsfFor(r);
  rows.push({
    at: r.ts, sandbox: r.sandboxName, requestId: r.requestId, agentDid: r.agentDid, amount: r.amount, merchant: r.merchant,
    decision: r.decision, reason: r.reasonCode ?? r.osReasonCode, authorizationId: r.authorizationId, eventId: r.eventId,
    upstreamStatus: status, ocsf: os, metamynd: mm, ledgerId: purchase?.id,
    joined: {
      ocsf: os.joined,
      metamynd: mm ? mm.event === 200 : null,
      ledger: r.decision === 'allow' ? (status === 201 ? Boolean(purchase) : !purchase) : !purchase,
    },
  });
}

const count = (/** @type {(x: any) => boolean} */ f) => rows.filter(f).length;
const summary = {
  decisions: rows.length,
  allowed: count((x) => x.decision === 'allow'),
  denied: count((x) => x.decision !== 'allow'),
  ocsfJoined: count((x) => x.joined.ocsf),
  ocsfExact: count((x) => x.joined.ocsf && x.ocsf.method === 'correlation_uid'),
  metamyndJoined: count((x) => x.joined.metamynd === true),
  metamyndWithEvent: count((x) => x.metamynd !== null),
  proofsAvailable: count((x) => x.metamynd?.proof === 200),
  ledgerConsistent: count((x) => x.joined.ledger),
};
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'docs/report/runs/m5-evidence';
mkdirSync(dirname(out), { recursive: true });
writeFileSync(`${out}.json`, `${JSON.stringify({ since, summary, rows }, null, 2)}\n`);
const md = [
  '| time (UTC) | sandbox | decision | reason | upstream | OCSF | MetaMynd event / path / proof | ledger |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((x) => `| ${x.at.slice(11, 19)} | ${x.sandbox} | ${x.decision} | ${x.reason ?? ''} | ${x.upstreamStatus ?? '–'} | ${x.joined.ocsf ? `joined (${x.ocsf.method === 'correlation_uid' ? 'request ID' : 'time window'})` : `missing (${x.ocsf.events} ${x.ocsf.method === 'correlation_uid' ? 'events with its request ID' : 'candidates'})`} | ${x.metamynd ? `${x.metamynd.event} / ${x.metamynd.evidencePath ?? '–'} / ${x.metamynd.proof}` : '–'} | ${x.ledgerId ?? (x.joined.ledger ? 'none (correct)' : 'MISSING')} |`),
];
writeFileSync(`${out}.md`, `${md.join('\n')}\n`);
console.log(md.join('\n'));
console.log(JSON.stringify(summary));
const exactOk = !requireExact || summary.ocsfExact === rows.length;
const ok = summary.ocsfJoined === rows.length && summary.ledgerConsistent === rows.length
  && summary.metamyndJoined === summary.metamyndWithEvent && exactOk;
console.log(ok ? `ok    every decision joined across OCSF, the journal, MetaMynd and the ledger (${summary.ocsfExact} of ${rows.length} by request ID)`
  : exactOk ? 'FAIL  some decisions did not join (see the table)'
    : `FAIL  only ${summary.ocsfExact} of ${rows.length} decisions joined OCSF by request ID (--require-exact)`);
process.exit(ok ? 0 : 1);
