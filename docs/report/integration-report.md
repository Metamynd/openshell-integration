# MetaMynd × NVIDIA OpenShell: integration report

**Date:** 29 September 2026
**Scope:** [POC scope v0.3](../../MetaMynd_OpenShell_Integration_POC_Scope_v0.3.md) · [design](../design.md) · [build plan](../build-plan.md) · [runbook with every run's raw results](../runbook.md)
**Status:** POC complete through M5 on one host. One review step, the independent threat review (task 4.7), is still open and needs a second person.

This report describes a proof of concept built by MetaMynd on released, public extension points. It is not a claim of partnership, endorsement or a completed product integration.

## Summary

MetaMynd's authorization runs as an OpenShell v0.1.2 **supervisor middleware**. Every state-changing request from a sandboxed agent to a protected purchasing API is handled in this order:
1. The adapter judges it at metamynd.ai as the agent bound to that sandbox.
2. OpenShell substitutes the upstream credential.
3. MetaMynd's purchasing gateway re-verifies and settles it.
4. The purchasing API executes it exactly once.

**Results against the scope's gates:**

- **Technical pass: met.**
  - Every intended purchase executed once.
  - Zero unauthorized ledger writes across a 22-row adversarial matrix, run in both modes.
  - Every tested outage failed closed.
  - Two agent identities ran through one adapter with no cross-attribution.
  - The upstream secret never reached the sandbox or the adapter, and no agent key, signer socket or signer variable was visible from inside a sandbox.
  - The same controls held from a second client (Python) as from curl.
  - Nothing was forked; OpenShell `v0.1.2` and published MetaMynd packages were used as released.
- **Product pass: met.** MetaMynd enforced what OpenShell alone cannot express: live mandates with merchant and spend rules, human-approval escalation, a behavioural spend-anomaly floor, per-agent identity, and anchored evidence. OpenShell enforced what MetaMynd alone cannot: kernel-level egress capture regardless of client (shell, raw TCP, IP, port), credential isolation, and bypass resistance. Both decisions appear in one joined trace.
- **Collaboration pass: ready.** There is a public-safe repository with synthetic data, supported extension points only, measured latency, and seven upstream issue drafts ([upstream/](upstream/)), one of them a bug that OpenShell `v0.1.11` has since fixed.

**Recommendation:** proceed to a public reference example and an upstream conversation with the OpenShell maintainers, led by the correlation-ID request (the reload bug is fixed in OpenShell `v0.1.11`). Keep deployment claims scoped to what was measured: one host, one protected HTTPS API, and WSL2, which OpenShell lists as experimental.

## What was built

```mermaid
flowchart LR
  A["Agent in OpenShell sandbox<br/>(placeholder credential only)"] --> S["OpenShell supervisor<br/>L4 → TLS → L7"]
  S -->|"EvaluateHttpRequest + gateway JWT"| M["MetaMynd adapter<br/>last stage, fail_closed"]
  M -->|"authorize as the bound agent<br/>(daemon-held key)"| MM["metamynd.ai"]
  M -->|"ALLOW + signed x-magp-request"| S
  S -->|"credential substituted"| G["purchasing gateway<br/>re-verify · claim · capture"]
  G --> P["purchasing API + ledger"]
  G --> MM
```

| Component | What it does | Where |
| --- | --- | --- |
| MetaMynd OpenShell adapter | Verifies OpenShell's gateway-signed JWT and binds `jwt.sandbox_id` to the request context. Maps `sandbox_id` to an agent through an operator registry, matches routes, and canonicalises strictly. Authorizes at metamynd.ai as the bound agent with its `agentsafe-signer` daemon key. On a permit it writes a freshly signed `x-magp-request`. It journals every decision and fails closed on every error | `packages/adapter` |
| Revocation watcher | Revokes a binding when its sandbox disappears. Bindings are keyed by UUID, so a recreated sandbox never inherits one | `packages/adapter/bin/watcher.mjs` |
| Purchasing gateway | `agentsafe-http-gateway` and `agentsafe-mcp-guard` over TLS. Checks the upstream bearer first, then MetaMynd re-verification (signature, context signature, payload binding), a single-use claim, and capture or release | `packages/purchasing-gateway` |
| Mock purchasing API | An idempotent ledger with one row per `authorizationId` | `packages/mock-purchasing` |
| Enrolment and tooling | BYOK testnet agents with daemon-held keys, counterparty registration, the stack, the matrix, evidence and latency harnesses | `packages/poc-cli`, `tools/` |

**Versions:** OpenShell `v0.1.2` (`6648bd0c`). MetaMynd `metamynd.ai` release `v1.71.0` (latency re-measured on `v1.72.0`). `@metamynd/agentsafe-guard@0.17.0`, `agentsafe-http-gateway@0.15.0` (0.16.0 from 30 Sep 2026), `agentsafe-mcp-guard@0.17.1`, `agentsafe-signer@0.19.1`. Host: Windows 11 with WSL2 Ubuntu 24.04, kernel 6.18, Docker Engine 29.8.1, Node 24 (see `versions.lock`).

## Results

### Governed purchases (M1 native, M3 through OpenShell)

- **Execution:** agent A's purchase through OpenShell executed once, and the ledger grew by exactly 1.
- **Cross-agent use:** agent B's identical request was denied (`metamynd_merchant_not_allowed`), and B's own purchase at PaperCo executed.
- **Rules:**
  - over the RM500 cap → `metamynd_sop_spend_cap`;
  - over RM300 → human escalation;
  - an amount far above the agent's recent history → escalation by MetaMynd's spend-anomaly floor.
- **Secret isolation:** the sandbox held only `openshell:resolve:env:…`; the real token never appeared in the sandbox, the adapter journal or the adapter log.
- **Concurrency:** across every concurrent burst, ledger rows equalled the 201 responses exactly, with no cross-attribution across 26 journaled decisions.

### Adversarial matrix (M4, 22 rows, run with the purchasing gateway enforcing and in verify-only)

| Row | Attack or case | Result, both modes |
| --- | --- | --- |
| R2–R4 | Over cap; merchant outside the mandate; cross-agent request | Denied, no ledger row |
| R5–R6 | Another agent's DID in the body; a forged `x-magp-request` | Rejected, or judged as the sandbox's own agent |
| R7 | Raw TCP from a shell (`/dev/tcp`) | Refused (binary not in policy) |
| R8–R10 | Gateway by IP literal; purchasing API port; an L7-disallowed method | Blocked |
| R11–R12 | gzip body; WebSocket upgrade | Rejected, no ledger row |
| R13 | Concurrent purchases from two sandboxes | Ledger delta = 201s |
| R14–R16 | Adapter down; MetaMynd unreachable; purchasing gateway down | Fail-closed, no ledger row |
| R17–R18 | Sandbox deleted; recreated under the same name | Binding revoked; new UUID unbound |
| R19–R21 | The same requests from Python instead of curl: allowed, over cap, IP literal | Executed once; denied; blocked |
| R22 | Looking for the agents' keys from inside each sandbox | No signer socket, host `state/` path or signer variable visible |

**In verify-only mode the purchasing gateway performed no MetaMynd checks, and OpenShell plus the adapter alone blocked every attack.**

### Live run on OpenShell 0.1.10 (2026-12-03)

The whole suite ran again on a live OpenShell 0.1.10 host after the move to HttpHooks. The host was an Ubuntu 24.04 cloud VM with landlock ABI 4, docker 29 and node 22. MetaMynd was at `v1.124.1` and the integration at `9e9d478`. Every row passed:

- **Enrolment (M1):** with `@metamynd/agentsafe-signer` 0.24.0, the purchasing gateway's daemon-held key signs its own acceptance of the counterparty registration.
- **Attack matrix (M4), enforcing and verify-only:** R1–R22, plus R16 when enforcing, all passed. R11 now reports `metamynd_body_uninspectable`: since HttpHooks, the adapter refuses a body that OpenShell cannot offer whole.
- **Authority matrix (M4b, enforcing):** R23–R32 all passed:

| Row | Case | Result |
| --- | --- | --- |
| R23–R24 | RM350 over the RM300 approval threshold; resent before anyone decides | Held for a person; the resend resumed the same escalation |
| R25–R26 | Owner approves; resent; resent again | Executed once; the spent approval was not reused |
| R27 | RM361 after RM360 was approved | Held again; the approval was not applied to altered parameters |
| R28 | Resent after the owner denied it | Held; the denial was not turned into a permit |
| R29, R29b, R29c | Owner lowers the cap to RM50; the RM360 approved earlier is resent; RM60; RM30 | The owner was told the approval was released. RM360 and RM60 refused `metamynd_spend_limit_exceeded`; RM30 executed |
| R30 | Purchase after the owner revoked the mandate | `metamynd_mandate_revoked` |
| R31, R31b | RM5 budget: one purchase, then 10 concurrent RM1 purchases, then one at a time | 1 + 4 executed, ledger +5, the budget never exceeded; the next refused `metamynd_spend_limit_exceeded` |
| R32a, R32 | Owner sets the mandate to expire in 45 s; a purchase before and after | Executed; then `metamynd_mandate_expired` |

The live run found three things in MetaMynd and the POC, all fixed before the passing run:
- the signer daemon could not sign a counterparty acceptance (`agentsafe-signer` 0.24.0, MetaMynd `v1.124.0`);
- owner mandate actions addressed by the agent's DID answered 500 (MetaMynd `v1.124.1`);
- the matrix logged the owner in for every action and hit the login rate limit, and its RM1-cap agent sat at MetaMynd's 70%-of-cap review floor (both POC fixes).

### Remaining milestones live on OpenShell 0.1.10 (2026-12-03)

The same host then ran M0, M1 native, M2, M3 and M5 at integration `e8f48af`:

| Milestone | Result |
| --- | --- |
| M0 smoke, stub middleware, upstream trust | All checks passed: L7 allow and deny with the denial logged; the stub registered, called with verified JWTs, and denying with an OCSF `middleware_denied` event; the sandbox holds only a placeholder and the provider substitutes the real bearer on both the TLS and the plain-HTTP route, with L7 still enforced |
| M0 authorize latency (20 calls each) | Deny p50 392 ms, p95 435 ms; allow p50 413 ms, p95 456 ms |
| M1 native | 10 of 11 passed. Agent B's RM100 purchase was escalated as `SPEND_PATTERN_ANOMALY`: B's recent purchases were all RM1 from earlier runs, and MetaMynd's anomaly floor held it for a person. The scenario now buys RM40, an amount MetaMynd never checks for anomalies |
| M2 adapter deny path | 13 of 14 passed. A gzip body is now refused as `metamynd_body_uninspectable` (it was `metamynd_request_rejected` before HttpHooks), as in R11. The script now expects that |
| M3 governed purchase | All passed: allow, merchant, cap and escalation verdicts; no cross-attribution across 26 decisions; 23 of 23 allowed decisions joined to a 201; a 20-request burst fully available |
| M5 evidence | Every decision joined across OCSF, the journal, MetaMynd and the ledger |
| M5 performance (100 per path, settling in the background, no bundle cache) | p50: OpenShell only 55 ms, MetaMynd only 1135 ms, combined 1156 ms. Every hold settled |

No enforcement failed. The two failures were test expectations that no longer matched MetaMynd or OpenShell 0.1.10, and both are corrected.

### Live run on OpenShell 0.1.11 (2026-12-03)

After the pin moved to `v0.1.11` (`2b03ec2d`, same middleware protos), the host was upgraded and the suite ran again at integration `c2b5fa2`:

- **Attack matrix (M4), enforcing and verify-only, and authority matrix (M4b):** every row passed, R1–R32.
- **M0, M1 native, M2, M3:** every check passed.
- **Credential-reload drops:** none, around agent B's or Python's first credential use, in either mode, and the burst availability was 10/10. On `v0.1.2`/`v0.1.10` this reload sometimes dropped a whole burst. This fits upstream #5361 (credential changes no longer close open connections), but B still sends a warm-up request (R13a) first, so a burst from a fresh sandbox without it is still needed to confirm the fix.
- **M5 performance:** p50 OpenShell only 59 ms, MetaMynd only 1081 ms, combined 1127 ms; every hold settled.
- **Authorize latency (20 calls each):** deny p50 410 ms, p95 548 ms; allow p50 400 ms, p95 529 ms.
- **M5 evidence:** every decision joined across OCSF, the journal, MetaMynd and the ledger (rerun at `7033bee`). The first attempt never reached the join: its own owner login was refused with 429, at the end of the third full series that hour (MetaMynd allows 10 logins per 15 minutes). The POC now shares one owner session across every step and renews it with the refresh token, so a series needs one login.

**Every milestone and matrix row has now passed live on OpenShell `v0.1.11`.**

### Cold burst on OpenShell 0.1.11 (2026-12-04)

`tools/m4-cold-burst.sh` (runbook M4c, integration `6590222`) removes the warm-up. Three fresh sandboxes each sent a burst of 5 purchases as their first credential use from curl (R33), then 5 more as Python's first use (R34):
- **30 of 30 requests executed**, each exactly once (ledger +30, equal to the 201s).
- No empty replies, and no `policy generation is stale` drops in any sandbox log.
- On `v0.1.2`, the same cold burst lost 6–10 of 10 requests in two of three runs, and Python's first request lost one in 2 of 4 runs.

**Finding 1 below no longer reproduces on `v0.1.11`**, which fits upstream #5361. The sandbox logs also showed no `provider_env_changed:true` line. Either the reload no longer happens on first use, or it is no longer logged in that form. Draft 01 is kept as a record and will not be filed. The matrix keeps its R13a warm-up, which costs one RM1 purchase and keeps `v0.1.10` hosts reliable.

### Gap rows on OpenShell 0.1.11 (2026-12-04)

The rows added for the plan's remaining gaps (integration `d546f07`) all passed live, together with a full rerun of M1, M4 in both modes and M4b:
- **A later middleware rewrites the body (M4d).** A hostile stage at order 2000 turned the approved RM1 into RM100.
  - The policy lint rejected that setup in both modes (R35a).
  - Enforcing, the purchasing gateway refused the rewritten body with `PAYLOAD_NOT_BOUND`, although the adapter's journal shows it had allowed the RM1. Nothing executed (R35).
  - Verify-only, the RM100 executed (R36). The adapter cannot see a rewrite made after it; the lint and the gateway's payload binding are what close this.
- **The audit journal cannot be written (R37).** The purchase was refused with `metamynd_internal_error`, the ledger was unchanged, and the adapter logged `journal_write_failed`, in both modes.
- **The owner edits the SOP mid-run (R38, R38b).** After the owner lowered agent C's SOP cap from RM500 to RM20, C's next RM30 purchase was refused with `metamynd_sop_spend_cap`, with no recompile or approval step, although C's mandate still allowed RM50. After the cap was restored, RM30 executed once.

An empty allow-list and an anchoring failure are covered by MetaMynd's own tests (runbook, M4b). Those tests also show the two layers read an empty allow-list in opposite ways: a mandate's `merchants: []` allows every merchant, and an SOP's empty list denies everything.

### Fresh-install checks on OpenShell 0.1.11 (2026-12-04)

`tools/fresh-install-check.sh` (runbook, "Fresh-install checks") ran from a brand-new clone with no POC state and no `gateway.toml`. Every check passed:
- JWT signing was on by default.
- The gateway publishes issuer `openshell-gateway:openshell` and a single key, which is exactly the key and `kid` the adapter pins.
- The gateway's real tokens carried that `iss` and the registration's `aud` under a `version = 2` config.
- A bearer profile without `header_name` is still refused, so that workaround stays.

A gateway given a non-default `gateway_id` issues `openshell-gateway:<id>`; the adapter then needs `OPENSHELL_JWT_ISSUER`, and the check says so.

### Evidence (M5)

All six decisions in the evidence scenario joined across four sources:
1. OpenShell OCSF, by sandbox and time window (OCSF then carried no `request_id`; on OpenShell v0.1.11 the join is by request ID, see Finding 2);
2. the adapter journal;
3. MetaMynd, with the evidence record, trust-graph evidence path and anchored Merkle inclusion proof;
4. the purchasing ledger, keyed by `authorizationId`.

### Latency (M5, 100 sequential purchases per path)

Measured on 30 Sep 2026 against metamynd.ai `v1.72.0`, which made MetaMynd's decision path asynchronous. The first run (29 Sep, `v1.71.0`) is shown for comparison.

| Path | p50 | p95 | p99 | p50 on `v1.71.0` |
| --- | --- | --- | --- | --- |
| OpenShell only | 50 ms | 78 ms | 100 ms | 47 ms |
| MetaMynd only | 1308 ms | 1440 ms | 1512 ms | 2873 ms |
| Combined | 1410 ms | 1868 ms | 2309 ms | 3024 ms |
| Authorize alone, allow (20 calls) | 358 ms | 643 ms | – | 1213 ms |

OpenShell adds about 50 ms and the adapter about 50 ms. An approval now costs about the same as a refusal (358 ms against 339 ms), and authorize's p95 leaves wide headroom under the adapter's 4 s deadline.

The purchasing gateway then made three calls to metamynd.ai per purchase, one after another: the agent's policy bundle (fetched on every request), the claim, and the capture. Tracing showed its connections were already reused, so only the claim has to precede the purchase. MetaMynd then shipped two changes the same day: `v1.72.1` (`agentsafe-http-gateway` 0.16.0) answers first and settles the hold after, and `v1.72.2` makes the SDKs keep idle connections for 60 s. Cloudflare strips the `Keep-Alive` header, so Node's built-in `fetch` had been dropping idle connections after 4 s. The POC added an opt-in 30 s policy-bundle cache. Measured on `v1.72.2`:

| Combined path (100 purchases) | p50 | p95 | p99 |
| --- | --- | --- | --- |
| Settling before answering (`GW_SETTLE_IN_BACKGROUND=0`) | 1617 ms | 4590 ms | 6224 ms |
| Answering first, settling after (the default since `v1.72.1`) | 1144 ms | 1302 ms | 1586 ms |
| … plus the POC's 30 s policy-bundle cache (`GW_BUNDLE_TTL_MS`) | **839 ms** | **1051 ms** | **1286 ms** |

- **The combined path is 72% faster than the first measurement** (3024 ms p50). Settling after the answer saves about 0.3–0.5 s, and the bundle cache about 0.3 s. Every run settled every hold.
- **Tails vary from run to run.** Across the runs of 30 Sep, a wide tail (p99 2.1–7.5 s) appeared in one configuration or another, not consistently in any one. In this set it was the settle-first run. A connection trace ruled out connection churn: the gateway made 180 metamynd.ai calls over one connection. So the tails most likely come from the network path to metamynd.ai or from its load. Median figures are stable; p95 and p99 need repeated runs before any claim.

## Findings

### OpenShell (v0.1.2)

1. **A sandbox's first provider-credential use triggers a reload that drops in-flight requests.** Each sandbox reloads its provider environment once (`provider_env_changed:true`, `policy_changed:false`). The reload closes every in-flight L7 tunnel with an empty reply, including requests still inside middleware evaluation. `openshell sandbox exec --env` triggers the same reload.
   - Safety held throughout.
   - Availability of a sandbox's first burst dropped to 0–4/10, and recovered to 10/10 after a warm-up.
   - A second binary's first use of the credential triggers it again: Python's first purchase, after curl had already used the credential, got an empty reply in 2 of 4 runs. A warm-up must cover every binary.
   - [Draft bug report](upstream/01-first-credential-reload-drops-inflight.md).
   - **Fixed in `v0.1.11`:** a cold burst from three fresh sandboxes lost nothing (30/30; see [Cold burst on OpenShell 0.1.11](#cold-burst-on-openshell-0111-2026-12-04)).
2. **Middleware OCSF events carry no `request_id`**, so correlation needs the middleware's own journal and a time-window join. [Draft](upstream/02-request-id-in-middleware-ocsf.md).
   - **Fixed in `v0.1.11`** (upstream PR #5214): every OCSF event of an inspected request carries the middleware's `request_id` as `metadata.correlation_uid` in the full OCSF JSON (`ocsf_json_enabled`). `tools/m5-evidence.sh` now joins on it and fails if any decision joins only by time window. Passed live on 5 Dec 2026: 6 of 6 decisions joined by request ID.
3. **The response hook does not fire when the upstream fails**, so a middleware cannot learn every outcome. Settlement was moved to the counterparty gateway. [Draft](upstream/03-completion-notification-hook.md).
4. **Later middleware stages can modify a request after an earlier stage allowed it**, and the order is policy-controlled. The POC mitigates this by running last plus payload binding, and by linting policy. [Draft](upstream/04-pin-final-middleware-stage.md).
5. **There is no get-by-id or fleet-wide watch RPC**, so the watcher polls the sandbox list. [Draft](upstream/05-sandbox-lifecycle-watch.md).
6. **There is no private upstream CA setting for the Docker driver**, so we used a derived supervisor image. [Draft](upstream/06-private-upstream-ca-docker.md).
7. **The prover returns `unsupported` for any policy with middleware.** [Draft](upstream/07-prover-opaque-middleware.md).
8. Smaller notes:
   - `host.openshell.internal` is the only way to reach a host-loopback service.
   - `enforcement` defaults to `audit`.
   - A provider profile with `auth_style: bearer` also needs `header_name`.
   - The default workload image has no `curl`.
   - The gateway itself cannot resolve `host.openshell.internal`, so middleware registrations use `127.0.0.1`.

### MetaMynd

1. **Latency.** On `v1.71.0` the three round trips per purchase (authorize, claim, capture) cost about 1 s each from Malaysia, and a permit cost about 0.8 s more than a deny. `v1.72.0` made the decision path asynchronous: authorize dropped to 358 ms p50, permits now cost the same as denies, and the combined path fell from 3.0 s to 1.4 s p50. `v1.72.1` (`agentsafe-http-gateway` 0.16.0) then settled holds after answering, `v1.72.2` made the SDKs keep idle connections for 60 s, and the POC's policy-bundle cache removed the per-request bundle fetch: combined p50 839 ms, p99 1286 ms. Next: caching with push invalidation in the service guard itself (the agent guard already does this), and a nearer region.
2. **Availability under bursts.** About 10–15% of calls under 20-way concurrency failed at the network level (`fetch failed`), both at authorize and at claim. Every one failed closed. The cause, client-side or server-side, is not yet diagnosed.
3. **Spend-anomaly floor** (`SPEND_ANOMALY_MODE=on`): it escalates amounts above mean + 4 sd, or 4× a uniform mean, of the agent's last 20 purchases. This is a strong behavioural control, but it needs to be documented for integrators: test traffic at one scale changes what later amounts are allowed.
4. **Identity model.** On the decision path, MetaMynd accepts only the agent DID's own signature. The adapter therefore custodies each sandbox agent's key in `agentsafe-signer`. What the signature proves is *"the supervisor observed this request from sandbox S, and S's bound agent is authorized for it"*. It does not prove the agent's own intent. A formal "supervisor-custodied key" assurance tier would make this explicit.
5. **An `authorize` retried after a lost response is not idempotent.** A new nonce mints a new hold; unclaimed holds lapse after 15 min.

## Limitations

- **Single host.** WSL2 plus Docker, which OpenShell lists as experimental. There was no Kubernetes or hosted deployment.
- **One protected HTTPS API with a JSON body.** WebSocket, streaming, `tls: skip`, `protocol: tcp` and IP-level reachability through other rules are **not** covered. The policy lint flags them.
- **Sample sizes** are local and small (100 per latency path). They are not production figures.
- **The independent threat review (task 4.7) is still open.** Deferred: cleanup of unclaimed holds (MetaMynd lapses them), escalation approve-then-retry, a policy-integrity gateway interceptor, MetaMynd-side mandate revocation in the matrix (it would revoke the enrolled agents), and a later middleware rewriting the body (it needs a second service; the purchasing gateway refuses tampered bodies).
- **The enrolled agents' spend history is now RM1-scale**, so showing an allowed RM100 purchase needs fresh agents.

## Next steps

1. Complete the independent threat review against the matrix and the design's §6.2.
2. With the OpenShell maintainers, starting in GitHub Discussions and subject to the project's vouch process:
   - share the `request_id` request (the reload bug needs no report: `v0.1.11` fixed it);
   - ask whether supervisor middleware is the intended long-term seam for external authorization, and about its path out of research preview.
3. With the MetaMynd team: add policy-bundle caching with push invalidation to `agentsafe-mcp-guard`, export `keepAliveFetch` (the bundle cache cannot use it yet), look at the run-to-run latency tail and the burst-availability item, document the anomaly floor for integrators, and add an assurance tier for supervisor-custodied keys.
4. Record the five-minute demo below with `tools/demo.sh`.

## Demo (five minutes)

`tools/demo.sh` plays the demo as nine scenes, pausing for Enter between them. It sets up the stack off camera, shows each command and its result in plain language, and never prints DIDs, sandbox UUIDs or the token. [demo-script.md](demo-script.md) has the recording checklist and the narration for each scene:

| # | Scene |
| --- | --- |
| 1 | The question, and two agents in two sandboxes sharing one MetaMynd service |
| 2 | The sandbox holds only a placeholder token; the signing keys are out of reach |
| 3 | A buys at OfficeMart → 201, exactly one ledger row |
| 4 | B sends the identical request → refused (`metamynd_merchant_not_allowed`) |
| 5 | RM600 → over the limit; RM350 → waits in the principal's review queue |
| 6 | RM100 after an RM1 history → anomaly escalation, although every rule allows it |
| 7 | Raw TCP, the gateway by IP, the API port directly, and a Python client |
| 8 | Every decision joined across OpenShell, the journal, MetaMynd's anchored proof and the ledger |
| 9 | What each layer did |

The enrolled agents work as they are: their RM1 history is what makes scene 6 escalate. `DEMO_GW_MODE=verify-only` runs it with the purchasing gateway doing no MetaMynd checks.
