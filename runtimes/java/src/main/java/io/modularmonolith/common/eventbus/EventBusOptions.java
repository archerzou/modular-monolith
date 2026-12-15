package io.modularmonolith.common.eventbus;

/**
 * {@code EventBus__ChannelCapacity}, {@code EventBus__MaxDeliveryAttempts}, {@code EventBus__InitialRetryDelayMs}
 * and {@code EventBus__ConsumerConcurrency}: how many deliveries of one subscription are handled at the same
 * time (the RabbitMQ prefetch on that transport).
 */
public record EventBusOptions(
        int channelCapacity,
        int maxDeliveryAttempts,
        int initialRetryDelayMs,
        int consumerConcurrency) {
    public static final int DEFAULT_CONSUMER_CONCURRENCY = 4;

    public EventBusOptions {
        channelCapacity = Math.max(16, channelCapacity);
        maxDeliveryAttempts = Math.max(1, maxDeliveryAttempts);
        initialRetryDelayMs = Math.max(1, initialRetryDelayMs);
        consumerConcurrency = Math.max(1, consumerConcurrency);
    }

    public EventBusOptions(int channelCapacity, int maxDeliveryAttempts, int initialRetryDelayMs) {
        this(channelCapacity, maxDeliveryAttempts, initialRetryDelayMs, DEFAULT_CONSUMER_CONCURRENCY);
    }

    public static EventBusOptions defaults() {
        return new EventBusOptions(1024, 3, 75);
    }
}
