using System.Globalization;
using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Dapper;
using Npgsql;
using Xunit;

namespace ModularMonolith.ConformanceTests;

/// <summary>
/// The read side every client and the benchmark lean on: the same fields in every list and detail response, the
/// search, category, status and owner filters, paging past the first page, newest-first ordering, and timestamps
/// in UTC that carry the stored instant to the microsecond.
/// </summary>
public sealed partial class PolyglotRuntimeConformanceTests
{
    private static readonly string[] ProductFields =
    [
        "id", "categoryId", "categoryName", "sku", "name", "description", "unitPrice", "currency", "weightGrams",
        "status", "createdAtUtc", "updatedAtUtc"
    ];

    private static readonly string[] CategoryFields = ["id", "slug", "name", "description", "productCount", "createdAtUtc"];

    private static readonly string[] StockItemFields =
    [
        "id", "productId", "sku", "productName", "quantityOnHand", "quantityReserved", "availableQuantity",
        "reorderThreshold", "isLowStock", "isDiscontinued", "updatedAtUtc"
    ];

    private static readonly string[] OrderFields =
    [
        "id", "orderNumber", "customerId", "customerName", "customerEmail", "shippingStreet", "shippingCity",
        "shippingCountry", "shippingPostalCode", "currency", "totalAmount", "status", "carrier", "trackingCode",
        "rejectionReason", "cancellationReason", "createdAtUtc", "updatedAtUtc", "items"
    ];

    private static readonly string[] OrderItemFields = ["id", "productId", "sku", "productName", "quantity", "unitPrice", "lineTotal"];

    private static readonly string[] OverviewFields =
    [
        "totalOrders", "pendingStockCount", "confirmedCount", "shippedCount", "deliveredCount",
        "rejectedOrCancelledCount", "confirmedRevenue"
    ];

    private static readonly string[] ShipmentFields =
    [
        "id", "shipmentNumber", "orderId", "orderNumber", "recipientName", "shippingStreet", "shippingCity",
        "shippingCountry", "shippingPostalCode", "status", "carrier", "trackingCode", "createdAtUtc",
        "dispatchedAtUtc", "deliveredAtUtc", "items"
    ];

    private static readonly string[] ShipmentItemFields = ["id", "productId", "sku", "productName", "quantity"];

    private static readonly string[] UserFields = ["id", "email", "firstName", "lastName", "isActive", "createdAtUtc", "roles"];

    private static readonly string[] PageFields = ["items", "page", "pageSize", "totalCount", "hasNextPage", "hasPreviousPage"];

