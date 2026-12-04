#!/usr/bin/env bash
# Start or stop the POC's MetaMynd side on this host:
#   signer daemons (every verified agent in state/enrolment.json, and the gateway's service key) bound to their DIDs,
#   the mock purchasing API on 127.0.0.1:18080 (ledger: state/purchasing-ledger.sqlite),
#   the purchasing gateway on https://127.0.0.1:8443 (TLS: state/certs/server.pem).
# Usage: bash tools/poc-stack.sh up|down|status
# Your own API instead of the mock (skills/integrate-metamynd-openshell):
#   STACK_UPSTREAM=<base URL>  the gateway forwards there and the mock is not started; any verified agents will do
#   GW_ROUTES=<file>           the gateway's route file for that API (default: the mock's)
#   GW_UPSTREAM_AUTHORIZATION_FILE=<file>  the Authorization value your API needs, if any (kept out of every sandbox)
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh

start_proc() { # <name> <ready-regex> <cmd...>
  local name=$1 ready=$2
  shift 2
  stop_proc "$name"
  : > "state/logs/$name.log"
  nohup "$@" >> "state/logs/$name.log" 2>&1 &
  echo $! > "state/pids/$name.pid"
  for _ in $(seq 1 40); do grep -qE "$ready" "state/logs/$name.log" && return 0; sleep 0.5; done
  echo "FAIL  $name did not start; last log lines:"
  tail -n 20 "state/logs/$name.log"
  return 1
}

stop_proc() {
  local pidfile="state/pids/$1.pid"
  [[ -f "$pidfile" ]] && { kill "$(cat "$pidfile")" 2>/dev/null || true; rm -f "$pidfile"; }
}

up() {
  require_env AGENTSAFE_SIGNER_PASSPHRASE || return 1
  [[ -f state/enrolment.json ]] || { echo "FAIL  no state/enrolment.json; run: bash tools/m1-enrol.sh"; return 1; }
  ensure_deps
  bash tools/gen-middleware-certs.sh >/dev/null || return 1
  local svc policy_key
  local need='e.agents.A?.keyVerified && e.agents.B?.keyVerified' what='agents A and B must be onboarded and verified; re-run tools/m1-enrol.sh'
  if [[ -n "${STACK_UPSTREAM:-}" ]]; then
    need='Object.values(e.agents).some((a) => a.keyVerified && !a.disposable)'
    what='enrol at least one agent (tools/enrol-agent.sh) and the gateway (tools/enrol-gateway.sh)'
  fi
  enrolment_field "$need" >/dev/null && svc=$(enrolment_field 'e.serviceDid') \
    && policy_key=$(enrolment_field 'e.policyPublicKey') \
    || { echo "FAIL  state/enrolment.json is incomplete ($what)"; return 1; }
  # The agents the stack acts for, as "<key> <signer> <did>" lines: A and B, plus the disposable agents C and D only when
  # tools/m4-authority.sh asks for them (POC_INCLUDE_DISPOSABLE=1). Leftovers of an interrupted authority run are
  # skipped otherwise: they may be revoked, and a revoked agent's policy bundle would fail the owner lookup below.
  local agents
  agents=$(POC_INCLUDE_DISPOSABLE=${POC_INCLUDE_DISPOSABLE:-0} enrolment_field 'Object.entries(e.agents).filter(([, a]) => a.keyVerified && (!a.disposable || process.env.POC_INCLUDE_DISPOSABLE === "1")).map(([k, a]) => [k, a.signer, a.agentDid].join(" ")).join("\n")') \
    || { echo "FAIL  no verified agents in state/enrolment.json"; return 1; }
  [[ "${POC_INCLUDE_DISPOSABLE:-0}" == 1 ]] || ! enrolment_field 'Object.values(e.agents).some((a) => a.disposable)' >/dev/null 2>&1 \
    || echo "warn  skipping disposable agents left by an interrupted tools/m4-authority.sh run (it removes them on its next run)"
  local dids
  dids=$(awk '{print $3}' <<<"$agents")

  # The gateway acts only for the enrolled agents, on behalf of the principal that owns them (agentsafe-mcp-guard
  # >= 0.22.0 refuses to start without both). The owner comes from the agents' signed policy bundles; all must agree.
  local api owner
  api=${MM_API:-$(enrolment_field 'e.apiBase' 2>/dev/null)}; api=${api:-https://metamynd.ai/api/v1}; api=${api%/}
  # shellcheck disable=SC2086
  owner=$(node -e '
    const [api, ...dids] = process.argv.slice(1);
    const ownerOf = async (did) => {
      const r = await fetch(`${api}/policy/bundle/${encodeURIComponent(did)}`);
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.data?.ownerPrincipal) throw new Error(`no ownerPrincipal in the policy bundle of ${did} (HTTP ${r.status})`);
      return j.data.ownerPrincipal;
    };
    Promise.all(dids.map(ownerOf)).then((owners) => {
      if (new Set(owners).size !== 1) throw new Error(`the enrolled agents have different owners (${[...new Set(owners)].join(", ")})`);
      console.log(owners[0]);
    }).catch((e) => { console.error(e.message); process.exitCode = 1; });' "$api" $dids) \
    || { echo "FAIL  could not determine the gateway owner principal from the agents' policy bundles"; return 1; }

  local key signer did
  while read -r key signer did; do
    start_signer "$signer" agent "$did" || return 1
  done <<<"$agents"
  start_signer gw service "$svc" || return 1
  echo "ok    signers up (agents $(awk '{print $1}' <<<"$agents" | tr '\n' ' ')and the gateway service key)"

  local upstream=${STACK_UPSTREAM:-http://127.0.0.1:18080}
  if [[ -z "${STACK_UPSTREAM:-}" ]]; then
    MOCK_LEDGER_TOKEN=$(private_token state/ledger-token) MOCK_DB=state/purchasing-ledger.sqlite \
      start_proc mock '"event":"listening"' node packages/mock-purchasing/src/main.mjs || return 1
    echo "ok    mock purchasing API on 127.0.0.1:18080"
  else
    echo "ok    your API at $upstream (no mock started)"
  fi

  GW_TLS_CERT=state/certs/server.pem GW_TLS_KEY=state/certs/server.key GW_UPSTREAM="$upstream" \
    SERVICE_DID="$svc" SERVICE_SIGNER_SOCKET=state/signers/gw/signer.sock MM_POLICY_PUBLIC_KEY="$policy_key" \
    PURCHASING_API_TOKEN=$(private_token state/purchasing-api-token) \
    GW_ALLOWED_AGENTS="$(paste -sd, <<<"$dids")" GW_OWNER_PRINCIPAL="$owner" \
    start_proc gateway '"event":"listening"' node packages/purchasing-gateway/src/main.mjs || return 1
  echo "ok    purchasing gateway on https://127.0.0.1:8443 (service $svc; acts for agents $(awk '{print $1}' <<<"$agents" | paste -sd, ), owner $owner)"
}

down() {
  stop_proc gateway
  stop_proc mock
  local d
  for d in state/signers/*/; do [[ -d "$d" ]] && stop_signer "$(basename "$d")"; done
  echo "== POC stack stopped"
}

status() {
  for f in state/pids/*.pid state/signers/*/daemon.pid; do
    [[ -f "$f" ]] || continue
    if kill -0 "$(cat "$f")" 2>/dev/null; then echo "up    $f"; else echo "down  $f (stale)"; fi
  done
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  status) status ;;
  *) echo "usage: $0 up|down|status"; exit 2 ;;
esac
