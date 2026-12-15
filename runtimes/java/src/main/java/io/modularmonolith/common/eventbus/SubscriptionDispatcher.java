package io.modularmonolith.common.eventbus;

import io.modularmonolith.common.domain.Uuids;
import io.modularmonolith.common.eventbus.EventBusSubscriptions.Subscription;
import io.modularmonolith.common.telemetry.Metrics;
import io.modularmonolith.common.telemetry.TraceContext;
import java.time.Instant;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Runs one subscription's handler for one event, shared by every transport: retries with exponential
 * backoff, consumer spans, delivery counters and the dead-letter list.
 */
public final class SubscriptionDispatcher {
    private static final Logger LOG = LoggerFactory.getLogger(SubscriptionDispatcher.class);

    private record DeadLetterKey(UUID eventId, String subscription) {
    }

    private record StoredDeadLetter(DeadLetterItem item, Subscription subscription, IIntegrationEvent event) {
    }

    private final EventBusOptions options;
    private final Map<DeadLetterKey, StoredDeadLetter> deadLetters = new ConcurrentHashMap<>();
    private final AtomicInteger inFlight = new AtomicInteger();
    private final AtomicLong published = new AtomicLong();

    public SubscriptionDispatcher(EventBusOptions options) {
        this.options = options;
    }

    public int inFlight() {
        return inFlight.get();
    }

    public long published() {
        return published.get();
    }

    /** Counts a publish for the architecture endpoint and the eventbus.published metric. */
    public void recordPublished(String topic) {
        published.incrementAndGet();
        Metrics.global().add(Metrics.EVENT_BUS_PUBLISHED, 1, Map.of("topic", topic));
    }

    private static void count(String name, Subscription subscription) {
        Metrics.global().add(name, 1, Map.of("topic", subscription.topicName(), "subscription", subscription.name()));
    }

    public List<DeadLetterItem> deadLetters() {
        return deadLetters.values().stream()
                .map(StoredDeadLetter::item)
                .sorted(Comparator.comparing(DeadLetterItem::failedAtUtc).reversed())
                .toList();
    }

    /** Returns {@code true} once the handler succeeds, {@code false} after the last attempt is dead-lettered. */
    public boolean deliver(Subscription subscription, IIntegrationEvent event, String traceParent, String transport) {
        inFlight.incrementAndGet();
        try {
            return deliverWithRetry(subscription, event, traceParent, transport);
        } finally {
            inFlight.decrementAndGet();
        }
    }

    /** Runs a dead letter's handler again. {@code false} when no dead letter has that id. */
    public boolean replay(UUID deadLetterId, String transport) {
        StoredDeadLetter stored = deadLetters.values().stream()
                .filter(d -> d.item().id().equals(deadLetterId))
                .findFirst()
                .orElse(null);
        if (stored == null) {
            return false;
        }
        deliver(stored.subscription(), stored.event(), null, transport);
        return true;
    }

    private boolean deliverWithRetry(
            Subscription subscription, IIntegrationEvent event, String traceParent, String transport) {
        int maxAttempts = Math.max(1, options.maxDeliveryAttempts());
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            Map<String, String> attrs = Map.of(
                    "messaging.system", transport,
                    "messaging.destination.name", subscription.topicName(),
                    "messaging.consumer.group.name", subscription.name(),
                    "messaging.message.id", event.id().toString(),
                    "messaging.delivery.attempt", Integer.toString(attempt));
            try (TraceContext.SpanScope span = TraceContext.startSpan(
                    "process " + subscription.name(), TraceContext.SpanKind.CONSUMER, traceParent, attrs)) {
                try {
                    subscription.handler().handleRaw(event);
                    deadLetters.remove(new DeadLetterKey(event.id(), subscription.name()));
                    subscription.recordDelivered();
                    count(Metrics.EVENT_BUS_DELIVERED, subscription);
                    return true;
                } catch (RuntimeException ex) {
                    span.recordError(ex);
                    if (attempt >= maxAttempts) {
                        LOG.error("Subscription {} exhausted {} attempts for event {}; dead-lettered.",
                                subscription.name(), maxAttempts, event.id(), ex);
                        recordDeadLetter(subscription, event, attempt, ex);
                        subscription.recordDeadLetter();
                        count(Metrics.EVENT_BUS_DEAD_LETTERED, subscription);
                        return false;
                    }
                    long backoffMs = (long) options.initialRetryDelayMs() * (1L << (attempt - 1));
                    LOG.warn("Subscription {} failed event {} on attempt {}/{}; retrying in {}ms.",
                            subscription.name(), event.id(), attempt, maxAttempts, backoffMs, ex);
                    subscription.recordRetry();
                    count(Metrics.EVENT_BUS_RETRIED, subscription);
                    try {
                        Thread.sleep(backoffMs);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                }
            }
        }
        return false;
    }

    private void recordDeadLetter(Subscription subscription, IIntegrationEvent event, int attempts, Exception ex) {
        String message = ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName();
        // A redelivery that fails again keeps the existing id, so it stays stable for replay.
        deadLetters.compute(new DeadLetterKey(event.id(), subscription.name()), (key, existing) -> {
            UUID id = existing != null ? existing.item().id() : Uuids.newUuid();
            DeadLetterItem item = new DeadLetterItem(
                    id, event.id(), subscription.topicName(), subscription.name(), message, attempts, Instant.now());
            return new StoredDeadLetter(item, subscription, event);
        });
    }
}
