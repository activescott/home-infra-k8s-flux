#!/usr/bin/env -S node --experimental-strip-types
// Fails when a CronJob or Job runs kubectl as a ServiceAccount whose ClusterRole lacks a verb
// that kubectl needs. kubectl patch reads the object first, so a role with only `patch` on
// nodes/status is refused with Forbidden on `get`: that is how #644's ci-slot-capacity failed on
// every run and left 11 runner pods Pending for 79 minutes (activescott/home-infra-private#88).
//
// It reads the shell in each container's command/args for `kubectl <verb> <resource>
// [--subresource=<sub>]`, works out the verbs that call needs, and checks the ClusterRoles bound
// to the pod's ServiceAccount grant them. Only ClusterRoleBindings are read, and a call whose
// resource it cannot read is skipped, so it catches a missing verb and never blocks on one it
// cannot parse.
//
// Usage:
//   kustomize build apps/production --enable-helm \
//     | yq -o=json ea '[.]' - \
//     | ./scripts/check-job-rbac.mts
import { readFileSync } from "node:fs"

interface Rule {
  apiGroups?: string[]
  resources?: string[]
  verbs?: string[]
}

interface K8sResource {
  kind: string
  metadata?: { name?: string; namespace?: string }
  rules?: Rule[]
  roleRef?: { kind?: string; name?: string }
  subjects?: { kind?: string; name?: string; namespace?: string }[]
  spec?: {
    template?: { spec?: PodSpec }
    jobTemplate?: { spec?: { template?: { spec?: PodSpec } } }
  }
}

interface PodSpec {
  serviceAccountName?: string
  containers?: { command?: string[]; args?: string[] }[]
}

// What each kubectl verb sends to the API server, `patch` and `apply` read the object first.
const NEEDS: Record<string, string[]> = {
  get: ["get"],
  patch: ["get", "patch"],
  label: ["get", "patch"],
  annotate: ["get", "patch"],
  delete: ["delete"],
  create: ["create"],
}

// Plural names of the core resources a job is likely to touch.
const PLURAL: Record<string, string> = { node: "nodes", pod: "pods", configmap: "configmaps", secret: "secrets", service: "services" }

interface Need {
  resource: string
  verb: string
}

function needsOf(script: string): Need[] {
  const out: Need[] = []
  // Join backslash-continued lines so a flag on the next line is still seen
  for (const line of script.replace(/\\\n/g, " ").split("\n")) {
    const m = line.match(/\bkubectl\s+(\w+)\s+([a-z]+)\b(.*)/)
    if (!m) continue
    const [, verb, kind, rest] = m as unknown as [string, string, string, string]
    const verbs = NEEDS[verb]
    if (!verbs) continue
    const sub = rest.match(/--subresource[= ]([a-z]+)/)?.[1]
    const base = PLURAL[kind] ?? kind
    const resource = sub ? `${base}/${sub}` : base
    for (const v of verbs) out.push({ resource, verb: v })
  }
  return out
}

function podOf(res: K8sResource): PodSpec | undefined {
  if (res.kind === "CronJob") return res.spec?.jobTemplate?.spec?.template?.spec
  if (res.kind === "Job") return res.spec?.template?.spec
  return undefined
}

function grants(rules: Rule[], need: Need): boolean {
  return rules.some(
    (r) =>
      (r.apiGroups ?? []).includes("") &&
      (r.resources ?? []).some((x) => x === need.resource || x === "*") &&
      (r.verbs ?? []).some((v) => v === need.verb || v === "*"),
  )
}

function main(): void {
  const raw = readFileSync(0, "utf-8")
  const resources: K8sResource[] = raw.trim() ? JSON.parse(raw) : []
  let failed = 0
  let checked = 0
  for (const res of resources) {
    const pod = podOf(res)
    if (!pod) continue
    const script = (pod.containers ?? []).flatMap((c) => [...(c.command ?? []), ...(c.args ?? [])]).join("\n")
    const needs = needsOf(script)
    if (needs.length === 0) continue
    checked++
    const account = pod.serviceAccountName ?? "default"
    const namespace = res.metadata?.namespace
    const roles = resources
      .filter((b) => b.kind === "ClusterRoleBinding")
      .filter((b) => b.subjects?.some((s) => s.kind === "ServiceAccount" && s.name === account && s.namespace === namespace))
      .flatMap((b) => resources.filter((r) => r.kind === "ClusterRole" && r.metadata?.name === b.roleRef?.name))
    const rules = roles.flatMap((r) => r.rules ?? [])
    for (const need of needs) {
      if (grants(rules, need)) continue
      failed++
      const where = `${res.kind} ${namespace}/${res.metadata?.name}`
      console.error(
        `ERROR: ${where} runs kubectl as ServiceAccount ${account}, which needs ${need.verb} ${need.resource} and no bound ClusterRole grants it (ClusterRole ${account} has ${rules.length} rule(s))`,
      )
    }
  }
  if (failed > 0) {
    console.error(`ERROR: ${failed} missing RBAC verb(s)`)
    process.exit(1)
  }
  console.log(`✓ ${checked} job(s) running kubectl have the RBAC verbs it needs`)
}

main()
