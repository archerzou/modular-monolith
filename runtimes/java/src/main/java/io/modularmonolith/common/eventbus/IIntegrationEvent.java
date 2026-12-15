package io.modularmonolith.common.eventbus;

import java.time.Instant;
import java.util.UUID;

public interface IIntegrationEvent {
    UUID id();

    Instant occurredOnUtc();
}
