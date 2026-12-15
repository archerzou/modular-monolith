using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using ModularMonolith.Common;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Users.Domain.Users;
using Xunit;

namespace ModularMonolith.UnitTests.Common;

public sealed class CommonPresentationAndInfrastructureTests
{
    [Theory]
    [InlineData("UserRegisteredDomainEvent.v1")]
    public void OutboxReaderPreservesRowIdentityForVersionedTypes(string wireName)
    {
        OutboxSerializerRegistry registry = new();
        registry.RegisterDomainEventsFrom(typeof(UserRegisteredDomainEvent).Assembly);
        Guid userId = Guid.NewGuid();
        Guid rowId = Guid.NewGuid();
        DateTime time = DateTime.UtcNow;
        string payload = JsonSerializer.Serialize(new { userId });
        UserRegisteredDomainEvent ev = Assert.IsType<UserRegisteredDomainEvent>(registry.Deserialize(wireName, payload, rowId, time));
        Assert.Equal(userId, ev.UserId);
        Assert.Equal(rowId, ev.Id);
        Assert.Equal(time, ev.OccurredOnUtc);
        Assert.Equal("UserRegisteredDomainEvent.v1", OutboxSerializerRegistry.WireName(ev.GetType()));
        Assert.Throws<InvalidOperationException>(() => registry.Deserialize("UserRegisteredDomainEvent.v2", payload, rowId, time));
        Assert.Throws<InvalidOperationException>(() => registry.Deserialize("UserRegisteredDomainEvent", payload, rowId, time));
    }

    [Fact]
    public async Task ApiResults_Problem_MapsAllErrorTypesAndRejectsSuccessOrNone()
    {
        Assert.Throws<InvalidOperationException>(() => ApiResults.Problem(Result.Success()));
        Assert.Throws<InvalidOperationException>(() => ApiResults.Problem(Error.None));

        ServiceProvider services = new ServiceCollection().AddLogging().BuildServiceProvider();

        (Error Error, int ExpectedStatus, string ExpectedTitle)[] cases =
        [
            (new ValidationError([Error.Problem("Field.Req", "Required")]), StatusCodes.Status400BadRequest, "General.Validation"),
            (Error.Problem("Domain.Bad", "Bad request"), StatusCodes.Status400BadRequest, "Domain.Bad"),
            (Error.NotFound("Domain.Missing", "Not found"), StatusCodes.Status404NotFound, "Domain.Missing"),
            (Error.Conflict("Domain.Clash", "Conflict"), StatusCodes.Status409Conflict, "Domain.Clash"),
            (Error.Failure("Domain.Crash", "Internal"), StatusCodes.Status500InternalServerError, "Server failure")
        ];

        foreach ((Error err, int expectedStatus, string expectedTitle) in cases)
        {
            DefaultHttpContext httpContext = new()
            {
                RequestServices = services,
                Response = { Body = new MemoryStream() }
            };

            IResult httpResult = ApiResults.Problem(Result.Failure(err));
            await httpResult.ExecuteAsync(httpContext);

            Assert.Equal(expectedStatus, httpContext.Response.StatusCode);

            httpContext.Response.Body.Position = 0;
            using JsonDocument doc = await JsonDocument.ParseAsync(httpContext.Response.Body);
            Assert.Equal(expectedTitle, doc.RootElement.GetProperty("title").GetString());

            if (err is ValidationError)
            {
                Assert.True(doc.RootElement.TryGetProperty("errors", out JsonElement errorsEl));
                Assert.Equal(1, errorsEl.GetArrayLength());
            }
        }
    }

    [Fact]
    public void ResultExtensions_Match_HandlesSuccessAndFailureForUnitAndGeneric()
    {
        string unitOk = Result.Success().Match(() => "ok", err => err.Code);
        string unitErr = Result.Failure(Error.Problem("E1", "D1")).Match(() => "ok", err => err.Code);
        Assert.Equal("ok", unitOk);
        Assert.Equal("E1", unitErr);

        string genOk = Result.Success(42).Match(v => $"v:{v}", err => err.Code);
        string genErr = Result.Failure<int>(Error.NotFound("E2", "D2")).Match(v => $"v:{v}", err => err.Code);
        Assert.Equal("v:42", genOk);
        Assert.Equal("E2", genErr);
    }

