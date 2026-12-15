package io.modularmonolith.common.eventbus;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;

/** Every subscription, registered by the modules at startup and frozen when the bus starts. */
public final class EventBusSubscriptions {
    /** One named subscriber of one topic, with its delivery counters. */
    public static final class Subscription {
        private final Class<? extends IIntegrationEvent> eventType;
        private final String topicName;
        private final String name;
        private final String handlerTypeName;
        private final IIntegrationEventHandler<?> handler;
        private final AtomicLong delivered = new AtomicLong();
        private final AtomicLong retried = new AtomicLong();
        private final AtomicLong deadLettered = new AtomicLong();

        Subscription(
                Class<? extends IIntegrationEvent> eventType,
                String name,
                String handlerTypeName,
                IIntegrationEventHandler<?> handler) {
            this.eventType = eventType;
            this.topicName = buildTopicName(eventType);
            this.name = name;
            this.handlerTypeName = handlerTypeName;
            this.handler = handler;
        }

        public Class<? extends IIntegrationEvent> eventType() {
            return eventType;
        }

        public String topicName() {
            return topicName;
        }

        public String name() {
            return name;
        }

        public String handlerTypeName() {
            return handlerTypeName;
        }

        public IIntegrationEventHandler<?> handler() {
            return handler;
        }

        public long delivered() {
            return delivered.get();
        }

        public long retried() {
            return retried.get();
        }

        public long deadLettered() {
            return deadLettered.get();
        }

        void recordDelivered() {
            delivered.incrementAndGet();
        }

        void recordRetry() {
            retried.incrementAndGet();
        }

        void recordDeadLetter() {
            deadLettered.incrementAndGet();
        }
    }

    private final List<Subscription> subscriptions = new ArrayList<>();
    private volatile List<Subscription> frozen;
    private volatile Map<String, List<Subscription>> byTopic = Map.of();

    public synchronized <E extends IIntegrationEvent> void subscribe(
            Class<E> eventType,
            String subscriptionName,
            String handlerTypeName,
            IIntegrationEventHandler<E> handler) {
        Objects.requireNonNull(eventType, "eventType");
        Objects.requireNonNull(handler, "handler");
        if (subscriptionName == null || subscriptionName.isBlank()) {
            throw new IllegalArgumentException("subscriptionName must not be blank.");
        }
        if (frozen != null) {
            throw new IllegalStateException(
                    "Cannot subscribe '" + subscriptionName + "' after the event bus has started.");
        }
        if (subscriptions.stream().anyMatch(s -> s.name().equalsIgnoreCase(subscriptionName))) {
            throw new IllegalStateException("Subscription '" + subscriptionName + "' is registered twice.");
        }
        subscriptions.add(new Subscription(eventType, subscriptionName, handlerTypeName, handler));
    }

    /** Stops further subscriptions; called by the transport when it starts. */
    public synchronized List<Subscription> freeze() {
        if (frozen == null) {
            frozen = List.copyOf(subscriptions);
            byTopic = frozen.stream().collect(Collectors.groupingBy(Subscription::topicName,
                    Collectors.collectingAndThen(Collectors.toList(), List::copyOf)));
        }
        return frozen;
    }

    public List<Subscription> all() {
        List<Subscription> current = frozen;
        if (current != null) {
            return current;
        }
        synchronized (this) {
            return List.copyOf(subscriptions);
        }
    }

    public List<Subscription> forTopic(String topicName) {
        freeze();
        return byTopic.getOrDefault(topicName, List.of());
    }

    public Subscription byName(String subscriptionName) {
        return all().stream().filter(s -> s.name().equals(subscriptionName)).findFirst().orElse(null);
    }

    public static String buildTopicName(Class<?> eventType) {
        return buildTopicName(eventType.getSimpleName());
    }

    public static String buildTopicName(String rawName) {
        String suffix = "IntegrationEvent";
        String baseName = rawName;
        if (baseName.endsWith(suffix) && baseName.length() > suffix.length()) {
            baseName = baseName.substring(0, baseName.length() - suffix.length());
        }
        StringBuilder sb = new StringBuilder(baseName.length() + 8);
        for (int i = 0; i < baseName.length(); i++) {
            char ch = baseName.charAt(i);
            if (i > 0 && Character.isUpperCase(ch)) {
                sb.append('-');
            }
            sb.append(Character.toLowerCase(ch));
        }
        return sb.toString();
    }
}
