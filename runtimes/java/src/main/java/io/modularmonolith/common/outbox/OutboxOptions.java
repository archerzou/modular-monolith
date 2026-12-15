package io.modularmonolith.common.outbox;

/**
 * {@code Outbox__MaxAttempts}: dispatch attempts before a message is parked with its last error.
 * {@code Outbox__RetryDelaySeconds}: wait between attempts.
 * {@code Outbox__RetentionDays}: processed outbox and inbox rows older than this are purged hourly; 0 or less
 * keeps them forever.
 * {@code Outbox__Workers}: outbox workers per module in this process, limited by {@link #effectiveWorkers}.
 */
public record OutboxOptions(int maxAttempts, int retryDelaySeconds, int retentionDays, int workers) {
    public static final int DEFAULT_WORKERS = 4;

    public OutboxOptions {
        maxAttempts = Math.max(1, maxAttempts);
        retryDelaySeconds = Math.max(0, retryDelaySeconds);
        workers = Math.max(1, workers);
    }

    public OutboxOptions(int maxAttempts, int retryDelaySeconds, int retentionDays) {
        this(maxAttempts, retryDelaySeconds, retentionDays, DEFAULT_WORKERS);
    }

    public OutboxOptions(int maxAttempts, int retryDelaySeconds) {
        this(maxAttempts, retryDelaySeconds, 7);
    }

    public static OutboxOptions defaults() {
        return new OutboxOptions(10, 30, 7);
    }

    public OutboxOptions withWorkers(int effectiveWorkers) {
        return new OutboxOptions(maxAttempts, retryDelaySeconds, retentionDays, effectiveWorkers);
    }

    /**
     * A worker keeps its connection for a whole batch while the handlers it waits for need connections of
     * their own, so the workers of all modules together may hold at most half of the pool.
     */
    public static int effectiveWorkers(int configuredWorkers, int poolMax, int moduleCount) {
        int allowed = Math.max(1, poolMax / (2 * Math.max(1, moduleCount)));
        return Math.min(Math.max(1, configuredWorkers), allowed);
    }
}
