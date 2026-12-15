package io.modularmonolith.common.eventbus;

import io.modularmonolith.common.eventbus.EventBusSubscriptions.Subscription;
import java.time.Duration;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;

/** Read model over the dispatcher and the selected transport, for the system endpoints and tests. */
public final class EventBusDiagnostics {
    private final IEventBus eventBus;
    private final EventBusSubscriptions subscriptions;
    private final SubscriptionDispatcher dispatcher;

    public EventBusDiagnostics(IEventBus eventBus, EventBusSubscriptions subscriptions, SubscriptionDispatcher dispatcher) {
        this.eventBus = eventBus;
        this.subscriptions = subscriptions;
        this.dispatcher = dispatcher;
    }

    public String transportName() {
        return eventBus.transportName();
    }

    public EventBusSnapshot snapshot() {
        List<TopicSubscriptionTelemetry> rows = subscriptions.all().stream()
                .map(s -> new TopicSubscriptionTelemetry(
                        s.topicName(),
                        s.eventType().getSimpleName(),
                        s.name(),
                        s.handlerTypeName(),
                        eventBus.pendingCount(s.name()),
                        s.delivered(),
                        s.retried(),
                        s.deadLettered()))
                .sorted(Comparator.comparing(TopicSubscriptionTelemetry::topicName)
                        .thenComparing(TopicSubscriptionTelemetry::subscriptionName))
                .toList();
        return new EventBusSnapshot(
                eventBus.transportName(),
                dispatcher.published(),
                rows.stream().mapToLong(TopicSubscriptionTelemetry::deliveredCount).sum(),
                rows.stream().mapToLong(TopicSubscriptionTelemetry::retriedCount).sum(),
                rows.stream().mapToLong(TopicSubscriptionTelemetry::deadLetteredCount).sum(),
                dispatcher.inFlight(),
                rows);
    }

    public List<DeadLetterItem> deadLetters() {
        return dispatcher.deadLetters();
    }

    public boolean replayDeadLetter(UUID deadLetterId) {
        return dispatcher.replay(deadLetterId, eventBus.transportName());
    }

    public boolean waitForIdle(Duration timeout) {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (isIdle()) {
                sleep(20);
                if (isIdle()) {
                    return true;
                }
            }
            sleep(15);
        }
        return false;
    }

    private boolean isIdle() {
        if (dispatcher.inFlight() > 0) {
            return false;
        }
        for (Subscription s : subscriptions.all()) {
            if (eventBus.pendingCount(s.name()) > 0) {
                return false;
            }
        }
        return true;
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        }
    }
}
