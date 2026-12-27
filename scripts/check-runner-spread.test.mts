import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const SCRIPT = fileURLToPath(new URL("./check-runner-spread.mts", import.meta.url))

function runnerSet(opts: { prefersCi?: boolean; slot?: boolean } = {}) {
  const resources = { requests: { cpu: "750m" } as Record<string, string>, limits: { cpu: "2" } as Record<string, string> }
  if (opts.slot) {
    resources.requests["dreamwright.app/ci-slot"] = "1"
    resources.limits["dreamwright.app/ci-slot"] = "1"
  }
  return {
    kind: "HelmRelease",
    metadata: { name: "dreamwright-runners", namespace: "arc-runners" },
    spec: {
      chart: { spec: { chart: "gha-runner-scale-set" } },
      values: {
        template: {
          spec: {
            tolerations: [{ key: "dreamwright.app/workload" }],
            affinity: opts.prefersCi
              ? {
                  nodeAffinity: {
                    preferredDuringSchedulingIgnoredDuringExecution: [
                      { preference: { matchExpressions: [{ key: "dreamwright.app/workload" }] } },
                    ],
                  },
                }
              : undefined,
            containers: [{ name: "runner", resources }, { name: "sidecar" }],
          },
        },
      },
    },
  }
}

function run(resources: unknown[]) {
  const r = spawnSync("node", ["--experimental-strip-types", SCRIPT], { input: JSON.stringify(resources), encoding: "utf-8" })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test("passes a runner set that requests a ci-slot and does not prefer the ci node", () => {
  const r = run([runnerSet({ slot: true })])
  assert.equal(r.code, 0, r.err)
})

test("fails a runner set that prefers the ci node", () => {
  const r = run([runnerSet({ slot: true, prefersCi: true })])
  assert.equal(r.code, 1)
  assert.match(r.err, /preferred nodeAffinity/)
})

test("fails a runner set whose pods do not request dreamwright.app/ci-slot", () => {
  const r = run([runnerSet({ slot: false })])
  assert.equal(r.code, 1)
  assert.match(r.err, /dreamwright\.app\/ci-slot/)
})
