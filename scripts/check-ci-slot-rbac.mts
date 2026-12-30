#!/usr/bin/env -S node --experimental-strip-types
// Fails when the ci-slot-capacity CronJob's ServiceAccount is not bound to a ClusterRole that
// can both get and patch nodes/status. `kubectl patch --subresource=status` needs both; #644
// granted only patch and the capacity never arrived (#617).
//
// Usage:
//   kustomize build apps/production --enable-helm \
//     | yq -o=json ea '[.]' - \
//     | ./scripts/check-ci-slot-rbac.mts

import { readFileSync } from "node:fs"

const JOB = "ci-slot-capacity"
const NEEDED = ["get", "patch"]

interface K8sResource {
  kind: string
  metadata?: { name?: string }
  spec?: { jobTemplate?: { spec?: { template?: { spec?: { serviceAccountName?: string } } } } }
  roleRef?: { kind?: string; name?: string }
  subjects?: { kind?: string; name?: string }[]
  rules?: { resources?: string[]; verbs?: string[] }[]
}

function main(): void {
  const raw = readFileSync(0, "utf-8")
  const resources: K8sResource[] = raw.trim() ? JSON.parse(raw) : []
  const job = resources.find((r) => r.kind === "CronJob" && r.metadata?.name === JOB)
  if (!job) {
    console.log(`✓ no CronJob ${JOB}, nothing to check`)
    return
  }
  const sa = job.spec?.jobTemplate?.spec?.template?.spec?.serviceAccountName
  const roleNames = resources
    .filter((r) => r.kind === "ClusterRoleBinding" && r.roleRef?.kind === "ClusterRole")
    .filter((r) => r.subjects?.some((s) => s.kind === "ServiceAccount" && s.name === sa))
    .map((r) => r.roleRef?.name)
  const verbs = new Set(
    resources
      .filter((r) => r.kind === "ClusterRole" && roleNames.includes(r.metadata?.name))
      .flatMap((r) => r.rules ?? [])
      .filter((rule) => rule.resources?.includes("nodes/status"))
      .flatMap((rule) => rule.verbs ?? []),
  )
  const missing = NEEDED.filter((v) => !verbs.has(v))
  if (missing.length) {
    console.error(`  ✗ CronJob/${JOB}: its ServiceAccount ${sa} lacks ${missing.join(", ")} on nodes/status through a ClusterRoleBinding`)
    console.error("ERROR: ci-slot-capacity cannot set the node capacity")
    process.exit(1)
  }
  console.log(`✓ CronJob ${JOB} can ${NEEDED.join(" and ")} nodes/status`)
}

main()
