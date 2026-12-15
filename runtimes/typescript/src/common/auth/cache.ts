
interface CacheEntry {
  readonly value: unknown;
  readonly expiresAtMs: number;
}

export class InMemoryCacheService {
  private readonly store = new Map<string, CacheEntry>();

  public get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() >= entry.expiresAtMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  public set<T>(key: string, value: T, ttlMs: number): void {
    this.store.set(key, {
      value,
      expiresAtMs: Date.now() + Math.max(1, ttlMs),
    });
  }

  public remove(key: string): void {
    this.store.delete(key);
  }
}

