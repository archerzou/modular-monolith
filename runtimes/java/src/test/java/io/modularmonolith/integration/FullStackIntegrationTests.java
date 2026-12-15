package io.modularmonolith.integration;

import io.modularmonolith.api.ModularMonolithApplication;
import io.modularmonolith.api.WorkspaceBootstrap;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.auth.IPermissionService.ExternalIdentityInfo;
import io.modularmonolith.common.auth.IPermissionService.PermissionsResponse;
import io.modularmonolith.common.domain.ErrorType;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IIntegrationEvent;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.eventbus.InMemoryEventBus;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.inbox.Inbox;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxProcessor;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.catalog.contracts.ProductPriceUpdatedIntegrationEvent;
import io.modularmonolith.modules.catalog.contracts.ProductPublishedIntegrationEvent;
import io.modularmonolith.modules.catalog.contracts.ProductSnapshot;
import io.modularmonolith.modules.catalog.database.CatalogDb;
import io.modularmonolith.modules.catalog.database.CatalogReadQueries;
import io.modularmonolith.modules.catalog.database.ProductRow;
import io.modularmonolith.modules.catalog.domain.products.Product;
import io.modularmonolith.modules.inventory.InventoryModule;
import io.modularmonolith.modules.inventory.contracts.OrderStockReservedIntegrationEvent;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.StockItemRow;
import io.modularmonolith.modules.inventory.database.StockMovementRow;
import io.modularmonolith.modules.inventory.features.CommitDispatchedStock.CommitDispatchedStockCommand;
import io.modularmonolith.modules.inventory.features.MarkStockDiscontinued.MarkStockDiscontinuedCommand;
import io.modularmonolith.modules.inventory.features.ProvisionStockItem.ProvisionStockItemCommand;
import io.modularmonolith.modules.inventory.features.ReleaseOrderStock.ReleaseOrderStockCommand;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.ReserveOrderStockCommand;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.ReserveOrderStockLine;
import io.modularmonolith.modules.orders.OrdersModule;
import io.modularmonolith.modules.orders.database.OrderRow;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import io.modularmonolith.modules.orders.database.OrdersSchemaMigration;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommand;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderLineRequest;
import io.modularmonolith.modules.orders.features.UpdateCustomerProfile.UserProfileUpdatedIntegrationEventHandler;
import io.modularmonolith.modules.orders.features.UpsertCustomer.UserRegisteredIntegrationEventHandler;
import io.modularmonolith.modules.shipments.ShipmentsModule;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.database.ShipmentRow;
import io.modularmonolith.modules.shipments.database.ShipmentsReadQueries;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import io.modularmonolith.modules.shipments.features.CreateShipmentForOrder.CreateShipmentForOrderCommand;
import io.modularmonolith.modules.users.UsersModule;
import io.modularmonolith.modules.users.contracts.UserProfileUpdatedIntegrationEvent;
import io.modularmonolith.modules.users.contracts.UserRegisteredIntegrationEvent;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.database.UsersSchemaMigration;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.domain.users.User;
import io.modularmonolith.modules.users.domain.users.UserRegisteredDomainEvent;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.resttestclient.autoconfigure.AutoConfigureRestTestClient;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.client.EntityExchangeResult;
import org.springframework.test.web.servlet.client.ExchangeResult;
import org.springframework.test.web.servlet.client.RestTestClient;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

