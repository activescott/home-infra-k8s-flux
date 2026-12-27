#!/usr/bin/env -S node --experimental-strip-types
// Fails when a gha-runner-scale-set HelmRelease that tolerates the
// dreamwright.app/workload=ci taint (so its pods can land on debmini) prefers
// the ci node. A preferred node affinity for the ci node gives it the full
// score in the scheduler, so every runner lands on debmini (#601). The pods
// now prefer nas instead and the even spread is gone (#615).
//
// It also fails when no container of such a pod requests
// dreamwright.app/ci-slot. That node resource (8 on nas, 3 on debmini) is the
// hard per-node cap that lets maxRunners be 11 (#617); without it all the pods
// can land on nas, which broke at 12 (#436).
//
// Usage:
//   kustomize build apps/production --enable-helm \
//     | yq -o=json ea '[.]' - \
//     | ./scripts/check-runner-spread.mts

import { readFileSync } from "node:fs"

const CI_KEY = "dreamwright.app/workload"
const SLOT_KEY = "dreamwright.app/ci-slot"

interface Toleration {
  key?: string
}

interface PreferredTerm {
  preference?: { matchExpressions?: { key?: string }[] }
}

interface Container {
  resources?: { requests?: Record<string, string> }
}

interface PodSpec {
  containers?: Container[]
  initContainers?: Container[]
  tolerations?: Toleration[]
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
  const prefers = pod.affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution?.some((t) =>
    t.preference?.matchExpressions?.some((e) => e.key === CI_KEY),
  )
  if (prefers) problems.push(`preferred nodeAffinity on ${CI_KEY} sends every pod to the ci node`)
  const requestsSlot = [...(pod.containers ?? []), ...(pod.initContainers ?? [])].some(
    (c) => Number(c.resources?.requests?.[SLOT_KEY]) >= 1,
  )
  if (!requestsSlot) problems.push(`no container requests ${SLOT_KEY}, so nothing caps the pods per node`)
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
  console.log(`✓ ${checked} runner scale set(s) tolerating ${CI_KEY} do not prefer the ci node and request ${SLOT_KEY}`)
}

main()
