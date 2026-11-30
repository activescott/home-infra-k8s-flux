#!/usr/bin/env -S node --experimental-strip-types
// Fails when a kustomization reachable from the given path lists a remote
// http(s):// resource. Flux fetches those on every reconcile, so a GitHub
// outage fails the whole Kustomization (#512). Vendor the file instead.
//
// Usage:
//   ./scripts/check-no-remote-resources.mts infrastructure/prod/configs

import { existsSync, readFileSync, statSync } from "node:fs"
import { join, normalize } from "node:path"

const KUSTOMIZATION_NAMES = ["kustomization.yaml", "kustomization.yml", "Kustomization"]
const LIST_KEYS = new Set(["resources", "bases", "components"])

function findKustomization(dir: string): string | undefined {
  return KUSTOMIZATION_NAMES.map((n) => join(dir, n)).find((p) => existsSync(p))
}

function listEntries(text: string): string[] {
  const entries: string[] = []
  let inList = false
  for (const line of text.split("\n")) {
    if (/^\S/.test(line) && !line.startsWith("#") && !line.startsWith("-")) {
      inList = LIST_KEYS.has(line.split(":")[0])
      continue
    }
    if (!inList) continue
    const m = line.match(/^\s*-\s+["']?([^\s"'#]+)/)
    if (m) entries.push(m[1])
  }
  return entries
}

const remote: string[] = []
const seen = new Set<string>()

function walk(dir: string): void {
  const dirKey = normalize(dir)
  if (seen.has(dirKey)) return
  seen.add(dirKey)
  const file = findKustomization(dir)
  if (!file) return
  for (const entry of listEntries(readFileSync(file, "utf8"))) {
    if (/^https?:\/\//.test(entry)) {
      remote.push(`${file}: ${entry}`)
    } else if (/^git@|^ssh:\/\/|\.git(\/|\?|$)/.test(entry)) {
      remote.push(`${file}: ${entry}`)
    } else {
      const target = join(dir, entry)
      if (existsSync(target) && statSync(target).isDirectory()) walk(target)
    }
  }
}

const roots = process.argv.slice(2)
if (roots.length === 0) {
  console.error("usage: check-no-remote-resources.mts <kustomization-dir>...")
  process.exit(2)
}
for (const root of roots) walk(root)

if (remote.length > 0) {
  console.error("Remote resources found (vendor them into the repo):")
  for (const r of remote) console.error(`  ${r}`)
  process.exit(1)
}
console.log(`No remote resources under: ${roots.join(", ")}`)
