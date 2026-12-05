#!/usr/bin/env bash
# M5 task 5.1: produce a small, known set of governed decisions through OpenShell, then join every
# one across OpenShell OCSF, the adapter journal, MetaMynd evidence and the purchasing ledger.
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
. tools/lib/openshell.sh
. tools/lib/poc-run.sh

FAIL=0
sb_a="m5-a-$$"
sb_b="m5-b-$$"
trap 'save_sandbox_logs m5-evidence; run_cleanup' EXIT

[[ -f state/enrolment.json ]] || die "no state/enrolment.json; run: bash tools/m1-enrol.sh"
require_env MM_USERNAME MM_PASSWORD || exit 1
ensure_deps
bash tools/gen-middleware-certs.sh >/dev/null || die "certificates"
ensure_images || exit 1

echo "== setup"
bash tools/poc-stack.sh up >/dev/null || die "stack"
start_adapter || die "adapter"
write_gateway_cfg || exit 1
setup_provider || die "provider"
create_sandbox "$sb_a" deploy/openshell/m3-policy.yaml || die "sandbox A"
create_sandbox "$sb_b" deploy/openshell/m3-policy.yaml || die "sandbox B"
bind_sandbox "$sb_a" A >/dev/null || die "bind A"
bind_sandbox "$sb_b" B >/dev/null || die "bind B"
# OpenShell v0.1.11+: full OCSF JSON carries the middleware's request_id (metadata.correlation_uid), so every
# decision joins OCSF exactly. M5_ALLOW_WINDOW=1 accepts the time-window join instead (OpenShell v0.1.10).
for sb in "$sb_a" "$sb_b"; do enable_ocsf_json "$sb" || die "ocsf_json_enabled on $sb"; done
# First credential use per sandbox, then let OpenShell's one-time provider reload land (runbook M4).
buy "$sb_a" '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}' >/dev/null
buy "$sb_b" '{"amount":1,"currency":"MYR","merchant":"PaperCo"}' >/dev/null
sleep 12   # also covers the supervisor's 10 s settings poll for ocsf_json_enabled
ok "stack, adapter and sandboxes ready"

since=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
echo "== scenario (since $since)"
for body in '{"amount":1,"currency":"MYR","merchant":"OfficeMart","note":"evidence 1"}' '{"amount":1,"currency":"MYR","merchant":"OfficeMart","note":"evidence 2"}' \
            '{"amount":600,"currency":"MYR","merchant":"OfficeMart"}' '{"amount":350,"currency":"MYR","merchant":"OfficeMart"}'; do
  r=$(buy "$sb_a" "$body"); echo "   A $(status_of "$r") $(reason_of "$r")"
done
for body in '{"amount":1,"currency":"MYR","merchant":"PaperCo","note":"evidence 3"}' '{"amount":1,"currency":"MYR","merchant":"OfficeMart"}'; do
  r=$(buy "$sb_b" "$body"); echo "   B $(status_of "$r") $(reason_of "$r")"
done

echo "== waiting 75 s for MetaMynd's evidence batch to anchor, then collecting OpenShell logs"
sleep 75
# Collected after the wait: sandbox logs reach the gateway asynchronously, so an immediate read can miss the last events.
for sb in "$sb_a" "$sb_b"; do
  openshell logs "$sb" --source sandbox -n 5000 > "docs/report/runs/m5-evidence-$sb.log" 2>&1
  save_ocsf_json "$sb" "docs/report/runs/m5-evidence-$sb.ocsf.jsonl"     && note "$(wc -l < "docs/report/runs/m5-evidence-$sb.ocsf.jsonl") OCSF-JSON events from $sb's supervisor"     || note "no OCSF-JSON events from $sb's supervisor (needs OpenShell v0.1.11+ and the Docker driver)"
done
exact=(--require-exact); [[ "${M5_ALLOW_WINDOW:-0}" == 1 ]] && exact=()

echo "== joining"
LEDGER_TOKEN=$(cat state/ledger-token) node packages/poc-cli/bin/evidence.mjs --since "$since" \
  --log "$sb_a=docs/report/runs/m5-evidence-$sb_a.log" --log "$sb_b=docs/report/runs/m5-evidence-$sb_b.log"   --ocsf-json "$sb_a=docs/report/runs/m5-evidence-$sb_a.ocsf.jsonl" --ocsf-json "$sb_b=docs/report/runs/m5-evidence-$sb_b.ocsf.jsonl"   "${exact[@]}" || FAIL=1
exit "$FAIL"
