#!/usr/bin/env bash
# Register the purchasing gateway's service identity at MetaMynd as the counterparty for your merchants
# (skills/integrate-metamynd-openshell):
#   bash tools/enrol-gateway.sh <merchant[,merchant...]>
# Generates the gateway's service key in its signer daemon (state/signers/gw) if needed, then registers it with the
# service's own signed acceptance. Idempotent. This switches the tenant to registered-counterparty-only claims.
# Needs .env.poc with MM_USERNAME, MM_PASSWORD and AGENTSAFE_SIGNER_PASSPHRASE.
set -uo pipefail
cd "$(dirname "$0")/.."
. tools/lib/poc-env.sh
[[ $# -eq 1 && -n "$1" ]] || { echo "usage: $0 <merchant[,merchant...]>"; exit 2; }
require_env MM_USERNAME MM_PASSWORD AGENTSAFE_SIGNER_PASSPHRASE || exit 1
ensure_deps
trap 'stop_signer gw' EXIT

if [[ -f state/signers/gw/public.hex ]]; then echo "ok    gw: key already generated"
else
  start_signer gw service "" admin || exit 1
  node packages/poc-cli/bin/enrol.mjs keygen gw || exit 1
  stop_signer gw
fi
svc=$(node packages/poc-cli/bin/enrol.mjs gateway-did) || exit 1
start_signer gw service "$svc" || exit 1
node packages/poc-cli/bin/enrol.mjs gateway "$1" || exit 1
echo "   gateway  $svc"
