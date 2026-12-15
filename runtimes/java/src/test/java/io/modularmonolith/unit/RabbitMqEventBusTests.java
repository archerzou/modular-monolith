package io.modularmonolith.unit;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import com.rabbitmq.client.Channel;
import com.rabbitmq.client.Connection;
import com.rabbitmq.client.ConnectionFactory;
import com.rabbitmq.client.MessageProperties;
import io.modularmonolith.common.eventbus.DeadLetterItem;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.EventBusSnapshot;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IIntegrationEvent;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.eventbus.RabbitMqEventBus;
import io.modularmonolith.common.eventbus.RabbitMqOptions;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.outbox.OutboxSerializer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The RabbitMQ transport against a real broker ({@code APP_TEST_RABBITMQ_URL}; {@code verify.sh} and CI start one).
 * Every run uses its own exchange and queue names, so reruns against the same broker never see old messages.
 */
class RabbitMqEventBusTests {
    private static final String BROKER_URL = System.getenv("APP_TEST_RABBITMQ_URL");

    public record RabbitProbeIntegrationEvent(UUID id, Instant occurredOnUtc, String payload)
            implements IIntegrationEvent {
    }

    private static <T extends IIntegrationEvent> IIntegrationEventHandler<T> handler(Class<T> type, Consumer<T> body) {
        return new IIntegrationEventHandler<>() {
            @Override
            public Class<T> eventType() {
                return type;
            }

            @Override
            public void handle(T event) {
                body.accept(event);
            }
        };
    }

