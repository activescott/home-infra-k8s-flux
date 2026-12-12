#!/usr/bin/env -S node --experimental-strip-types
// Fails when a gha-runner-scale-set HelmRelease that tolerates the
// dreamwright.app/workload=ci taint (so its pods can land on debmini) does not
// spread its pods across nodes, or still prefers the ci node. A preferred
// node affinity for the ci node outscores topology spread in the scheduler,
// so every runner lands on debmini (#601).
//
// Usage:
//   kustomize build apps/production --enable-helm \
//     | yq -o=json ea '[.]' - \
//     | ./scripts/check-runner-spread.mts

import { readFileSync } from "node:fs"

const CI_KEY = "dreamwright.app/workload"

interface Toleration {
  key?: string
}

interface TopologySpreadConstraint {
  topologyKey?: string
  maxSkew?: number
  whenUnsatisfiable?: string
  labelSelector?: { matchLabels?: object; matchExpressions?: unknown[] }
}

interface PreferredTerm {
  preference?: { matchExpressions?: { key?: string }[] }
}

interface PodSpec {
  tolerations?: Toleration[]
  topologySpreadConstraints?: TopologySpreadConstraint[]
  affinity?: { nodeAffinity?: { preferredDuringSchedulingIgnoredDuringExecution?: PreferredTerm[] } }
}

interface K8sResource {
  kind: string
  metadata?: { name?: string; namespace?: string }
  spec?: { chart?: { spec?: { chart?: string } }; values?: { template?: { spec?: PodSpec } } }
}

function problemsOf(res: K8sResource): string[] {
  const pod = res.spec?.values?.template?.spec
  if (!pod?.tolerations?.some((t) => t.key === CI_KEY)) return []
  const problems: string[] = []
  const spread = pod.topologySpreadConstraints?.find(
    (c) => c.topologyKey === "kubernetes.io/hostname" && c.whenUnsatisfiable === "ScheduleAnyway",
  )
  if (!spread) problems.push("no topologySpreadConstraint on kubernetes.io/hostname with whenUnsatisfiable ScheduleAnyway")
  else if (!spread.labelSelector?.matchLabels && !spread.labelSelector?.matchExpressions) problems.push("topologySpreadConstraint has no labelSelector, so it counts no pods")
  const prefers = pod.affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution?.some((t) =>
    t.preference?.matchExpressions?.some((e) => e.key === CI_KEY),
  )
  if (prefers) problems.push(`preferred nodeAffinity on ${CI_KEY} outscores the spread and sends every pod to the ci node`)
  return problems
}

function main(): void {
  const raw = readFileSync(0, "utf-8")
  const resources: K8sResource[] = raw.trim() ? JSON.parse(raw) : []
  let failed = 0
  let checked = 0
  for (const res of resources) {
    if (res.kind !== "HelmRelease" || res.spec?.chart?.spec?.chart !== "gha-runner-scale-set") continue
    const problems = problemsOf(res)
    if (!problems.length && !res.spec?.values?.template?.spec?.tolerations?.some((t) => t.key === CI_KEY)) continue
    checked++
    for (const p of problems) {
      failed++
      console.error(`  ✗ HelmRelease/${res.metadata?.namespace}/${res.metadata?.name}: ${p}`)
    }
  }
  if (failed > 0) {
    console.error(`ERROR: ${failed} runner scale set problem(s)`)
    process.exit(1)
  }
  console.log(`✓ ${checked} runner scale set(s) tolerating ${CI_KEY} spread across nodes and do not prefer the ci node`)
}

main()
