using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Dapper;
using DotNet.Testcontainers.Builders;
using DotNet.Testcontainers.Containers;
using DotNet.Testcontainers.Networks;
using Npgsql;
using Org.BouncyCastle.Crypto.Generators;
using Org.BouncyCastle.Crypto.Parameters;
using Testcontainers.PostgreSql;
using Testcontainers.RabbitMq;
using Xunit;
using Xunit.Abstractions;

namespace ModularMonolith.ConformanceTests;

public sealed partial class PolyglotRuntimeConformanceTests(ITestOutputHelper output)
{
    private static readonly string[] AllRuntimes = ["dotnet", "rust", "go", "typescript", "python", "java"];
    private static readonly string[] RequiredSchemas = ["users", "catalog", "inventory", "orders", "shipments"];
    private static readonly string[] ExpectedSubscriptions =
    [
        "inventory.order-cancelled",
        "inventory.order-placed",
        "inventory.product-discontinued",
        "inventory.product-published",
        "inventory.shipment-dispatched",
        "orders.order-stock-rejected",
        "orders.order-stock-reserved",
        "orders.shipment-delivered",
        "orders.shipment-dispatched",
        "orders.shipment-fulfilment-started",
        "orders.user-profile-updated",
        "orders.user-registered",
        "shipments.order-cancelled",
        "shipments.order-stock-reserved"
    ];

    public static TheoryData<string> TargetRuntimes()
    {
        string? raw = Environment.GetEnvironmentVariable("APP_CONFORMANCE_RUNTIMES");
        string[] selected = string.IsNullOrWhiteSpace(raw)
            ? AllRuntimes
            : raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        TheoryData<string> data = new();
        foreach (string runtime in selected)
        {
            data.Add(runtime.ToLowerInvariant());
        }

        return data;
    }

