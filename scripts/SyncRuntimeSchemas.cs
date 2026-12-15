#:property PublishAot=false
#:property ImplicitUsings=enable
#:property Nullable=enable

// Every runtime creates the same PostgreSQL schema from one cumulative migration per module.
// The .NET EF Core "InitialCreate" migrations are the source of truth; this script scripts them with
// `dotnet ef migrations script` and turns each into a plain, re-runnable SQL file that the
// Go, Rust, TypeScript, Python and Java runtimes embed. It also records the same row in
// <schema>."__EFMigrationsHistory", so any runtime can start on a database another runtime created.
//
//   dotnet run scripts/SyncRuntimeSchemas.cs            # regenerate the runtime copies
//   dotnet run scripts/SyncRuntimeSchemas.cs -- --check # fail if any copy is out of date (CI)

using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

bool check = args.Contains("--check");
string root = FindRepositoryRoot();
// Every .NET module with a Migrations folder; Database/Schemas.cs names its PostgreSQL schema.
(string Folder, string Schema)[] modules = DiscoverModules(root);

RunDotNet(root, "tool restore");
// Restore and build once (a fresh checkout has no project.assets.json), then script every module without rebuilding.
RunDotNet(root, "build src/Api/ModularMonolith.Api.csproj --nologo -v q");

string tempDir = Directory.CreateTempSubdirectory("mm-schema-").FullName;
var stale = new List<string>();

foreach ((string pascal, string module) in modules)
{
    string efScript = Path.Combine(tempDir, $"{module}.sql");
    RunDotNet(
        root,
        $"ef migrations script --no-color --no-build --project src/Api/ModularMonolith.Api.csproj --context {pascal}DbContext --output \"{efScript}\"");

    string canonical = Canonicalize(module, await File.ReadAllTextAsync(efScript));

    foreach ((string path, string content) in Targets(root, module, canonical))
    {
        string fullPath = Path.Combine(root, path);
        string? current = File.Exists(fullPath) ? await File.ReadAllTextAsync(fullPath) : null;
        if (current == content)
        {
            continue;
        }

        if (check)
        {
            stale.Add(path);
        }
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
            await File.WriteAllTextAsync(fullPath, content, new UTF8Encoding(false));
            Console.WriteLine($"updated {path}");
        }
    }
}

Directory.Delete(tempDir, recursive: true);

if (stale.Count > 0)
{
    await Console.Error.WriteLineAsync("These runtime schema files do not match the EF Core migrations:");
    foreach (string path in stale)
    {
        await Console.Error.WriteLineAsync($"  {path}");
    }

    await Console.Error.WriteLineAsync("Run: dotnet run scripts/SyncRuntimeSchemas.cs");
    return 1;
}

Console.WriteLine(check ? "Runtime schema files match the EF Core migrations." : "Runtime schema files are up to date.");
return 0;

static (string Folder, string Schema)[] DiscoverModules(string root)
{
    string modulesDir = Path.Combine(root, "src", "Api", "Modules");
    var found = new List<(string, string)>();
    foreach (string moduleDir in Directory.GetDirectories(modulesDir).Order(StringComparer.Ordinal))
    {
        string database = Path.Combine(moduleDir, "Database");
        if (!Directory.Exists(Path.Combine(database, "Migrations")))
        {
            continue;
        }

        string schemasFile = Path.Combine(database, "Schemas.cs");
        Match schema = File.Exists(schemasFile)
            ? Regex.Match(File.ReadAllText(schemasFile), @"const string \w+ = ""([a-z][a-z0-9_]*)""", RegexOptions.None, RegexTimeout())
            : Match.Empty;
        if (!schema.Success)
        {
            throw new InvalidOperationException($"{Path.GetRelativePath(root, schemasFile)} must declare the module's schema name.");
        }

        found.Add((Path.GetFileName(moduleDir), schema.Groups[1].Value));
    }

    return [.. found];
}

