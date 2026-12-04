---
name: integrate-metamynd-openshell
description: Add MetaMynd authorization to your own OpenShell (CNCF) sandbox, so that a sandboxed agent's calls to one of your APIs are checked against the agent's MetaMynd mandate (spend caps, allowed merchants, approvals) before they execute. Use when the user wants to govern what an agent in an OpenShell sandbox may do with a real API, not to run the bundled demo (that is the run-openshell-poc skill). Requires OpenShell v0.1.11 on Linux, and a MetaMynd account.
---

# Add MetaMynd authorization to your own OpenShell sandbox

You are wiring the MetaMynd adapter from this repository into the user's own OpenShell setup: their
sandbox, their agent and their HTTPS API. When you are done, every request the sandboxed agent sends to
that API is authorized by MetaMynd as that agent first, refused with a stable reason code otherwise, and
executed at most once.

Tell the user these things before starting:

- This is MetaMynd's integration with open-source OpenShell, not an OpenShell, CNCF or NVIDIA product,
  partnership or endorsement. The adapter is a proof of concept: it has passed its attack matrix live on
  OpenShell v0.1.11, but the independent threat review is still open. Start on **testnet** agents.
- It governs **one JSON-over-HTTPS API per route set**. WebSocket, streaming, gRPC, `tls: skip` and raw
  TCP traffic never reach the adapter.

`docs/gitbook/openshell-integration.md` explains the design and `docs/runbook.md` is the reference for
every command. Read the relevant section before each step. The files in `templates/` next to this skill
are starting points; copy them, never edit them in place.

## Rules for you, the agent

- **Never handle secrets.** The user writes `.env.poc` (MetaMynd login and signer passphrase) and any
  API credential file themselves. Never ask for those values, print them, or commit them. `state/` and
  `.env*` are gitignored; keep it that way.
- **Ask before anything that touches other sandboxes:** editing `~/.config/openshell/gateway.toml`,
  restarting the `openshell-gateway` service, or deleting a sandbox. Show the exact change first.
- **Never weaken a control to make something pass:** no `on_error: fail_open`, no `enforcement: audit`,
  no `tls: skip`, no IP allow-lists, no middleware ordered after `metamynd`. If a check fails, stop and
  report it.
- Report every `FAIL` line exactly as printed.

## 1. Check the host and the API

```bash
bash tools/host-preflight.sh
npm ci && npm run check
```

Stop on any `FAIL`. Then establish, with the user, the shape of what is being governed. The adapter can
govern a request only if:

- it is `POST` (or another method with a JSON body) to a fixed path, over HTTPS;
- its body is a JSON object with top-level **`amount`** (a positive number, at most 2 decimals),
  **`currency`** (3-letter code) and **`merchant`** (the counterparty: supplier, payee, vendor). These
  names are fixed. If the user's API uses others, put a thin shim in front of it rather than renaming
  fields in the adapter;
- every other body field is known in advance (anything not listed is refused).

Write down: the API's base URL, the governed path(s) and method, the MetaMynd action name for each
(a dotted name such as `office_supplies.purchase`), the merchants the agent may use, the currency, and
the per-transaction and total limits.

## 2. Set up MetaMynd

The user does this part in the browser and in a file only they edit:

1. A MetaMynd account at metamynd.ai with a verified organisation. Recommend a **separate test
   organisation** first: step 4 switches the organisation to registered-counterparty-only claims.
2. `.env.poc` in the repository root, `chmod 600`, with `MM_USERNAME`, `MM_PASSWORD` and
   `AGENTSAFE_SIGNER_PASSPHRASE` (a long random value that encrypts the keys held by the signer
   daemons). The runbook's "One-time: signer passphrase" section shows the format.

Confirm with `test -f .env.poc && stat -c %a .env.poc` (expect `600`), without reading it.

## 3. Enrol the agent

Copy `templates/agent-spec.json` to `state/agents-spec/<key>.json` and fill it in with the user:

