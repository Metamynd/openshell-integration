#!/usr/bin/env bash
# Enrol one of your own agents (skills/integrate-metamynd-openshell):
#   bash tools/enrol-agent.sh <key> <spec.json>
# Generates the agent's key inside its own signer daemon (state/signers/agent<key>; the key never leaves it), onboards
# the agent at MetaMynd from the spec (name, scope, currency, perTxnMax, maxAmount, merchants, optional network and
# sop; see packages/poc-cli/src/enrolment.mjs parseAgentSpec) and proves possession of the key. Idempotent.
# Needs .env.poc with MM_USERNAME, MM_PASSWORD and AGENTSAFE_SIGNER_PASSPHRASE.
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
[[ $# -eq 2 ]] || { echo "usage: $0 <key> <spec.json>"; exit 2; }
key=$1 spec=$2
[[ -f "$spec" ]] || { echo "FAIL  no spec file $spec"; exit 1; }
require_env MM_USERNAME MM_PASSWORD AGENTSAFE_SIGNER_PASSPHRASE || exit 1
ensure_deps
# Check the key and the spec before any daemon starts or any key is generated.
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { checkAgentKey, parseAgentSpec } from "./packages/poc-cli/src/enrolment.mjs";
  checkAgentKey(process.argv[1]); parseAgentSpec(JSON.parse(readFileSync(process.argv[2], "utf8")));' "$key" "$spec" \
  || { echo "FAIL  fix the key or the spec above"; exit 1; }
signer="agent$key"
trap 'stop_signer "$signer"' EXIT

if [[ -f "state/signers/$signer/public.hex" ]]; then echo "ok    $signer: key already generated"
else
  start_signer "$signer" agent "" admin || exit 1
  node packages/poc-cli/bin/enrol.mjs keygen "$signer" || exit 1
  stop_signer "$signer"
fi
start_signer "$signer" agent || exit 1
node packages/poc-cli/bin/enrol.mjs agent "$key" "$spec" || exit 1
echo "   agent $key  $(enrolment_field "e.agents[\"$key\"].agentDid")"
