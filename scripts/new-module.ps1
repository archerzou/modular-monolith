param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Z][a-zA-Z0-9]+$')]
    [string]$ModuleName,

    [Parameter(Mandatory = $false)]
    [string]$SchemaName = "",

    [Parameter(Mandatory = $false)]
    [string]$SolutionPrefix = "ModularMonolith",

    [Parameter(Mandatory = $false)]
    [ValidateSet("dotnet", "rust", "go", "typescript", "python", "java")]
    [string]$Runtime = "dotnet"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($SchemaName)) {
    $SchemaName = ($ModuleName -creplace '([a-z0-9])([A-Z])', '$1_$2').ToLowerInvariant()
}

if ($Runtime -ne "dotnet") {
    Push-Location $RepoRoot
    try {
        dotnet run scripts/PolyglotCli.cs -- scaffold $ModuleName $SchemaName --runtime $Runtime
        exit $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
}

$ModuleRoot = Join-Path $RepoRoot "src/Api/Modules/$ModuleName"
if (Test-Path $ModuleRoot) {
    throw "Module directory already exists at $ModuleRoot"
}

$Ns = "$SolutionPrefix.Modules.$ModuleName"
$PermissionPrefix = $SchemaName.Replace('_', '-')

foreach ($folder in @("Contracts", "Domain", "Features", "Database")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $ModuleRoot $folder) | Out-Null
}

Set-Content -Path (Join-Path $ModuleRoot "Database/Schemas.cs") -Value @"
namespace $Ns.Database;

public static class Schemas
{
    public const string $ModuleName = "$SchemaName";
}
"@

Set-Content -Path (Join-Path $ModuleRoot "Database/${ModuleName}DbContext.cs") -Value @"
using Microsoft.EntityFrameworkCore;
using $SolutionPrefix.Common.Inbox;
using $SolutionPrefix.Common.Outbox;

namespace $Ns.Database;

public sealed class ${ModuleName}DbContext(DbContextOptions<${ModuleName}DbContext> options) : DbContext(options)
{
    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schemas.$ModuleName);

        modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());
    }
}
"@

Set-Content -Path (Join-Path $ModuleRoot "Tags.cs") -Value @"
namespace $Ns;

internal static class Tags
{
    internal const string $ModuleName = "$ModuleName";
}
"@

Set-Content -Path (Join-Path $ModuleRoot "Permissions.cs") -Value @"
namespace $Ns;

internal static class Permissions
{
    internal const string Read$ModuleName = "${PermissionPrefix}:read";
    internal const string Modify$ModuleName = "${PermissionPrefix}:modify";
}
"@

Set-Content -Path (Join-Path $ModuleRoot "${ModuleName}Module.cs") -Value @"
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using $SolutionPrefix.Common;
using $Ns.Database;

namespace $Ns;

public static class ${ModuleName}Module
{
    public static IServiceCollection Add${ModuleName}Module(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        // Register every use case handler, validator, and domain event handler here (see the add-vertical-slice skill).

        services.AddModuleDatabase<${ModuleName}DbContext>(
            configuration,
            moduleName: "$ModuleName",
            schemaName: Schemas.$ModuleName,
            domainAssembly: typeof(${ModuleName}DbContext).Assembly);

        return services;
    }

    public static IEndpointRouteBuilder Map${ModuleName}Endpoints(this IEndpointRouteBuilder app)
    {
        // Map every use case endpoint here by calling its static MapEndpoint method.

        return app;
    }
}
"@

Write-Host "Scaffolded module '$ModuleName' with schema '$SchemaName' at $ModuleRoot" -ForegroundColor Green
Write-Host "Next steps: see .agents/skills/scaffold-module/SKILL.md to wire Program.cs, migrations, permissions, and ArchitectureTests." -ForegroundColor Yellow
