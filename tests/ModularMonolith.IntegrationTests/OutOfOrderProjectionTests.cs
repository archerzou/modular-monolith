using Dapper;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using ModularMonolith.Modules.Catalog.Contracts;
using ModularMonolith.Modules.Inventory;
using ModularMonolith.Modules.Inventory.Features.Stock;
using ModularMonolith.Modules.Orders.Features.Customers;
using ModularMonolith.Modules.Users.Contracts;
using Xunit;

namespace ModularMonolith.IntegrationTests;

/// <summary>
/// The parallel saga hands two events of one aggregate to their handlers in any order. These tests run the
/// handlers directly, in the orders that used to leave a stale projection.
/// </summary>
public sealed class OutOfOrderProjectionTests(ModularMonolithWebAppFactory factory) : IClassFixture<ModularMonolithWebAppFactory>
{
    private static readonly DateTime T1 = new(2026, 12, 10, 9, 0, 0, DateTimeKind.Utc);
    private static readonly DateTime T2 = T1.AddMinutes(1);
    private static readonly DateTime T3 = T1.AddMinutes(2);

    [Fact]
    public async Task ProductPublishedThenDiscontinued_FlagsTheStockItem()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid productId = Guid.NewGuid();

        await Published(scope).Handle(ProductPublished(productId, "SRV-BLADE-X2"));
        Assert.Equal(new StockState(18, 0, 5, false, "InitialStock:18:Opening stock"), await ReadStockAsync(productId));

        await Discontinued(scope).Handle(ProductDiscontinued(productId, "SRV-BLADE-X2"));

