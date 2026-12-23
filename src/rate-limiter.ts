const MINUTE_MS = 60_000;

interface IBucket {
  tokens: number;
  at: number;
}

/** Limits the number of requests per minute for each key, for example, a client address. Keeps the state in memory. */
export class RateLimiter {
  private buckets = new Map<string, IBucket>();

  constructor(private requestsPerMinute: number, private now: () => number = () => Date.now()) { }

  public get size(): number {
    return this.buckets.size;
  }

  /** A token bucket: a key can spend its whole limit at once, then the limit is refilled continuously. */
  public allow(key: string): boolean {
    const bucket = { tokens: this.getTokens(key), at: this.now() };
    const isAllowed = bucket.tokens >= 1;
    if (isAllowed) bucket.tokens--;
    this.buckets.set(key, bucket);
    return isAllowed;
  }

  /** The time until the next request of a key is allowed. */
  public retryAfterSec(key: string): number {
    const missing = Math.max(0, 1 - this.getTokens(key));
    return Math.ceil(missing / this.requestsPerMinute * MINUTE_MS / 1000);
  }

  /** Forgets the keys whose limit is refilled. Call it periodically. */
  public sweep(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.at >= MINUTE_MS) {
        this.buckets.delete(key);
      }
    }
  }

  private getTokens(key: string): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return this.requestsPerMinute;
    return Math.min(this.requestsPerMinute, bucket.tokens + (this.now() - bucket.at) / MINUTE_MS * this.requestsPerMinute);
  }
}
