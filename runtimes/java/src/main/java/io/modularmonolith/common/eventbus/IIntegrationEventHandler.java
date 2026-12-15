package io.modularmonolith.common.eventbus;

public interface IIntegrationEventHandler<E extends IIntegrationEvent> {
    Class<E> eventType();

    void handle(E integrationEvent);

    default void handleRaw(IIntegrationEvent integrationEvent) {
        handle(eventType().cast(integrationEvent));
    }
}
