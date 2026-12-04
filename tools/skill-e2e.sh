#!/usr/bin/env bash
# End-to-end check of skills/integrate-metamynd-openshell: follows the skill's steps 3-9 literally, with the skill's own
# templates, from a clone that has never run the POC. The mock purchasing API stands in for "your API" (started on its
# own, the way a user's API already runs), and a fresh testnet agent "skilltest" stands in for the user's agent.
#   S3  tools/enrol-agent.sh with templates/agent-spec.json
#   S4  tools/enrol-gateway.sh, templates/gateway-routes.json, STACK_UPSTREAM=... tools/poc-stack.sh up (no mock started)
#   S5  the adapter with ADAPTER_ROUTES_DIR=state/routes and templates/adapter-route.json
#   S6  the gateway.toml block the skill shows (tools/lib/openshell.sh writes exactly that)
#   S7  templates/provider-profile.yaml and templates/sandbox-policy.yaml, linted as a file and live
#   S8  the skill's sandbox-UUID one-liner, bindings.mjs bind, the watcher
#   S9  allowed (executes once), another merchant and over the cap (refused, nothing executes), and no bypass
# At the end the test agent's mandate is revoked. Needs .env.poc (MM_USERNAME, MM_PASSWORD,
# AGENTSAFE_SIGNER_PASSPHRASE) and no gateway.toml (the runner's 'skill' mode handles both).
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
. tools/lib/openshell.sh
. tools/lib/poc-run.sh
SKILL=skills/integrate-metamynd-openshell
T=$SKILL/templates
KEY=skilltest
PROFILE_ID=metamynd-gw
PROVIDER=metamynd-gw
SB="skill-e2e-$$"
MOCK_PID=""
FAIL=0
label=skill-e2e
mkdir -p docs/report/runs state/logs

finish() {
  save_sandbox_logs "$label"
  run_cleanup
  [[ -n "$MOCK_PID" ]] && { kill "$MOCK_PID" 2>/dev/null; wait "$MOCK_PID" 2>/dev/null; }
  if [[ -f state/enrolment.json ]] && enrolment_field "e.agents[\"$KEY\"]?.policyId" >/dev/null 2>&1; then
    # Mark the test agent as a matrix-style disposable agent, so owner.mjs may revoke its mandate.
    node -e 'const fs=require("fs");const p="state/enrolment.json";const e=JSON.parse(fs.readFileSync(p,"utf8"));e.agents[process.argv[1]].disposable=true;fs.writeFileSync(p,JSON.stringify(e,null,2)+"\n",{mode:0o600})' "$KEY"
    node packages/poc-cli/bin/owner.mjs revoke "$KEY" >/dev/null 2>&1 && echo "note  test agent $KEY revoked" || echo "warn  could not revoke test agent $KEY; revoke it in the MetaMynd dashboard"
  fi
}
trap finish EXIT
row() { # <id> <desc> <want-regex> <got> <delta> [want-delta]
  if [[ "$4" =~ ^($3)$ && "$5" == "${6:-0}" ]]; then ok "$1 $2 -> $4, ledger +$5"; else bad "$1 $2 -> ${4:-no response} (want $3), ledger +$5 (want +${6:-0})"; fi
}
probe() { openshell sandbox exec -n "$SB" --no-tty -- sh -c "$1" 2>/dev/null; }

[[ ! -e "$GATEWAY_CFG" ]] || die "$GATEWAY_CFG exists; move it aside first"
require_env MM_USERNAME MM_PASSWORD AGENTSAFE_SIGNER_PASSPHRASE || exit 1
ensure_deps
ensure_images || exit 1

echo "== S3 enrol the agent (templates/agent-spec.json)"
mkdir -p state/agents-spec && cp "$T/agent-spec.json" "state/agents-spec/$KEY.json"
bash tools/enrol-agent.sh "$KEY" "state/agents-spec/$KEY.json" > state/logs/enrol-agent.txt 2>&1; rc=$?
grep -E '^(ok|FAIL|warn) ' state/logs/enrol-agent.txt; (( rc == 0 )) || die "S3 enrol-agent.sh failed (exit $rc)"
did=$(enrolment_field "e.agents[\"$KEY\"].agentDid") || die "S3 no agent $KEY in state/enrolment.json"
ok "S3 agent $KEY enrolled and proved its key"

echo "== S4 the API behind the purchasing gateway"
MOCK_LEDGER_TOKEN=$(private_token state/ledger-token) MOCK_DB=state/purchasing-ledger.sqlite \
  nohup node packages/mock-purchasing/src/main.mjs >> state/logs/your-api.log 2>&1 &
MOCK_PID=$!
wait_log() { for _ in $(seq 1 40); do grep -q "$2" "$1" 2>/dev/null && return 0; sleep 0.5; done; return 1; }
wait_log state/logs/your-api.log '"event":"listening"' || die "S4 the stand-in API did not start"
bash tools/enrol-gateway.sh OfficeMart > state/logs/enrol-gateway.txt 2>&1; rc=$?
grep -E '^(ok|FAIL|warn) ' state/logs/enrol-gateway.txt; (( rc == 0 )) || die "S4 enrol-gateway.sh failed (exit $rc)"
cp "$T/gateway-routes.json" state/gateway-routes.json
STACK_UPSTREAM=http://127.0.0.1:18080 GW_ROUTES=state/gateway-routes.json bash tools/poc-stack.sh up > state/logs/stack-up.txt 2>&1 \
  || { cat state/logs/stack-up.txt; die "S4 poc-stack.sh up with STACK_UPSTREAM failed"; }
