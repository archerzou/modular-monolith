using System.Data.Common;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using Dapper;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Catalog.Features.Categories;
using ModularMonolith.Modules.Inventory.Features.Stock;
using ModularMonolith.Modules.Orders.Features.Orders;
using ModularMonolith.Modules.Shipments.Features.Shipments;
using ModularMonolith.Modules.Users.Features.Authentication;
using Testcontainers.PostgreSql;
using Testcontainers.RabbitMq;
using Xunit;

namespace ModularMonolith.IntegrationTests;

public sealed class ModularMonolithWebAppFactory : WebApplicationFactory<Program>, IAsyncLifetime
{
    private readonly PostgreSqlContainer _postgres = new PostgreSqlBuilder("postgres:18-alpine")
        .WithDatabase("modular_monolith_integration_tests")
        .WithUsername("modular_monolith_test")
        .WithPassword("modular_monolith_test_pw")
        .WithCommand("-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off")
        .Build();

    // APP_TEST_EVENT_BUS=RabbitMq runs the whole suite over a real broker instead of in-memory channels.
    private readonly RabbitMqContainer? _rabbitMq = string.Equals(
        Environment.GetEnvironmentVariable("APP_TEST_EVENT_BUS"), "RabbitMq", StringComparison.OrdinalIgnoreCase)
        ? new RabbitMqBuilder("rabbitmq:4-management-alpine").Build()
        : null;

    public string ConnectionString => _postgres.GetConnectionString();

    public async Task InitializeAsync()
    {
        await _postgres.StartAsync();
        if (_rabbitMq is not null)
        {
            await _rabbitMq.StartAsync();
        }
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Development");
        builder.UseSetting("ConnectionStrings:Database", _postgres.GetConnectionString());
        builder.UseSetting("Database:ApplyMigrationsOnStartup", "true");
        builder.UseSetting("Database:SeedDemoData", "true");
        builder.UseSetting("Authentication:Mode", "LocalJwt");
        builder.UseSetting("OTEL_EXPORTER_OTLP_ENDPOINT", string.Empty);
        builder.UseSetting("Jwt:SecretKey", "integration-tests-super-secret-hs512-jwt-signing-key-at-least-64-bytes-2026!");
        builder.UseSetting("Jwt:Issuer", "modular-monolith-api");
        builder.UseSetting("Jwt:Audience", "modular-monolith-web");
        builder.UseSetting("RateLimiting:AuthPermitLimit", "10000");
        if (_rabbitMq is not null)
        {
            builder.UseSetting("EventBus:Transport", "RabbitMq");
            builder.UseSetting("EventBus:RabbitMq:ConnectionString", _rabbitMq.GetConnectionString());
        }
    }

    public async Task WaitForAsyncProcessingAsync(TimeSpan? timeout = null)
    {
        TimeSpan maxWait = timeout ?? TimeSpan.FromSeconds(10);
        Stopwatch sw = Stopwatch.StartNew();

        NpgsqlDataSource dbFactory = Services.GetRequiredService<NpgsqlDataSource>();
        EventBusDiagnostics busDiagnostics = Services.GetRequiredService<EventBusDiagnostics>();
        OutboxActivityTracker outboxTracker = Services.GetRequiredService<OutboxActivityTracker>();
        int maxAttempts = Services.GetRequiredService<IOptions<OutboxOptions>>().Value.MaxAttempts;

        // Parked rows (attempts used up) are never claimed again, so they do not count as pending work.
        const string pendingOutboxSql =
            """
            SELECT
                (SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < @MaxAttempts) +
                (SELECT COUNT(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < @MaxAttempts) +
                (SELECT COUNT(*) FROM inventory.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < @MaxAttempts) +
                (SELECT COUNT(*) FROM orders.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < @MaxAttempts) +
                (SELECT COUNT(*) FROM shipments.outbox_messages WHERE processed_on_utc IS NULL AND attempt_count < @MaxAttempts);
            """;
        var pendingOutboxParameters = new { MaxAttempts = maxAttempts };

        long pendingOutbox = -1;
        bool busIdle = false;
        while (sw.Elapsed < maxWait)
        {
            await using DbConnection conn = await dbFactory.OpenConnectionAsync();
            pendingOutbox = await conn.ExecuteScalarAsync<long>(pendingOutboxSql, pendingOutboxParameters);
            busIdle = await busDiagnostics.WaitForIdleAsync(TimeSpan.FromMilliseconds(200));

            if (pendingOutbox == 0 && busIdle && !outboxTracker.IsBusy)
            {
                await Task.Delay(50);
                long recheckOutbox = await conn.ExecuteScalarAsync<long>(pendingOutboxSql, pendingOutboxParameters);
                if (recheckOutbox == 0 && await busDiagnostics.WaitForIdleAsync(TimeSpan.FromMilliseconds(200)) && !outboxTracker.IsBusy)
                {
                    IReadOnlyCollection<DeadLetterItem> deadLetters = busDiagnostics.GetDeadLetters();
                    if (deadLetters.Count > 0)
                    {
                        string dlSummary = string.Join(
                            " | ",
                            deadLetters.Select(d => $"{d.SubscriptionName}: {d.ErrorMessage}"));
                        throw new InvalidOperationException($"EventBus recorded unexpected dead-letter(s): {dlSummary}");
                    }

                    return;
                }
            }

            await Task.Delay(50);
        }

        throw new TimeoutException(
            $"Async processing did not settle within {maxWait}: {pendingOutbox} outbox message(s) pending, " +
            $"event bus idle: {busIdle}, outbox batch in flight: {outboxTracker.IsBusy}.");
    }

