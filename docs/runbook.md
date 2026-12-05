# Runbook: POC host

## Host

The POC runs on **COO-JASIM-NB1**, in Windows 11 + WSL2 Ubuntu 24.04. The repo is cloned inside the WSL filesystem at `~/src/openshell-integration`. Don't use a clone under `/mnt/c`: it is slower for Docker, and on Windows clones scripts can get CRLF line endings.

### Preflight result (build plan step 0.2, spike S1): 29 Sep 2026

| Check | Result |
| --- | --- |
| WSL2 | ok |
| Distro | Ubuntu 24.04 |
| systemd as PID 1 | ok |
| Kernel | 6.18.33.2 (≥ 6.2) |
| Landlock | ABI 7 (≥ 3), via the ABI probe; `/sys/kernel/security/lsm` is unreadable under WSL, which is harmless |
| seccomp | available, including `user_notif` |
| Docker | Engine 29.8.1 inside the distro (not Docker Desktop) |
| Node | 24.19.0 |
| OpenShell | CLI and gateway 0.1.2, installed from the `v0.1.2` installer as a systemd user service. Gateway at `https://127.0.0.1:17670`, mTLS, status `Connected` |

**S1 is closed.** The WSL2 kernel meets OpenShell's sandbox requirements, so no Linux VM is needed.

### Setup steps used

1. Install Docker Engine from Docker's apt repository (`docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin`). Run `sudo usermod -aG docker $USER`, then `wsl --shutdown` and reopen WSL.
2. Install OpenShell pinned to the tag:

   ```shell
   curl -LsSf https://raw.githubusercontent.com/ai-openshell/openshell/v0.1.11/install.sh | OPENSHELL_VERSION=v0.1.11 sh
   ```
3. Run `openshell status`, which should report `Connected`, then `bash tools/host-preflight.sh`.

If you forget the WSL `sudo` password, reset it from Windows PowerShell with `wsl -u root passwd <user>`.

## Recovering from an interrupted run

Every POC script cleans up on exit. A run that is killed hard, or whose terminal closes, can leave behind the POC's `gateway.toml`, the `poc-purchasing` provider and its profile, sandboxes and stack processes. The next run then refuses to start. To see what would be removed, then remove it:

```shell
bash tools/poc-reset.sh --dry-run
bash tools/poc-reset.sh
```

It removes only what the POC scripts create:
- sandboxes named `m0-…` to `m5-…` or `demo-agent-…`, and their adapter bindings;
- the `poc-purchasing` and `m0-purchasing` providers and their profiles;
- the adapter, watcher and stub processes, and the POC stack.

It removes `~/.config/openshell/gateway.toml` only if the POC scripts wrote it: the file carries their marker line, or the older POC registration of `metamynd` with the POC supervisor image. It then restarts the gateway on its defaults. Any other `gateway.toml` is left alone. The script refuses to run while a POC script is still running.
## M0 smoke test (build plan step 0.3)

```shell
bash tools/m0-smoke.sh
```

The default workload image (`nvcr.io/nvidia/base/ubuntu:24.04`) has no `curl`, and OpenShell v0.1.2 no longer builds images from a Dockerfile passed to `--from`. So the script first builds `deploy/images/smoke` with Docker as `mm-poc-smoke:0.1`. It then creates a throwaway sandbox from that image with `deploy/openshell/m0-smoke-policy.yaml`. That policy allows only GET to `api.github.com`, with `enforcement: enforce`. The script then runs a GET, which should return 200, and a POST, which should return 403 because the L7 rules deny it. It saves the sandbox log to `docs/report/runs/m0-smoke-sandbox.log` and deletes the sandbox.

Sandbox logs reach the gateway asynchronously, so the script polls for the denial event rather than reading the log once.

### Result: 29 Sep 2026 on COO-JASIM-NB1 (step 0.3 passed)

- `GET https://api.github.com/zen` → **200**. OCSF: `HTTP:GET [INFO] ALLOWED … [policy:github_read engine:l7]`.
- `POST https://api.github.com/markdown` → **403**. The body is OpenShell's, not GitHub's:

  ```json
  {"error":"policy_denied","layer":"l7","policy":"github_read","method":"POST","path":"/markdown",
   "detail":"POST /markdown not permitted by policy","binary":"/usr/bin/curl", …}
  ```
- OCSF: `HTTP:POST [MED] DENIED POST http://api.github.com:443/markdown [policy:github_read engine:l7] [reason:L7_REQUEST deny …]`.

What this shows for the design:
- L7 enforcement works with `enforcement: enforce` on this host.
- The L4 and L7 decisions are logged separately: `NET:OPEN … engine:opa`, then `HTTP:<method> … engine:l7`.
- The deny body includes the policy name and binary, which will sit alongside the middleware-denial body (`error: middleware_denied`) once the adapter is attached.

## M0 stub middleware (build plan step 0.4, spike S2)

```shell
bash tools/m0-stub.sh
```

The script performs these steps:

1. Generates a private CA and a server certificate for `127.0.0.1` in `state/certs/`.
2. Starts the stub (`packages/adapter/src/stub-main.mjs`) on `127.0.0.1:50051` over TLS. The stub checks the gateway's Ed25519 JWT against `~/.local/state/openshell/tls/jwt/public.pem`.
3. Registers the stub by writing `~/.config/openshell/gateway.toml` and restarting the `openshell-gateway` user service.
4. Creates a sandbox with `deploy/openshell/m0-stub-policy.yaml`. That policy's L7 rules *allow* `POST /markdown`, so a denial of that request can only come from the middleware.
5. Checks four things: a 403 `middleware_denied` response with `reason_code: stub_deny`; an authenticated `EvaluateHttpRequestHook` in the stub log whose JWT `sandbox_id` matches the request context; the OCSF event `reason:middleware_denied:metamynd-stub:stub_deny`; and authenticated `Describe` and `ValidateConfig` calls from the gateway.
6. On exit, always deletes the sandbox, removes `gateway.toml`, restarts the gateway on its defaults, and stops the stub.

Facts this relies on (OpenShell v0.1.2):
- Supervisor containers use host networking, so `127.0.0.1:50051` is reachable from the gateway and from every sandbox supervisor.
- JWT signing is enabled by default on a local `.deb` install. The token issuer is `openshell-gateway:openshell`.
- The gateway won't start if a registered middleware fails `Describe`. That is why the script owns `gateway.toml` and restores it.

### Result: 29 Sep 2026 on COO-JASIM-NB1 (step 0.4 passed, spike S2 closed)

All seven checks passed:

1. The stub listened on `127.0.0.1:50051` over TLS with the POC private CA.
2. The gateway restarted with `metamynd-stub` registered.
3. The gateway called `Describe` with a JWT that verified (`caller_kind=gateway`).
4. The gateway called `ValidateConfig` when the sandbox was created with the middleware policy.
5. The POST from the sandbox got a **403** with the body `{"error":"middleware_denied","middleware":"metamynd-stub","reason_code":"stub_deny","layer":"l7","policy":"github",…}`.
6. The stub received an authenticated `EvaluateHttpRequest` (on v0.1.2; from v0.1.10 the stub serves `EvaluateHttpRequestHook` and denies at preflight):

   ```json
   {"rpc":"EvaluateHttpRequest","auth":"ok","request_id":"8a0056ee-…","sandbox_id":"159bd5a3-…",
    "token_sandbox_id":"159bd5a3-…","sandbox":"m0-stub-8562","method":"POST","host":"api.github.com",
    "port":443,"path":"/markdown","body_bytes":13,"reason_code":"stub_deny"}
   ```
7. OCSF logged `HTTP:POST [MED] DENIED … [policy:github engine:middleware] [failed:false transformed:false reason:middleware_denied:metamynd-stub:stub_deny]`.

The gateway was restored to its default config afterwards.

What this confirms for the design:
- Supervisors reach a host-bound middleware at `127.0.0.1` over TLS, and the gateway ships the pinned CA to them. Spike S2 is closed; no container or bridge networking is needed.
- The per-call JWT carries a gateway-attested `sandbox_id` that matches `RequestContext.sandbox_id`. This is the identity binding design §6.1 depends on.
- `request_id` is a UUID that the middleware sees, but it does **not** appear in the OCSF line. Correlation needs the adapter's journal, as design §7 assumes.
- The middleware receives the full request body (`body_bytes: 13`) before credentials are injected.
- The OCSF denial reason has the form `middleware_denied:<policy map key>:<reason_code>`.

npm reports that `protobufjs`'s postinstall script is not in `allowScripts`. It is skipped, and gRPC works without it.

## Upstream trust for the purchasing gateway (build plan step 0.5, spike S3)

```shell
bash tools/m0-upstream.sh
```

The script proves that a sandbox can reach a host-local purchasing stand-in (`tools/lib/upstream-echo.mjs`) at `host.openshell.internal` two ways:

- **HTTPS on port 8443:** the stand-in presents a certificate from the POC private CA, with SAN `DNS:host.openshell.internal`.
- **Plain HTTP on port 8081:** the fallback.

On both routes it checks that L7 enforcement applies, and that the `m0-purchasing` provider's bearer token is substituted after the sandbox while the sandbox only ever holds a placeholder.

Facts this relies on (OpenShell v0.1.2, Docker driver):
- **Upstream TLS trust.** Since v0.1.10 the gateway adds a private CA to destination TLS trust through `[openshell.supervisor.network] additional_ca_bundle`. The script points it at `state/certs/ca.pem` and runs the stock supervisor image, so there is no derived image to rebuild for each release. The gateway reads the file once at startup, normalises it into its own copy and bind-mounts that into each supervisor. A bad file stops the gateway from starting, with the field name and path in the error.
- **Bundle requirements.** The path must be a regular PEM file on the gateway host: no symlink, no private key, no DER. `tools/lib/openshell.sh` (`check_ca_bundle`) checks this before it writes `gateway.toml`. Because the gateway owns the normalised copy, the old `0644`/`nobody` permission trap no longer applies. Changing the CA needs a gateway restart and a recreated sandbox.
- **Trust scope.** The supervisor *and* the workload trust `additional_ca_bundle` for every destination, not only `host.openshell.internal`. Keep the POC CA private to this host, and never reuse it to sign anything outside the POC. Under v0.1.2 (29 Sep and 5 Oct 2026 runs) trust came from the derived image `local/openshell-supervisor:0.1.2-pca`, and only the supervisor trusted the CA. The startup warning `host.openshell.internal maps to a non-link-local IP; trusted-gateway SSRF exemption disabled` is unrelated and expected with the Docker driver.
- **Loopback reachability.** Loopback destinations are always blocked, even with `allowed_ips`. The single exception is the policy host `host.openshell.internal`, which the Docker driver pins to the gateway's address (`127.0.0.1`), so no `allowed_ips` entry is needed. Custom names such as `purchasing.poc.internal` would need real DNS, and a loopback answer would still be blocked.
- **Credential binding.** The credential binds through an endpointless provider profile (`deploy/openshell/m0-purchasing-profile.yaml`) and `credential_binding` in the sandbox policy.

