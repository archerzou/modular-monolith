using System.Net;
using System.Net.Http.Json;
using System.Text;

namespace ModularMonolith.ConformanceTests;

/// <summary>
/// Every route × {anonymous, customer, warehouse operator, admin}. A caller without the route's permission must
/// get 401 (anonymous) or 403 (signed in); a caller with it must get anything but 401/403. Bodies are well-formed
/// but point at missing ids or fail validation, so allowed calls never change seeded data.
/// </summary>
public sealed partial class PolyglotRuntimeConformanceTests
{
    private const string Anonymous = "anonymous";

    private static readonly Dictionary<string, string[]> RolePermissions = new(StringComparer.Ordinal)
    {
        [Anonymous] = [],
        ["Customer"] = ["users:read", "catalog:read", "orders:read", "orders:create", "shipments:read"],
        ["WarehouseOperator"] =
        [
            "users:read", "catalog:read", "inventory:read", "inventory:modify", "orders:read",
            "shipments:read", "shipments:manage", "system:read"
        ],
        ["Admin"] =
        [
            "users:read", "users:modify", "catalog:read", "catalog:modify", "inventory:read", "inventory:modify",
            "orders:read", "orders:create", "orders:manage", "shipments:read", "shipments:manage",
            "system:read", "system:manage"
        ]
    };

    /// <summary>(method, path, required permission or null for public, JSON body or null).</summary>
    private static IReadOnlyList<(HttpMethod Method, string Path, string? Permission, object? Body)> RouteMatrix()
    {
        string id = Guid.NewGuid().ToString();
        return
        [
            (HttpMethod.Get, "/api/system/architecture", null, null),
            (HttpMethod.Get, "/api/system/demo-personas", null, null),
            (HttpMethod.Get, "/api/system/event-bus/dead-letters", "system:read", null),
            (HttpMethod.Post, $"/api/system/event-bus/dead-letters/{id}/replay", "system:manage", null),

            (HttpMethod.Post, "/api/users/register", null, new { email = "", password = "", firstName = "", lastName = "" }),
            (HttpMethod.Post, "/api/users/login", null, new { email = "", password = "" }),
            (HttpMethod.Get, "/api/users/me", "users:read", null),
            (HttpMethod.Put, "/api/users/me/profile", "users:read", new { firstName = "", lastName = "" }),
            (HttpMethod.Get, "/api/users", "users:modify", null),
            (HttpMethod.Put, $"/api/users/{id}/role", "users:modify", new { roleName = "Admin" }),

            (HttpMethod.Get, "/api/catalog/categories", null, null),
            (HttpMethod.Post, "/api/catalog/categories", "catalog:modify", new { slug = "", name = "", description = (string?)null }),
            (HttpMethod.Get, "/api/catalog/products", null, null),
            (HttpMethod.Get, $"/api/catalog/products/{id}", null, null),
            (HttpMethod.Post, "/api/catalog/products", "catalog:modify", new
            {
                categoryId = id, sku = "", name = "", description = "", unitPrice = -1m, currency = "USD",
                weightGrams = -1, publishImmediately = false
            }),
            (HttpMethod.Put, $"/api/catalog/products/{id}", "catalog:modify", new { name = "", description = (string?)null, weightGrams = -1 }),
            (HttpMethod.Put, $"/api/catalog/products/{id}/price", "catalog:modify", new { unitPrice = -1m }),
            (HttpMethod.Post, $"/api/catalog/products/{id}/publish", "catalog:modify", null),
            (HttpMethod.Post, $"/api/catalog/products/{id}/discontinue", "catalog:modify", null),

            (HttpMethod.Get, "/api/inventory/stock", null, null),
            (HttpMethod.Get, $"/api/inventory/stock/{id}", null, null),
            (HttpMethod.Get, "/api/inventory/movements", "inventory:read", null),
            (HttpMethod.Post, $"/api/inventory/stock/{id}/restock", "inventory:modify", new { quantity = 0, reference = (string?)null }),
            (HttpMethod.Put, $"/api/inventory/stock/{id}/adjust", "inventory:modify", new { quantityDelta = 0, reorderThreshold = (int?)null, reason = "" }),
            (HttpMethod.Get, "/api/inventory/purchase-orders", "inventory:modify", null),
            (HttpMethod.Post, "/api/inventory/purchase-orders", "inventory:modify", new { productId = id, supplier = "", quantity = 0 }),
            (HttpMethod.Post, $"/api/inventory/purchase-orders/{id}/receive", "inventory:modify", new { quantity = 0, receiptReference = "x" }),
            (HttpMethod.Post, $"/api/inventory/purchase-orders/{id}/cancel", "inventory:modify", null),

            (HttpMethod.Get, "/api/orders", "orders:read", null),
            (HttpMethod.Get, "/api/orders/overview", "orders:read", null),
            (HttpMethod.Get, $"/api/orders/{id}", "orders:read", null),
            (HttpMethod.Post, "/api/orders", "orders:create", new
            {
                recipientName = "", shippingStreet = "", shippingCity = "", shippingCountry = "", shippingPostalCode = "",
                items = Array.Empty<object>()
            }),
            (HttpMethod.Post, $"/api/orders/{id}/cancel", "orders:create", new { reason = "Authorization matrix" }),

            (HttpMethod.Get, "/api/shipments", "shipments:read", null),
            (HttpMethod.Get, $"/api/shipments/{id}", "shipments:read", null),
            (HttpMethod.Post, $"/api/shipments/{id}/start-picking", "shipments:manage", null),
            (HttpMethod.Post, $"/api/shipments/{id}/pack", "shipments:manage", null),
            (HttpMethod.Post, $"/api/shipments/{id}/dispatch", "shipments:manage", new { carrier = "", trackingCode = (string?)null }),
            (HttpMethod.Post, $"/api/shipments/{id}/deliver", "shipments:manage", null)
        ];
    }

    private static async Task VerifyAuthorizationMatrixAsync(string runtime, Uri baseUri)
    {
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
            foreach ((HttpMethod method, string path, string? permission, object? body) in RouteMatrix())
            {
                foreach ((string role, HttpClient client) in callers)
                {
                    using HttpRequestMessage request = new(method, path);
                    request.Content = body is null
                        ? new StringContent(string.Empty, Encoding.UTF8, "application/json")
                        : JsonContent.Create(body);
                    using HttpResponseMessage response = await client.SendAsync(request);
                    HttpStatusCode actual = response.StatusCode;

                    bool allowed = permission is null || RolePermissions[role].Contains(permission, StringComparer.Ordinal);
                    HttpStatusCode? expectedDenial = null;
                    if (!allowed)
                    {
                        expectedDenial = role == Anonymous ? HttpStatusCode.Unauthorized : HttpStatusCode.Forbidden;
                    }

                    bool ok = expectedDenial is HttpStatusCode denial
                        ? actual == denial
                        : actual is not (HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden);
                    if (!ok)
                    {
                        string expected = expectedDenial is { } d
                            ? ((int)d).ToString(System.Globalization.CultureInfo.InvariantCulture)
                            : "not 401/403";
                        mismatches.Add($"{method} {path} as {role}: got {(int)actual}, expected {expected}");
                    }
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
                $"[{runtime}] Authorization matrix mismatches ({mismatches.Count}):\n  {string.Join("\n  ", mismatches)}");
        }
    }
}
