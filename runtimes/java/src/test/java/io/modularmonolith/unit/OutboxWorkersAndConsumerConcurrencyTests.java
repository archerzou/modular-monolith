package io.modularmonolith.unit;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import com.zaxxer.hikari.HikariDataSource;
import io.modularmonolith.api.CommonInfrastructureConfiguration;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.EventBusSnapshot;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IIntegrationEvent;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.eventbus.InMemoryEventBus;
import io.modularmonolith.common.eventbus.RabbitMqOptions;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** {@code Outbox__Workers} with its pool guard and {@code EventBus__ConsumerConcurrency} on the in-memory bus. */
class OutboxWorkersAndConsumerConcurrencyTests {
    private static final Instant NOW = Instant.parse("2026-12-03T12:00:00Z");
    private static final String TEST_SECRET =
            "unit-test-secret-key-at-least-64-bytes-long-for-hs512-signing!!!!";

    public record ParallelProbeIntegrationEvent(UUID id, Instant occurredOnUtc, String payload)
            implements IIntegrationEvent {
    }

    private static AppEnvironmentConfig config(Map<String, String> settings) {
        Map<String, String> env = new LinkedHashMap<>(settings);
        env.put("Jwt__SecretKey", TEST_SECRET);
        return new AppEnvironmentConfig(env);
    }