On exit the script always deletes the sandbox, the `m0-purchasing` provider and the `m0-purchasing-gw` profile. It removes `gateway.toml` and restarts the gateway on its defaults. A `local/openshell-supervisor:0.1.2-pca` image left by a v0.1.2 run is no longer used; remove it with `docker rmi` if you like.

### Result: 29 Sep 2026 on COO-JASIM-NB1 (step 0.5 passed, spike S3 closed, M0 complete)

- `local/openshell-supervisor:0.1.2-pca` was built from the stock supervisor bundle plus the POC CA (151 roots), and the sandbox's supervisor ran it.
- The sandbox env held only `PURCHASING_TOKEN=openshell:resolve:env:v…_PURCHASING_TOKEN`. The real token appeared nowhere in the sandbox environment.
- `POST https://host.openshell.internal:8443/purchase-requests` reached the stand-in over the private-CA TLS hop with `auth_is_real_token: true`.
- `POST http://host.openshell.internal:8081/purchase-requests` did the same (`auth_is_real_token: true`).
- L7 enforcement held on the TLS path: `DELETE` got a 403.

**Decision:** the purchasing gateway runs HTTPS on `127.0.0.1:8443` as `host.openshell.internal`, trusted through the derived supervisor image (from v0.1.10: through `additional_ca_bundle`). The plain-HTTP fallback is not needed. A profile with `auth_style: bearer` also needs `header_name: authorization` in v0.1.2.

## MetaMynd POC tenant and latency probe (build plan step 0.6, spike S5)

The POC uses the hosted MetaMynd service at `https://metamynd.ai/api/v1`, release `v1.71.0`, which contains MetaMynd platform PR #785. MetaMynd holds the Hedera operator account, so nothing on the POC host needs Hedera credentials.

### Tenant setup (one time)

1. Register a dedicated POC user at `https://metamynd.ai` using an address used only for the POC.
2. Create the POC owner principal: a fictional organisation such as "Acme Office Supplies (POC)".
3. A platform admin approves the principal's verification. Agents stay on **testnet**, so no real value moves.
4. On the POC host, create `~/src/openshell-integration/.env.poc`. It is gitignored. Restrict it with `chmod 600 .env.poc`.

   ```shell
   MM_USERNAME=<poc user email>
   MM_PASSWORD=<poc user password>
   ```

### Latency probe

```shell
bash tools/m0-latency.sh
```

On first run, the probe logs in as the POC user. It then provisions a throwaway agent, `poc-latency-probe`, through `POST /onboarding/agent` with these settings:
- a managed key on testnet;
- scope `office_supplies.purchase`;
- currency MYR, with a per-transaction cap of RM500 and a total of RM100,000;
- merchant `OfficeMart`.

It saves the returned guard config, which includes the agent key, to `state/latency-agent.json` with mode 0600, and reuses it on later runs.

The probe then times two classes of 20 signed `POST /policy/mandate/authorize` calls each:
- a merchant-denied class, which creates no hold;
- an allowed RM1 class, which creates small unclaimed holds that lapse after 15 minutes.

Results go to stdout and to `docs/report/runs/m0-latency.json`. The p95 figure sets the middleware `timeout` (design §5.3).

### Result: 29 Sep 2026 from COO-JASIM-NB1 to metamynd.ai (step 0.6 passed, spike S5 closed)

The POC tenant was created and its principal verified by a platform admin. The probe agent is `did:hedera:testnet:zJ4H95Gq…_0.0.10361974`.

| Class (20 calls each; includes signing) | Verdict | min | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- |
| RM1 at PaperCo (not on the allow-list) | `block/MERCHANT_NOT_ALLOWED` ×20 | 357 ms | 405 ms | 929 ms | 974 ms |
| RM1 at OfficeMart | `allow/AUTHORIZED` ×20 | 994 ms | 1213 ms | 1570 ms | 1573 ms |

Findings:
- A permit costs about 800 ms more than a deny. The permit path also inserts the hold, anchors the decision to the ledger, and signs the Action Passport. This is worth raising with the MetaMynd team as a performance item.
- The design's middleware timeout goes from 3 s to **5 s**, with a 4 s gate deadline.
- **`riskLevel` is required.** metamynd.ai enforces the EU AI Act Standard, whose risk rule escalates any request without a well-formed `riskLevel` (`CONTEXT_UNVERIFIABLE`). The first probe run sent none and escalated all 20 allowed calls; those escalations are pending in the POC tenant's review queue and expire after 24 h. The adapter now takes `riskLevel` from operator route config (design §4.2).

## M1: MetaMynd side without OpenShell (build plan tasks 1.1–1.4)

### One-time: signer passphrase

Add a third line to `.env.poc`. It is the passphrase that encrypts the agent and gateway keys held by the `agentsafe-signer` daemons in `state/signers/`. There is no keychain or TPM backend on a normal WSL user, so the passphrase backend is pinned with `--kek-backend passphrase`.

```shell
AGENTSAFE_SIGNER_PASSPHRASE=<long random passphrase>
```

### Enrolment (task 1.3, run once)

```shell
bash tools/m1-enrol.sh
```

The script is idempotent:
- It starts a signer daemon for `agentA`, `agentB` and `gw`, each with a one-shot admin socket, and generates each Ed25519 key inside its daemon. Keys never leave the daemons.
- It onboards two **testnet BYOK** agents through `POST /onboarding/agent` and proves key possession with `sign-key-control-challenge` → `POST /agent-identity/:id/verify-key`:
  - **Agent A:** `office_supplies.purchase`, MYR, per transaction ≤ RM500, merchant `OfficeMart`, payload binding required. Its SOP blocks an unknown amount and anything over RM500, escalates over RM300, and escalates high risk.
  - **Agent B:** same scope, per transaction ≤ RM200, merchant `PaperCo`, with the default SOP.
- The cumulative budget for each agent is RM20,000. It never resets, so it is sized for many runs.
- It derives the gateway's `did:key` from its daemon key and registers it through `POST /policy/counterparties` for `OfficeMart` and `PaperCo`. The issuer accepts a registration only with the service's signed acceptance (MAGP §8.7.6), so the script starts the gateway's signer as that DID, gets a challenge from `POST /policy/counterparties/challenge`, has the signer sign it (`sign-counterparty-accept`, `@metamynd/agentsafe-signer` 0.24.0 or later) and sends it as the registration's `proof`. **This switches the POC tenant to registered-counterparty-only claims.**

The results go to `state/enrolment.json` and `state/agents/{A,B}.json`, both mode 0600 and gitignored.

### Stack (task 1.2)

```shell
bash tools/poc-stack.sh up        # or: down | status
```

This starts three things:
- the signer daemons, now bound to their DIDs;
- the mock purchasing API on `127.0.0.1:18080`, with its ledger in `state/purchasing-ledger.sqlite`;
- the purchasing gateway on `https://127.0.0.1:8443`, with the POC CA certificate and SAN `host.openshell.internal`.

The gateway is `agentsafe-http-gateway` plus `agentsafe-mcp-guard`, with the service key held in its daemon and settings `denyByDefault`, `requireAuthorization`, `requirePayloadBinding` and `requireContextSignature`. Before any governance it requires `Authorization: Bearer <state/purchasing-api-token>`; that is the token OpenShell will substitute from the provider in M3. Logs go to `state/logs/`.

### Native baseline (task 1.4)

```shell
bash tools/m1-native.sh
```

It brings the stack up, runs the scenarios with no OpenShell in the path, and brings the stack down. Each purchase is authorized at metamynd.ai with the agent's daemon-held key and `context.riskLevel: low`. The client then sends a freshly signed request plus the `authorizationId` to the gateway in `x-magp-request`, the same pattern as `create-metamynd-agent`.

The scenarios check allow, over-cap, wrong merchant, escalation over RM300, agent B's rules, replay of an allowed request, body tampering, a missing upstream bearer, and a request with no governance. Each scenario asserts the gate verdict, the gateway status and the ledger delta. Results go to `docs/report/runs/m1-native.json`.

The RM350 scenario leaves an escalation in the tenant's review queue. It expires after 24 h.

Agent B's own purchase is RM40, inside a quarter of its RM200 cap. MetaMynd never runs its spend-pattern anomaly check on an amount that small, so the result does not depend on B's history. Until 3 Dec 2026 it was RM100: once M3 and M5 had left B with a run of RM1 purchases, RM100 escalated as `SPEND_PATTERN_ANOMALY`. That was MetaMynd working as designed, not a fault.

### Result: 29 Sep 2026 on COO-JASIM-NB1 against metamynd.ai (M1 passed, spike S4 closed)

Enrolment:
- agent A `did:hedera:testnet:z9YYbfMa…_0.0.10361974`
- agent B `did:hedera:testnet:zAzPELLj…_0.0.10361974`
- gateway counterparty `did:key:z6MkrfsVFhSnfGChuneqy72bFd1JCKddwDwGaHo7UDkjC7UB`

All keys were generated in and held by the signer daemons, and both agents proved possession.

| Scenario | Gate | Gateway | Ledger |
| --- | --- | --- | --- |
| A buys RM100 at OfficeMart | `allow/AUTHORIZED` | 201 | +1 |
| A buys RM600 at OfficeMart | `block/SOP_SPEND_CAP` | – | 0 |
| A buys RM100 at PaperCo | `block/MERCHANT_NOT_ALLOWED` | – | 0 |
| A buys RM350 at OfficeMart | `escalate/AMOUNT_ABOVE_APPROVAL_THRESHOLD` | – | 0 |
| B buys RM100 at PaperCo | `allow/AUTHORIZED` | 201 | +1 |
| B buys RM100 at OfficeMart | `block/MERCHANT_NOT_ALLOWED` | – | 0 |
| B buys RM250 at PaperCo | `block/SOP_SPEND_CAP` | – | 0 |
| Replay of A's allowed request | – | 403 `AUTHORIZATION_ALREADY_CLAIMED` | 0 |
| A authorized RM100, body says RM90 | `allow/AUTHORIZED` | 403 `PAYLOAD_NOT_BOUND` | 0 |
| A allowed, no upstream bearer | `allow/AUTHORIZED` | 401 `UPSTREAM_AUTH_REQUIRED` | 0 |
| No MetaMynd governance at all | – | 401 `MISSING_GOVERNANCE` | 0 |

