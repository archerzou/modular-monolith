using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Dapper;
using Npgsql;
using Xunit;

namespace ModularMonolith.ConformanceTests;

/// <summary>
/// A retried order placement with the same Idempotency-Key returns the first order instead of placing another, and
/// once the warehouse starts picking an order the customer can no longer cancel it.
/// </summary>
public sealed partial class PolyglotRuntimeConformanceTests
{
    private static async Task VerifyIdempotentOrdersAndFulfilmentLockAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        using HttpClient admin = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123");
        using HttpClient buyer = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouse = await CreateAuthenticatedClientAsync(baseUri, "warehouse@example.com", "Demo!Warehouse123");

        CategoryDto[] categories = (await anonClient.GetFromJsonAsync<CategoryDto[]>("/api/catalog/categories"))!;
        using HttpResponseMessage created = await admin.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = $"IDEM-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}",
            name = "Retry-safe Patch Panel",
            description = "Idempotent order placement conformance SKU",
            unitPrice = 80.00m,
            currency = "USD",
            weightGrams = 900,
            publishImmediately = true
        });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        Guid productId = (await created.Content.ReadFromJsonAsync<CreatedProductDto>())!.ProductId;
        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        await StockProductAsync(admin, productId, 10, 1);

        var body = new
        {
            recipientName = "Retry Dock",
            shippingStreet = "1 Retry Rd",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId, quantity = 2 } }
        };
        string key = $"checkout-{Guid.NewGuid():N}";

        async Task<HttpResponseMessage> PlaceAsync(HttpClient client, string idempotencyKey)
        {
            using HttpRequestMessage request = new(HttpMethod.Post, "/api/orders") { Content = JsonContent.Create(body) };
            request.Headers.TryAddWithoutValidation("Idempotency-Key", idempotencyKey);
            return await client.SendAsync(request);
        }

        HttpResponseMessage[] retries = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => PlaceAsync(buyer, key)));
        Guid[] orderIds = await Task.WhenAll(retries.Select(async r =>
        {
            Assert.Equal(HttpStatusCode.Created, r.StatusCode);
            return (await r.Content.ReadFromJsonAsync<CreatedOrderDto>())!.OrderId;
        }));
        foreach (HttpResponseMessage r in retries)
        {
            r.Dispose();
        }

        Guid orderId = orderIds[0];
        Assert.True(orderIds.All(id => id == orderId),
            $"[{runtime}] Concurrent retries with one Idempotency-Key must return one order, got [{string.Join(", ", orderIds)}].");
        using (HttpResponseMessage replay = await PlaceAsync(buyer, key))
        {
            Assert.Equal(orderId, (await replay.Content.ReadFromJsonAsync<CreatedOrderDto>())!.OrderId);
        }

        // Keys are scoped to the customer: another customer's identical key places its own order.
        using (HttpResponseMessage otherCustomer = await PlaceAsync(admin, key))
        {
            Assert.Equal(HttpStatusCode.Created, otherCustomer.StatusCode);
            Assert.NotEqual(orderId, (await otherCustomer.Content.ReadFromJsonAsync<CreatedOrderDto>())!.OrderId);
        }

        using (HttpResponseMessage tooLong = await PlaceAsync(buyer, new string('k', 101)))
        {
            Assert.Equal(HttpStatusCode.BadRequest, tooLong.StatusCode);
            using JsonDocument problem = JsonDocument.Parse(await tooLong.Content.ReadAsStringAsync());
            Assert.Contains(problem.RootElement.GetProperty("errors").EnumerateArray(),
                e => e.GetProperty("code").GetString() == "IdempotencyKey.MaxLength");
        }

        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        Assert.Equal(1, await db.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM orders.orders WHERE idempotency_key = @Key AND id = @Id", new { Key = key, Id = orderId }));

        // Picking starts: the order is told, and cancelling is refused from then on.
        ShipmentDto shipment = Assert.Single(await ListShipmentsAsync(warehouse), s => s.OrderId == orderId);
        Assert.Equal(HttpStatusCode.NoContent,
            (await warehouse.PostAsync($"/api/shipments/{shipment.Id}/start-picking", null)).StatusCode);
        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        using (HttpResponseMessage refused = await buyer.PostAsJsonAsync($"/api/orders/{orderId}/cancel", new { reason = "Too late" }))
        {
            Assert.Equal("409 Orders.FulfilmentStarted", await OutcomeAsync(refused));
        }

        OrderDto order = (await buyer.GetFromJsonAsync<OrderDto>($"/api/orders/{orderId}"))!;
        Assert.Equal("Confirmed", order.Status);
        StockItemDto stock = (await anonClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{productId}"))!;
        Assert.Equal(10, stock.QuantityOnHand);
        Assert.Equal(4, stock.QuantityReserved);
        Assert.Equal(HttpStatusCode.Forbidden, (await buyer.GetAsync("/api/inventory/movements")).StatusCode);
    }

    private static async Task<ShipmentDto[]> ListShipmentsAsync(HttpClient client) =>
        (await client.GetFromJsonAsync<PagedDto<ShipmentDto>>("/api/shipments?pageSize=100"))!.Items;
}