        Assert.Equal(new StockState(18, 0, 5, true, "InitialStock:18:Opening stock"), await ReadStockAsync(productId));
    }

    [Fact]
    public async Task ProductDiscontinuedHandledBeforePublished_ProvisionsTheStockItemAlreadyDiscontinued()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid productId = Guid.NewGuid();

        await Discontinued(scope).Handle(ProductDiscontinued(productId, "GPU-MOD-H200"));
        Assert.Null(await ReadStockAsync(productId));

        await Published(scope).Handle(ProductPublished(productId, "GPU-MOD-H200"));

        // The same opening stock and movement the in-order sequence gives, with the flag set.
        Assert.Equal(new StockState(2, 0, 3, true, "InitialStock:2:Opening stock"), await ReadStockAsync(productId));
    }

    [Fact]
    public async Task ProductDiscontinuedRedelivered_AndPublishedHandledAgain_KeepOneDiscontinuedStockItem()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid productId = Guid.NewGuid();
        StockState expected = new(12, 0, 4, true, "InitialStock:12:Opening stock");

        await Discontinued(scope).Handle(ProductDiscontinued(productId, "SW-TOR-400G"));
        await Discontinued(scope).Handle(ProductDiscontinued(productId, "SW-TOR-400G"));
        await Published(scope).Handle(ProductPublished(productId, "SW-TOR-400G"));
        Assert.Equal(expected, await ReadStockAsync(productId));

        await Published(scope).Handle(ProductPublished(productId, "SW-TOR-400G"));
        await Discontinued(scope).Handle(ProductDiscontinued(productId, "SW-TOR-400G"));

        Assert.Equal(expected, await ReadStockAsync(productId));
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM inventory.stock_items WHERE product_id = @productId", new { productId }));
        Assert.Equal(1, await connection.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM inventory.discontinued_products WHERE product_id = @productId", new { productId }));
    }

    [Fact]
    public async Task UserRegisteredThenProfileUpdated_LeavesTheUpdatedName()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid userId = Guid.NewGuid();
        string email = $"in-order-{userId:N}@example.test";

        await Registered(scope).Handle(UserRegistered(T1, userId, email, "Ada", "Byron"));
        Assert.Equal(new CustomerState(email, "Ada", "Byron", T1), await ReadCustomerAsync(userId));

        await ProfileUpdated(scope).Handle(UserProfileUpdated(T2, userId, email, "Ada", "Lovelace"));

        Assert.Equal(new CustomerState(email, "Ada", "Lovelace", T2), await ReadCustomerAsync(userId));
    }

    [Fact]
    public async Task UserProfileUpdatedHandledBeforeRegistered_CreatesTheCustomerAndKeepsTheUpdatedName()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid userId = Guid.NewGuid();
        string email = $"swapped-{userId:N}@example.test";

        // No customer row yet: the event's own email creates it, normalised as the registration path does.
        await ProfileUpdated(scope).Handle(UserProfileUpdated(T2, userId, $"  {email.ToUpperInvariant()} ", " Ada ", " Lovelace "));
        Assert.Equal(new CustomerState(email, "Ada", "Lovelace", T2), await ReadCustomerAsync(userId));

        await Registered(scope).Handle(UserRegistered(T1, userId, email, "Ada", "Byron"));

        Assert.Equal(new CustomerState(email, "Ada", "Lovelace", T2), await ReadCustomerAsync(userId));
    }

    [Fact]
    public async Task UserProfileUpdatesHandledInReverse_KeepTheNewerName()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid userId = Guid.NewGuid();
        string email = $"reversed-{userId:N}@example.test";

        await Registered(scope).Handle(UserRegistered(T1, userId, email, "Ada", "Byron"));
        await ProfileUpdated(scope).Handle(UserProfileUpdated(T3, userId, email, "Ada", "King"));
        await ProfileUpdated(scope).Handle(UserProfileUpdated(T2, userId, email, "Ada", "Lovelace"));

        Assert.Equal(new CustomerState(email, "Ada", "King", T3), await ReadCustomerAsync(userId));
    }

    [Fact]
    public async Task UserEventHandledTwice_LeavesTheCustomerUnchanged()
    {
        await using WebApplicationFactory<Program> app = StartWithoutDemoSeed();
        await using AsyncServiceScope scope = app.Services.CreateAsyncScope();
        Guid userId = Guid.NewGuid();
        string email = $"twice-{userId:N}@example.test";
        UserRegisteredIntegrationEvent registered = UserRegistered(T1, userId, email, "Ada", "Byron");
        UserProfileUpdatedIntegrationEvent updated = UserProfileUpdated(T2, userId, email, "Ada", "Lovelace");

        await Registered(scope).Handle(registered);
        DateTime createdAtUtc = await ReadCustomerCreatedAtAsync(userId);
        await Registered(scope).Handle(registered);
        Assert.Equal(new CustomerState(email, "Ada", "Byron", T1), await ReadCustomerAsync(userId));

        await ProfileUpdated(scope).Handle(updated);
        await ProfileUpdated(scope).Handle(updated);
        await Registered(scope).Handle(registered);

        Assert.Equal(new CustomerState(email, "Ada", "Lovelace", T2), await ReadCustomerAsync(userId));
        Assert.Equal(createdAtUtc, await ReadCustomerCreatedAtAsync(userId));
    }

    /// <summary>
    /// Without the demo catalog the demo SKUs are free, so a stock item provisioned here gets their opening stock
    /// and its <c>InitialStock</c> movement.
    /// </summary>
    private WebApplicationFactory<Program> StartWithoutDemoSeed()
    {
        WebApplicationFactory<Program> app = factory.WithWebHostBuilder(
            builder => builder.UseSetting("Database:SeedDemoData", "false"));
        app.Services.EnableDemoOpeningStock();
        return app;
    }

    private static ProductPublishedIntegrationEventHandler Published(AsyncServiceScope scope) =>
        scope.ServiceProvider.GetRequiredService<ProductPublishedIntegrationEventHandler>();

    private static ProductDiscontinuedIntegrationEventHandler Discontinued(AsyncServiceScope scope) =>
        scope.ServiceProvider.GetRequiredService<ProductDiscontinuedIntegrationEventHandler>();

    private static UserRegisteredIntegrationEventHandler Registered(AsyncServiceScope scope) =>
        scope.ServiceProvider.GetRequiredService<UserRegisteredIntegrationEventHandler>();

    private static UserProfileUpdatedIntegrationEventHandler ProfileUpdated(AsyncServiceScope scope) =>
        scope.ServiceProvider.GetRequiredService<UserProfileUpdatedIntegrationEventHandler>();

    private static ProductPublishedIntegrationEvent ProductPublished(Guid productId, string sku) =>
        new(Guid.CreateVersion7(), DateTime.UtcNow, productId, sku, $"Out-of-order {sku}", 10m, "USD");

    private static ProductDiscontinuedIntegrationEvent ProductDiscontinued(Guid productId, string sku) =>
        new(Guid.CreateVersion7(), DateTime.UtcNow, productId, sku);

    private static UserRegisteredIntegrationEvent UserRegistered(
        DateTime occurredOnUtc, Guid userId, string email, string firstName, string lastName) =>
        new(Guid.CreateVersion7(), occurredOnUtc, userId, email, firstName, lastName);

    private static UserProfileUpdatedIntegrationEvent UserProfileUpdated(
        DateTime occurredOnUtc, Guid userId, string email, string firstName, string lastName) =>
        new(Guid.CreateVersion7(), occurredOnUtc, userId, email, firstName, lastName);

    private async Task<StockState?> ReadStockAsync(Guid productId)
    {
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        return await connection.QuerySingleOrDefaultAsync<StockState>(
            """
            SELECT s.quantity_on_hand AS QuantityOnHand, s.quantity_reserved AS QuantityReserved,
                   s.reorder_threshold AS ReorderThreshold, s.is_discontinued AS IsDiscontinued,
                   (SELECT string_agg(m.movement_type || ':' || m.quantity_delta || ':' || m.reference, ', ')
                    FROM inventory.stock_movements AS m
                    WHERE m.stock_item_id = s.id) AS Movements
            FROM inventory.stock_items AS s
            WHERE s.product_id = @productId
            """,
            new { productId });
    }

    private async Task<CustomerState?> ReadCustomerAsync(Guid customerId)
    {
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        return await connection.QuerySingleOrDefaultAsync<CustomerState>(
            """
            SELECT email AS Email, first_name AS FirstName, last_name AS LastName, profile_updated_at_utc AS ProfileUpdatedAtUtc
            FROM orders.customers
            WHERE id = @customerId
            """,
            new { customerId });
    }

    private async Task<DateTime> ReadCustomerCreatedAtAsync(Guid customerId)
    {
        await using NpgsqlConnection connection = new(factory.ConnectionString);
        return await connection.ExecuteScalarAsync<DateTime>(
            "SELECT created_at_utc FROM orders.customers WHERE id = @customerId", new { customerId });
    }

    private sealed record StockState(int QuantityOnHand, int QuantityReserved, int ReorderThreshold, bool IsDiscontinued, string? Movements);

    private sealed record CustomerState(string Email, string FirstName, string LastName, DateTime? ProfileUpdatedAtUtc);
}
