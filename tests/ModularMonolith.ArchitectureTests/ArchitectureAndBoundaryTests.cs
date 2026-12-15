using System.Reflection;
using System.Xml.Linq;
using NetArchTest.Rules;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Users;
using Xunit;

namespace ModularMonolith.ArchitectureTests;

/// <summary>
/// All modules compile into the <c>ModularMonolith.Api</c> assembly (folders under <c>src/Api/Modules/</c>), next to the host code
/// (<c>Program</c> and <c>ModularMonolith.Api.*</c>). Module boundaries are namespaces:
/// <c>ModularMonolith.Modules.&lt;Module&gt;.{Contracts,Domain,Features,Database}</c> plus the module root
/// (<c>&lt;Module&gt;Module</c>, <c>Permissions</c>, <c>Tags</c>). Only <c>Contracts</c> may be used by other modules,
/// and the host may use only a module's root and <c>Contracts</c>.
/// </summary>
internal static class ModuleDescriptorCatalog
{
    public sealed record ModuleDescriptor(string Name, string Schema)
    {
        public string RootNamespace => $"ModularMonolith.Modules.{Name}";

        public string ContractsNamespace => $"{RootNamespace}.Contracts";

        public string DomainNamespace => $"{RootNamespace}.Domain";

        public string FeaturesNamespace => $"{RootNamespace}.Features";

        public string DatabaseNamespace => $"{RootNamespace}.Database";

        /// <summary>
        /// Everything in the module that other modules must never touch: its internal namespaces plus the
        /// types declared directly in the module root namespace.
        /// </summary>
        public string[] InternalNamespacesAndRootTypes() =>
        [
            DomainNamespace,
            FeaturesNamespace,
            DatabaseNamespace,
            .. ApiAssembly.GetTypes()
                .Where(t => t.Namespace == RootNamespace && !t.IsNested)
                .Select(t => t.FullName!)
        ];
    }

    public static readonly Assembly ApiAssembly = typeof(UsersModule).Assembly;

    public static readonly ModuleDescriptor[] All =
    [
        new("Users", ModularMonolith.Modules.Users.Database.Schemas.Users),
        new("Catalog", ModularMonolith.Modules.Catalog.Database.Schemas.Catalog),
        new("Inventory", ModularMonolith.Modules.Inventory.Database.Schemas.Inventory),
        new("Orders", ModularMonolith.Modules.Orders.Database.Schemas.Orders),
        new("Shipments", ModularMonolith.Modules.Shipments.Database.Schemas.Shipments)
    ];

    public static ModuleDescriptor Get(string name) => All.Single(m => m.Name == name);

    public static string FindRepositoryRoot()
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

    public const string HostNamespace = "ModularMonolith.Api";

    public const string ModulesNamespace = "ModularMonolith.Modules";

    public static PredicateList TypesIn(string @namespace) =>
        Types.InAssembly(ApiAssembly).That().ResideInNamespace(@namespace);

    public static string Describe(TestResult result) => string.Join(", ", result.FailingTypeNames ?? []);
}

public sealed class ModuleIsolationTests
{
    public static TheoryData<string> ModuleNames()
    {
        TheoryData<string> data = new();
        foreach (ModuleDescriptorCatalog.ModuleDescriptor module in ModuleDescriptorCatalog.All)
        {
            data.Add(module.Name);
        }

        return data;
    }

    [Fact]
    public void EveryTypeInTheApiAssembly_ShouldBelongToAKnownModule_OrTheHost()
    {
        string[] knownRoots = [.. ModuleDescriptorCatalog.All.Select(m => m.RootNamespace), ModuleDescriptorCatalog.HostNamespace];

        Type[] strays = ModuleDescriptorCatalog.ApiAssembly
            .GetTypes()
            .Where(t => t.Namespace is not null &&
                        t.Namespace.StartsWith("ModularMonolith.", StringComparison.Ordinal) &&
                        !knownRoots.Any(root => t.Namespace == root || t.Namespace.StartsWith(root + ".", StringComparison.Ordinal)))
            .ToArray();

        Assert.True(
            strays.Length == 0,
            $"Types outside of a module or host namespace: {string.Join(", ", strays.Select(t => t.FullName))}");
    }

