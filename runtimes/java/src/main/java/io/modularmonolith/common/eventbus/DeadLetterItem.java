package io.modularmonolith.common.eventbus;

import java.time.Instant;
import java.util.UUID;

public record DeadLetterItem(
        UUID id,
        UUID eventId,
        String topicName,
        String subscriptionName,
        String errorMessage,
        int attempts,
        Instant failedAtUtc) {
}
