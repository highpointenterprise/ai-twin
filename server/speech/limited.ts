import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type Redis from "ioredis";
import type { SynthesizerFactory, SpeechSynthesizer } from "../core/ports";

export function limitedSynthesizer(factory: SynthesizerFactory, redis: Redis, key: string, limit: number): SynthesizerFactory {
  return (...args) => {
    const token = randomUUID(), abort = new AbortController();
    let synth: SpeechSynthesizer | undefined, acquired = false, renewal: NodeJS.Timeout | undefined;
    const release = async () => {
      clearInterval(renewal);
      if (!acquired) return;
      acquired = false;
      await redis.zrem(key, token).catch(() => {});
    };
    const ready = (async () => {
      const started = Date.now();
      while (!abort.signal.aborted) {
        const ok = await redis.eval(`local t=redis.call('TIME')
          local now=t[1]*1000+math.floor(t[2]/1000)
          redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
          if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
          redis.call('ZADD', KEYS[1], now+60000, ARGV[1])
          return 1`, 1, key, token, limit);
        if (ok === 1) {
          acquired = true;
          if (abort.signal.aborted) { await release(); abort.signal.throwIfAborted(); }
          args[4]?.log("tts.capacity_acquired", { waitMs: Date.now() - started, limit });
          synth = factory(...args);
          renewal = setInterval(() => {
            void redis.zadd(key, "XX", Date.now() + 60000, token).catch(() => synth?.close());
          }, 15000);
          renewal.unref();
          return synth;
        }
        if (Date.now() - started > 5000) throw new Error("Voice generation capacity is temporarily full.");
        await delay(50, undefined, { signal: abort.signal });
      }
      abort.signal.throwIfAborted();
      throw new Error("Speech cancelled.");
    })();
    void ready.catch(() => release());
    return {
      push: async text => (await ready).push(text),
      end: async () => { try { await (await ready).end(); } finally { synth?.close(); await release(); } },
      close: () => { abort.abort(); synth?.close(); void ready.then(() => release(), () => release()); },
    };
  };
}