    [Fact]
    public void Host_ShouldOnlyUseModules_ThroughTheirRootAndContracts()
    {
        string[] forbidden = ModuleDescriptorCatalog.All
            .SelectMany(m => new[] { m.DomainNamespace, m.FeaturesNamespace, m.DatabaseNamespace })
            .ToArray();

        TestResult result = Types.InAssembly(ModuleDescriptorCatalog.ApiAssembly)
            .That()
            .DoNotResideInNamespace(ModuleDescriptorCatalog.ModulesNamespace)
            .Should()
            .NotHaveDependencyOnAny(forbidden)
            .GetResult();

        Assert.True(
            result.IsSuccessful,
            $"Host code (Program, ModularMonolith.Api.*) may only use a module's root (<Module>Module, Permissions, Tags) and Contracts: {ModuleDescriptorCatalog.Describe(result)}");
    }

    [Theory]
    [MemberData(nameof(ModuleNames))]
    public void Module_ShouldOnlyUseOtherModules_ThroughTheirContracts(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor current = ModuleDescriptorCatalog.Get(moduleName);

        string[] forbidden = ModuleDescriptorCatalog.All
            .Where(m => m.Name != moduleName)
            .SelectMany(m => m.InternalNamespacesAndRootTypes())
            .ToArray();

        TestResult result = ModuleDescriptorCatalog.TypesIn(current.RootNamespace)
            .Should()
            .NotHaveDependencyOnAny(forbidden)
            .GetResult();

        Assert.True(
            result.IsSuccessful,
            $"Module '{moduleName}' uses another module's internals (only *.Contracts is allowed): {ModuleDescriptorCatalog.Describe(result)}");
    }

    [Theory]
    [MemberData(nameof(ModuleNames))]
    public void Contracts_ShouldNotDependOn_AnyModuleInternals(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor current = ModuleDescriptorCatalog.Get(moduleName);

        string[] forbidden = ModuleDescriptorCatalog.All
            .SelectMany(m => m.InternalNamespacesAndRootTypes())
            .Concat(["Microsoft.EntityFrameworkCore", "Npgsql", "Dapper", "Microsoft.AspNetCore"])
            .ToArray();

        TestResult result = ModuleDescriptorCatalog.TypesIn(current.ContractsNamespace)
            .Should()
            .NotHaveDependencyOnAny(forbidden)
            .GetResult();

        Assert.True(
            result.IsSuccessful,
            $"{current.ContractsNamespace} must be a pure contract surface: {ModuleDescriptorCatalog.Describe(result)}");
    }

    [Fact]
    public void ProductionProjectReferenceGraph_ShouldBeStrictlyAcyclic_AndEnforceCompositionRoot()
    {
        string root = ModuleDescriptorCatalog.FindRepositoryRoot();
        string srcDir = Path.Combine(root, "src");

        string[] csprojFiles = Directory.GetFiles(srcDir, "*.csproj", SearchOption.AllDirectories);
        Assert.NotEmpty(csprojFiles);

        Dictionary<string, string[]> edges = new(StringComparer.OrdinalIgnoreCase);

        foreach (string csproj in csprojFiles)
        {
            string fullPath = Path.GetFullPath(csproj);
            XDocument doc = XDocument.Load(fullPath);
            string projectDir = Path.GetDirectoryName(fullPath)!;

            string[] refs = doc
                .Descendants("ProjectReference")
                .Select(el => el.Attribute("Include")?.Value)
                .Where(v => !string.IsNullOrWhiteSpace(v))
                .Select(v => Path.GetFullPath(Path.Combine(projectDir, v!.Replace('\\', Path.DirectorySeparatorChar))))
                .ToArray();

            edges[fullPath] = refs;

            // ModularMonolith.Api is the composition root and holds the modules: no production project may reference it.
            string projectName = Path.GetFileNameWithoutExtension(fullPath);
            string[] apiRefs = refs
                .Where(r => string.Equals(Path.GetFileNameWithoutExtension(r), "ModularMonolith.Api", StringComparison.Ordinal))
                .ToArray();

            Assert.True(
                apiRefs.Length == 0,
                $"Only tests may reference ModularMonolith.Api (the composition root and module host), but '{projectName}' does.");
        }

        // Cycle check via DFS coloring (0 = unvisited, 1 = visiting, 2 = visited)
        Dictionary<string, int> state = new(StringComparer.OrdinalIgnoreCase);
        foreach (string node in edges.Keys)
        {
            AssertNoCycle(node, edges, state, []);
        }

        static void AssertNoCycle(
            string node,
            Dictionary<string, string[]> graph,
            Dictionary<string, int> color,
            List<string> stack)
        {
            if (color.TryGetValue(node, out int s))
            {
                if (s == 1)
                {
                    string cycle = string.Join(" -> ", stack.Select(Path.GetFileNameWithoutExtension)) +
                                   " -> " + Path.GetFileNameWithoutExtension(node);
                    Assert.Fail($"Cyclic project dependency detected: {cycle}");
                }

                return;
            }

            color[node] = 1;
            stack.Add(node);

            if (graph.TryGetValue(node, out string[]? targets))
            {
                foreach (string next in targets)
                {
                    AssertNoCycle(next, graph, color, stack);
                }
            }

            stack.RemoveAt(stack.Count - 1);
            color[node] = 2;
        }
    }
}

