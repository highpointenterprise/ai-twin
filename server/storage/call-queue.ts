import type Redis from "ioredis";

export class QueueFullError extends Error {}

export type ClaimResult =
  | { status: "claimed"; id: string }
  | { status: "at-capacity" }
  | { status: "rate-limited"; retryAfterMs: number }
  | { status: "idle"; nextDueInMs?: number };

export interface ClaimOptions {
  concurrencyLimit: number;
  dispatchesPerMinute: number;
  leaseTtlMs: number;
  processingTtlMs: number;
  globalConcurrencyLimit?: number;
}

const CLAIM_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[6]) == 1 then return {'at-capacity'} end
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
if redis.call('ZCARD', KEYS[5]) >= tonumber(ARGV[6]) then return {'at-capacity'} end
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[1]) then return {'at-capacity'} end
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)
if #due == 0 then
  local head = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  if #head == 0 then return {'idle'} end
  return {'idle', tostring(math.max(0, tonumber(head[2]) - now))}
end
local nextDispatch = tonumber(redis.call('GET', KEYS[4]) or '0')
if nextDispatch > now then return {'rate-limited', tostring(nextDispatch - now)} end
redis.call('SET', KEYS[4], now + math.ceil(60000 / tonumber(ARGV[4])), 'PX', 60000)
redis.call('ZREM', KEYS[1], due[1])
redis.call('ZADD', KEYS[3], now + tonumber(ARGV[2]), due[1])
redis.call('ZADD', KEYS[5], now + tonumber(ARGV[2]), due[1])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), due[1])
return {'claimed', due[1]}
`;

const RECOVER_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, tonumber(ARGV[1]))
for _, id in ipairs(stale) do redis.call('ZREM', KEYS[1], id) end
return stale
`;

/** All keys share one hash tag so every operation is atomic in Redis Cluster. */
export class CallQueue {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly globalPrefix = prefix,
  ) {}

  private key(name: string): string {
    return `${this.prefix}:${name}`;
  }

  get capacityChannel(): string {
    return `${this.globalPrefix}:capacity`;
  }

  async enqueue(id: string, runAtMs: number, onlyIfAbsent = false, maxDepth = Number.MAX_SAFE_INTEGER): Promise<void> {
    if (!Number.isFinite(runAtMs)) throw new Error("Invalid queue schedule.");
    if (onlyIfAbsent) await this.redis.zadd(this.key("queue"), "NX", runAtMs, id);
    else {
      const admitted = await this.redis.eval(`
        if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
        redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
        return 1
      `, 1, this.key("queue"), id, runAtMs, maxDepth);
      if (admitted !== 1) throw new QueueFullError("Call queue is full.");
    }
  }

  async remove(id: string): Promise<boolean> {
    return (await this.redis.zrem(this.key("queue"), id)) === 1;
  }

  async depth(): Promise<number> {
    return this.redis.zcard(this.key("queue"));
  }

  async activeLeases(): Promise<number> {
    return (await this.redis.eval(
      `local t = redis.call('TIME')
       redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', t[1] * 1000 + math.floor(t[2] / 1000))
       return redis.call('ZCARD', KEYS[1])`,
      1,
      this.key("leases"),
    )) as number;
  }

  async claim(options: ClaimOptions): Promise<ClaimResult> {
    const reply = (await this.redis.eval(
      CLAIM_SCRIPT,
      6,
      this.key("queue"),
      this.key("processing"),
      this.key("leases"),
      `${this.globalPrefix}:next-dispatch`,
      `${this.globalPrefix}:leases`,
      `${this.globalPrefix}:draining`,
      options.concurrencyLimit,
      options.leaseTtlMs,
      options.processingTtlMs,
      options.dispatchesPerMinute,
      60_000,
      options.globalConcurrencyLimit ?? options.concurrencyLimit,
    )) as string[];
    switch (reply[0]) {
      case "claimed":
        return { status: "claimed", id: reply[1] };
      case "at-capacity":
        return { status: "at-capacity" };
      case "rate-limited":
        return { status: "rate-limited", retryAfterMs: Number(reply[1]) };
      default:
        return { status: "idle", ...(reply[1] !== undefined ? { nextDueInMs: Number(reply[1]) } : {}) };
    }
  }

  async acknowledge(id: string): Promise<void> {
    await this.redis.zrem(this.key("processing"), id);
  }

  async recoverStale(limit = 100): Promise<string[]> {
    return (await this.redis.eval(RECOVER_SCRIPT, 1, this.key("processing"), limit)) as string[];
  }
}
