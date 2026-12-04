# [Bug] A provider-environment reload closes in-flight L7 tunnels, including requests mid-middleware, with an empty reply

*Draft for NVIDIA/OpenShell. Not filed. Uses the bug-report template sections. Filing needs a vouched contributor.*

> **Resolved in OpenShell v0.1.11; do not file.** ai-openshell/openshell#5361 stopped policy reloads and credential changes from closing every open connection. On 4 Dec 2026 `tools/m4-cold-burst.sh` ran steps 3 and 6 below on v0.1.11 against three fresh sandboxes with no warm-up. All 30 requests (curl's and Python's first use) executed once, with no empty replies and no stale-generation drops. This draft stays as a record of the v0.1.2–v0.1.10 behaviour.

## User story
As an operator running an authorization middleware with a 1–3 s decision time, I want requests that OpenShell has already admitted to finish or fail with an explicit status when the sandbox's provider environment reloads. They should not be silently cut off.

## Problem statement
On v0.1.2, the supervisor sometimes detects `provider_env_changed:true` with `policy_changed:false`. When it does, it bumps the policy generation and closes **every in-flight L7 tunnel**, including requests whose middleware evaluation is still running. The client sees an empty reply (curl `(52) Empty reply from server`), with no 403 and no 503.

Three triggers were observed:
1. **A sandbox's first use of a provider credential.** The sandbox reloads about 1–2 s after its first request that resolves a provider placeholder. The reload can also drop that first request itself.
2. **The first use of the credential by a second binary in the same sandbox.** Both binaries were allowed in the policy. The sandbox had already used the credential from `curl` minutes earlier; the first request from `python3.12` then got an empty reply. That happened in 2 of 4 runs; the second run counted one stale-generation drop around it, and a retry succeeded. So the reload is at least per binary, not once per sandbox.
3. **`openshell sandbox exec --env KEY=VALUE`**, about 0.8 s after the exec session opens.

## Impact
- A new sandbox's first burst of requests is dropped. In our runs, availability of that burst was 0/10 and 4/10, against 10/10 after a one-request warm-up.
- The client cannot tell a dropped request from a network failure, and gets no retry hint.
- With middleware in the path (1–3 s per decision), the exposure window is wide.
- Current workaround: send one warm-up request **per binary** per sandbox and wait several seconds before real traffic, and never use `exec --env` while traffic is in flight. Neither is acceptable for a production agent, which may start new tools at any time.

## Reproduction
1. Gateway v0.1.2, Docker driver. Register an operator middleware that takes about 2 s to answer (any stub that sleeps and then allows).
2. Import an endpointless provider profile with a bearer credential, create a provider, and create a sandbox with that provider plus a policy binding the credential to an HTTPS endpoint, with the middleware attached.
3. **Without any earlier request from this sandbox**, start 5 concurrent `curl` requests to that endpoint using `Authorization: Bearer $TOKEN_ENV`.
4. Observe the empty replies. `openshell logs <sandbox> --source sandbox` shows:

```
HTTP:POST [INFO] ALLOWED POST http://host.openshell.internal:8443/purchase-requests [policy:purchasing engine:l7]      (x5)
CONFIG:DETECTED Settings poll: config change detected [old_revision:… new_revision:… policy_changed:false provider_env_changed:true]
NET:OPEN [MED] DENIED host.openshell.internal:8443 [reason:L7 tunnel closed before inspection because policy changed:
  policy generation is stale [captured_generation:2 current_generation:3]]                                                   (x5)
```

5. Repeat after one warm-up request and an 8 s pause: all 5 succeed.
6. Allow a second binary (for example `/usr/bin/python3.12`) for the same endpoint. After the warm-up, send one request from it: it can get an empty reply, with another stale-generation drop in the log.

## Environment
OpenShell v0.1.2 (`.deb`, systemd user gateway, Docker driver 29.8.1), WSL2 Ubuntu 24.04, kernel 6.18.

## Proposed design
- When only the provider environment changed, let admitted requests finish under the generation they were admitted with. The credential they would use is unchanged or only newly installed.
- If a request must be aborted, return a retryable `503` with a stable `error` code, and emit an OCSF event naming the request.
- Consider completing provider readiness before the sandbox reports Ready, so that the first credential use doesn't trigger a reload.

## Alternatives considered
- Client-side retry on an empty reply. Unsafe in general for POST, because the client cannot know whether the upstream executed.
- A warm-up request per sandbox. This is our workaround; it is operationally brittle.

## Acceptance criteria
- Concurrent first requests from a new sandbox all complete (or all get an explicit retryable status) when the only change is provider readiness.
- A second binary's first credential use does not abort in-flight requests.
- `exec --env` does not abort other in-flight requests in the sandbox.
