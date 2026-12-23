import { describe, test, expect } from "vitest";
import { RateLimiter } from "../src/rate-limiter";

function limiterAt(requestsPerMinute: number) {
  const clock = { now: 0 };
  return { limiter: new RateLimiter(requestsPerMinute, () => clock.now), clock };
}

describe("RateLimiter", () => {
  test("a key gets requestsPerMinute requests, refilled continuously", () => {
    const { limiter, clock } = limiterAt(3);
    expect([1, 2, 3, 4].map(() => limiter.allow("ip1"))).toEqual([true, true, true, false]);
    clock.now += 20_000;
    expect(limiter.allow("ip1")).toBe(true);
    expect(limiter.allow("ip1")).toBe(false);
  });

  test("keys don't share a limit", () => {
    const { limiter } = limiterAt(1);
    expect(limiter.allow("ip1")).toBe(true);
    expect(limiter.allow("ip1")).toBe(false);
    expect(limiter.allow("ip2")).toBe(true);
  });

  test("unused requests don't add up above the limit", () => {
    const { limiter, clock } = limiterAt(2);
    limiter.allow("ip1");
    clock.now += 10 * 60_000;
    expect([1, 2, 3].map(() => limiter.allow("ip1"))).toEqual([true, true, false]);
  });

  test("retryAfterSec is the time until the next allowed request, in whole seconds", () => {
    const { limiter, clock } = limiterAt(4);
    expect(limiter.retryAfterSec("ip1")).toBe(0);
    for (let i = 0; i < 4; i++) limiter.allow("ip1");
    expect(limiter.retryAfterSec("ip1")).toBe(15);
    clock.now += 14_500;
    expect(limiter.retryAfterSec("ip1")).toBe(1);
    expect(limiter.allow("ip1")).toBe(false);
    clock.now += 500;
    expect(limiter.retryAfterSec("ip1")).toBe(0);
    expect(limiter.allow("ip1")).toBe(true);
  });

  test("sweep forgets idle keys only", () => {
    const { limiter, clock } = limiterAt(1);
    limiter.allow("idle");
    clock.now += 50_000;
    limiter.allow("active");
    clock.now += 20_000;
    limiter.sweep();
    expect(limiter.size).toBe(1);
    expect(limiter.allow("active")).toBe(false);
  });
});
