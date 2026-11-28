import assert from "node:assert/strict";
import { test } from "node:test";
const deploymentGate = async (options: ReturnType<typeof fixture> & { mode: string; request: typeof fetch }) =>
  (await import("../.github/scripts/deployment-gate.mjs")).deploymentGate(options);

function fixture() {
  let clock = 0;
  return { token: "s".repeat(64), now: () => clock, sleep: async () => { clock += 5000; }, waitMs: 25000, log: () => {} };
}
test("deployment waits for active calls and confirms the empty queue twice", async () => {
  const counts = [2, 1, 0, 1, 0, 0];
  let requests = 0;
  await deploymentGate({ ...fixture(), waitMs: 35000, mode: "drain", request: (async (url, options) => {
    assert.equal(new URL(String(url)).pathname, "/internal/deployment/drain");
    assert.equal(options?.method, "POST");
    requests++;
    return Response.json({ activeCalls: counts.shift(), draining: true });
  }) as typeof fetch });
  assert.equal(requests, 6);
});
test("active calls or a rejected control token prevent deployment", async () => {
  await assert.rejects(deploymentGate({ ...fixture(), mode: "drain", request: (async () =>
    Response.json({ activeCalls: 1, draining: true })) as typeof fetch }), /deployment stopped/);
  await assert.rejects(deploymentGate({ ...fixture(), mode: "drain", request: (async () =>
    new Response("private diagnostic", { status: 401 })) as typeof fetch }), /^Error: Deployment control failed \(HTTP 401\)$/);
});
test("resume requires real dependency health, including after rollback", async () => {
  let requests = 0;
  const unhealthy = (async () => { requests++; return Response.json({ status: "ok", checks: { database: false } }); }) as typeof fetch;
  await assert.rejects(deploymentGate({ ...fixture(), mode: "resume", request: unhealthy }), /queue was not resumed/);
  assert.equal(requests, 5);
  const paths: string[] = [];
  await deploymentGate({ ...fixture(), mode: "resume", request: (async url => {
    const path = new URL(String(url)).pathname; paths.push(path);
    return Response.json(path === "/health" ? { status: "ok", checks: { database: true, redis: true, workspaces: true, resources: true } }
      : { activeCalls: 0, draining: false });
  }) as typeof fetch });
  assert.deepEqual(paths, ["/health", "/internal/deployment/resume"]);
});
