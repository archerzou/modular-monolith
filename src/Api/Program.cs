using ModularMonolith.Api.Extensions;
using Microsoft.Extensions.Options;
using ModularMonolith.Common;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog;
using ModularMonolith.Modules.Inventory;
using ModularMonolith.Modules.Orders;
using ModularMonolith.Modules.Shipments;
using ModularMonolith.Modules.Users;
using Scalar.AspNetCore;

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);

builder.Logging.AddAppOpenTelemetryLogging(builder.Configuration, "ModularMonolith.Api");

builder.Services.AddExceptionHandler<GlobalExceptionHandler>();
builder.Services.AddProblemDetails();

builder.Services.AddOpenApi();

string[] allowedOrigins = builder.Configuration
    .GetSection("Cors:AllowedOrigins")
    .Get<string[]>() ?? ["http://localhost:3000", "http://localhost:5173"];

builder.Services.AddCors(options =>
{
    options.AddPolicy("Web", policy =>
        policy.WithOrigins(allowedOrigins)
            .AllowAnyHeader()
            .AllowAnyMethod());
});

builder.Services.AddCommonInfrastructure(builder.Configuration, "ModularMonolith.Api");

builder.Services.AddUsersModule(builder.Configuration);
builder.Services.AddCatalogModule(builder.Configuration);
builder.Services.AddInventoryModule(builder.Configuration);
builder.Services.AddOrdersModule(builder.Configuration);
builder.Services.AddShipmentsModule(builder.Configuration);

WebApplication app = builder.Build();

bool applyMigrations = app.Configuration.GetValue("Database:ApplyMigrationsOnStartup", app.Environment.IsDevelopment());
bool seedDemoData = app.Environment.IsDevelopment() && app.Configuration.GetValue("Database:SeedDemoData", true);

bool seedPasswordPersonas = seedDemoData &&
    !app.Services.GetRequiredService<IOptions<AuthenticationSettings>>().Value.IsOidcMode;

if (applyMigrations)
{
    await app.ApplyModuleMigrationsAsync();
}

if (seedDemoData)
{
    await app.SeedDemoWorkspaceAsync(seedPasswordPersonas);
}

app.MapOpenApi();
app.MapScalarApiReference();

app.UseTrustedProxyForwarding();
app.UseExceptionHandler();
app.UseRoutingProblemDetails();
app.UseCors("Web");

app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

app.MapSystemEndpoints(exposeDemoPersonas: seedPasswordPersonas);
app.MapUsersEndpoints();
app.MapCatalogEndpoints();
app.MapInventoryEndpoints();
app.MapOrdersEndpoints();
app.MapShipmentsEndpoints();

await app.RunAsync();

public partial class Program
{
    protected Program()
    {
    }
}
