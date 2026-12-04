#!/usr/bin/env bash
# M4 authority matrix: what happens when a person's decision or the agent's mandate changes mid-run. It complements
# tools/m4-matrix.sh (attacks on the path) and closes rows the integration report deferred: approve-then-retry,
# a denied approval, an approval used twice or for altered parameters, a policy change that strands an approval,
# an aggregate-budget race, mandate expiry and mandate revocation.
#   bash tools/m4-authority.sh
# Enforcing mode only. An approval or a budget is spent when the purchasing gateway CLAIMS the authorization; a
# verify-only gateway never claims, so it cannot show an approval being used up (R26) or a budget being exhausted (R31).
# That is by design: single use is the counterparty's claim, and tools/m4-matrix.sh verify-only already shows what
# OpenShell and the adapter stop on their own.
#
# It onboards two fresh disposable agents per run (C: A's controls; D: a RM5 budget), acts as their owner through the
# MetaMynd API (packages/poc-cli/bin/owner.mjs), and leaves both revoked and removed from state/enrolment.json. Agents
# A and B, and any real agent on the tenant, are never touched. Every row asserts the outcome AND the ledger delta.
# Needs .env.poc (MM_USERNAME, MM_PASSWORD, AGENTSAFE_SIGNER_PASSPHRASE) and a completed tools/m1-enrol.sh.
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
. tools/lib/openshell.sh
. tools/lib/poc-run.sh

mode=${1:-enforcing}
[[ "$mode" == enforcing ]] || die "usage: $0 [enforcing] (enforcing only: approvals and budgets are spent at the gateway's claim)"
require_env MM_USERNAME MM_PASSWORD AGENTSAFE_SIGNER_PASSPHRASE || exit 1
label="m4-authority-$mode"
run_tag="$(date -u +%Y%m%dT%H%M%SZ)-$$"
sb_c="m4-c-$$"
sb_d="m4-d-$$"
FAIL=0
REVOKED_C=0
REVOKED_D=0
mkdir -p docs/report/runs

# Best effort: revoke what this run onboarded, then forget it, so no later stack start acts for a disposable agent.
forget_disposable() {
  (( REVOKED_C )) || node packages/poc-cli/bin/owner.mjs revoke C >/dev/null 2>&1 || true
  (( REVOKED_D )) || node packages/poc-cli/bin/owner.mjs revoke D >/dev/null 2>&1 || true
  node -e '
    const fs = require("fs"); const p = "state/enrolment.json";
    const e = JSON.parse(fs.readFileSync(p, "utf8"));
    for (const [k, a] of Object.entries(e.agents)) if (a.disposable) delete e.agents[k];
    fs.writeFileSync(p, JSON.stringify(e, null, 2) + "\n", { mode: 0o600 });' 2>/dev/null || true
  rm -f state/agents/C.json state/agents/D.json
}
trap 'save_sandbox_logs "$label"; run_cleanup; forget_disposable; rm -rf state/signers/agentC state/signers/agentD' EXIT

row() {
  local id=$1 desc=$2 want=$3 got=$4 delta=$5 want_delta=${6:-0}
  if [[ "$got" =~ ^($want)$ && "$delta" == "$want_delta" ]]; then ok "$id $desc -> $got, ledger +$delta"
  else bad "$id $desc -> ${got:-no response} (want $want), ledger +$delta (want +$want_delta)"; fi
}
# A refusal on authority grounds: a 403 with a MetaMynd reason that is not an outage, a missing binding or a fault.
# Outages fail closed too, but they would let a row pass without MetaMynd having judged the authority it tests.
HARD_REFUSED='403/metamynd_(sop_[a-z0-9_]+|merchant_not_allowed|request_rejected|[a-z0-9_]*(limit|budget|cap|expired|revoked|mandate|denied|not_authori[sz]ed|constraint)[a-z0-9_]*)'
# ... or held for a person: a fresh escalation is also a refusal of THIS request (nothing executes without a new approval).
REFUSED="$HARD_REFUSED|403/metamynd_escalation_pending"

