package io.modularmonolith.common.eventbus;

/**
 * {@code EventBus__RabbitMq__*}: broker URI and topic exchange name. {@code consumerConcurrency} is
 * {@code EventBus__ConsumerConcurrency}: the prefetch of every subscription queue and how many of its
 * deliveries are handled at the same time.
 */
public record RabbitMqOptions(String connectionString, String exchange, int consumerConcurrency) {
    public RabbitMqOptions {
        connectionString = connectionString == null || connectionString.isBlank()
                ? "amqp://guest:guest@localhost:5672/"
                : connectionString.trim();
        exchange = exchange == null || exchange.isBlank() ? "integration-events" : exchange.trim();
        consumerConcurrency = Math.max(1, consumerConcurrency);
    }

    public static RabbitMqOptions defaults() {
        return new RabbitMqOptions(null, null, EventBusOptions.DEFAULT_CONSUMER_CONCURRENCY);
    }
}