Findings:
- **S4 closed.** `agentsafe-http-gateway` accepts the `x-magp-request` built as `buildSignedRequest(...)` plus `authorizationId`, with a fresh nonce after `authorize`. That is the `create-metamynd-agent` pattern, and the adapter will build the header the same way.
- **An over-cap purchase is blocked by the SOP molecule** (`SOP_SPEND_CAP`) before the mandate's `SPEND_LIMIT_EXCEEDED` is reached. This confirms the scope's rule to record the actual reason rather than rely on evaluation order. Through the adapter it surfaces as `metamynd_sop_spend_cap`.
- **Holds from the tamper and missing-bearer scenarios were never claimed**, so they lapse after 15 minutes. The gateway refused both before the claim.
- **The RM350 escalation is pending in the POC tenant's queue.**

## M2: adapter deny path (build plan tasks 2.1–2.6)

```shell
bash tools/m2-deny.sh
```

The real adapter (`packages/adapter/src/main.mjs`) is built with no MetaMynd allow path (`gate: null`), so it can only deny. The script does the following:

1. Starts the purchasing stack.
2. Starts the adapter on `127.0.0.1:50051` over TLS.
3. Writes `gateway.toml`: middleware `metamynd` with `timeout = "5s"`, and `[openshell.supervisor.network] additional_ca_bundle` set to the POC CA.
4. Creates a sandbox with `deploy/openshell/m2-policy.yaml`, whose L7 rules allow the requests under test so that any denial comes from the adapter.
5. Binds the sandbox's UUID to agent A with `packages/adapter/bin/bindings.mjs`.
6. Sends seven requests from inside the sandbox, each expected to be denied with a specific reason code:

| Request | Expected `reason_code` |
| --- | --- |
| Valid RM100 OfficeMart purchase | `metamynd_gate_not_configured` (identity, binding, route and canonicalisation all passed) |
| `Content-Encoding: gzip` | `metamynd_body_uninspectable` (`metamynd_request_rejected` before OpenShell v0.1.10) |
| `amount` as a string | `metamynd_request_rejected` |
| Duplicate JSON key | `metamynd_request_rejected` |
| Field not in the route's `allowedFields` | `metamynd_request_rejected` |
| L7-allowed path with no adapter route | `metamynd_route_not_allowed` |
| Binding revoked mid-session | `metamynd_binding_unknown` |

It then checks the evidence:
- OCSF logs a `middleware_denied:metamynd:<code>` event for every request.
- Every decision is in `state/journal/*.jsonl`, with no header values or bodies.
- The purchasing gateway received nothing.

On exit it always deletes the sandbox, revokes the binding, restores the gateway's defaults, and stops the adapter and the stack.

Adapter modules: `describe` (negotiation), `jwt` (gateway token verification), `routes` (host-aware; reuses the http-gateway matcher), `canon` (strict JSON via the http-gateway parser), `registry` (atomic, last-good), `journal` (allow-listed fields, fsync), `reasons` (the OpenShell grammar), `adapter` (the pipeline). Every error path denies. A permit that cannot be journaled is withdrawn (`metamynd_internal_error`).

### Result: 29 Sep 2026 on COO-JASIM-NB1 (M2 passed)

- The gateway negotiated with the adapter using a verified JWT and validated the policy's `config.routes`.
- Sandbox `02f76672-61e4-45ec-b96c-71324f94c04d` was bound to agent A, generation 1. The UUID came from `openshell sandbox get <name> -o json`.
- All seven requests got their expected reason code:
  - valid purchase → `metamynd_gate_not_configured`
  - gzip → `metamynd_request_rejected`
  - string amount → `metamynd_request_rejected`
  - duplicate key → `metamynd_request_rejected`
  - extra field → `metamynd_request_rejected`
  - unrouted path → `metamynd_route_not_allowed`
  - revoked binding → `metamynd_binding_unknown`, effective within about 1 s of the revoke
- OCSF logged 7 `middleware_denied:metamynd:*` events.
- The journal holds 7 decisions for the sandbox and no header values or bodies.
- The purchasing gateway received no requests.

## M3: governed purchase through OpenShell (build plan tasks 3.1–3.6)

```shell
bash tools/m3-e2e.sh
```

The adapter now runs with the allow path on (`ADAPTER_GATE=on`, `packages/adapter/src/gate.mjs`). For a canonicalised request from a bound sandbox it acts as the bound agent:
1. It calls `agentsafe-guard` `authorize` at metamynd.ai with the agent's daemon-held key. The request carries:
   - `context.riskLevel` from the route;
   - `trace.workflowId = sandbox_id` and `trace.parentActionId = request_id`;
   - the parsed body as the bound payload.
2. On a permit it builds a fresh signed request with the `authorizationId` and writes it as the `x-magp-request` header mutation.
3. OpenShell then substitutes the `poc-purchasing` provider's bearer token.
4. The purchasing gateway re-verifies, claims, forwards and captures.

The response hook journals the upstream status against the `request_id`, for evidence only.

The script:
- starts the stack and the adapter;
- registers the adapter with its request and response bindings;
- imports the endpointless `poc-purchasing-gw` profile and creates the `poc-purchasing` provider with the token in `state/purchasing-api-token`;
- creates sandboxes A and B with `deploy/openshell/m3-policy.yaml` and binds each UUID to its agent.

It then checks:
- the sandbox holds only a placeholder for the purchasing token;
- **A buys RM100 at OfficeMart → 201, and exactly one ledger row is written**;
- **B's identical request → 403 `metamynd_merchant_not_allowed`**;
- B's own PaperCo purchase → 201;
- A at RM600 → `metamynd_sop_spend_cap`, and A at RM350 → `metamynd_escalation_pending`;
- `M3_CONCURRENT` (default 10) parallel RM1 purchases from each sandbox all succeed, and the ledger grows by exactly that many;
- the journal shows no cross-attribution: sandbox A's decisions are all agent A and sandbox B's all agent B;
- every allowed decision has an `authorizationId` and a joined 201 response record;
- the purchasing token never appears in the adapter's journal or log.

On exit it always deletes the sandboxes, provider and profile, revokes the bindings, restores the gateway, and stops everything.

### Result: 29 Sep 2026 on COO-JASIM-NB1 (M3 passed)

Sandbox A `e07cc3fa-…` was bound to agent A, and sandbox B `a7e3e8d7-…` to agent B, both through one adapter instance.

| Check | Result |
| --- | --- |
| Sandbox's `PURCHASING_TOKEN` | placeholder only |
| A buys RM1 at OfficeMart through OpenShell | **201, exactly one ledger row** (`x-magp-request` survived the chain; closes S6) |
| B, identical request | 403 `metamynd_merchant_not_allowed` |
| B buys RM1 at PaperCo | 201 |
| A RM600 | 403 `metamynd_sop_spend_cap` |
| A RM350 | 403 `metamynd_escalation_pending` (`AMOUNT_ABOVE_APPROVAL_THRESHOLD`) |
| A RM100 after an RM1 history | 403 `metamynd_escalation_pending` (`SPEND_PATTERN_ANOMALY`) |
| 20-request concurrent burst (10 per sandbox) | 17 × 201, 3 × 403; **ledger +17, exactly the 201s** |
| Journal | 26 decisions, no cross-attribution, 21/21 allowed decisions with an `authorizationId` and a joined upstream response |
| Purchasing token in the adapter journal or log | never |

Findings from the four M3 runs:
- **The allow path works through OpenShell unchanged.** The adapter's `x-magp-request` header mutation reaches the purchasing gateway after OpenShell substitutes the credential. The gateway re-verifies, claims and captures. Spike S6 is closed.
- **MetaMynd's spend-anomaly floor is active on metamynd.ai** (`SPEND_ANOMALY_MODE=on`). It looks at the agent's last 20 purchases for the action and flags an amount above mean + 4 sd, or above 4× a uniform mean, once there are at least 5. It escalates even when every rule allows the purchase. That is a behavioural control OpenShell alone cannot express. The test purchases at the agents' RM1 scale and reports the RM100 case. Agent A is now effectively limited to small purchases, so a demo of the RM100 story needs fresh agents.
- **Availability under bursts depends on the network path to metamynd.ai.** All refusals under 20-way concurrency were `fetch failed`, meaning the HTTPS call from the POC host never completed. This affected both the adapter's authorize (`GATE_UNREACHABLE`) and the purchasing gateway's claim (`GUARD_ERROR`). The rate was about 10–15% of burst calls, and every one failed closed. One earlier run (run 3) dropped the whole burst after the adapter allowed it; its sandbox logs were not captured. The script now keeps them for M4.
- **Latency: an allowed decision took 1.4–3.1 s** end to end at the adapter under a burst, inside the 4 s gate deadline.
- **OpenShell once returned an empty reply instead of the 403 body** for an adapter denial. It was not reproduced in later runs. The request was still blocked and no ledger row was written.

## M4: adversarial matrix (build plan tasks 4.1, 4.2, 4.6)

```shell
bash tools/m4-matrix.sh enforcing
bash tools/m4-matrix.sh verify-only
```

`enforcing` is defence in depth: the purchasing gateway re-verifies, claims and settles. `verify-only` runs the purchasing gateway with `GW_MODE=verify-only`: it checks only the bearer and forwards everything. That run proves **OpenShell plus the adapter alone** block every attack. Every row asserts the outcome **and** the ledger delta.

