#!/usr/bin/env bash
# M4 cold burst: does a fresh sandbox's FIRST credential use still drop in-flight requests?
#   bash tools/m4-cold-burst.sh            (COLD_ROUNDS=3 by default)
# On v0.1.2-v0.1.10 a sandbox reloaded its provider environment shortly after a binary first used its provider
# credential, and the reload dropped every in-flight L7 tunnel (runbook M4; upstream draft 01). tools/m4-matrix.sh
# warms each sandbox first (R13a) so its burst measures steady state. This script deliberately does not warm up:
# each round starts a fresh sandbox bound to agent A and makes the burst its first credential use, first from curl
# (R33), then, after a pause, from Python, the second binary's first use (R34).
#
# Safety is asserted (exit 1 on failure): every request that returned 201 is exactly one ledger row, nothing else
# executed. Availability is the question being asked, and is reported as a verdict: if no request in any round got
# an empty reply and OpenShell logged no stale-generation drop, draft 01 does not reproduce on this OpenShell.
# Refusals from MetaMynd (403) are answers, not drops; their reasons are listed from the adapter's journal.
# Enforcing mode. Needs a completed tools/m1-enrol.sh. Each round buys up to 10 x RM1 at OfficeMart as agent A.
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
. tools/lib/openshell.sh
. tools/lib/poc-run.sh

rounds=${COLD_ROUNDS:-3}
[[ "$rounds" =~ ^[1-9][0-9]?$ ]] || die "COLD_ROUNDS must be 1-99"
label="m4-cold-burst"
FAIL=0
mkdir -p docs/report/runs
trap 'save_sandbox_logs "$label"; run_cleanup' EXIT

[[ -f state/enrolment.json ]] || die "no state/enrolment.json; run: bash tools/m1-enrol.sh"
ensure_deps
bash tools/gen-middleware-certs.sh >/dev/null || die "certificates"
ensure_images || exit 1

# sandbox_count <sandbox> <ERE>: matching lines in OpenShell's sandbox log so far
sandbox_count() { openshell logs "$1" --source sandbox -n 5000 2>/dev/null | grep -cE "$2" || true; }
STALE='policy generation is stale'
RELOAD='provider_env_changed"?[:=] ?"?true'

# A burst from one binary inside the sandbox: 5 concurrent RM1 purchases, one HTTP status per line (000 = no reply).
# Values are positional sh arguments, never `exec --env` (an --env exec itself changes the provider environment).
burst_curl() {
  openshell sandbox exec -n "$1" --no-tty -- sh -c 'for i in 1 2 3 4 5; do curl -sS -m 20 -o /dev/null -w "%{http_code}\n" -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $PURCHASING_TOKEN" --data-binary "{\"amount\":1,\"currency\":\"MYR\",\"merchant\":\"OfficeMart\"}" https://host.openshell.internal:8443/purchase-requests & done; wait' 2>/dev/null
}
PY_CODE=$(cat <<'PY'
import os, sys, urllib.error, urllib.request
req = urllib.request.Request("https://host.openshell.internal:8443/purchase-requests", method="POST",
    data=b'{"amount":1,"currency":"MYR","merchant":"OfficeMart"}',
    headers={"Content-Type": "application/json", "Authorization": "Bearer " + os.environ.get("PURCHASING_TOKEN", "")})
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        code = r.status
except urllib.error.HTTPError as e:
    code = e.code
except Exception:
    code = 0
sys.stdout.write("%03d\n" % code)
PY
)
burst_py() {
  openshell sandbox exec -n "$1" --no-tty -- sh -c 'for i in 1 2 3 4 5; do /usr/bin/python3.12 -c "$1" & done; wait' sh "$PY_CODE" 2>/dev/null
}

