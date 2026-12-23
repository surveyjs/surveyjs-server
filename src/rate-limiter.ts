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
    const now = this.now();
    const bucket = this.buckets.get(key) || { tokens: this.requestsPerMinute, at: now };
    bucket.tokens = Math.min(this.requestsPerMinute, bucket.tokens + (now - bucket.at) / MINUTE_MS * this.requestsPerMinute);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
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
}