    private static async Task VerifyReadContractAsync(string runtime, Uri baseUri, HttpClient anonClient, NpgsqlConnection db)
    {
        using HttpClient buyer = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouse = await CreateAuthenticatedClientAsync(baseUri, "warehouse@example.com", "Demo!Warehouse123");

        // Products: the page envelope, the fields, newest first across pages, and the page size limits.
        JsonElement all = await GetJsonAsync(runtime, anonClient, "/api/catalog/products?page=1&pageSize=100");
        AssertFields(runtime, "product page", all, PageFields);
        JsonElement[] products = [.. all.GetProperty("items").EnumerateArray()];
        Assert.True(products.Length >= 4, $"[{runtime}] The seed data must hold at least 4 products, found {products.Length}.");
        foreach (JsonElement product in products)
        {
            AssertFields(runtime, "product", product, ProductFields);
        }

        int total = all.GetProperty("totalCount").GetInt32();
        JsonElement first = await GetJsonAsync(runtime, anonClient, "/api/catalog/products?page=1&pageSize=2");
        JsonElement second = await GetJsonAsync(runtime, anonClient, "/api/catalog/products?page=2&pageSize=2");
        Assert.Equal(total, first.GetProperty("totalCount").GetInt32());
        Assert.Equal(total, second.GetProperty("totalCount").GetInt32());
        Assert.Equal(2, second.GetProperty("page").GetInt32());
        Assert.Equal(2, second.GetProperty("pageSize").GetInt32());
        Assert.True(first.GetProperty("hasNextPage").GetBoolean(), $"[{runtime}] Page 1 of {total} products by 2 has a next page.");
        Assert.False(first.GetProperty("hasPreviousPage").GetBoolean());
        Assert.True(second.GetProperty("hasPreviousPage").GetBoolean(), $"[{runtime}] Page 2 has a previous page.");
        AssertNewestFirst(runtime, "products", [.. first.GetProperty("items").EnumerateArray(), .. second.GetProperty("items").EnumerateArray()]);
        AssertNewestFirst(runtime, "products", products);

        JsonElement capped = await GetJsonAsync(runtime, anonClient, "/api/catalog/products?page=0&pageSize=1000");
        Assert.Equal(1, capped.GetProperty("page").GetInt32());
        Assert.Equal(100, capped.GetProperty("pageSize").GetInt32());
        JsonElement past = await GetJsonAsync(runtime, anonClient, $"/api/catalog/products?page={total + 1}&pageSize=1");
        Assert.Empty(past.GetProperty("items").EnumerateArray());
        Assert.Equal(total, past.GetProperty("totalCount").GetInt32());

        // Filters: category, status and a case-insensitive search on the name or the SKU.
        JsonElement sample = products[0];
        string categoryId = sample.GetProperty("categoryId").GetString()!;
        JsonElement byCategory = await GetJsonAsync(runtime, anonClient, $"/api/catalog/products?categoryId={categoryId}&pageSize=100");
        Assert.NotEmpty(byCategory.GetProperty("items").EnumerateArray());
        Assert.All(byCategory.GetProperty("items").EnumerateArray(), p => Assert.Equal(categoryId, p.GetProperty("categoryId").GetString()));
        bool allOnOnePage = total <= products.Length;
        if (allOnOnePage)
        {
            Assert.Equal(products.Count(p => p.GetProperty("categoryId").GetString() == categoryId), byCategory.GetProperty("totalCount").GetInt32());
        }

        JsonElement active = await GetJsonAsync(runtime, anonClient, "/api/catalog/products?status=Active&pageSize=100");
        Assert.All(active.GetProperty("items").EnumerateArray(), p => Assert.Equal("Active", p.GetProperty("status").GetString()));
        if (allOnOnePage)
        {
            Assert.Equal(products.Count(p => p.GetProperty("status").GetString() == "Active"), active.GetProperty("totalCount").GetInt32());
        }

        string sku = sample.GetProperty("sku").GetString()!;
        string term = sku[..Math.Min(sku.Length, 4)].ToLowerInvariant();
        JsonElement found = await GetJsonAsync(runtime, anonClient, $"/api/catalog/products?search={Uri.EscapeDataString(term)}&pageSize=100");
        Assert.Contains(found.GetProperty("items").EnumerateArray(), p => p.GetProperty("id").GetString() == sample.GetProperty("id").GetString());
        Assert.All(found.GetProperty("items").EnumerateArray(), p =>
            Assert.True(
                p.GetProperty("name").GetString()!.Contains(term, StringComparison.OrdinalIgnoreCase)
                || p.GetProperty("sku").GetString()!.Contains(term, StringComparison.OrdinalIgnoreCase),
                $"[{runtime}] Search '{term}' returned {p.GetProperty("sku").GetString()}, which does not match it."));

        // A timestamp carries the stored instant to the microsecond.
        Guid productId = Guid.Parse(sample.GetProperty("id").GetString()!);
        DateTime stored = new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc).AddTicks(1_234_560);
        await db.ExecuteAsync("UPDATE catalog.products SET updated_at_utc = @stored WHERE id = @productId", new { stored, productId });
        JsonElement detail = await GetJsonAsync(runtime, anonClient, $"/api/catalog/products/{productId}");
        AssertFields(runtime, "product detail", detail, ProductFields);
        Assert.Equal(stored, ParseUtc(runtime, detail.GetProperty("updatedAtUtc")));

        // Categories and stock.
        foreach (JsonElement category in (await GetJsonAsync(runtime, anonClient, "/api/catalog/categories")).EnumerateArray())
        {
            AssertFields(runtime, "category", category, CategoryFields);
        }

        JsonElement stock = await GetJsonAsync(runtime, anonClient, "/api/inventory/stock?page=1&pageSize=100");
        AssertFields(runtime, "stock page", stock, PageFields);
        foreach (JsonElement item in stock.GetProperty("items").EnumerateArray())
        {
            AssertFields(runtime, "stock item", item, StockItemFields);
        }

        JsonElement stockItem = stock.GetProperty("items").EnumerateArray().First();
        AssertFields(runtime, "stock by product", await GetJsonAsync(
            runtime, anonClient, $"/api/inventory/stock/{stockItem.GetProperty("productId").GetString()}"), StockItemFields);

        // The signed-in buyer: profile, own orders only, overview, own shipments only.
        JsonElement me = await GetJsonAsync(runtime, buyer, "/api/users/me");
        AssertFields(runtime, "current user", me, UserFields);
        string buyerId = me.GetProperty("id").GetString()!;

        JsonElement orders = await GetJsonAsync(runtime, buyer, "/api/orders?page=1&pageSize=100");
        AssertFields(runtime, "order page", orders, PageFields);
        JsonElement[] buyerOrders = [.. orders.GetProperty("items").EnumerateArray()];
        Assert.NotEmpty(buyerOrders);
        Assert.All(buyerOrders, o => Assert.Equal(buyerId, o.GetProperty("customerId").GetString()));
        AssertNewestFirst(runtime, "orders", buyerOrders);
        foreach (JsonElement order in buyerOrders)
        {
            AssertFields(runtime, "order", order, OrderFields);
            foreach (JsonElement line in order.GetProperty("items").EnumerateArray())
            {
                AssertFields(runtime, "order line", line, OrderItemFields);
            }
        }