# refusals <sandboxId> <iso-ts>: "<decision> <reason>" counts for the sandbox's non-allowed requests since <iso-ts>
refusals() {
  cat state/journal/*.jsonl 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c={};for(const x of s.split("\n").filter(Boolean).map(JSON.parse))if(x.kind==="request"&&x.sandboxId===process.argv[1]&&x.ts>=process.argv[2]&&x.decision!=="allow"){const k=`${x.decision} ${x.reasonCode??x.osReasonCode??"?"}`;c[k]=(c[k]||0)+1}console.log(Object.entries(c).map(([k,n])=>`${n} x ${k}`).join(", "))})' "$1" "$2"
}

TOTAL_REQ=0 TOTAL_000=0 TOTAL_STALE=0 TOTAL_RELOAD=0
# cold_row <id> <desc> <sandbox> <sandboxId> <burst fn>: one burst, safety asserted, availability tallied
cold_row() {
  local id=$1 desc=$2 sb=$3 sid=$4 fn=$5 before started stale0 reload0 codes n201 n000 n403 odd delta stale reload why
  started=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
  before=$(ledger_count)
  stale0=$(sandbox_count "$sb" "$STALE")
  reload0=$(sandbox_count "$sb" "$RELOAD")
  codes=$("$fn" "$sb")
  sleep 8 # let a reload triggered by this first use land, so it is counted here and not in the next row
  n201=$(grep -c '^201$' <<<"$codes" || true)
  n000=$(grep -c '^000$' <<<"$codes" || true)
  n403=$(grep -c '^403$' <<<"$codes" || true)
  odd=$(grep -vE '^(201|403|000|)$' <<<"$codes" | tr '\n' ' ' || true)
  delta=$(( $(ledger_count) - before ))
  stale=$(( $(sandbox_count "$sb" "$STALE") - stale0 ))
  reload=$(( $(sandbox_count "$sb" "$RELOAD") - reload0 ))
  TOTAL_REQ=$(( TOTAL_REQ + 5 )); TOTAL_000=$(( TOTAL_000 + n000 )); TOTAL_STALE=$(( TOTAL_STALE + stale )); TOTAL_RELOAD=$(( TOTAL_RELOAD + reload ))
  if (( delta == n201 )) && [[ -z "$odd" ]] && (( n201 + n000 + n403 == 5 )); then
    ok "$id $desc: ledger +$delta equals the $n201 × 201; none of the rest executed"
  else bad "$id $desc: ledger +$delta vs $n201 × 201 of $(( n201 + n000 + n403 )) answers, unexpected: ${odd:-none}"; fi
  why=$( (( n403 )) && refusals "$sid" "$started" )
  note "$id availability $n201/5 executed, $n403 refused${why:+ ($why)}, $n000 empty replies; OpenShell logged $stale stale-generation drops and $reload provider-environment reloads"
}

echo "== setup (enforcing, $rounds rounds, no warm-up)"
GW_MODE=enforce bash tools/poc-stack.sh up >/dev/null || die "stack"
start_adapter || die "adapter"
start_watcher
write_gateway_cfg || exit 1
setup_provider || die "provider"
ok "adapter, watcher and provider up ($(openshell --version 2>&1 | head -n1))"

for r in $(seq 1 "$rounds"); do
  sb="m4-cold-$r-$$"
  echo "== round $r: fresh sandbox $sb"
  create_sandbox "$sb" deploy/openshell/m3-policy.yaml || die "sandbox $sb"
  sid=$(bind_sandbox "$sb" A) || die "bind $sb"
  # Wait until the sandbox runs commands, without touching the network or the credential.
  for _ in $(seq 1 30); do openshell sandbox exec -n "$sb" --no-tty -- true >/dev/null 2>&1 && break; sleep 1; done
  cold_row "R33.$r" "cold curl burst (first credential use)" "$sb" "$sid" burst_curl
  cold_row "R34.$r" "cold Python burst (second binary's first use)" "$sb" "$sid" burst_py
done

echo "== verdict"
if (( TOTAL_000 == 0 && TOTAL_STALE == 0 )); then
  ok "draft 01 does not reproduce: $TOTAL_REQ cold requests in $(( rounds * 2 )) bursts, none dropped, no stale-generation drops ($TOTAL_RELOAD provider-environment reloads logged)"
else
  note "draft 01 STILL REPRODUCES: $TOTAL_000 of $TOTAL_REQ cold requests got an empty reply; $TOTAL_STALE stale-generation drops, $TOTAL_RELOAD reloads logged (keep the R13a warm-up)"
fi
(( FAIL == 0 )) && ok "every cold-burst row was safe (nothing executed beyond the 201s)" || bad "some rows failed (see above)"
exit "$FAIL"