    private static void quietly(Class<?> type, Runnable body) {
        Logger logger = (Logger) org.slf4j.LoggerFactory.getLogger(type);
        Level previous = logger.getLevel();
        logger.setLevel(Level.OFF);
        try {
            body.run();
        } finally {
            logger.setLevel(previous);
        }
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "APP_TEST_RABBITMQ_URL", matches = ".+")
    void deliversRetriesDeadLettersAndRejectsUnreadableMessages() throws Exception {
        String prefix = "java-test-" + UUID.randomUUID().toString().substring(0, 8);
        String exchange = prefix + "-events";
        List<String> delivered = new CopyOnWriteArrayList<>();

        EventBusSubscriptions subscriptions = new EventBusSubscriptions();
        subscriptions.subscribe(RabbitProbeIntegrationEvent.class, prefix + ".ok", "OkHandler",
                handler(RabbitProbeIntegrationEvent.class, event -> delivered.add(event.payload())));
        subscriptions.subscribe(RabbitProbeIntegrationEvent.class, prefix + ".fails", "FailingHandler",
                handler(RabbitProbeIntegrationEvent.class, event -> {
                    throw new IllegalStateException("always fails");
                }));

        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 10));
        RabbitMqEventBus bus = new RabbitMqEventBus(
                new RabbitMqOptions(BROKER_URL, exchange, 4), subscriptions, dispatcher,
                OutboxSerializer.createObjectMapper());
        EventBusDiagnostics diagnostics = new EventBusDiagnostics(bus, subscriptions, dispatcher);
        assertEquals("rabbitmq", bus.transportName());
        RabbitProbeIntegrationEvent early = new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "early");
        assertThrows(IllegalStateException.class, () -> bus.publish(early));

        quietly(SubscriptionDispatcher.class, () -> quietly(RabbitMqEventBus.class, () -> {
            try {
                bus.start();
                bus.start();
                RabbitProbeIntegrationEvent event =
                        new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "order-42");
                bus.publish(event);

                long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
                while ((delivered.isEmpty() || diagnostics.deadLetters().isEmpty()) && System.nanoTime() < deadline) {
                    Thread.sleep(50);
                }
                assertEquals(List.of("order-42"), delivered);
                assertTrue(diagnostics.waitForIdle(Duration.ofSeconds(10)));

                EventBusSnapshot snapshot = diagnostics.snapshot();
                assertEquals("rabbitmq", snapshot.transport());
                assertEquals(1L, snapshot.totalPublished());
                assertEquals(1L, snapshot.totalDelivered());
                assertEquals(1L, snapshot.totalRetried());
                assertEquals(1L, snapshot.totalDeadLettered());
                List<DeadLetterItem> deadLetters = diagnostics.deadLetters();
                assertEquals(1, deadLetters.size());
                assertEquals(prefix + ".fails", deadLetters.getFirst().subscriptionName());

                // The failed delivery is rejected into the broker's dead-letter queue as well.
                ConnectionFactory factory = new ConnectionFactory();
                factory.setUri(BROKER_URL);
                if (factory.getVirtualHost().isEmpty()) {
                    factory.setVirtualHost("/");
                }
                try (Connection connection = factory.newConnection("rabbitmq-event-bus-test");
                        Channel channel = connection.createChannel()) {
                    awaitMessageCount(channel, prefix + ".fails.dead-letter", 1);

                    // An unreadable body never reaches the handler: it goes straight to the dead-letter queue.
                    String topic = EventBusSubscriptions.buildTopicName(RabbitProbeIntegrationEvent.class);
                    channel.basicPublish(exchange, topic, MessageProperties.PERSISTENT_BASIC,
                            "{not json".getBytes(StandardCharsets.UTF_8));
                    awaitMessageCount(channel, prefix + ".ok.dead-letter", 1);
                    assertEquals(List.of("order-42"), delivered);

                    assertEquals(0, bus.pendingCount(prefix + ".ok"));
                    assertEquals(0, bus.pendingCount(prefix + ".missing-queue"));

                    channel.queueDelete(prefix + ".ok");
                    channel.queueDelete(prefix + ".ok.dead-letter");
                    channel.queueDelete(prefix + ".fails");
                    channel.queueDelete(prefix + ".fails.dead-letter");
                    channel.exchangeDelete(exchange);
                    channel.exchangeDelete(exchange + ".dead-letter");
                }
            } catch (Exception ex) {
                throw new IllegalStateException(ex);
            } finally {
                bus.close();
                bus.close();
            }
        }));

        assertThrows(IllegalStateException.class, () -> bus.publish(early));
        assertEquals(0, bus.pendingCount(prefix + ".ok"));
        bus.start();
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "APP_TEST_RABBITMQ_URL", matches = ".+")
    void oneQueueIsConsumedConcurrentlyUpToThePrefetchAndEveryDeliveryIsSettledOnItsOwn() throws Exception {
        int concurrency = 4;
        int messages = 2 * concurrency;
        String prefix = "java-test-" + UUID.randomUUID().toString().substring(0, 8);
        String exchange = prefix + "-events";
        String queue = prefix + ".parallel";
        List<String> handled = new CopyOnWriteArrayList<>();
        CountDownLatch prefetchInFlight = new CountDownLatch(concurrency);
        CountDownLatch release = new CountDownLatch(1);

        EventBusSubscriptions subscriptions = new EventBusSubscriptions();
        subscriptions.subscribe(RabbitProbeIntegrationEvent.class, queue, "ParallelHandler",
                handler(RabbitProbeIntegrationEvent.class, event -> {
                    prefetchInFlight.countDown();
                    try {
                        if (!release.await(30, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("The test never released this delivery.");
                        }
                    } catch (InterruptedException ex) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(ex);
                    }
                    if (event.payload().equals("poison")) {
                        throw new IllegalStateException("always fails");
                    }
                    handled.add(event.payload());
                }));

        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 1, concurrency));
        RabbitMqEventBus bus = new RabbitMqEventBus(
                new RabbitMqOptions(BROKER_URL, exchange, concurrency), subscriptions, dispatcher,
                OutboxSerializer.createObjectMapper());
        EventBusDiagnostics diagnostics = new EventBusDiagnostics(bus, subscriptions, dispatcher);

        quietly(SubscriptionDispatcher.class, () -> {
            try (ExecutorService publishers = Executors.newVirtualThreadPerTaskExecutor()) {
                bus.start();
                // Concurrent publishers: each one waits for the broker's confirm of its own message.
                List<Future<?>> published = new ArrayList<>();
                for (int i = 0; i < messages; i++) {
                    String payload = i == 0 ? "poison" : "message-" + i;
                    published.add(publishers.submit(() -> bus.publish(
                            new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), payload))));
                }
                for (Future<?> confirmed : published) {
                    confirmed.get(15, TimeUnit.SECONDS);
                }

                // The broker hands out exactly the prefetch, and all of those are handled at the same time.
                assertTrue(prefetchInFlight.await(15, TimeUnit.SECONDS));
                assertEquals(concurrency, dispatcher.inFlight());
                assertEquals(messages - concurrency, bus.pendingCount(queue));
                assertTrue(handled.isEmpty());

                release.countDown();
                long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
                while ((handled.size() < messages - 1 || diagnostics.deadLetters().isEmpty())
                        && System.nanoTime() < deadline) {
                    Thread.sleep(50);
                }
                assertEquals(messages - 1, handled.size());
                assertEquals(messages - 1, handled.stream().distinct().count());
                assertTrue(diagnostics.waitForIdle(Duration.ofSeconds(10)));
                assertEquals(messages - 1L, diagnostics.snapshot().totalDelivered());
                assertEquals(1L, diagnostics.snapshot().totalDeadLettered());
            } catch (Exception ex) {
                throw new IllegalStateException(ex);
            } finally {
                bus.close();
            }
        });

        // Closing returns unacked messages to the queue, so an empty queue means every delivery was acked,
        // and only the failed one was rejected into the dead-letter queue.
        ConnectionFactory factory = new ConnectionFactory();
        factory.setUri(BROKER_URL);
        if (factory.getVirtualHost().isEmpty()) {
            factory.setVirtualHost("/");
        }
        try (Connection connection = factory.newConnection("rabbitmq-event-bus-test");
                Channel channel = connection.createChannel()) {
            awaitMessageCount(channel, queue + ".dead-letter", 1);
            assertEquals(0, channel.messageCount(queue));
            channel.queueDelete(queue);
            channel.queueDelete(queue + ".dead-letter");
            channel.exchangeDelete(exchange);
            channel.exchangeDelete(exchange + ".dead-letter");
        }
    }

    @Test
    @EnabledIfEnvironmentVariable(named = "APP_TEST_RABBITMQ_URL", matches = ".+")
    void failedPublishDropsItsChannelSoTheNextPublishStartsClean() throws Exception {
        String prefix = "java-test-" + UUID.randomUUID().toString().substring(0, 8);
        String exchange = prefix + "-events";
        String queue = prefix + ".publish";
        List<String> delivered = new CopyOnWriteArrayList<>();
        EventBusSubscriptions subscriptions = new EventBusSubscriptions();
        subscriptions.subscribe(RabbitProbeIntegrationEvent.class, queue, "PublishHandler",
                handler(RabbitProbeIntegrationEvent.class, event -> delivered.add(event.payload())));
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 1, 1));
        RabbitMqEventBus bus = new RabbitMqEventBus(
                new RabbitMqOptions(BROKER_URL, exchange, 1), subscriptions, dispatcher,
                OutboxSerializer.createObjectMapper());

        ConnectionFactory factory = new ConnectionFactory();
        factory.setUri(BROKER_URL);
        if (factory.getVirtualHost().isEmpty()) {
            factory.setVirtualHost("/");
        }
        try (Connection connection = factory.newConnection("rabbitmq-event-bus-test");
                Channel channel = connection.createChannel()) {
            bus.start();
            bus.publish(new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "before"));

            // Publishing to a missing exchange makes the broker close the publisher's channel.
            channel.exchangeDelete(exchange);
            assertThrows(RuntimeException.class,
                    () -> bus.publish(new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "lost")));

            channel.exchangeDeclare(exchange, "topic", true);
            channel.queueBind(queue, exchange, EventBusSubscriptions.buildTopicName(RabbitProbeIntegrationEvent.class));
            bus.publish(new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "after"));

            long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
            while (delivered.size() < 2 && System.nanoTime() < deadline) {
                Thread.sleep(50);
            }
            assertEquals(List.of("before", "after"), delivered);

            bus.close();
            channel.queueDelete(queue);
            channel.queueDelete(queue + ".dead-letter");
            channel.exchangeDelete(exchange);
            channel.exchangeDelete(exchange + ".dead-letter");
        } finally {
            bus.close();
        }
    }

    @Test
    void unreachableBrokerKeepsRetryingInTheBackgroundUntilClosed() {
        EventBusSubscriptions subscriptions = new EventBusSubscriptions();
        subscriptions.subscribe(RabbitProbeIntegrationEvent.class, "offline.probe", "OfflineHandler",
                handler(RabbitProbeIntegrationEvent.class, event -> { }));
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 10));
        RabbitMqEventBus bus = new RabbitMqEventBus(
                new RabbitMqOptions("amqp://guest:guest@127.0.0.1:1", "offline-events", 1), subscriptions, dispatcher,
                OutboxSerializer.createObjectMapper());
        quietly(RabbitMqEventBus.class, () -> {
            bus.start();
            assertEquals(0, bus.pendingCount("offline.probe"));
            bus.close();
        });
        assertThrows(IllegalStateException.class,
                () -> bus.publish(new RabbitProbeIntegrationEvent(UUID.randomUUID(), Instant.now(), "late")));
    }

    @Test
    void optionsFallBackToTheDefaults() {
        RabbitMqOptions defaults = RabbitMqOptions.defaults();
        assertEquals("amqp://guest:guest@localhost:5672/", defaults.connectionString());
        assertEquals("integration-events", defaults.exchange());
        assertEquals(4, defaults.consumerConcurrency());
        RabbitMqOptions trimmed = new RabbitMqOptions(" amqp://broker:5672/ ", " events ", 0);
        assertEquals("amqp://broker:5672/", trimmed.connectionString());
        assertEquals("events", trimmed.exchange());
        assertEquals(1, trimmed.consumerConcurrency());
    }

    private static void awaitMessageCount(Channel channel, String queue, long expected) throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        long count = channel.messageCount(queue);
        while (count < expected && System.nanoTime() < deadline) {
            Thread.sleep(50);
            count = channel.messageCount(queue);
        }
        assertEquals(expected, count, "messages in " + queue);
    }
}
