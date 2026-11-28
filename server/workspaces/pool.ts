import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "mongodb";
import { workspaceEnvironment, workspaceIdentity } from "./identity";

export interface WorkspacePorts { admin: number; public: number }
export class WorkspacePool {
  private closing = false;
  private failures = new Map<string, { count: number; retryAt: number }>();
  private workers = new Map<string, { child: ChildProcess; ready: Promise<WorkspacePorts>; lastUsed: number; busy: boolean }>();
  constructor(private readonly db: Db, private readonly base: NodeJS.ProcessEnv, private readonly maximum = 32) {
    this.sweeper = setInterval(() => {
      for (const entry of this.workers.values()) {
        if (!entry.busy && entry.child.connected && Date.now() - entry.lastUsed > 15 * 60_000) { entry.busy = true; entry.child.send({ type: "stop-if-idle" }); }
      }
    }, 30_000);
    this.sweeper.unref();
  }
  private readonly sweeper: NodeJS.Timeout;
  async get(userId: string, create: boolean): Promise<WorkspacePorts> {
    if (this.closing) throw new Error("Server is draining.");
    const failure = this.failures.get(userId);
    if (failure && failure.retryAt > Date.now()) throw new Error("Workspace recovery is backing off.");
    const identity = workspaceIdentity(userId, this.base);
    const workspaces = this.db.collection("workspaces");
    if (create) {
      await workspaces.updateOne({ _id: userId as never }, { $set: identity, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    } else if (!(await workspaces.findOne({ _id: userId as never }))) {
      throw new Error("Unknown workspace.");
    }
    const existing = this.workers.get(userId);
    if (existing) { existing.lastUsed = Date.now(); return existing.ready; }
    if (this.workers.size >= this.maximum) throw new Error("Workspace capacity reached.");
    const production = existsSync(resolve("server/dist/worker.js")) && this.base.NODE_ENV === "production";
    const child = fork(resolve(production ? "server/dist/worker.js" : "server/worker.ts"), [], {
      env: workspaceEnvironment(userId, this.base),
      execArgv: production ? [] : ["--import", "tsx"],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const ready = new Promise<WorkspacePorts>((resolveReady, reject) => {
      const timeout = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Workspace startup timed out.")); }, 45_000);
      child.once("error", (error) => { clearTimeout(timeout); reject(error); });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        this.workers.delete(userId);
        if (!this.closing && (code !== 0 || signal)) {
          const count = (this.failures.get(userId)?.count ?? 0) + 1;
          const retryMs = Math.min(30_000, 1000 * 2 ** Math.min(count, 5));
          this.failures.set(userId, { count, retryAt: Date.now() + retryMs });
          console.error("workspace.worker_exited", JSON.stringify({ userId, code, signal, retryMs }));
        }
        reject(new Error("Workspace stopped."));
      });
      child.on("message", (message: unknown) => {
        const value = message as { type?: string; admin?: number; public?: number; busy?: boolean };
        const entry = this.workers.get(userId);
        if (value.type === "activity" && entry) entry.busy = value.busy !== false;
        if (value.type === "ready" && Number.isInteger(value.admin) && Number.isInteger(value.public)) {
          clearTimeout(timeout);
          const stable = setTimeout(() => { if (this.workers.get(userId)?.child === child) this.failures.delete(userId); }, 60_000);
          stable.unref();
          child.once("exit", () => clearTimeout(stable));
          resolveReady({ admin: value.admin!, public: value.public! });
        }
      });
    });
    this.workers.set(userId, { child, ready, lastUsed: Date.now(), busy: true });
    return ready;
  }
  async healthy(): Promise<boolean> {
    if (this.closing || this.failures.size) return false;
    const results = await Promise.allSettled([...this.workers.values()].map(async entry => {
      const ports = await entry.ready;
      const response = await fetch(`http://127.0.0.1:${ports.public}/health`, { signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      return response.ok;
    }));
    return results.every(r => r.status === "fulfilled" && r.value);
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.sweeper);
    await Promise.all([...this.workers.values()].map(({ child }) => new Promise<void>((resolveDone) => {
      if (child.exitCode !== null) return resolveDone();
      const deadline = setTimeout(() => child.kill("SIGKILL"), 110_000);
      child.once("exit", (code, signal) => { clearTimeout(deadline); resolveDone(); });
      child.kill("SIGTERM");
    })));
  }
}