// A runtime gets the schema file once its module folder exists (scaffold it with scripts/PolyglotCli.cs).
static IEnumerable<(string Path, string Content)> Targets(string root, string module, string sql)
{
    bool Has(string moduleRoot) => Directory.Exists(Path.Combine(root, moduleRoot));

    if (Has($"runtimes/go/internal/modules/{module}"))
    {
        yield return ($"runtimes/go/internal/modules/{module}/database/schema.sql", sql);
    }

    if (Has($"runtimes/rust/crates/modules/src/{module}"))
    {
        yield return ($"runtimes/rust/crates/modules/src/{module}/database/schema.sql", sql);
    }

    if (Has($"runtimes/python/modular_monolith/modules/{module}"))
    {
        yield return ($"runtimes/python/modular_monolith/modules/{module}/database/schema.sql", sql);
    }

    if (Has($"runtimes/java/src/main/java/io/modularmonolith/modules/{module.Replace("_", string.Empty, StringComparison.Ordinal)}"))
    {
        yield return ($"runtimes/java/src/main/resources/db/{module}.sql", sql);
    }

    if (Has($"runtimes/typescript/src/modules/{module}"))
    {
        yield return (
            $"runtimes/typescript/src/modules/{module}/database/schema-sql.ts",
            "// Generated by scripts/SyncRuntimeSchemas.cs out of the EF Core migration. Do not edit.\n" +
            $"export const {module.ToUpperInvariant()}_SCHEMA_SQL = String.raw`\n{sql}`;\n");
    }
}

static string Canonicalize(string module, string efScript)
{
    int start = efScript.IndexOf("START TRANSACTION;", StringComparison.Ordinal);
    int end = efScript.LastIndexOf("COMMIT;", StringComparison.Ordinal);
    if (start < 0 || end < start)
    {
        throw new InvalidOperationException($"Unexpected EF script layout for {module}.");
    }

    string body = efScript[(start + "START TRANSACTION;".Length)..end].Replace("\r\n", "\n", StringComparison.Ordinal);

    Match migration = Regex.Match(body, @"VALUES \('(\d+_[A-Za-z0-9]+)', '([\d.]+)'\)", RegexOptions.None, RegexTimeout());
    if (!migration.Success)
    {
        throw new InvalidOperationException($"No migration history row in the EF script for {module}.");
    }

    if (Regex.Count(body, @"INSERT INTO ""?\w+""?\.""__EFMigrationsHistory""", RegexOptions.None, RegexTimeout()) != 1)
    {
        throw new InvalidOperationException(
            $"Module {module} has more than one EF migration. The template ships one cumulative InitialCreate per module: " +
            "fold schema changes into it instead of adding migrations.");
    }

    string migrationId = migration.Groups[1].Value;
    string productVersion = migration.Groups[2].Value;

    body = Regex.Replace(body, @"INSERT INTO ""?\w+""?\.""__EFMigrationsHistory"".*?;\n", string.Empty, RegexOptions.Singleline, RegexTimeout());
    body = Regex.Replace(body, @"DO \$EF\$.*?END \$EF\$;\n", string.Empty, RegexOptions.Singleline, RegexTimeout());

    var output = new List<object>();
    var inserts = new Dictionary<(string Table, string Columns), List<string>>();

    foreach (string raw in body.Split(";\n"))
    {
        string statement = raw.Trim();
        if (statement.Length == 0)
        {
            continue;
        }

        if (statement.StartsWith("CREATE TABLE ", StringComparison.Ordinal))
        {
            output.Add(ReplaceFirst(statement, "CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ") + ";");
        }
        else if (statement.StartsWith("CREATE UNIQUE INDEX ", StringComparison.Ordinal))
        {
            output.Add(ReplaceFirst(statement, "CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ") + ";");
        }
        else if (statement.StartsWith("CREATE INDEX ", StringComparison.Ordinal))
        {
            output.Add(ReplaceFirst(statement, "CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ") + ";");
        }
        else if (statement.StartsWith("CREATE EXTENSION", StringComparison.Ordinal))
        {
            output.Add(statement.Replace(" CASCADE", string.Empty, StringComparison.Ordinal) + ";");
        }
        else if (statement.StartsWith("INSERT INTO ", StringComparison.Ordinal))
        {
            Match insert = Regex.Match(statement, @"^INSERT INTO (\S+) \(([^)]*)\)\s*VALUES \((.*)\)$", RegexOptions.Singleline, RegexTimeout());
            if (!insert.Success)
            {
                throw new InvalidOperationException($"Unsupported INSERT in {module}: {statement}");
            }

            (string, string) key = (insert.Groups[1].Value, insert.Groups[2].Value);
            if (!inserts.TryGetValue(key, out List<string>? rows))
            {
                rows = [];
                inserts[key] = rows;
                output.Add(key);
            }

            rows.Add(insert.Groups[3].Value);
        }
        else
        {
            throw new InvalidOperationException(
                $"Unsupported statement in the {module} migration (only CREATE TABLE/INDEX/EXTENSION and seed INSERTs are allowed): " +
                statement[..Math.Min(80, statement.Length)]);
        }
    }

    var sql = new StringBuilder();
    sql.Append(CultureInvariant($"""
        -- Generated by scripts/SyncRuntimeSchemas.cs out of EF Core migration {migrationId}. Do not edit.
        -- One cumulative, re-runnable migration: every statement is idempotent and the whole file runs in one
        -- transaction under a database-wide advisory lock.

        DO $guard$
        BEGIN
            IF pg_catalog.to_regclass('{module}.schema_migrations') IS NOT NULL THEN
                RAISE EXCEPTION 'Schema "{module}" was created by an older template version. Recreate the database (for example: docker compose down -v).';
            END IF;
            IF pg_catalog.to_regclass('{module}."__EFMigrationsHistory"') IS NOT NULL THEN
                IF EXISTS (SELECT 1 FROM {module}."__EFMigrationsHistory" WHERE migration_id <> '{migrationId}') THEN
                    RAISE EXCEPTION 'Schema "{module}" was created by a different template version. Recreate the database (for example: docker compose down -v).';
                END IF;
            END IF;
        END
        $guard$;

        CREATE SCHEMA IF NOT EXISTS {module};

        CREATE TABLE IF NOT EXISTS {module}."__EFMigrationsHistory" (
            migration_id character varying(150) NOT NULL,
            product_version character varying(32) NOT NULL,
            CONSTRAINT pk___ef_migrations_history PRIMARY KEY (migration_id)
        );


        """));

    foreach (object item in output)
    {
        if (item is (string table, string columns))
        {
            sql.Append(CultureInvariant($"INSERT INTO {table} ({columns}) VALUES\n"));
            sql.Append(string.Join(",\n", inserts[(table, columns)].Select(v => $"    ({v})")));
            sql.Append("\nON CONFLICT DO NOTHING;");
        }
        else
        {
            sql.Append((string)item);
        }

        sql.Append("\n\n");
    }

    sql.Append(CultureInvariant($"INSERT INTO {module}.\"__EFMigrationsHistory\" (migration_id, product_version)\n"));
    sql.Append(CultureInvariant($"VALUES ('{migrationId}', '{productVersion}')\nON CONFLICT DO NOTHING;\n"));
    return sql.ToString();
}