    [Fact]
    public void ClaimsPrincipalExtensions_GetIdentityIdAndExtractExternal_CoverAllFallbacks()
    {
        // GetIdentityId fallbacks
        ClaimsPrincipal withOid = new(new ClaimsIdentity([new Claim("oid", "entra-oid-1")]));
        Assert.Equal("entra-oid-1", withOid.GetIdentityId());

        ClaimsPrincipal withNameId = new(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "nameid-1")]));
        Assert.Equal("nameid-1", withNameId.GetIdentityId());
        Assert.Throws<InvalidOperationException>(() => new ClaimsPrincipal().GetIdentityId());

        // TryExtractExternalIdentity branches
        OidcOptions oidc = new();
        Assert.Null(((ClaimsPrincipal?)null).TryExtractExternalIdentity(oidc));
        Assert.Null(new ClaimsPrincipal(new ClaimsIdentity()).TryExtractExternalIdentity(oidc));

        // 1. Explicit given_name & family_name + email
        ClaimsPrincipal explicitClaims = new(new ClaimsIdentity([
            new Claim("iss", "https://issuer.test"),
            new Claim("sub", "auth0|100"),
            new Claim("email", "Ada@Acme.IO"),
            new Claim("given_name", "Ada"),
            new Claim("family_name", "Lovelace")
        ]));
        ExternalIdentityInfo? ext1 = explicitClaims.TryExtractExternalIdentity(oidc);
        Assert.NotNull(ext1);
        Assert.Equal("oidc:65eb1d9407493b0930a814d0f01369ef2cb2d9539e361135edaa7b0d035c1d18", ext1.IdentityId);
        Assert.Equal("ada@acme.io", ext1.Email);
        Assert.Equal("Ada", ext1.FirstName);
        Assert.Equal("Lovelace", ext1.LastName);

        // 2. Full name split (2 parts) + preferred_username
        ClaimsPrincipal fullNameTwoParts = new(new ClaimsIdentity([
            new Claim("iss", "https://issuer.test"),
            new Claim("oid", "entra-200"),
            new Claim("preferred_username", "grace@navy.mil"),
            new Claim("name", "Grace Hopper")
        ]));
        ExternalIdentityInfo? ext2 = fullNameTwoParts.TryExtractExternalIdentity(oidc);
        Assert.NotNull(ext2);
        Assert.Equal("grace@navy.mil", ext2.Email);
        Assert.Equal("Grace", ext2.FirstName);
        Assert.Equal("Hopper", ext2.LastName);

        // 3. Full name single word + upn fallback
        ClaimsPrincipal fullNameSingle = new(new ClaimsIdentity([
            new Claim("iss", "https://issuer.test"),
            new Claim(ClaimTypes.NameIdentifier, "idp-300"),
            new Claim("upn", "cher@acme.io"),
            new Claim(ClaimTypes.Name, "Cher")
        ]));
        ExternalIdentityInfo? ext3 = fullNameSingle.TryExtractExternalIdentity(oidc);
        Assert.NotNull(ext3);
        Assert.Equal("cher@acme.io", ext3.Email);
        Assert.Equal("Cher", ext3.FirstName);
        Assert.Equal("User", ext3.LastName);

        // 4. No name claims, no email claim -> fallback email & first name derived from email prefix
        ClaimsPrincipal minimal = new(new ClaimsIdentity([new Claim("sub", "clerk_400")]));
        Assert.Null(minimal.TryExtractExternalIdentity(oidc));
        minimal.AddIdentity(new ClaimsIdentity([new Claim("iss", "https://issuer.test")]));
        ExternalIdentityInfo? ext4 = minimal.TryExtractExternalIdentity(oidc);
        Assert.NotNull(ext4);
        Assert.Equal("815c24d47b8466be554c61ef687be67e54317529a1a8d9edc154278a5baae948@external.idp.local", ext4.Email);
        Assert.Equal("815c24d47b8466be554c61ef687be67e54317529a1a8d9edc154278a5baae948", ext4.FirstName);
        Assert.Equal("User", ext4.LastName);

        AuthenticationSettings settings = new() { Mode = AuthenticationModes.Oidc };
        Assert.True(settings.IsOidcMode);
    }

    [Fact]
    public void JwtSecretValidator_EnforcesLengthAndBlocksDevPlaceholdersOutsideDevelopment()
    {
        string validProdSecret = new('k', 64);
        string devPlaceholder = "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!";

        Assert.Equal(64, JwtSecretValidator.ValidateLocalJwtSecret(validProdSecret, isDevelopment: false).Length);
        Assert.Equal(devPlaceholder.Length, JwtSecretValidator.ValidateLocalJwtSecret(devPlaceholder, isDevelopment: true).Length);

        Assert.Throws<InvalidOperationException>(() => JwtSecretValidator.ValidateLocalJwtSecret("", isDevelopment: true));
        Assert.Throws<InvalidOperationException>(() => JwtSecretValidator.ValidateLocalJwtSecret("short-key", isDevelopment: true));
        Assert.Throws<InvalidOperationException>(() => JwtSecretValidator.ValidateLocalJwtSecret(devPlaceholder, isDevelopment: false));
        Assert.Throws<InvalidOperationException>(() => JwtSecretValidator.ValidateLocalJwtSecret("replace-with-at-least-64-byte-cryptographically-random-signing-secret-key!", isDevelopment: false));
    }

    [Fact]
    public void ModuleSchemaRegistry_EnforcesUniqueSchemaOwnership()
    {
        ModuleSchemaRegistry empty = new();
        Assert.Empty(empty.Modules);

        RegisteredModuleSchema modA = new("Alpha", "alpha", typeof(string));
        RegisteredModuleSchema modASame = new("Alpha", "alpha", typeof(string));
        RegisteredModuleSchema modConflict = new("Beta", "ALPHA", typeof(int));

        ModuleSchemaRegistry registry = new([modA]);
        Assert.Single(registry.Modules);

        // Re-registering same DbContext is idempotent
        registry.Register(modASame);
        Assert.Single(registry.Modules);

        // Registering different DbContext on same schema throws
        Assert.Throws<InvalidOperationException>(() => registry.Register(modConflict));
    }

    [Fact]
    public void SqlFilters_Where_JoinsOnlyTheFiltersThatAreSet()
    {
        Assert.Equal(string.Empty, SqlFilters.Where());
        Assert.Equal(string.Empty, SqlFilters.Where(null, null));
        Assert.Equal("WHERE o.status = @Status", SqlFilters.Where(null, "o.status = @Status"));
        Assert.Equal(
            "WHERE o.customer_id = @CustomerId AND o.status = @Status",
            SqlFilters.Where("o.customer_id = @CustomerId", null, "o.status = @Status"));
    }

    [Fact]
    public async Task GlobalExceptionHandler_Writes500ProblemDetailsAndReturnsTrue()
    {
        GlobalExceptionHandler handler = new(NullLogger<GlobalExceptionHandler>.Instance);
        DefaultHttpContext context = new()
        {
            Response = { Body = new MemoryStream() }
        };
        context.Request.Method = "GET";
        context.Request.Path = "/api/boom";

        bool handled = await handler.TryHandleAsync(context, new InvalidOperationException("Kaboom"), CancellationToken.None);

        Assert.True(handled);
        Assert.Equal(StatusCodes.Status500InternalServerError, context.Response.StatusCode);

        context.Response.Body.Position = 0;
        using JsonDocument doc = await JsonDocument.ParseAsync(context.Response.Body);
        Assert.Equal("Server failure", doc.RootElement.GetProperty("title").GetString());
    }

    [Fact]
    public async Task GlobalExceptionHandler_MapsConcurrencyConflictsTo409()
    {
        GlobalExceptionHandler handler = new(NullLogger<GlobalExceptionHandler>.Instance);
        DefaultHttpContext context = new()
        {
            Response = { Body = new MemoryStream() }
        };
        context.Request.Method = "POST";
        context.Request.Path = "/api/shipments/0196f6c2-0000-7000-8000-000000000001/dispatch";

        bool handled = await handler.TryHandleAsync(context, new DbUpdateConcurrencyException("Expected 1 row, affected 0."), CancellationToken.None);

        Assert.True(handled);
        Assert.Equal(StatusCodes.Status409Conflict, context.Response.StatusCode);

        context.Response.Body.Position = 0;
        using JsonDocument doc = await JsonDocument.ParseAsync(context.Response.Body);
        Assert.Equal("General.ConcurrencyConflict", doc.RootElement.GetProperty("title").GetString());
        Assert.Equal(409, doc.RootElement.GetProperty("status").GetInt32());
    }
}
