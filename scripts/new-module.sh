#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: ./scripts/new-module.sh <ModuleName> [schema_name] [SolutionPrefix] [--runtime <dotnet|rust|go|typescript|python|java>]"
  exit 1
fi

RUNTIME="dotnet"
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runtime) RUNTIME="$2"; shift 2 ;;
    --runtime=*) RUNTIME="${1#*=}"; shift ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done
set -- "${POSITIONAL[@]}"

MODULE_NAME="$1"
SCHEMA_NAME="${2:-$(echo "$MODULE_NAME" | sed -E 's/([a-z0-9])([A-Z])/\1_\2/g' | tr '[:upper:]' '[:lower:]')}"
PREFIX="${3:-ModularMonolith}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$RUNTIME" != "dotnet" ]; then
  cd "$REPO_ROOT"
  exec dotnet run scripts/PolyglotCli.cs -- scaffold "$MODULE_NAME" "$SCHEMA_NAME" --runtime "$RUNTIME"
fi
MODULE_ROOT="$REPO_ROOT/src/Api/Modules/$MODULE_NAME"

if [ -d "$MODULE_ROOT" ]; then
  echo "Error: Module directory already exists at $MODULE_ROOT" >&2
  exit 1
fi

NS="$PREFIX.Modules.$MODULE_NAME"
PERMISSION_PREFIX="$(echo "$SCHEMA_NAME" | tr '_' '-')"

mkdir -p "$MODULE_ROOT/Contracts" "$MODULE_ROOT/Domain" "$MODULE_ROOT/Features" "$MODULE_ROOT/Database"

cat > "$MODULE_ROOT/Database/Schemas.cs" <<EOF
namespace $NS.Database;

public static class Schemas
{
    public const string $MODULE_NAME = "$SCHEMA_NAME";
}
EOF

cat > "$MODULE_ROOT/Database/${MODULE_NAME}DbContext.cs" <<EOF
using Microsoft.EntityFrameworkCore;
using $PREFIX.Common.Inbox;
using $PREFIX.Common.Outbox;

namespace $NS.Database;

public sealed class ${MODULE_NAME}DbContext(DbContextOptions<${MODULE_NAME}DbContext> options) : DbContext(options)
{
    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema(Schemas.$MODULE_NAME);

        modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
        modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());
    }
}
EOF

cat > "$MODULE_ROOT/Tags.cs" <<EOF
namespace $NS;

internal static class Tags
{
    internal const string $MODULE_NAME = "$MODULE_NAME";
}
EOF

cat > "$MODULE_ROOT/Permissions.cs" <<EOF
namespace $NS;

internal static class Permissions
{
    internal const string Read$MODULE_NAME = "$PERMISSION_PREFIX:read";
    internal const string Modify$MODULE_NAME = "$PERMISSION_PREFIX:modify";
}
EOF

cat > "$MODULE_ROOT/${MODULE_NAME}Module.cs" <<EOF
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using $PREFIX.Common;
using $NS.Database;

namespace $NS;

public static class ${MODULE_NAME}Module
{
    public static IServiceCollection Add${MODULE_NAME}Module(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        // Register every use case handler, validator, and domain event handler here (see the add-vertical-slice skill).

        services.AddModuleDatabase<${MODULE_NAME}DbContext>(
            configuration,
            moduleName: "$MODULE_NAME",
            schemaName: Schemas.$MODULE_NAME,
            domainAssembly: typeof(${MODULE_NAME}DbContext).Assembly);

        return services;
    }

    public static IEndpointRouteBuilder Map${MODULE_NAME}Endpoints(this IEndpointRouteBuilder app)
    {
        // Map every use case endpoint here by calling its static MapEndpoint method.

        return app;
    }
}
EOF

echo "Scaffolded module '$MODULE_NAME' with schema '$SCHEMA_NAME' at $MODULE_ROOT"
echo "Next steps: see .agents/skills/scaffold-module/SKILL.md to wire Program.cs, migrations, permissions, and ArchitectureTests."
