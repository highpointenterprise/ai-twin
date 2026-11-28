import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";

export class ResourceMonitor {
  private readonly lag = monitorEventLoopDelay({ resolution: 20 });
  private readonly timer: NodeJS.Timeout;
  private previous?: { cpu: number; time: number };
  private running = false;
  snapshot = { cpuFraction: 0, memoryFraction: 0, freeDiskBytes: Number.MAX_SAFE_INTEGER, eventLoopMs: 0, sampledAt: 0 };
  constructor(private readonly directory: string) {
    this.lag.enable();
    this.timer = setInterval(() => void this.sample(), 2000);
    this.timer.unref();
    void this.sample();
  }
  private async sample() {
    if (this.running) return;
    this.running = true;
    try {
      const read = (path: string) => readFile(`/sys/fs/cgroup/${path}`, "utf8").catch(() => "");
      const [cpu, quota, memory, maximum, disk] = await Promise.all([
        read("cpu.stat"), read("cpu.max"), read("memory.current"), read("memory.max"), statfs(this.directory).catch(() => statfs(".")),
      ]);
      const now = Date.now(), used = Number(/usage_usec (\d+)/.exec(cpu)?.[1]);
      const [budget, period] = quota.trim().split(" ").map(Number);
      const cores = budget > 0 && period > 0 ? budget / period : availableParallelism();
      const max = Number(maximum) || totalmem(), current = Number(memory) || process.memoryUsage().rss;
      const fraction = this.previous && Number.isFinite(used) ? (used - this.previous.cpu) / ((now - this.previous.time) * 1000 * cores) : 0;
      if (Number.isFinite(used)) this.previous = { cpu: used, time: now };
      this.snapshot = { cpuFraction: Math.max(0, fraction), memoryFraction: current / max,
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