    private static void await(CountDownLatch latch) {
        try {
            if (!latch.await(10, TimeUnit.SECONDS)) {
                throw new IllegalStateException("Timed out waiting for the test to release this delivery.");
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(ex);
        }
    }

    @Test
    void poolGuardLimitsOutboxWorkersToHalfThePoolAcrossAllModules() {
        assertEquals(4, OutboxOptions.effectiveWorkers(4, 64, 5));
        assertEquals(6, OutboxOptions.effectiveWorkers(8, 64, 5));
        assertEquals(6, OutboxOptions.effectiveWorkers(6, 64, 5));
        assertEquals(2, OutboxOptions.effectiveWorkers(4, 20, 5));
        assertEquals(1, OutboxOptions.effectiveWorkers(4, 10, 5));
        assertEquals(1, OutboxOptions.effectiveWorkers(4, 0, 5));
        assertEquals(1, OutboxOptions.effectiveWorkers(1, 64, 5));
        assertEquals(1, OutboxOptions.effectiveWorkers(0, 64, 5));
        assertEquals(1, OutboxOptions.effectiveWorkers(-3, 64, 5));
        assertEquals(3, OutboxOptions.effectiveWorkers(4, 64, 10));
        assertEquals(4, OutboxOptions.effectiveWorkers(4, 8, 0));
    }

    @Test
    void workersAndConsumerConcurrencyDefaultToFourAndNeverGoBelowOne() {
        assertEquals(4, OutboxOptions.defaults().workers());
        assertEquals(4, new OutboxOptions(10, 30).workers());
        assertEquals(1, new OutboxOptions(10, 30, 7, 0).workers());
        assertEquals(2, OutboxOptions.defaults().withWorkers(2).workers());
        assertEquals(4, EventBusOptions.defaults().consumerConcurrency());
        assertEquals(1, new EventBusOptions(64, 2, 10, -1).consumerConcurrency());

        AppEnvironmentConfig defaults = config(Map.of());
        assertEquals(4, defaults.outboxOptions().workers());
        assertEquals(4, defaults.eventBusOptions().consumerConcurrency());
        assertEquals(4, defaults.rabbitMqOptions().consumerConcurrency());

        AppEnvironmentConfig configured = config(Map.of("Outbox__Workers", "6", "EventBus__ConsumerConcurrency", "8"));
        assertEquals(6, configured.outboxOptions().workers());
        assertEquals(8, configured.eventBusOptions().consumerConcurrency());
        assertEquals(8, configured.rabbitMqOptions().consumerConcurrency());

        AppEnvironmentConfig belowOne = config(Map.of("Outbox__Workers", "0", "EventBus__ConsumerConcurrency", "-2"));
        assertEquals(1, belowOne.outboxOptions().workers());
        assertEquals(1, belowOne.eventBusOptions().consumerConcurrency());
        assertEquals(1, new RabbitMqOptions(null, null, 0).consumerConcurrency());
    }

    @Test
    void startedWorkersComeFromTheConfiguredNumberAndTheRealPoolLimit() {
        List<RegisteredModuleSchema> modules = IntStream.range(0, 5)
                .mapToObj(i -> new RegisteredModuleSchema("Module" + i, "module" + i, "Module" + i + "DbContext"))
                .toList();
        CommonInfrastructureConfiguration configuration = new CommonInfrastructureConfiguration();
        try (HikariDataSource pool = new HikariDataSource()) {
            pool.setMaximumPoolSize(64);
            assertEquals(4, configuration.outboxOptions(config(Map.of()), pool, modules).workers());
            assertEquals(6, configuration.outboxOptions(config(Map.of("Outbox__Workers", "9")), pool, modules).workers());
            pool.setMaximumPoolSize(10);
            OutboxOptions guarded = configuration.outboxOptions(
                    config(Map.of("Outbox__MaxAttempts", "3", "Outbox__RetryDelaySeconds", "5")), pool, modules);
            assertEquals(1, guarded.workers());
            assertEquals(3, guarded.maxAttempts());
            assertEquals(5, guarded.retryDelaySeconds());
        }
    }

    @Test
    void onePulseWakesExactlyOneWaitingWorker() throws Exception {
        OutboxWakeupSignal signal = new OutboxWakeupSignal();
        CountDownLatch oneWoken = new CountDownLatch(1);
        CountDownLatch bothWoken = new CountDownLatch(2);
        List<Thread> waiters = IntStream.range(0, 2).mapToObj(i -> Thread.ofVirtual().start(() -> {
            try {
                signal.waitForSignal();
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                return;
            }
            oneWoken.countDown();
            bothWoken.countDown();
        })).toList();
        try {
            signal.pulse();
            assertTrue(oneWoken.await(10, TimeUnit.SECONDS));
            assertFalse(bothWoken.await(200, TimeUnit.MILLISECONDS), "one pulse must not wake the second worker");

            signal.pulse();
            assertTrue(bothWoken.await(10, TimeUnit.SECONDS));

            // Pulses sent while nobody waits collapse into one, taken by the next worker that waits.
            signal.pulse();
            signal.pulse();
            signal.waitForSignal();
            long started = System.nanoTime();
            signal.waitForSignalOrTimeout(Duration.ofMillis(50));
            assertTrue(System.nanoTime() - started >= Duration.ofMillis(40).toNanos());
        } finally {
            waiters.forEach(Thread::interrupt);
        }
    }

    @Test
    void oneSubscriptionHandlesItsDeliveriesConcurrentlyAndEachPublishEndsWithItsOwnDelivery() throws Exception {
        int concurrency = 4;
        List<String> payloads = List.of("first", "second", "third", "poison");
        CountDownLatch allInFlight = new CountDownLatch(concurrency);
        Map<String, CountDownLatch> gates = new ConcurrentHashMap<>();
        payloads.forEach(payload -> gates.put(payload, new CountDownLatch(1)));

        EventBusSubscriptions registry = new EventBusSubscriptions();
        registry.subscribe(ParallelProbeIntegrationEvent.class, "probe.parallel", "ParallelProbe",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<ParallelProbeIntegrationEvent> eventType() {
                        return ParallelProbeIntegrationEvent.class;
                    }

                    @Override
                    public void handle(ParallelProbeIntegrationEvent event) {
                        allInFlight.countDown();
                        await(gates.get(event.payload()));
                        if (event.payload().equals("poison")) {
                            throw new IllegalStateException("Simulated poison message");
                        }
                    }
                });

        Logger dispatcherLogger = (Logger) org.slf4j.LoggerFactory.getLogger(SubscriptionDispatcher.class);
        Level previousLevel = dispatcherLogger.getLevel();
        dispatcherLogger.setLevel(Level.OFF);
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 1, concurrency));
        try (InMemoryEventBus bus = new InMemoryEventBus(registry, dispatcher, 64, concurrency);
                ExecutorService publishers = Executors.newVirtualThreadPerTaskExecutor()) {
            EventBusDiagnostics diagnostics = new EventBusDiagnostics(bus, registry, dispatcher);
            bus.start();
            Map<String, Future<?>> published = new ConcurrentHashMap<>();
            for (String payload : payloads) {
                published.put(payload, publishers.submit(
                        () -> bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, payload))));
            }

            assertTrue(allInFlight.await(10, TimeUnit.SECONDS), "every delivery of the subscription is in flight");
            assertEquals(concurrency, dispatcher.inFlight());
            assertEquals(0, bus.pendingCount("probe.parallel"));
            assertTrue(published.values().stream().noneMatch(Future::isDone));

            gates.get("third").countDown();
            published.get("third").get(10, TimeUnit.SECONDS);
            assertFalse(published.get("first").isDone());
            assertFalse(published.get("second").isDone());
            assertFalse(published.get("poison").isDone());

            // The dead-lettered delivery fails its own publish only.
            gates.get("poison").countDown();
            ExecutionException failed = assertThrows(ExecutionException.class,
                    () -> published.get("poison").get(10, TimeUnit.SECONDS));
            assertInstanceOf(IllegalStateException.class, failed.getCause());
            assertFalse(published.get("first").isDone());
            assertFalse(published.get("second").isDone());

            gates.get("first").countDown();
            gates.get("second").countDown();
            published.get("first").get(10, TimeUnit.SECONDS);
            published.get("second").get(10, TimeUnit.SECONDS);

            assertTrue(diagnostics.waitForIdle(Duration.ofSeconds(5)));
            EventBusSnapshot snapshot = diagnostics.snapshot();
            assertEquals(4L, snapshot.totalPublished());
            assertEquals(3L, snapshot.totalDelivered());
            assertEquals(1L, snapshot.totalRetried());
            assertEquals(1L, snapshot.totalDeadLettered());
            assertEquals(0, dispatcher.inFlight());
            assertEquals(1, diagnostics.deadLetters().size());
        } finally {
            dispatcherLogger.setLevel(previousLevel);
        }
    }

    @Test
    void oneConsumerHandlesOneDeliveryAtATimeInPublishOrder() throws Exception {
        List<String> handled = new CopyOnWriteArrayList<>();
        CountDownLatch firstInFlight = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        EventBusSubscriptions registry = new EventBusSubscriptions();
        registry.subscribe(ParallelProbeIntegrationEvent.class, "probe.serial", "SerialProbe",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<ParallelProbeIntegrationEvent> eventType() {
                        return ParallelProbeIntegrationEvent.class;
                    }

                    @Override
                    public void handle(ParallelProbeIntegrationEvent event) {
                        if (event.payload().equals("first")) {
                            firstInFlight.countDown();
                            await(releaseFirst);
                        }
                        handled.add(event.payload());
                    }
                });

        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 1, 1));
        try (InMemoryEventBus bus = new InMemoryEventBus(registry, dispatcher, 64, 1);
                ExecutorService publishers = Executors.newVirtualThreadPerTaskExecutor()) {
            bus.start();
            Future<?> first = publishers.submit(
                    () -> bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "first")));
            assertTrue(firstInFlight.await(10, TimeUnit.SECONDS));
            Future<?> second = publishers.submit(
                    () -> bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "second")));

            // The second delivery waits in the channel behind the first one.
            long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
            while (bus.pendingCount("probe.serial") == 0 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            assertEquals(1, bus.pendingCount("probe.serial"));
            assertEquals(1, dispatcher.inFlight());
            assertTrue(handled.isEmpty());

            releaseFirst.countDown();
            first.get(10, TimeUnit.SECONDS);
            second.get(10, TimeUnit.SECONDS);
            assertEquals(List.of("first", "second"), handled);
        }
    }

    @Test
    void anErrorInAHandlerFailsItsPublishAndAStuckDeliveryTimesOut() throws Exception {
        CountDownLatch releaseStuck = new CountDownLatch(1);
        List<String> handled = new CopyOnWriteArrayList<>();
        EventBusSubscriptions registry = new EventBusSubscriptions();
        registry.subscribe(ParallelProbeIntegrationEvent.class, "probe.faulty", "FaultyProbe",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<ParallelProbeIntegrationEvent> eventType() {
                        return ParallelProbeIntegrationEvent.class;
                    }

                    @Override
                    public void handle(ParallelProbeIntegrationEvent event) {
                        switch (event.payload()) {
                            case "error" -> throw new AssertionError("Simulated handler error");
                            case "stuck" -> await(releaseStuck);
                            default -> handled.add(event.payload());
                        }
                    }
                });

        Logger busLogger = (Logger) org.slf4j.LoggerFactory.getLogger(InMemoryEventBus.class);
        Level previousLevel = busLogger.getLevel();
        busLogger.setLevel(Level.OFF);
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 1, 1, 1));
        try (InMemoryEventBus bus = new InMemoryEventBus(registry, dispatcher, 64, 1, Duration.ofMillis(300))) {
            bus.start();

            // The Error fails this publish at once and the consumer keeps running.
            assertThrows(IllegalStateException.class,
                    () -> bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "error")));
            bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "after-error"));
            assertEquals(List.of("after-error"), handled);

            // A delivery that never finishes fails the publish after the timeout instead of blocking it forever.
            IllegalStateException timedOut = assertThrows(IllegalStateException.class,
                    () -> bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "stuck")));
            assertInstanceOf(TimeoutException.class, timedOut.getCause());
            releaseStuck.countDown();
            bus.publish(new ParallelProbeIntegrationEvent(UUID.randomUUID(), NOW, "after-stuck"));
            assertEquals(List.of("after-error", "after-stuck"), handled);
        } finally {
            busLogger.setLevel(previousLevel);
        }
    }
}
