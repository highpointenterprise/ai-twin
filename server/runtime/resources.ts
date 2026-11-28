import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";

export class ResourceMonitor {
  private readonly lag = monitorEventLoopDelay({ resolution: 20 });
  private readonly timer: NodeJS.Timeout;
  private previous?: { cpu: number; time: number };
  private running = false;
  snapshot = { cpuFraction: 0, memoryFraction: 0, cpuLimit: 0, memoryLimitBytes: 0, source: "pending", freeDiskBytes: Number.MAX_SAFE_INTEGER, eventLoopMs: 0, sampledAt: 0 };
  constructor(private readonly directory: string, private readonly cgroupRoot = "/sys/fs/cgroup",
    private readonly limits = { cpu: Number(process.env.TASK_CPU_VCPU), memory: Number(process.env.TASK_MEMORY_MB) * 1024 * 1024 }) {
    this.lag.enable();
    this.timer = setInterval(() => void this.sample(), 2000);
    this.timer.unref();
    void this.sample();
  }
  private async sample() {
    if (this.running) return;
    this.running = true;
    try {
      const read = (path: string) => readFile(`${this.cgroupRoot}/${path}`, "utf8").catch(() => "");
      let [cpu, quota, memory, maximum] = await Promise.all([
        read("cpu.stat"), read("cpu.max"), read("memory.current"), read("memory.max"),
      ]);
      let source = "cgroup-v2";
      if (!cpu || !memory) {
        const first = async (paths: string[]) => { for (const path of paths) { const value = await read(path); if (value) return value; } return ""; };
        const [usage, budget, period, usedMemory, limit] = await Promise.all([
          first(["cpuacct/cpuacct.usage", "cpu,cpuacct/cpuacct.usage"]),
          first(["cpu/cpu.cfs_quota_us", "cpu,cpuacct/cpu.cfs_quota_us"]),
          first(["cpu/cpu.cfs_period_us", "cpu,cpuacct/cpu.cfs_period_us"]),
          read("memory/memory.usage_in_bytes"), read("memory/memory.limit_in_bytes"),
        ]);
        cpu = usage ? `usage_usec ${Math.floor(Number(usage) / 1000)}` : "";
        quota = `${budget.trim()} ${period.trim()}`;
        memory = usedMemory; maximum = limit;
        source = usage && usedMemory ? "cgroup-v1" : "process";
      }
      const disk = await statfs(this.directory).catch(() => statfs("."));
      const now = Date.now(), used = Number(/usage_usec (\d+)/.exec(cpu)?.[1]);
      const [budget, period] = quota.trim().split(" ").map(Number);
      const cores = Math.min(budget > 0 && period > 0 ? budget / period : availableParallelism(), this.limits.cpu > 0 ? this.limits.cpu : Infinity);
      const max = Math.min(Number(maximum) > 0 ? Number(maximum) : totalmem(), totalmem(), this.limits.memory > 0 ? this.limits.memory : Infinity);
      const current = Number(memory) || process.memoryUsage().rss;
      const fraction = this.previous && Number.isFinite(used) ? (used - this.previous.cpu) / ((now - this.previous.time) * 1000 * cores) : 0;
      if (Number.isFinite(used)) this.previous = { cpu: used, time: now };
      this.snapshot = { cpuFraction: Math.max(0, fraction), memoryFraction: current / max, cpuLimit: cores, memoryLimitBytes: max, source,
        freeDiskBytes: disk.bavail * disk.bsize, eventLoopMs: this.lag.percentile(99) / 1e6, sampledAt: now };
      this.lag.reset();
    } catch { /* A failed sample must not terminate active calls. */ }
    finally { this.running = false; }
  }
  get canDispatch() {
    const s = this.snapshot;
    return s.memoryFraction < 0.8 && s.cpuFraction < 0.85 && s.eventLoopMs < 200 && s.freeDiskBytes > 128 * 1024 * 1024;
  }
  get healthy() { return this.snapshot.memoryFraction < 0.95 && this.snapshot.freeDiskBytes > 64 * 1024 * 1024; }
  close() { clearInterval(this.timer); this.lag.disable(); }
}
