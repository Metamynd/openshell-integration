#!/usr/bin/env bash
# OpenShell helpers shared by the M2+ scripts. Source after tools/lib/poc-env.sh.
# The scripts own ~/.config/openshell/gateway.toml only while they run and always restore
# the gateway's defaults (remove the file, restart) on exit.

GATEWAY_CFG="${XDG_CONFIG_HOME:-$HOME/.config}/openshell/gateway.toml"
OPENSHELL_JWT_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/openshell/tls/jwt"
SMOKE_IMAGE="mm-poc-smoke:0.1"
# First line of every gateway.toml these scripts write; tools/poc-reset.sh removes only a file that carries it
# (or the older, unmarked POC registration).
GATEWAY_CFG_MARKER="# written by the openshell-integration POC scripts (tools/lib/openshell.sh)"
WROTE_GATEWAY_CFG=0

wait_gateway() {
  for _ in $(seq 1 45); do
    openshell status 2>/dev/null | grep -q 'Status: Connected' && return 0
    sleep 2
  done
  return 1
}

# check_ca_bundle <path>: OpenShell reads [openshell.supervisor.network] additional_ca_bundle once at
# startup and refuses anything but a regular, certificate-only PEM file (no symlink, no private key).
check_ca_bundle() {
  local f="$1"
  if [[ -L "$f" || ! -f "$f" ]]; then echo "FAIL  $f must be a regular file (not a symlink)"; return 1; fi
  if ! grep -q -- '-----BEGIN CERTIFICATE-----' "$f"; then echo "FAIL  $f holds no PEM certificate"; return 1; fi
  if grep -q -- 'PRIVATE KEY-----' "$f"; then echo "FAIL  $f must not contain a private key"; return 1; fi
}

# write_gateway_cfg: registers the MetaMynd adapter and adds the POC CA to the supervisor's
# destination trust. Refuses to touch a gateway.toml it did not create. EXTRA_GATEWAY_MIDDLEWARE, if set,
# is appended as further [[openshell.supervisor.middleware]] entries (tools/m4-tamper.sh only).
write_gateway_cfg() {
  if [[ -e "$GATEWAY_CFG" ]]; then
    echo "FAIL  $GATEWAY_CFG already exists; these scripts only manage a gateway.toml they create."
    echo "      If an earlier POC run was interrupted, run: bash tools/poc-reset.sh"
    return 1
  fi
  check_ca_bundle "$PWD/state/certs/ca.pem" || return 1
  mkdir -p "$(dirname "$GATEWAY_CFG")"
  cat > "$GATEWAY_CFG" <<EOF
$GATEWAY_CFG_MARKER
[openshell]
version = 2

[openshell.supervisor.network]
additional_ca_bundle = "$PWD/state/certs/ca.pem"

[[openshell.supervisor.middleware]]
name = "metamynd"
grpc_endpoint = "https://127.0.0.1:50051"
tls_ca_cert_path = "$PWD/state/certs/ca.pem"
audience = "urn:openshell:extension:middleware:metamynd"
max_payload_bytes = 1048576
timeout = "5s"
${EXTRA_GATEWAY_MIDDLEWARE:-}
EOF
  WROTE_GATEWAY_CFG=1
  systemctl --user restart openshell-gateway
  if ! wait_gateway; then
    journalctl --user -u openshell-gateway -n 30 --no-pager
    echo "FAIL  gateway did not come back with the adapter registered"
    return 1
  fi
}

restore_gateway_cfg() {
  (( WROTE_GATEWAY_CFG )) || return 0
  rm -f "$GATEWAY_CFG"
  WROTE_GATEWAY_CFG=0
  systemctl --user restart openshell-gateway
  if wait_gateway; then echo "== gateway restored to its default config"; else echo "WARN  gateway did not reconnect; check: journalctl --user -u openshell-gateway -n 50"; fi
}

# ensure_images: the curl sandbox image. The stock supervisor trusts the POC CA through
# additional_ca_bundle (see write_gateway_cfg), so no derived supervisor image is built.
ensure_images() {
  docker build -q -t "$SMOKE_IMAGE" deploy/images/smoke >/dev/null || { echo "FAIL  docker build $SMOKE_IMAGE"; return 1; }
}

# sandbox_id <name>: the gateway-generated UUID for a sandbox (the adapter binds by it, never by name)
# enable_ocsf_json <sandbox>: have the sandbox's supervisor also write each OCSF event as an `OCSF-JSON {...}` line
# on its stderr (OpenShell v0.1.11+). Every event of an inspected request then carries the middleware's request_id
# as metadata.correlation_uid. The setting is picked up on the supervisor's next poll (10 s by default).
enable_ocsf_json() {
  openshell settings set "$1" --key ocsf_json_enabled --value true >/dev/null
}

# save_ocsf_json <sandbox> <file>: copy the OCSF-JSON lines from the sandbox's supervisor container (Docker driver)
# before the sandbox is deleted. Writes nothing usable if JSON was not enabled or the driver is not Docker.
save_ocsf_json() {
  local id c
  id=$(sandbox_id "$1") || { : > "$2"; return 1; }
  : > "$2"
  for c in $(docker ps -aq --filter "label=openshell.ai/sandbox-id=$id"); do
    docker logs "$c" 2>&1 | grep ' OCSF-JSON ' >> "$2" || true
  done
  [[ -s "$2" ]]
}

sandbox_id() {
  openshell sandbox get "$1" -o json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const j = JSON.parse(s);
      const find = (o) => (o && typeof o === "object" ? (o.metadata?.id ?? o.sandbox?.metadata?.id ?? o.id ?? Object.values(o).map(find).find(Boolean)) : undefined);
      const id = find(j);
      if (!/^[0-9a-f-]{36}$/i.test(String(id))) process.exit(1);
      console.log(id);
    });'
}
