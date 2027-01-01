interface WindowBucket {
  timestamps: number[];
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

/**
 * 内存滑动窗口速率限制器，支持按 IP、账号、API Key 等维度独立计数
 */
export class SlidingWindowLimiter {
  private buckets = new Map<string, WindowBucket>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.cleanupTimer = setInterval(() => this.prune(), 60_000);
    this.cleanupTimer.unref();
  }

  consume(key: string, limit: number, windowMs: number, nowMs = Date.now()): RateLimitDecision {
    const cutoff = nowMs - windowMs;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0];
      const retryAfterMs = Math.max(1000, oldest + windowMs - nowMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    bucket.timestamps.push(nowMs);
    return {
      allowed: true,
      remaining: Math.max(0, limit - bucket.timestamps.length),
      retryAfterSec: 0,
    };
  }

  reset(key?: string): void {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }

  private prune(): void {
    const maxAgeCutoff = Date.now() - 3_600_000;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.timestamps.length === 0 || bucket.timestamps[bucket.timestamps.length - 1] < maxAgeCutoff) {
        this.buckets.delete(key);
      }
    }
  }

  dispose(): void {
    clearInterval(this.cleanupTimer);
    this.buckets.clear();
  }
}
