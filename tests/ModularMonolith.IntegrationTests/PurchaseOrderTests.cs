using System.Net;
using ModularMonolith.Common;
using ModularMonolith.Modules.Inventory.Features.Movements;
using ModularMonolith.Modules.Inventory.Features.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Features.Stock;
using Xunit;

namespace ModularMonolith.IntegrationTests;

public sealed class PurchaseOrderTests(ModularMonolithWebAppFactory factory) : IClassFixture<ModularMonolithWebAppFactory>
{
    private const string BasePath = "/api/inventory/purchase-orders";

    [Fact]
    public async Task Receipts_SerializeConcurrentDeliveries_AndPostExactlyOneMovementPerReference()
    {
        await factory.WaitForAsyncProcessingAsync();
        using HttpClient client = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
        StockItemResponse stock = (await client.GetFromJsonAsync<PagedList<StockItemResponse>>("/api/inventory/stock?pageSize=100"))!.Items
            .First(s => !s.IsDiscontinued);
        using HttpResponseMessage created = await client.PostAsJsonAsync(BasePath, new
        {
            stock.ProductId,
            supplier = " Meridian ",
            quantity = 5
        });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        Guid id = (await created.Content.ReadFromJsonAsync<CreatedPurchaseOrder>())!.PurchaseOrderId;
        string receive = $"{BasePath}/{id}/receive";
        string reference = $"Dock-{Guid.NewGuid():N}";
        var delivery = new { quantity = 2, receiptReference = reference };
        HttpResponseMessage[] duplicates = await Task.WhenAll(
            client.PostAsJsonAsync(receive, delivery), client.PostAsJsonAsync(receive, delivery));
        Assert.All(duplicates, r => Assert.Equal(HttpStatusCode.NoContent, r.StatusCode));

        PurchaseOrderResponse partial = await ReadAsync(client, id);
        Assert.Equal("PartiallyReceived", partial.Status);
        Assert.Equal("Meridian", partial.Supplier);
        Assert.Equal(stock.Sku, partial.Sku);
        Assert.Equal(2, partial.ReceivedQuantity);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(receive, new { quantity = 1, receiptReference = reference })).StatusCode);

        HttpResponseMessage[] balanceRace = await Task.WhenAll(
            client.PostAsJsonAsync(receive, new { quantity = 3, receiptReference = reference + "-A" }),
            client.PostAsJsonAsync(receive, new { quantity = 3, receiptReference = reference + "-B" }));
        Assert.Single(balanceRace, r => r.StatusCode == HttpStatusCode.NoContent);
        Assert.Single(balanceRace, r => r.StatusCode == HttpStatusCode.Conflict);
        Assert.Equal("Received", (await ReadAsync(client, id)).Status);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync(receive, delivery)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsync($"{BasePath}/{id}/cancel", null)).StatusCode);

        StockItemResponse updated = (await client.GetFromJsonAsync<StockItemResponse>($"/api/inventory/stock/{stock.ProductId}"))!;
        Assert.Equal(stock.QuantityOnHand + 5, updated.QuantityOnHand);
        StockMovementResponse[] movements = (await client.GetFromJsonAsync<StockMovementResponse[]>($"/api/inventory/movements?productId={stock.ProductId}"))!;
        Assert.Equal(2, movements.Count(m => m.Reference.StartsWith(reference, StringComparison.Ordinal)));
        Assert.Single(movements, m => m.Reference == reference && m.QuantityDelta == 2 && m.MovementType == "Restock");
    }

    [Fact]
    public async Task Cancellation_PreservesPreviouslyReceivedStock_AndRejectsNewDeliveries()
    {
        await factory.WaitForAsyncProcessingAsync();
        using HttpClient warehouse = await factory.CreateAuthenticatedClientAsync("warehouse@example.com", "Demo!Warehouse123");
        using HttpClient buyer = await factory.CreateAuthenticatedClientAsync("buyer@example.com", "Demo!Buyer123");
        using HttpClient anon = factory.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync(BasePath)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await buyer.GetAsync(BasePath)).StatusCode);
        Guid productId = (await warehouse.GetFromJsonAsync<PagedList<StockItemResponse>>("/api/inventory/stock?pageSize=100"))!.Items.First(s => !s.IsDiscontinued).ProductId;
        var order = new { productId, supplier = "Meridian", quantity = 8 };
        Assert.Equal(HttpStatusCode.Forbidden, (await buyer.PostAsJsonAsync(BasePath, order)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await warehouse.PostAsJsonAsync(BasePath, new { productId, supplier = " ", quantity = 1 })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await warehouse.PostAsJsonAsync(BasePath, new { productId = Guid.NewGuid(), supplier = "Meridian", quantity = 1 })).StatusCode);
        using HttpResponseMessage created = await warehouse.PostAsJsonAsync(BasePath, order);
        Guid id = (await created.Content.ReadFromJsonAsync<CreatedPurchaseOrder>())!.PurchaseOrderId;
        string receive = $"{BasePath}/{id}/receive";
        var delivery = new { receiptReference = "Packing slip 1", quantity = 3 };
        Assert.Equal(HttpStatusCode.BadRequest, (await warehouse.PostAsJsonAsync(receive, new { receiptReference = " ", quantity = 1 })).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await warehouse.PostAsJsonAsync(receive, new { receiptReference = "Oversize", quantity = 9 })).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsJsonAsync(receive, delivery)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsync($"{BasePath}/{id}/cancel", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsync($"{BasePath}/{id}/cancel", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouse.PostAsJsonAsync(receive, delivery)).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await warehouse.PostAsJsonAsync(receive, new { receiptReference = "Packing slip 2", quantity = 5 })).StatusCode);
        PurchaseOrderResponse cancelled = await ReadAsync(warehouse, id);
        Assert.Equal("Cancelled", cancelled.Status);
        Assert.Equal(3, cancelled.ReceivedQuantity);
    }

    private static async Task<PurchaseOrderResponse> ReadAsync(HttpClient client, Guid id) =>
        Assert.Single((await client.GetFromJsonAsync<PagedList<PurchaseOrderResponse>>($"{BasePath}?pageSize=100"))!.Items, p => p.Id == id);

    private sealed record CreatedPurchaseOrder(Guid PurchaseOrderId);
}
