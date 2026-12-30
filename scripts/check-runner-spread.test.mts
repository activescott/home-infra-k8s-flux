import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const SCRIPT = fileURLToPath(new URL("./check-runner-spread.mts", import.meta.url))

function runnerSet(opts: { prefersCi?: boolean; slot?: boolean; maxRunners?: number } = {}) {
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
        maxRunners: opts.maxRunners ?? 11,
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

function slotJob(slots: string) {
  return {
    kind: "CronJob",
    metadata: { name: "ci-slot-capacity", namespace: "arc-systems" },
    spec: {
      jobTemplate: {
        spec: {
          template: { spec: { containers: [{ name: "patch", env: [{ name: "CI_SLOTS", value: slots }] }] } },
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
  const r = run([runnerSet({ slot: true }), slotJob("nas=8 debmini=3")])
  assert.equal(r.code, 0, r.err)
})

test("fails a runner set that prefers the ci node", () => {
  const r = run([runnerSet({ slot: true, prefersCi: true }), slotJob("nas=8 debmini=3")])
  assert.equal(r.code, 1)
  assert.match(r.err, /preferred nodeAffinity/)
})

test("fails a runner set whose pods do not request dreamwright.app/ci-slot", () => {
  const r = run([runnerSet({ slot: false }), slotJob("nas=8 debmini=3")])
  assert.equal(r.code, 1)
  assert.match(r.err, /dreamwright\.app\/ci-slot/)
})

test("fails when no CronJob sets the ci-slot capacity on the nodes", () => {
  const r = run([runnerSet({ slot: true })])
  assert.equal(r.code, 1)
  assert.match(r.err, /ci-slot-capacity/)
})

test("fails when maxRunners is more than the slots the CronJob sets", () => {
  const r = run([runnerSet({ slot: true, maxRunners: 12 }), slotJob("nas=8 debmini=3")])
  assert.equal(r.code, 1)
  assert.match(r.err, /maxRunners 12/)
})

test("passes when maxRunners equals the slots the CronJob sets", () => {
  const r = run([runnerSet({ slot: true, maxRunners: 11 }), slotJob("nas=8 debmini=3")])
  assert.equal(r.code, 0, r.err)
})
