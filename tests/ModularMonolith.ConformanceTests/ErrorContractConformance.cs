using System.Net;
using System.Text;
using System.Text.Json;

namespace ModularMonolith.ConformanceTests;

/// <summary>
/// The error half of the wire contract (spec §5.1): every runtime must answer the same bad request with the same
/// status, ProblemDetails <c>title</c> and <c>errors[].code</c> set. Validation codes are <c>&lt;Field&gt;.&lt;Rule&gt;</c>,
/// one per field. None of these requests change data.
/// </summary>
public sealed partial class PolyglotRuntimeConformanceTests
{
    private const string Validation = "General.Validation";
    private const string InvalidJson = "Request.InvalidJson";
    private const string EmptyId = "00000000-0000-0000-0000-000000000000";

    private sealed record ErrorCase(
        string Name,
        HttpMethod Method,
        string Path,
        string Caller,
        string? Body,
        HttpStatusCode Status,
        string Title,
        string[]? Codes = null);

    private static string Json(object value) => JsonSerializer.Serialize(value);

    private static string Chars(char c, int count) => new(c, count);

    private static IReadOnlyList<ErrorCase> ErrorCases(Guid productId, Guid categoryId, string seededSku, string seededSlug)
    {
        string id = Guid.NewGuid().ToString();
        HttpMethod get = HttpMethod.Get, post = HttpMethod.Post, put = HttpMethod.Put;
        string Product(string? categoryId = null, string sku = "CONF-ERR-1", string name = "Conformance", string description = "d", string currency = "USD") =>
            Json(new
            {
                categoryId = categoryId ?? id, sku, name, description, unitPrice = 10m, currency,
                weightGrams = 1, publishImmediately = false
            });
        var address = new
        {
            recipientName = "R", shippingStreet = "1 Main", shippingCity = "Austin", shippingCountry = "US", shippingPostalCode = "78701"
        };

        return
        [
            // ---- Validation: users
            new("register all empty", post, "/api/users/register", Anonymous,
                Json(new { email = "", password = "", firstName = "", lastName = "" }), HttpStatusCode.BadRequest, Validation,
                ["Email.NotEmpty", "FirstName.NotEmpty", "LastName.NotEmpty", "Password.NotEmpty"]),
            new("register format and lengths", post, "/api/users/register", Anonymous,
                Json(new { email = "not-an-email", password = "short", firstName = Chars('a', 101), lastName = "B" }),
                HttpStatusCode.BadRequest, Validation, ["Email.InvalidFormat", "FirstName.MaxLength", "Password.MinLength"]),
            new("register max lengths", post, "/api/users/register", Anonymous,
                Json(new { email = Chars('e', 250) + "@example.com", password = Chars('P', 129), firstName = "A", lastName = Chars('b', 101) }),
                HttpStatusCode.BadRequest, Validation, ["Email.MaxLength", "LastName.MaxLength", "Password.MaxLength"]),
            new("login empty", post, "/api/users/login", Anonymous, Json(new { email = "", password = "" }),
                HttpStatusCode.BadRequest, Validation, ["Email.NotEmpty", "Password.NotEmpty"]),
            new("login bad email", post, "/api/users/login", Anonymous, Json(new { email = "nope", password = "x" }),
                HttpStatusCode.BadRequest, Validation, ["Email.InvalidFormat"]),
            new("profile", put, "/api/users/me/profile", "Customer", Json(new { firstName = "", lastName = Chars('b', 101) }),
                HttpStatusCode.BadRequest, Validation, ["FirstName.NotEmpty", "LastName.MaxLength"]),
            new("role empty", put, $"/api/users/{id}/role", "Admin", Json(new { roleName = "" }),
                HttpStatusCode.BadRequest, Validation, ["RoleName.NotEmpty"]),
            new("role too long", put, $"/api/users/{id}/role", "Admin", Json(new { roleName = Chars('r', 51) }),
                HttpStatusCode.BadRequest, Validation, ["RoleName.MaxLength"]),

            // ---- Validation: catalog
            new("category empty", post, "/api/catalog/categories", "Admin",
                Json(new { slug = "", name = "", description = Chars('d', 501) }), HttpStatusCode.BadRequest, Validation,
                ["Description.MaxLength", "Name.NotEmpty", "Slug.NotEmpty"]),
            new("category format", post, "/api/catalog/categories", "Admin",
                Json(new { slug = "Bad Slug!", name = Chars('n', 121), description = (string?)null }), HttpStatusCode.BadRequest, Validation,
                ["Name.MaxLength", "Slug.InvalidFormat"]),
            new("category slug length", post, "/api/catalog/categories", "Admin",
                Json(new { slug = Chars('s', 81), name = "N", description = (string?)null }), HttpStatusCode.BadRequest, Validation,
                ["Slug.MaxLength"]),
            new("product empty", post, "/api/catalog/products", "Admin",
                Json(new
                {
                    categoryId = EmptyId, sku = "", name = "", description = "", unitPrice = 0m, currency = "",
                    weightGrams = 0, publishImmediately = false
                }),
                HttpStatusCode.BadRequest, Validation,
                [
                    "CategoryId.NotEmpty", "Currency.NotEmpty", "Name.NotEmpty", "Sku.NotEmpty", "UnitPrice.GreaterThan",
                    "WeightGrams.GreaterThan"
                ]),
            new("product format and lengths", post, "/api/catalog/products", "Admin",
                Product(sku: "BAD SKU!", name: Chars('x', 201), description: Chars('d', 2001), currency: "US"),
                HttpStatusCode.BadRequest, Validation, ["Currency.Length", "Description.MaxLength", "Name.MaxLength", "Sku.InvalidFormat"]),
            new("product sku length", post, "/api/catalog/products", "Admin",
                Product(sku: Chars('S', 41)),
                HttpStatusCode.BadRequest, Validation, ["Sku.MaxLength"]),
            new("price", put, $"/api/catalog/products/{id}/price", "Admin", Json(new { unitPrice = 0m }),
                HttpStatusCode.BadRequest, Validation, ["UnitPrice.GreaterThan"]),
            new("details", put, $"/api/catalog/products/{id}", "Admin",
                Json(new { name = "", description = (string?)null, weightGrams = 0 }), HttpStatusCode.BadRequest, Validation,
                ["Name.NotEmpty", "WeightGrams.GreaterThan"]),

            // ---- Validation: inventory
            new("restock", post, $"/api/inventory/stock/{productId}/restock", "WarehouseOperator",
                Json(new { quantity = 0, reference = Chars('r', 251) }), HttpStatusCode.BadRequest, Validation,
                ["Quantity.GreaterThan", "Reference.MaxLength"]),
            new("adjust empty reason", put, $"/api/inventory/stock/{productId}/adjust", "WarehouseOperator",
                Json(new { quantityDelta = 1, reorderThreshold = (int?)null, reason = "" }), HttpStatusCode.BadRequest, Validation,
                ["Reason.NotEmpty"]),
            new("adjust long reason", put, $"/api/inventory/stock/{productId}/adjust", "WarehouseOperator",
                Json(new { quantityDelta = 1, reorderThreshold = (int?)null, reason = Chars('r', 251) }), HttpStatusCode.BadRequest, Validation,
                ["Reason.MaxLength"]),
            new("purchase order empty", post, "/api/inventory/purchase-orders", "WarehouseOperator",
                Json(new { productId = EmptyId, supplier = "   ", quantity = 0 }), HttpStatusCode.BadRequest, Validation,
                ["ProductId.NotEmpty", "Quantity.OutOfRange", "Supplier.NotEmpty"]),
            new("purchase order limits", post, "/api/inventory/purchase-orders", "WarehouseOperator",
                Json(new { productId, supplier = Chars('s', 121), quantity = 1_000_001 }), HttpStatusCode.BadRequest, Validation,
                ["Quantity.OutOfRange", "Supplier.MaxLength"]),
            new("receipt empty", post, $"/api/inventory/purchase-orders/{id}/receive", "WarehouseOperator",
                Json(new { quantity = 0, receiptReference = "" }), HttpStatusCode.BadRequest, Validation,
                ["Quantity.OutOfRange", "ReceiptReference.NotEmpty"]),
            new("receipt long reference", post, $"/api/inventory/purchase-orders/{id}/receive", "WarehouseOperator",
                Json(new { quantity = 1, receiptReference = Chars('x', 101) }), HttpStatusCode.BadRequest, Validation,
                ["ReceiptReference.MaxLength"]),

            // ---- Validation: orders and shipments
            new("order empty", post, "/api/orders", "Customer",
                Json(new
                {
                    recipientName = (string?)null, shippingStreet = "", shippingCity = "", shippingCountry = "", shippingPostalCode = "",
                    items = Array.Empty<object>()
                }),
                HttpStatusCode.BadRequest, Validation,
                ["Items.NotEmpty", "ShippingCity.NotEmpty", "ShippingCountry.NotEmpty", "ShippingPostalCode.NotEmpty", "ShippingStreet.NotEmpty"]),
            new("order limits", post, "/api/orders", "Customer",
                Json(new
                {
                    recipientName = Chars('r', 201), shippingStreet = Chars('s', 251), shippingCity = Chars('c', 101),
                    shippingCountry = Chars('c', 101), shippingPostalCode = Chars('p', 31),
                    items = new object[] { new { productId = EmptyId, quantity = 0 }, new { productId, quantity = 10_001 } }
                }),
                HttpStatusCode.BadRequest, Validation,
                [
                    "Items[0].ProductId.NotEmpty", "Items[0].Quantity.GreaterThan", "Items[1].Quantity.LessThanOrEqual",
                    "RecipientName.MaxLength", "ShippingCity.MaxLength", "ShippingCountry.MaxLength", "ShippingPostalCode.MaxLength",
                    "ShippingStreet.MaxLength"
                ]),
            new("cancel reason", post, $"/api/orders/{id}/cancel", "Customer", Json(new { reason = Chars('x', 501) }),
                HttpStatusCode.BadRequest, Validation, ["Reason.MaxLength"]),
            new("dispatch", post, $"/api/shipments/{id}/dispatch", "WarehouseOperator",
                Json(new { carrier = "", trackingCode = Chars('t', 81) }), HttpStatusCode.BadRequest, Validation,
                ["Carrier.NotEmpty", "TrackingCode.MaxLength"]),
            new("dispatch carrier length", post, $"/api/shipments/{id}/dispatch", "WarehouseOperator",
                Json(new { carrier = Chars('c', 81), trackingCode = (string?)null }), HttpStatusCode.BadRequest, Validation,
                ["Carrier.MaxLength"]),

            // ---- Missing fields take their defaults and null strings mean "": both are then validated
            new("missing fields", post, "/api/users/register", Anonymous, "{}", HttpStatusCode.BadRequest, Validation,
                ["Email.NotEmpty", "FirstName.NotEmpty", "LastName.NotEmpty", "Password.NotEmpty"]),
            new("null strings", post, "/api/users/login", Anonymous, "{\"email\":null,\"password\":null}",
                HttpStatusCode.BadRequest, Validation, ["Email.NotEmpty", "Password.NotEmpty"]),
            new("missing number", post, $"/api/inventory/stock/{productId}/restock", "WarehouseOperator", "{}",
                HttpStatusCode.BadRequest, Validation, ["Quantity.GreaterThan"]),
            new("missing uuid", post, "/api/inventory/purchase-orders", "WarehouseOperator", "{\"supplier\":\"S\",\"quantity\":1}",
                HttpStatusCode.BadRequest, Validation, ["ProductId.NotEmpty"]),
            new("missing item fields", post, "/api/orders", "Customer",
                Json(new { address.recipientName, address.shippingStreet, address.shippingCity, address.shippingCountry, address.shippingPostalCode, items = new[] { new { } } }),
                HttpStatusCode.BadRequest, Validation, ["Items[0].ProductId.NotEmpty", "Items[0].Quantity.GreaterThan"]),

            // ---- Unreadable bodies
            new("malformed json", post, "/api/users/login", Anonymous, "{not json", HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("missing body", post, "/api/users/register", Anonymous, null, HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("wrong json types", post, "/api/users/login", Anonymous, "{\"email\":5,\"password\":true}",
                HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("uuid field not a uuid", post, "/api/catalog/products", "Admin",
                Product(categoryId: "not-a-uuid"), HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("null for a uuid field", post, "/api/catalog/products", "Admin",
                Product().Replace($"\"{id}\"", "null", StringComparison.Ordinal), HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("null for a number", post, $"/api/inventory/stock/{productId}/restock", "WarehouseOperator", "{\"quantity\":null}",
                HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("fraction for an integer", post, $"/api/inventory/stock/{productId}/restock", "WarehouseOperator", "{\"quantity\":1.5}",
                HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("string for a number", put, $"/api/catalog/products/{id}/price", "Admin", "{\"unitPrice\":\"ten\"}",
                HttpStatusCode.BadRequest, Validation, [InvalidJson]),
            new("bad nested item", post, "/api/orders", "Customer",
                Json(new { address.recipientName, address.shippingStreet, address.shippingCity, address.shippingCountry, address.shippingPostalCode, items = new[] { new { productId = "x", quantity = "1" } } }),
                HttpStatusCode.BadRequest, Validation, [InvalidJson]),

            // ---- Routing
            new("unknown route", get, "/api/does-not-exist", Anonymous, null, HttpStatusCode.NotFound, "General.NotFound"),
            new("non-uuid product id", get, "/api/catalog/products/not-a-guid", Anonymous, null, HttpStatusCode.NotFound, "General.NotFound"),
            new("non-uuid order id", get, "/api/orders/not-a-guid", "Customer", null, HttpStatusCode.NotFound, "General.NotFound"),
            new("unsupported method", HttpMethod.Delete, "/api/orders", "Admin", null, HttpStatusCode.MethodNotAllowed, "General.MethodNotAllowed"),

            // ---- Domain errors
            new("product not found", get, $"/api/catalog/products/{id}", Anonymous, null, HttpStatusCode.NotFound, "Catalog.ProductNotFound"),
            new("stock not found", get, $"/api/inventory/stock/{id}", Anonymous, null, HttpStatusCode.NotFound, "Inventory.StockItemNotFound"),
            new("order not found", get, $"/api/orders/{id}", "Admin", null, HttpStatusCode.NotFound, "Orders.NotFound"),
            new("shipment not found", get, $"/api/shipments/{id}", "WarehouseOperator", null, HttpStatusCode.NotFound, "Shipments.NotFound"),
            new("purchase order not found", post, $"/api/inventory/purchase-orders/{id}/receive", "WarehouseOperator",
                Json(new { quantity = 1, receiptReference = "R-1" }), HttpStatusCode.NotFound, "Inventory.PurchaseOrderNotFound"),
            new("user not found", put, $"/api/users/{id}/role", "Admin", Json(new { roleName = "Admin" }),
                HttpStatusCode.NotFound, "Users.NotFound"),
            new("unknown role", put, $"/api/users/{id}/role", "Admin", Json(new { roleName = "Bogus" }),
                HttpStatusCode.BadRequest, "Users.InvalidRole"),
            new("category not found", post, "/api/catalog/products", "Admin", Product(),
                HttpStatusCode.NotFound, "Catalog.CategoryNotFound"),
            new("duplicate sku", post, "/api/catalog/products", "Admin",
                Product(categoryId: categoryId.ToString(), sku: seededSku),
                HttpStatusCode.Conflict, "Catalog.DuplicateSku"),
            new("duplicate slug", post, "/api/catalog/categories", "Admin", Json(new { slug = seededSlug, name = "Dup", description = (string?)null }),
                HttpStatusCode.Conflict, "Catalog.CategorySlugExists"),
            new("already published", post, $"/api/catalog/products/{productId}/publish", "Admin", null,
                HttpStatusCode.Conflict, "Catalog.AlreadyPublished"),
            new("email in use", post, "/api/users/register", Anonymous,
                Json(new { email = "admin@example.com", password = "Valid!Pass123", firstName = "A", lastName = "B" }),
                HttpStatusCode.Conflict, "Users.EmailAlreadyInUse"),
            new("wrong password", post, "/api/users/login", Anonymous, Json(new { email = "admin@example.com", password = "Wrong!Pass123" }),
                HttpStatusCode.BadRequest, "Users.InvalidCredentials"),
            new("below reserved stock", put, $"/api/inventory/stock/{productId}/adjust", "WarehouseOperator",
                Json(new { quantityDelta = -1_000_000, reorderThreshold = (int?)null, reason = "conformance" }),
                HttpStatusCode.BadRequest, "Inventory.NegativeOnHand"),
            new("unavailable product", post, "/api/orders", "Customer",
                Json(new { address.recipientName, address.shippingStreet, address.shippingCity, address.shippingCountry, address.shippingPostalCode, items = new[] { new { productId = id, quantity = 1 } } }),
                HttpStatusCode.BadRequest, "Orders.ProductUnavailable")
        ];
    }

    private static async Task VerifyErrorContractAsync(string runtime, Uri baseUri, HttpClient anonClient)
    {
        using JsonDocument products = JsonDocument.Parse(await anonClient.GetStringAsync("/api/catalog/products?pageSize=100&status=Active"));
        JsonElement active = products.RootElement.GetProperty("items")[0];
        Guid productId = active.GetProperty("id").GetGuid();
        Guid categoryId = active.GetProperty("categoryId").GetGuid();
        string seededSku = active.GetProperty("sku").GetString()!;
        using JsonDocument categories = JsonDocument.Parse(await anonClient.GetStringAsync("/api/catalog/categories"));
        string seededSlug = categories.RootElement[0].GetProperty("slug").GetString()!;

        Dictionary<string, HttpClient> callers = new(StringComparer.Ordinal)
        {
            [Anonymous] = new HttpClient { BaseAddress = baseUri, Timeout = TimeSpan.FromSeconds(20) },
            ["Customer"] = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123"),
            ["WarehouseOperator"] = await CreateAuthenticatedClientAsync(baseUri, "warehouse@example.com", "Demo!Warehouse123"),
            ["Admin"] = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123")
        };

        List<string> mismatches = [];
        try
        {
            foreach (ErrorCase c in ErrorCases(productId, categoryId, seededSku, seededSlug))
            {
                using HttpRequestMessage request = new(c.Method, c.Path);
                if (c.Body is not null)
                {
                    request.Content = new StringContent(c.Body, Encoding.UTF8, "application/json");
                }
                else if (c.Method != HttpMethod.Get && c.Method != HttpMethod.Delete)
                {
                    request.Content = new StringContent(string.Empty, Encoding.UTF8, "application/json");
                }

                using HttpResponseMessage response = await callers[c.Caller].SendAsync(request);
                string raw = await response.Content.ReadAsStringAsync();
                string? title = null;
                string[] codes = [];
                try
                {
                    using JsonDocument doc = JsonDocument.Parse(raw);
                    if (doc.RootElement.ValueKind == JsonValueKind.Object)
                    {
                        if (doc.RootElement.TryGetProperty("title", out JsonElement t) && t.ValueKind == JsonValueKind.String)
                        {
                            title = t.GetString();
                        }

                        if (doc.RootElement.TryGetProperty("errors", out JsonElement errs) && errs.ValueKind == JsonValueKind.Array)
                        {
                            codes = errs.EnumerateArray()
                                .Select(e => $"{e.GetProperty("code").GetString()}{(e.TryGetProperty("type", out JsonElement ty) && ty.GetInt32() == 1 ? "" : " (type != 1)")}")
                                .Order(StringComparer.Ordinal)
                                .ToArray();
                        }
                    }
                }
                catch (JsonException)
                {
                    title = "<not json>";
                }

                string expectedCodes = c.Codes is null ? "" : string.Join(",", c.Codes.Order(StringComparer.Ordinal));
                string actualCodes = c.Codes is null ? "" : string.Join(",", codes);
                if (response.StatusCode != c.Status || title != c.Title || expectedCodes != actualCodes)
                {
                    mismatches.Add(
                        $"{c.Name} ({c.Method} {c.Path}): got {(int)response.StatusCode} {title} [{actualCodes}], " +
                        $"expected {(int)c.Status} {c.Title} [{expectedCodes}]");
                }
            }
        }
        finally
        {
            foreach (HttpClient client in callers.Values)
            {
                client.Dispose();
            }
        }

        if (mismatches.Count > 0)
        {
            throw new Xunit.Sdk.XunitException(
                $"[{runtime}] Error contract mismatches ({mismatches.Count}):\n  {string.Join("\n  ", mismatches)}");
        }
    }
}
