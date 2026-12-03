// The owner's side of the authority matrix (tools/m4-authority.sh): what a person does at metamynd.ai mid-run.
//   node packages/poc-cli/bin/owner.mjs approve <escalationId>      approve a held request
//   node packages/poc-cli/bin/owner.mjs deny <escalationId>         refuse a held request
//   node packages/poc-cli/bin/owner.mjs limits <agentKey> '<json>'  change a mandate's perTxnMax / maxAmount / merchants
//   node packages/poc-cli/bin/owner.mjs expiry <agentKey> <+seconds|ISO date-time>
//   node packages/poc-cli/bin/owner.mjs revoke <agentKey>           revoke the agent's current mandate
// Only disposable agents (C, D) are acted on, never A, B or a real agent: limits, expiry and revoke name a disposable
// agent in state/enrolment.json, and approve/deny resolve only an escalation the adapter journaled for one.
// Prints one line, "<HTTP status> <message>", and exits 0 only on success.
// Env: MM_USERNAME, MM_PASSWORD, MM_API (optional). Run from the repo root. Logs in once per run: the session is shared
// through state/owner-session.json (0600, gitignored, at most 10 min old), because the login endpoint is rate-limited.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApi } from '../src/api.mjs';
import { escalationAgent, outcomeLine, parseExpiry, parseLimits, reissuedPolicyId } from '../src/authority.mjs';
import { STATE, loadState, writePrivateJson } from '../src/enrolment.mjs';

const ALLOW = [400, 401, 403, 404, 409, 410, 422];
const JOURNAL_DIR = 'state/journal';

/** @param {string} key */
function disposableAgent(key) {
  const state = loadState();
  const agent = state.agents[key];
  if (!agent) throw new Error(`agent ${key} is not in ${STATE}`);
  if (!agent.disposable) throw new Error(`agent ${key} is not a disposable matrix agent; refusing to change its mandate`);
  return { state, agent };
}

async function main() {
  const [cmd, a1, a2] = process.argv.slice(2);
  const { MM_USERNAME, MM_PASSWORD } = process.env;
  if (!MM_USERNAME || !MM_PASSWORD) throw new Error('MM_USERNAME and MM_PASSWORD are required (see .env.poc)');
  const api = createApi();
  /** @type {Awaited<ReturnType<typeof api.ownerSession>>['authed'] | undefined} */
  let authed;
  const owner = async () => (authed ??= (await api.ownerSession(MM_USERNAME, MM_PASSWORD)).authed);

  /** @type {{ status: number, json: any }} */
  let res;
  if ((cmd === 'approve' || cmd === 'deny') && a1) {
    const journal = existsSync(JOURNAL_DIR)
      ? readdirSync(JOURNAL_DIR).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(JOURNAL_DIR, f), 'utf8')).join('\n')
      : '';
    const did = escalationAgent(journal, a1);
    const owners = Object.values(loadState().agents).filter((a) => a.disposable).map((a) => a.agentDid);
    if (!did || !owners.includes(did)) throw new Error(`escalation ${a1} was not raised by a disposable matrix agent; refusing to resolve it`);
    res = await (await owner())('POST', `/policy/escalations/${encodeURIComponent(a1)}/resolve`,
      { decision: cmd, note: `openshell-poc authority matrix: ${cmd}` }, { allow: ALLOW });
  } else if ((cmd === 'limits' || cmd === 'expiry') && a1 && a2) {
    const { state, agent } = disposableAgent(a1);
    const body = cmd === 'limits' ? parseLimits(a2) : { expiresAt: parseExpiry(a2) };
    res = await (await owner())('POST', `/policy/agents/${encodeURIComponent(agent.agentDid)}/mandate-${cmd}`, body, { allow: ALLOW });
    if (res.status === 200) {
      const id = reissuedPolicyId(res.json);
      if (id) {
        agent.policyId = id;
        writePrivateJson(STATE, state);
      }
    }
  } else if (cmd === 'revoke' && a1) {
    const { agent } = disposableAgent(a1);
    if (!agent.policyId) throw new Error(`agent ${a1} has no recorded policyId`);
    res = await (await owner())('POST', `/policy/mandate/${encodeURIComponent(agent.policyId)}/revoke`,
      { reason: 'openshell-poc authority matrix' }, { allow: ALLOW });
    // The route answers 200 with success:false when it revoked nothing (already revoked).
    if (res.status === 200 && res.json?.success === false) res = { ...res, status: 409 };
  } else {
    throw new Error('usage: owner.mjs approve|deny <escalationId> | limits <agentKey> <json> | expiry <agentKey> <+seconds|ISO> | revoke <agentKey>');
  }
  console.log(outcomeLine(res.status, res.json));
  if (res.status !== 200) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(`FAIL  ${/** @type {Error} */ (err).message}`);
  process.exit(1);
}
