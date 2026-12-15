import type { MiddlewareHandler } from "hono";
import type { AppHttpEnv } from "./api-results.js";

interface FixedWindow {
  start: number;
  count: number;
}

/** A fixed-window limit per client IP, used on the anonymous login and register endpoints. */
export function fixedWindowRateLimit(options: {
  permitLimit: number;
  windowSeconds: number;
  clientKey: (c: Parameters<MiddlewareHandler<AppHttpEnv>>[0]) => string;
}): MiddlewareHandler<AppHttpEnv> {
  const windowMs = Math.max(1, options.windowSeconds) * 1000;
  const windows = new Map<string, FixedWindow>();

  return async (c, next) => {
    const now = Date.now();
    const key = options.clientKey(c);
    const current = windows.get(key);
    if (!current || now - current.start >= windowMs) {
      if (windows.size > 10_000) {
        for (const [k, w] of windows) {
          if (now - w.start >= windowMs) windows.delete(k);
        }
      }
      windows.set(key, { start: now, count: 1 });
      await next();
      return undefined;
    }
    if (current.count >= options.permitLimit) {
      const retryAfter = Math.ceil((current.start + windowMs - now) / 1000);
      return c.json(
        {
          type: "https://tools.ietf.org/html/rfc6585#section-4",
          title: "Too many requests",
          status: 429,
          detail: "Too many attempts. Try again later.",
        },
        429,
        { "Retry-After": String(retryAfter), "Content-Type": "application/problem+json; charset=utf-8" },
      );
    }
    current.count += 1;
    await next();
    return undefined;
  };
}
