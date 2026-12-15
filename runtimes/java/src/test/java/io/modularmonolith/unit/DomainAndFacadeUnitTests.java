package io.modularmonolith.unit;

import io.modularmonolith.api.DemoPersonasCatalog;
import io.modularmonolith.api.SystemEndpoints;
import io.modularmonolith.api.WorkspaceBootstrap;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.modules.catalog.contracts.ProductDiscontinuedIntegrationEvent;
import io.modularmonolith.modules.catalog.contracts.ProductPublishedIntegrationEvent;
import io.modularmonolith.modules.catalog.domain.categories.Category;
import io.modularmonolith.modules.catalog.domain.products.Product;
import io.modularmonolith.modules.inventory.InventoryModule;
import io.modularmonolith.modules.inventory.contracts.OrderStockRejectedIntegrationEvent;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.inventory.contracts.ReservedOrderLineContract;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.domain.reservations.ReservationStatus;
import io.modularmonolith.modules.inventory.domain.reservations.ReservedLineSnapshot;
import io.modularmonolith.modules.inventory.domain.reservations.StockReservation;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import io.modularmonolith.modules.inventory.domain.stock.StockMovement;
import io.modularmonolith.modules.inventory.features.CommitDispatchedStock.ShipmentDispatchedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.MarkStockDiscontinued.ProductDiscontinuedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.DemoOpeningStock;
import io.modularmonolith.modules.inventory.features.ProvisionStockItem.ProductPublishedIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.ReleaseOrderStock.OrderCancelledIntegrationEventHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.OrderPlacedIntegrationEventHandler;
import io.modularmonolith.modules.orders.OrdersModule;
import io.modularmonolith.modules.orders.contracts.OrderCancelledIntegrationEvent;
import io.modularmonolith.modules.orders.contracts.OrderLineItemContract;
import io.modularmonolith.modules.orders.contracts.OrderPlacedIntegrationEvent;
import io.modularmonolith.modules.orders.domain.customers.Customer;
import io.modularmonolith.modules.orders.domain.orders.Order;
import io.modularmonolith.modules.orders.domain.orders.OrderLineSnapshot;
import io.modularmonolith.modules.orders.domain.orders.OrderStatus;
import io.modularmonolith.modules.orders.features.ConfirmOrderStock.OrderStockReservedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.MarkOrderDelivered.ShipmentDeliveredIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.MarkOrderShipped;
import io.modularmonolith.modules.orders.features.RejectOrderStock.OrderStockRejectedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.UpdateCustomerProfile.UserProfileUpdatedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.UpsertCustomer.UserRegisteredIntegrationEventHandler;
import io.modularmonolith.modules.shipments.ShipmentsModule;
import io.modularmonolith.modules.shipments.contracts.ShipmentDeliveredIntegrationEvent;
import io.modularmonolith.modules.shipments.contracts.ShipmentDispatchedIntegrationEvent;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentItemInput;
import io.modularmonolith.modules.shipments.features.CancelShipmentByOrder;
import io.modularmonolith.modules.shipments.features.CreateShipmentForOrder;
import io.modularmonolith.modules.users.UsersModule;
import io.modularmonolith.modules.users.contracts.UserProfileUpdatedIntegrationEvent;
import io.modularmonolith.modules.users.contracts.UserRegisteredIntegrationEvent;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.domain.users.User;
import io.modularmonolith.modules.users.domain.users.UserErrors;
import io.modularmonolith.modules.users.domain.users.UserProfileUpdatedDomainEvent;
import io.modularmonolith.modules.users.domain.users.UserRegisteredDomainEvent;
import io.modularmonolith.modules.users.features.GetUser.GetCurrentUserEndpoint;
import io.modularmonolith.modules.users.features.LoginUser.LoginUserCommand;
import io.modularmonolith.modules.users.features.LoginUser.LoginUserEndpoint;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserEndpoint;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UpdateUserProfileEndpoint;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UserProfileUpdatedDomainEventHandler;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class DomainAndFacadeUnitTests {
    private static final Instant NOW = Instant.parse("2026-12-03T12:00:00Z");

    @Test
    void usersCatalogInventoryOrdersShipmentsDomainEdgeCases() {
        // Users domain
        assertEquals(Role.ADMIN, Role.fromName("Admin"));
        assertEquals(Role.CATALOG_MANAGER, Role.fromName("CatalogManager"));
        assertEquals(Role.WAREHOUSE_OPERATOR, Role.fromName("WarehouseOperator"));
        assertEquals(Role.CUSTOMER, Role.fromName("Customer"));
        assertNull(Role.fromName("Unknown"));
        assertNull(Role.fromName(null));

        assertTrue(User.create(" ", "A", "B", "hash", Role.CUSTOMER, NOW).isFailure());
        assertTrue(User.createFromExternalIdentity(" ", "a@b.io", "A", "B", Role.CUSTOMER, NOW).isFailure());
        assertTrue(User.createFromExternalIdentity("sub1", " ", "A", "B", Role.CUSTOMER, NOW).isFailure());

        User ext = User.createFromExternalIdentity("sub-1", "ext@example.com", "Jane", "Doe", Role.CUSTOMER, NOW).value();
        assertEquals("sub-1", ext.identityId());
        assertNull(ext.passwordHash());
        assertEquals(NOW, ext.createdAtUtc());
        ext.linkExternalIdentity("sub-2");
        assertEquals("sub-2", ext.identityId());
        ext.linkExternalIdentity("   ");
        assertEquals("sub-2", ext.identityId());
        assertTrue(ext.updateProfile("Jane", "Doe", NOW).isSuccess()); // no-op branch
        assertTrue(ext.updateProfile("Janet", "Smith", NOW).isSuccess());
        ext.setSingleRole(Role.ADMIN);
        assertEquals(List.of(Role.ADMIN), ext.roles());

        User rehydratedUser = User.rehydrate(
                UUID.randomUUID(), "inactive@example.com", "In", "Active", "hash", "id-x", false, NOW, List.of(Role.CUSTOMER));
        assertFalse(rehydratedUser.isActive());

        // Catalog domain
        assertTrue(Category.create("", "Name", "Desc", NOW).isFailure());
        assertTrue(Category.create("slug", "", "Desc", NOW).isFailure());
        Category cat = Category.create("COMPUTE", "Compute", null, NOW).value();
        assertEquals("compute", cat.slug());
        assertEquals("", cat.description());
        assertEquals(NOW, cat.createdAtUtc());
        Category catReh = Category.rehydrate(cat.id(), cat.slug(), cat.name(), "d", NOW);
        assertEquals("d", catReh.description());

        Product prod = Product.createDraft(cat.id(), "sku-2", "Node", null, new BigDecimal("100"), null, 0, NOW).value();
        assertEquals("USD", prod.currency());
        assertEquals(1, prod.weightGrams());
        assertEquals(NOW, prod.createdAtUtc());
        assertEquals(NOW, prod.updatedAtUtc());
        assertTrue(prod.updateDetails("Node v2", null, 500, NOW).isSuccess());
        assertTrue(prod.updatePrice(new BigDecimal("100.00"), NOW).isSuccess()); // no-op same price
        assertTrue(prod.updatePrice(new BigDecimal("120.00"), NOW).isSuccess()); // draft price change raises no event
        assertTrue(prod.domainEvents().isEmpty());
        assertTrue(prod.updatePrice(BigDecimal.ZERO, NOW).isFailure());
        assertTrue(prod.publish(NOW).isSuccess());
        assertTrue(prod.publish(NOW).isFailure()); // already published
        assertTrue(prod.discontinue(NOW).isSuccess());
        assertTrue(prod.discontinue(NOW).isFailure()); // already discontinued
        assertTrue(prod.updateDetails("X", "Y", 10, NOW).isFailure());

        // Inventory domain
        StockItem.ProvisionedStock zeroStock = StockItem.provision(prod.id(), "SKU-2", "Node", 0, 2, NOW);
        assertNull(zeroStock.initialMovement());
        StockItem si = zeroStock.item();
        assertTrue(si.restock(0, "ref", NOW).isFailure());
        StockMovement m1 = si.restock(10, null, NOW).value();
        assertEquals("Manual warehouse restock", m1.reference());
        assertEquals(si.id(), m1.stockItemId());
        assertEquals(prod.id(), m1.productId());
        assertEquals("SKU-2", m1.sku());
        assertEquals(NOW, m1.occurredAtUtc());
        assertTrue(si.reserve(0, "ORD-1", NOW).isFailure());
        assertTrue(si.reserve(5, "ORD-1", NOW).isSuccess());
        assertTrue(si.adjust(-6, null, "drop below reserved", NOW).isFailure());
        StockMovement adj = si.adjust(-2, 4, null, NOW).value();
        assertEquals("Inventory cycle count adjustment", adj.reference());
        assertEquals(4, si.reorderThreshold());
        si.markDiscontinued(NOW);
        assertTrue(si.isDiscontinued());
        assertTrue(si.restock(5, "ref", NOW).isFailure());

        StockReservation resv = StockReservation.createReserved(
                UUID.randomUUID(), UUID.randomUUID(), "ORD-1", "Buyer", "St", "City", "US", "10001",
                List.of(new ReservedLineSnapshot(prod.id(), "SKU-2", "Node", 2)), NOW);
        assertEquals(ReservationStatus.Reserved, resv.status());
        assertTrue(resv.markReleased(NOW));
        assertFalse(resv.markReleased(NOW));
        // A released hold still commits on dispatch: the warehouse started before the cancellation landed.
        assertTrue(resv.markCommitted(NOW));
        assertFalse(resv.markCommitted(NOW));
        assertEquals("City", resv.shippingCity());
        assertEquals("US", resv.shippingCountry());
        assertEquals("10001", resv.shippingPostalCode());
        assertEquals("St", resv.shippingStreet());
        assertEquals("Buyer", resv.recipientName());
        assertEquals(NOW, resv.createdAtUtc());
        assertEquals(NOW, resv.updatedAtUtc());
        assertNull(resv.rejectionReason());

        StockReservation rej = StockReservation.createRejected(UUID.randomUUID(), "ORD-2", null, "shortage", NOW);
        assertEquals(ReservationStatus.Rejected, rej.status());
        assertEquals("", rej.recipientName());
        assertEquals("shortage", rej.rejectionReason());

        // Orders domain
        Customer cust = Customer.create(UUID.randomUUID(), "BUYER@EXAMPLE.COM", null, null, NOW);
        assertEquals("buyer@example.com", cust.email());
        assertEquals("", cust.fullName());
        cust.updateName("Liam", "Buyer");
        assertEquals("Liam Buyer", cust.fullName());
        assertEquals(NOW, cust.createdAtUtc());
        Customer custReh = Customer.rehydrate(cust.id(), cust.email(), "Liam", "Buyer", NOW);
        assertEquals("Liam", custReh.firstName());
        assertEquals("Buyer", custReh.lastName());

        assertTrue(Order.create(cust.id(), "Liam", null, cust.email(), "St", "City", "US", "10001", "USD", List.of(), NOW).isFailure());
        Order ord = Order.create(
                cust.id(), "Liam", "", cust.email(), "St", "City", "US", "10001", "usd",
                List.of(new OrderLineSnapshot(prod.id(), "SKU-2", "Node", 1, new BigDecimal("100"))), NOW).value();
        assertEquals("USD", ord.currency());
        assertEquals(NOW, ord.createdAtUtc());
        ord.rejectNoStock("Out of stock", NOW);
        assertEquals(OrderStatus.StockRejected, ord.status());
        assertEquals("Out of stock", ord.rejectionReason());
        ord.markShipped("DHL", "TRK", NOW); // no-op when StockRejected
        assertEquals(OrderStatus.StockRejected, ord.status());

        Order ord2 = Order.create(
                cust.id(), "Liam", "Receiver", cust.email(), "St", "City", "US", "10001", "USD",
                List.of(new OrderLineSnapshot(prod.id(), "SKU-2", "Node", 1, new BigDecimal("100"))), NOW).value();
        assertTrue(ord2.cancel(null, NOW).isSuccess());
        assertEquals("Customer requested cancellation", ord2.cancellationReason());

        // Shipments domain
        Shipment shp = Shipment.create(
                ord2.id(), ord2.orderNumber(), "Receiver", "St", "City", "US", "10001",
                List.of(new ShipmentItemInput(prod.id(), "SKU-2", "Node", 1)), NOW);
        assertTrue(shp.confirmDelivery(NOW).isFailure()); // cannot deliver while Pending
        assertTrue(shp.cancelBeforeDispatch(NOW).isSuccess());
        assertTrue(shp.cancelBeforeDispatch(NOW).isSuccess()); // idempotent cancel
        assertTrue(shp.startPicking(NOW).isFailure());
        assertTrue(shp.markPacked(NOW).isFailure());
        assertTrue(shp.dispatch("DHL", "TRK-1", NOW).isFailure());
        assertEquals(NOW, shp.createdAtUtc());
        assertNull(shp.dispatchedAtUtc());
        assertNull(shp.deliveredAtUtc());
        assertEquals(1, shp.items().size());
    }

    @Test
    void usersOidcAuthAndDeactivatedUserAndEndpointGuardsWork() {
        Argon2idPasswordHasher hasher = mock(Argon2idPasswordHasher.class);
        AppJwtCodec jwtProvider = mock(AppJwtCodec.class);
        InMemoryCache cache = mock(InMemoryCache.class);
        Clock clock = Clock.fixed(NOW);
        UsersDb uow = mock(UsersDb.class);
        UsersDb userRepo = uow;
        UsersDb readQueries = uow;
        when(uow.inTransaction(any())).thenAnswer(inv -> inv.<Supplier<?>>getArgument(0).get());
        IEventBus bus = mock(IEventBus.class);

        when(readQueries.isOidcAuthMode()).thenReturn(true);
        UsersModule facade = new UsersModule(hasher, jwtProvider, cache, clock, uow, bus);

        RegisterUserEndpoint registerEndpoint = new RegisterUserEndpoint(facade.readQueries(), facade.registerHandler());
        LoginUserEndpoint loginEndpoint = new LoginUserEndpoint(facade.readQueries(), facade.loginHandler());
        ResponseEntity<Object> regResp = registerEndpoint.register(
                new RegisterUserEndpoint.RegisterPayload("a@b.io", "Password!1", "A", "B"));
        assertEquals(HttpStatus.BAD_REQUEST, regResp.getStatusCode());
        ResponseEntity<Object> loginResp = loginEndpoint.login(
                new LoginUserEndpoint.LoginPayload("a@b.io", "Password!1"));
        assertEquals(HttpStatus.BAD_REQUEST, loginResp.getStatusCode());

        // Deactivated user login
        User deactivated = User.rehydrate(
                UUID.randomUUID(), "off@example.com", "Off", "Line", "hashed", "off-id", false, NOW, List.of(Role.CUSTOMER));
        when(userRepo.getByEmail("off@example.com")).thenReturn(Optional.of(deactivated));
        when(hasher.verify("Password!1", "hashed")).thenReturn(true);
        assertEquals(UserErrors.DEACTIVATED,
                facade.authenticateLocal(new LoginUserCommand("off@example.com", "Password!1")).error());

        // Demo seeding rejects an unknown role; public registration has no role field.
        assertThrows(IllegalArgumentException.class,
                () -> facade.registerDemoUser("x@example.com", "Password!1", "X", "Y", "BogusRole"));

        // Missing user in UserRegisteredDomainEvent handler throws AppException
        UUID missingUserId = UUID.randomUUID();
        when(readQueries.findUserById(missingUserId)).thenReturn(Optional.empty());
        assertThrows(AppException.class, () -> facade.domainEventHandlers().get(0)
                .handleRaw(new UserRegisteredDomainEvent(missingUserId, NOW)));

        // Users profile endpoints null caller -> 401
        GetCurrentUserEndpoint currentUserEndpoint = new GetCurrentUserEndpoint(facade.getUserHandler());
        UpdateUserProfileEndpoint updateProfileEndpoint = new UpdateUserProfileEndpoint(facade.updateProfileHandler());
        MockHttpServletRequest req = new MockHttpServletRequest();
        assertEquals(HttpStatus.UNAUTHORIZED, currentUserEndpoint.currentProfile(req).getStatusCode());
        assertEquals(HttpStatus.UNAUTHORIZED,
                updateProfileEndpoint.editProfile(req, new UpdateUserProfileEndpoint.ProfilePayload("A", "B")).getStatusCode());
    }

    @Test
    void profileUpdatedEventsCarryTheUsersEmailAndTheTimeOfTheUpdate() {
        User user = User.create(" Buyer@Example.com ", "Liam", "Buyer", "hash", Role.CUSTOMER, NOW).value();
        Instant updatedAt = NOW.plusSeconds(60);
        assertTrue(user.updateProfile("Liam", "Seller", updatedAt).isSuccess());
        UserProfileUpdatedDomainEvent raised = user.domainEvents().stream()
                .filter(UserProfileUpdatedDomainEvent.class::isInstance)
                .map(UserProfileUpdatedDomainEvent.class::cast)
                .findFirst().orElseThrow();
        assertEquals("buyer@example.com", raised.email());
        assertEquals(updatedAt, raised.occurredOnUtc());

        IEventBus bus = mock(IEventBus.class);
        new UserProfileUpdatedDomainEventHandler(bus).handle(raised);
        verify(bus).publish(new UserProfileUpdatedIntegrationEvent(
                raised.id(), updatedAt, user.id(), "buyer@example.com", "Liam", "Seller"));
    }

    @Test
    void integrationEventHandlersThrowAppExceptionOnFailureAndSystemGuardsDetectIssues() throws Exception {
        // Inventory handlers failure paths
        InventoryReadQueries invRead = mock(InventoryReadQueries.class);
        InventoryDb invUow = mock(InventoryDb.class);
        when(invUow.inTransaction(any())).thenAnswer(inv -> inv.<Supplier<?>>getArgument(0).get());
        InventoryModule invFacade = mock(InventoryModule.class);
        Result<Void> fail = Result.failure(DomainError.failure("Test.Fail", "Boom"));
        when(invFacade.provisionStockItem(any())).thenReturn(fail);
        when(invFacade.markDiscontinued(any())).thenReturn(fail);
        when(invFacade.reserveOrderStock(any())).thenReturn(fail);
        when(invFacade.releaseOrderStock(any())).thenReturn(fail);
        when(invFacade.commitDispatchedStock(any())).thenReturn(fail);

        assertThrows(AppException.class, () -> new ProductPublishedIntegrationEventHandler(invFacade::provisionStockItem, new DemoOpeningStock())
                .handle(new ProductPublishedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "SKU", "Name", BigDecimal.TEN, "USD")));
        assertThrows(AppException.class, () -> new ProductDiscontinuedIntegrationEventHandler(invFacade::markDiscontinued)
                .handle(new ProductDiscontinuedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "SKU")));
        assertThrows(AppException.class, () -> new OrderPlacedIntegrationEventHandler(invFacade::reserveOrderStock)
                .handle(new OrderPlacedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "ORD-1", UUID.randomUUID(),
                        "Buyer", "Recipient", "b@example.com", "St", "City", "US", "10001",
                        List.of(new OrderLineItemContract(UUID.randomUUID(), "SKU", "Name", 1, BigDecimal.TEN)))));
        assertThrows(AppException.class, () -> new OrderCancelledIntegrationEventHandler(invFacade::releaseOrderStock)
                .handle(new OrderCancelledIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "ORD-1", "reason")));
        assertThrows(AppException.class, () -> new ShipmentDispatchedIntegrationEventHandler(invFacade::commitDispatchedStock)
                .handle(new ShipmentDispatchedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "SHP-1", UUID.randomUUID(), "DHL", "TRK")));

        // Orders handlers failure paths
        OrdersModule ordFacade = mock(OrdersModule.class);
        when(ordFacade.upsertCustomer(any())).thenReturn(fail);
        when(ordFacade.updateCustomerProfile(any())).thenReturn(fail);
        when(ordFacade.confirmStock(any())).thenReturn(fail);
        when(ordFacade.rejectStock(any(), anyString())).thenReturn(fail);
        when(ordFacade.markShipped(any(), anyString(), anyString())).thenReturn(fail);
        when(ordFacade.markDelivered(any())).thenReturn(fail);

        assertThrows(AppException.class, () -> new UserRegisteredIntegrationEventHandler(ordFacade::upsertCustomer)
                .handle(new io.modularmonolith.modules.users.contracts.UserRegisteredIntegrationEvent(
                        UUID.randomUUID(), NOW, UUID.randomUUID(), "a@b.io", "A", "B")));
        assertThrows(AppException.class, () -> new UserProfileUpdatedIntegrationEventHandler(ordFacade::updateCustomerProfile)
                .handle(new io.modularmonolith.modules.users.contracts.UserProfileUpdatedIntegrationEvent(
                        UUID.randomUUID(), NOW, UUID.randomUUID(), "a@b.io", "A", "B")));
        assertThrows(AppException.class, () -> new OrderStockReservedIntegrationEventHandler(
                        cmd -> ordFacade.confirmStock(cmd.orderId()))
                .handle(new OrderStockReservedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), UUID.randomUUID(), "ORD-1",
                        "Buyer", "St", "City", "US", "10001",
                        List.of(new ReservedOrderLineContract(UUID.randomUUID(), "SKU", "Name", 1)))));
        assertThrows(AppException.class, () -> new OrderStockRejectedIntegrationEventHandler(
                        cmd -> ordFacade.rejectStock(cmd.orderId(), cmd.reason()))
                .handle(new OrderStockRejectedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "ORD-1", "short")));
        assertThrows(AppException.class, () -> new io.modularmonolith.modules.orders.features.MarkOrderShipped.ShipmentDispatchedIntegrationEventHandler(
                        cmd -> ordFacade.markShipped(cmd.orderId(), cmd.carrier(), cmd.trackingCode()))
                .handle(new ShipmentDispatchedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "SHP-1", UUID.randomUUID(), "DHL", "TRK")));
        assertThrows(AppException.class, () -> new ShipmentDeliveredIntegrationEventHandler(
                        cmd -> ordFacade.markDelivered(cmd.orderId()))
                .handle(new ShipmentDeliveredIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "SHP-1", UUID.randomUUID(), NOW)));

        // Shipments handlers failure paths
        ShipmentsModule shpFacade = mock(ShipmentsModule.class);
        when(shpFacade.createShipmentForOrder(any())).thenReturn(Result.failure(DomainError.failure("Test.Fail", "Boom")));
        when(shpFacade.cancelByOrder(any())).thenReturn(fail);
        assertThrows(AppException.class, () -> new io.modularmonolith.modules.shipments.features.CreateShipmentForOrder.OrderStockReservedIntegrationEventHandler(
                        shpFacade::createShipmentForOrder)
                .handle(new OrderStockReservedIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), UUID.randomUUID(), "ORD-1",
                        "Buyer", "St", "City", "US", "10001",
                        List.of(new ReservedOrderLineContract(UUID.randomUUID(), "SKU", "Name", 1)))));
        assertThrows(AppException.class, () -> new io.modularmonolith.modules.shipments.features.CancelShipmentByOrder.OrderCancelledIntegrationEventHandler(
                        cmd -> shpFacade.cancelByOrder(cmd.orderId()))
                .handle(new OrderCancelledIntegrationEvent(UUID.randomUUID(), NOW, UUID.randomUUID(), "ORD-1", "reason")));

        // Verify unused helper references compile cleanly
        assertNotNull(new InventoryModule(invRead, Clock.fixed(NOW), invUow));
        assertEquals(4, DemoPersonasCatalog.ALL.size());

        // WorkspaceBootstrap public schema leak detection
        JdbcTemplate mockJdbc = mock(JdbcTemplate.class);
        when(mockJdbc.queryForList(anyString(), eq(String.class))).thenReturn(List.of("leaked_table"));
        assertThrows(IllegalStateException.class, () -> WorkspaceBootstrap.verifyZeroPublicSchemaTables(mockJdbc));

        // SystemEndpoints readiness unhealthy & exception branches
        JdbcTemplate unhealthyJdbc = mock(JdbcTemplate.class);
        when(unhealthyJdbc.queryForObject(anyString(), eq(Boolean.class), eq("users"))).thenReturn(Boolean.FALSE);
        when(unhealthyJdbc.queryForObject(anyString(), eq(Boolean.class), eq("catalog")))
                .thenThrow(new RuntimeException("DB down"));
        when(unhealthyJdbc.queryForObject(anyString(), eq(Boolean.class), eq("inventory"))).thenReturn(Boolean.TRUE);
        when(unhealthyJdbc.queryForObject(anyString(), eq(Boolean.class), eq("orders"))).thenReturn(Boolean.TRUE);
        when(unhealthyJdbc.queryForObject(anyString(), eq(Boolean.class), eq("shipments"))).thenReturn(Boolean.TRUE);

        SystemEndpoints system = new SystemEndpoints(
                new AppEnvironmentConfig(Map.of("ASPNETCORE_ENVIRONMENT", "Development")),
                unhealthyJdbc,
                List.of(),
                mock(EventBusDiagnostics.class),
                mock(RequestMappingHandlerMapping.class));
        assertEquals(HttpStatus.SERVICE_UNAVAILABLE, system.ready().getStatusCode());
    }
}
