import { timingSafeEqual } from 'node:crypto';

export interface AuthResult {
  ok: boolean;
  appName?: string;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extract bearer token from either `Authorization: Bearer <token>` (OpenAI)
 * or `x-api-key: <token>` (Anthropic).
 */
export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | null {
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

export function authenticateRequest(
  headers: Record<string, string | string[] | undefined>,
  apiKeys: Map<string, string>,
  allowUnauthenticated: boolean,
): AuthResult {
  if (allowUnauthenticated && apiKeys.size === 0) {
    return { ok: true, appName: 'anonymous' };
  }
  const presented = extractApiKey(headers);
  if (!presented) return { ok: false };

  for (const [secret, appName] of apiKeys.entries()) {
    if (safeEqual(presented, secret)) {
      return { ok: true, appName };
    }
  }
  return { ok: false };
}

/**
 * Per-key sliding-window rate limiter (requests per minute).
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxPerMinute: number,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  check(bucket: string): { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number } {
    const now = this.nowFn();
    const windowStart = now - 60_000;
    const timestamps = (this.hits.get(bucket) ?? []).filter((t) => t > windowStart);

    if (timestamps.length >= this.maxPerMinute) {
      const oldest = timestamps[0]!;
      const retryAfterMs = Math.max(1_000, oldest + 60_000 - now);
      this.hits.set(bucket, timestamps);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1_000) };
    }

    timestamps.push(now);
    this.hits.set(bucket, timestamps);
    return { allowed: true, remaining: this.maxPerMinute - timestamps.length };
  }
}

/**
 * Bounded concurrency semaphore with fast-fail queue timeout so Cloudflare Workers
 * can trigger their backup API key cleanly instead of hanging.
 */
export class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly queueTimeoutMs: number,
  ) {}

  get stats() {
    return { active: this.active, queued: this.waiters.length, max: this.maxConcurrent };
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return this.createReleaser();
    }

    return await new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.active += 1;
          resolve(this.createReleaser());
        },
        reject: (err: Error) => {
          clearTimeout(waiter.timer);
          reject(err);
        },
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(new Error('Proxy concurrency queue timed out; try again or use fallback API key'));
        }, this.queueTimeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) {
        next.resolve();
      }
    };
  }
}