    [Theory]
    [MemberData(nameof(TargetRuntimes))]
    public async Task Runtime_SatisfiesFullModularMonolithContract(string runtime)
    {
        string repoRoot = FindRepositoryRoot();
        string imageTag = await EnsureRuntimeImageBuiltAsync(repoRoot, runtime);

        string networkAlias = $"postgres-{runtime}-{Guid.NewGuid().ToString("N")[..6]}";
        const string dbName = "modular_monolith_conformance";
        const string dbUser = "modular_monolith_test";
        const string dbPass = "modular_monolith_conformance_pw_2026";
        const string jwtSecret = "conformance-suite-shared-hs512-jwt-signing-secret-at-least-64-bytes-2026!";

        await using INetwork network = new NetworkBuilder()
            .WithName($"modular-monolith-conf-{runtime}-{Guid.NewGuid().ToString("N")[..8]}")
            .Build();
        await network.CreateAsync();

        await using PostgreSqlContainer postgres = new PostgreSqlBuilder("postgres:18-alpine")
            .WithDatabase(dbName)
            .WithUsername(dbUser)
            .WithPassword(dbPass)
            .WithNetwork(network)
            .WithNetworkAliases(networkAlias)
            .WithCommand("-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off")
            .Build();
        await postgres.StartAsync();

        // APP_CONFORMANCE_EVENT_BUS=rabbitmq runs the same contract over a RabbitMQ broker.
        string rabbitAlias = $"rabbitmq-{runtime}-{Guid.NewGuid().ToString("N")[..6]}";
        await using RabbitMqContainer? rabbitMq = string.Equals(
            Environment.GetEnvironmentVariable("APP_CONFORMANCE_EVENT_BUS"), "rabbitmq", StringComparison.OrdinalIgnoreCase)
            ? new RabbitMqBuilder("rabbitmq:4-management-alpine")
                .WithUsername("guest")
                .WithPassword("guest")
                .WithNetwork(network)
                .WithNetworkAliases(rabbitAlias)
                .Build()
            : null;
        if (rabbitMq is not null)
        {
            await rabbitMq.StartAsync();
        }

        string internalNpgsqlConn =
            $"Host={networkAlias};Port=5432;Database={dbName};Username={dbUser};Password={dbPass};Include Error Detail=true";
        string internalDbUrl =
            $"postgres://{dbUser}:{dbPass}@{networkAlias}:5432/{dbName}";

        IContainer CreateApiContainer(string hostRuntime, string hostImage) => new ContainerBuilder(hostImage)
            .WithNetwork(network)
            .WithPortBinding(8080, true)
            .WithEnvironment("APP_RUNTIME", hostRuntime)
            .WithEnvironment("ASPNETCORE_ENVIRONMENT", "Development")
            .WithEnvironment("ASPNETCORE_HTTP_PORTS", "8080")
            .WithEnvironment("PORT", "8080")
            .WithEnvironment("DATABASE_URL", internalDbUrl)
            .WithEnvironment("ConnectionStrings__Database", internalNpgsqlConn)
            .WithEnvironment("Database__ApplyMigrationsOnStartup", "true")
            .WithEnvironment("Database__SeedDemoData", "true")
            .WithEnvironment("Authentication__Mode", "LocalJwt")
            .WithEnvironment("Jwt__Issuer", "modular-monolith-api")
            .WithEnvironment("Jwt__Audience", "modular-monolith-web")
            .WithEnvironment("Jwt__SecretKey", jwtSecret)
            .WithEnvironment("Jwt__ExpirationInMinutes", "60")
            .WithEnvironment("RateLimiting__AuthPermitLimit", "10000")
            .WithEnvironment("EventBus__Transport", rabbitMq is null ? "InMemory" : "RabbitMq")
            .WithEnvironment("EventBus__RabbitMq__ConnectionString", $"amqp://guest:guest@{rabbitAlias}:5672/")
            .WithEnvironment("EventBus__ChannelCapacity", "1024")
            .WithEnvironment("EventBus__MaxDeliveryAttempts", "3")
            .WithEnvironment("EventBus__InitialRetryDelayMs", "75")
            .WithEnvironment("OTEL_SERVICE_NAME", $"ModularMonolith.Api.{hostRuntime}")
            .WithWaitStrategy(Wait.ForUnixContainer()
                .UntilHttpRequestIsSucceeded(req => req
                    .ForPort(8080)
                    .ForPath("/ready")
                    .ForStatusCode(HttpStatusCode.OK)))
            .Build();

        await using IContainer apiContainer = CreateApiContainer(runtime, imageTag);

        try
        {
            using CancellationTokenSource startTimeout = new(TimeSpan.FromSeconds(60));
            await apiContainer.StartAsync(startTimeout.Token);
        }
        catch (Exception ex)
        {
            (string stdout, string stderr) = await apiContainer.GetLogsAsync();
            output.WriteLine($"[{runtime}] Container failed to start.\nSTDOUT:\n{stdout}\nSTDERR:\n{stderr}");
            throw new InvalidOperationException($"Runtime '{runtime}' container failed readiness check: {ex.Message}", ex);
        }

        ushort mappedPort = apiContainer.GetMappedPublicPort(8080);
        Uri baseUri = new($"http://{apiContainer.Hostname}:{mappedPort}");
        output.WriteLine($"[{runtime}] Container ready at {baseUri}");

        using HttpClient anonClient = new() { BaseAddress = baseUri, Timeout = TimeSpan.FromSeconds(20) };
        await using NpgsqlConnection db = new(postgres.GetConnectionString());
        await db.OpenAsync();

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        // Phases run in order (later ones build on earlier state), but each failure is collected so one broken
        // phase no longer hides the rest. The run fails at the end with every phase that failed.
        List<string> failures = [];
        async Task Phase(string name, Func<Task> body)
        {
            try
            {
                await body();
                output.WriteLine($"[{runtime}] PASS {name}");
            }
            catch (Exception ex)
            {
                failures.Add($"{name}: {ex.Message}");
                output.WriteLine($"[{runtime}] FAIL {name}: {ex}");
            }
        }

        await Phase("1 Schema-per-module isolation, one cumulative migration", () => VerifySchemaIsolationAsync(runtime, repoRoot, db));
        await Phase("2 System, readiness and OpenAPI surface", () => VerifySystemSurfaceAsync(runtime, anonClient));
        await Phase("3 Authorization matrix (every route x role)", () => VerifyAuthorizationMatrixAsync(runtime, baseUri));
        await Phase("3b Error contract (validation codes, bad JSON, 404/405, domain codes)", () => VerifyErrorContractAsync(runtime, baseUri, anonClient));
        await Phase("4 Seed data and draft publish", () => VerifySeedDataAndDraftPublishAsync(runtime, baseUri, anonClient, db));
        await Phase("4b Money: exact decimals with banker's rounding", () => VerifyMoneyAsync(runtime, baseUri, anonClient, db));
        await Phase("5 Users: Argon2id, RBAC, profile sync, validation", () => VerifyAuthRbacAndValidationAsync(runtime, baseUri, anonClient, db));
        await Phase("6 Order saga, compensation, fulfilment, trace_parent", () => VerifyEndToEndSagaAndTracePropagationAsync(runtime, baseUri, anonClient, db));
        await Phase("7 Concurrent last-unit FOR UPDATE race", () => VerifyConcurrentLastUnitRaceAsync(runtime, baseUri, anonClient, db));
        await Phase("8 Order cancellation fan-out", () => VerifyOrderCancellationFanOutAsync(runtime, baseUri, anonClient, db));
        await Phase("8b Idempotent order placement and the fulfilment cancel lock", () => VerifyIdempotentOrdersAndFulfilmentLockAsync(runtime, baseUri, anonClient, db));
        await Phase("8c Read contract (fields, filters, paging, ordering, timestamps)", () => VerifyReadContractAsync(runtime, baseUri, anonClient, db));

        PurchaseOrderDto? cancelledPurchase = null;
        await Phase("9 Supplier purchase orders and idempotent receiving", async () =>
            cancelledPurchase = await VerifySupplierReceivingAsync(baseUri, anonClient));

        // In-memory delivery keeps an undelivered event in the outbox, so a successor runtime picks it up from there.
        // Over RabbitMQ the broker holds it instead, which this phase does not model.
        if (runtime == "dotnet" && rabbitMq is null && cancelledPurchase is not null)
        {
            await Phase("10 Pending delivery survives a runtime switch", async () =>
            {
                string successorImage = await EnsureRuntimeImageBuiltAsync(repoRoot, "typescript");
                await using IContainer successor = CreateApiContainer("typescript", successorImage);
                await VerifyPendingDeliverySurvivesRuntimeSwitchAsync(apiContainer, successor, anonClient, db, cancelledPurchase);
            });
        }

        Assert.True(
            failures.Count == 0,
            $"[{runtime}] {failures.Count} conformance phase(s) failed:\n  {string.Join("\n  ", failures)}");

        output.WriteLine($"[{runtime}] Passed every Modular Monolith conformance phase.");
    }

