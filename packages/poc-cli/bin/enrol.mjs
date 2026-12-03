// POC enrolment against the hosted MetaMynd tenant (build plan task 1.3). Idempotent.
//   node packages/poc-cli/bin/enrol.mjs keygen <signer>   one-shot generate-key on the signer's admin socket
//   node packages/poc-cli/bin/enrol.mjs enrol             onboard agents A and B (BYOK), prove key possession,
//                                                         derive the gateway's did:key, register it as a counterparty
//   node packages/poc-cli/bin/enrol.mjs enrol-disposable <C|D> <run label>
//                                                         onboard a fresh disposable agent for tools/m4-authority.sh
// Env: MM_USERNAME, MM_PASSWORD, MM_API (optional). Run from the repo root; state goes to state/.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { buildDidKey } from '@metamynd/agentsafe-mcp-guard/did';
import { createApi } from '../src/api.mjs';
import { daemonRequest } from '../src/daemon.mjs';
import { AGENTS, DISPOSABLE_AGENTS, STATE, agentConfigPath, loadState, signerDir, writePrivateJson } from '../src/enrolment.mjs';

const SPKI_ED25519_PREFIX = '302a300506032b6570032100';

/** @param {string} name */
async function keygen(name) {
  const out = `${signerDir(name)}/public.hex`;
  if (existsSync(out)) {
    console.log(`ok    ${name}: key already generated (${out})`);
    return;
  }
  const { publicKeyHex } = await daemonRequest(`${signerDir(name)}/signer-admin.sock`, 'generate-key', { allowRekey: false });
  if (!/^302a300506032b6570032100[0-9a-f]{64}$/.test(publicKeyHex)) throw new Error(`unexpected public key format from ${name}: ${publicKeyHex}`);
  writeFileSync(out, `${publicKeyHex}\n`);
  console.log(`ok    ${name}: generated key ${publicKeyHex.slice(-16)}…`);
}

/** @param {string} name */
const publicKeyOf = (name) => readFileSync(`${signerDir(name)}/public.hex`, 'utf8').trim();

async function enrol() {
  const { MM_USERNAME, MM_PASSWORD } = process.env;
  if (!MM_USERNAME || !MM_PASSWORD) throw new Error('MM_USERNAME and MM_PASSWORD are required (see .env.poc)');
  const api = createApi();
  await api.login(MM_USERNAME, MM_PASSWORD);
  const state = loadState();
  state.apiBase = api.base;

  for (const agent of AGENTS) await onboard(api, state, agent);

  const gwKey = publicKeyOf('gw');
  if (!gwKey.startsWith(SPKI_ED25519_PREFIX)) throw new Error('gateway key is not an Ed25519 SPKI key');
  state.serviceDid = buildDidKey(Buffer.from(gwKey.slice(SPKI_ED25519_PREFIX.length), 'hex'));
  writeFileSync(`${signerDir('gw')}/did.txt`, `${state.serviceDid}\n`);

  const { json: list } = await api.call('GET', '/policy/counterparties');
  const existing = (list?.data?.counterparties ?? []).find((/** @type {any} */ c) => c.did === state.serviceDid && c.status !== 'revoked');
  if (existing) {
    state.counterpartyId = existing.counterpartyId;
    console.log(`ok    purchasing gateway already registered as counterparty ${state.serviceDid}`);
  } else {
    const { json } = await api.call('POST', '/policy/counterparties', {
      did: state.serviceDid, label: 'openshell-poc-purchasing-gateway', merchants: ['OfficeMart', 'PaperCo'], confirmEnforcementChange: true,
    });
    state.counterpartyId = json.data.counterpartyId;
    console.log(`ok    purchasing gateway registered as counterparty ${state.serviceDid} (tenant is now registered-counterparty only)`);
  }

  if (!state.policyPublicKey) {
    const { json } = await api.call('GET', '/magp/policy/pubkey');
    state.policyPublicKey = json.data.publicKey;
  }
  writePrivateJson(STATE, state);
  console.log(`ok    enrolment written to ${STATE}`);
}

