#!/usr/bin/env bash
# Fails when the vendored cert-manager.yaml is not the version pinned in the
# kustomization next to it, as in a Renovate bump that edited only the pin (#512).
set -euo pipefail

dir="$(cd "$(dirname "$0")/.." && pwd)/infrastructure/prod/controllers/cert-manager/base/cert-manager-manifest"
version="$(sed -n 's/^# cert-manager-version: //p' "$dir/kustomization.yaml")"
vendored="$(sed -n 's/^ *app.kubernetes.io\/version: "\{0,1\}\(v[^"]*\)"\{0,1\}$/\1/p' "$dir/cert-manager.yaml" | sort -u)"

if [ "$vendored" != "$version" ]; then
  echo "pinned ${version} but cert-manager.yaml is ${vendored:-unknown}; run ./scripts/vendor-cert-manager.sh and commit the result" >&2
  exit 1
fi
echo "cert-manager.yaml matches pinned ${version}"