        JsonElement orderDetail = await GetJsonAsync(runtime, buyer, $"/api/orders/{buyerOrders[0].GetProperty("id").GetString()}");
        AssertFields(runtime, "order detail", orderDetail, OrderFields);
        Assert.NotEmpty(orderDetail.GetProperty("items").EnumerateArray());
        AssertFields(runtime, "orders overview", await GetJsonAsync(runtime, buyer, "/api/orders/overview"), OverviewFields);

        JsonElement buyerShipments = await GetJsonAsync(runtime, buyer, "/api/shipments?page=1&pageSize=100");
        AssertFields(runtime, "shipment page", buyerShipments, PageFields);
        Guid[] shipmentIds = [.. buyerShipments.GetProperty("items").EnumerateArray().Select(s => Guid.Parse(s.GetProperty("id").GetString()!))];
        Assert.NotEmpty(shipmentIds);
        Guid[] owners = [.. await db.QueryAsync<Guid>(
            "SELECT DISTINCT customer_id FROM shipments.shipments WHERE id = ANY(@shipmentIds)", new { shipmentIds })];
        Assert.Equal(new[] { Guid.Parse(buyerId) }, owners);
        foreach (JsonElement shipment in buyerShipments.GetProperty("items").EnumerateArray())
        {
            AssertFields(runtime, "shipment", shipment, ShipmentFields);
            Assert.NotEmpty(shipment.GetProperty("items").EnumerateArray());
            foreach (JsonElement line in shipment.GetProperty("items").EnumerateArray())
            {
                AssertFields(runtime, "shipment line", line, ShipmentItemFields);
            }
        }

        // The warehouse sees every customer's shipments, filtered by status.
        int pending = await db.ExecuteScalarAsync<int>("SELECT COUNT(*)::int FROM shipments.shipments WHERE status = 'Pending'");
        JsonElement pendingPage = await GetJsonAsync(runtime, warehouse, "/api/shipments?status=Pending&page=1&pageSize=100");
        Assert.Equal(pending, pendingPage.GetProperty("totalCount").GetInt32());
        Assert.All(pendingPage.GetProperty("items").EnumerateArray(), s => Assert.Equal("Pending", s.GetProperty("status").GetString()));
        AssertNewestFirst(runtime, "shipments", [.. pendingPage.GetProperty("items").EnumerateArray()]);
    }

    private static async Task<JsonElement> GetJsonAsync(string runtime, HttpClient client, string path)
    {
        using HttpResponseMessage response = await client.GetAsync(new Uri(path, UriKind.Relative));
        string body = await response.Content.ReadAsStringAsync();
        Assert.True(response.StatusCode == HttpStatusCode.OK, $"[{runtime}] GET {path} returned {(int)response.StatusCode}: {body}");
        using JsonDocument document = JsonDocument.Parse(body);
        return document.RootElement.Clone();
    }

    private static void AssertFields(string runtime, string what, JsonElement element, string[] expected)
    {
        string[] actual = [.. element.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal)];
        Assert.True(
            actual.SequenceEqual(expected.Order(StringComparer.Ordinal)),
            $"[{runtime}] A {what} must have exactly [{string.Join(", ", expected.Order(StringComparer.Ordinal))}], got [{string.Join(", ", actual)}].");
        foreach (JsonProperty property in element.EnumerateObject().Where(p => p.Name.EndsWith("AtUtc", StringComparison.Ordinal)))
        {
            if (property.Value.ValueKind != JsonValueKind.Null)
            {
                ParseUtc(runtime, property.Value);
            }
        }
    }

    /// <summary>RFC 3339 in UTC with a "Z" and at most seven fractional digits; returns the instant it names.</summary>
    private static DateTime ParseUtc(string runtime, JsonElement value)
    {
        string text = value.GetString()!;
        Assert.True(
            UtcTimestamp().IsMatch(text),
            $"[{runtime}] Timestamps are RFC 3339 in UTC ending in Z, got '{text}'.");
        return DateTime.Parse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
    }

    private static void AssertNewestFirst(string runtime, string what, JsonElement[] items)
    {
        DateTime[] created = [.. items.Select(i => ParseUtc(runtime, i.GetProperty("createdAtUtc")))];
        for (int i = 1; i < created.Length; i++)
        {
            Assert.True(created[i] <= created[i - 1], $"[{runtime}] {what} must be newest first: {created[i - 1]:O} came before {created[i]:O}.");
        }
    }

    [GeneratedRegex(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?Z$")]
    private static partial Regex UtcTimestamp();
}