    private static async Task VerifyPendingDeliverySurvivesRuntimeSwitchAsync(
        IContainer producer, IContainer successor, HttpClient client, NpgsqlConnection db, PurchaseOrderDto cancelledPurchase)
    {
        string email = $"cutover-{Guid.NewGuid():N}@example.com";
        Guid userId;
        Guid eventId;
        await using (NpgsqlTransaction tx = await db.BeginTransactionAsync())
        {
            // Pause only the projection. Registration still commits its account and outbox row.
            await db.ExecuteAsync("LOCK TABLE orders.customers IN ACCESS EXCLUSIVE MODE", transaction: tx);
            using HttpResponseMessage registration = await client.PostAsJsonAsync("/api/users/register",
                new { email, password = "Demo!Cutover123", firstName = "Host", lastName = "Switch" });
            Assert.Equal(HttpStatusCode.Created, registration.StatusCode);
            userId = (await registration.Content.ReadFromJsonAsync<CreatedUserDto>())!.UserId;
            eventId = await db.QuerySingleAsync<Guid>("""
                SELECT id FROM users.outbox_messages
                WHERE type = 'UserRegisteredDomainEvent.v1' AND content::jsonb ->> 'userId' = @UserId
                  AND processed_on_utc IS NULL
                """, new { UserId = userId.ToString() }, tx);

            await producer.StopAsync();
            await tx.CommitAsync();
        }

        await successor.StartAsync();
        Uri successorUri = new($"http://{successor.Hostname}:{successor.GetMappedPublicPort(8080)}");
        using HttpClient replacement = new() { BaseAddress = successorUri };
        await WaitForOutboxAndBusIdleAsync(replacement, db);
        Assert.Equal(email, await db.QuerySingleAsync<string>("SELECT email FROM orders.customers WHERE id = @Id", new { Id = userId }));
        Assert.Equal(1, await db.ExecuteScalarAsync<int>("""
            SELECT COUNT(*) FROM orders.inbox_message_consumers
            WHERE inbox_message_id = @EventId AND name = 'orders.user-registered'
            """, new { EventId = eventId }));
        Assert.True(await db.ExecuteScalarAsync<bool>(
            "SELECT processed_on_utc IS NOT NULL AND error IS NULL FROM users.outbox_messages WHERE id = @EventId", new { EventId = eventId }));

        using HttpClient warehouse = await CreateAuthenticatedClientAsync(successorUri, "warehouse@example.com", "Demo!Warehouse123");
        Assert.Equal(NoContent, await ReceiveAsync(warehouse, cancelledPurchase.Id,
            cancelledPurchase.ReceivedQuantity, SupplierReceiptReference));
        PurchaseOrderDto replayed = await ReadSupplierOrderAsync(warehouse, cancelledPurchase.Id);
        Assert.Equal(cancelledPurchase.Status, replayed.Status);
        Assert.Equal(cancelledPurchase.ReceivedQuantity, replayed.ReceivedQuantity);
        StockMovementDto[] movements = (await warehouse.GetFromJsonAsync<StockMovementDto[]>(
            $"/api/inventory/movements?productId={cancelledPurchase.ProductId}"))!;
        Assert.Single(movements, m => m.Reference == SupplierReceiptReference);
    }

    private static async Task VerifySchemaIsolationAsync(string runtime, string repoRoot, NpgsqlConnection db)
    {
        int publicTables = await db.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';");
        Assert.True(publicTables == 0, $"[{runtime}] Expected 0 tables in 'public', found {publicTables}.");

        foreach (string schema in RequiredSchemas)
        {
            string[] tables = (await db.QueryAsync<string>(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = @Schema AND table_type = 'BASE TABLE';",
                new { Schema = schema })).ToArray();

            Assert.Contains("outbox_messages", tables);
            Assert.Contains("outbox_message_consumers", tables);
            Assert.Contains("inbox_messages", tables);
            Assert.Contains("inbox_message_consumers", tables);
            Assert.True(
                tables.Contains("__EFMigrationsHistory", StringComparer.Ordinal),
                $"[{runtime}] Schema '{schema}' must track its migration in {schema}.\"__EFMigrationsHistory\".");

            // Every runtime applies the same single cumulative migration that EF Core generates for the module.
            string[] applied = (await db.QueryAsync<string>(
                $"SELECT migration_id FROM {schema}.\"__EFMigrationsHistory\" ORDER BY migration_id;")).ToArray();
            string expected = InitialMigrationId(repoRoot, schema);
            Assert.True(
                applied.Length == 1 && applied[0] == expected,
                $"[{runtime}] Schema '{schema}' must hold exactly the cumulative migration {expected}, found [{string.Join(", ", applied)}].");
        }
    }

    private static string InitialMigrationId(string repoRoot, string schema)
    {
        string module = char.ToUpperInvariant(schema[0]) + schema[1..];
        string migrations = Path.Combine(repoRoot, "src", "Api", "Modules", module, "Database", "Migrations");
        string[] ids = Directory.GetFiles(migrations, "*.cs")
            .Select(Path.GetFileNameWithoutExtension)
            .OfType<string>()
            .Where(name => !name.EndsWith(".Designer", StringComparison.Ordinal) && !name.EndsWith("ModelSnapshot", StringComparison.Ordinal))
            .ToArray();
        Assert.True(ids.Length == 1, $"Module '{module}' must have exactly one cumulative EF Core migration, found [{string.Join(", ", ids)}].");
        return ids[0];
    }

    /// <summary>Stocks a freshly provisioned product the way a warehouse operator does: one opening adjustment.</summary>
    private static async Task StockProductAsync(HttpClient inventoryClient, Guid productId, int quantity, int reorderThreshold)
    {
        using HttpResponseMessage adjusted = await inventoryClient.PutAsJsonAsync($"/api/inventory/stock/{productId}/adjust",
            new { quantityDelta = quantity, reorderThreshold, reason = "Opening stock" });
        Assert.Equal(HttpStatusCode.NoContent, adjusted.StatusCode);
    }

    private static async Task VerifySystemSurfaceAsync(string runtime, HttpClient anonClient)
    {
        HttpResponseMessage healthResp = await anonClient.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, healthResp.StatusCode);

