#!/usr/bin/env bash
# Build plan 4.2: lint a sandbox's EFFECTIVE policy (sandbox policy + provider layers) for the
# configurations that would let traffic to the purchasing gateway bypass the MetaMynd adapter:
#   tls: skip / protocol: tcp (uninspected), allowed_ips or literal-IP hosts (IP reachability),
#   enforcement: audit (L7 logs instead of blocking), on_error: fail_open, or any middleware
#   ordered after the adapter. Text-level checks on `openshell sandbox get <name> --policy-only`.
#
# Uninspectable traffic (OpenShell v0.1.10 HTTP hooks): connections to `tls: skip` endpoints, h2c,
# unsupported tunnels, raw TCP and SQL passthrough never reach middleware. A fail_closed entry that
# selects them makes OpenShell refuse the connection; a fail_open one lets them through. The POC's
# decision is the same on every host, governed or not: a POC sandbox has no uninspectable endpoint
# at all (the first two checks below), and the adapter is always fail_closed. The gateway itself
# rejects on_error: fail_open for an HTTP hooks service, and a fail_closed entry that can select a
# `tls: skip` endpoint; this lint fails on both anyway, before a policy is applied.
#
# Usage: bash tools/policy-lint.sh <sandbox-name>
#        bash tools/policy-lint.sh --file <policy.yaml>   (a policy file, e.g. deploy/openshell/m3-policy.yaml)
set -uo pipefail
if [[ "${1:-}" == "--file" ]]; then
  file=${2:?usage: policy-lint.sh --file <policy.yaml>}
  policy=$(cat "$file") || { echo "FAIL  could not read $file"; exit 1; }
else
  name=${1:?usage: policy-lint.sh <sandbox-name> | --file <policy.yaml>}
  policy=$(openshell sandbox get "$name" --policy-only 2>/dev/null) || { echo "FAIL  could not read the effective policy of $name"; exit 1; }
fi
fail=0
check() { # <description> <regex that must NOT match>
  if grep -qiE "$2" <<<"$policy"; then echo "FAIL  $1"; grep -niE "$2" <<<"$policy" | sed 's/^/      /' | head -n 5; fail=1; else echo "ok    $1"; fi
}
check "no uninspected TLS (tls: skip)"                         '^\s*tls:\s*"?skip'
check "no raw TCP endpoints (protocol: tcp)"                   '^\s*protocol:\s*"?tcp'
check "no IP allow-lists (allowed_ips)"                        'allowed_ips'
check "no literal-IP hosts"                                    '^\s*-?\s*host:\s*"?[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+'
check "no audit-only L7 enforcement"                           '^\s*enforcement:\s*"?audit'
check "no fail-open middleware (on_error: fail_open)"          'fail_open'
grep -qE '^\s*middleware:\s*"?metamynd' <<<"$policy" && echo "ok    the metamynd adapter is attached" || { echo "FAIL  the metamynd adapter is not attached"; fail=1; }
# mm_field <key>: the value of <key> inside the metamynd entry only (stops at the next key at the entry's indent).
mm_field() {
  awk -v key="$1" '
    !f && /^[[:space:]]*metamynd:/ { f = 1; match($0, /^[[:space:]]*/); ind = RLENGTH; next }
    f { match($0, /^[[:space:]]*/); if ($0 ~ /[^[:space:]]/ && RLENGTH <= ind) exit }
    f && $0 ~ "^[[:space:]]*" key ":" { sub(".*" key ":[[:space:]]*", ""); gsub(/["[:space:]]/, ""); print; exit }' <<<"$policy"
}
mm_on_error=$(mm_field on_error)
[[ "$mm_on_error" == fail_closed ]] && echo "ok    the adapter is on_error: fail_closed" \
  || { echo "FAIL  the adapter must set on_error: fail_closed (HTTP hooks always fail closed; got ${mm_on_error:-unset})"; fail=1; }
# The adapter must be the last stage: its order is the highest of all middleware entries.
orders=$(grep -oE '^\s*order:\s*-?[0-9]+' <<<"$policy" | grep -oE -- '-?[0-9]+' | sort -n)
mm=$(mm_field order)
if [[ -n "$mm" && "$mm" == "$(tail -n1 <<<"$orders")" && $(grep -c -x -- "$mm" <<<"$orders") -eq 1 ]]; then echo "ok    the adapter is the last middleware stage (order $mm)"
else echo "FAIL  the adapter is not uniquely the last middleware stage (adapter order ${mm:-?}; all: $(tr '\n' ' ' <<<"$orders"))"; fail=1; fi
exit "$fail"
