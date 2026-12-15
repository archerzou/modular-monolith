package io.modularmonolith.common.domain;

import java.time.Instant;
import java.util.UUID;

public interface IDomainEvent {
    UUID id();

    Instant occurredOnUtc();
}
