import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const SCRIPT = fileURLToPath(new URL("./check-ci-slot-rbac.mts", import.meta.url))

const cronJob = {
  kind: "CronJob",
  metadata: { name: "ci-slot-capacity", namespace: "arc-systems" },
  spec: { jobTemplate: { spec: { template: { spec: { serviceAccountName: "ci-slot-capacity" } } } } },
}

function binding(role: string) {
  return {
    kind: "ClusterRoleBinding",
    metadata: { name: "ci-slot-capacity" },
    roleRef: { kind: "ClusterRole", name: role },
    subjects: [{ kind: "ServiceAccount", name: "ci-slot-capacity", namespace: "arc-systems" }],
  }
}

function role(verbs: string[], resources = ["nodes/status"]) {
  return {
    kind: "ClusterRole",
    metadata: { name: "ci-slot-capacity" },
    rules: [{ apiGroups: [""], resources, verbs }],
  }
}

function run(resources: unknown[]) {
  const r = spawnSync("node", ["--experimental-strip-types", SCRIPT], { input: JSON.stringify(resources), encoding: "utf-8" })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test("passes when the role gets and patches nodes/status", () => {
  const r = run([cronJob, role(["get", "patch"]), binding("ci-slot-capacity")])
  assert.equal(r.code, 0, r.err)
})

test("fails when the role can patch but not get nodes/status", () => {
  const r = run([cronJob, role(["patch"]), binding("ci-slot-capacity")])
  assert.equal(r.code, 1)
  assert.match(r.err, /get/)
})

test("fails when the role is on another resource", () => {
  const r = run([cronJob, role(["get", "patch"], ["nodes"]), binding("ci-slot-capacity")])
  assert.equal(r.code, 1)
  assert.match(r.err, /nodes\/status/)
})

test("fails when nothing binds a role to the service account", () => {
  const r = run([cronJob, role(["get", "patch"])])
  assert.equal(r.code, 1)
})

test("passes when there is no ci-slot-capacity CronJob", () => {
  assert.equal(run([]).code, 0)
})