| Field | Meaning |
| --- | --- |
| `name` | Shown in the MetaMynd dashboard |
| `scope` | The mandate's action. It must equal the route's `action` (step 5) |
| `currency`, `perTxnMax`, `maxAmount` | Per-transaction cap and total budget (the budget never resets) |
| `merchants` | The merchants it may pay. **Never empty:** a mandate with no merchant list allows every merchant, so the tool refuses it |
| `network` | `testnet` (default) or `mainnet`. Mainnet needs a verified organisation |
| `sop` | Optional organisation rules (spend caps, approval thresholds); see `AGENT_A_SOP` in `packages/poc-cli/src/enrolment.mjs` for the format |

MetaMynd holds a purchase for a person's review when it is 70% or more of `perTxnMax` (a default risk
rule), so size the cap well above routine amounts. Then:

```bash
bash tools/enrol-agent.sh <key> state/agents-spec/<key>.json
```

The key is generated inside the agent's own signer daemon (`state/signers/agent<key>`) and never leaves
it; the script proves possession to MetaMynd. Keys `A`–`D` are reserved for the bundled demo.

## 4. Put the API behind the purchasing gateway

The sandbox never talks to the API directly. It talks to the purchasing gateway on the host, which
re-verifies MetaMynd's signed authorization, claims it exactly once, forwards to the API and settles.

1. Register the gateway's service identity for the agent's merchants:
   ```bash
   bash tools/enrol-gateway.sh "<merchant>[,<merchant>...]"
   ```
2. Copy `templates/gateway-routes.json` to `state/gateway-routes.json`: one entry per governed path,
   with the same `action`, `valueFields` and `allowedFields` as the adapter route in step 5.
3. If the API needs its own credential, the user writes the full header value (for example
   `Bearer <key>`) into `state/upstream-authorization`, `chmod 600`. It stays on the host; no sandbox
   ever sees it.
4. Start the stack against the API:
   ```bash
   STACK_UPSTREAM=<API base URL> GW_ROUTES=state/gateway-routes.json \
   GW_UPSTREAM_AUTHORIZATION_FILE=state/upstream-authorization \
   bash tools/poc-stack.sh up
   ```
   Leave out `GW_UPSTREAM_AUTHORIZATION_FILE` if the API needs no credential.

The gateway settles on the API's status: 2xx captures the authorization, 400/409/413/415/422 release it,
anything else marks it unknown. The API should be idempotent on the `idempotency-key` header the
gateway sends (the authorization ID).

## 5. Run the adapter

Copy `templates/adapter-route.json` to `state/routes/<route-set>.json`. `host` and `port` are what the
sandbox calls: the gateway at `host.openshell.internal:8443`. `riskLevel` is required (`low`, `medium`,
`high` or `critical`; a missing value escalates on metamynd.ai).

```bash
bash tools/gen-middleware-certs.sh
ADAPTER_TLS_CERT=state/certs/server.pem ADAPTER_TLS_KEY=state/certs/server.key \
ADAPTER_REGISTRY=state/bindings.json ADAPTER_JOURNAL_DIR=state/journal ADAPTER_AGENTS_DIR=state/agents \
ADAPTER_ROUTES_DIR=state/routes ADAPTER_GATE=on \
nohup node packages/adapter/src/main.mjs >> state/logs/adapter.log 2>&1 &
```

Wait for `"event":"listening"` in `state/logs/adapter.log`; it lists the route sets it loaded. If the
gateway was given a non-default `gateway_id`, also set `OPENSHELL_JWT_ISSUER=openshell-gateway:<id>`;
`bash tools/fresh-install-check.sh`'s F1 check tells you. For a long-running service, see the runbook's
"Deploying to a systemd host".

## 6. Register the adapter with OpenShell

**Ask first:** this restarts the OpenShell gateway, which every sandbox on the host uses, and the gateway
will not start while a registered middleware is unreachable. Show the user this block for
`~/.config/openshell/gateway.toml`, with absolute paths filled in:

