import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ResourceMonitor } from "../server/runtime/resources";

for (const version of [1, 2]) test(`resource guard uses cgroup v${version} task limits instead of host memory`, async t => {
  const root = await mkdtemp(join(tmpdir(), "call-resources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files: Record<string, string> = version === 2
    ? { "cpu.stat": "usage_usec 1000000", "cpu.max": "100000 100000", "memory.current": String(1800 * 1024 * 1024), "memory.max": String(2 * 1024 ** 3) }
    : { "cpuacct/cpuacct.usage": "1000000000", "cpu/cpu.cfs_quota_us": "-1", "cpu/cpu.cfs_period_us": "100000", "memory/memory.usage_in_bytes": String(1800 * 1024 * 1024), "memory/memory.limit_in_bytes": "9223372036854771712" };
  for (const [file, value] of Object.entries(files)) { await mkdir(join(root, file, ".."), { recursive: true }); await writeFile(join(root, file), value); }
  const monitor = new ResourceMonitor(root, root, { cpu: 1, memory: 2 * 1024 ** 3 }); t.after(() => monitor.close());
  for (let i = 0; i < 100 && !monitor.snapshot.sampledAt; i++) await delay(10);
  assert.equal(monitor.snapshot.source, `cgroup-v${version}`);
  assert.equal(monitor.snapshot.cpuLimit, 1);
  assert.equal(monitor.snapshot.memoryLimitBytes, 2 * 1024 ** 3);
  assert.ok(monitor.snapshot.memoryFraction > 0.87);
  assert.equal(monitor.canDispatch, false);
  assert.equal(monitor.healthy, true);
});
