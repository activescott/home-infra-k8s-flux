import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const SCRIPT = fileURLToPath(new URL("./check-job-rbac.mts", import.meta.url))

// The command ci-slot-capacity runs, as written in #644 (kubectl patch of a node's status).
const PATCH_NODE_STATUS = `set -eu
for pair in $CI_SLOTS; do
  node=\${pair%%=*}
  kubectl patch node "$node" --subresource=status --type=json -p '[]'
done`

function cronJob(script: string, serviceAccountName = "ci-slot-capacity") {
  return {
    kind: "CronJob",
    metadata: { name: "ci-slot-capacity", namespace: "arc-systems" },
    spec: {
      jobTemplate: {
        spec: { template: { spec: { serviceAccountName, containers: [{ name: "patch", command: ["/bin/sh", "-c"], args: [script] }] } } },
      },
    },
  }
}

function access(verbs: string[], resources = ["nodes/status"]) {
  return [
    { kind: "ClusterRole", metadata: { name: "ci-slot-capacity" }, rules: [{ apiGroups: [""], resources, verbs }] },
    {
      kind: "ClusterRoleBinding",
      metadata: { name: "ci-slot-capacity" },
      roleRef: { kind: "ClusterRole", name: "ci-slot-capacity" },
      subjects: [{ kind: "ServiceAccount", name: "ci-slot-capacity", namespace: "arc-systems" }],
    },
  ]
}

function run(resources: unknown[]) {
  const r = spawnSync("node", ["--experimental-strip-types", SCRIPT], { input: JSON.stringify(resources), encoding: "utf-8" })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test("fails when kubectl patch of node status is granted patch but not get (#644's RBAC)", () => {
  const r = run([cronJob(PATCH_NODE_STATUS), ...access(["patch"])])
  assert.equal(r.code, 1, r.out)
  assert.match(r.err, /get nodes\/status/)
})

test("passes when the role grants get and patch on nodes/status", () => {
  const r = run([cronJob(PATCH_NODE_STATUS), ...access(["get", "patch"])])
  assert.equal(r.code, 0, r.err)
})

test("fails when the role is for another resource", () => {
  const r = run([cronJob(PATCH_NODE_STATUS), ...access(["get", "patch"], ["nodes"])])
  assert.equal(r.code, 1)
  assert.match(r.err, /nodes\/status/)
})

test("fails when the service account has no binding at all", () => {
  const r = run([cronJob(PATCH_NODE_STATUS)])
  assert.equal(r.code, 1)
  assert.match(r.err, /ci-slot-capacity/)
})

test("passes a job with no kubectl in it", () => {
  const r = run([cronJob("echo hello")])
  assert.equal(r.code, 0, r.err)
})
