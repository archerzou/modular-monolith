using System.Net;
using Dapper;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using ModularMonolith.Common;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Features.Categories;
using ModularMonolith.Modules.Inventory.Features.Reservations;
using ModularMonolith.Modules.Inventory.Features.Stock;
using ModularMonolith.Modules.Orders.Features.Orders;
using ModularMonolith.Modules.Shipments.Features.Shipments;
using Xunit;

namespace ModularMonolith.IntegrationTests;

public sealed class HardeningTests(ModularMonolithWebAppFactory factory) : IClassFixture<ModularMonolithWebAppFactory>
{
    [Fact]
    public async Task PlaceOrder_WithTheSameIdempotencyKey_CreatesOneOrder()
    {
        await factory.WaitForAsyncProcessingAsync();
        using HttpClient admin = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouse = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
        Guid productId = await CreateStockedProductAsync(admin, warehouse, "IDEM", 5);

        string key = $"checkout-{Guid.CreateVersion7():N}";
        Guid[] orderIds = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => PlaceOrderAsync(buyer, productId, 1, key)));

        Assert.Single(orderIds.Distinct());
        Assert.Matches("^ORD-\\d{8}-[0-9A-F]{12}$", (await buyer.GetFromJsonAsync<OrderResponse>($"/api/orders/{orderIds[0]}"))!.OrderNumber);

        await using NpgsqlConnection connection = new(factory.ConnectionString);
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM orders.orders WHERE idempotency_key = @key", new { key }));

        // A different key is a different order; an oversized key is a validation error.
        Assert.NotEqual(orderIds[0], await PlaceOrderAsync(buyer, productId, 1, $"{key}-2"));
        using HttpRequestMessage oversized = OrderRequest(productId, 1, new string('k', 101));
        Assert.Equal(HttpStatusCode.BadRequest, (await buyer.SendAsync(oversized)).StatusCode);
    }

    [Fact]
    public async Task CancelOrder_IsRefused_OnceTheWarehouseStartsPicking()
    {
        await factory.WaitForAsyncProcessingAsync();
        using HttpClient admin = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouse = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
        Guid productId = await CreateStockedProductAsync(admin, warehouse, "PICK", 4);

        Guid orderId = await PlaceOrderAsync(buyer, productId, 2, idempotencyKey: null);
        await factory.WaitForAsyncProcessingAsync();
        ShipmentResponse shipment = (await warehouse.GetFromJsonAsync<PagedList<ShipmentResponse>>("/api/shipments?pageSize=100"))!
            .Items.Single(s => s.OrderId == orderId);
        Assert.Matches("^SHP-\\d{8}-[0-9A-F]{12}$", shipment.ShipmentNumber);

        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsync($"/api/shipments/{shipment.Id}/start-picking", null)).StatusCode);
        await factory.WaitForAsyncProcessingAsync();

        using HttpResponseMessage cancel = await buyer.PostAsJsonAsync($"/api/orders/{orderId}/cancel", new { reason = "Changed my mind" });
        Assert.Equal(HttpStatusCode.Conflict, cancel.StatusCode);
        Assert.Contains("Orders.FulfilmentStarted", await cancel.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        // Stock stays reserved for the shipment and leaves on dispatch.
        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsJsonAsync(
            $"/api/shipments/{shipment.Id}/dispatch", new { carrier = "DHL", trackingCode = (string?)null })).StatusCode);
        await factory.WaitForAsyncProcessingAsync();
        StockItemResponse stock = (await warehouse.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{productId}"))!;
        Assert.Equal(2, stock.QuantityOnHand);
        Assert.Equal(0, stock.QuantityReserved);
        Assert.Equal("Shipped", (await buyer.GetFromJsonAsync<OrderResponse>($"/api/orders/{orderId}"))!.Status);
    }

    [Fact]
    public async Task DispatchAfterRelease_TakesOnlyOnHandStock_AndLeavesOtherReservationsAlone()
    {
        await factory.WaitForAsyncProcessingAsync();
        using HttpClient admin = await factory.CreateAuthenticatedClientAsync("admin@example.com", "Demo!Admin123");
        using HttpClient warehouse = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
        Guid productId = await CreateStockedProductAsync(admin, warehouse, "RLS", 10);
        StockItemResponse before = (await warehouse.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{productId}"))!;

        await using AsyncServiceScope scope = factory.Services.CreateAsyncScope();
        ReserveOrderStockCommandHandler reserve = scope.ServiceProvider.GetRequiredService<ReserveOrderStockCommandHandler>();
        ReleaseOrderStockCommandHandler release = scope.ServiceProvider.GetRequiredService<ReleaseOrderStockCommandHandler>();
        CommitDispatchedStockCommandHandler commit = scope.ServiceProvider.GetRequiredService<CommitDispatchedStockCommandHandler>();

        Guid cancelledOrder = Guid.CreateVersion7();
        Guid otherOrder = Guid.CreateVersion7();
        foreach ((Guid orderId, int quantity) in new[] { (cancelledOrder, 3), (otherOrder, 4) })
        {
            Assert.True((await reserve.Handle(new ReserveOrderStockCommand(
                orderId, $"ORD-T-{orderId:N}"[..20], "Dock", "1 Street", "Austin", "USA", "78701",
                [new ReserveOrderStockLine(productId, before.Sku, before.ProductName, quantity)]))).IsSuccess);
        }

        // The order was cancelled before the shipment's dispatch event arrived.
        Assert.True((await release.Handle(new ReleaseOrderStockCommand(cancelledOrder, "ORD-T"))).IsSuccess);
        Assert.True((await commit.Handle(new CommitDispatchedStockCommand(cancelledOrder, "SHP-T-1"))).IsSuccess);
        Assert.True((await commit.Handle(new CommitDispatchedStockCommand(cancelledOrder, "SHP-T-1"))).IsSuccess);

        StockItemResponse after = (await warehouse.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{productId}"))!;
        Assert.Equal(before.QuantityOnHand - 3, after.QuantityOnHand);
        Assert.Equal(4, after.QuantityReserved);
    }

    [Fact]
    public async Task MessageRetention_PurgesOnlyExpiredProcessedMessages()
    {
        await factory.WaitForAsyncProcessingAsync();
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        Guid expiredOutbox = Guid.CreateVersion7();
        Guid freshOutbox = Guid.CreateVersion7();
        Guid pendingOutbox = Guid.CreateVersion7();
        Guid expiredInbox = Guid.CreateVersion7();
        Guid freshInbox = Guid.CreateVersion7();
        DateTime old = DateTime.UtcNow.AddDays(-30);
        await connection.ExecuteAsync(
            """
            INSERT INTO catalog.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc, attempt_count, next_attempt_on_utc)
            VALUES (@expiredOutbox, 'test', '{}', @old, @old, 0, NULL),
                   (@freshOutbox, 'test', '{}', now(), now(), 0, NULL),
                   (@pendingOutbox, 'test', '{}', @old, NULL, 10, NULL);
            INSERT INTO catalog.outbox_message_consumers (outbox_message_id, name) VALUES (@expiredOutbox, 'test.consumer');
            INSERT INTO catalog.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)
            VALUES (@expiredInbox, 'test', '{}', @old, @old), (@freshInbox, 'test', '{}', now(), now());
            INSERT INTO catalog.inbox_message_consumers (inbox_message_id, name) VALUES (@expiredInbox, 'test.consumer');
            """,
            new { expiredOutbox, freshOutbox, pendingOutbox, expiredInbox, freshInbox, old });

        await using AsyncServiceScope scope = factory.Services.CreateAsyncScope();
        NpgsqlDataSource dataSource = scope.ServiceProvider.GetRequiredService<NpgsqlDataSource>();
        Assert.Equal(0, await MessageRetention.PurgeAsync(dataSource, "catalog", 0, CancellationToken.None));
        Assert.True(await MessageRetention.PurgeAsync(dataSource, "catalog", 7, CancellationToken.None) >= 2);

        Guid[] remaining = (await connection.QueryAsync<Guid>(
            """
            SELECT id FROM catalog.outbox_messages WHERE id = ANY(@ids)
            UNION ALL SELECT id FROM catalog.inbox_messages WHERE id = ANY(@ids)
            UNION ALL SELECT outbox_message_id FROM catalog.outbox_message_consumers WHERE outbox_message_id = ANY(@ids)
            UNION ALL SELECT inbox_message_id FROM catalog.inbox_message_consumers WHERE inbox_message_id = ANY(@ids)
            """,
            new { ids = new[] { expiredOutbox, freshOutbox, pendingOutbox, expiredInbox, freshInbox } })).ToArray();
        Assert.Equal(new[] { freshInbox, freshOutbox, pendingOutbox }.Order(), remaining.Order());

        await connection.ExecuteAsync(
            "DELETE FROM catalog.outbox_messages WHERE id = ANY(@ids); DELETE FROM catalog.inbox_messages WHERE id = ANY(@ids);",
            new { ids = new[] { freshOutbox, pendingOutbox, freshInbox } });
    }

    [Fact]
    public async Task Customers_CannotReadInventoryMovements()
    {
        using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        Assert.Equal(HttpStatusCode.Forbidden, (await buyer.GetAsync("/api/inventory/movements")).StatusCode);
    }

    [Fact]
    public async Task PlaceOrder_WithMissingNullOrTooManyItems_IsAValidationError()
    {
        using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        const string address =
            "\"shippingStreet\":\"1 Hardening Way\",\"shippingCity\":\"Austin\",\"shippingCountry\":\"USA\",\"shippingPostalCode\":\"78701\"";
        string line = $"{{\"productId\":\"{Guid.NewGuid()}\",\"quantity\":1}}";

        (string Body, string ErrorCode)[] cases =
        [
            ($"{{{address}}}", "Items.NotEmpty"),
            ($"{{{address},\"items\":null}}", "Items.NotEmpty"),
            ($"{{{address},\"items\":[null]}}", "Items[0].ProductId.NotEmpty"),
            ($"{{{address},\"items\":[{string.Join(',', Enumerable.Repeat(line, 101))}]}}", "Items.MaxLength")
        ];

        foreach ((string body, string errorCode) in cases)
        {
            using StringContent content = new(body, System.Text.Encoding.UTF8, "application/json");
            using HttpResponseMessage response = await buyer.PostAsync("/api/orders", content);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Contains(errorCode, await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task StockRejection_ForManyLines_IsStoredWithAReasonThatFitsItsColumn()
    {
        Guid orderId = Guid.CreateVersion7();
        ReserveOrderStockLine[] lines = Enumerable.Range(0, 100)
            .Select(i => new ReserveOrderStockLine(Guid.CreateVersion7(), $"MISSING-SKU-{i:D8}", "Missing", 1))
            .ToArray();

        await using (AsyncServiceScope scope = factory.Services.CreateAsyncScope())
        {
            ReserveOrderStockCommandHandler handler = scope.ServiceProvider.GetRequiredService<ReserveOrderStockCommandHandler>();
            Assert.True((await handler.Handle(new ReserveOrderStockCommand(
                orderId, "MANY-LINES", "Buyer", "Street", "City", "Country", "123", lines))).IsSuccess);
        }

        await factory.WaitForAsyncProcessingAsync();
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        (string Status, string Reason) rejection = await connection.QuerySingleAsync<(string, string)>(
            "SELECT status, rejection_reason FROM inventory.stock_reservations WHERE order_id = @orderId",
            new { orderId });
        Assert.Equal("Rejected", rejection.Status);
        Assert.InRange(rejection.Reason.Length, 1, ReserveOrderStockCommandHandler.MaxRejectionReasonLength);
        Assert.EndsWith("more lines cannot be reserved.", rejection.Reason, StringComparison.Ordinal);
    }

    private async Task<Guid> CreateStockedProductAsync(HttpClient admin, HttpClient warehouse, string prefix, int quantity)
    {
        CategoryResponse[] categories = (await admin.GetFromJsonAsync<CategoryResponse[]>("/api/catalog/categories"))!;
        using HttpResponseMessage created = await admin.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = $"{prefix}-{Guid.CreateVersion7().ToString("N")[^6..].ToUpperInvariant()}",
            name = $"{prefix} test unit",
            description = "Hardening test product",
            unitPrice = 100m,
            currency = "USD",
            weightGrams = 500,
            publishImmediately = true
        });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        Guid productId = (await created.Content.ReadFromJsonAsync<CreatedProduct>())!.ProductId;
        await factory.WaitForAsyncProcessingAsync();

        StockItemResponse provisioned = (await warehouse.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{productId}"))!;
        Assert.Equal(0, provisioned.QuantityOnHand);
        await warehouse.StockAsync(productId, quantity, 1);
        return productId;
    }

    private static async Task<Guid> PlaceOrderAsync(HttpClient buyer, Guid productId, int quantity, string? idempotencyKey)
    {
        using HttpRequestMessage request = OrderRequest(productId, quantity, idempotencyKey);
        using HttpResponseMessage response = await buyer.SendAsync(request);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<CreatedOrder>())!.OrderId;
    }

    private static HttpRequestMessage OrderRequest(Guid productId, int quantity, string? idempotencyKey)
    {
        HttpRequestMessage request = new(HttpMethod.Post, "/api/orders")
        {
            Content = JsonContent.Create(new
            {
                recipientName = "Receiving dock",
                shippingStreet = "1 Hardening Way",
                shippingCity = "Austin",
                shippingCountry = "USA",
                shippingPostalCode = "78701",
                items = new[] { new { productId, quantity } }
            })
        };
        if (idempotencyKey is not null)
        {
            request.Headers.Add("Idempotency-Key", idempotencyKey);
        }

        return request;
    }

    private sealed record CreatedProduct(Guid ProductId);

    private sealed record CreatedOrder(Guid OrderId);
}
