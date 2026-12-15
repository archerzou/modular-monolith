package io.modularmonolith.common.auth;

import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/** Process-local cache with per-entry expiry (permission lookups). */
public final class InMemoryCache {
    private record CacheEntry(Object value, long expiresAtNanos) {
    }

    private final ConcurrentHashMap<String, CacheEntry> store = new ConcurrentHashMap<>();

    public <T> Optional<T> get(String key, Class<T> type) {
        CacheEntry entry = store.get(key);
        if (entry == null) {
            return Optional.empty();
        }
        if (System.nanoTime() > entry.expiresAtNanos()) {
            store.remove(key, entry);
            return Optional.empty();
        }
        if (type.isInstance(entry.value())) {
            return Optional.of(type.cast(entry.value()));
        }
        return Optional.empty();
    }

    public <T> void set(String key, T value, Duration ttl) {
        long expires = System.nanoTime() + ttl.toNanos();
        store.put(key, new CacheEntry(value, expires));
    }

    public void remove(String key) {
        store.remove(key);
    }
}
