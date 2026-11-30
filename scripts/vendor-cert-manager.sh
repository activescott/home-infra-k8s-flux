#!/usr/bin/env bash
# Downloads the cert-manager.yaml release asset for the version pinned in the
# kustomization next to it. Run after bumping that version (#512).
set -euo pipefail

dir="$(cd "$(dirname "$0")/.." && pwd)/infrastructure/prod/controllers/cert-manager/base/cert-manager-manifest"
version="$(sed -n 's/^# cert-manager-version: //p' "$dir/kustomization.yaml")"
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "no valid version in $dir/kustomization.yaml" >&2; exit 1; }

curl -fsSL -o "$dir/cert-manager.yaml.tmp" \
  "https://github.com/cert-manager/cert-manager/releases/download/${version}/cert-manager.yaml"
mv "$dir/cert-manager.yaml.tmp" "$dir/cert-manager.yaml"
echo "vendored cert-manager ${version}"