        HttpResponseMessage readyResp = await anonClient.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.OK, readyResp.StatusCode);
        using JsonDocument readyDoc = JsonDocument.Parse(await readyResp.Content.ReadAsStringAsync());
        Assert.Equal("Healthy", readyDoc.RootElement.GetProperty("status").GetString());

        string[] checkNames = readyDoc.RootElement.GetProperty("checks")
            .EnumerateArray()
            .Where(c => string.Equals(c.GetProperty("status").GetString(), "Healthy", StringComparison.Ordinal))
            .Select(c => c.GetProperty("name").GetString() ?? string.Empty)
            .ToArray();
        foreach (string schema in RequiredSchemas)
        {
            Assert.Contains($"schema:{schema}", checkNames);
        }

        HttpResponseMessage openApiResp = await anonClient.GetAsync("/openapi/v1.json");
        Assert.Equal(HttpStatusCode.OK, openApiResp.StatusCode);

        DemoPersonaDto[] personas = (await anonClient.GetFromJsonAsync<DemoPersonaDto[]>("/api/system/demo-personas"))!;
        Assert.Equal(4, personas.Length);
        Assert.Equal("admin@example.com", personas[0].Email);
        Assert.Equal("Admin", personas[0].Role);

        using JsonDocument archDoc = JsonDocument.Parse(
            await anonClient.GetStringAsync("/api/system/architecture"));
        Assert.False(archDoc.RootElement.GetProperty("openTelemetry").TryGetProperty("otlpEndpoint", out _),
            $"[{runtime}] The anonymous architecture endpoint must not expose the OTLP endpoint.");
        Assert.False(archDoc.RootElement.GetProperty("eventBus").TryGetProperty("deadLetters", out _),
            $"[{runtime}] Dead-letter details belong behind system:read, not on the anonymous architecture endpoint.");
        JsonElement modules = archDoc.RootElement.GetProperty("modules");
        Assert.Equal(5, modules.GetArrayLength());

        string[] actualSubs = archDoc.RootElement
            .GetProperty("eventBus")
            .GetProperty("subscriptions")
            .EnumerateArray()
            .Select(s => s.GetProperty("subscriptionName").GetString() ?? string.Empty)
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToArray();

        Assert.True(
            ExpectedSubscriptions.SequenceEqual(actualSubs, StringComparer.Ordinal),
            $"[{runtime}] Subscription mismatch. Expected [{string.Join(", ", ExpectedSubscriptions)}], got [{string.Join(", ", actualSubs)}].");
    }

    private static async Task VerifySeedDataAndDraftPublishAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        CategoryDto[] categories = (await anonClient.GetFromJsonAsync<CategoryDto[]>("/api/catalog/categories"))!;
        Assert.Equal(3, categories.Length);

        PagedDto<ProductDto> productsPage =
            (await anonClient.GetFromJsonAsync<PagedDto<ProductDto>>("/api/catalog/products?pageSize=50"))!;
        Assert.Equal(6, productsPage.TotalCount);

        ProductDto draftProduct = Assert.Single(productsPage.Items, p => p.Sku == "EDG-NPU-MINI");
        Assert.Equal("Draft", draftProduct.Status);

        HttpResponseMessage unprovisionedStock = await anonClient.GetAsync($"/api/inventory/stock/{draftProduct.Id}");
        Assert.Equal(HttpStatusCode.NotFound, unprovisionedStock.StatusCode);

        PagedDto<StockItemDto> lowStock =
            (await anonClient.GetFromJsonAsync<PagedDto<StockItemDto>>("/api/inventory/stock?lowStockOnly=true"))!;
        Assert.Contains(lowStock.Items, s => s.Sku == "GPU-MOD-H200" && s.IsLowStock);
        Assert.Equal(1, lowStock.Page);
        Assert.Equal(25, lowStock.PageSize);

        using HttpClient catalogMgr = await CreateAuthenticatedClientAsync(baseUri, "catalog@example.com", "Demo!Catalog123");
        HttpResponseMessage pubResp = await catalogMgr.PostAsync($"/api/catalog/products/{draftProduct.Id}/publish", null);
        Assert.Equal(HttpStatusCode.NoContent, pubResp.StatusCode);

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        StockItemDto provisionedDraft =
            (await anonClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{draftProduct.Id}"))!;
        Assert.True(provisionedDraft.QuantityOnHand == 15, $"[{runtime}] Expected 15 provisioned units for EDG-NPU-MINI.");
    }

    private static async Task VerifyAuthRbacAndValidationAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        // Verify stored Argon2id PHC hash is cross-runtime compatible across all 6 runtimes
        string? adminHash = await db.ExecuteScalarAsync<string>(
            "SELECT password_hash FROM users.users WHERE email = 'admin@example.com';");
        Assert.False(string.IsNullOrWhiteSpace(adminHash));
        Assert.True(
            VerifyArgon2idPhc("Demo!Admin123", adminHash),
            $"[{runtime}] Stored password_hash format in users.users is not Argon2id PHC compatible.");

        // Unauthenticated -> 401
        HttpResponseMessage unauthResp = await anonClient.GetAsync("/api/users/me");
        Assert.Equal(HttpStatusCode.Unauthorized, unauthResp.StatusCode);

        // Customer lacking users:modify / catalog:modify -> 403
        using HttpClient buyerClient = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");
        HttpResponseMessage forbiddenUsers = await buyerClient.GetAsync("/api/users");
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenUsers.StatusCode);

        // Validation ProblemDetails -> 400 with errors[] array
        HttpResponseMessage badReg = await anonClient.PostAsJsonAsync("/api/users/register", new
        {
            email = "not-an-email",
            password = "123",
            firstName = "",
            lastName = ""
        });
        Assert.Equal(HttpStatusCode.BadRequest, badReg.StatusCode);
        using JsonDocument problemDoc = JsonDocument.Parse(await badReg.Content.ReadAsStringAsync());
        Assert.True(
            problemDoc.RootElement.TryGetProperty("errors", out JsonElement errs) && errs.ValueKind == JsonValueKind.Array && errs.GetArrayLength() > 0,
            $"[{runtime}] Validation failure must return RFC ProblemDetails with non-empty 'errors' array.");

        // Register new user -> syncs to orders.customers -> update profile -> promote role -> cache evicted immediately
        string newEmail = $"polyglot-{Guid.NewGuid().ToString("N")[..8]}@example.com";
        HttpResponseMessage regResp = await anonClient.PostAsJsonAsync("/api/users/register", new
        {
            email = newEmail,
            password = "Demo!NewUser123",
            firstName = "Ada",
            lastName = "Lovelace"
        });
        Assert.Equal(HttpStatusCode.Created, regResp.StatusCode);
        CreatedUserDto createdUser = (await regResp.Content.ReadFromJsonAsync<CreatedUserDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        int syncedCount = await db.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM orders.customers WHERE id = @Id AND email = @Email;",
            new { Id = createdUser.UserId, Email = newEmail });
        Assert.Equal(1, syncedCount);

        using HttpClient newUserClient = await CreateAuthenticatedClientAsync(baseUri, newEmail, "Demo!NewUser123");
        HttpResponseMessage profileResp = await newUserClient.PutAsJsonAsync("/api/users/me/profile", new
        {
            firstName = "Augusta",
            lastName = "King"
        });
        Assert.Equal(HttpStatusCode.NoContent, profileResp.StatusCode);

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        string? updatedFirstName = await db.ExecuteScalarAsync<string>(
            "SELECT first_name FROM orders.customers WHERE id = @Id;",
            new { Id = createdUser.UserId });
        Assert.Equal("Augusta", updatedFirstName);

        // Before promotion: 403 on GET /api/users; after Admin promotion: immediate 200 OK
        Assert.Equal(HttpStatusCode.Forbidden, (await newUserClient.GetAsync("/api/users")).StatusCode);

        using HttpClient adminClient = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123");
        HttpResponseMessage roleResp = await adminClient.PutAsJsonAsync(
            $"/api/users/{createdUser.UserId}/role",
            new { roleName = "Admin" });
        Assert.Equal(HttpStatusCode.NoContent, roleResp.StatusCode);

        Assert.Equal(HttpStatusCode.OK, (await newUserClient.GetAsync("/api/users")).StatusCode);
    }

    private static async Task VerifyEndToEndSagaAndTracePropagationAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        using HttpClient adminClient = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await CreateAuthenticatedClientAsync(baseUri, "warehouse@example.com", "Demo!Warehouse123");

        CategoryDto[] categories = (await adminClient.GetFromJsonAsync<CategoryDto[]>("/api/catalog/categories"))!;
        string sku = $"SAGA-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";

        HttpResponseMessage createProdResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku,
            name = "Polyglot Conformance Switch",
            description = "End-to-end saga verification SKU",
            unitPrice = 1250.00m,
            currency = "USD",
            weightGrams = 4200,
            publishImmediately = true
        });
        Assert.Equal(HttpStatusCode.Created, createProdResp.StatusCode);
        CreatedProductDto createdProduct = (await createProdResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        // Catalog only describes the product: Inventory provisions an empty stock item that the warehouse fills.
        StockItemDto provisioned =
            (await anonClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{createdProduct.ProductId}"))!;
        Assert.Equal(0, provisioned.QuantityOnHand);
        await StockProductAsync(adminClient, createdProduct.ProductId, 4, 2);

        const string customTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
        const string traceParentHeader = $"00-{customTraceId}-00f067aa0ba902b7-01";

        using HttpResponseMessage invalidRecipient = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = new string('X', 201),
            shippingStreet = "742 Evergreen Terrace",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = createdProduct.ProductId, quantity = 1 } }
        });
        Assert.Equal(HttpStatusCode.BadRequest, invalidRecipient.StatusCode);

        using HttpRequestMessage orderReq = new(HttpMethod.Post, "/api/orders")
        {
            Content = JsonContent.Create(new
            {
                recipientName = "  Taylor at the receiving dock  ",
                shippingStreet = "742 Evergreen Terrace",
                shippingCity = "Austin",
                shippingCountry = "USA",
                shippingPostalCode = "78701",
                items = new[] { new { productId = createdProduct.ProductId, quantity = 3 } }
            })
        };
        orderReq.Headers.TryAddWithoutValidation("traceparent", traceParentHeader);

        HttpResponseMessage placeOrderResp = await buyerClient.SendAsync(orderReq);
        Assert.Equal(HttpStatusCode.Created, placeOrderResp.StatusCode);
        CreatedOrderDto placedOrder = (await placeOrderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        // Verify W3C trace_parent was persisted in orders.outbox_messages
        int tracedOutboxCount = await db.ExecuteScalarAsync<int>(
            "SELECT COUNT(*)::int FROM orders.outbox_messages WHERE trace_parent LIKE @Pattern;",
            new { Pattern = $"%{customTraceId}%" });
        Assert.True(
            tracedOutboxCount >= 1,
            $"[{runtime}] Expected W3C traceparent '{customTraceId}' to be captured in orders.outbox_messages.trace_parent.");

        OrderDto confirmedOrder = (await buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Confirmed", confirmedOrder.Status);
        Assert.Matches("^ORD-[0-9]{8}-[0-9A-F]{12}$", confirmedOrder.OrderNumber);
        Assert.Equal(3750.00m, confirmedOrder.TotalAmount);
        Assert.Equal("Liam O'Connor", confirmedOrder.CustomerName);

        ShipmentDto shipment = Assert.Single(await ListShipmentsAsync(warehouseClient), s => s.OrderId == placedOrder.OrderId);
        Assert.Equal("Pending", shipment.Status);
        Assert.Matches("^SHP-[0-9]{8}-[0-9A-F]{12}$", shipment.ShipmentNumber);
        Assert.Equal("Taylor at the receiving dock", shipment.RecipientName);

        string otherEmail = $"isolated-{Guid.NewGuid():N}@example.test";
        const string otherPassword = "TestBuyer!12345";
        using HttpResponseMessage registration = await anonClient.PostAsJsonAsync("/api/users/register",
            new { email = otherEmail, password = otherPassword, firstName = "Second", lastName = "Buyer" });
        registration.EnsureSuccessStatusCode();
        using HttpClient otherBuyer = await CreateAuthenticatedClientAsync(baseUri, otherEmail, otherPassword);
        Assert.Empty((await otherBuyer.GetFromJsonAsync<PagedDto<OrderDto>>("/api/orders?mineOnly=false"))!.Items);
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.GetAsync($"/api/orders/{placedOrder.OrderId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.PostAsJsonAsync(
            $"/api/orders/{placedOrder.OrderId}/cancel", new { reason = "Ownership regression" })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await otherBuyer.GetAsync($"/api/shipments/{shipment.Id}")).StatusCode);
        Assert.Empty(await ListShipmentsAsync(otherBuyer));
        using JsonDocument otherOverview = JsonDocument.Parse(await otherBuyer.GetStringAsync("/api/orders/overview"));
        Assert.Equal(0, otherOverview.RootElement.GetProperty("totalOrders").GetInt32());
        Assert.Contains(await ListShipmentsAsync(buyerClient), s => s.Id == shipment.Id);
        Assert.Equal(HttpStatusCode.OK, (await buyerClient.GetAsync($"/api/shipments/{shipment.Id}")).StatusCode);

        // Over-order 2 units when only 1 available -> StockRejected
        HttpResponseMessage overResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "Liam O'Connor",
            shippingStreet = "742 Evergreen Terrace",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = createdProduct.ProductId, quantity = 2 } }
        });
        Assert.Equal(HttpStatusCode.Created, overResp.StatusCode);
        CreatedOrderDto overOrder = (await overResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        OrderDto rejectedOrder = (await buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{overOrder.OrderId}"))!;
        Assert.Equal("StockRejected", rejectedOrder.Status);
        Assert.False(string.IsNullOrWhiteSpace(rejectedOrder.RejectionReason));

        // Pick -> Pack -> Dispatch -> Deliver
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{shipment.Id}/start-picking", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{shipment.Id}/pack", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsJsonAsync($"/api/shipments/{shipment.Id}/dispatch", new
        {
            carrier = "DHL Express",
            trackingCode = "DHL-99201"
        })).StatusCode);

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        OrderDto shippedOrder = (await buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Shipped", shippedOrder.Status);
        Assert.Equal("DHL-99201", shippedOrder.TrackingCode);

        StockItemDto postDispatchStock =
            (await warehouseClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{createdProduct.ProductId}"))!;
        Assert.Equal(1, postDispatchStock.QuantityOnHand);
        Assert.Equal(0, postDispatchStock.QuantityReserved);
        Assert.Equal(1, postDispatchStock.AvailableQuantity);

        Assert.Equal(HttpStatusCode.NoContent, (await warehouseClient.PostAsync($"/api/shipments/{shipment.Id}/deliver", null)).StatusCode);
        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        OrderDto deliveredOrder = (await buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{placedOrder.OrderId}"))!;
        Assert.Equal("Delivered", deliveredOrder.Status);

        OrdersOverviewDto overview = (await buyerClient.GetFromJsonAsync<OrdersOverviewDto>("/api/orders/overview"))!;
        Assert.True(overview.ConfirmedRevenue >= 3750.00m);
    }

    private static async Task VerifyConcurrentLastUnitRaceAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        using HttpClient adminClient = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");

        CategoryDto[] categories = (await adminClient.GetFromJsonAsync<CategoryDto[]>("/api/catalog/categories"))!;
        string raceSku = $"RACE-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";

        HttpResponseMessage createResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = raceSku,
            name = "1-Unit Contention Accelerator",
            description = "5-way concurrent FOR UPDATE race SKU",
            unitPrice = 9500.00m,
            currency = "USD",
            weightGrams = 3100,
            publishImmediately = true
        });
        createResp.EnsureSuccessStatusCode();
        CreatedProductDto scarceProduct = (await createResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        await StockProductAsync(adminClient, scarceProduct.ProductId, 1, 1);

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

        await WaitForOutboxAndBusIdleAsync(anonClient, db, TimeSpan.FromSeconds(15));

        OrderDto?[] finalOrders = await Task.WhenAll(
            orderIds.Select(id => buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{id}")));

        int winners = finalOrders.Count(o => o?.Status == "Confirmed");
        int losers = finalOrders.Count(o => o?.Status == "StockRejected");

        Assert.True(winners == 1, $"[{runtime}] Expected exactly 1 Confirmed winner in 5-way race, got {winners}.");
        Assert.True(losers == contenders - 1, $"[{runtime}] Expected {contenders - 1} StockRejected losers, got {losers}.");

        StockItemDto finalStock =
            (await adminClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{scarceProduct.ProductId}"))!;
        Assert.Equal(1, finalStock.QuantityOnHand);
        Assert.Equal(1, finalStock.QuantityReserved);
        Assert.Equal(0, finalStock.AvailableQuantity);
    }

    private static async Task VerifyOrderCancellationFanOutAsync(
        string runtime,
        Uri baseUri,
        HttpClient anonClient,
        NpgsqlConnection db)
    {
        using HttpClient adminClient = await CreateAuthenticatedClientAsync(baseUri, "admin@example.com", "Demo!Admin123");
        using HttpClient buyerClient = await CreateAuthenticatedClientAsync(baseUri, "buyer@example.com", "Demo!Buyer123");
        using HttpClient warehouseClient = await CreateAuthenticatedClientAsync(baseUri, "warehouse@example.com", "Demo!Warehouse123");

        CategoryDto[] categories = (await adminClient.GetFromJsonAsync<CategoryDto[]>("/api/catalog/categories"))!;
        string cancelSku = $"CNCL-{Guid.NewGuid().ToString("N")[..6].ToUpperInvariant()}";

        HttpResponseMessage createResp = await adminClient.PostAsJsonAsync("/api/catalog/products", new
        {
            categoryId = categories[0].Id,
            sku = cancelSku,
            name = "Cancellable Optical PDU",
            description = "Multi-subscriber cancellation verification SKU",
            unitPrice = 620.00m,
            currency = "USD",
            weightGrams = 3800,
            publishImmediately = true
        });
        createResp.EnsureSuccessStatusCode();
        CreatedProductDto product = (await createResp.Content.ReadFromJsonAsync<CreatedProductDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        await StockProductAsync(adminClient, product.ProductId, 5, 2);

        HttpResponseMessage orderResp = await buyerClient.PostAsJsonAsync("/api/orders", new
        {
            recipientName = "Designated Recipient",
            shippingStreet = "800 Congress Ave",
            shippingCity = "Austin",
            shippingCountry = "USA",
            shippingPostalCode = "78701",
            items = new[] { new { productId = product.ProductId, quantity = 2 } }
        });
        orderResp.EnsureSuccessStatusCode();
        CreatedOrderDto placed = (await orderResp.Content.ReadFromJsonAsync<CreatedOrderDto>())!;

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        ShipmentDto[] shipmentsBefore = await ListShipmentsAsync(warehouseClient);
        ShipmentDto pendingShipment = Assert.Single(shipmentsBefore, s => s.OrderId == placed.OrderId);
        Assert.Equal("Pending", pendingShipment.Status);
        Assert.Equal("Designated Recipient", pendingShipment.RecipientName);

        HttpResponseMessage cancelResp = await buyerClient.PostAsJsonAsync(
            $"/api/orders/{placed.OrderId}/cancel",
            new { reason = "Changed rack specification" });
        Assert.Equal(HttpStatusCode.NoContent, cancelResp.StatusCode);

        await WaitForOutboxAndBusIdleAsync(anonClient, db);

        OrderDto cancelledOrder = (await buyerClient.GetFromJsonAsync<OrderDto>($"/api/orders/{placed.OrderId}"))!;
        Assert.Equal("Cancelled", cancelledOrder.Status);

        StockItemDto releasedStock =
            (await warehouseClient.GetFromJsonAsync<StockItemDto>($"/api/inventory/stock/{product.ProductId}"))!;
        Assert.Equal(0, releasedStock.QuantityReserved);
        Assert.Equal(5, releasedStock.AvailableQuantity);

        ShipmentDto cancelledShipment =
            (await warehouseClient.GetFromJsonAsync<ShipmentDto>($"/api/shipments/{pendingShipment.Id}"))!;
        Assert.True(
            cancelledShipment.Status == "Cancelled",
            $"[{runtime}] Expected shipment to transition to Cancelled on OrderCancelled, got {cancelledShipment.Status}.");

        // Reuse the runtime's own persisted payloads, assigning fresh IDs to each delivery.
        // An early cancellation has no reservation or shipment to find.
        Guid earlyOrder = Guid.NewGuid();
        await CopyOrderEventAsync(db, placed.OrderId, earlyOrder, "OrderCancelledDomainEvent.v1");
        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        Assert.True(await db.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM inventory.cancelled_orders WHERE order_id = @Id)", new { Id = earlyOrder }));
        Assert.True(await db.ExecuteScalarAsync<bool>(
            "SELECT EXISTS (SELECT 1 FROM shipments.cancelled_orders WHERE order_id = @Id)", new { Id = earlyOrder }));
        await CopyOrderEventAsync(db, placed.OrderId, earlyOrder, "OrderPlacedDomainEvent.v1");
        await WaitForOutboxAndBusIdleAsync(anonClient, db);
        Assert.Equal(0, await db.ExecuteScalarAsync<int>(
            "SELECT count(*) FROM inventory.stock_reservations WHERE order_id = @Id", new { Id = earlyOrder }));
        Assert.Equal(0, await db.ExecuteScalarAsync<int>(
            "SELECT count(*) FROM shipments.shipments WHERE order_id = @Id", new { Id = earlyOrder }));
    }

    private static async Task CopyOrderEventAsync(NpgsqlConnection db, Guid sourceOrder, Guid newOrder, string type)
    {
        Guid eventId = Guid.NewGuid();
        int inserted = await db.ExecuteAsync("""
            INSERT INTO orders.outbox_messages (id, type, content, occurred_on_utc)
            SELECT @EventId, type, content::jsonb || jsonb_build_object('id', @EventId, 'orderId', @NewOrder), now()
            FROM orders.outbox_messages
            WHERE type = @Type AND content::jsonb ->> 'orderId' = @Source
            """, new { EventId = eventId, NewOrder = newOrder, Type = type, Source = sourceOrder.ToString() });
        Assert.Equal(1, inserted);
    }

    private static async Task WaitForOutboxAndBusIdleAsync(
        HttpClient anonClient,
        NpgsqlConnection db,
        TimeSpan? timeout = null)
    {
        TimeSpan maxWait = timeout ?? TimeSpan.FromSeconds(12);
        Stopwatch sw = Stopwatch.StartNew();

        const string pendingOutboxSql =
            """
            SELECT
                (SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL OR error IS NOT NULL) +
                (SELECT COUNT(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL OR error IS NOT NULL) +
                (SELECT COUNT(*) FROM inventory.outbox_messages WHERE processed_on_utc IS NULL OR error IS NOT NULL) +
                (SELECT COUNT(*) FROM orders.outbox_messages WHERE processed_on_utc IS NULL OR error IS NOT NULL) +
                (SELECT COUNT(*) FROM shipments.outbox_messages WHERE processed_on_utc IS NULL OR error IS NOT NULL);
            """;

        while (sw.Elapsed < maxWait)
        {
            long pendingOutbox = await db.ExecuteScalarAsync<long>(pendingOutboxSql);
            (bool busIdle, int deadLetterCount, string? dlSummary) = await InspectBusTelemetryAsync(anonClient);

            if (deadLetterCount > 0)
            {
                throw new InvalidOperationException($"EventBus recorded unexpected dead-letter(s): {dlSummary}");
            }

            if (pendingOutbox == 0 && busIdle)
            {
                await Task.Delay(80);
                long recheckOutbox = await db.ExecuteScalarAsync<long>(pendingOutboxSql);
                (bool recheckBusIdle, int recheckDl, string? recheckSummary) = await InspectBusTelemetryAsync(anonClient);
                if (recheckDl > 0)
                {
                    throw new InvalidOperationException($"EventBus recorded unexpected dead-letter(s): {recheckSummary}");
                }

                if (recheckOutbox == 0 && recheckBusIdle)
                {
                    return;
                }
            }

            await Task.Delay(60);
        }

        throw new TimeoutException("Outbox and event bus did not become idle within the conformance deadline.");
    }

    private static async Task<(bool IsIdle, int DeadLetters, string? Summary)> InspectBusTelemetryAsync(HttpClient client)
    {
        using JsonDocument doc = JsonDocument.Parse(await client.GetStringAsync("/api/system/architecture"));
        JsonElement bus = doc.RootElement.GetProperty("eventBus");
        int inFlight = bus.GetProperty("activeInFlight").GetInt32();
        int pendingMessages = bus.GetProperty("subscriptions")
            .EnumerateArray()
            .Sum(s => s.GetProperty("pendingMessages").GetInt32());
        int deadLettered = bus.GetProperty("totalDeadLettered").GetInt32();
        string? summary = deadLettered == 0
            ? null
            : string.Join(" | ", bus.GetProperty("subscriptions").EnumerateArray()
                .Where(s => s.GetProperty("deadLetteredCount").GetInt32() > 0)
                .Select(s => $"{s.GetProperty("subscriptionName").GetString()} x{s.GetProperty("deadLetteredCount").GetInt32()}"));

        return (inFlight == 0 && pendingMessages == 0, deadLettered, summary);
    }

    private static async Task<HttpClient> CreateAuthenticatedClientAsync(Uri baseUri, string email, string password)
    {
        HttpClient client = new() { BaseAddress = baseUri, Timeout = TimeSpan.FromSeconds(20) };
        HttpResponseMessage resp = await client.PostAsJsonAsync("/api/users/login", new { email, password });
        resp.EnsureSuccessStatusCode();

        AuthSessionDto? session = await resp.Content.ReadFromJsonAsync<AuthSessionDto>();
        Assert.NotNull(session);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", session.AccessToken);
        return client;
    }

    private static bool VerifyArgon2idPhc(string password, string storedHash)
    {
        string[] parts = storedHash.Split('$');
        if (parts.Length != 6 ||
            !string.Equals(parts[1], "argon2id", StringComparison.Ordinal) ||
            !string.Equals(parts[2], "v=19", StringComparison.Ordinal))
        {
            return false;
        }

        int memoryKiB = 0;
        int iterations = 0;
        int parallelism = 0;
        foreach (string token in parts[3].Split(','))
        {
            string[] kv = token.Split('=');
            if (kv.Length != 2 || !int.TryParse(kv[1], NumberStyles.None, CultureInfo.InvariantCulture, out int val))
            {
                return false;
            }

            switch (kv[0])
            {
                case "m":
                    memoryKiB = val;
                    break;
                case "t":
                    iterations = val;
                    break;
                case "p":
                    parallelism = val;
                    break;
                default:
                    return false;
            }
        }

        byte[] salt = DecodeUnpaddedBase64(parts[4]);
        byte[] expectedHash = DecodeUnpaddedBase64(parts[5]);

        Argon2Parameters parameters = new Argon2Parameters.Builder(Argon2Parameters.Argon2id)
            .WithVersion(Argon2Parameters.Version13)
            .WithMemoryAsKB(memoryKiB)
            .WithIterations(iterations)
            .WithParallelism(parallelism)
            .WithSalt(salt)
            .Build();

        Argon2BytesGenerator generator = new();
        generator.Init(parameters);
        byte[] computed = new byte[expectedHash.Length];
        generator.GenerateBytes(Encoding.UTF8.GetBytes(password), computed);
        return CryptographicOperations.FixedTimeEquals(expectedHash, computed);
    }

    private static byte[] DecodeUnpaddedBase64(string value)
    {
        int remainder = value.Length % 4;
        string padded = remainder == 0 ? value : value.PadRight(value.Length + (4 - remainder), '=');
        return Convert.FromBase64String(padded);
    }

    private async Task<string> EnsureRuntimeImageBuiltAsync(string repoRoot, string runtime)
    {
        Assert.Contains(runtime, AllRuntimes);
        string dockerfileRelative = Path.Combine("runtimes", runtime, "Dockerfile");
        string dockerfileFull = Path.Combine(repoRoot, dockerfileRelative);
        Assert.True(File.Exists(dockerfileFull), $"Missing Dockerfile for runtime '{runtime}' at {dockerfileFull}");

        // Independent checkouts can build on the same Docker daemon, including when a caller reuses a prior build.
        string checkoutPath = OperatingSystem.IsWindows() ? repoRoot.ToUpperInvariant() : repoRoot;
        string checkoutHash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(checkoutPath)));
        string imageTag = $"modular-monolith-api-{runtime}:conformance-{checkoutHash[..20]}";
        bool skipIfPresent = string.Equals(
            Environment.GetEnvironmentVariable("APP_SKIP_IMAGE_BUILD"),
            "true",
            StringComparison.OrdinalIgnoreCase);

        if (skipIfPresent && await ImageExistsAsync(imageTag))
        {
            output.WriteLine($"Reusing Docker image {imageTag}.");
            return imageTag;
        }

        output.WriteLine($"Building Docker image {imageTag} from {dockerfileRelative}...");
        ProcessStartInfo psi = new("docker", $"build -f \"{dockerfileRelative}\" -t \"{imageTag}\" .")
        {
            WorkingDirectory = repoRoot,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };

        using Process proc = Process.Start(psi)
            ?? throw new InvalidOperationException("Failed to start docker build process.");
        Task<string> stdoutTask = proc.StandardOutput.ReadToEndAsync();
        Task<string> stderrTask = proc.StandardError.ReadToEndAsync();
        await proc.WaitForExitAsync();

        if (proc.ExitCode != 0)
        {
            string stdout = await stdoutTask;
            string stderr = await stderrTask;
            throw new InvalidOperationException(
                $"docker build failed for {imageTag} (exit {proc.ExitCode}):\n{stdout}\n{stderr}");
        }

        return imageTag;
    }

    private static async Task<bool> ImageExistsAsync(string imageTag)
    {
        ProcessStartInfo psi = new("docker", $"image inspect --format=\"{{{{.Id}}}}\" \"{imageTag}\"")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false
        };

        using Process proc = Process.Start(psi)!;
        await proc.WaitForExitAsync();
        return proc.ExitCode == 0;
    }

    private static string FindRepositoryRoot()
    {
        DirectoryInfo? current = new(AppContext.BaseDirectory);
        while (current is not null)
        {
            if (File.Exists(Path.Combine(current.FullName, "ModularMonolith.slnx")))
            {
                return current.FullName;
            }

            current = current.Parent;
        }

        throw new InvalidOperationException("Could not locate repository root containing ModularMonolith.slnx.");
    }

    private sealed record DemoPersonaDto(
        string Label,
        string Role,
        string Email,
        string Password,
        string FirstName,
        string LastName,
        string Summary);

    private sealed record AuthSessionDto(string AccessToken, Guid UserId, string Email);

    private sealed record CreatedUserDto(Guid UserId);

    private sealed record CategoryDto(Guid Id, string Slug, string Name);

    private sealed record ProductDto(Guid Id, string Sku, string Status, decimal UnitPrice);

    private sealed record PagedDto<T>(T[] Items, int Page, int PageSize, int TotalCount, bool HasNextPage, bool HasPreviousPage);

    private sealed record CreatedProductDto(Guid ProductId);

    private sealed record StockItemDto(
        Guid Id,
        Guid ProductId,
        string Sku,
        int QuantityOnHand,
        int QuantityReserved,
        int AvailableQuantity,
        bool IsLowStock);

    private sealed record CreatedOrderDto(Guid OrderId);

    private sealed record OrderDto(
        Guid Id,
        string OrderNumber,
        string CustomerName,
        decimal TotalAmount,
        string Status,
        string? TrackingCode,
        string? RejectionReason);

    private sealed record OrdersOverviewDto(int TotalOrders, decimal ConfirmedRevenue);

    private sealed record ShipmentDto(Guid Id, string ShipmentNumber, Guid OrderId, string Status, string RecipientName);
}