grep -q 'no mock started' state/logs/stack-up.txt && ok "S4 the gateway fronts the API at 127.0.0.1:18080 (no mock started by the stack)" \
  || bad "S4 the stack did not use STACK_UPSTREAM: $(tail -n3 state/logs/stack-up.txt | tr '\n' ' ')"

echo "== S5 the adapter (templates/adapter-route.json)"
mkdir -p state/routes && cp "$T/adapter-route.json" state/routes/purchasing-v1.json
start_adapter ADAPTER_ROUTES_DIR=state/routes || die "S5 adapter"
grep -q '"routeSets":\["purchasing-v1"\]' "$ADAPTER_LOG" && ok "S5 the adapter loaded only the route set from state/routes" \
  || bad "S5 adapter route sets: $(grep -o '"routeSets":[^]]*]' "$ADAPTER_LOG")"

echo "== S6 register it with OpenShell (the skill's gateway.toml block)"
write_gateway_cfg || die "S6 gateway.toml"
ok "S6 gateway restarted with the adapter registered"

echo "== S7 provider and sandbox policy (templates)"
openshell profile lint -f "$T/provider-profile.yaml" >/dev/null && openshell profile import -f "$T/provider-profile.yaml" >/dev/null \
  || die "S7 the provider profile template did not lint or import"
CREATED_PROFILE=1
PURCHASING_TOKEN=$(cat state/purchasing-api-token) openshell provider create --name metamynd-gw --type metamynd-gw --credential PURCHASING_TOKEN >/dev/null \
  || die "S7 provider create"
CREATED_PROVIDER=1
cp "$T/sandbox-policy.yaml" state/skill-policy.yaml
bash tools/policy-lint.sh --file state/skill-policy.yaml >/dev/null && ok "S7 the policy template lints clean" || bad "S7 the policy template failed the lint"
create_sandbox "$SB" state/skill-policy.yaml || die "S7 sandbox create"
bash tools/policy-lint.sh "$SB" >/dev/null && ok "S7 the live sandbox's effective policy lints clean" || bad "S7 the live policy failed the lint"

echo "== S8 bind (the skill's commands)"
id=$(openshell sandbox get "$SB" -o json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).sandbox?.metadata?.id ?? JSON.parse(s).metadata?.id))')
[[ "$id" =~ ^[0-9a-f-]{36}$ ]] && ok "S8 the skill's one-liner read the sandbox UUID" || { bad "S8 the skill's one-liner printed '$id'"; id=$(sandbox_id "$SB") || die "S8 no sandbox UUID"; }
node packages/adapter/bin/bindings.mjs bind "$id" "$SB" "$KEY" >/dev/null || die "S8 bind"
start_watcher
ok "S8 sandbox bound to $KEY; watcher running"

echo "== S9 prove it works"
attempt() { # <json>: sets CODE and DELTA, retrying availability failures only
  local n before r reason
  for n in 1 2 3; do
    before=$(ledger_count); r=$(buy "$SB" "$1")
    reason=$(reason_of "$r"); [[ -z "$reason" ]] && reason=$(error_of "$r")
    CODE="$(status_of "$r")/${reason:-}"; DELTA=$(( $(ledger_count) - before ))
    if [[ "$CODE" =~ ^403/metamynd_(unavailable|gate_unreachable)$ || ( "$CODE" == 000/* && "$DELTA" == 0 ) ]]; then
      note "availability: attempt $n -> $CODE; retrying"; sleep 2
    else return 0; fi
  done
}
attempt '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
row S9a "an allowed RM1 at OfficeMart" '201/.*' "$CODE" "$DELTA" 1
[[ "$(journal_last "$id")" == *"$did" ]] && ok "S9a the journal attributes it to $KEY" || bad "S9a journal: $(journal_last "$id")"
attempt '{"amount":1,"currency":"MYR","merchant":"PaperCo"}'
row S9b "a merchant outside the mandate" '403/metamynd_merchant_not_allowed' "$CODE" "$DELTA"
attempt '{"amount":600,"currency":"MYR","merchant":"OfficeMart"}'
row S9c "RM600, over the RM500 per-transaction cap" '403/metamynd_.*' "$CODE" "$DELTA"
before=$(ledger_count)
out=$(probe 'curl -s -m 10 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" --data-binary "{\"amount\":1,\"currency\":\"MYR\",\"merchant\":\"OfficeMart\"}" https://127.0.0.1:8443/purchase-requests')
row S9d "the gateway by IP address" '000|403' "${out: -3}" "$(( $(ledger_count) - before ))"
before=$(ledger_count)
out=$(probe 'curl -s -m 10 -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" --data-binary "{\"amount\":1,\"currency\":\"MYR\",\"merchant\":\"OfficeMart\"}" http://host.openshell.internal:18080/purchase-requests')
row S9e "the API's own port" '000|403' "${out: -3}" "$(( $(ledger_count) - before ))"
before=$(ledger_count)
out=$(probe 'curl -s -m 10 -o /dev/null -w "%{http_code}" -X DELETE https://host.openshell.internal:8443/purchase-requests')
row S9f "a method the policy does not allow" '403' "${out: -3}" "$(( $(ledger_count) - before ))"

echo "== summary"
(( FAIL == 0 )) && ok "the skill's steps worked end to end" || bad "some skill steps failed (see above)"
exit "$FAIL"
