#!/usr/bin/env bash
# Fresh-install checks (integration plan v2, §5): run from a checkout that has never run the POC, against this host's
# OpenShell gateway, to confirm the facts the runbook takes for granted on a new install.
#   F0  the checkout is fresh (no state/), no gateway.toml is present, JWT signing is on (public.pem and kid exist)
#   F1  the issuer, kid and Ed25519 key the adapter pins match what the gateway publishes
#       (/.well-known/openid-configuration and /.well-known/jwks.json)
#   F2  the gateway's real JWTs carry that iss and the registration's aud, under a gateway.toml with version = 2:
#       tools/m0-stub.sh, whose stub verifies every call strictly and logs the verified iss and aud
#   F3  a bearer credential still needs header_name: the shipped profile lints clean, the same profile without
#       header_name is refused
# Needs no MetaMynd account: nothing here talks to metamynd.ai. Writes gateway.toml only through tools/m0-stub.sh,
# which always restores the gateway's defaults.
set -uo pipefail
cd "$(dirname "$0")/.."
GATEWAY_CFG="${XDG_CONFIG_HOME:-$HOME/.config}/openshell/gateway.toml"
JWT_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/openshell/tls/jwt"
ISSUER="${OPENSHELL_JWT_ISSUER:-openshell-gateway:openshell}"
OUT=docs/report/runs
FAIL=0
ok()   { printf 'ok    %s\n' "$1"; }
bad()  { printf 'FAIL  %s\n' "$1"; FAIL=1; }
note() { printf 'note  %s\n' "$1"; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "== F0 a fresh checkout and a default gateway"
[[ ! -e state ]] && ok "F0 this checkout has never run the POC (no state/)" \
  || bad "F0 state/ exists here: run from a fresh clone (the runner's 'fresh' mode makes one)"
[[ ! -e "$GATEWAY_CFG" ]] && ok "F0 no gateway.toml: the gateway runs on its defaults" \
  || bad "F0 $GATEWAY_CFG exists; move it aside first (the runner does)"
[[ -f "$JWT_DIR/public.pem" && -f "$JWT_DIR/kid" ]] && ok "F0 JWT signing is on by default ($JWT_DIR holds public.pem and kid)" \
  || bad "F0 no gateway JWT key in $JWT_DIR"
note "openshell $(openshell --version 2>&1 | head -n1)"
(( FAIL == 0 )) || exit 1
[[ -d node_modules/@grpc/grpc-js ]] || npm ci --no-audit --no-fund >/dev/null || { bad "npm ci"; exit 1; }

echo "== F1 what the gateway publishes about its extension tokens"
server=$(openshell status 2>&1 | sed -E 's/\x1b\[[0-9;]*m//g' | awk '$1 == "Server:" { print $2; exit }')
if [[ -z "$server" ]]; then bad "F1 'openshell status' shows no Server: line"
else
  note "F1 gateway endpoint $server"
  # The documents are public metadata; the comparison with the pinned files, not the TLS chain, is what is checked.
  # A gateway that asks for a client certificate gets the CLI's own mTLS pair.
  mtls=$(ls -d "${XDG_CONFIG_HOME:-$HOME/.config}"/openshell/gateways/*/mtls 2>/dev/null | head -n1)
  fetch() {
    curl -sSfk --max-time 5 "$server$1" -o "$2" 2>/dev/null && return 0
    [[ -n "$mtls" && -f "$mtls/tls.crt" ]] && curl -sSfk --max-time 5 --cert "$mtls/tls.crt" --key "$mtls/tls.key" "$server$1" -o "$2" 2>/dev/null
  }
  if fetch /.well-known/openid-configuration "$TMP/discovery.json" && fetch /.well-known/jwks.json "$TMP/jwks.json"; then
    OPENSHELL_JWT_ISSUER="$ISSUER" node packages/adapter/bin/gateway-trust.mjs "$TMP/discovery.json" "$TMP/jwks.json" "$JWT_DIR" || FAIL=1
  else
    bad "F1 could not fetch /.well-known/openid-configuration and jwks.json from $server"
  fi
fi

echo "== F2 the gateway's real tokens (tools/m0-stub.sh, gateway.toml version = 2)"
mkdir -p "$OUT"
bash tools/m0-stub.sh > "$TMP/m0-stub.txt" 2>&1; rc=$?
cp "$TMP/m0-stub.txt" "$OUT/fresh-m0-stub.txt"
grep -E '^(ok|FAIL) ' "$TMP/m0-stub.txt" | sed 's/^/      /'
(( rc == 0 )) && ok "F2 the stub verified every gateway and supervisor call (alg, typ, kid, signature, iss, aud, sandbox_id)" \
  || bad "F2 tools/m0-stub.sh failed (exit $rc; output in $OUT/fresh-m0-stub.txt)"
describe=$(grep '"rpc":"Describe","caller":"gateway"' "$OUT/m0-stub-server.log" 2>/dev/null | tail -n1)
iss=$(node -e 'try{const l=JSON.parse(process.argv[1]);console.log(l.iss??"")}catch{}' "$describe")
aud=$(node -e 'try{const l=JSON.parse(process.argv[1]);console.log([].concat(l.aud??[]).join(","))}catch{}' "$describe")
[[ "$iss" == "$ISSUER" ]] && ok "F2 the gateway's tokens carry iss $iss" || bad "F2 iss from the gateway: '${iss:-none}' (want $ISSUER)"
[[ ",$aud," == *",urn:openshell:extension:middleware:metamynd-stub,"* ]] && ok "F2 and aud $aud (the registration's audience)" \
  || bad "F2 aud from the gateway: '${aud:-none}' (want urn:openshell:extension:middleware:metamynd-stub)"

echo "== F3 a bearer credential and header_name"
profile=deploy/openshell/poc-purchasing-profile.yaml
lint=$(openshell profile lint -f "$profile" 2>&1) && ok "F3 the shipped profile (auth_style bearer, header_name authorization) lints clean" \
  || bad "F3 the shipped profile does not lint: $(tail -n2 <<<"$lint" | tr '\n' ' ')"
grep -v '^[[:space:]]*header_name:' "$profile" > "$TMP/no-header-name.yaml"
if lint=$(openshell profile lint -f "$TMP/no-header-name.yaml" 2>&1); then
  bad "F3 a bearer profile without header_name now lints clean: the workaround is no longer needed (update the runbook)"
elif grep -qi 'header_name' <<<"$lint"; then
  ok "F3 without header_name the same profile is refused: $(grep -i -m1 'header_name' <<<"$lint" | sed -E 's/^[[:space:]]+//')"
else
  bad "F3 the profile without header_name was refused for another reason: $(tail -n2 <<<"$lint" | tr '\n' ' ')"
fi

echo "== summary"
(( FAIL == 0 )) && ok "every fresh-install check passed" || bad "some fresh-install checks failed (see above)"
exit "$FAIL"
