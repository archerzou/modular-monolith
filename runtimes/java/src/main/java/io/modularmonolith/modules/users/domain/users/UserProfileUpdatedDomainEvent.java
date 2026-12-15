package io.modularmonolith.modules.users.domain.users;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.domain.Uuids;
import java.time.Instant;
import java.util.UUID;

public record UserProfileUpdatedDomainEvent(
        UUID id,
        Instant occurredOnUtc,
        UUID userId,
        String email,
        String firstName,
        String lastName) implements IDomainEvent {

    public UserProfileUpdatedDomainEvent(
            UUID userId, String email, String firstName, String lastName, Instant occurredOnUtc) {
        this(Uuids.newUuid(), occurredOnUtc, userId, email, firstName, lastName);
    }
}
