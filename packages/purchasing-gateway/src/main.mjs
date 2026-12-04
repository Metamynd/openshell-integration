// Purchasing gateway entry point. Env:
//   GW_BIND (127.0.0.1)  GW_PORT (8443)  GW_TLS_CERT / GW_TLS_KEY (required)
//   GW_UPSTREAM (http://127.0.0.1:18080)  GW_ROUTES (routes.json next to this package)
//   GW_UPSTREAM_AUTHORIZATION_FILE (unset) a file holding the Authorization value the upstream API needs, e.g.
//     "Bearer <key>"; sent on every forwarded request. Unset: the upstream gets no credential (the POC's mock needs none)
//   MM_API (https://metamynd.ai/api/v1)  MM_POLICY_PUBLIC_KEY (required; pinned bundle key)
//   SERVICE_DID (did:key of this gateway)  SERVICE_SIGNER_SOCKET (its agentsafe-signer daemon, role service)
//   PURCHASING_API_TOKEN (required; the bearer OpenShell substitutes from the provider)
//   GW_ALLOWED_AGENTS (required) comma-separated agent DIDs this gateway acts for; any other agent is refused
//     AGENT_NOT_ADMITTED (agentsafe-mcp-guard >= 0.22.0, MAGP §16.3)
//   GW_OWNER_PRINCIPAL (required) the principal DID that owns this gateway's upstream credential; an admitted agent
//     another principal owns is refused GATEWAY_OWNER_MISMATCH. tools/poc-stack.sh reads it from the agents' signed bundles
//   GW_BUNDLE_TTL_MS (0 = off)  cache each agent's policy bundle, at most this long (agentsafe-mcp-guard's bundleCache:
//     dropped on every push from the issuer, and reused only while that push stream is connected)
//   GW_SETTLE_IN_BACKGROUND (1) 0 = settle the hold before answering, as before agentsafe-http-gateway 0.16.0
// Settlement: a 2xx upstream captures, 400/409/413/415/422 (the mock rejected it before any
// effect) release, anything else is marked unknown. Since gateway 0.16.0 it runs after the answer.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createHttpGateway } from '@metamynd/agentsafe-http-gateway';
import { createMcpGuard } from '@metamynd/agentsafe-mcp-guard';
import { createForward, createPurchasingServer } from './gateway.mjs';

const env = process.env;
/** @param {Record<string, unknown>} entry */
const log = (entry) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
/** @param {string} name */
const required = (name) => {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};

const routesPath = env.GW_ROUTES ?? new URL('../routes.json', import.meta.url);
const routes = JSON.parse(readFileSync(routesPath, 'utf8'));
const issuerApi = (env.MM_API ?? 'https://metamynd.ai/api/v1').replace(/\/$/, '');
const bundleTtlMs = Number(env.GW_BUNDLE_TTL_MS ?? 0);
const settleInBackground = env.GW_SETTLE_IN_BACKGROUND !== '0';
const guard = createMcpGuard({
  serviceDid: required('SERVICE_DID'),
  keyProvider: 'daemon',
  daemonSocketPath: required('SERVICE_SIGNER_SOCKET'),
  issuerApi,
  requireAuthorization: true,
  policyPublicKey: required('MM_POLICY_PUBLIC_KEY'),
  requireContextSignature: true,
  allowedAgents: required('GW_ALLOWED_AGENTS').split(',').map((d) => d.trim()).filter(Boolean),
  gatewayOwnerPrincipal: required('GW_OWNER_PRINCIPAL'),
  // agentsafe-mcp-guard >= 0.18.0 caches the bundle itself and retires it on the issuer's push (containment, revocation,
  // rule change), so a contained agent is refused here within about a second rather than after up to the TTL.
  ...(bundleTtlMs > 0 ? { bundleCache: { maxAgeMs: bundleTtlMs } } : {}),
});
const upstreamAuthorization = env.GW_UPSTREAM_AUTHORIZATION_FILE ? readFileSync(env.GW_UPSTREAM_AUTHORIZATION_FILE, 'utf8').trim() : undefined;
if (env.GW_UPSTREAM_AUTHORIZATION_FILE && !upstreamAuthorization) throw new Error('GW_UPSTREAM_AUTHORIZATION_FILE is empty');
const forward = createForward(env.GW_UPSTREAM ?? 'http://127.0.0.1:18080', { authorization: upstreamAuthorization });
// GW_MODE=verify-only (adversarial matrix run B only): no MetaMynd checks at all, just the bearer
// check and forwarding, so the ledger shows exactly what OpenShell + the adapter let through.
const verifyOnly = env.GW_MODE === 'verify-only';
const gateway = verifyOnly
  ? async (/** @type {any} */ req) => ({ ...(await forward({ ...req, headers: { ...req.headers, 'idempotency-key': randomUUID() } })), governance: { decision: 'unverified' } })
  : createHttpGateway({
    guard,
    routes,
    forward,
    denyByDefault: true,
    requirePayloadBinding: true,
    requireContextSignature: true,
    releaseOnStatus: [400, 409, 413, 415, 422],
    settleInBackground,
  });
if (verifyOnly) log({ event: 'WARNING_verify_only_mode', note: 'MetaMynd checks at the gateway are OFF' });
if (!verifyOnly) log({ event: 'latency_options', settleInBackground, bundleTtlMs });

const server = createPurchasingServer({
  gateway,
  bearerToken: required('PURCHASING_API_TOKEN'),
  tls: { cert: readFileSync(required('GW_TLS_CERT')), key: readFileSync(required('GW_TLS_KEY')) },
  log,
});
const host = env.GW_BIND ?? '127.0.0.1';
const port = Number(env.GW_PORT ?? 8443);
server.listen(port, host, () => log({ event: 'listening', host, port, routes: routes.length, serviceDid: env.SERVICE_DID, allowedAgents: guard.allowedAgents, gatewayOwnerPrincipal: guard.gatewayOwnerPrincipal }));
// Settlements still running after their answer get up to 10 s to finish before the process exits (the package's
// stock server.mjs does the same; this gateway runs its own server).
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(async () => {
    if ('drainSettlements' in gateway) {
      log({ event: 'draining_settlements', pending: gateway.pendingSettlements() });
      const left = await gateway.drainSettlements(10_000);
      if (left) log({ event: 'settlements_not_drained', pending: left, note: 'their holds stay committed to the cap' });
    }
    guard.close(); // ends the bundle cache's push streams (a no-op without GW_BUNDLE_TTL_MS)
    process.exit(0);
  }));
}
