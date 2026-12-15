package io.modularmonolith.common.eventbus;

import java.util.List;

/** Anonymous-safe view of the bus: counters and subscriptions, no error text or dead letters. */
public record EventBusSnapshot(
        String transport,
        long totalPublished,
        long totalDelivered,
        long totalRetried,
        long totalDeadLettered,
        int activeInFlight,
        List<TopicSubscriptionTelemetry> subscriptions) {
}