    public async Task<HttpClient> CreateAuthenticatedClientAsync(string email, string password)
    {
        HttpClient client = CreateClient();
        HttpResponseMessage response = await client.PostAsJsonAsync("/api/users/login", new { email, password });
        response.EnsureSuccessStatusCode();

        AuthTokenResponse? auth = await response.Content.ReadFromJsonAsync<AuthTokenResponse>();
        Assert.NotNull(auth);

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", auth.AccessToken);
        return client;
    }

    public new async Task DisposeAsync()
    {
        await base.DisposeAsync();
        await _postgres.DisposeAsync();
        if (_rabbitMq is not null)
        {
            await _rabbitMq.DisposeAsync();
        }
    }
}

public sealed class PostgresSchemaAndSagaIntegrationTests(ModularMonolithWebAppFactory factory) : IClassFixture<ModularMonolithWebAppFactory>
{
    [Fact]
    public async Task Database_EnforcesStrictSchemaPerModule_ZeroPublicTables_AndHealthyReadiness()
    {
        using HttpClient client = factory.CreateClient();

        HttpResponseMessage healthResponse = await client.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, healthResponse.StatusCode);

        HttpResponseMessage readyResponse = await client.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.OK, readyResponse.StatusCode);
        string readyBody = await readyResponse.Content.ReadAsStringAsync();

        Assert.Contains("schema:users", readyBody, StringComparison.Ordinal);
        Assert.Contains("schema:catalog", readyBody, StringComparison.Ordinal);
        Assert.Contains("schema:inventory", readyBody, StringComparison.Ordinal);
        Assert.Contains("schema:orders", readyBody, StringComparison.Ordinal);
        Assert.Contains("schema:shipments", readyBody, StringComparison.Ordinal);

        NpgsqlDataSource dbFactory = factory.Services.GetRequiredService<NpgsqlDataSource>();
        await using DbConnection connection = await dbFactory.OpenConnectionAsync();

        // 1. Public schema must have ZERO tables
        int publicTableCount = await connection.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';");
        Assert.Equal(0, publicTableCount);

        // 2. Every module schema must own its __ef_migrations_history, outbox_messages, and inbox_messages
        string[] requiredSchemas = ["users", "catalog", "inventory", "orders", "shipments"];
        foreach (string schema in requiredSchemas)
        {
            string[] tables = (await connection.QueryAsync<string>(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = @Schema AND table_type = 'BASE TABLE';",
                new { Schema = schema })).ToArray();

            Assert.Contains("__EFMigrationsHistory", tables);
            Assert.Contains("outbox_messages", tables);
            Assert.Contains("outbox_message_consumers", tables);
            Assert.Contains("inbox_messages", tables);
            Assert.Contains("inbox_message_consumers", tables);
        }
    }

    [Fact]
    public async Task EndToEndSaga_CatalogPublish_OrderReserve_ShipmentDispatch_And_ShortageCompensation_WorkAtomically()
    {
        await factory.WaitForAsyncProcessingAsync();

        using HttpClient adminClient = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");

        CategoryResponse[] categories =
            (await adminClient.GetFromJsonAsync<CategoryResponse[]>("/api/catalog/categories"))!;
        Assert.NotEmpty(categories);

        // 1. Create & publish a brand-new SKU with 4 units of initial stock
        string uniqueSku = $"E2E-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";
        HttpResponseMessage createProdResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = uniqueSku,
            name = "E2E Optical Switch",
            description = "Integration test optical switch",
            unitPrice = 1200.00m,
            currency = "USD",
            weightGrams = 4500,
            publishImmediately = true
        });
        Assert.Equal(HttpStatusCode.Created, createProdResp.StatusCode);
        CreatedProductDto createdProduct = (await createProdResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await factory.WaitForAsyncProcessingAsync();
        await warehouseClient.StockAsync(createdProduct.ProductId, 4, 2);

        // Verify Inventory module asynchronously provisioned StockItem in inventory schema
        StockItemResponse stockAfterPublish =
            (await warehouseClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{createdProduct.ProductId}"))!;
        Assert.Equal(4, stockAfterPublish.QuantityOnHand);
        Assert.Equal(4, stockAfterPublish.AvailableQuantity);

        // 2. Buyer places an order for 3 units -> Inventory reserves -> Orders confirms + Shipments creates pick-list!
        HttpResponseMessage placeOrderResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "  Taylor at the receiving dock  ",
            shippingStreet = "742 Evergreen Terrace",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = createdProduct.ProductId, quantity = 3 } }
        });
        Assert.Equal(HttpStatusCode.Created, placeOrderResp.StatusCode);
        CreatedOrderDto placedOrder = (await placeOrderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await factory.WaitForAsyncProcessingAsync();

        OrderResponse confirmedOrder =
            (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Confirmed", confirmedOrder.Status);
        Assert.Equal(3600.00m, confirmedOrder.TotalAmount);
        Assert.Equal("Liam O'Connor", confirmedOrder.CustomerName);

        StockItemResponse stockAfterReserve =
            (await warehouseClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{createdProduct.ProductId}"))!;
        Assert.Equal(4, stockAfterReserve.QuantityOnHand);
        Assert.Equal(3, stockAfterReserve.QuantityReserved);
        Assert.Equal(1, stockAfterReserve.AvailableQuantity);

        ShipmentResponse[] shipments =
            (await warehouseClient.GetFromJsonAsync<PagedList<ShipmentResponse>>("/api/shipments?pageSize=100"))!.Items.ToArray();
        ShipmentResponse createdShipment = Assert.Single(shipments, s => s.OrderId == placedOrder.OrderId);
        Assert.Equal("Pending", createdShipment.Status);
        Assert.Equal("Taylor at the receiving dock", createdShipment.RecipientName);

        using HttpClient anonymous = factory.CreateClient();
        string otherEmail = $"owner-{Guid.NewGuid():N}@example.test";
        using HttpResponseMessage registered = await anonymous.PostAsJsonAsync("/api/users/register", new
        {
            email = otherEmail,
            password = "OwnerCheck123!",
            firstName = "Other",
            lastName = "Buyer"
        });
        registered.EnsureSuccessStatusCode();
        using HttpClient otherBuyer = await factory.CreateAuthenticatedClientAsync(otherEmail, "OwnerCheck123!");
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.GetAsync($"/api/orders/{placedOrder.OrderId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.PostAsJsonAsync($"/api/orders/{placedOrder.OrderId}/cancel", new { reason = "Other buyer" })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.GetAsync($"/api/shipments/{createdShipment.Id}")).StatusCode);
        Assert.Empty((await otherBuyer.GetFromJsonAsync<PagedList<ShipmentResponse>>("/api/shipments"))!.Items);
        Assert.Contains((await buyerClient.GetFromJsonAsync<PagedList<ShipmentResponse>>("/api/shipments?pageSize=100"))!.Items, shipment => shipment.Id == createdShipment.Id);
        Assert.Equal(HttpStatusCode.OK, (await adminClient.GetAsync($"/api/orders/{placedOrder.OrderId}")).StatusCode);

        // 3. Buyer places a second order for 2 units when only 1 is available -> Saga compensates to StockRejected!
        HttpResponseMessage overOrderResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "Ada Receiving",
            shippingStreet = "742 Evergreen Terrace",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = createdProduct.ProductId, quantity = 2 } }
        });
        Assert.Equal(HttpStatusCode.Created, overOrderResp.StatusCode);
        CreatedOrderDto overOrder = (await overOrderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await factory.WaitForAsyncProcessingAsync();

        OrderResponse rejectedOrder =
            (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{overOrder.OrderId}"))!;
        Assert.Equal("StockRejected", rejectedOrder.Status);
        Assert.False(string.IsNullOrWhiteSpace(rejectedOrder.RejectionReason));

        // 4. Warehouse picks, packs, dispatches, and confirms delivery of the winning shipment!
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{createdShipment.Id}/start-picking", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{createdShipment.Id}/pack", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsJsonAsync($"/api/shipments/{createdShipment.Id}/dispatch", new
        {
            carrier = "FedEx Freight",
            trackingCode = "FDX-884210"
        })).StatusCode);

        await factory.WaitForAsyncProcessingAsync();

        OrderResponse shippedOrder =
            (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Shipped", shippedOrder.Status);
        Assert.Equal("FDX-884210", shippedOrder.TrackingCode);

        StockItemResponse stockAfterDispatch =
            (await warehouseClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{createdProduct.ProductId}"))!;
        Assert.Equal(1, stockAfterDispatch.QuantityOnHand);
        Assert.Equal(0, stockAfterDispatch.QuantityReserved);
        Assert.Equal(1, stockAfterDispatch.AvailableQuantity);

        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{createdShipment.Id}/deliver", null)).StatusCode);
        await factory.WaitForAsyncProcessingAsync();

        OrderResponse deliveredOrder =
            (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Delivered", deliveredOrder.Status);
    }

    [Fact]
    public async Task ConcurrentOrdersForLastUnit_GuaranteesExactlyOneConfirmedWinner_AndZeroOverselling()
    {
        await factory.WaitForAsyncProcessingAsync();

        using HttpClient adminClient = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");

        CategoryResponse[] categories =
            (await adminClient.GetFromJsonAsync<CategoryResponse[]>("/api/catalog/categories"))!;

        string raceSku = $"RACE-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";
        HttpResponseMessage createResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = raceSku,
            name = "Scarce Allocation Accelerator",
            description = "1 unit remaining concurrency proof",
            unitPrice = 9500.00m,
            currency = "USD",
            weightGrams = 3100,
            publishImmediately = true
        });
        createResp.EnsureSuccessStatusCode();
        CreatedProductDto scarceProduct = (await createResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await factory.WaitForAsyncProcessingAsync();
        await warehouseClient.StockAsync(scarceProduct.ProductId, 1, 1);

        // Fire 5 concurrent HTTP order requests racing for the single available unit!
        const int contenders = 5;
        Task<HttpResponseMessage>[] tasks = Enumerable.Range(0, contenders)
            .Select(i => buyerClient.PostAsJsonAsync("/api/orders", new
            {
                recipientName = $"Contender {i}",
                shippingStreet = "100 Concurrency Way",
                shippingCity = "Seattle",
                shippingCountry = "USA",
                shippingPostalCode = "98101",
                items = new[] { new { productId = scarceProduct.ProductId, quantity = 1 } }
            }))
            .ToArray();

        HttpResponseMessage[] responses = await Task.WhenAll(tasks);
        Assert.All(responses, r => Assert.Equal(HttpStatusCode.Created, r.StatusCode));

        Guid[] orderIds = await Task.WhenAll(responses.Select(async r =>
        {
            CreatedOrderDto dto = (await r.Content.ReadFromJsonAsync<CreatedOrderDto>())!;
            return dto.OrderId;
        }));

        await factory.WaitForAsyncProcessingAsync(TimeSpan.FromSeconds(15));

        OrderResponse?[] finalOrders = await Task.WhenAll(
            orderIds.Select(id => buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{id}")));

        int confirmedWinners = finalOrders.Count(o => o?.Status == "Confirmed");
        int rejectedLosers = finalOrders.Count(o => o?.Status == "StockRejected");

        Assert.Equal(1, confirmedWinners);
        Assert.Equal(contenders - 1, rejectedLosers);

        StockItemResponse finalStock =
            (await adminClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{scarceProduct.ProductId}"))!;
        Assert.Equal(1, finalStock.QuantityOnHand);
        Assert.Equal(1, finalStock.QuantityReserved);
        Assert.Equal(0, finalStock.AvailableQuantity);
    }

    [Fact]
    public async Task OrderCancellation_PublishesToMultipleSubscribers_ReleasingInventoryAndCancellingShipment()
    {
        await factory.WaitForAsyncProcessingAsync();

        using HttpClient adminClient = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");

        CategoryResponse[] categories =
            (await adminClient.GetFromJsonAsync<CategoryResponse[]>("/api/catalog/categories"))!;

        string cancelSku = $"CNCL-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";
        HttpResponseMessage createResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = cancelSku,
            name = "Cancellable Rack PDU",
            description = "Multi-subscriber cancellation verification SKU",
            unitPrice = 620.00m,
            currency = "USD",
            weightGrams = 3800,
            publishImmediately = true
        });
        createResp.EnsureSuccessStatusCode();
        CreatedProductDto product = (await createResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await factory.WaitForAsyncProcessingAsync();
        await warehouseClient.StockAsync(product.ProductId, 5, 2);

        HttpResponseMessage orderResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "Liam O'Connor",
            shippingStreet = "800 Congress Ave",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = product.ProductId, quantity = 2 } }
        });
        orderResp.EnsureSuccessStatusCode();
        CreatedOrderDto placed = (await orderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await factory.WaitForAsyncProcessingAsync();

        // Confirm stock reserved (3 available) and shipment created (Pending)
        StockItemResponse reservedStock =
            (await warehouseClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{product.ProductId}"))!;
        Assert.Equal(2, reservedStock.QuantityReserved);
        Assert.Equal(3, reservedStock.AvailableQuantity);

        ShipmentResponse[] shipmentsBefore =
            (await warehouseClient.GetFromJsonAsync<PagedList<ShipmentResponse>>("/api/shipments?pageSize=100"))!.Items.ToArray();
        ShipmentResponse pendingShipment = Assert.Single(shipmentsBefore, s => s.OrderId == placed.OrderId);
        Assert.Equal("Pending", pendingShipment.Status);

        // Cancel order -> OrderCancelledIntegrationEvent routes to BOTH Inventory AND Shipments!
        HttpResponseMessage cancelResp = await buyerClient.PostAsJsonAsync(
            $"/api/orders/{placed.OrderId}/cancel",
            new { reason = "Changed rack power specification" });
        Assert.Equal(HttpStatusCode.NoContent, cancelResp.StatusCode);

        await factory.WaitForAsyncProcessingAsync();

        OrderResponse cancelledOrder =
            (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placed.OrderId}"))!;
        Assert.Equal("Cancelled", cancelledOrder.Status);

        StockItemResponse releasedStock =
            (await warehouseClient.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{product.ProductId}"))!;
        Assert.Equal(0, releasedStock.QuantityReserved);
        Assert.Equal(5, releasedStock.AvailableQuantity);

        ShipmentResponse cancelledShipment =
            (await warehouseClient.GetFromJsonAsync<ShipmentResponse>($"/api/shipments/{pendingShipment.Id}"))!;
        Assert.Equal("Cancelled", cancelledShipment.Status);
    }

    [Fact]
    public async Task ShipmentDispatchedHandledAfterDelivered_PersistsCarrierAndTrackingCodeOnTheDeliveredOrder()
    {
        await factory.WaitForAsyncProcessingAsync();

        using HttpClient adminClient = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");

        CategoryResponse[] categories =
            (await adminClient.GetFromJsonAsync<CategoryResponse[]>("/api/catalog/categories"))!;

        HttpResponseMessage createResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = $"OOO-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}",
            name = "Out-of-order Patch Panel",
            description = "Shipment events handled out of order",
            unitPrice = 90.00m,
            currency = "USD",
            weightGrams = 900,
            publishImmediately = true
        });
        createResp.EnsureSuccessStatusCode();
        CreatedProductDto product = (await createResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await factory.WaitForAsyncProcessingAsync();
        await warehouseClient.StockAsync(product.ProductId, 3, 1);

        HttpResponseMessage orderResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "Liam O'Connor",
            shippingStreet = "800 Congress Ave",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = product.ProductId, quantity = 1 } }
        });
        orderResp.EnsureSuccessStatusCode();
        CreatedOrderDto placed = (await orderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await factory.WaitForAsyncProcessingAsync();
        Assert.Equal("Confirmed", (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placed.OrderId}"))!.Status);

        // The Orders handlers of shipment-delivered and shipment-dispatched, run in the order a parallel saga can
        // deliver them: delivered first.
        await using AsyncServiceScope scope = factory.Services.CreateAsyncScope();
        MarkOrderDeliveredCommandHandler markDelivered = scope.ServiceProvider.GetRequiredService<MarkOrderDeliveredCommandHandler>();
        MarkOrderShippedCommandHandler markShipped = scope.ServiceProvider.GetRequiredService<MarkOrderShippedCommandHandler>();

        Assert.True((await markDelivered.Handle(new MarkOrderDeliveredCommand(placed.OrderId))).IsSuccess);
        OrderResponse delivered = (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placed.OrderId}"))!;
        Assert.Equal("Delivered", delivered.Status);
        Assert.Null(delivered.Carrier);
        Assert.Null(delivered.TrackingCode);

        Assert.True((await markShipped.Handle(new MarkOrderShippedCommand(placed.OrderId, "DHL", "TRK-LATE-1"))).IsSuccess);
        OrderResponse withTracking = (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placed.OrderId}"))!;
        Assert.Equal("Delivered", withTracking.Status);
        Assert.Equal("DHL", withTracking.Carrier);
        Assert.Equal("TRK-LATE-1", withTracking.TrackingCode);
        Assert.True(withTracking.UpdatedAtUtc > delivered.UpdatedAtUtc);

        // A redelivered dispatch with other values is acknowledged without a write.
        Assert.True((await markShipped.Handle(new MarkOrderShippedCommand(placed.OrderId, "UPS", "TRK-OTHER"))).IsSuccess);
        OrderResponse afterRedelivery = (await buyerClient.GetFromJsonAsync<OrderResponse>($"/api/orders/{placed.OrderId}"))!;
        Assert.Equal("Delivered", afterRedelivery.Status);
        Assert.Equal("DHL", afterRedelivery.Carrier);
        Assert.Equal("TRK-LATE-1", afterRedelivery.TrackingCode);
        Assert.Equal(withTracking.UpdatedAtUtc, afterRedelivery.UpdatedAtUtc);

        await factory.WaitForAsyncProcessingAsync();
    }

    [Fact]
    public async Task ExternalOidcIdentityProvisioning_AutoCreatesLocalUserWithNonGuidSub_AndResolvesAppPermissions()
    {
        await factory.WaitForAsyncProcessingAsync();

        string externalSub = $"clerk|user_{Guid.NewGuid():N}";
        string externalEmail = $"oidc-{Guid.NewGuid().ToString("N")[..6]}@acme.io";

        await using (AsyncServiceScope scope = factory.Services.CreateAsyncScope())
        {
            ModularMonolith.Common.Auth.IPermissionService permissionService =
                scope.ServiceProvider.GetRequiredService<ModularMonolith.Common.Auth.IPermissionService>();

            ModularMonolith.Common.Domain.Result<ModularMonolith.Common.Auth.PermissionsResponse> jitResult =
                await permissionService.GetOrProvisionExternalUserAsync(
                    new ModularMonolith.Common.Auth.ExternalIdentityInfo(
                        externalSub,
                        externalEmail,
                        "Nadia",
                        "Kowalski"));

            Assert.True(jitResult.IsSuccess);
            Assert.NotEqual(Guid.Empty, jitResult.ValueOrThrow.UserId);
            Assert.Contains("orders:create", jitResult.ValueOrThrow.Permissions);
            Assert.Contains("catalog:read", jitResult.ValueOrThrow.Permissions);

            // Calling a second time is idempotent and returns the exact same internal UserId
            ModularMonolith.Common.Domain.Result<ModularMonolith.Common.Auth.PermissionsResponse> repeatResult =
                await permissionService.GetUserPermissionsAsync(externalSub);

            Assert.True(repeatResult.IsSuccess);
            Assert.Equal(jitResult.ValueOrThrow.UserId, repeatResult.ValueOrThrow.UserId);
        }

        // Verify UserRegisteredIntegrationEvent propagated to Orders schema (orders.customers)
        await factory.WaitForAsyncProcessingAsync();

        NpgsqlDataSource dbFactory = factory.Services.GetRequiredService<NpgsqlDataSource>();
        await using DbConnection conn = await dbFactory.OpenConnectionAsync();

        int syncedCustomerCount = await conn.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM orders.customers WHERE email = @Email;",
            new { Email = externalEmail });
        Assert.Equal(1, syncedCustomerCount);
    }

    [Fact]
    public async Task FailedOutboxRow_IsRetriedUntilBothConsumersCommit_AndExhaustedRowsStayParked()
    {
        await using DbConnection connection = await factory.Services.GetRequiredService<NpgsqlDataSource>().OpenConnectionAsync();
        Guid id = Guid.NewGuid();
        Guid parkedId = Guid.NewGuid();
        Guid orderId = Guid.NewGuid();
        string content = System.Text.Json.JsonSerializer.Serialize(new { orderId, orderNumber = "RECOVERY", reason = "Customer request" });
        await connection.ExecuteAsync(
            """
            INSERT INTO orders.outbox_messages (id, type, content, occurred_on_utc, error, attempt_count, next_attempt_on_utc)
            VALUES (@id, 'OrderCancelledDomainEvent.v1', CAST(@content AS jsonb), now(), 'Previous failure', 1, now() - interval '1 second'),
                   (@parkedId, 'OrderCancelledDomainEvent.v1', CAST(@content AS jsonb), now(), 'Exhausted', 10, NULL)
            """, new { id, parkedId, content });

        using CancellationTokenSource timeout = new(TimeSpan.FromSeconds(15));
        while (!await connection.ExecuteScalarAsync<bool>(
            "SELECT processed_on_utc IS NOT NULL AND error IS NULL FROM orders.outbox_messages WHERE id = @id", new { id }))
        {
            await Task.Delay(100, timeout.Token);
        }

        await factory.WaitForAsyncProcessingAsync();
        int committed = await connection.ExecuteScalarAsync<int>(
            """
            SELECT (SELECT count(*) FROM inventory.inbox_message_consumers WHERE inbox_message_id = @id AND name = 'inventory.order-cancelled') +
                   (SELECT count(*) FROM shipments.inbox_message_consumers WHERE inbox_message_id = @id AND name = 'shipments.order-cancelled')
            """, new { id });
        Assert.Equal(2, committed);

        // A row that used up its attempts is never claimed again; it stays visible as a dead letter in the table.
        Assert.True(await connection.ExecuteScalarAsync<bool>(
            "SELECT processed_on_utc IS NULL AND attempt_count = 10 FROM orders.outbox_messages WHERE id = @parkedId",
            new { parkedId }));
        await connection.ExecuteAsync("DELETE FROM orders.outbox_messages WHERE id = @parkedId", new { parkedId });
    }

    [Fact]
    public async Task FailedMessageInABatch_IsScheduledForRetry_WhileTheRestOfTheBatchCompletes()
    {
        await using DbConnection connection = await factory.Services.GetRequiredService<NpgsqlDataSource>().OpenConnectionAsync();
        Guid failingId = Guid.NewGuid();
        Guid completedId = Guid.NewGuid();
        Guid orderId = Guid.NewGuid();
        string content = System.Text.Json.JsonSerializer.Serialize(new { orderId, orderNumber = "BATCH", reason = "Customer request" });

        // One insert, so the processor claims both rows in the same batch, the failing one first.
        await connection.ExecuteAsync(
            """
            INSERT INTO orders.outbox_messages (id, type, content, occurred_on_utc)
            VALUES (@failingId, 'NoSuchDomainEvent.v1', CAST(@content AS jsonb), now() - interval '1 second'),
                   (@completedId, 'OrderCancelledDomainEvent.v1', CAST(@content AS jsonb), now())
            """, new { failingId, completedId, content });

        using CancellationTokenSource timeout = new(TimeSpan.FromSeconds(15));
        while (!await connection.ExecuteScalarAsync<bool>(
            "SELECT processed_on_utc IS NOT NULL AND error IS NULL FROM orders.outbox_messages WHERE id = @completedId", new { completedId }))
        {
            await Task.Delay(100, timeout.Token);
        }

        Assert.Equal(
            ["OrderCancelledDomainEventHandler"],
            await connection.QueryAsync<string>(
                "SELECT name FROM orders.outbox_message_consumers WHERE outbox_message_id = @completedId", new { completedId }));

        Assert.True(await connection.ExecuteScalarAsync<bool>(
            """
            SELECT processed_on_utc IS NULL AND attempt_count = 1 AND error IS NOT NULL AND next_attempt_on_utc > now()
            FROM orders.outbox_messages WHERE id = @failingId
            """,
            new { failingId }));
        Assert.Equal(0, await connection.ExecuteScalarAsync<int>(
            "SELECT count(*)::int FROM orders.outbox_message_consumers WHERE outbox_message_id = @failingId", new { failingId }));
        await connection.ExecuteAsync("DELETE FROM orders.outbox_messages WHERE id = @failingId", new { failingId });
        await factory.WaitForAsyncProcessingAsync();
    }

    [Fact]
    public async Task ConcurrentDuplicateDelivery_CommitsOneReceiptPerSubscription()
    {
        await using DbConnection connection = await factory.Services.GetRequiredService<NpgsqlDataSource>().OpenConnectionAsync();
        Guid id = Guid.NewGuid();
        Guid orderId = Guid.NewGuid();

        // Inventory already consumed this message: its claim row makes the handler skip.
        await connection.ExecuteAsync(
            """
            INSERT INTO inventory.inbox_message_consumers (inbox_message_id, name)
            VALUES (@id, 'inventory.order-cancelled');
            """, new { id });
        IEventBus bus = factory.Services.GetRequiredService<IEventBus>();
        var cancellation = new ModularMonolith.Modules.Orders.Contracts.OrderCancelledIntegrationEvent(id, DateTime.UtcNow, orderId, "DUPLICATE", "Cancelled");
        await Task.WhenAll(bus.PublishAsync(cancellation), bus.PublishAsync(cancellation));
        await factory.WaitForAsyncProcessingAsync();

        Assert.Equal(0, await connection.ExecuteScalarAsync<int>("SELECT count(*) FROM inventory.cancelled_orders WHERE order_id = @orderId", new { orderId }));
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>("SELECT count(*) FROM shipments.inbox_message_consumers WHERE inbox_message_id = @id AND name = 'shipments.order-cancelled'", new { id }));
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>("SELECT count(*) FROM shipments.inbox_messages WHERE id = @id", new { id }));
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>("SELECT count(*) FROM shipments.cancelled_orders WHERE order_id = @orderId", new { orderId }));
    }

    [Fact]
    public async Task PriorCancellationPreventsLateReservationAndShipmentCreation()
    {
        IEventBus bus = factory.Services.GetRequiredService<IEventBus>();
        Guid orderId = Guid.NewGuid();
        DateTime now = DateTime.UtcNow;
        await bus.PublishAsync(new ModularMonolith.Modules.Orders.Contracts.OrderCancelledIntegrationEvent(
            Guid.NewGuid(), now, orderId, "EARLY", "Cancelled before reservation"));
        await factory.WaitForAsyncProcessingAsync();
        await bus.PublishAsync(new ModularMonolith.Modules.Orders.Contracts.OrderPlacedIntegrationEvent(
            Guid.NewGuid(), now, orderId, "EARLY", Guid.NewGuid(), "Buyer", "buyer@example.test",
            "Street", "City", "Country", "123", []));
        await factory.WaitForAsyncProcessingAsync();
        await using AsyncServiceScope scope = factory.Services.CreateAsyncScope();
        var createShipment = scope.ServiceProvider.GetRequiredService<CreateShipmentForOrderCommandHandler>();
        Assert.True((await createShipment.Handle(
            new CreateShipmentForOrderCommand(orderId, "EARLY", "Buyer", "Street", "City", "Country", "123", []))).IsSuccess);

        await using DbConnection connection = await factory.Services.GetRequiredService<NpgsqlDataSource>().OpenConnectionAsync();
        int created = await connection.ExecuteScalarAsync<int>(
            """
            SELECT (SELECT count(*) FROM inventory.stock_reservations WHERE order_id = @orderId) +
                   (SELECT count(*) FROM shipments.shipments WHERE order_id = @orderId)
            """, new { orderId });
        Assert.Equal(0, created);
    }

    private sealed record CreatedProductDto(Guid ProductId);

    private sealed record CreatedOrderDto(Guid OrderId);
}

internal static class StockTestExtensions
{
    /// <summary>New products start with no stock; put some on the shelf through the warehouse adjust endpoint.</summary>
    public static async Task StockAsync(this HttpClient warehouseClient, Guid productId, int quantity, int reorderThreshold)
    {
        using HttpResponseMessage response = await warehouseClient.PutAsJsonAsync(
            $"/api/inventory/stock/{productId}/adjust",
            new { quantityDelta = quantity, reorderThreshold, reason = "Opening stock count" });
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
    }
}