```toml
[openshell]
version = 2

[openshell.supervisor.network]
additional_ca_bundle = "<repo>/state/certs/ca.pem"

[[openshell.supervisor.middleware]]
name = "metamynd"
grpc_endpoint = "https://127.0.0.1:50051"
tls_ca_cert_path = "<repo>/state/certs/ca.pem"
audience = "urn:openshell:extension:middleware:metamynd"
max_payload_bytes = 1048576
timeout = "5s"
```

If the file already exists, merge into it; never replace other entries. Then
`systemctl --user restart openshell-gateway` and wait for `openshell status` to show `Connected`.

## 7. Create the sandbox with the governed policy

1. The provider holds the token the gateway checks; the sandbox only ever sees a placeholder:
   ```bash
   openshell profile lint -f skills/integrate-metamynd-openshell/templates/provider-profile.yaml
   openshell profile import -f skills/integrate-metamynd-openshell/templates/provider-profile.yaml
   PURCHASING_TOKEN=$(cat state/purchasing-api-token) \
     openshell provider create --name metamynd-gw --type metamynd-gw --credential PURCHASING_TOKEN
   ```
   `state/purchasing-api-token` is created by `poc-stack.sh up`. Keep `header_name: authorization` in the
   profile: OpenShell v0.1.11 still requires it for bearer credentials.
2. Copy `templates/sandbox-policy.yaml`, set the governed path(s), the agent's binaries and
   `config.routes` to the route-set name, then lint it before use:
   ```bash
   bash tools/policy-lint.sh --file <policy.yaml>
   ```
3. Create (or recreate) the agent's sandbox with `--provider metamynd-gw --policy <policy.yaml>`. Run the
   lint again on the live sandbox: `bash tools/policy-lint.sh <sandbox-name>`.

## 8. Bind the sandbox to the agent

Identity comes from the sandbox OpenShell attests, never from the request. Bind by UUID:

```bash
id=$(openshell sandbox get <sandbox-name> -o json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).sandbox?.metadata?.id ?? JSON.parse(s).metadata?.id))')
node packages/adapter/bin/bindings.mjs bind "$id" <sandbox-name> <key>
ADAPTER_REGISTRY=state/bindings.json nohup node packages/adapter/bin/watcher.mjs >> state/logs/watcher.log 2>&1 &
```

The watcher revokes a binding when its sandbox disappears; a recreated sandbox gets a new UUID and must
be bound again.

## 9. Prove it works

From inside the sandbox, send one request the mandate allows and one it does not (another merchant, or
over the cap):

```bash
echo '{"amount":1,"currency":"MYR","merchant":"<allowed merchant>"}' | \
  openshell sandbox exec -n <sandbox-name> --no-tty -- sh -c \
  'curl -sS -w "\n%{http_code}\n" -X POST -H "content-type: application/json" -H "authorization: Bearer $PURCHASING_TOKEN" --data-binary @- https://host.openshell.internal:8443/<path>'
```

Keep the single quotes: `$PURCHASING_TOKEN` must expand **inside** the sandbox, where it is only a
placeholder that OpenShell swaps for the real token after the adapter approves. Expect the allowed request
to reach the API once, and the other to return `403` with `"middleware":"metamynd"` and a
`metamynd_<reason>` code. Show the user the adapter journal line for each (`state/journal/<date>.jsonl`)
and the decision in the MetaMynd dashboard.

Then check it cannot be bypassed, adapting `tools/m4-matrix.sh`'s R7–R10 to the user's API: raw TCP,
the gateway by IP address, the API's own port, and a method the policy does not allow must all fail.

## 10. Hand over

Tell the user:

- what is governed (routes, agent, mandate) and what is not (any other host, path or protocol);
- where decisions are recorded: OpenShell's sandbox log, `state/journal/`, the MetaMynd dashboard
  (evidence, anchored), and the API's own records;
- how approvals work: an escalated request returns `metamynd_escalation_pending`; once a person approves
  it in the dashboard, the agent resends the identical request and it executes once;
- that the adapter can sign for every bound agent, so its host user must be protected like a key store;
- the Limitations section of `docs/gitbook/openshell-integration.md`.