@ExtendWith(DatabaseConfiguredCondition.class)
@SpringBootTest(classes = ModularMonolithApplication.class, webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@AutoConfigureRestTestClient
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
class FullStackIntegrationTests {

    @Autowired
    private RestTestClient restClient;

    @Autowired
    private JdbcTemplate jdbcTemplate;

    @Autowired
    private TransactionTemplate transactionTemplate;

    @Autowired
    private EventBusDiagnostics eventBus;

    @Autowired
    private OutboxActivityTracker outboxTracker;

    @Autowired
    private OutboxSerializer outboxSerializer;

    @Autowired
    private OutboxOptions outboxOptions;

    @Autowired
    private List<ModuleSchemaMigration> migrations;

    @Autowired
    private List<OutboxProcessor> workers;

    @Autowired
    private ICatalogPublicApi catalogPublicApi;

    @Autowired
    private UsersModule usersFacade;

    @Autowired
    private OrdersModule ordersFacade;

    @Autowired
    private InventoryModule inventoryFacade;

    @Autowired
    private ShipmentsModule shipmentsFacade;

    @Autowired
    private AppEnvironmentConfig appConfig;

    @Test
    @Order(1)
    void systemHealthReadinessArchitectureOpenApiAndErrorPathsWork() {
        ResponseEntity<JsonNode> health = getForEntity("/health", JsonNode.class);
        assertEquals(HttpStatus.OK, health.getStatusCode());
        assertEquals("Healthy", health.getBody().get("status").asString());

        HttpHeaders traceHeaders = new HttpHeaders();
        String incomingTrace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        traceHeaders.set("traceparent", incomingTrace);
        ResponseEntity<JsonNode> ready = exchange("/ready", HttpMethod.GET, new HttpEntity<>(traceHeaders), JsonNode.class);
        assertEquals(HttpStatus.OK, ready.getStatusCode());
        assertEquals("Healthy", ready.getBody().get("status").asString());
        assertEquals(5, ready.getBody().get("checks").size());
        assertTrue(ready.getHeaders().getFirst("traceparent").contains("4bf92f3577b34da6a3ce929d0e0e4736"));

        ResponseEntity<JsonNode> arch = getForEntity("/api/system/architecture", JsonNode.class);
        assertEquals(HttpStatus.OK, arch.getStatusCode());
        assertEquals("Modular Monolith", arch.getBody().get("service").asString());
        assertEquals(5, arch.getBody().get("modules").size());
        String expectedTransport = "RabbitMq".equalsIgnoreCase(System.getenv("EventBus__Transport")) ? "rabbitmq" : "in-memory";
        assertEquals(expectedTransport, arch.getBody().get("messagingTransport").asString());
        assertEquals(expectedTransport, arch.getBody().get("eventBus").get("transport").asString());
        // Anonymous: no OTLP endpoint and no dead letters (error text) are exposed.
        assertFalse(arch.getBody().toString().contains("otlpEndpoint"));
        assertFalse(arch.getBody().get("eventBus").has("deadLetters"));

        ResponseEntity<JsonNode> personas = getForEntity("/api/system/demo-personas", JsonNode.class);
        assertEquals(HttpStatus.OK, personas.getStatusCode());
        assertEquals(4, personas.getBody().size());

        ResponseEntity<JsonNode> openapi = getForEntity("/openapi/v1.json", JsonNode.class);
        assertEquals(HttpStatus.OK, openapi.getStatusCode());
        assertEquals("3.0.3", openapi.getBody().get("openapi").asString());
        int operations = 0;
        for (JsonNode pathItem : openapi.getBody().get("paths")) {
            operations += pathItem.size();
        }
        assertEquals(42, operations, "35 module routes + 6 system routes + the OpenAPI document");

        // Dead letters: listing needs system:read, replay needs system:manage; 401 -> 403 -> 404
        assertEquals(HttpStatus.UNAUTHORIZED,
                getForEntity("/api/system/event-bus/dead-letters", String.class).getStatusCode());
        String dlPath = "/api/system/event-bus/dead-letters/" + UUID.randomUUID() + "/replay";
        assertEquals(HttpStatus.UNAUTHORIZED, postForEntity(dlPath, null, String.class).getStatusCode());

        String buyerToken = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();
        assertEquals(HttpStatus.FORBIDDEN,
                exchange(dlPath, HttpMethod.POST, authEntity(buyerToken, null), String.class).getStatusCode());

        assertEquals(HttpStatus.FORBIDDEN, exchange("/api/system/event-bus/dead-letters", HttpMethod.GET,
                authEntity(buyerToken, null), String.class).getStatusCode());
        String catalogManagerToken = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        ResponseEntity<JsonNode> deadLetters = exchange("/api/system/event-bus/dead-letters", HttpMethod.GET,
                authEntity(catalogManagerToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, deadLetters.getStatusCode());
        assertTrue(deadLetters.getBody().isArray());
        assertEquals(HttpStatus.FORBIDDEN,
                exchange(dlPath, HttpMethod.POST, authEntity(catalogManagerToken, null), String.class).getStatusCode());

        String adminToken = login("admin@example.com", "Demo!Admin123").get("accessToken").asString();
        assertEquals(HttpStatus.NOT_FOUND,
                exchange(dlPath, HttpMethod.POST, authEntity(adminToken, null), String.class).getStatusCode());

        ResponseEntity<JsonNode> badUuid = exchange(
                "/api/system/event-bus/dead-letters/not-a-uuid/replay",
                HttpMethod.POST,
                authEntity(adminToken, null),
                JsonNode.class);
        assertEquals(HttpStatus.NOT_FOUND, badUuid.getStatusCode());

        // Unknown route -> 404 ProblemDetails
        ResponseEntity<JsonNode> missing = getForEntity("/api/does-not-exist", JsonNode.class);
        assertEquals(HttpStatus.NOT_FOUND, missing.getStatusCode());

        // Malformed JSON -> 400 ProblemDetails
        HttpHeaders jsonHeaders = new HttpHeaders();
        jsonHeaders.setContentType(MediaType.APPLICATION_JSON);
        ResponseEntity<JsonNode> malformed = postForEntity(
                "/api/users/login", new HttpEntity<>("{broken-json", jsonHeaders), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, malformed.getStatusCode());

        // Migrations are idempotent and zero tables exist in public schema
        for (ModuleSchemaMigration m : migrations) {
            m.migrate();
        }
        WorkspaceBootstrap.verifyZeroPublicSchemaTables(jdbcTemplate);
    }

    @Test
    @Order(2)
    void usersAuthRbacProfileSyncAndExternalOidcProvisioningWork() {
        String adminToken = login("admin@example.com", "Demo!Admin123").get("accessToken").asString();
        String buyerToken = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();

        // Login error paths
        ResponseEntity<JsonNode> badPwd = postForEntity("/api/users/login",
                Map.of("email", "admin@example.com", "password", "Wrong!Pass123"), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, badPwd.getStatusCode());
        ResponseEntity<JsonNode> unknownEmail = postForEntity("/api/users/login",
                Map.of("email", "ghost@example.com", "password", "Demo!Admin123"), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, unknownEmail.getStatusCode());
        ResponseEntity<JsonNode> invalidEmail = postForEntity("/api/users/login",
                Map.of("email", "not-an-email", "password", ""), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, invalidEmail.getStatusCode());
        assertTrue(invalidEmail.getBody().has("errors"));

        // Register new user, duplicate -> 409, invalid -> 400
        String uniqueEmail = "alice." + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
        ResponseEntity<JsonNode> regOk = postForEntity("/api/users/register", Map.of(
                "email", uniqueEmail,
                "password", "Demo!Alice123",
                "firstName", "Alice",
                "lastName", "Morgan"), JsonNode.class);
        assertEquals(HttpStatus.CREATED, regOk.getStatusCode());
        UUID aliceId = UUID.fromString(regOk.getBody().get("userId").asString());

        ResponseEntity<JsonNode> regDup = postForEntity("/api/users/register", Map.of(
                "email", uniqueEmail,
                "password", "Demo!Alice123",
                "firstName", "Alice",
                "lastName", "Morgan"), JsonNode.class);
        assertEquals(HttpStatus.CONFLICT, regDup.getStatusCode());

        ResponseEntity<JsonNode> regBad = postForEntity("/api/users/register", Map.of(
                "email", "bad",
                "password", "123",
                "firstName", "",
                "lastName", ""), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, regBad.getStatusCode());

        awaitAllMessagingIdle();

        String aliceToken = login(uniqueEmail, "Demo!Alice123").get("accessToken").asString();

        // /api/users/me -> 401 unauth, 200 auth
        assertEquals(HttpStatus.UNAUTHORIZED, getForEntity("/api/users/me", String.class).getStatusCode());
        ResponseEntity<JsonNode> me = exchange("/api/users/me", HttpMethod.GET, authEntity(aliceToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, me.getStatusCode());
        assertEquals(uniqueEmail, me.getBody().get("email").asString());

        // /api/users/me/profile -> 400 validation, 204 update, propagates UserProfileUpdated to Orders
        ResponseEntity<JsonNode> badProfile = exchange("/api/users/me/profile", HttpMethod.PUT,
                authEntity(aliceToken, Map.of("firstName", "", "lastName", "")), JsonNode.class);
        assertEquals(HttpStatus.BAD_REQUEST, badProfile.getStatusCode());

        ResponseEntity<Void> updProfile = exchange("/api/users/me/profile", HttpMethod.PUT,
                authEntity(aliceToken, Map.of("firstName", "Alicia", "lastName", "Vega")), Void.class);
        assertEquals(HttpStatus.NO_CONTENT, updProfile.getStatusCode());
        awaitAllMessagingIdle();
        Map<String, Object> aliceCustomer = customerRow(aliceId);
        assertEquals(uniqueEmail, aliceCustomer.get("email"));
        assertEquals("Alicia", aliceCustomer.get("first_name"));
        assertEquals("Vega", aliceCustomer.get("last_name"));
        assertNotNull(aliceCustomer.get("profile_updated_at_utc"));

        // /api/users -> 403 for buyer, 200 for admin
        assertEquals(HttpStatus.FORBIDDEN,
                exchange("/api/users", HttpMethod.GET, authEntity(buyerToken, null), String.class).getStatusCode());
        ResponseEntity<JsonNode> allUsers = exchange("/api/users", HttpMethod.GET, authEntity(adminToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, allUsers.getStatusCode());
        assertTrue(allUsers.getBody().get("totalCount").asInt() >= 5);
        assertEquals(1, allUsers.getBody().get("page").asInt());
        JsonNode usersPage = exchange("/api/users?page=2&pageSize=1", HttpMethod.GET, authEntity(adminToken, null), JsonNode.class)
                .getBody();
        assertEquals(1, usersPage.get("items").size());
        assertTrue(usersPage.get("hasPreviousPage").asBoolean());

        // /api/users/{id}/role -> 403 buyer, 400 invalid role, 404 unknown user, 204 valid change
        assertEquals(HttpStatus.FORBIDDEN,
                exchange("/api/users/" + aliceId + "/role", HttpMethod.PUT,
                        authEntity(buyerToken, Map.of("roleName", "Admin")), String.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST,
                exchange("/api/users/" + aliceId + "/role", HttpMethod.PUT,
                        authEntity(adminToken, Map.of("roleName", "NonExistent")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST,
                exchange("/api/users/" + aliceId + "/role", HttpMethod.PUT,
                        authEntity(adminToken, Map.of("roleName", "")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND,
                exchange("/api/users/" + UUID.randomUUID() + "/role", HttpMethod.PUT,
                        authEntity(adminToken, Map.of("roleName", "CatalogManager")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT,
                exchange("/api/users/" + aliceId + "/role", HttpMethod.PUT,
                        authEntity(adminToken, Map.of("roleName", "CatalogManager")), Void.class).getStatusCode());

        // External OIDC JIT provisioning (new user, repeat by identityId, link by existing email)
        String extSub = "oidc|user-" + UUID.randomUUID().toString().substring(0, 8);
        String extEmail = "oidc." + UUID.randomUUID().toString().substring(0, 8) + "@corp.io";
        Result<PermissionsResponse> ext1 = usersFacade.getOrProvisionExternalUser(
                new ExternalIdentityInfo(extSub, extEmail, "Oidc", "Member"));
        assertTrue(ext1.isSuccess());
        assertTrue(ext1.value().permissions().contains("orders:create"));

        // Second call hits existing by identityId
        Result<PermissionsResponse> ext2 = usersFacade.getOrProvisionExternalUser(
                new ExternalIdentityInfo(extSub, extEmail, "Oidc", "Member"));
        assertTrue(ext2.isSuccess());
        assertEquals(ext1.value().userId(), ext2.value().userId());

        // An email collision must leave the local account owned by its original identity.
        String linkedSub = "oidc|linked-" + UUID.randomUUID().toString().substring(0, 8);
        Result<PermissionsResponse> extLinked = usersFacade.getOrProvisionExternalUser(
                new ExternalIdentityInfo(linkedSub, uniqueEmail, "Alicia", "Vega"));
        assertTrue(extLinked.isFailure());
        assertTrue(usersFacade.getUserPermissions(linkedSub).isFailure());

        // Validation failure on external provision
        Result<PermissionsResponse> extBad = usersFacade.getOrProvisionExternalUser(
                new ExternalIdentityInfo("", "", "", ""));
        assertTrue(extBad.isFailure());
        awaitAllMessagingIdle();
    }

    @Test
    @Order(3)
    void catalogLifecyclePublicApiAndInventoryOperationsWorkEndToEnd() {
        String catalogToken = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String warehouseToken = login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString();
        String buyerToken = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();

        // Categories: list, create, duplicate 409, invalid 400, forbidden 403
        ResponseEntity<JsonNode> cats = getForEntity("/api/catalog/categories", JsonNode.class);
        assertEquals(HttpStatus.OK, cats.getStatusCode());
        assertTrue(cats.getBody().size() >= 3);

        String slug = "power-units-" + UUID.randomUUID().toString().substring(0, 6);
        assertEquals(HttpStatus.FORBIDDEN, exchange("/api/catalog/categories", HttpMethod.POST,
                authEntity(buyerToken, Map.of("slug", slug, "name", "Power", "description", "Desc")), String.class).getStatusCode());

        ResponseEntity<JsonNode> catCreated = exchange("/api/catalog/categories", HttpMethod.POST,
                authEntity(catalogToken, Map.of("slug", slug, "name", "Power Distribution", "description", "Rack PDUs")), JsonNode.class);
        assertEquals(HttpStatus.CREATED, catCreated.getStatusCode());
        UUID categoryId = UUID.fromString(catCreated.getBody().get("categoryId").asString());

        assertEquals(HttpStatus.CONFLICT, exchange("/api/catalog/categories", HttpMethod.POST,
                authEntity(catalogToken, Map.of("slug", slug, "name", "Dup", "description", "")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/catalog/categories", HttpMethod.POST,
                authEntity(catalogToken, Map.of("slug", "bad slug!", "name", "", "description", "")), JsonNode.class).getStatusCode());

        // Create Draft product -> test validation, missing category 404, duplicate SKU 409
        String sku = "PDU-" + UUID.randomUUID().toString().substring(0, 6).toUpperCase();
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/catalog/products", HttpMethod.POST,
                authEntity(catalogToken, Map.of(
                        "categoryId", categoryId,
                        "sku", "bad sku!",
                        "name", "",
                        "unitPrice", 0,
                        "currency", "US",
                        "weightGrams", 0)), JsonNode.class).getStatusCode());

        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/catalog/products", HttpMethod.POST,
                authEntity(catalogToken, Map.of(
                        "categoryId", UUID.randomUUID(),
                        "sku", sku,
                        "name", "Smart PDU",
                        "unitPrice", 450.00,
                        "currency", "USD",
                        "weightGrams", 2500,
                        "publishImmediately", false)), JsonNode.class).getStatusCode());

        ResponseEntity<JsonNode> draftResp = exchange("/api/catalog/products", HttpMethod.POST,
                authEntity(catalogToken, Map.of(
                        "categoryId", categoryId,
                        "sku", sku,
                        "name", "Smart PDU 30A",
                        "description", "Metered rack PDU",
                        "unitPrice", 450.00,
                        "currency", "USD",
                        "weightGrams", 2500,
                        "publishImmediately", false)), JsonNode.class);
        assertEquals(HttpStatus.CREATED, draftResp.getStatusCode());
        UUID productId = UUID.fromString(draftResp.getBody().get("productId").asString());

        assertEquals(HttpStatus.CONFLICT, exchange("/api/catalog/products", HttpMethod.POST,
                authEntity(catalogToken, Map.of(
                        "categoryId", categoryId,
                        "sku", sku,
                        "name", "Dup PDU",
                        "unitPrice", 450.00,
                        "currency", "USD",
                        "weightGrams", 2500,
                        "publishImmediately", false)), JsonNode.class).getStatusCode());

        // PublicApi ignores draft products & handles empty input
        assertTrue(catalogPublicApi.getActiveProductsByIds(List.of()).isEmpty());
        assertTrue(catalogPublicApi.getActiveProductsByIds(List.of(productId)).isEmpty());

        // Search & GetById
        ResponseEntity<JsonNode> byId = getForEntity("/api/catalog/products/" + productId, JsonNode.class);
        assertEquals(HttpStatus.OK, byId.getStatusCode());
        assertEquals("Draft", byId.getBody().get("status").asString());
        assertEquals(HttpStatus.NOT_FOUND,
                getForEntity("/api/catalog/products/" + UUID.randomUUID(), JsonNode.class).getStatusCode());

        ResponseEntity<JsonNode> search = getForEntity(
                "/api/catalog/products?search=" + sku + "&categoryId=" + categoryId + "&status=Draft&page=1&pageSize=10",
                JsonNode.class);
        assertEquals(HttpStatus.OK, search.getStatusCode());
        assertEquals(1, search.getBody().get("items").size());

        // Update details -> 204, 400, 404
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/catalog/products/" + productId, HttpMethod.PUT,
                authEntity(catalogToken, Map.of("name", "Smart PDU 30A Pro", "description", "Updated", "weightGrams", 2600)),
                Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/catalog/products/" + productId, HttpMethod.PUT,
                authEntity(catalogToken, Map.of("name", "", "description", "", "weightGrams", 0)), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/catalog/products/" + UUID.randomUUID(), HttpMethod.PUT,
                authEntity(catalogToken, Map.of("name", "X", "description", "Y", "weightGrams", 10)), JsonNode.class).getStatusCode());

        // Publish -> 204, re-publish -> 409, unknown -> 404
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/catalog/products/" + productId + "/publish",
                HttpMethod.POST, authEntity(catalogToken, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, exchange("/api/catalog/products/" + productId + "/publish",
                HttpMethod.POST, authEntity(catalogToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/catalog/products/" + UUID.randomUUID() + "/publish",
                HttpMethod.POST, authEntity(catalogToken, null), JsonNode.class).getStatusCode());

        // PublicApi now returns active snapshot
        Map<UUID, ProductSnapshot> activeMap = catalogPublicApi.getActiveProductsByIds(Set.of(productId));
        assertEquals(1, activeMap.size());
        assertEquals(sku, activeMap.get(productId).sku());

        // Update price -> 204 (publishes ProductPriceUpdatedIntegrationEvent), 400, 404
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/catalog/products/" + productId + "/price",
                HttpMethod.PUT, authEntity(catalogToken, Map.of("unitPrice", 495.50)), Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/catalog/products/" + productId + "/price",
                HttpMethod.PUT, authEntity(catalogToken, Map.of("unitPrice", -10)), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/catalog/products/" + UUID.randomUUID() + "/price",
                HttpMethod.PUT, authEntity(catalogToken, Map.of("unitPrice", 100)), JsonNode.class).getStatusCode());

        awaitAllMessagingIdle();

        // Inventory provisioned via ProductPublishedIntegrationEvent!
        ResponseEntity<JsonNode> stockItem = getForEntity("/api/inventory/stock/" + productId, JsonNode.class);
        assertEquals(HttpStatus.OK, stockItem.getStatusCode());
        // Catalog no longer owns stock: a published product starts empty and the warehouse stocks it.
        assertEquals(0, stockItem.getBody().get("quantityOnHand").asInt());
        assertEquals(0, stockItem.getBody().get("reorderThreshold").asInt());
        stockProduct(warehouseToken, productId, 10, 3);
        assertEquals(10, getForEntity("/api/inventory/stock/" + productId, JsonNode.class)
                .getBody().get("quantityOnHand").asInt());
        assertEquals(HttpStatus.NOT_FOUND,
                getForEntity("/api/inventory/stock/" + UUID.randomUUID(), JsonNode.class).getStatusCode());

        ResponseEntity<JsonNode> allStock = getForEntity("/api/inventory/stock", JsonNode.class);
        assertEquals(HttpStatus.OK, allStock.getStatusCode());
        assertTrue(allStock.getBody().get("totalCount").asInt() >= 6);
        assertEquals(25, allStock.getBody().get("pageSize").asInt());
        JsonNode stockPage = getForEntity("/api/inventory/stock?page=2&pageSize=2", JsonNode.class).getBody();
        assertEquals(2, stockPage.get("items").size());
        assertTrue(stockPage.get("hasPreviousPage").asBoolean());

        ResponseEntity<JsonNode> lowStock = getForEntity("/api/inventory/stock?lowStockOnly=true", JsonNode.class);
        assertEquals(HttpStatus.OK, lowStock.getStatusCode());

        // Restock -> 204, 400, 404, 403
        assertEquals(HttpStatus.FORBIDDEN, exchange("/api/inventory/stock/" + productId + "/restock",
                HttpMethod.POST, authEntity(buyerToken, Map.of("quantity", 5, "reference", "PO-1")), String.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/inventory/stock/" + productId + "/restock",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("quantity", 5, "reference", "PO-2026-01")), Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/inventory/stock/" + productId + "/restock",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("quantity", 0, "reference", "bad")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/inventory/stock/" + UUID.randomUUID() + "/restock",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("quantity", 5, "reference", "missing")), JsonNode.class).getStatusCode());

        // Malformed body on functional inventory route -> 400
        HttpHeaders badJsonHeaders = new HttpHeaders();
        badJsonHeaders.setBearerAuth(warehouseToken);
        badJsonHeaders.setContentType(MediaType.APPLICATION_JSON);
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/inventory/stock/" + productId + "/restock",
                HttpMethod.POST, new HttpEntity<>("{oops", badJsonHeaders), JsonNode.class).getStatusCode());

        // Adjust -> 204 (triggers low stock alert when <= threshold), 400 blank reason, 404 missing, 400/conflict negative on-hand
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/inventory/stock/" + productId + "/adjust",
                HttpMethod.PUT, authEntity(warehouseToken, Map.of("quantityDelta", -13, "reorderThreshold", 4, "reason", "Cycle count")),
                Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/inventory/stock/" + productId + "/adjust",
                HttpMethod.PUT, authEntity(warehouseToken, Map.of("quantityDelta", -100, "reason", "Too negative")),
                JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/inventory/stock/" + productId + "/adjust",
                HttpMethod.PUT, authEntity(warehouseToken, Map.of("quantityDelta", 1, "reason", "")),
                JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/inventory/stock/" + UUID.randomUUID() + "/adjust",
                HttpMethod.PUT, authEntity(warehouseToken, Map.of("quantityDelta", 1, "reason", "Missing")),
                JsonNode.class).getStatusCode());

        awaitAllMessagingIdle();

        // Movements -> 401 unauth, 200 warehouse (both filtered and unfiltered)
        assertEquals(HttpStatus.UNAUTHORIZED,
                getForEntity("/api/inventory/movements", String.class).getStatusCode());
        ResponseEntity<JsonNode> movements = exchange(
                "/api/inventory/movements?productId=" + productId + "&limit=20",
                HttpMethod.GET, authEntity(warehouseToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, movements.getStatusCode());
        assertTrue(movements.getBody().size() >= 3);
        ResponseEntity<JsonNode> allMovements = exchange(
                "/api/inventory/movements", HttpMethod.GET, authEntity(warehouseToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, allMovements.getStatusCode());
        assertTrue(allMovements.getBody().size() >= 3);

        // Discontinue product -> propagates to Inventory -> restock forbidden
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/catalog/products/" + productId + "/discontinue",
                HttpMethod.POST, authEntity(catalogToken, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/catalog/products/" + productId + "/discontinue",
                HttpMethod.POST, authEntity(catalogToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/catalog/products/" + UUID.randomUUID() + "/discontinue",
                HttpMethod.POST, authEntity(catalogToken, null), JsonNode.class).getStatusCode());

        awaitAllMessagingIdle();

        ResponseEntity<JsonNode> discStock = getForEntity("/api/inventory/stock/" + productId, JsonNode.class);
        assertTrue(discStock.getBody().get("isDiscontinued").asBoolean());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/inventory/stock/" + productId + "/restock",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("quantity", 2, "reference", "Blocked")), JsonNode.class).getStatusCode());
    }

    @Test
    @Order(4)
    void ordersAndShipmentsSagasHappyPathRejectionCancellationAndErrorsWork() {
        String adminToken = login("admin@example.com", "Demo!Admin123").get("accessToken").asString();
        String catalogToken = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String warehouseToken = login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString();
        String buyerToken = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();

        UUID categoryId = UUID.fromString(
                getForEntity("/api/catalog/categories", JsonNode.class).getBody().get(0).get("id").asString());

        // Create two active products: one USD with 10 stock, one EUR with 5 stock
        UUID usdProdId = createPublishedProduct(catalogToken, categoryId,
                "SAG-USD-" + UUID.randomUUID().toString().substring(0, 6).toUpperCase(),
                "Saga Blade USD", new BigDecimal("250.00"), "USD", 10, 2);
        UUID eurProdId = createPublishedProduct(catalogToken, categoryId,
                "SAG-EUR-" + UUID.randomUUID().toString().substring(0, 6).toUpperCase(),
                "Saga Blade EUR", new BigDecimal("220.00"), "EUR", 5, 1);
        awaitAllMessagingIdle();

        // Validation & domain error paths on POST /api/orders
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of("shippingStreet", "", "items", List.of())), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of(
                        "shippingStreet", "1 Main St", "shippingCity", "Austin",
                        "shippingCountry", "USA", "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", UUID.randomUUID(), "quantity", 1)))),
                JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of(
                        "shippingStreet", "1 Main St", "shippingCity", "Austin",
                        "shippingCountry", "USA", "shippingPostalCode", "78701",
                        "items", List.of(
                                Map.of("productId", usdProdId, "quantity", 1),
                                Map.of("productId", eurProdId, "quantity", 1)))),
                JsonNode.class).getStatusCode());

        // Fallback customer auto-creation via OrdersModule when customer not yet projected
        UUID ghostCustId = UUID.randomUUID();
        assertTrue(ordersFacade.placeOrder(new PlaceOrderCommand(
                ghostCustId, "", "Ghost", "1 St", "NYC", "USA", "10001",
                List.of(new PlaceOrderLineRequest(usdProdId, 1)))).isFailure());
        Result<UUID> fallbackOrder = ordersFacade.placeOrder(new PlaceOrderCommand(
                ghostCustId, "ghost@example.com", "", "1 St", "NYC", "USA", "10001",
                List.of(new PlaceOrderLineRequest(usdProdId, 1))));
        assertTrue(fallbackOrder.isSuccess());
        awaitAllMessagingIdle();
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/orders/" + fallbackOrder.value(), HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/orders/" + fallbackOrder.value() + "/cancel", HttpMethod.POST,
                authEntity(buyerToken, Map.of("reason", "Owner check")), JsonNode.class).getStatusCode());
        UUID otherShipmentId = jdbcTemplate.queryForObject("SELECT id FROM shipments.shipments WHERE order_id = ?", UUID.class, fallbackOrder.value());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + otherShipmentId, HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getStatusCode());
        JsonNode visible = exchange("/api/shipments", HttpMethod.GET, authEntity(buyerToken, null), JsonNode.class).getBody();
        assertNotNull(visible);
        assertFalse(visible.toString().contains(otherShipmentId.toString()));

        // 1) HAPPY PATH SAGA: Place order with duplicate lines consolidated (qty 1 + 2 = 3)
        ResponseEntity<JsonNode> placed = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of(
                        "recipientName", "Warehouse Receiving",
                        "shippingStreet", "100 Market St",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(
                                Map.of("productId", usdProdId, "quantity", 1),
                                Map.of("productId", usdProdId, "quantity", 2)))),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, placed.getStatusCode());
        UUID happyOrderId = UUID.fromString(placed.getBody().get("orderId").asString());
        awaitAllMessagingIdle();

        ResponseEntity<JsonNode> happyOrder = exchange("/api/orders/" + happyOrderId, HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, happyOrder.getStatusCode());
        assertEquals("Confirmed", happyOrder.getBody().get("status").asString());
        assertEquals("Warehouse Receiving", jdbcTemplate.queryForObject(
                "SELECT recipient_name FROM shipments.shipments WHERE order_id = ?", String.class, happyOrderId));
        assertEquals(0, new BigDecimal("750.00").compareTo(happyOrder.getBody().get("totalAmount").decimalValue()));
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/orders/" + UUID.randomUUID(), HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getStatusCode());

        JsonNode buyerOverview = exchange("/api/orders/overview", HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getBody();
        UUID buyerId = UUID.fromString(happyOrder.getBody().get("customerId").asString());
        assertEquals(jdbcTemplate.queryForObject("SELECT COUNT(*) FROM orders.orders WHERE customer_id = ?", Integer.class, buyerId),
                buyerOverview.get("totalOrders").asInt());
        assertFalse(exchange("/api/orders?mineOnly=false", HttpMethod.GET, authEntity(buyerToken, null), JsonNode.class)
                .getBody().toString().contains(fallbackOrder.value().toString()));

        // Orders queries & overview
        assertEquals(HttpStatus.OK, exchange("/api/orders?mineOnly=true&status=Confirmed&page=1&pageSize=10",
                HttpMethod.GET, authEntity(buyerToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.OK, exchange("/api/orders?page=bad&pageSize=bad",
                HttpMethod.GET, authEntity(adminToken, null), JsonNode.class).getStatusCode());
        ResponseEntity<JsonNode> overview = exchange("/api/orders/overview", HttpMethod.GET,
                authEntity(adminToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, overview.getStatusCode());
        assertTrue(overview.getBody().get("totalOrders").asInt() >= 2);

        // Find shipment created by OrderStockReservedIntegrationEvent
        UUID shipmentId = findShipmentIdForOrder(warehouseToken, happyOrderId);
        assertNotNull(shipmentId);
        assertEquals(HttpStatus.OK, exchange("/api/shipments?status=Pending", HttpMethod.GET,
                authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.OK, exchange("/api/shipments/" + shipmentId, HttpMethod.GET,
                authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + UUID.randomUUID(), HttpMethod.GET,
                authEntity(warehouseToken, null), JsonNode.class).getStatusCode());

        // Shipment lifecycle: deliver too early -> 409; start-picking -> 204; repeat -> 409; pack -> 204; dispatch -> 204
        assertEquals(HttpStatus.CONFLICT, exchange("/api/shipments/" + shipmentId + "/deliver",
                HttpMethod.POST, authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + UUID.randomUUID() + "/start-picking",
                HttpMethod.POST, authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/start-picking",
                HttpMethod.POST, authEntity(warehouseToken, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, exchange("/api/shipments/" + shipmentId + "/start-picking",
                HttpMethod.POST, authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + UUID.randomUUID() + "/pack",
                HttpMethod.POST, authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/pack",
                HttpMethod.POST, authEntity(warehouseToken, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, exchange("/api/shipments/" + shipmentId + "/dispatch",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("carrier", "", "trackingCode", "")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + UUID.randomUUID() + "/dispatch",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("carrier", "FedEx", "trackingCode", "FDX-1")), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/dispatch",
                HttpMethod.POST, authEntity(warehouseToken, Map.of("carrier", "DHL Express", "trackingCode", "DHL-888")), Void.class).getStatusCode());
        awaitAllMessagingIdle();

        // Order is now Shipped (and cannot be cancelled -> 409) & Inventory committed on-hand reduction
        JsonNode shippedOrder = exchange("/api/orders/" + happyOrderId, HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getBody();
        assertEquals("Shipped", shippedOrder.get("status").asString());
        assertEquals("DHL Express", shippedOrder.get("carrier").asString());
        assertEquals("DHL-888", shippedOrder.get("trackingCode").asString());
        assertEquals(HttpStatus.CONFLICT, exchange("/api/orders/" + happyOrderId + "/cancel",
                HttpMethod.POST, authEntity(buyerToken, Map.of("reason", "Too late")), JsonNode.class).getStatusCode());

        // Deliver shipment -> Order becomes Delivered
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/shipments/" + UUID.randomUUID() + "/deliver",
                HttpMethod.POST, authEntity(warehouseToken, null), JsonNode.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/deliver",
                HttpMethod.POST, authEntity(warehouseToken, null), Void.class).getStatusCode());
        awaitAllMessagingIdle();

        JsonNode deliveredOrder = exchange("/api/orders/" + happyOrderId, HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getBody();
        assertEquals("Delivered", deliveredOrder.get("status").asString());

        // 2) STOCK SHORTAGE REJECTION SAGA
        ResponseEntity<JsonNode> shortageOrderResp = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of(
                        "recipientName", "Warehouse Receiving",
                        "shippingStreet", "100 Market St",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", usdProdId, "quantity", 999)))),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, shortageOrderResp.getStatusCode());
        UUID shortageOrderId = UUID.fromString(shortageOrderResp.getBody().get("orderId").asString());
        awaitAllMessagingIdle();

        JsonNode shortageOrder = exchange("/api/orders/" + shortageOrderId, HttpMethod.GET,
                authEntity(buyerToken, null), JsonNode.class).getBody();
        assertEquals("StockRejected", shortageOrder.get("status").asString());
        assertFalse(shortageOrder.get("rejectionReason").asString().isBlank());

        // 3) ORDER CANCELLATION SAGA (releases stock & cancels shipment)
        int availBeforeCancelOrder = getForEntity("/api/inventory/stock/" + usdProdId, JsonNode.class)
                .getBody().get("availableQuantity").asInt();

        ResponseEntity<JsonNode> cancelTargetResp = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyerToken, Map.of(
                        "recipientName", "Warehouse Receiving",
                        "shippingStreet", "100 Market St",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", usdProdId, "quantity", 2)))),
                JsonNode.class);
        UUID cancelOrderId = UUID.fromString(cancelTargetResp.getBody().get("orderId").asString());
        awaitAllMessagingIdle();

        UUID cancelledShipmentId = findShipmentIdForOrder(warehouseToken, cancelOrderId);
        assertNotNull(cancelledShipmentId);

        // Cancel with empty body (exercises readOptionalBody len==0 path)
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/orders/" + cancelOrderId + "/cancel",
                HttpMethod.POST, authEntity(buyerToken, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, exchange("/api/orders/" + UUID.randomUUID() + "/cancel",
                HttpMethod.POST, authEntity(buyerToken, Map.of("reason", "Missing")), JsonNode.class).getStatusCode());
        awaitAllMessagingIdle();

        int availAfterCancel = getForEntity("/api/inventory/stock/" + usdProdId, JsonNode.class)
                .getBody().get("availableQuantity").asInt();
        assertEquals(availBeforeCancelOrder, availAfterCancel);

        JsonNode cancelledShp = exchange("/api/shipments/" + cancelledShipmentId, HttpMethod.GET,
                authEntity(warehouseToken, null), JsonNode.class).getBody();
        assertEquals("Cancelled", cancelledShp.get("status").asString());
    }

    @Test
    @Order(5)
    void concurrentForUpdateReservationPreventsOversellingAndInboxIsIdempotent() throws Exception {
        String catalogToken = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String buyerToken = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();

        UUID categoryId = UUID.fromString(
                getForEntity("/api/catalog/categories", JsonNode.class).getBody().get(0).get("id").asString());

        // Single-unit scarce SKU
        UUID scarceProdId = createPublishedProduct(catalogToken, categoryId,
                "SCARCE-" + UUID.randomUUID().toString().substring(0, 6).toUpperCase(),
                "Scarce 1-Unit Node", new BigDecimal("999.00"), "USD", 1, 1);
        awaitAllMessagingIdle();

        int threads = 6;
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch go = new CountDownLatch(1);
        List<Future<UUID>> futures = new ArrayList<>();
        try (ExecutorService pool = Executors.newFixedThreadPool(threads)) {
            for (int i = 0; i < threads; i++) {
                futures.add(pool.submit(() -> {
                    ready.countDown();
                    go.await(5, TimeUnit.SECONDS);
                    ResponseEntity<JsonNode> r = exchange("/api/orders", HttpMethod.POST,
                            authEntity(buyerToken, Map.of(
                                    "recipientName", "Race Buyer",
                                    "shippingStreet", "1 Race Way",
                                    "shippingCity", "Austin",
                                    "shippingCountry", "USA",
                                    "shippingPostalCode", "78701",
                                    "items", List.of(Map.of("productId", scarceProdId, "quantity", 1)))),
                            JsonNode.class);
                    assertEquals(HttpStatus.CREATED, r.getStatusCode());
                    return UUID.fromString(r.getBody().get("orderId").asString());
                }));
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            go.countDown();

            List<UUID> orderIds = new ArrayList<>(threads);
            for (Future<UUID> f : futures) {
                orderIds.add(f.get(15, TimeUnit.SECONDS));
            }
            awaitAllMessagingIdle();

            int confirmed = 0;
            int rejected = 0;
            for (UUID oid : orderIds) {
                String status = exchange("/api/orders/" + oid, HttpMethod.GET,
                        authEntity(buyerToken, null), JsonNode.class).getBody().get("status").asString();
                if ("Confirmed".equals(status)) {
                    confirmed++;
                } else if ("StockRejected".equals(status)) {
                    rejected++;
                }
            }
            assertEquals(1, confirmed, "Exactly 1 concurrent order must win the single unit via FOR UPDATE");
            assertEquals(threads - 1, rejected, "All other concurrent orders must be StockRejected");

            JsonNode stockAfter = getForEntity("/api/inventory/stock/" + scarceProdId, JsonNode.class).getBody();
            assertEquals(1, stockAfter.get("quantityReserved").asInt());
            assertEquals(0, stockAfter.get("availableQuantity").asInt());
        }

        // Claim-first inbox: concurrent duplicates run the handler once; a failure rolls the claim back.
        AtomicInteger calls = new AtomicInteger();
        class ProfileUpdateHandler implements io.modularmonolith.common.eventbus.IIntegrationEventHandler<UserProfileUpdatedIntegrationEvent> {
            @Override
            public Class<UserProfileUpdatedIntegrationEvent> eventType() {
                return UserProfileUpdatedIntegrationEvent.class;
            }

            @Override
            public void handle(UserProfileUpdatedIntegrationEvent event) {
                if ("THROW".equals(event.firstName())) {
                    throw new IllegalStateException("Simulated inbox failure");
                }
                calls.incrementAndGet();
            }
        }
        var innerHandler = new ProfileUpdateHandler();
        Inbox inbox = new Inbox(OrdersSchemaMigration.SCHEMA, jdbcTemplate, transactionTemplate, outboxSerializer);
        String consumer = "orders.test-profile-updated";

        UUID dupEventId = UUID.randomUUID();
        UserProfileUpdatedIntegrationEvent ev = new UserProfileUpdatedIntegrationEvent(
                dupEventId, Instant.now(), UUID.randomUUID(), "first@example.com", "First", "Last");
        int duplicates = 8;
        CountDownLatch start = new CountDownLatch(1);
        List<Future<Boolean>> runs = new ArrayList<>();
        try (ExecutorService pool = Executors.newFixedThreadPool(duplicates)) {
            for (int i = 0; i < duplicates; i++) {
                runs.add(pool.submit(() -> {
                    start.await(5, TimeUnit.SECONDS);
                    return inbox.consume(consumer, ev, innerHandler);
                }));
            }
            start.countDown();
            int ran = 0;
            for (Future<Boolean> run : runs) {
                ran += run.get(15, TimeUnit.SECONDS) ? 1 : 0;
            }
            assertEquals(1, ran);
        }
        assertEquals(1, calls.get());
        assertFalse(inbox.consume(consumer, ev, innerHandler));
        assertEquals(1, calls.get());
        assertEquals(consumer, jdbcTemplate.queryForObject(
                "SELECT name FROM orders.inbox_message_consumers WHERE inbox_message_id = ?", String.class, dupEventId));
        assertEquals("user-profile-updated", jdbcTemplate.queryForObject(
                "SELECT type FROM orders.inbox_messages WHERE id = ?", String.class, dupEventId));

        UserProfileUpdatedIntegrationEvent failEv = new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), Instant.now(), UUID.randomUUID(), "throw@example.com", "THROW", "Last");
        IllegalStateException failure = org.junit.jupiter.api.Assertions.assertThrows(
                IllegalStateException.class, () -> inbox.consume(consumer, failEv, innerHandler));
        assertEquals("Simulated inbox failure", failure.getMessage());
        assertEquals(0, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.inbox_message_consumers WHERE inbox_message_id = ?", Integer.class, failEv.id()));
    }

    @Test
    @Order(6)
    void cancellationBeforeCreationPreventsLateReservationAndShipment() {
        UUID orderId = UUID.randomUUID();
        UUID customerId = UUID.randomUUID();
        assertTrue(inventoryFacade.releaseOrderStock(new ReleaseOrderStockCommand(orderId, "ORD-TEST")).isSuccess());
        assertTrue(shipmentsFacade.cancelByOrder(orderId).isSuccess());
        assertTrue(inventoryFacade.reserveOrderStock(new ReserveOrderStockCommand(orderId, customerId, "ORD-TEST", "Recipient",
                "Street", "City", "US", "10000", List.of())).isSuccess());
        assertTrue(shipmentsFacade.createShipmentForOrder(new CreateShipmentForOrderCommand(orderId, customerId, "ORD-TEST",
                "Recipient", "Street", "City", "US", "10000", List.of())).isSuccess());
        assertEquals(0, jdbcTemplate.queryForObject("SELECT COUNT(*) FROM inventory.stock_reservations WHERE order_id = ?", Integer.class, orderId));
        assertEquals(0, jdbcTemplate.queryForObject("SELECT COUNT(*) FROM shipments.shipments WHERE order_id = ?", Integer.class, orderId));
    }

    @Test
    @Order(7)
    void failedOutboxRowIsRetriedAfterItsDelayAndSurvivesWorkerRestart() {
        awaitAllMessagingIdle();
        workers.forEach(OutboxProcessor::close);
        UserRegisteredDomainEvent event = new UserRegisteredDomainEvent(UUID.randomUUID(), Instant.now());
        try {
            insertUsersOutboxRow(event.id(), OutboxSerializer.wireName(event.getClass()), outboxSerializer.serialize(event));
            var attempts = new AtomicInteger();
            IDomainEventHandler<UserRegisteredDomainEvent> handler = new IDomainEventHandler<>() {
                public Class<UserRegisteredDomainEvent> eventType() { return UserRegisteredDomainEvent.class; }
                public void handle(UserRegisteredDomainEvent item) {
                    if (attempts.incrementAndGet() == 1) throw new IllegalStateException("Subscriber unavailable");
                    assertEquals(event.id(), item.id());
                }
            };
            var first = usersTestProcessor(new OutboxOptions(10, 0), handler);
            assertEquals(1, first.processBatch());
            assertEquals(Boolean.TRUE, jdbcTemplate.queryForObject(
                    "SELECT processed_on_utc IS NULL AND error IS NOT NULL AND attempt_count = 1"
                            + " AND next_attempt_on_utc IS NOT NULL FROM users.outbox_messages WHERE id = ?",
                    Boolean.class, event.id()));

            var restarted = usersTestProcessor(new OutboxOptions(10, 0), handler);
            assertEquals(1, restarted.processBatch());
            assertEquals(Boolean.TRUE, jdbcTemplate.queryForObject(
                    "SELECT processed_on_utc IS NOT NULL AND error IS NULL FROM users.outbox_messages WHERE id = ?",
                    Boolean.class, event.id()));
            assertEquals(2, attempts.get());
            assertEquals(0, restarted.processBatch());
        } finally {
            deleteUsersOutboxRows(List.of(event.id()));
            workers.forEach(OutboxProcessor::start);
        }
    }

    @Test
    @Order(8)
    void outboxParksRowsAfterMaxAttemptsAndRejectsUnversionedTypes() {
        awaitAllMessagingIdle();
        workers.forEach(OutboxProcessor::close);
        var failing = new UserRegisteredDomainEvent(UUID.randomUUID(), Instant.now().minusSeconds(5));
        var unversioned = new UserRegisteredDomainEvent(UUID.randomUUID(), Instant.now().minusSeconds(4));
        var logger = (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory.getLogger(OutboxProcessor.class);
        var priorLevel = logger.getLevel();
        try {
            logger.setLevel(ch.qos.logback.classic.Level.OFF);
            insertUsersOutboxRow(failing.id(), OutboxSerializer.wireName(failing.getClass()), outboxSerializer.serialize(failing));
            insertUsersOutboxRow(unversioned.id(), UserRegisteredDomainEvent.class.getName(), outboxSerializer.serialize(unversioned));
            IDomainEventHandler<UserRegisteredDomainEvent> handler = new IDomainEventHandler<>() {
                public Class<UserRegisteredDomainEvent> eventType() { return UserRegisteredDomainEvent.class; }
                public void handle(UserRegisteredDomainEvent item) {
                    throw new IllegalStateException("Still unavailable");
                }
            };
            var worker = usersTestProcessor(new OutboxOptions(2, 0), handler);
            assertEquals(2, worker.processBatch());
            assertEquals(2, worker.processBatch());
            assertEquals(0, worker.processBatch(), "Rows at max attempts stay parked");
            assertEquals(Boolean.TRUE, jdbcTemplate.queryForObject(
                    "SELECT processed_on_utc IS NULL AND attempt_count = 2 AND error = 'Still unavailable'"
                            + " FROM users.outbox_messages WHERE id = ?", Boolean.class, failing.id()));
            String unversionedError = jdbcTemplate.queryForObject(
                    "SELECT error FROM users.outbox_messages WHERE id = ?", String.class, unversioned.id());
            assertTrue(unversionedError.contains("Unsupported outbox event type"), unversionedError);
        } finally {
            deleteUsersOutboxRows(List.of(failing.id(), unversioned.id()));
            logger.setLevel(priorLevel);
            workers.forEach(OutboxProcessor::start);
        }
    }

    private OutboxProcessor usersTestProcessor(OutboxOptions options, IDomainEventHandler<?> handler) {
        return new OutboxProcessor(UsersSchemaMigration.SCHEMA, "users-test", jdbcTemplate, transactionTemplate,
                new OutboxWakeupSignal(), outboxSerializer, outboxTracker, options, List.of(handler));
    }

    private void insertUsersOutboxRow(UUID id, String type, String content) {
        jdbcTemplate.update(
                "INSERT INTO users.outbox_messages (id, type, content, trace_parent, occurred_on_utc)"
                        + " VALUES (?, ?, CAST(? AS jsonb), NULL, now())",
                id, type, content);
    }

    private void deleteUsersOutboxRows(List<UUID> ids) {
        for (UUID id : ids) {
            jdbcTemplate.update("DELETE FROM users.outbox_message_consumers WHERE outbox_message_id = ?", id);
            jdbcTemplate.update("DELETE FROM users.outbox_messages WHERE id = ?", id);
        }
    }

    public record OutboxOrderProbeIntegrationEvent(UUID id, Instant occurredOnUtc) implements IIntegrationEvent {
    }

    @Test
    @Order(13)
    void severalOutboxWorkersDispatchEveryMessageExactlyOnceWithBatchesInFlightTogether() throws Exception {
        assertEquals(4, outboxOptions.workers(), "64 pooled connections and 5 modules allow the default of 4");
        awaitAllMessagingIdle();
        workers.forEach(OutboxProcessor::close);
        int messages = 200;
        List<UUID> ids = new ArrayList<>();
        Map<UUID, AtomicInteger> handled = new ConcurrentHashMap<>();
        CountDownLatch twoInFlight = new CountDownLatch(2);
        CountDownLatch allHandled = new CountDownLatch(messages);
        IDomainEventHandler<UserRegisteredDomainEvent> handler = new IDomainEventHandler<>() {
            public Class<UserRegisteredDomainEvent> eventType() { return UserRegisteredDomainEvent.class; }
            public void handle(UserRegisteredDomainEvent item) {
                // The first message waits here until a second worker is dispatching one of its own.
                twoInFlight.countDown();
                awaitLatch(twoInFlight);
                handled.computeIfAbsent(item.id(), id -> new AtomicInteger()).incrementAndGet();
                allHandled.countDown();
            }
        };
        OutboxWakeupSignal signal = new OutboxWakeupSignal();
        OutboxProcessor processor = new OutboxProcessor(UsersSchemaMigration.SCHEMA, "users-parallel-test", jdbcTemplate,
                transactionTemplate, signal, outboxSerializer, outboxTracker, new OutboxOptions(10, 0, 7, 4),
                List.of(handler));
        try {
            processor.start();
            // One commit pulses once: the worker it wakes claims a full batch and wakes the next one.
            ids.addAll(insertUsersOutboxRowsInOneCommit(messages));
            signal.pulse();

            assertTrue(allHandled.await(30, TimeUnit.SECONDS), "every message is dispatched");
            awaitUsersOutboxRowsProcessed(ids);
            assertEquals(messages, handled.size());
            assertTrue(handled.values().stream().allMatch(count -> count.get() == 1), "each message exactly once");
            assertEquals(Set.copyOf(ids), handled.keySet());
            assertEquals(messages, jdbcTemplate.queryForObject(
                    "SELECT COUNT(*) FROM users.outbox_message_consumers"
                            + " WHERE outbox_message_id = ANY(CAST(string_to_array(?, ',') AS uuid[]))",
                    Integer.class, commaSeparated(ids)));
        } finally {
            processor.close();
            deleteUsersOutboxRows(ids);
            workers.forEach(OutboxProcessor::start);
        }
    }

    @Test
    @Order(14)
    void oneOutboxWorkerAndOneConsumerHandleMessagesInOutboxOrder() throws Exception {
        awaitAllMessagingIdle();
        workers.forEach(OutboxProcessor::close);
        int messages = 60;
        List<UUID> ids = new ArrayList<>();
        List<UUID> handledInOrder = new CopyOnWriteArrayList<>();
        CountDownLatch allHandled = new CountDownLatch(messages);

        EventBusSubscriptions subscriptions = new EventBusSubscriptions();
        subscriptions.subscribe(OutboxOrderProbeIntegrationEvent.class, "users-test.outbox-order-probe", "OrderProbe",
                new IIntegrationEventHandler<>() {
                    public Class<OutboxOrderProbeIntegrationEvent> eventType() {
                        return OutboxOrderProbeIntegrationEvent.class;
                    }
                    public void handle(OutboxOrderProbeIntegrationEvent event) {
                        handledInOrder.add(event.id());
                        allHandled.countDown();
                    }
                });
        SubscriptionDispatcher dispatcher = new SubscriptionDispatcher(new EventBusOptions(64, 1, 1, 1));
        InMemoryEventBus bus = new InMemoryEventBus(subscriptions, dispatcher, 64, 1);
        IDomainEventHandler<UserRegisteredDomainEvent> handler = new IDomainEventHandler<>() {
            public Class<UserRegisteredDomainEvent> eventType() { return UserRegisteredDomainEvent.class; }
            public void handle(UserRegisteredDomainEvent item) {
                bus.publish(new OutboxOrderProbeIntegrationEvent(item.id(), item.occurredOnUtc()));
            }
        };
        OutboxWakeupSignal signal = new OutboxWakeupSignal();
        OutboxProcessor processor = new OutboxProcessor(UsersSchemaMigration.SCHEMA, "users-ordered-test", jdbcTemplate,
                transactionTemplate, signal, outboxSerializer, outboxTracker, new OutboxOptions(10, 0, 7, 1),
                List.of(handler));
        try {
            bus.start();
            processor.start();
            ids.addAll(insertUsersOutboxRowsInOneCommit(messages));
            signal.pulse();

            assertTrue(allHandled.await(30, TimeUnit.SECONDS), "every message is handled");
            awaitUsersOutboxRowsProcessed(ids);
            assertEquals(ids, handledInOrder);
        } finally {
            processor.close();
            bus.close();
            deleteUsersOutboxRows(ids);
            workers.forEach(OutboxProcessor::start);
        }
    }

    private static void awaitLatch(CountDownLatch latch) {
        try {
            if (!latch.await(10, TimeUnit.SECONDS)) {
                throw new IllegalStateException("No second outbox worker joined within 10 seconds.");
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(ex);
        }
    }

    /** Inserts user-registered rows one millisecond apart, in the order of the returned ids. */
    private List<UUID> insertUsersOutboxRowsInOneCommit(int count) {
        Instant first = Instant.now().minusSeconds(60);
        List<UUID> ids = new ArrayList<>();
        List<Object[]> rows = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            var event = new UserRegisteredDomainEvent(UUID.randomUUID(), first.plusMillis(i));
            ids.add(event.id());
            rows.add(new Object[] {event.id(), OutboxSerializer.wireName(event.getClass()),
                    outboxSerializer.serialize(event), java.sql.Timestamp.from(event.occurredOnUtc())});
        }
        transactionTemplate.executeWithoutResult(status -> jdbcTemplate.batchUpdate(
                "INSERT INTO users.outbox_messages (id, type, content, trace_parent, occurred_on_utc)"
                        + " VALUES (?, ?, CAST(? AS jsonb), NULL, ?)", rows));
        return ids;
    }

    private void awaitUsersOutboxRowsProcessed(List<UUID> ids) throws InterruptedException {
        String sql = "SELECT COUNT(*) FROM users.outbox_messages"
                + " WHERE id = ANY(CAST(string_to_array(?, ',') AS uuid[])) AND processed_on_utc IS NOT NULL";
        long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
        Integer processed = jdbcTemplate.queryForObject(sql, Integer.class, commaSeparated(ids));
        while (processed != ids.size() && System.nanoTime() < deadline) {
            Thread.sleep(25);
            processed = jdbcTemplate.queryForObject(sql, Integer.class, commaSeparated(ids));
        }
        assertEquals(ids.size(), processed, "outbox rows marked processed");
    }

    private static String commaSeparated(List<UUID> ids) {
        return String.join(",", ids.stream().map(UUID::toString).toList());
    }

    @Test
    @Order(9)
    void supplierReceiptsIncreaseStockExactlyOnceAndCancellationKeepsReceivedUnits() throws Exception {
        String warehouse = login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString();
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "IN-" + UUID.randomUUID().toString().substring(0, 8),
                "Rack shelf", BigDecimal.TEN, "USD", 2, 1);
        awaitAllMessagingIdle();

        String route = "/api/inventory/purchase-orders";
        Map<String, Object> payload = Map.of("productId", product, "quantity", 7, "supplier", "  North Supply  ");
        assertEquals(HttpStatus.UNAUTHORIZED, getForEntity(route, String.class).getStatusCode());
        assertEquals(HttpStatus.FORBIDDEN, exchange(route, HttpMethod.GET, authEntity(catalog, null), String.class).getStatusCode());
        assertEquals(HttpStatus.FORBIDDEN, postForEntity(route, authEntity(catalog, payload), String.class).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, postForEntity(route,
                authEntity(warehouse, Map.of("productId", product, "quantity", 1.5, "supplier", "North")), String.class).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, postForEntity(route,
                authEntity(warehouse, Map.of("productId", UUID.randomUUID(), "quantity", 3, "supplier", "North")), String.class).getStatusCode());
        ResponseEntity<JsonNode> created = postForEntity(route, authEntity(warehouse, payload), JsonNode.class);
        assertEquals(HttpStatus.CREATED, created.getStatusCode());
        String order = route + "/" + created.getBody().get("purchaseOrderId").asString();
        Map<String, Object> receipt = Map.of("receiptReference", "  Dock slip A  ", "quantity", 3);
        try (ExecutorService executor = Executors.newFixedThreadPool(2)) {
            var results = executor.invokeAll(java.util.Collections.nCopies(2, () ->
                    postForEntity(order + "/receive", authEntity(warehouse, receipt), Void.class).getStatusCode()));
            for (var result : results) {
                assertEquals(HttpStatus.NO_CONTENT, result.get());
            }
        }

        JsonNode partial = exchange(route, HttpMethod.GET, authEntity(warehouse, null), JsonNode.class)
                .getBody().get("items").get(0);
        assertEquals("North Supply", partial.get("supplier").asString());
        assertEquals(product.toString(), partial.get("productId").asString());
        assertEquals(3, partial.get("receivedQuantity").asInt());
        assertEquals("PartiallyReceived", partial.get("status").asString());
        assertEquals(HttpStatus.CONFLICT, postForEntity(order + "/receive",
                authEntity(warehouse, Map.of("receiptReference", "Dock slip A", "quantity", 2)), String.class).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, postForEntity(order + "/receive",
                authEntity(warehouse, Map.of("receiptReference", "Dock slip B", "quantity", 5)), String.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, postForEntity(order + "/cancel", authEntity(warehouse, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, postForEntity(order + "/cancel", authEntity(warehouse, null), Void.class).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, postForEntity(order + "/receive", authEntity(warehouse, receipt), Void.class).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, postForEntity(order + "/receive",
                authEntity(warehouse, Map.of("receiptReference", "Dock slip B", "quantity", 1)), String.class).getStatusCode());
        assertEquals(5, getForEntity("/api/inventory/stock/" + product, JsonNode.class).getBody().get("quantityOnHand").asInt());

        var another = postForEntity(route, authEntity(warehouse, payload), JsonNode.class);
        String second = route + "/" + another.getBody().get("purchaseOrderId").asString();
        assertEquals(HttpStatus.NO_CONTENT, postForEntity(second + "/receive",
                authEntity(warehouse, Map.of("receiptReference", "Dock slip A", "quantity", 7)), Void.class).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, postForEntity(second + "/cancel", authEntity(warehouse, null), String.class).getStatusCode());
        assertEquals("Received", exchange(route, HttpMethod.GET, authEntity(warehouse, null), JsonNode.class)
                .getBody().get("items").get(0).get("status").asString());
    }

    @Test
    @Order(10)
    void reviewHardeningIdempotencyFulfilmentLockPermissionsLateDispatchAndRetention() throws Exception {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String warehouse = login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString();
        String buyer = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "HARD-" + UUID.randomUUID().toString().substring(0, 8),
                "Hardening part", BigDecimal.TEN, "USD", 10, 1);

        Map<String, Object> body = Map.of(
                "shippingStreet", "1 Retry Rd",
                "shippingCity", "Austin",
                "shippingCountry", "USA",
                "shippingPostalCode", "78701",
                "items", List.of(Map.of("productId", product, "quantity", 2)));
        String key = "retry-" + UUID.randomUUID();
        Set<String> orderIds = java.util.concurrent.ConcurrentHashMap.newKeySet();
        try (ExecutorService executor = Executors.newFixedThreadPool(3)) {
            java.util.concurrent.Callable<ResponseEntity<JsonNode>> place = () -> placeWithKey(buyer, key, body);
            var results = executor.invokeAll(java.util.Collections.nCopies(3, place));
            for (var result : results) {
                ResponseEntity<JsonNode> resp = result.get();
                assertEquals(HttpStatus.CREATED, resp.getStatusCode());
                orderIds.add(resp.getBody().get("orderId").asString());
            }
        }
        assertEquals(1, orderIds.size(), "A retried request with the same key must return the same order.");
        String orderId = orderIds.iterator().next();
        assertEquals(orderId, placeWithKey(buyer, key, body).getBody().get("orderId").asString());
        ResponseEntity<String> tooLong = placeWithKeyRaw(buyer, "k".repeat(101), body);
        assertEquals(HttpStatus.BAD_REQUEST, tooLong.getStatusCode());
        assertTrue(tooLong.getBody().contains("IdempotencyKey"));
        awaitAllMessagingIdle();

        UUID shipmentId = findShipmentIdForOrder(warehouse, UUID.fromString(orderId));
        assertNotNull(shipmentId);
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/start-picking",
                HttpMethod.POST, authEntity(warehouse, null), Void.class).getStatusCode());
        awaitAllMessagingIdle();
        ResponseEntity<JsonNode> refused = exchange("/api/orders/" + orderId + "/cancel", HttpMethod.POST,
                authEntity(buyer, null), JsonNode.class);
        assertEquals(HttpStatus.CONFLICT, refused.getStatusCode());
        assertEquals("Orders.FulfilmentStarted", refused.getBody().get("title").asString());
        assertEquals("Confirmed", exchange("/api/orders/" + orderId, HttpMethod.GET, authEntity(buyer, null),
                JsonNode.class).getBody().get("status").asString());

        // Customers see their own orders and shipments, not warehouse stock movements.
        assertEquals(HttpStatus.FORBIDDEN, exchange("/api/inventory/movements", HttpMethod.GET,
                authEntity(buyer, null), String.class).getStatusCode());

        // A dispatch that lands after the cancellation released the hold still takes the goods off the shelf,
        // and leaves what another order holds reserved untouched.
        UUID released = UUID.randomUUID();
        assertTrue(inventoryFacade.provisionStockItem(
                new ProvisionStockItemCommand(released, "REL-" + released.toString().substring(0, 6), "Released", 10, 1))
                .isSuccess());
        UUID lateOrder = UUID.randomUUID();
        UUID otherOrder = UUID.randomUUID();
        assertTrue(inventoryFacade.reserveOrderStock(reserve(lateOrder, released, 3)).isSuccess());
        assertTrue(inventoryFacade.reserveOrderStock(reserve(otherOrder, released, 4)).isSuccess());
        assertTrue(inventoryFacade.releaseOrderStock(new ReleaseOrderStockCommand(lateOrder, "ORD-LATE")).isSuccess());
        for (int i = 0; i < 2; i++) {
            assertTrue(inventoryFacade.commitDispatchedStock(
                    new CommitDispatchedStockCommand(lateOrder, "SHP-LATE")).isSuccess());
        }
        var stock = inventoryFacade.getStockByProduct(released).value();
        assertEquals(7, stock.quantityOnHand());
        assertEquals(4, stock.quantityReserved());

        // Retention deletes processed outbox and inbox rows (and their consumer rows) past the window.
        UUID oldOut = UUID.randomUUID();
        UUID oldIn = UUID.randomUUID();
        UUID freshOut = UUID.randomUUID();
        jdbcTemplate.update("INSERT INTO orders.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc)"
                + " VALUES (?, 'Old', '{}', now() - interval '30 days', now() - interval '30 days'),"
                + " (?, 'Fresh', '{}', now(), now())", oldOut, freshOut);
        jdbcTemplate.update("INSERT INTO orders.outbox_message_consumers (outbox_message_id, name) VALUES (?, 'h')", oldOut);
        jdbcTemplate.update("INSERT INTO orders.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)"
                + " VALUES (?, 'Old', '{}', now() - interval '30 days', now() - interval '30 days')", oldIn);
        jdbcTemplate.update("INSERT INTO orders.inbox_message_consumers (inbox_message_id, name) VALUES (?, 'h')", oldIn);
        OutboxProcessor purger = new OutboxProcessor(OrdersSchemaMigration.SCHEMA, "orders-retention", jdbcTemplate,
                transactionTemplate, new OutboxWakeupSignal(), outboxSerializer, outboxTracker,
                new OutboxOptions(2, 0, 7), List.of());
        assertTrue(purger.purgeExpired() >= 2);
        assertEquals(0, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.outbox_messages WHERE id = ?", Integer.class, oldOut));
        assertEquals(0, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.outbox_message_consumers WHERE outbox_message_id = ?", Integer.class, oldOut));
        assertEquals(0, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.inbox_messages WHERE id = ?", Integer.class, oldIn));
        assertEquals(0, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.inbox_message_consumers WHERE inbox_message_id = ?", Integer.class, oldIn));
        assertEquals(1, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM orders.outbox_messages WHERE id = ?", Integer.class, freshOut));
        assertEquals(0, new OutboxProcessor(OrdersSchemaMigration.SCHEMA, "orders-retention-off", jdbcTemplate,
                transactionTemplate, new OutboxWakeupSignal(), outboxSerializer, outboxTracker,
                new OutboxOptions(2, 0, 0), List.of()).purgeExpired());
        jdbcTemplate.update("DELETE FROM orders.outbox_messages WHERE id = ?", freshOut);
    }

    @Test
    @Order(11)
    void shipmentTransitionsAreCompareAndSetSoALostRaceIsAConflict() throws Exception {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String warehouse = login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString();
        String buyer = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "CAS-" + UUID.randomUUID().toString().substring(0, 8),
                "Compare-and-set part", BigDecimal.TEN, "USD", 10, 1);
        ResponseEntity<JsonNode> placed = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyer, Map.of(
                        "shippingStreet", "1 Race Rd",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", product, "quantity", 1)))),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, placed.getStatusCode());
        String orderId = placed.getBody().get("orderId").asString();
        awaitAllMessagingIdle();
        UUID shipmentId = findShipmentIdForOrder(warehouse, UUID.fromString(orderId));
        assertNotNull(shipmentId);
        // A redelivered reservation event finds the shipment and creates no second one.
        assertEquals(shipmentId, shipmentsFacade.createShipmentForOrder(new CreateShipmentForOrderCommand(
                UUID.fromString(orderId), UUID.randomUUID(), "ORD-CAS", "Recipient", "Street", "City", "US", "10000",
                List.of())).value());

        // Another request moves the shipment between this one's read and its write: the write must not land.
        ShipmentsDb db = new ShipmentsDb(jdbcTemplate, transactionTemplate, new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, new OutboxWakeupSignal(), "shipments"));
        Result<Void> lost = db.change(shipmentId, shipment -> {
            assertTrue(shipmentsFacade.startPicking(shipmentId).isSuccess());
            return shipment.startPicking(Instant.now());
        });
        assertTrue(lost.isFailure());
        assertEquals("Shipments.ChangedConcurrently", lost.error().code());
        assertEquals(ErrorType.CONFLICT, lost.error().type());
        assertEquals("Shipments.NotFound", db.change(UUID.randomUUID(), shipment -> Result.success()).error().code());
        awaitAllMessagingIdle();
        assertEquals(1, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM shipments.outbox_messages WHERE type LIKE '%FulfilmentStarted%' AND content::text LIKE ?",
                Integer.class, "%" + shipmentId + "%"), "The losing request must not write a second event.");

        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/shipments/" + shipmentId + "/pack",
                HttpMethod.POST, authEntity(warehouse, null), Void.class).getStatusCode());

        // Two dispatches of the same shipment at once: exactly one wins, the other is told about the conflict.
        List<HttpStatus> statuses = new ArrayList<>();
        try (ExecutorService executor = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<ResponseEntity<String>> dispatch = () -> exchange(
                    "/api/shipments/" + shipmentId + "/dispatch", HttpMethod.POST,
                    authEntity(warehouse, Map.of("carrier", "DHL Express", "trackingCode", "DHL-CAS")), String.class);
            for (var result : executor.invokeAll(java.util.Collections.nCopies(2, dispatch))) {
                statuses.add(HttpStatus.valueOf(result.get().getStatusCode().value()));
            }
        }
        statuses.sort(null);
        assertEquals(List.of(HttpStatus.NO_CONTENT, HttpStatus.CONFLICT), statuses);
        awaitAllMessagingIdle();
        assertEquals(1, jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM shipments.outbox_messages WHERE type LIKE '%ShipmentDispatched%' AND content::text LIKE ?",
                Integer.class, "%" + shipmentId + "%"));
        assertEquals("Shipped", exchange("/api/orders/" + orderId, HttpMethod.GET, authEntity(buyer, null),
                JsonNode.class).getBody().get("status").asString());
    }

    @Test
    @Order(15)
    void dispatchedHandledAfterDeliveredStillPersistsCarrierAndTrackingCode() {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String buyer = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "OOO-" + UUID.randomUUID().toString().substring(0, 8),
                "Out-of-order part", BigDecimal.TEN, "USD", 10, 1);
        ResponseEntity<JsonNode> placed = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyer, Map.of(
                        "shippingStreet", "1 Swap Rd",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", product, "quantity", 1)))),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, placed.getStatusCode());
        UUID orderId = UUID.fromString(placed.getBody().get("orderId").asString());
        awaitAllMessagingIdle();
        String orderSql = "SELECT status, carrier, tracking_code FROM orders.orders WHERE id = ?";
        assertEquals("Confirmed", jdbcTemplate.queryForMap(orderSql, orderId).get("status"));

        // The two shipment events reach Orders swapped: delivered first, dispatched second.
        assertTrue(ordersFacade.markDelivered(orderId).isSuccess());
        Map<String, Object> delivered = jdbcTemplate.queryForMap(orderSql, orderId);
        assertEquals("Delivered", delivered.get("status"));
        assertNull(delivered.get("carrier"));
        assertNull(delivered.get("tracking_code"));

        assertTrue(ordersFacade.markShipped(orderId, "DHL Express", "DHL-SWAP").isSuccess());
        // A redelivered dispatch with other values changes nothing.
        assertTrue(ordersFacade.markShipped(orderId, "FedEx", "FDX-SWAP").isSuccess());
        Map<String, Object> shipped = jdbcTemplate.queryForMap(orderSql, orderId);
        assertEquals("Delivered", shipped.get("status"));
        assertEquals("DHL Express", shipped.get("carrier"));
        assertEquals("DHL-SWAP", shipped.get("tracking_code"));
        JsonNode order = exchange("/api/orders/" + orderId, HttpMethod.GET, authEntity(buyer, null),
                JsonNode.class).getBody();
        assertEquals("Delivered", order.get("status").asString());
        assertEquals("DHL Express", order.get("carrier").asString());
        assertEquals("DHL-SWAP", order.get("trackingCode").asString());
    }

    @Test
    @Order(18)
    void catalogCommandsLockTheProductSoADiscontinueCannotBeOverwrittenByAConcurrentEdit() throws Exception {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "LCK-" + UUID.randomUUID().toString().substring(0, 8),
                "Locked part", BigDecimal.TEN, "USD", 5, 1);
        CatalogDb db = new CatalogDb(jdbcTemplate, transactionTemplate, new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, new OutboxWakeupSignal(), "catalog"));

        // A price update holds the product while a discontinue arrives: the discontinue waits for it, then wins.
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            Future<ResponseEntity<String>> discontinue = db.inTransaction(() -> {
                Product locked = db.getProductForUpdate(product).orElseThrow();
                Future<ResponseEntity<String>> pending = executor.submit(() -> exchange(
                        "/api/catalog/products/" + product + "/discontinue", HttpMethod.POST,
                        authEntity(catalog, null), String.class));
                try {
                    Thread.sleep(300);
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(ex);
                }
                assertFalse(pending.isDone(), "The discontinue must wait for the row lock.");
                assertTrue(locked.updatePrice(new BigDecimal("12.50"), Instant.now()).isSuccess());
                db.update(locked);
                return pending;
            });
            assertEquals(HttpStatus.NO_CONTENT.value(),
                    discontinue.get(10, TimeUnit.SECONDS).getStatusCode().value());
        }
        JsonNode stored = getForEntity("/api/catalog/products/" + product, JsonNode.class).getBody();
        assertEquals("Discontinued", stored.get("status").asString());
        assertEquals(0, new BigDecimal("12.50").compareTo(stored.get("unitPrice").decimalValue()));
        awaitAllMessagingIdle();
    }

    @Test
    @Order(19)
    void aUniqueIndexRaceIsAConflictNotAServerError() throws Exception {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        String token = UUID.randomUUID().toString().substring(0, 8);

        // Each request passes its existence check while the competing row is uncommitted, then loses on the index.
        String slug = "race-" + token;
        assertEquals(HttpStatus.CONFLICT.value(), whileCompetingRowIsUncommitted(
                () -> jdbcTemplate.update("INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)"
                        + " VALUES (?, ?, 'Race', '', now())", UUID.randomUUID(), slug),
                () -> exchange("/api/catalog/categories", HttpMethod.POST,
                        authEntity(catalog, Map.of("slug", slug, "name", "Race", "description", "")), String.class)));

        String sku = "RACE-" + token.toUpperCase(java.util.Locale.ROOT);
        assertEquals(HttpStatus.CONFLICT.value(), whileCompetingRowIsUncommitted(
                () -> jdbcTemplate.update("INSERT INTO catalog.products (id, category_id, sku, name, description,"
                        + " unit_price, currency, weight_grams, status, created_at_utc, updated_at_utc)"
                        + " VALUES (?, ?, ?, 'Race', '', 1, 'USD', 1, 'Draft', now(), now())",
                        UUID.randomUUID(), categoryId, sku),
                () -> exchange("/api/catalog/products", HttpMethod.POST, authEntity(catalog, Map.of(
                        "categoryId", categoryId, "sku", sku, "name", "Race", "description", "",
                        "unitPrice", BigDecimal.ONE, "currency", "USD", "weightGrams", 1,
                        "publishImmediately", false)), String.class)));

        String email = "race-" + token + "@example.com";
        assertEquals(HttpStatus.CONFLICT.value(), whileCompetingRowIsUncommitted(
                () -> jdbcTemplate.update("INSERT INTO users.users (id, email, first_name, last_name, password_hash,"
                        + " identity_id, is_active, created_at_utc) VALUES (?, ?, 'Race', 'Race', 'x', ?, true, now())",
                        UUID.randomUUID(), email, "race-" + token),
                () -> postForEntity("/api/users/register", Map.of(
                        "email", email, "password", "Demo!Race1234", "firstName", "Race", "lastName", "Race"),
                        String.class)));
        awaitAllMessagingIdle();
    }

    /** Runs {@code request} while {@code insertCompetingRow} is uncommitted, then commits it; returns the status. */
    private int whileCompetingRowIsUncommitted(
            Runnable insertCompetingRow, java.util.concurrent.Callable<ResponseEntity<String>> request)
            throws Exception {
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            Future<ResponseEntity<String>> pending = transactionTemplate.execute(status -> {
                insertCompetingRow.run();
                Future<ResponseEntity<String>> submitted = executor.submit(request);
                try {
                    Thread.sleep(500);
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(ex);
                }
                assertFalse(submitted.isDone(), "The request must wait on the uncommitted unique key.");
                return submitted;
            });
            return pending.get(10, TimeUnit.SECONDS).getStatusCode().value();
        }
    }

    @Test
    @Order(20)
    void aProfileUpdateWaitingOnTheUserLockKeepsARoleChangeCommittedMeanwhile() throws Exception {
        String email = "role-race-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
        ResponseEntity<JsonNode> registered = postForEntity("/api/users/register", Map.of(
                "email", email, "password", "Demo!Race1234", "firstName", "Role", "lastName", "Race"), JsonNode.class);
        assertEquals(HttpStatus.CREATED, registered.getStatusCode());
        UUID userId = UUID.fromString(registered.getBody().get("userId").asString());
        String token = login(email, "Demo!Race1234").get("accessToken").asString();
        UsersDb db = new UsersDb(jdbcTemplate, transactionTemplate, new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, new OutboxWakeupSignal(), "users"), appConfig);

        // The role change holds the user while the profile update arrives; the update must not write the old role back.
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            Future<ResponseEntity<String>> profile = db.inTransaction(() -> {
                User user = db.getById(userId).orElseThrow();
                Future<ResponseEntity<String>> pending = executor.submit(() -> exchange("/api/users/me/profile",
                        HttpMethod.PUT, authEntity(token, Map.of("firstName", "Renamed", "lastName", "Race")),
                        String.class));
                try {
                    Thread.sleep(300);
                } catch (InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(ex);
                }
                assertFalse(pending.isDone(), "The profile update must wait for the user's row lock.");
                user.setSingleRole(Role.WAREHOUSE_OPERATOR);
                db.update(user);
                return pending;
            });
            assertEquals(HttpStatus.NO_CONTENT.value(), profile.get(10, TimeUnit.SECONDS).getStatusCode().value());
        }
        assertEquals(List.of("WarehouseOperator"), jdbcTemplate.queryForList(
                "SELECT role_name FROM users.user_roles WHERE user_id = ?", String.class, userId));
        assertEquals("Renamed", jdbcTemplate.queryForObject(
                "SELECT first_name FROM users.users WHERE id = ?", String.class, userId));
        awaitAllMessagingIdle();
    }

    @Test
    @Order(16)
    void productDiscontinuedHandledBeforePublishedLeavesTheSameStockItemAsTheInOrderSequence() {
        String stockColumns = "SELECT quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued "
                + "FROM inventory.stock_items WHERE product_id = ?";
        String movementColumns = "SELECT movement_type, quantity_delta, reference "
                + "FROM inventory.stock_movements WHERE product_id = ?";

        // In order: published, then discontinued.
        UUID inOrder = UUID.randomUUID();
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(inOrder, sku(inOrder), "Tombstone part", 7, 2))
                .isSuccess());
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(inOrder)).isSuccess());
        List<Map<String, Object>> inOrderStock = jdbcTemplate.queryForList(stockColumns, inOrder);
        List<Map<String, Object>> inOrderMovements = jdbcTemplate.queryForList(movementColumns, inOrder);
        assertEquals(List.of(Map.of(
                "quantity_on_hand", 7, "quantity_reserved", 0, "reorder_threshold", 2, "is_discontinued", true)), inOrderStock);
        assertEquals(List.of(Map.of(
                "movement_type", "InitialStock", "quantity_delta", 7, "reference", "Opening stock")), inOrderMovements);

        // Swapped: discontinued first finds no stock item and only leaves the tombstone.
        UUID swapped = UUID.randomUUID();
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(swapped)).isSuccess());
        assertTrue(jdbcTemplate.queryForList(stockColumns, swapped).isEmpty());
        assertEquals(1, discontinuedTombstones(swapped));
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(swapped, sku(swapped), "Tombstone part", 7, 2))
                .isSuccess());
        assertEquals(inOrderStock, jdbcTemplate.queryForList(stockColumns, swapped));
        assertEquals(inOrderMovements, jdbcTemplate.queryForList(movementColumns, swapped));
        assertTrue(inventoryFacade.getStockByProduct(swapped).value().isDiscontinued());

        // Redeliveries on both sides: one tombstone, one stock item, one opening movement, still flagged.
        UUID repeated = UUID.randomUUID();
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(repeated)).isSuccess());
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(repeated)).isSuccess());
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(repeated, sku(repeated), "Tombstone part", 7, 2))
                .isSuccess());
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(repeated, sku(repeated), "Tombstone part", 7, 2))
                .isSuccess());
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(repeated)).isSuccess());
        assertEquals(1, discontinuedTombstones(repeated));
        assertEquals(inOrderStock, jdbcTemplate.queryForList(stockColumns, repeated));
        assertEquals(inOrderMovements, jdbcTemplate.queryForList(movementColumns, repeated));

        // No opening stock: flagged, and no movement as in the in-order sequence.
        UUID empty = UUID.randomUUID();
        assertTrue(inventoryFacade.markDiscontinued(new MarkStockDiscontinuedCommand(empty)).isSuccess());
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(empty, sku(empty), "Tombstone part", 0, 0))
                .isSuccess());
        assertEquals(List.of(Map.of(
                "quantity_on_hand", 0, "quantity_reserved", 0, "reorder_threshold", 0, "is_discontinued", true)),
                jdbcTemplate.queryForList(stockColumns, empty));
        assertTrue(jdbcTemplate.queryForList(movementColumns, empty).isEmpty());

        // A product that was never discontinued is provisioned active.
        UUID active = UUID.randomUUID();
        assertTrue(inventoryFacade.provisionStockItem(new ProvisionStockItemCommand(active, sku(active), "Tombstone part", 7, 2))
                .isSuccess());
        assertEquals(0, discontinuedTombstones(active));
        assertFalse(inventoryFacade.getStockByProduct(active).value().isDiscontinued());
    }

    private static String sku(UUID productId) {
        return "TMB-" + productId.toString().substring(0, 8);
    }

    private int discontinuedTombstones(UUID productId) {
        return jdbcTemplate.queryForObject(
                "SELECT COUNT(*) FROM inventory.discontinued_products WHERE product_id = ?", Integer.class, productId);
    }

    @Test
    @Order(17)
    void customerProjectionKeepsTheNewestProfileWhateverOrderUsersEventsAreHandledIn() {
        var registered = new UserRegisteredIntegrationEventHandler(ordersFacade::upsertCustomer);
        var profileUpdated = new UserProfileUpdatedIntegrationEventHandler(ordersFacade::updateCustomerProfile);
        Instant t1 = Instant.parse("2026-03-01T10:00:00Z");
        Instant t2 = t1.plusSeconds(60);
        Instant t3 = t2.plusSeconds(60);

        // In order: registered (t1), then profile-updated (t2).
        UUID inOrder = UUID.randomUUID();
        registered.handle(new UserRegisteredIntegrationEvent(UUID.randomUUID(), t1, inOrder, "in.order@example.com", "Old", "Name"));
        assertCustomer(inOrder, "in.order@example.com", "Old", "Name", t1);
        profileUpdated.handle(new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), t2, inOrder, "in.order@example.com", "New", "Name"));
        assertCustomer(inOrder, "in.order@example.com", "New", "Name", t2);

        // Swapped: profile-updated (t2) creates the row from the event; registered (t1) is older and changes nothing.
        UUID swapped = UUID.randomUUID();
        profileUpdated.handle(new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), t2, swapped, " Swapped@Example.com ", " New ", " Name "));
        assertCustomer(swapped, "swapped@example.com", "New", "Name", t2);
        registered.handle(new UserRegisteredIntegrationEvent(UUID.randomUUID(), t1, swapped, "swapped@example.com", "Old", "Name"));
        assertCustomer(swapped, "swapped@example.com", "New", "Name", t2);

        // Two profile updates swapped: t3 is handled first and stays.
        UUID twoUpdates = UUID.randomUUID();
        registered.handle(new UserRegisteredIntegrationEvent(UUID.randomUUID(), t1, twoUpdates, "two@example.com", "First", "Name"));
        profileUpdated.handle(new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), t3, twoUpdates, "two@example.com", "Third", "Name"));
        profileUpdated.handle(new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), t2, twoUpdates, "two@example.com", "Second", "Name"));
        assertCustomer(twoUpdates, "two@example.com", "Third", "Name", t3);

        // The same event handled twice leaves the row as it was.
        UserProfileUpdatedIntegrationEvent redelivered = new UserProfileUpdatedIntegrationEvent(
                UUID.randomUUID(), t3, twoUpdates, "two@example.com", "Third", "Name");
        Map<String, Object> before = customerRow(twoUpdates);
        profileUpdated.handle(redelivered);
        profileUpdated.handle(redelivered);
        assertEquals(before, customerRow(twoUpdates));

        // The row order placement inserts has no profile time, so the registration replaces its placeholder name.
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        UUID product = createPublishedProduct(catalog, categoryId, "PRJ-" + UUID.randomUUID().toString().substring(0, 8),
                "Projection part", BigDecimal.TEN, "USD", 10, 1);
        UUID fallback = UUID.randomUUID();
        assertTrue(ordersFacade.placeOrder(new PlaceOrderCommand(
                fallback, "placeholder@example.com", "", "1 St", "NYC", "USA", "10001",
                List.of(new PlaceOrderLineRequest(product, 1)))).isSuccess());
        awaitAllMessagingIdle();
        assertCustomer(fallback, "placeholder@example.com", "placeholder", "", null);
        registered.handle(new UserRegisteredIntegrationEvent(
                UUID.randomUUID(), t1, fallback, "registered@example.com", "Real", "Person"));
        assertCustomer(fallback, "registered@example.com", "Real", "Person", t1);
    }

    private Map<String, Object> customerRow(UUID customerId) {
        return jdbcTemplate.queryForMap(
                "SELECT email, first_name, last_name, created_at_utc, profile_updated_at_utc FROM orders.customers WHERE id = ?",
                customerId);
    }

    private void assertCustomer(UUID customerId, String email, String firstName, String lastName, Instant profileUpdatedAtUtc) {
        Map<String, Object> row = customerRow(customerId);
        assertEquals(email, row.get("email"));
        assertEquals(firstName, row.get("first_name"));
        assertEquals(lastName, row.get("last_name"));
        java.sql.Timestamp stored = (java.sql.Timestamp) row.get("profile_updated_at_utc");
        assertEquals(profileUpdatedAtUtc, stored == null ? null : stored.toInstant());
    }

    @Test
    @Order(12)
    void readQueriesReturnTheSameRowsWithEachOptionalFilterSetOrLeftOut() {
        String catalog = login("catalog@example.com", "Demo!Catalog123").get("accessToken").asString();
        String buyer = login("buyer@example.com", "Demo!Buyer123").get("accessToken").asString();
        UUID categoryId = UUID.fromString(getForEntity("/api/catalog/categories", JsonNode.class)
                .getBody().get(0).get("id").asString());
        String sku = "FLT-" + UUID.randomUUID().toString().substring(0, 8).toUpperCase();
        // On-hand stock at the reorder threshold, so the product is in the low-stock list.
        UUID productId = createPublishedProduct(catalog, categoryId, sku, "Filter part", BigDecimal.TEN, "USD", 10, 10);
        ResponseEntity<JsonNode> placed = exchange("/api/orders", HttpMethod.POST,
                authEntity(buyer, Map.of(
                        "shippingStreet", "1 Filter Rd",
                        "shippingCity", "Austin",
                        "shippingCountry", "USA",
                        "shippingPostalCode", "78701",
                        "items", List.of(Map.of("productId", productId, "quantity", 1)))),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, placed.getStatusCode());
        UUID orderId = UUID.fromString(placed.getBody().get("orderId").asString());
        awaitAllMessagingIdle();
        UUID customerId = jdbcTemplate.queryForObject(
                "SELECT customer_id FROM orders.orders WHERE id = ?", UUID.class, orderId);
        UUID shipmentId = jdbcTemplate.queryForObject(
                "SELECT id FROM shipments.shipments WHERE order_id = ?", UUID.class, orderId);
        UUID stranger = UUID.randomUUID();

        // Each expectation states every filter in one fixed statement, where an unset one is a NULL parameter.
        CatalogReadQueries catalogQueries = new CatalogReadQueries(jdbcTemplate, transactionTemplate);
        for (UUID category : unsetAnd(categoryId)) {
            for (String status : unsetAnd("Active")) {
                for (String pattern : unsetAnd("%" + sku + "%")) {
                    List<UUID> expected = jdbcTemplate.queryForList(
                            "SELECT p.id FROM catalog.products p WHERE (CAST(? AS uuid) IS NULL OR p.category_id = ?) "
                                    + "AND (CAST(? AS text) IS NULL OR p.status = ?) "
                                    + "AND (CAST(? AS text) IS NULL OR p.name ILIKE ? OR p.sku ILIKE ?)",
                            UUID.class, category, category, status, status, pattern, pattern, pattern);
                    PagedList<ProductRow> found = catalogQueries.searchProducts(pattern, category, status, 1, 100);
                    assertSamePage(expected, found.totalCount(), found.items().stream().map(ProductRow::id).toList());
                    assertEquals(pattern == null ? found.totalCount() : 1, found.totalCount());
                }
            }
        }
        assertEquals(0, catalogQueries.searchProducts(null, stranger, null, 1, 100).totalCount());

        OrdersReadQueries ordersQueries = new OrdersReadQueries(jdbcTemplate);
        for (UUID customer : unsetAnd(customerId)) {
            for (String status : unsetAnd("Confirmed")) {
                List<UUID> expected = jdbcTemplate.queryForList(
                        "SELECT id FROM orders.orders WHERE (CAST(? AS uuid) IS NULL OR customer_id = ?) "
                                + "AND (CAST(? AS text) IS NULL OR status = ?)",
                        UUID.class, customer, customer, status, status);
                PagedList<OrderRow> found = ordersQueries.findOrders(customer, status, 1, 100);
                assertSamePage(expected, found.totalCount(), found.items().stream().map(OrderRow::id).toList());
                assertTrue(expected.contains(orderId));
                assertTrue(found.items().stream().allMatch(o -> customer == null || customer.equals(o.customerId())));
                assertTrue(found.items().stream().allMatch(o -> status == null || status.equals(o.status())));
            }
            Integer orders = jdbcTemplate.queryForObject(
                    "SELECT COUNT(*)::int FROM orders.orders WHERE CAST(? AS uuid) IS NULL OR customer_id = ?",
                    Integer.class, customer, customer);
            assertEquals(orders, ordersQueries.computeOverview(customer).totalOrders());
        }
        assertEquals(0, ordersQueries.findOrders(stranger, null, 1, 100).totalCount());
        assertEquals(0, ordersQueries.computeOverview(stranger).totalOrders());
        assertEquals(0, BigDecimal.ZERO.compareTo(ordersQueries.computeOverview(stranger).confirmedRevenue()));

        ShipmentsReadQueries shipmentsQueries = new ShipmentsReadQueries(jdbcTemplate);
        for (UUID customer : unsetAnd(customerId)) {
            for (String status : unsetAnd("Pending")) {
                List<UUID> expected = jdbcTemplate.queryForList(
                        "SELECT id FROM shipments.shipments WHERE (CAST(? AS uuid) IS NULL OR customer_id = ?) "
                                + "AND (CAST(? AS text) IS NULL OR status = ?)",
                        UUID.class, customer, customer, status, status);
                List<ShipmentRow> found = shipmentsQueries.findShipments(status, customer, 100, 0);
                assertSamePage(expected, shipmentsQueries.countShipments(status, customer),
                        found.stream().map(ShipmentRow::id).toList());
                assertTrue(expected.contains(shipmentId));
                assertTrue(found.stream().allMatch(s -> status == null || status.equals(s.status())));
            }
            assertEquals(shipmentId, shipmentsQueries.findShipmentById(shipmentId, customer).orElseThrow().id());
        }
        assertEquals(0, shipmentsQueries.countShipments(null, stranger));
        assertTrue(shipmentsQueries.findShipments(null, stranger, 100, 0).isEmpty());
        assertTrue(shipmentsQueries.findShipmentById(shipmentId, stranger).isEmpty());
        assertTrue(shipmentsQueries.findShipmentById(UUID.randomUUID(), null).isEmpty());

        InventoryReadQueries inventoryQueries = new InventoryReadQueries(jdbcTemplate);
        for (UUID product : unsetAnd(productId)) {
            List<UUID> expected = jdbcTemplate.queryForList(
                    "SELECT id FROM inventory.stock_movements WHERE CAST(? AS uuid) IS NULL OR product_id = ?",
                    UUID.class, product, product);
            List<StockMovementRow> found = inventoryQueries.findMovements(product, 200);
            assertSamePage(expected, expected.size(), found.stream().map(StockMovementRow::id).toList());
            assertEquals(Math.min(200, expected.size()), found.size());
            assertTrue(found.stream().allMatch(m -> product == null || product.equals(m.productId())));
        }
        assertFalse(inventoryQueries.findMovements(productId, 200).isEmpty());
        assertTrue(inventoryQueries.findMovements(stranger, 200).isEmpty());
        for (boolean lowStockOnly : List.of(false, true)) {
            List<UUID> expected = jdbcTemplate.queryForList(
                    "SELECT id FROM inventory.stock_items WHERE NOT ? "
                            + "OR ((quantity_on_hand - quantity_reserved) <= reorder_threshold AND NOT is_discontinued)",
                    UUID.class, lowStockOnly);
            PagedList<StockItemRow> page = inventoryQueries.findStockItems(lowStockOnly, PagedList.normalize(1, 100));
            assertSamePage(expected, page.totalCount(), page.items().stream().map(StockItemRow::id).toList());
            assertTrue(page.items().stream().allMatch(item -> !lowStockOnly || item.isLowStock()));
        }
        assertTrue(inventoryQueries.findStockItems(true, PagedList.normalize(1, 1)).totalCount() >= 1);
    }

    private static <T> List<T> unsetAnd(T value) {
        return java.util.Arrays.asList(null, value);
    }

    /** The first page (of at most 100 or 200 rows) holds only matching rows, and all of them when they fit. */
    private static void assertSamePage(List<UUID> expected, int totalCount, List<UUID> page) {
        assertEquals(expected.size(), totalCount);
        assertTrue(expected.containsAll(page), "The page holds a row the filters exclude.");
        assertEquals(page.size(), Set.copyOf(page).size());
        if (expected.size() <= 100) {
            assertEquals(expected.size(), page.size());
        }
    }

    private static ReserveOrderStockCommand reserve(UUID orderId, UUID productId, int quantity) {
        return new ReserveOrderStockCommand(orderId, UUID.randomUUID(), "ORD-" + orderId.toString().substring(0, 6),
                "T", "1 St", "City", "US", "10001",
                List.of(new ReserveOrderStockLine(productId, "REL", "Released", quantity)));
    }

    private ResponseEntity<JsonNode> placeWithKey(String token, String key, Map<String, Object> body) {
        return exchange("/api/orders", HttpMethod.POST, keyedEntity(token, key, body), JsonNode.class);
    }

    private ResponseEntity<String> placeWithKeyRaw(String token, String key, Map<String, Object> body) {
        return exchange("/api/orders", HttpMethod.POST, keyedEntity(token, key, body), String.class);
    }

    private static HttpEntity<Object> keyedEntity(String token, String key, Object body) {
        HttpEntity<Object> base = authEntity(token, body);
        HttpHeaders headers = new HttpHeaders();
        headers.putAll(base.getHeaders());
        headers.set("Idempotency-Key", key);
        return new HttpEntity<>(body, headers);
    }

    private JsonNode login(String email, String password) {
        ResponseEntity<JsonNode> resp = postForEntity(
                "/api/users/login", Map.of("email", email, "password", password), JsonNode.class);
        assertEquals(HttpStatus.OK, resp.getStatusCode(), "Expected 200 login for " + email);
        return resp.getBody();
    }

    private UUID createPublishedProduct(
            String catalogToken,
            UUID categoryId,
            String sku,
            String name,
            BigDecimal price,
            String currency,
            int initialStock,
            int reorderThreshold) {
        ResponseEntity<JsonNode> resp = exchange("/api/catalog/products", HttpMethod.POST,
                authEntity(catalogToken, Map.of(
                        "categoryId", categoryId,
                        "sku", sku,
                        "name", name,
                        "description", "Integration test product",
                        "unitPrice", price,
                        "currency", currency,
                        "weightGrams", 1200,
                        "publishImmediately", true)),
                JsonNode.class);
        assertEquals(HttpStatus.CREATED, resp.getStatusCode());
        UUID productId = UUID.fromString(resp.getBody().get("productId").asString());
        awaitAllMessagingIdle();
        stockProduct(login("warehouse@example.com", "Demo!Warehouse123").get("accessToken").asString(),
                productId, initialStock, reorderThreshold);
        return productId;
    }

    /** Stocks a freshly provisioned product the way a warehouse operator would: one opening adjustment. */
    private void stockProduct(String warehouseToken, UUID productId, int quantity, int reorderThreshold) {
        assertEquals(HttpStatus.NO_CONTENT, exchange("/api/inventory/stock/" + productId + "/adjust", HttpMethod.PUT,
                authEntity(warehouseToken, Map.of(
                        "quantityDelta", quantity, "reorderThreshold", reorderThreshold, "reason", "Opening stock")),
                Void.class).getStatusCode());
    }

    private UUID findShipmentIdForOrder(String warehouseToken, UUID orderId) {
        ResponseEntity<JsonNode> resp = exchange("/api/shipments", HttpMethod.GET,
                authEntity(warehouseToken, null), JsonNode.class);
        assertEquals(HttpStatus.OK, resp.getStatusCode());
        for (JsonNode s : resp.getBody().get("items")) {
            if (orderId.toString().equals(s.get("orderId").asString())) {
                return UUID.fromString(s.get("id").asString());
            }
        }
        return null;
    }

    private <T> ResponseEntity<T> getForEntity(String uri, Class<T> responseType) {
        return exchange(uri, HttpMethod.GET, null, responseType);
    }

    private <T> ResponseEntity<T> postForEntity(String uri, Object request, Class<T> responseType) {
        HttpEntity<?> entity = (request instanceof HttpEntity<?> existing)
                ? existing
                : new HttpEntity<>(request);
        return exchange(uri, HttpMethod.POST, entity, responseType);
    }

    private <T> ResponseEntity<T> exchange(
            String uri,
            HttpMethod method,
            HttpEntity<?> entity,
            Class<T> responseType) {
        RestTestClient.RequestBodySpec spec = restClient.method(method).uri(uri);
        if (entity != null) {
            spec.headers(headers -> headers.putAll(entity.getHeaders()));
            if (entity.getBody() != null) {
                spec.body(entity.getBody());
            }
        }
        if (responseType == Void.class) {
            ExchangeResult result = spec.exchange().returnResult();
            return new ResponseEntity<>(null, result.getResponseHeaders(), result.getStatus());
        }
        EntityExchangeResult<T> result = spec.exchange().returnResult(responseType);
        return new ResponseEntity<>(result.getResponseBody(), result.getResponseHeaders(), result.getStatus());
    }

    private static HttpEntity<Object> authEntity(String bearerToken, Object body) {
        HttpHeaders headers = new HttpHeaders();
        headers.setBearerAuth(bearerToken);
        if (body != null) {
            headers.setContentType(MediaType.APPLICATION_JSON);
        }
        return new HttpEntity<>(body, headers);
    }

    private void awaitAllMessagingIdle() {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        String sql = "SELECT "
                + "(SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10) + "
                + "(SELECT COUNT(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10) + "
                + "(SELECT COUNT(*) FROM inventory.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10) + "
                + "(SELECT COUNT(*) FROM orders.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10) + "
                + "(SELECT COUNT(*) FROM shipments.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < 10)";

        while (System.nanoTime() < deadline) {
            Long pending = jdbcTemplate.queryForObject(sql, Long.class);
            if (pending != null && pending == 0L
                    && !outboxTracker.isBusy()
                    && eventBus.waitForIdle(Duration.ofMillis(120))) {
                Long pendingAgain = jdbcTemplate.queryForObject(sql, Long.class);
                if (pendingAgain != null && pendingAgain == 0L && !outboxTracker.isBusy()) {
                    return;
                }
            }
            try {
                Thread.sleep(25);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                return;
            }
        }
        throw new AssertionError("Timed out waiting for all module outboxes and the event bus to drain.");
    }
}