public sealed class LayerDependencyTests
{
    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void Domain_ShouldBePure_WithNoOutwardOrFrameworkDependencies(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        string[] forbidden =
        [
            m.FeaturesNamespace,
            m.DatabaseNamespace,
            .. ModuleDescriptorCatalog.All.Select(x => x.ContractsNamespace),
            .. ModuleDescriptorCatalog.All.Where(x => x.Name != moduleName).SelectMany(x => x.InternalNamespacesAndRootTypes()),
            "ModularMonolith.Common.Auth",
            "ModularMonolith.Common.EventBus",
            "ModularMonolith.Common.Inbox",
            "ModularMonolith.Common.Outbox",
            "ModularMonolith.Common.Web",
            "Microsoft.EntityFrameworkCore",
            "Npgsql",
            "Dapper",
            "FluentValidation",
            "Microsoft.AspNetCore"
        ];

        TestResult result = ModuleDescriptorCatalog.TypesIn(m.DomainNamespace)
            .Should()
            .NotHaveDependencyOnAny(forbidden)
            .GetResult();

        Assert.True(
            result.IsSuccessful,
            $"{m.DomainNamespace} violated Domain purity: {ModuleDescriptorCatalog.Describe(result)}");
    }

    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void Database_ShouldNotDependOn_FeaturesOrHttp(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        TestResult result = ModuleDescriptorCatalog.TypesIn(m.DatabaseNamespace)
            .Should()
            .NotHaveDependencyOnAny(m.FeaturesNamespace, "ModularMonolith.Common.Web", "Microsoft.AspNetCore")
            .GetResult();

        Assert.True(
            result.IsSuccessful,
            $"{m.DatabaseNamespace} must not know about use cases or HTTP: {ModuleDescriptorCatalog.Describe(result)}");
    }
}

public sealed class CodingConventionsAndDddTests
{
    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void DomainEntities_ShouldBeSealed_AndHavePrivateParameterlessConstructor(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        Type[] entityTypes = ModuleDescriptorCatalog.TypesIn(m.DomainNamespace)
            .And()
            .Inherit(typeof(Entity))
            .And()
            .AreNotAbstract()
            .GetTypes()
            .ToArray();

        Assert.NotEmpty(entityTypes);

        foreach (Type entityType in entityTypes)
        {
            Assert.True(entityType.IsSealed, $"Entity '{entityType.FullName}' must be sealed.");

            ConstructorInfo[] constructors = entityType.GetConstructors(BindingFlags.NonPublic | BindingFlags.Instance);

            bool hasPrivateParameterless = constructors.Any(c => c.IsPrivate && c.GetParameters().Length == 0);
            Assert.True(
                hasPrivateParameterless,
                $"Entity '{entityType.FullName}' must define a private parameterless constructor for EF Core hydration.");
        }
    }

    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void DomainEvents_And_IntegrationEvents_ShouldBeSealedAndFollowNamingConvention(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        TestResult domainEventResult = ModuleDescriptorCatalog.TypesIn(m.RootNamespace)
            .And()
            .ImplementInterface(typeof(IDomainEvent))
            .And()
            .AreNotAbstract()
            .Should()
            .BeSealed()
            .And()
            .HaveNameEndingWith("DomainEvent", StringComparison.Ordinal)
            .And()
            .ResideInNamespace(m.DomainNamespace)
            .GetResult();

        Assert.True(
            domainEventResult.IsSuccessful,
            $"DomainEvent convention failed in {moduleName}: {ModuleDescriptorCatalog.Describe(domainEventResult)}");

        TestResult integrationEventResult = ModuleDescriptorCatalog.TypesIn(m.RootNamespace)
            .And()
            .ImplementInterface(typeof(IIntegrationEvent))
            .And()
            .AreNotAbstract()
            .Should()
            .BeSealed()
            .And()
            .HaveNameEndingWith("IntegrationEvent", StringComparison.Ordinal)
            .And()
            .ResideInNamespace(m.ContractsNamespace)
            .GetResult();

        Assert.True(
            integrationEventResult.IsSuccessful,
            $"IntegrationEvent convention failed in {moduleName}: {ModuleDescriptorCatalog.Describe(integrationEventResult)}");
    }

    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void Handlers_And_Validators_ShouldBeInternalAndSealed(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        TestResult handlers = ModuleDescriptorCatalog.TypesIn(m.FeaturesNamespace)
            .And()
            .HaveNameEndingWith("Handler", StringComparison.Ordinal)
            .Or()
            .HaveNameEndingWith("Validator", StringComparison.Ordinal)
            .Should()
            .BeSealed()
            .And()
            .NotBePublic()
            .GetResult();

        Assert.True(
            handlers.IsSuccessful,
            $"Handlers and validators must be internal sealed in {moduleName}: {ModuleDescriptorCatalog.Describe(handlers)}");
    }

    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void Endpoints_ShouldBeInternalStaticClasses_InFeatures(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        Type[] endpoints = ModuleDescriptorCatalog.TypesIn(m.RootNamespace)
            .And()
            .HaveNameEndingWith("Endpoint", StringComparison.Ordinal)
            .GetTypes()
            .Where(t => !t.IsNested)
            .ToArray();

        Assert.NotEmpty(endpoints);

        foreach (Type endpoint in endpoints)
        {
            Assert.True(
                endpoint is { IsAbstract: true, IsSealed: true, IsPublic: false },
                $"Endpoint '{endpoint.FullName}' must be an internal static class.");
            Assert.StartsWith(m.FeaturesNamespace, endpoint.Namespace, StringComparison.Ordinal);
            Assert.NotNull(endpoint.GetMethod("MapEndpoint", BindingFlags.Public | BindingFlags.Static));
        }
    }

