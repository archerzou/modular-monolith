package io.modularmonolith.unit;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.domain.ErrorType;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.DeadLetterItem;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.EventBusSnapshot;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IIntegrationEvent;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.eventbus.InMemoryEventBus;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.telemetry.TraceContext;
import io.modularmonolith.modules.catalog.domain.products.Product;
import io.modularmonolith.modules.catalog.domain.products.ProductDiscontinuedDomainEvent;
import io.modularmonolith.modules.catalog.domain.products.ProductPriceUpdatedDomainEvent;
import io.modularmonolith.modules.catalog.domain.products.ProductPublishedDomainEvent;
import io.modularmonolith.modules.catalog.domain.products.ProductStatus;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.inventory.domain.stock.LowStockDetectedDomainEvent;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import io.modularmonolith.modules.inventory.domain.stock.StockMovement;
import io.modularmonolith.modules.inventory.features.GetStockItems.StockItemResponse;
import io.modularmonolith.modules.orders.domain.orders.Order;
import io.modularmonolith.modules.orders.domain.orders.OrderLineSnapshot;
import io.modularmonolith.modules.orders.domain.orders.OrderStatus;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentItemInput;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentStatus;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DomainAndEventBusTests {
    private static final Instant NOW = Instant.parse("2026-12-03T12:00:00Z");

    public record AlphaTopicIntegrationEvent(UUID id, Instant occurredOnUtc, String payload)
            implements IIntegrationEvent {
    }

    public record BetaTopicIntegrationEvent(UUID id, Instant occurredOnUtc, int value)
            implements IIntegrationEvent {
    }

    public record UnsubscribedTopicIntegrationEvent(UUID id, Instant occurredOnUtc)
            implements IIntegrationEvent {
    }

    @Test
    void argon2idMatchesCanonicalCrossRuntimeVector() {
        Argon2idPasswordHasher hasher = new Argon2idPasswordHasher();
        byte[] salt = HexFormat.of().parseHex("000102030405060708090A0B0C0D0E0F");
        String expectedArgon2id =
                "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY";

        String encoded = hasher.hashWithSalt("Demo!Admin123", salt);
        assertEquals(expectedArgon2id, encoded);
        assertTrue(hasher.verify("Demo!Admin123", expectedArgon2id));
        assertFalse(hasher.verify("WrongPassword!", expectedArgon2id));

        // Only Argon2id hashes verify; anything else is rejected.
        assertFalse(hasher.verify("Demo!Admin123",
                "052FA53CFC3153F254681FEAA8AD99823A64DF0C897AA211AC06E8236D1A56BF-000102030405060708090A0B0C0D0E0F"));
    }

    @Test
    void connectionStringParserHandlesPostgresUrlAndAdoNetKeyValueFormats() {
        AppEnvironmentConfig.DatabaseConnectionSpec fromUrl =
                AppEnvironmentConfig.parseDatabaseConnection(
                        "postgres://modular_monolith_u:secret_pw@dbhost:15435/modular_monolith_db", null);
        assertEquals("jdbc:postgresql://dbhost:15435/modular_monolith_db", fromUrl.jdbcUrl());
        assertEquals("modular_monolith_u", fromUrl.username());
        assertEquals("secret_pw", fromUrl.password());

        AppEnvironmentConfig.DatabaseConnectionSpec fromAdo =
                AppEnvironmentConfig.parseDatabaseConnection(
                        null,
                        "Host=postgres;Port=5432;Database=modular_monolith;Username=modular_monolith;Password=modular_monolith_dev_password;Include Error Detail=true");
        assertEquals("jdbc:postgresql://postgres:5432/modular_monolith", fromAdo.jdbcUrl());
        assertEquals("modular_monolith", fromAdo.username());
        assertEquals("modular_monolith_dev_password", fromAdo.password());
    }

    @Test
    void jwtCodecTraceContextAndJacksonSerializationFollowWireContracts() throws Exception {
        AppEnvironmentConfig cfg = new AppEnvironmentConfig(Map.of(
                "Jwt__SecretKey", "unit-test-jwt-secret-key-at-least-64-bytes-long-for-hs512-tests!",
                "Jwt__Issuer", "modular-monolith-api",
                "Jwt__Audience", "modular-monolith-web"));
        AppJwtCodec codec = new AppJwtCodec(cfg);
        UUID uid = UUID.randomUUID();
        String token = codec.createToken(uid, uid.toString(), "admin@example.com", List.of("Admin"));
        AppJwtCodec.VerifiedClaims verified = codec.verifyToken(token).orElseThrow();
        assertEquals(uid.toString(), verified.subject());
        assertEquals("admin@example.com", verified.email());
        assertTrue(verified.roles().contains("Admin"));

        String incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        try (TraceContext.SpanScope span = TraceContext.startSpan(
                "test-op", TraceContext.SpanKind.SERVER, incoming, Map.of())) {
            assertEquals("4bf92f3577b34da6a3ce929d0e0e4736", span.context().traceId());
            assertNotNull(TraceContext.currentTraceParent());
        }

        ObjectMapper om = OutboxSerializer.createObjectMapper();
        StockItemResponse stockDto = new StockItemResponse(
                UUID.randomUUID(), UUID.randomUUID(), "SKU-1", "Node", 5, 3, 2, 2, true, false, NOW);
        JsonNode json = om.readTree(om.writeValueAsString(stockDto));
        assertTrue(json.get("isLowStock").asBoolean());
        assertFalse(json.get("isDiscontinued").asBoolean());
        assertEquals("2026-12-03T12:00:00Z", json.get("updatedAtUtc").asString());

        JsonNode numNode = om.readTree(om.writeValueAsString(Map.of("unitPrice", new BigDecimal("1250.50"))));
        assertTrue(numNode.get("unitPrice").isNumber());
    }

    @Test
    void domainAggregatesEnforceLifecyclePricingStockAndCancellationInvariants() {
        assertEquals("order-stock-reserved",
                EventBusSubscriptions.buildTopicName(OrderStockReservedIntegrationEvent.class));

        Result<Product> zeroPrice = Product.createDraft(
                UUID.randomUUID(), "sku-1", "Blade", "Desc", BigDecimal.ZERO, "USD", 1000, NOW);
        assertTrue(zeroPrice.isFailure());

        Product product = Product.createDraft(
                UUID.randomUUID(), "srv-01", "Blade", "Desc", new BigDecimal("1500.00"), "usd", 5000, NOW)
                .value();
        assertEquals("SRV-01", product.sku());
        assertEquals(ProductStatus.Draft, product.status());

        assertTrue(product.publish(NOW).isSuccess());
        assertEquals(ProductStatus.Active, product.status());
        assertTrue(product.domainEvents().stream().anyMatch(ProductPublishedDomainEvent.class::isInstance));

        product.clearDomainEvents();
        assertTrue(product.updatePrice(new BigDecimal("1650.00"), NOW).isSuccess());
        assertTrue(product.domainEvents().stream().anyMatch(ProductPriceUpdatedDomainEvent.class::isInstance));

        assertTrue(product.discontinue(NOW).isSuccess());
        assertEquals(ProductStatus.Discontinued, product.status());
        assertTrue(product.domainEvents().stream().anyMatch(ProductDiscontinuedDomainEvent.class::isInstance));
        assertTrue(product.publish(NOW).isFailure());
        assertTrue(product.updatePrice(new BigDecimal("1800.00"), NOW).isFailure());

        StockItem stock = StockItem.provision(UUID.randomUUID(), "GPU-01", "Tensor Card", 5, 2, NOW).item();
        Result<StockMovement> reserved = stock.reserve(3, "ORD-1001", NOW);
        assertTrue(reserved.isSuccess());
        assertEquals(2, stock.availableQuantity());
        assertTrue(stock.domainEvents().stream().anyMatch(LowStockDetectedDomainEvent.class::isInstance));

        Result<StockMovement> overReserve = stock.reserve(3, "ORD-1002", NOW);
        assertTrue(overReserve.isFailure());
        assertEquals(ErrorType.CONFLICT, overReserve.error().type());

        stock.commitDispatch(2, "SHP-1001", NOW);
        assertEquals(3, stock.quantityOnHand());
        assertEquals(1, stock.quantityReserved());

        stock.releaseReservation(1, "ORD-1001", NOW);
        assertEquals(0, stock.quantityReserved());
        assertEquals(3, stock.availableQuantity());

        Order order = Order.create(
                UUID.randomUUID(), "Liam Buyer", "Liam Buyer", "buyer@example.com",
                "100 Market St", "Austin", "USA", "78701", "USD",
                List.of(new OrderLineSnapshot(UUID.randomUUID(), "SRV-1", "Blade", 2, new BigDecimal("1000.00"))),
                NOW).value();
        assertEquals(new BigDecimal("2000.00"), order.totalAmount());
        order.confirmStock(NOW);
        order.markShipped("DHL", "TRK-999", NOW);
        assertEquals(OrderStatus.Shipped, order.status());
        assertEquals(ErrorType.CONFLICT, order.cancel("Too late", NOW).error().type());

        Shipment shipment = Shipment.create(
                order.id(), order.orderNumber(), "Liam Buyer",
                "100 Market St", "Austin", "USA", "78701",
                List.of(new ShipmentItemInput(UUID.randomUUID(), "SRV-1", "Blade", 2)), NOW);
        assertTrue(shipment.startPicking(NOW).isSuccess());
        assertTrue(shipment.markPacked(NOW).isSuccess());
        assertTrue(shipment.dispatch("DHL", null, NOW).isSuccess());
        assertTrue(shipment.trackingCode().startsWith("TRK-"));
        assertTrue(shipment.cancelBeforeDispatch(NOW).isFailure());
        assertTrue(shipment.confirmDelivery(NOW).isSuccess());
        assertEquals(ShipmentStatus.Delivered, shipment.status());
    }

    @Test
    void channelEventBusIsolatesTopicsRetriesDeadLettersAndReplaysCleanly() {
        List<String> alphaOne = new CopyOnWriteArrayList<>();
        List<String> alphaRecovered = new CopyOnWriteArrayList<>();
        List<Integer> betaVals = new CopyOnWriteArrayList<>();
        AtomicInteger flakyRemaining = new AtomicInteger(2);

        EventBusSubscriptions registry = new EventBusSubscriptions();
        registry.subscribe(AlphaTopicIntegrationEvent.class, "alpha.one", "AlphaConsumerOne",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<AlphaTopicIntegrationEvent> eventType() {
                        return AlphaTopicIntegrationEvent.class;
                    }

                    @Override
                    public void handle(AlphaTopicIntegrationEvent ev) {
                        alphaOne.add(ev.payload());
                    }
                });

        registry.subscribe(AlphaTopicIntegrationEvent.class, "alpha.flaky", "FlakyAlphaConsumer",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<AlphaTopicIntegrationEvent> eventType() {
                        return AlphaTopicIntegrationEvent.class;
                    }

                    @Override
                    public void handle(AlphaTopicIntegrationEvent ev) {
                        if (flakyRemaining.getAndDecrement() > 0) {
                            throw new IllegalStateException("Simulated transient failure");
                        }
                        alphaRecovered.add(ev.payload());
                    }
                });

        registry.subscribe(BetaTopicIntegrationEvent.class, "beta.consumer", "BetaConsumer",
                new IIntegrationEventHandler<>() {
                    @Override
                    public Class<BetaTopicIntegrationEvent> eventType() {
                        return BetaTopicIntegrationEvent.class;
                    }

                    @Override
                    public void handle(BetaTopicIntegrationEvent ev) {
                        betaVals.add(ev.value());
                    }
                });

        Logger eventBusLogger = (Logger) org.slf4j.LoggerFactory.getLogger(InMemoryEventBus.class);
        Level prevEventBusLogLevel = eventBusLogger.getLevel();
        eventBusLogger.setLevel(Level.OFF);
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 2, 10));
        try (InMemoryEventBus bus = new InMemoryEventBus(registry, dispatcher, 64)) {
            EventBusDiagnostics diagnostics = new EventBusDiagnostics(bus, registry, dispatcher);
            bus.start();
            assertEquals("in-memory", bus.transportName());

            bus.publish(new UnsubscribedTopicIntegrationEvent(UUID.randomUUID(), NOW));
            assertThrows(IllegalStateException.class,
                    () -> bus.publish(new AlphaTopicIntegrationEvent(UUID.randomUUID(), NOW, "order-42")));

            assertTrue(diagnostics.waitForIdle(Duration.ofSeconds(5)));

            assertEquals(List.of("order-42"), alphaOne);
            assertTrue(alphaRecovered.isEmpty());
            assertTrue(betaVals.isEmpty());

            EventBusSnapshot snap = diagnostics.snapshot();
            assertEquals("in-memory", snap.transport());
            assertEquals(2L, snap.totalPublished());
            assertEquals(1L, snap.totalDelivered());
            assertEquals(1L, snap.totalRetried());
            assertEquals(1L, snap.totalDeadLettered());
            assertEquals(1, diagnostics.deadLetters().size());

            DeadLetterItem dl = diagnostics.deadLetters().get(0);
            assertEquals("alpha.flaky", dl.subscriptionName());
            assertEquals(2, dl.attempts());

            assertTrue(diagnostics.replayDeadLetter(dl.id()));
            assertTrue(diagnostics.waitForIdle(Duration.ofSeconds(5)));

            assertEquals(List.of("order-42"), alphaRecovered);
            assertEquals(1, alphaOne.size());
            assertTrue(diagnostics.deadLetters().isEmpty());

            flakyRemaining.set(4);
            var repeated = new AlphaTopicIntegrationEvent(UUID.randomUUID(), NOW, "same-delivery");
            assertThrows(IllegalStateException.class, () -> bus.publish(repeated));
            var deadLetterId = diagnostics.deadLetters().getFirst().id();
            assertThrows(IllegalStateException.class, () -> bus.publish(repeated));
            assertEquals(List.of(deadLetterId), diagnostics.deadLetters().stream().map(DeadLetterItem::id).toList());
            bus.publish(repeated);
            assertTrue(diagnostics.deadLetters().isEmpty());
        } finally {
            eventBusLogger.setLevel(prevEventBusLogLevel);
        }
    }
}
