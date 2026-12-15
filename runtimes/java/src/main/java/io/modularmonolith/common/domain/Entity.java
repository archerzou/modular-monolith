package io.modularmonolith.common.domain;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public abstract class Entity {
    private final List<IDomainEvent> domainEvents = new ArrayList<>();

    protected Entity() {
    }

    public final List<IDomainEvent> domainEvents() {
        return Collections.unmodifiableList(domainEvents);
    }

    public final void clearDomainEvents() {
        domainEvents.clear();
    }

    protected final void raise(IDomainEvent domainEvent) {
        domainEvents.add(domainEvent);
    }
}
