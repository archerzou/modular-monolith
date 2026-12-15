package io.modularmonolith.modules.users.contracts;

import io.modularmonolith.common.eventbus.IIntegrationEvent;
import java.time.Instant;
import java.util.UUID;

public record UserRegisteredIntegrationEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID userId,
        String email,
        String firstName,
        String lastName) implements IIntegrationEvent {
}
