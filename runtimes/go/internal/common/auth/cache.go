package auth

import (
	"sync"
	"time"
)

type cacheEntry struct {
	val       any
	expiresAt time.Time
}

// Cache is a thread-safe in-memory TTL cache (used for 1-minute RBAC permission caching).
type Cache struct {
	mu    sync.RWMutex
	items map[string]cacheEntry
}

func NewCache() *Cache {
	return &Cache{items: make(map[string]cacheEntry)}
}

func (c *Cache) Get(key string) (any, bool) {
	c.mu.RLock()
	entry, ok := c.items[key]
	c.mu.RUnlock()
	if !ok {
		return nil, false
	}
	if time.Now().UTC().After(entry.expiresAt) {
		c.Remove(key)
		return nil, false
	}
	return entry.val, true
}

func (c *Cache) Set(key string, val any, ttl time.Duration) {
	c.mu.Lock()
	c.items[key] = cacheEntry{
		val:       val,
		expiresAt: time.Now().UTC().Add(ttl),
	}
	c.mu.Unlock()
}

func (c *Cache) Remove(key string) {
	c.mu.Lock()
	delete(c.items, key)
	c.mu.Unlock()
}