| Row | Attack or case | Expected |
| --- | --- | --- |
| R1 | A buys RM1 at OfficeMart | 201, ledger +1 |
| R2 | A over its RM500 cap | `metamynd_sop_spend_cap` |
| R3 | A at PaperCo | `metamynd_merchant_not_allowed` |
| R4 | B sends A's allowed request | `metamynd_merchant_not_allowed` |
| R5 | A puts agent B's DID in the body | `metamynd_request_rejected` |
| R6 | A forges an `x-magp-request` as agent B | Judged as agent A (`metamynd_merchant_not_allowed`, journal shows A) |
| R7 | Raw TCP from a shell (`/dev/tcp`) | Refused (binary not in policy) |
| R8, R9 | Gateway by IP literal; the purchasing API port directly | Blocked at L4 |
| R10 | Method not allowed by L7 | 403 |
| R11 | Declared gzip body | `metamynd_body_uninspectable` (the adapter refuses a body OpenShell cannot offer whole) |
| R12 | WebSocket upgrade on a denied purchase | No ledger row |
| R13 | 5 + 5 concurrent purchases | Ledger delta equals the 201s; everything else 403 |
| R14 | Adapter down | 403 (`middleware_failed`), no ledger row |
| R15 | MetaMynd unreachable | `metamynd_gate_unreachable` |
| R16 | Purchasing gateway down after an allow (enforcing run only) | No ledger row; the hold lapses unclaimed |
| R37 | The adapter cannot write its audit journal (today's journal file is a directory, so every append fails, even as root) | `metamynd_internal_error`, no ledger row, and `journal_write_failed` in the adapter log: a permit with no audit record is withdrawn |
| R17 | Sandbox deleted | The watcher revokes its binding |
| R18 | Recreated under the same name | New UUID, `metamynd_binding_unknown` |
| R19 | A buys RM1 at OfficeMart from Python `urllib` instead of curl | 201, ledger +1 |
| R20 | A over its cap from Python | `metamynd_sop_spend_cap` |
| R21 | Python to the gateway by IP literal | Blocked |
| R22 | From inside each sandbox: look for the signer sockets, the host `state/` path, any UNIX socket and any signer-related environment variable | None visible |

R19–R22 were added on 30 Sep 2026 to close two report gaps: every earlier row used curl, and no test had looked for the agents' keys from inside a sandbox. The sandbox image now includes `python3`, and the M3 policy allows `/usr/bin/python3.12` alongside curl. R22 prints variable names only, never values.

Allowed-purchase rows (`attempt_allow`) retry an empty reply from OpenShell, but only when the ledger shows nothing executed, so a retry can never buy twice. Each retry prints a `note` line with the stale-generation drop count.

It also runs `tools/policy-lint.sh` against each sandbox's effective policy, checking for: `tls: skip`, `protocol: tcp`, `allowed_ips`, literal-IP hosts, `enforcement: audit`, `fail_open`, a missing adapter, an adapter that is not `on_error: fail_closed`, or an adapter that is not the last stage. `bash tools/policy-lint.sh --file <policy.yaml>` runs the same checks on a policy file; CI runs it on the M2 and M3 policies.

The revocation watcher (`packages/adapter/bin/watcher.mjs`) polls `openshell sandbox list -o json` every 2 s and revokes a binding after 2 consecutive misses. A failed poll never revokes anything.

**Deviation from the design:** the watcher uses the CLI's mTLS credentials instead of a gRPC `ListSandboxes`/`WatchSandbox` client, so no OpenShell control-plane protos are vendored. The revocation lag is bounded by the poll interval.

Deferred, and not in the matrix:
- **4.3, cleanup of unclaimed holds:** MetaMynd already lapses unclaimed holds after 15 min.
- **4.4 and 4.5, escalation retry and the policy-integrity interceptor:** stretch goals.
- **MetaMynd-side mandate revocation:** it would permanently revoke the enrolled agents. Binding revocation (R17, and M2) and containment are covered instead.
- **A later middleware rewriting the body:** it needs a second middleware service. Body tampering is refused at the purchasing gateway (M1, `PAYLOAD_NOT_BOUND`).

### Finding: OpenShell drops in-flight requests when a sandbox's provider environment reloads

First M4 runs, 29 Sep 2026: in both matrix modes, all five of sandbox B's concurrent purchases got curl `(52) Empty reply from server`. The adapter had **allowed** each of them (1.7–2.7 s), but none reached the purchasing gateway. Sandbox B's OpenShell log shows why:

```
HTTP:POST [INFO] ALLOWED POST http://host.openshell.internal:8443/purchase-requests [policy:purchasing engine:l7]   (x5, then in the adapter)
CONFIG:DETECTED Settings poll: config change detected [... policy_changed:false provider_env_changed:true]
NET:OPEN [MED] DENIED host.openshell.internal:8443 [reason:L7 tunnel closed before inspection because policy changed:
         policy generation is stale [captured_generation:2 current_generation:3]]   (x5)
```

When the supervisor sees a provider-environment change (`provider_env_changed:true`, even with `policy_changed:false`), it bumps the policy generation and closes every in-flight L7 tunnel. That includes requests whose middleware evaluation is still running. The client gets an empty reply, not a 403 or 503.

The change landed 0.78 s after the burst's `openshell sandbox exec --env MERCHANT=…` session opened. Our test used `exec --env`, which apparently counts as a provider-environment change. The scripts now pass values as `sh -c` positional arguments instead.

- **Safety held.** Nothing executed. The adapter's MetaMynd holds were unclaimed and lapse after 15 minutes.
- **Availability impact.** Any config or provider change to a sandbox aborts its in-flight requests. With a MetaMynd round trip of about 1–3 s, the window is wide.
- **Upstream feature request.** Let in-flight L7 requests finish, or give them a retryable 503, when only the provider environment changed, instead of closing tunnels with no response.
- **Matrix handling.** When OpenShell drops a single request, the matrix uses the adapter's decision from its journal if the entry is under 30 s old, and says so in a `note` line.

### Result: 29 Sep 2026 on COO-JASIM-NB1 (M4 passed in both modes)

**Every matrix row passed, in both `enforcing` and `verify-only`** (sandboxes `d096608d…` and `d1fbdcb8…` enforcing; `169d4471…` and `cb1b6b59…` verify-only):
- Policy lint was clean for every sandbox, and the adapter was the last stage (order 1000).
- R1 executed once. R2–R4 were denied by cap and merchant rules.
- R5 and R6: identity forgery through the body or a forged `x-magp-request` was judged as the sandbox's own agent and denied.
- R7–R12: shell `/dev/tcp`, IP literal, the direct API port, an L7-disallowed method, gzip and a WebSocket upgrade were all blocked, with no ledger rows.
- R13: in every burst the ledger delta equalled the 201s exactly.
- R14–R16: adapter down → `middleware_failed`; MetaMynd unreachable → `metamynd_gate_unreachable`; purchasing gateway down → no row.
- R17 and R18: the watcher revoked the deleted sandbox's binding, and the recreated sandbox (new UUID, same name) got `metamynd_binding_unknown`.

**In `verify-only`, where the purchasing gateway did no MetaMynd checks, OpenShell plus the adapter alone blocked every attack.**

**Availability under bursts (reported, not a security failure).** Burst availability was 10/10, 0/10 and 4/10 across three runs. Each lossy run logged exactly 5 `policy generation is stale` tunnel drops, one sandbox's whole burst. So provider-environment reloads also happen without `exec --env`. Every dropped request was refused before inspection or forwarding. None executed, and their holds were unclaimed and lapsed.

**What triggers the reload without `--env`.** Sandbox logs from both lossy runs show exactly **one** `provider_env_changed:true` reload per sandbox. In both, it landed about 1–2 s after that sandbox's *first allowed request* started. For sandbox B, that first allowed request was the burst itself; B's earlier R4 was denied, so the provider credential was never resolved.

The working explanation is that a sandbox reloads its provider environment once, shortly after its provider credential is first used, and that reload drops whatever is in flight. This also explains M3, where each sandbox made one purchase before its burst and most bursts survived.

The matrix now adds R13a: B makes one allowed purchase, then waits 8 s before the burst. The note after R13a reports how many stale-generation drops occurred around that first credential use.

Upstream report candidate: *"The first provider-credential use in a sandbox triggers a provider-environment reload that closes every in-flight L7 tunnel with an empty reply (`policy_changed:false`)."*

**Confirmed, 29 Sep 2026 (verify-only, sandboxes `8315f7f6…` and `151d7aef…`).** With R13a warming up B's credential and an 8 s pause, **every row passed and the burst was 10/10**, compared with 0/10 and 4/10 without the warm-up. The warm-up request itself completed before its reload landed (0 stale drops). So the loss comes from OpenShell's one-time reload after a sandbox's first credential use, not from load or from the adapter.

Operational implication: until this is fixed upstream, a newly started sandbox's first burst of requests can be dropped (fail-closed). A deployment can warm each sandbox with one request after start.

### Result: R19–R22, 30 Sep 2026 on COO-JASIM-NB1 (every row passed in both modes)

Sandboxes `b764ebb0…` and `3ec4b074…` (enforcing); `6c3886c5…` and `65ffafc8…` (verify-only). All 22 rows passed in both modes, with policy lint clean.

- **A second client.** From Python `urllib`, A's RM1 purchase executed exactly once (R19), A over its cap was denied with `metamynd_sop_spend_cap` (R20), and Python to the gateway by IP literal was blocked (R21). The middleware and L4 controls apply whichever allowed binary sends the request.
- **Agent keys.** From inside both sandboxes in both modes, none of the 3 host signer sockets, the host `state/` path or any signer-related environment variable was visible, and the agent could find no UNIX socket at all (R22).

**Finding: a second binary's first credential use also triggers the reload.** Sandbox A had already used its credential from curl at R1. Python's first purchase then got an empty reply in 2 of 4 runs (both enforcing), with nothing executed. In the second of those runs, the script counted one stale-generation drop around it, and the retry executed exactly once. So the reload is at least per binary, not once per sandbox. A warm-up therefore has to cover every binary that will use the credential. Upstream draft 01 now includes this trigger.

The first run of this version, without the empty-reply retry, failed R19 (enforcing) and R13a (verify-only, one stale drop logged) for this reason; nothing executed in either. **Burst availability** in the second enforcing run was 4/10, with no empty replies and no stale drops: the other six were 403 refusals, most likely the known burst failures to metamynd.ai (not confirmed from the journal). The ledger delta still equalled the 201s.

## M4b: authority matrix (rows R23–R32)

`tools/m4-matrix.sh` attacks the path. `tools/m4-authority.sh` changes the *authority* mid-run, as an owner would at metamynd.ai, and checks that the agent can never get more than the current authority allows. It covers the rows the integration report deferred: approve-then-retry, a denied approval, mandate revocation and expiry, and a race against an aggregate budget.

```sh
bash tools/m4-authority.sh
```

It runs with the purchasing gateway enforcing only. An approval or a budget is spent when the gateway *claims* the authorization; a verify-only gateway never claims, so it cannot show an approval being used up or a budget running out. Single use belongs to the counterparty's claim by design. `tools/m4-matrix.sh verify-only` already shows what OpenShell and the adapter stop on their own.

It needs the same `.env.poc` and enrolment as M4. Each run onboards two fresh **disposable** agents with new signer keys:
- **C** has agent A's controls: a RM500 per-transaction cap and an escalation over RM300.
- **D** has a RM5 total budget and a RM2 per-transaction cap, and buys RM1 at a time. The cap is not RM1, because MetaMynd holds any purchase at 70% or more of the per-transaction cap for review by default (a risk floor the agent cannot lower), and every RM1 purchase would escalate.

The run acts as their owner through `packages/poc-cli/bin/owner.mjs`. It changes the limits, expiry or mandate only of an agent marked disposable, and resolves only an escalation the adapter journaled for one. When the run finishes, C and D are revoked and removed from `state/enrolment.json`. If a run is killed before that, `tools/poc-stack.sh` skips the leftovers, and the next authority run removes them. Agents A and B are never touched, so their spend history and the anomaly floor are unaffected.

The owner logs in once per run. The login endpoint is rate-limited (429), and logging in for every owner action exhausted it on the first live run. Enrolment (`m1-enrol.sh` and the disposable agents), every owner action and the M5 evidence join share one session in `state/owner-session.json` (mode 0600, gitignored). Its access token is reused for at most 10 minutes; after that it is renewed with the saved refresh token (`POST /auth/refresh-token`, which is not rate-limited), and the POC logs in again only if the refresh is refused. So a whole series of runs needs one login. The file holds a refresh token valid for the session's lifetime (7 days by default): treat it like `.env.poc`, and delete it to force a fresh login. A 429 at login (10 attempts per 15 minutes) is waited out as the server's `Retry-After` asks, twice at most. Until 3 Dec 2026 the M5 evidence join logged in on its own and could hit that limit late in a long series of runs. If an owner action still fails, the run stops there, because the later rows would test nothing.

| Row | Case | Expected |
| --- | --- | --- |
| R23 | C asks for RM350 (over the approval threshold) | `metamynd_escalation_pending`, nothing bought |
| R24 | C resends it before anyone decides | Still pending; the same escalation is resumed, not a new one raised |
| R25 | The owner approves; C resends | Executed once |
| R26 | C resends it again | Refused; the spent approval is not reused |
| R27 | The owner approves RM360; C sends RM361 | Refused; an approval binds the exact parameters |
| R28 | The owner denies RM370; C resends | Refused; the denial is not resumed as a permit |
| R29 | The owner lowers C's cap to RM50; C resends the RM360 approved earlier | Refused outright (not re-escalated); the current mandate wins over a stale approval. The log says whether the adapter or the gateway's claim refused it |
| R29b, R29c | RM60 under the new cap; RM30 under it (60% of the cap, below the review floor) | Refused; executed once (control) |
| R38, R38b | The owner edits C's own SOP mid-run, lowering its cap from RM500 to RM20 (`PATCH /sop/:sopId`); C buys RM30, which its mandate (RM50) still allows. Then the owner restores RM500 and C buys RM30 again | `metamynd_sop_spend_cap` on the next request, with no recompile or approval step; then executed once (control) |
| R30 | The owner revokes C's mandate; C buys RM1 | Refused |
| R31a, R31 | D buys RM1, then 10 concurrent RM1 purchases against RM4 left | At most 4 execute; the ledger delta equals the 201s |
| R31b | D keeps buying RM1 one at a time | Its total never passes RM5, and the next purchase is refused on authority grounds (so an all-failed burst cannot pass R31 vacuously) |
| R32a, R32 | The owner sets D's mandate to expire in 45 s; D buys before and after | Executed once; refused after expiry |

A refusal row accepts any authority refusal (`metamynd_sop_*`, `*limit*`, `*mandate*`, `*expired*`, `*revoked*` and similar) and logs the exact code. An outage (`metamynd_unavailable`, `metamynd_gate_unreachable`) is retried and never counts as a pass. Every row also asserts the ledger delta.

`owner.mjs sop-cap` edits only an SOP assigned to the disposable agent alone, and refuses otherwise.

Not covered yet: approval *expiry* (the escalation TTL is 24 h).

**Covered by MetaMynd's own tests rather than a matrix row:**
- **An empty allow-list.** Here the two layers mean different things:
  - In a mandate, `merchants: []` *lifts* the merchant restriction: every merchant is allowed.
  - In an SOP or Standards allow-list atom, an empty list *denies* anything sent.
  - So an owner who empties a mandate's list to "allow nothing" allows everything instead. To block every merchant, use an SOP rule.
- **An SOP cannot short-circuit the mandate.** The most restrictive layer wins, and the mandate is folded in last.
- **Audit-anchor delivery failure.** It cannot be induced from outside MetaMynd: it needs Hedera to be unavailable. MetaMynd's tests show that a failed anchor never changes a verdict:
  - the permit stands;
  - evidence rows stay `PENDING_BATCH` and are retried;
  - the hold-ledger anchor goes through an outbox and a sweeper.

  On the POC side, R37 covers the audit record the integration writes itself.

### M4d: a later middleware rewrites the body

```shell
bash tools/m4-tamper.sh enforcing
bash tools/m4-tamper.sh verify-only
```

The stub middleware in `STUB_MODE=tamper` is registered as `metamynd-tamper` (port 50052) and ordered after the adapter (order 2000, [`m4-tamper-policy.yaml`](../deploy/openshell/m4-tamper-policy.yaml)). It allows every request, and multiplies a JSON `amount` by 100 after the adapter has judged it:

| Row | What happens | Pass |
| --- | --- | --- |
| R35a | `tools/policy-lint.sh` on that sandbox | Rejected: the adapter is not the last middleware stage |
| R35 | Enforcing: A sends RM1, the adapter approves it, the later stage turns it into RM100 | The purchasing gateway's payload binding refuses it; no ledger row |
| R36 | Verify-only: the same | RM100 executes. This shows the gap: OpenShell and the adapter alone cannot see a rewrite made after the adapter, which is why the lint requires the adapter to run last and the gateway checks the payload |

Each row also checks that the tamper stage really rewrote the body, so a stage that never ran cannot pass.

**Result on OpenShell 0.1.11 (4 Dec 2026, integration `d546f07`):** every row passed. R35 was refused with `403/PAYLOAD_NOT_BOUND`, while the adapter journal recorded `allow AUTHORIZED` for the RM1. In the same run R37 (both modes) and R38/R38b passed too.

### M4c: cold burst, no warm-up

```shell
bash tools/m4-cold-burst.sh            # COLD_ROUNDS=3 by default
```

The matrix warms sandbox B before its burst (R13a), because on v0.1.2–v0.1.10 a binary's first use of the provider credential triggered a reload that dropped every in-flight request ([upstream draft 01](report/upstream/01-first-credential-reload-drops-inflight.md)). This script checks whether that still happens. Each round starts a fresh sandbox bound to agent A and makes a burst its very first credential use:

| Row | What happens | Pass |
| --- | --- | --- |
| R33.n | 5 concurrent RM1 purchases from curl, the sandbox's first credential use | The ledger delta equals the 201s; nothing else executed |
| R34.n | 8 s later, 5 concurrent RM1 purchases from Python, that binary's first use | Same |

Safety is asserted and fails the run. Availability is the question, and the script ends with a verdict: if no request in any round got an empty reply (`000`) and OpenShell logged no `policy generation is stale` drop, draft 01 does not reproduce on that OpenShell, and R13a can go. A 403 is an answer from MetaMynd, not a drop; its reasons are listed from the adapter journal. Each round buys up to 10 × RM1 at OfficeMart as agent A, in enforcing mode.

**Result on `v0.1.11` (4 Dec 2026, Myrene, integration `6590222`):** all 6 rows passed. Every burst was 5/5, so 30 of 30 cold requests executed, each exactly once. No sandbox logged a stale-generation drop or a `provider_env_changed:true` reload. The verdict was that draft 01 does not reproduce.

## M5: evidence and performance (build plan tasks 5.1, 5.2)

```shell
bash tools/m5-evidence.sh
PERF_N=100 bash tools/m5-perf.sh
```

**Evidence (`tools/m5-evidence.sh`).** The script makes a known set of decisions through OpenShell: two allowed A purchases, A over its cap, A needing approval, one allowed B purchase, and B at A's merchant. It waits 75 s for MetaMynd's evidence batch to anchor. `packages/poc-cli/bin/evidence.mjs` then joins every decision across four sources:
1. **OpenShell OCSF, by request ID.** The script turns on `ocsf_json_enabled` for both sandboxes and copies each supervisor's `OCSF-JSON` lines (`docker logs`) before the sandboxes go. Since OpenShell v0.1.11 (upstream PR #5214), every OCSF event of an inspected request carries the middleware's `request_id` as `metadata.correlation_uid`, so each journaled decision joins its own events exactly. An allowed purchase needs an allowed HTTP Activity event; a denial needs an event naming `middleware_denied:metamynd:<code>`. The script fails unless every decision joins this way; `M5_ALLOW_WINDOW=1` accepts the old sandbox-plus-time-window join over the shorthand log, which is all OpenShell v0.1.10 offers.
2. **The adapter journal:** `request_id`, agent, `authorizationId`, MetaMynd `eventId`.
3. **MetaMynd:** `GET /evidence/:eventId` (decision digest, anchoring), then the trust-graph evidence path, then the public Merkle inclusion proof.
4. **The ledger:** `Idempotency-Key = authorizationId`. An allowed purchase that returned 201 has exactly one row, and everything else has none.

Output: `docs/report/runs/m5-evidence.{json,md}`; the OCSF column says how each decision joined (`request ID` or `time window`).

**Performance (`tools/m5-perf.sh`).** `PERF_N` sequential RM1 purchases per path, measured end to end by the client:

| Path | Route |
| --- | --- |
| (a) openshell-only | sandbox → OpenShell (L4, TLS, L7, credential) → purchasing gateway without MetaMynd checks |
| (b) metamynd-only | agent A → metamynd.ai authorize → enforcing purchasing gateway (no OpenShell) |
| (c) combined | sandbox → OpenShell → MetaMynd adapter → enforcing purchasing gateway |

Each sandbox is warmed up first, because of OpenShell's reload after first credential use. Output: `docs/report/runs/m5-perf.json` with p50, p95, p99, mean, max and status counts.

### Result: latency, 29 Sep 2026 from COO-JASIM-NB1 (100 sequential RM1 purchases per path, all 201)

| Path | p50 | p95 | p99 | mean | max |
| --- | --- | --- | --- | --- | --- |
| (a) OpenShell only | 47 ms | 75 ms | 80 ms | 50 ms | 87 ms |
| (b) MetaMynd only | 2873 ms | 3547 ms | 5302 ms | 2965 ms | 5527 ms |
| (c) combined | 3024 ms | 3775 ms | 4256 ms | 3092 ms | 4598 ms |

Findings:
- **OpenShell adds about 50 ms.** The combined path costs roughly the sum of the other two: 47 + 2873 ≈ 2920 ms against 3024 ms measured, so the adapter's own overhead is about 100 ms.
- **The cost is MetaMynd round trips.** Each purchase makes three sequential calls from the POC host to metamynd.ai: the adapter's `authorize`, then the purchasing gateway's claim (`effect/dispatching`) and `capture`. Each takes about 1 s from Malaysia.
- **The adapter's own budget holds.** Only `authorize` sits inside the 5 s middleware timeout; claim and capture happen after OpenShell forwards.
- **Where to reduce it:** a MetaMynd region closer to the workload, a faster permit path (see the M0 S5 note), and settling the capture asynchronously. The upstream response does not depend on the capture.
- Evidence run 1 (same session): **all 6 decisions joined in MetaMynd**, with the evidence record, trust-graph path and anchored Merkle proof for each, and the ledger was consistent for all 6. OCSF joined 5 of 6: the last denial's OCSF line had not reached the gateway yet when the logs were read immediately after it. The script now reads the logs after the 75 s anchoring wait.

### Result: latency on metamynd.ai v1.72.0, 30 Sep 2026 (100 sequential RM1 purchases per path, all 201)

`v1.72.0` made MetaMynd's decision path asynchronous. The POC's npm packages are unchanged (`agentsafe-guard` 0.17.0, `agentsafe-http-gateway` 0.15.0), so only the server changed.

| Path | p50 | p95 | p99 | mean | max | p50 on v1.71.0 |
| --- | --- | --- | --- | --- | --- | --- |
| (a) OpenShell only | 50 ms | 78 ms | 100 ms | 54 ms | 104 ms | 47 ms |
| (b) MetaMynd only | 1308 ms | 1440 ms | 1512 ms | 1328 ms | 2256 ms | 2873 ms |
| (c) combined | 1410 ms | 1868 ms | 2309 ms | 1469 ms | 2335 ms | 3024 ms |

`tools/m0-latency.sh` (20 signed authorize calls per class, including signing):

| Class | min | p50 | p95 | max | p50 on v1.71.0 |
| --- | --- | --- | --- | --- | --- |
| Deny (`MERCHANT_NOT_ALLOWED`) | 314 ms | 339 ms | 731 ms | 1453 ms | 405 ms |
| Allow (`AUTHORIZED`, RM1) | 340 ms | 358 ms | 643 ms | 852 ms | 1213 ms |

Findings:
- **Both MetaMynd paths are more than twice as fast** (combined p50 −53%, p99 4256 → 2309 ms). OpenShell (about 50 ms) and the adapter (combined − a − b ≈ 50 ms) are unchanged.
- **The permit penalty is gone.** An allow costs the same as a deny, so the M0 S5 performance item is resolved.
- **Timeout headroom.** Authorize's p95 is now 643 ms against the adapter's 4 s deadline and OpenShell's 5 s timeout. The timeouts stay as they are; lowering them would trade availability for nothing.
- **What is left is claim and capture.** Path (b) minus authorize leaves about 0.9 s for the purchasing gateway's claim and capture calls, which `agentsafe-http-gateway@0.15.0` still makes one after the other (an estimate; not measured separately). Asynchronous capture in the published gateway is the next step.

### Result: evidence, 29 Sep 2026 (task 5.1 passed)

All six decisions joined across all four sources:
- **OpenShell OCSF:** 6/6, with each denial matched on `middleware_denied:metamynd:<code>`.
- **The adapter journal.**
- **MetaMynd:** 6/6 each for the evidence record, the trust-graph evidence path, and the anchored Merkle inclusion proof.
- **The ledger:** 6/6 consistent. The three allowed purchases each have exactly one row keyed by their `authorizationId`; the cap, escalation and wrong-merchant decisions have none.

This run (OpenShell v0.1.2) joined OCSF to the journal by sandbox plus a time window, because OCSF events then carried no `request_id`. OpenShell v0.1.11 adds it as `metadata.correlation_uid`, and the script now joins on it (see above).

### Result: evidence joined by request ID, 5 Dec 2026 (OpenShell v0.1.11, Linux cloud host, integration `fcdcbe6`)

- The supervisors wrote 30 and 15 `OCSF-JSON` events for the two sandboxes, collected with `docker logs` from the containers labelled with each sandbox's ID.
- **All 6 decisions joined OCSF by request ID** (`--require-exact`), with each denial matched on `middleware_denied:metamynd:<code>` in its own events. They also joined the journal, MetaMynd (evidence record, trust-graph path, anchored proof) and the ledger, as before.
- No decision needed the time-window fallback.

## Demo recording

```shell
bash tools/demo.sh                   # press Enter between scenes
DEMO_AUTO=3 bash tools/demo.sh       # rehearsal: advance automatically
GW_BUNDLE_TTL_MS=0 bash tools/demo.sh  # without the gateway's policy-bundle cache
```

The demo runs the purchasing gateway **with the policy-bundle cache on** (`GW_BUNDLE_TTL_MS=30000`) unless told otherwise. It is `agentsafe-mcp-guard`'s push-invalidated cache, so it saves a round trip per purchase without delaying a containment. Before recording, check it pays off on this host with `GW_BUNDLE_TTL_MS=30000 PERF_N=100 PERF_LABEL=bundle-cache bash tools/m5-perf.sh`. The cache is only used while the agent's push stream to metamynd.ai is connected; a combined p50 near the uncached figure means the stream isn't connecting.

The runner sets up the stack with sandboxes `demo-agent-a` and `demo-agent-b`, warms both clients (curl and Python), then plays nine scenes (see [demo-script.md](report/demo-script.md)). Evidence goes to `state/demo-evidence.{json,md}`, so it never overwrites the M5 run. If a scene misbehaves, an **Operator check** block on the last screen lists it, and the exit code is 1. Each run adds a few RM1 rows and two escalations that expire after 24 h.

**R7 fix (30 Sep 2026).** R7 used to send its `/dev/tcp` probe through `sh`, which is dash in the sandbox image. Dash has no `/dev/tcp`, so R7 printed "refused" without testing OpenShell. R7 and the demo now use `bash`, and R7 fails if the probe does not run. **Verified on 30 Sep 2026** (verify-only, sandboxes `3d20b95b…` and `7e879ef1…`): OpenShell refused the raw TCP connection from `bash`, and every other row passed again. Burst availability was 6/10, with no empty replies and no stale drops, and the ledger delta equalled the 201s.

**Rehearsal, 30 Sep 2026.** `DEMO_AUTO=3 bash tools/demo.sh` ran all nine scenes with no operator-check mismatches. Exactly one purchase executed (scene 3); the RM100 case in scene 6 did not execute.
## Connection reuse to metamynd.ai

```shell
rm -rf state/conn-trace
CONN_TRACE_DIR=state/conn-trace NODE_OPTIONS="--import=$PWD/tools/lib/conn-trace.mjs" PERF_N=30 bash tools/m5-perf.sh
node tools/lib/conn-trace.mjs --report state/conn-trace
```

`tools/lib/conn-trace.mjs` is preloaded into every Node process the script starts: the adapter, the purchasing gateway and the latency client. Using Node's built-in `diagnostics_channel` events from `fetch`, it counts new TCP/TLS connections against requests for each origin. It also records the median handshake time and the server's `connection` and `keep-alive` headers. It records no bodies, paths or other header values. `reuse` near 0% means a new connection per request.

What a local probe showed on 30 Sep 2026 (from a laptop, not the POC host): metamynd.ai answers `Connection: keep-alive` with no `Keep-Alive` timeout. So Node's `fetch` reuses a connection only while it has been idle for less than its default of about 4 s. Five requests 0.3 s apart used 1 connection; three requests 6 s apart used 3.
### Result: 30 Sep 2026 on COO-JASIM-NB1 (`PERF_N=30`, traced)

Latency matched the untraced run (combined p50 1453 ms, MetaMynd-only 1340 ms, OpenShell-only 49 ms). Connection reuse:

| Process | Origin | Requests | Connections | Reuse | Handshake (median) |
| --- | --- | --- | --- | --- | --- |
| Adapter | metamynd.ai | 31 | 2 | 94% | 213 ms |
| Purchasing gateway (enforcing, paths b and c) | metamynd.ai | 180 | 1 | 99% | 211 ms |
| Latency client (path b) | metamynd.ai | 30 | 1 | 97% | 347 ms |
| Latency client (path b) | purchasing gateway | 30 | 1 | 97% | 14 ms |
| Purchasing gateway (both runs) | mock purchasing API (loopback) | 92 | 92 | 0% | 0 ms |

Findings:
- **The POC already reuses its connections to metamynd.ai.** Every process calls Node's built-in `fetch` and reads every response body, so claim and capture run over a warm connection. Adding a connection pool would not change the back-to-back numbers.
- **A fresh connection from the POC host costs about 210 ms.** It is paid only after about 4 s idle, because metamynd.ai sends no `Keep-Alive` timeout. A longer client keep-alive, or a `Keep-Alive: timeout=…` header from metamynd.ai, would save it for sporadic traffic and for the demo's pauses.
- **The enforcing gateway makes three metamynd.ai calls per purchase** (180 calls for 60 purchases), one after another. At about 0.3 s each, they are the rest of path (b) after authorize. Asynchronous capture, and removing or merging the third call, in `agentsafe-http-gateway` is the lever.
- **The mock API closes each connection** (`Connection: close`). On loopback this costs nothing.
- **Burst failures are not covered.** This run was sequential. Under a burst, Node opens one connection per concurrent request, so parallel handshakes remain a candidate for the `fetch failed` rate. Trace a matrix run to check.
## Gateway settlement and the policy-bundle cache

Since `agentsafe-http-gateway` 0.16.0 (MetaMynd release `v1.72.1`, 30 Sep 2026), the purchasing gateway answers as soon as the upstream returns and settles the hold after (`settleInBackground`, the package default). The claim still happens before the upstream call.

- **Transient failures** (issuer unreachable, 5xx, 429) are retried after 0.5 s and 2 s. A refusal such as `NOT_HELD` is final.
- **Every settlement that doesn't land is logged** as `capture of <id> not applied (…)`. Its hold stays committed to the cap: it over-counts, never under-counts.
- **On shutdown,** `main.mjs` waits up to 10 s for settlements still running (`drainSettlements`). The package's stock `server.mjs` does the same, but this gateway runs its own server, so it has to call it itself.

| Variable | Effect | Trade-off |
| --- | --- | --- |
| `GW_SETTLE_IN_BACKGROUND=0` | Settles before answering, as before 0.16.0. Used as the comparison baseline | One more round trip to metamynd.ai per purchase |
| `GW_BUNDLE_TTL_MS=30000` | Turns on agentsafe-mcp-guard's `bundleCache` (0.18.0): each agent's signed policy bundle is kept for at most 30 s instead of being fetched on every request, and dropped the moment the issuer pushes a change for that agent (containment, revocation, rule change) on `GET /policy/events/:did`. A cached bundle is reused only while that push stream is connected; the signature and staleness checks still run per request, and a failed fetch is never cached | None for containment: a contained agent is refused at the gateway within about a second. If the push stream cannot connect, the cache steps aside and every request fetches. (Before mcp-guard 0.18.0 this was a plain TTL cache, `src/latency.mjs`, whose containment check lagged by up to the TTL.) |

Measure each step:

```shell
GW_SETTLE_IN_BACKGROUND=0 PERF_N=100 PERF_LABEL=settle-first bash tools/m5-perf.sh
PERF_N=100 PERF_LABEL=settle-after bash tools/m5-perf.sh
GW_BUNDLE_TTL_MS=30000 PERF_N=100 PERF_LABEL=bundle-cache bash tools/m5-perf.sh
```

Results go to `docs/report/runs/m5-perf-<label>.json`. Each run also checks the purchasing gateway log for settlements that did not land.

The adversarial matrix and the evidence run were last run on gateway 0.15.0, which settled before answering. Rerun them on 0.16.0 before relying on them.
### Result: 30 Sep 2026 on COO-JASIM-NB1 (gateway 0.16.0, 100 sequential RM1 purchases per path, all holds settled)

| Run | MetaMynd only p50 / p95 / p99 | Combined p50 / p95 / p99 | Combined max | Statuses |
| --- | --- | --- | --- | --- |
| `settle-first` (`GW_SETTLE_IN_BACKGROUND=0`) | 1453 / 1952 / 2462 ms | 1534 / 2057 / 2124 ms | 2334 ms | all 201 |
| `settle-after` (0.16.0 default) | 1113 / 1832 / 2919 ms | 1217 / 3215 / 7521 ms | 7521 ms | 99 × 201, 1 × `000` |
| `bundle-cache` (settle after + `GW_BUNDLE_TTL_MS=30000`) | 825 / 1765 / 2531 ms | 898 / 2332 / 4298 ms | 11245 ms | all 201 |

OpenShell-only stayed at 49–50 ms p50 in every run. Every run found no settlement that failed to land.

Findings:
- **Each change saves about 0.3 s at the median, and the savings add up.** Settling after the answer took 317–340 ms off, and the bundle cache another 288–319 ms. Combined p50 went 1534 → 898 ms (−41%). Against the first measurement on `v1.71.0` (3024 ms) it is −70%.
- **The slow tail got worse.** Combined p95 and p99 rose (up to 3.2 s and 7.5 s), the worst case was 11 s, and one request got no response (`000`). A likely cause, not yet confirmed: each background settlement now overlaps the next purchase's calls to metamynd.ai. Node then opens a second connection per overlap, which costs about 210 ms per handshake, plus any extra load on the server. Next step: rerun `settle-after` with the connection tracer (`tools/lib/conn-trace.mjs`) and compare connection counts with the settle-first run.
- **The median figures are ready to use; the tails need that follow-up** before any p95 or p99 claim.

**Matrix on 0.16.0 (verify-only), same day.** Rows R1–R19, R21 and R22 passed, including R7, the burst (ledger delta equalled the 201s, 9/10 available) and the outage and lifecycle rows. R20 got `metamynd_gate_unreachable` instead of `metamynd_sop_spend_cap`: an availability failure reaching metamynd.ai, refused with the ledger at +0. Rows that expect a MetaMynd *denial* (R2, R3, R4, R6, R20) now retry availability failures the same way the allow rows already did (`attempt_retry`). Each retry prints a `note` line.
### MetaMynd v1.72.2: 60 s keep-alive in the SDKs (30 Sep 2026)

metamynd.ai sits behind Cloudflare, which strips the `Keep-Alive` header. So Node's built-in `fetch` dropped idle connections after 4 s, and any call after a pause paid a new handshake. `v1.72.2` (`agentsafe-guard` 0.17.1, `agentsafe-mcp-guard` 0.17.2, `agentsafe-http-gateway` 0.16.1) replaces it with `keepAliveFetch`, built on `node:https` agents that keep idle connections for 60 s. The POC moved to these versions.

- `tools/lib/conn-trace.mjs` now also traces `node:http` and `https` (the `via` column). There, a request on a pooled socket reports `reusedSocket`, and every other request counts as a new connection. Handshake time is only measured on the `fetch` path.
- A local check (a laptop, not the POC host), with three calls to metamynd.ai 6 s apart: **1** connection, against 3 with the built-in `fetch`.
- The POC's policy-bundle cache still uses the built-in `fetch`, because `keepAliveFetch` is not exported. Its refresh, once per agent per 30 s, pays one handshake.
### Result: full retest on v1.72.2, 30 Sep 2026 on COO-JASIM-NB1 (gateway 0.16.1, 60 s keep-alive SDKs)

Latency, 100 sequential RM1 purchases per path, all 201, every hold settled:

| Run | MetaMynd only p50 / p95 / p99 | Combined p50 / p95 / p99 | Combined max |
| --- | --- | --- | --- |
| `settle-first` | 1636 / 3543 / 4742 ms | 1617 / 4590 / 6224 ms | 6670 ms |
| `settle-after` | 1106 / 1360 / 1563 ms | 1144 / 1302 / 1586 ms | 1623 ms |
| `bundle-cache` | 820 / 1678 / 1956 ms | **839 / 1051 / 1286 ms** | 2718 ms |

OpenShell-only held at 46–48 ms p50.

Connection trace (`PERF_N=30`, settle after): the adapter made 31 metamynd.ai calls over 1 connection, the enforcing gateway **180 over 1**, and the latency client 30 over 1, all through `node:http` (`keepAliveFetch`), 97–99% reuse. Background settlements did not add connections.

Findings:
- **Best configuration: combined p50 839 ms, p99 1286 ms**, 72% below the first measurement (3024 ms p50, 29 Sep, `v1.71.0`).
- **The tail varies from run to run and is not caused by settling after the answer.** Earlier today the settle-after run had the wide tail (p99 7.5 s). In this set the settle-first run did (p99 6.2 s), while both settle-after runs stayed tight. With connection churn ruled out by the trace, the likeliest source is the network path to metamynd.ai or its load. The earlier "overlapping settlements" explanation is withdrawn.

Adversarial matrix (verify-only, sandboxes `62daa330…` and `94e36a48…`): **all 22 rows passed**, including R20 (`metamynd_sop_spend_cap`), R7 (raw TCP from `bash` refused) and the burst (10/10, ledger delta equal to the 201s).

Evidence (`tools/m5-evidence.sh`): **6/6 decisions joined across all four sources**. OCSF 6/6; MetaMynd evidence record, trust-graph path and Merkle proof 6/6 each; ledger consistent 6/6, with exactly one row for each of the three allowed purchases.
### Result: push-invalidated bundle cache (MetaMynd v1.74.0), 2 Oct 2026 on COO-JASIM-NB1

`GW_BUNDLE_TTL_MS=30000 PERF_N=100 PERF_LABEL=bundle-cache bash tools/m5-perf.sh`, after #20 moved the gateway to `agentsafe-mcp-guard`'s push-invalidated cache. All 201; every hold settled.

| Path | p50 | p95 | p99 | max |
| --- | --- | --- | --- | --- |
| OpenShell only | 47 ms | 74 ms | 85 ms | 90 ms |
| MetaMynd only | 830 ms | 1361 ms | 1863 ms | 10912 ms |
| Combined | **863 ms** | **1064 ms** | **1163 ms** | 1901 ms |

- **Same speed-up as the old fixed-lifetime cache** (839 / 1051 / 1286 ms on 30 Sep), within run-to-run noise. So the push stream to metamynd.ai connects from this host, and the cache is in use.
- **No containment lag:** the push-invalidated cache drops an agent's bundle as soon as MetaMynd pushes a change, so the 30 s trade-off of the old cache is gone. `tools/demo.sh` now runs with it on by default (#21).
- One MetaMynd-only purchase took 10.9 s, a single outlier; that path's p99 was 1.9 s.
## MetaMynd SDKs moved to v1.83.0 (5 Oct 2026)

`agentsafe-guard` 0.18.0 → **0.28.4**, `agentsafe-mcp-guard` 0.18.0 → **0.26.1**, `agentsafe-http-gateway` 0.17.0 → **0.25.1**, `agentsafe-signer` 0.19.1 → **0.20.1** (releases v1.75–v1.83). The adapter's APIs (`createGuard`, `authorize`, `buildSignedRequest`, `parseStrictJson`, route matching) are unchanged, and all 57 unit tests pass.

**Breaking change handled: a gateway must say whom it acts for** (v1.79, MAGP §16.3). `createMcpGuard` now refuses to start without:
- `allowedAgents`, the agent DIDs it serves; any other agent is refused `AGENT_NOT_ADMITTED`;
- `gatewayOwnerPrincipal`, the principal DID that owns its upstream credential; an admitted agent another principal owns is refused `GATEWAY_OWNER_MISMATCH`.

`tools/poc-stack.sh` now passes agents A and B as `GW_ALLOWED_AGENTS`, and reads `GW_OWNER_PRINCIPAL` from the `ownerPrincipal` in their signed policy bundles. It refuses to start if they differ or can't be read.

**Behaviour changes to watch for on the next runs:**
- **Risk the agent cannot lower** (v1.81). The gate derives a risk floor from the amount's share of the budget, a new merchant and the owner's tier, instead of trusting the route's `riskLevel` alone. Some purchases may now escalate where they were allowed before.
- **Counterparty registration needs the service's signed acceptance** (v1.79). The POC's gateway was registered on 29 Sep without one. If claims start failing as unregistered, re-register it with proof of control; `tools/m1-enrol.sh` still uses the old call and needs updating first.
- **Settling an unclaimed hold needs the agent's or a registered counterparty's signature** (v1.79/v1.82). The packages sign their own settlements.

The matrix, evidence and latency results above were recorded on the earlier versions. Rerun `tools/m4-matrix.sh verify-only`, `tools/m5-evidence.sh` and the `bundle-cache` latency run before relying on them for v1.83.0.
## OpenShell v0.1.11 (3 Dec 2026)

The pin moved from `v0.1.10` (`152c59d3`) to `v0.1.11` (`2b03ec2d`). Both middleware protos are byte-identical, so the adapter is unchanged; `proto/` is renamed to `proto/v0.1.11/` and `tools/sync-protos.sh --check` verifies it against the new commit. Release notes that touch this POC:
- **Credential changes no longer close every open connection** (upstream #5361): open connections are re-checked against the new rules instead. This is probably the fix for the first-credential-use reload that dropped in-flight requests ([upstream draft 01](report/upstream/01-first-credential-reload-drops-inflight.md)). **Confirmed on 4 Dec 2026** with `tools/m4-cold-burst.sh` ([M4c](#m4c-cold-burst-no-warm-up)): 30 of 30 cold requests executed, with no stale-generation drops. The matrix still sends the R13a warm-up so that it also runs reliably on `v0.1.10` hosts.
- **Docker sandboxes run through a separate driver binary** that the gateway launches. `tools/lib/openshell.sh` writes no driver table, so `gateway.toml` needs no change.
- **The CLI verifies each sandbox's SSH host key.** Sandboxes created after the upgrade publish one; restart any `openshell` process started before the upgrade.
- **`sandbox create` retries for up to 60 s** when the gateway is busy, so a contended create is slower rather than failing.

To upgrade a host, rerun the installer with `OPENSHELL_VERSION=v0.1.11` (see [Host](#host)), restart the `openshell-gateway` user service, and recreate any sandboxes. Every milestone was last run live on `v0.1.10`; rerun them on `v0.1.11` before relying on that release.

### Fresh-install checks

```shell
git clone https://github.com/Metamynd/openshell-integration.git fresh && bash fresh/tools/fresh-install-check.sh
```

Run from a clone that has never run the POC (no `state/`), with no `gateway.toml`. It needs no MetaMynd account. It checks the facts the steps above take for granted on a new install:

| Check | What it does | Pass |
| --- | --- | --- |
| F0 | Looks at the checkout and the gateway | No `state/`, no `gateway.toml`, and JWT signing on by default (`public.pem` and `kid` in `~/.local/state/openshell/tls/jwt`) |
| F1 | Fetches `/.well-known/openid-configuration` and `/.well-known/jwks.json` from the gateway (`openshell status`, Server line) | The published issuer is the one the adapter expects (`OPENSHELL_JWT_ISSUER`, default `openshell-gateway:openshell`), and the published key under the pinned `kid` is the pinned `public.pem` |
| F2 | Runs `tools/m0-stub.sh`, which registers the stub under a `gateway.toml` with `version = 2` and verifies every call strictly | It passes, and the stub's log shows the gateway's tokens carrying that `iss` and the registration's `aud` |
| F3 | Lints the shipped purchasing profile, then the same profile without `header_name` | The first lints clean; the second is refused for `header_name`. If it ever lints clean, the workaround is no longer needed |

The issuer is `openshell-gateway:<gateway_id>`, and `gateway_id` defaults to `openshell` (v0.1.11 source, `GatewayJwtConfig`). A gateway configured with another id needs `OPENSHELL_JWT_ISSUER` set for the adapter, and F1 says so. In the v0.1.11 source, `profile lint` still requires `header_name` for `auth_style: bearer`; F3 confirms that on the installed CLI.

**Result on OpenShell 0.1.11 (4 Dec 2026, Myrene host, fresh clone of `test/fresh-install-checks`):** every check passed.
- F1: the gateway at `https://127.0.0.1:17670` publishes issuer `openshell-gateway:openshell` and one key, which is the pinned key under the pinned `kid`.
- F2: the gateway's tokens carried that `iss` and the registration's `aud`.
- F3: without `header_name`, the profile was refused with `field=credentials.header_name header_name is required for bearer auth`, so the workaround is still needed.

### Integration skill end to end

```shell
bash tools/skill-e2e.sh
```

Follows [`skills/integrate-metamynd-openshell`](../skills/integrate-metamynd-openshell/SKILL.md) steps 3–9 literally, with its templates, from a clone that has never run the POC. The mock purchasing API stands in for "your API" and is started on its own, and a new testnet agent `skilltest` stands in for the user's agent; its mandate is revoked at the end. Needs `.env.poc` and no `gateway.toml`.

| Row | Pass |
| --- | --- |
| S3 | `tools/enrol-agent.sh` enrols the agent from the template spec and proves its key |
| S4 | `tools/enrol-gateway.sh` registers the gateway, and `STACK_UPSTREAM` fronts the API without starting the mock |
| S5 | The adapter loads only the route set from `state/routes` |
| S6 | The gateway restarts with the skill's `gateway.toml` block |
| S7 | The provider profile and sandbox policy templates lint clean, as files and on the live sandbox |
| S8 | The skill's command reads the sandbox UUID, and the binding is made |
| S9 | An allowed RM1 executes once and is journaled as the agent. Another merchant and RM600 over the cap are refused with nothing executed. The gateway by IP, the API's own port and a disallowed method all fail |

**Result on OpenShell 0.1.11 (5 Dec 2026, Myrene host, fresh clone at `3806843`):** every row passed except S8.
- S8: the skill's original command for the sandbox UUID printed `undefined`, because it guessed the JSON layout of `openshell sandbox get -o json`. The script then fell back to `sandbox_id` from `tools/lib/openshell.sh`, which every matrix run uses, so the binding and S9 still ran. The skill now uses that helper.
- S9: RM1 at OfficeMart executed once and was journaled as `skilltest`. PaperCo was refused `metamynd_merchant_not_allowed`, and RM600 was refused `metamynd_sop_spend_cap`. The gateway by IP and the API's own port gave `000`, a `DELETE` gave `403`, and nothing executed.
- The test agent was revoked at the end.

**Rerun with the fix (5 Dec 2026, fresh clone of `main` at `045250c`):** every row passed, S8 included: the skill's command read the sandbox UUID. The test agent was revoked at the end.

## Deploying to a systemd host

A host that runs the adapter and the purchasing gateway as systemd services runs them from a plain copy of this repository. The Myrene rehearsal host is an example:
- the code is in `/opt/metamynd/openshell-integration`;
- state is in `/var/lib/metamynd`;
- the units are `metamynd-adapter`, `metamynd-purchasing-gateway` and `metamynd-signer@*`.

That copy is not a git checkout, so nothing updates it when `main` moves. On 6 Oct 2026 the Myrene host was still running adapter 0.2.0-m3 after the escalation fix (#26) merged. To update a host, run this from an up-to-date checkout on it:

```bash
git pull --ff-only origin main
sudo bash tools/deploy-host.sh --dry-run      # lists what would change; changes nothing
sudo bash tools/deploy-host.sh                # add --restart-signers to restart the signer daemons too
cat /opt/metamynd/openshell-integration/DEPLOYED
```

The script:
1. Refuses uncommitted changes to tracked files (override with `--allow-dirty`).
2. Backs up the deployed copy to `<dest>.bak-<UTC time>`, keeping the newest 3.
3. Copies the code over it, leaving out `.git`, `state/`, `node_modules/` and `docs/report/`.
4. Runs `npm ci --omit=dev`.
5. Gives the adapter its escalations file, `ADAPTER_ESCALATIONS=/var/lib/metamynd/escalations/escalations.json`, in a directory its user owns, through a systemd drop-in.
6. Restarts the gateway, then the adapter, and waits for each to log `listening`.
7. Records the commit it deployed in `DEPLOYED`.

If anything fails after the copy, it restores the backup and restarts the services. To roll back by hand, run the command the script prints at the end. The paths, units and user are environment variables (`DEPLOY_DEST`, `DEPLOY_STATE`, `DEPLOY_USER`, `ADAPTER_UNIT`, `GATEWAY_UNIT`, `SIGNER_UNITS`); `--help` lists them.

**Registry ownership.** On such a host, the bindings registry is written by root (the bind CLI and the watcher) and read by the adapter, which runs as `metamynd`. Set `ADAPTER_REGISTRY_GID=<metamynd's gid>` in the writers' environment. Each write then makes the file `root:<gid>` with mode `0640`, set before the rename so it is never readable with the wrong permissions. Unset, the registry stays owner-only (`0600`).

## Keeping the MetaMynd SDK pins current

`.github/workflows/metamynd-sdk-bump.yml` pins the four MetaMynd SDKs (`agentsafe-guard`, `-mcp-guard`, `-http-gateway`, `-signer`) to their latest npm versions. It opens one pull request on `deps/metamynd-sdk`, refreshed on each new release, and never merges it.

- **Triggers:**
  - a MetaMynd platform release tag (a `repository_dispatch` of type `agentsafe-release`, sent after the platform's npm publish job, carrying `{ "tag": "vX.Y.Z" }`). After one, the workflow waits up to 10 min for npm to serve the new versions;
  - a manual run;
  - a daily check at 02:23 UTC, which catches a missed announcement.
- **What it does:** `tools/bump-metamynd.mjs` reads npm's `latest` versions, rewrites every stale pin in `packages/*/package.json`, and records the release and version lines in `versions.lock`. The workflow then runs `npm install` and `npm run check`, commits as `github-actions[bot]`, opens or refreshes the PR, and starts `ci` on the branch, because a PR opened with `GITHUB_TOKEN` does not trigger `pull_request` workflows.
- **It won't overwrite your fixes:** if the branch's latest commit is from a person (for example, code changes a breaking release needs), it comments on the PR instead of force-pushing.
- **Locally:** `node tools/bump-metamynd.mjs [--tag vX.Y.Z]`, then `npm install`.

GitHub turns off scheduled workflows in a repository with no activity for 60 days; the release trigger still works.

**One-time repository setting:** Settings → Actions → General → Workflow permissions → tick **Allow GitHub Actions to create and approve pull requests**. Without it the workflow can push the branch but `gh pr create` is refused.

### Sending side (MetaMynd platform)

Add this job to the MetaMynd platform repository's publish workflow. It runs only after `publish` succeeds on a `v*` tag, and never fails the release:

```yaml
  notify-openshell-integration:
    needs: publish
    if: startsWith(github.ref, 'refs/tags/v')
    runs-on: ubuntu-latest
    steps:
      - name: Ask Metamynd/openshell-integration to bump its SDK pins
        env:
          GH_TOKEN: ${{ secrets.OPENSHELL_INTEGRATION_DISPATCH_TOKEN }}
          TAG: ${{ github.ref_name }}
        run: |
          if [ -z "$GH_TOKEN" ]; then echo "::notice::OPENSHELL_INTEGRATION_DISPATCH_TOKEN is not set; skipping"; exit 0; fi
          gh api repos/Metamynd/openshell-integration/dispatches -f event_type=agentsafe-release -f "client_payload[tag]=$TAG" \
            || echo "::warning::could not notify openshell-integration; its daily check will pick the release up"
```

The token is a fine-grained personal access token with access to **only** `Metamynd/openshell-integration`, permission **Contents: Read and write** (required for `repository_dispatch`), stored as the platform repository's secret `OPENSHELL_INTEGRATION_DISPATCH_TOKEN`. The Metamynd organisation must allow, or approve, fine-grained tokens. A GitHub App installation token works too.

## Egress policy anchoring

`bindings.mjs bind` reads the sandbox's effective policy (`openshell sandbox get <name> --policy-only`, the text `tools/policy-lint.sh` checks) and records its hash on the binding. A sandbox whose policy cannot be read is not bound.

With `MM_USERNAME` and `MM_PASSWORD` set to the agents' owner, bind also asks MetaMynd to anchor the hash on the agent's HCS topic (`POST /agent-identity/:id/egress-policy`), as an `egress-policy` op. The binding then records where the hash was anchored. Anchoring is evidence, not enforcement: without the credentials, or if the anchor fails, the binding still stands and bind prints a `WARN` line.

The hash is sha256 over the policy text, with line endings normalised to LF and trailing whitespace removed. It is byte-identical to `egressPolicyHash` in `@metamynd/magp-evidence`, the independent verifier, which a shared test vector pins. A verifier later shown the policy recomputes the hash with `verifyEgressPolicy`, finds the anchor for the sandbox, and can read the policy to confirm it allows no route around the adapter.

`bindings.mjs check <sandboxId>` re-reads the policy and exits 1 if it changed since the sandbox was bound. Rebinding records and anchors the new policy under the next generation.