/**
 * rate-limit.js — Per-host token bucket and concurrency semaphore.
 */

export function hostOf(urlStr, fallback = "unknown") {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return fallback;
  }
}

export function createHostRateLimiter({ ratePerSec = 2, burst = 4 } = {}) {
  const buckets = new Map();

  async function acquire(urlStr) {
    const host = hostOf(urlStr);
    const now = Date.now();
    let b = buckets.get(host);
    if (!b) buckets.set(host, (b = { tokens: burst, last: now }));

    b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * ratePerSec);
    b.last = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { host, waited_ms: 0 };
    }

    const waitMs = Math.ceil(((1 - b.tokens) / ratePerSec) * 1000);
    await new Promise((r) => setTimeout(r, waitMs));
    b.tokens = Math.max(0, b.tokens + (waitMs / 1000) * ratePerSec - 1);
    b.last = Date.now();
    return { host, waited_ms: waitMs };
  }

  return { acquire, snapshot: () => ({ ratePerSec, burst, hosts: buckets.size }), getHost: hostOf };
}

export function createHostGate(limit) {
  const active = new Map();
  const waiters = new Map();
  return async function withHost(host, fn) {
    while ((active.get(host) || 0) >= limit) {
      await new Promise((resolve) => (waiters.get(host) || waiters.set(host, []).get(host)).push(resolve));
    }
    active.set(host, (active.get(host) || 0) + 1);
    try {
      return await fn();
    } finally {
      active.set(host, active.get(host) - 1);
      waiters.get(host)?.shift()?.();
    }
  };
}