    [Theory]
    [MemberData(nameof(ModuleIsolationTests.ModuleNames), MemberType = typeof(ModuleIsolationTests))]
    public void Interfaces_ShouldOnlyBeDeclared_InContracts(string moduleName)
    {
        ModuleDescriptorCatalog.ModuleDescriptor m = ModuleDescriptorCatalog.Get(moduleName);

        string[] misplaced = ModuleDescriptorCatalog.ApiAssembly.GetTypes()
            .Where(t => t.IsInterface &&
                        t.Namespace is not null &&
                        (t.Namespace == m.RootNamespace || t.Namespace.StartsWith(m.RootNamespace + ".", StringComparison.Ordinal)) &&
                        !t.Namespace.StartsWith(m.ContractsNamespace, StringComparison.Ordinal))
            .Select(t => t.FullName!)
            .ToArray();

        Assert.True(
            misplaced.Length == 0,
            $"Use concrete classes inside {moduleName}; interfaces belong only in Contracts: {string.Join(", ", misplaced)}");
    }

    /// <summary>
    /// Common may only declare interfaces that are real seams: implemented by modules or test code
    /// (handlers, events, permissions) or by more than one class in Common itself (the event bus transports).
    /// </summary>
    [Fact]
    public void CommonInterfaces_ShouldBeSeams_NotSingleImplementationAbstractions()
    {
        Assembly common = typeof(IEventBus).Assembly;
        Type[] concrete = common.GetTypes().Where(t => t is { IsClass: true, IsAbstract: false }).ToArray();

        string[] speculative = common.GetTypes()
            .Where(t => t.IsInterface && t.IsPublic)
            .Where(i =>
            {
                int implementationsInCommon = concrete.Count(c => c.GetInterfaces().Any(ci =>
                    ci == i || (ci.IsGenericType && i.IsGenericTypeDefinition && ci.GetGenericTypeDefinition() == i)));
                bool implementedByModules = ModuleDescriptorCatalog.ApiAssembly.GetTypes().Any(t =>
                    t.IsClass && t.GetInterfaces().Any(ti =>
                        ti == i || (ti.IsGenericType && i.IsGenericTypeDefinition && ti.GetGenericTypeDefinition() == i)));
                return implementationsInCommon < 2 && !implementedByModules;
            })
            .Select(i => i.FullName!)
            .ToArray();

        Assert.True(
            speculative.Length == 0,
            $"Common interfaces need a second implementation or a module implementation: {string.Join(", ", speculative)}");
    }
}