/**
 * Onboard one agent (BYOK) and prove key possession. Idempotent: an agent already in the state is only re-verified.
 * @param {ReturnType<typeof createApi>} api
 * @param {ReturnType<typeof loadState>} state
 * @param {{ key: string, signer: string, body: Record<string, unknown> }} agent
 * @param {{ disposable?: boolean }} [opts]
 */
async function onboard(api, state, agent, opts = {}) {
  let entry = state.agents[agent.key];
  if (!entry) {
    const { json } = await api.call('POST', '/onboarding/agent', { ...agent.body, publicKey: publicKeyOf(agent.signer) });
    const config = json.data;
    writePrivateJson(agentConfigPath(agent.key), config);
    entry = {
      agentDid: config.agentDid, identityId: config.identityId, keyVerified: Boolean(config.keyVerified), signer: agent.signer,
      policyId: config.mandate?.policyId ?? null, ...(opts.disposable ? { disposable: true } : {}),
    };
    state.agents[agent.key] = entry;
    state.policyPublicKey ??= config.issuer?.policyKey;
    writePrivateJson(STATE, state);
    console.log(`ok    agent ${agent.key} onboarded: ${entry.agentDid}`);
  } else {
    console.log(`ok    agent ${agent.key} already onboarded: ${entry.agentDid}`);
  }

  if (!entry.keyVerified) {
    const config = JSON.parse(readFileSync(agentConfigPath(agent.key), 'utf8'));
    let challenge = config.challenge;
    let res = challenge ? await verify(api, agent.signer, entry.identityId, challenge) : { status: 400 };
    if (res.status !== 200) {
      const regen = await api.call('POST', `/agent-identity/${entry.identityId}/regenerate-challenge`, {});
      challenge = regen.json?.data?.challenge;
      res = await verify(api, agent.signer, entry.identityId, challenge);
    }
    if (res.status !== 200) throw new Error(`agent ${agent.key}: key verification failed (${res.status}): ${res.json?.message}`);
    entry.keyVerified = true;
    writePrivateJson(STATE, state);
    console.log(`ok    agent ${agent.key} proved key possession`);
  }
}

/**
 * Onboard a fresh disposable agent (C or D) for one authority-matrix run. Its signer must hold a key generated for this
 * run: the previous run's agent is dropped from the state first, so it is never reused.
 * @param {string} key
 * @param {string} runLabel
 */
async function enrolDisposable(key, runLabel) {
  const def = DISPOSABLE_AGENTS[/** @type {keyof typeof DISPOSABLE_AGENTS} */ (key)];
  if (!def) throw new Error(`no disposable agent ${key} (expected one of ${Object.keys(DISPOSABLE_AGENTS).join(', ')})`);
  const { MM_USERNAME, MM_PASSWORD } = process.env;
  if (!MM_USERNAME || !MM_PASSWORD) throw new Error('MM_USERNAME and MM_PASSWORD are required (see .env.poc)');
  const state = loadState();
  if (!state.serviceDid || !state.counterpartyId) throw new Error('no purchasing-gateway counterparty in state/enrolment.json; run: bash tools/m1-enrol.sh');
  const api = createApi();
  await api.login(MM_USERNAME, MM_PASSWORD);
  delete state.agents[key];
  writePrivateJson(STATE, state);
  await onboard(api, state, { ...def, body: { ...def.body, name: `${def.body.name} ${runLabel}` } }, { disposable: true });
}

/** @param {ReturnType<typeof createApi>} api @param {string} signer @param {string} identityId @param {string} challenge */
async function verify(api, signer, identityId, challenge) {
  const { signature } = await daemonRequest(`${signerDir(signer)}/signer.sock`, 'sign-key-control-challenge', { challenge });
  return api.call('POST', `/agent-identity/${identityId}/verify-key`, { signature }, { allow: [400, 401, 409, 410] });
}

const [cmd, arg, arg2] = process.argv.slice(2);
try {
  if (cmd === 'keygen' && arg) await keygen(arg);
  else if (cmd === 'enrol') await enrol();
  else if (cmd === 'enrol-disposable' && arg && arg2) await enrolDisposable(arg, arg2);
  else throw new Error('usage: enrol.mjs keygen <signer> | enrol | enrol-disposable <C|D> <run label>');
} catch (err) {
  console.error(`FAIL  ${/** @type {Error} */ (err).message}`);
  process.exit(1);
}