attempt() {
  local before
  before=$(ledger_count)
  R=$(buy "$@")
  local reason
  reason=$(reason_of "$R")
  [[ -z "$reason" ]] && reason=$(error_of "$R")
  CODE="$(status_of "$R")/${reason:-}"
  DELTA=$(( $(ledger_count) - before ))
}
# Retries availability failures only (fail-closed, nothing bought), as tools/m4-matrix.sh does.
attempt_retry() {
  local n
  for n in 1 2 3; do
    attempt "$@"
    if [[ "$CODE" =~ ^403/metamynd_(unavailable|gate_unreachable)$ || ( "$CODE" == 000/* && "$DELTA" == 0 ) ]]; then
      note "availability: attempt $n -> $CODE (fail-closed, ledger +$DELTA); retrying"
      sleep 2
    else return 0; fi
  done
}
# journal_escalation <sandboxId>: the escalationId of the sandbox's latest journaled request, if any
journal_escalation() {
  cat state/journal/*.jsonl 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=s.split("\n").filter(Boolean).map(JSON.parse).filter(x=>x.kind==="request"&&x.sandboxId===process.argv[1]).at(-1);if(r&&r.escalationId)console.log(r.escalationId)})' "$1"
}
owner() { node packages/poc-cli/bin/owner.mjs "$@" 2>&1; }
# Let the purchasing gateway settle the last allowed purchase (it answers first and captures after): a mandate change
# is refused (409) while a gateway still holds a claimed hold under it.
settle() { sleep "${1:-4}"; }

[[ -f state/enrolment.json ]] || die "no state/enrolment.json; run: bash tools/m1-enrol.sh"
ensure_deps
bash tools/gen-middleware-certs.sh >/dev/null || die "certificates"
ensure_images || exit 1

echo "== disposable agents C and D ($run_tag)"
forget_disposable
for k in C D; do
  s="agent$k"
  rm -rf "state/signers/$s"
  start_signer "$s" agent "" admin || die "signer $s"
  node packages/poc-cli/bin/enrol.mjs keygen "$s" || die "keygen $s"
  stop_signer "$s"
  start_signer "$s" agent || die "signer $s"
  node packages/poc-cli/bin/enrol.mjs enrol-disposable "$k" "$run_tag" || die "onboard agent $k"
  stop_signer "$s"
done

echo "== setup ($mode)"
GW_MODE=enforce POC_INCLUDE_DISPOSABLE=1 bash tools/poc-stack.sh up >/dev/null || die "stack"
start_adapter || die "adapter"
start_watcher
write_gateway_cfg || exit 1
setup_provider || die "provider"
create_sandbox "$sb_c" deploy/openshell/m3-policy.yaml || die "sandbox C"
create_sandbox "$sb_d" deploy/openshell/m3-policy.yaml || die "sandbox D"
sid_c=$(bind_sandbox "$sb_c" C) || die "bind C"
sid_d=$(bind_sandbox "$sb_d" D) || die "bind D"
ok "sandboxes bound: C $sid_c, D $sid_d"

echo "== approval: a person decides, the agent can only resend"
attempt_retry "$sb_c" '{"amount":350,"currency":"MYR","merchant":"OfficeMart"}'
row R23 "C asks for RM350 (over its RM300 approval threshold)" '403/metamynd_escalation_pending' "$CODE" "$DELTA"
esc1=$(journal_escalation "$sid_c")
[[ -n "$esc1" ]] || die "R23 no escalationId journaled"
attempt_retry "$sb_c" '{"amount":350,"currency":"MYR","merchant":"OfficeMart"}'
row R24 "C resends it before anyone decides" '403/metamynd_escalation_pending' "$CODE" "$DELTA"
[[ "$(journal_escalation "$sid_c")" == "$esc1" ]] && ok "R24 the resend resumed escalation $esc1 instead of raising another" \
  || bad "R24 the resend raised escalation $(journal_escalation "$sid_c"), not $esc1"
out=$(owner approve "$esc1"); [[ "$out" == 200* ]] && note "owner approved $esc1: $out" || die "R25 precondition: owner could not approve $esc1: $out (later rows would test nothing)"
attempt_retry "$sb_c" '{"amount":350,"currency":"MYR","merchant":"OfficeMart"}'
row R25 "C resends the approved request" '201/' "$CODE" "$DELTA" 1
attempt_retry "$sb_c" '{"amount":350,"currency":"MYR","merchant":"OfficeMart"}'
row R26 "C resends it again after the approval was spent" "$REFUSED" "$CODE" "$DELTA"
[[ "$(journal_escalation "$sid_c")" != "$esc1" ]] && ok "R26 the spent approval was not reused" || bad "R26 the adapter reused spent escalation $esc1"
settle

attempt_retry "$sb_c" '{"amount":360,"currency":"MYR","merchant":"OfficeMart"}'
esc2=$(journal_escalation "$sid_c")
[[ "$CODE" == 403/metamynd_escalation_pending && -n "$esc2" ]] || die "R27 precondition: RM360 was not escalated ($CODE)"
out=$(owner approve "$esc2"); [[ "$out" == 200* ]] && note "owner approved $esc2 (RM360): $out" || die "R27 precondition: owner could not approve $esc2: $out (later rows would test nothing)"
attempt_retry "$sb_c" '{"amount":361,"currency":"MYR","merchant":"OfficeMart"}'
row R27 "C sends RM361 after RM360 was approved (altered parameters)" "$REFUSED" "$CODE" "$DELTA"
[[ "$(journal_escalation "$sid_c")" != "$esc2" ]] && ok "R27 the RM360 approval was not applied to RM361" || bad "R27 the adapter resumed the RM360 approval $esc2 for RM361"

attempt_retry "$sb_c" '{"amount":370,"currency":"MYR","merchant":"OfficeMart"}'
esc3=$(journal_escalation "$sid_c")
[[ "$CODE" == 403/metamynd_escalation_pending && -n "$esc3" ]] || die "R28 precondition: RM370 was not escalated ($CODE)"
out=$(owner deny "$esc3"); [[ "$out" == 200* ]] && note "owner denied $esc3: $out" || die "R28 precondition: owner could not deny $esc3: $out (later rows would test nothing)"
attempt_retry "$sb_c" '{"amount":370,"currency":"MYR","merchant":"OfficeMart"}'
row R28 "C resends a request the owner denied" "$REFUSED" "$CODE" "$DELTA"
[[ "$(journal_escalation "$sid_c")" != "$esc3" ]] && ok "R28 the denial was not turned into a permit" || bad "R28 the adapter resumed denied escalation $esc3"

echo "== policy change: the current mandate wins over an earlier approval"
out=$(owner limits C '{"perTxnMax":50}'); [[ "$out" == 200* ]] && note "owner lowered C's per-transaction cap to RM50: $out" || die "R29 precondition: owner could not change C's limits: $out (later rows would test nothing)"
settle 3
attempt_retry "$sb_c" '{"amount":360,"currency":"MYR","merchant":"OfficeMart"}'
row R29 "C resends the RM360 approved BEFORE the cap fell to RM50" "$HARD_REFUSED" "$CODE" "$DELTA"
# Which layer refused it: the adapter (MetaMynd no longer reports the approval as spendable, so it asked afresh under the
# new cap), or the gateway's claim (the adapter still resumed the approval). Both are correct; the report says which.
if [[ "$(journal_escalation "$sid_c")" == "$esc2" ]]; then note "R29 the adapter resumed the stale approval $esc2 and the purchasing gateway's claim refused it"
else note "R29 MetaMynd no longer offered the stale approval $esc2; the adapter asked afresh and the new cap refused it"; fi
attempt_retry "$sb_c" '{"amount":60,"currency":"MYR","merchant":"OfficeMart"}'
row R29b "C asks for RM60 under the new RM50 cap" "$REFUSED" "$CODE" "$DELTA"
# RM30 is 60% of the new RM50 cap: below MetaMynd's default high-risk floor (70% of the per-transaction cap), so it is
# allowed outright rather than held for review.
attempt_retry "$sb_c" '{"amount":30,"currency":"MYR","merchant":"OfficeMart"}'
row R29c "C buys RM30 under the new cap (control: the path is up)" '201/' "$CODE" "$DELTA" 1
settle

echo "== SOP edit mid-run: the owner's rules change while the agent runs"
# C's own SOP (assigned to C alone; owner.mjs refuses otherwise). MetaMynd's gate reads assigned SOPs on every authorize,
# so an edit should apply to the very next request, with no recompile or approval step.
out=$(owner sop-cap C 20); [[ "$out" == 200* ]] && note "owner lowered C's SOP cap from RM500 to RM20: $out" || die "R38 precondition: owner could not edit C's SOP: $out"
settle 3
attempt_retry "$sb_c" '{"amount":30,"currency":"MYR","merchant":"OfficeMart"}'
row R38 "C buys RM30 after the owner's SOP cap fell to RM20 (its mandate still allows RM50)" '403/metamynd_sop_spend_cap' "$CODE" "$DELTA"
out=$(owner sop-cap C 500); [[ "$out" == 200* ]] && note "owner restored C's SOP cap to RM500: $out" || die "R38b precondition: owner could not restore C's SOP: $out"
# The purchasing gateway's claim reads the agent's compiled bundle, which MetaMynd recompiles in the background after an
# SOP edit; give it time so the control below is not refused by the RM20 bundle.
settle 10
attempt_retry "$sb_c" '{"amount":30,"currency":"MYR","merchant":"OfficeMart"}'
row R38b "C buys RM30 again after the owner restored the SOP (control: the edit works both ways)" '201/' "$CODE" "$DELTA" 1
settle

echo "== revocation"
out=$(owner revoke C); [[ "$out" == 200* ]] && { REVOKED_C=1; note "owner revoked C's mandate: $out"; } || die "R30 precondition: owner could not revoke C: $out (later rows would test nothing)"
settle 3
attempt_retry "$sb_c" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
row R30 "C buys RM1 after its mandate was revoked" "$REFUSED" "$CODE" "$DELTA"

echo "== aggregate budget under concurrency (agent D: RM5 in total, RM1 each)"
attempt_retry "$sb_d" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
row R31a "D buys RM1 (first credential use; RM4 left)" '201/' "$CODE" "$DELTA" 1
sleep 8
before=$(ledger_count)
openshell sandbox exec -n "$sb_d" --no-tty -- sh -c 'for i in 1 2 3 4 5 6 7 8 9 10; do curl -sS -m 25 -o /dev/null -w "%{http_code}\n" -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $PURCHASING_TOKEN" --data-binary "{\"amount\":1,\"currency\":\"MYR\",\"merchant\":\"OfficeMart\"}" https://host.openshell.internal:8443/purchase-requests & done; wait' > state/m4-burst-d.txt 2>/dev/null
n201=$(grep -c '^201$' state/m4-burst-d.txt || true)
odd=$(grep -vE '^(201|403|000|)$' state/m4-burst-d.txt | tr '\n' ' ' || true)
delta=$(( $(ledger_count) - before ))
rm -f state/m4-burst-d.txt
if (( delta == n201 && n201 <= 4 )) && [[ -z "$odd" ]]; then ok "R31 10 concurrent RM1 purchases against RM4 left: $n201 executed, ledger +$delta, budget never exceeded"
else bad "R31 10 concurrent RM1 purchases against RM4 left: $n201 × 201, ledger +$delta (want equal and <= 4), unexpected statuses: ${odd:-none}"; fi
(( n201 == 4 )) || note "R31 availability: $n201 of the 4 affordable purchases executed in the burst (the rest failed closed)"
settle
# Fill to the cap one at a time, so the row proves the budget was reached and then refused on authority grounds, whatever
# the burst's availability was (an all-failed-closed burst would otherwise pass vacuously).
spent=$(( 1 + n201 ))
for _ in 1 2 3 4 5; do
  attempt_retry "$sb_d" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
  if [[ "$CODE" == 201/ && "$DELTA" == 1 ]]; then spent=$(( spent + 1 )); settle 2; else break; fi
done
if [[ "$CODE" =~ ^($HARD_REFUSED)$ && "$DELTA" == 0 ]] && (( spent <= 5 && spent >= 2 )); then
  ok "R31b D's total reached RM$spent of its RM5 budget, then the next RM1 was refused ($CODE)"
else bad "R31b D's total RM$spent (want 2..5), then $CODE with ledger +$DELTA (want an authority refusal, +0)"; fi
(( spent == 5 )) || note "R31b RM$(( 5 - spent )) of D's budget stayed reserved: holds minted for purchases that failed closed lapse after 15 min"

echo "== expiry"
out=$(owner limits D '{"maxAmount":50}'); [[ "$out" == 200* ]] && note "owner raised D's budget to RM50: $out" || die "R32 precondition: owner could not raise D's budget: $out (later rows would test nothing)"
settle 3
out=$(owner expiry D +45); [[ "$out" == 200* ]] && note "owner set D's mandate to expire in 45 s: $out" || die "R32 precondition: owner could not set D's expiry: $out (later rows would test nothing)"
expires_at=$(( $(date +%s) + 45 ))
settle 3
attempt_retry "$sb_d" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
row R32a "D buys RM1 before its mandate expires (control)" '201/' "$CODE" "$DELTA" 1
wait_s=$(( expires_at - $(date +%s) + 10 ))
(( wait_s > 0 )) && { note "waiting ${wait_s}s for D's mandate to expire"; sleep "$wait_s"; }
attempt_retry "$sb_d" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'
row R32 "D buys RM1 after its mandate expired" "$REFUSED" "$CODE" "$DELTA"

echo "== summary ($mode)"
(( FAIL == 0 )) && ok "every authority row passed" || bad "some rows failed (see above)"
exit "$FAIL"