static TimeSpan RegexTimeout() => TimeSpan.FromSeconds(5);

static string DotNetPath()
{
    string? hostPath = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH");
    if (!string.IsNullOrEmpty(hostPath) && File.Exists(hostPath))
    {
        return hostPath;
    }

    string executable = OperatingSystem.IsWindows() ? "dotnet.exe" : "dotnet";
    foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? string.Empty).Split(Path.PathSeparator))
    {
        string candidate = Path.Combine(directory, executable);
        if (directory.Length > 0 && File.Exists(candidate))
        {
            return Path.GetFullPath(candidate);
        }
    }

    throw new InvalidOperationException("dotnet was not found on PATH.");
}

static string CultureInvariant(FormattableString value) => FormattableString.Invariant(value);

static string ReplaceFirst(string value, string oldValue, string newValue) =>
    newValue + value[oldValue.Length..];

static void RunDotNet(string workingDirectory, string arguments)
{
    using Process process = Process.Start(new ProcessStartInfo(DotNetPath(), arguments)
    {
        WorkingDirectory = workingDirectory,
        RedirectStandardOutput = true,
        RedirectStandardError = true
    }) ?? throw new InvalidOperationException("Could not start dotnet.");

    string stdout = process.StandardOutput.ReadToEnd();
    string stderr = process.StandardError.ReadToEnd();
    process.WaitForExit();
    if (process.ExitCode != 0)
    {
        throw new InvalidOperationException($"dotnet {arguments} failed:\n{stdout}\n{stderr}");
    }
}

static string FindRepositoryRoot()
{
    string? directory = Directory.GetCurrentDirectory();
    while (directory is not null && !File.Exists(Path.Combine(directory, "ModularMonolith.slnx")))
    {
        directory = Path.GetDirectoryName(directory);
    }

    return directory ?? throw new InvalidOperationException("Run this from inside the repository.");
}
