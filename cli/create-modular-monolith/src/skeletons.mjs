import {
  COMMERCE_MODULES,
  COMMERCE_PERMISSION_RE,
  COMMERCE_RBAC_RE,
  COMMERCE_ROLE_RE,
  commerceReferences,
  createEditor,
  dropCommerceImports,
  dropEmptyPythonClasses,
  dropUnusedGoImports,
  dropUnusedPythonImports,
  dropUnusedTsImports,
} from "./skeleton-edits.mjs";

export { SkeletonRewriteError } from "./skeleton-edits.mjs";

// Skeleton mode keeps the Users module, the shared kernel and the guardrails, and removes the four
// commerce modules together with their roles (CatalogManager, WarehouseOperator), permissions
// (catalog:*, inventory:*, orders:*, shipments:*), demo personas and tests. Every edit is checked:
// if the template changes so that an edit no longer matches, scaffolding fails loudly.

const PASCAL = ["Catalog", "Inventory", "Orders", "Shipments"];
const MOD_ALT = COMMERCE_MODULES.join("|");
const PASCAL_ALT = PASCAL.join("|");

const isCommercePersona = (block) => COMMERCE_ROLE_RE.test(block);

/**
 * Every runtime applies the same generated users schema (scripts/SyncRuntimeSchemas.cs); the skeleton keeps
 * only the Admin and Customer roles and the users/system permissions in its seed rows.
 */
function dropCommerceSeedRows(e, rel) {
  e.edit(rel, (s) =>
    s.dropLines(new RegExp(`^\\s+\\('[^\n]*(?:${COMMERCE_RBAC_RE.source})`), "commerce RBAC seed rows", 20)
      .tidy(noTrailingCommaBefore("ON CONFLICT")),
  );
}
const noTrailingCommaBefore = (closer) => (t) => t.replace(new RegExp(`,(\\s*\\n\\s*${closer})`, "g"), "$1");

export function applySkeletonMode(targetDir, runtime) {
  const editor = createEditor(targetDir);
  switch (runtime) {
    case "dotnet":
      return applyDotnetSkeleton(editor);
    case "rust":
      return applyRustSkeleton(editor);
    case "go":
      return applyGoSkeleton(editor);
    case "typescript":
      return applyTypeScriptSkeleton(editor);
    case "python":
      return applyPythonSkeleton(editor);
    case "java":
      return applyJavaSkeleton(editor);
    default:
      throw new Error(`Unsupported skeleton runtime: ${runtime}`);
  }
}

/** Removes test blocks that use a commerce module, then the commerce imports themselves. */
function pruneCommerceTests(source, startRe, { python = false } = {}) {
  const refs = commerceReferences(source.text);
  source.dropBlocks(startRe, { when: refs.mentions, python, what: "a test that uses a commerce module", min: 0 });
  dropCommerceImports(source);
  return source;
}

// ---------------------------------------------------------------------------------------------- .NET

function applyDotnetSkeleton(e) {
  for (const mod of PASCAL) e.remove(`src/Api/Modules/${mod}`);
  e.remove("tests/ModularMonolith.IntegrationTests");
  for (const file of ["CatalogDomainTests.cs", "InventoryDomainTests.cs", "OrdersAndShipmentsDomainTests.cs"]) {
    e.remove(`tests/ModularMonolith.UnitTests/Domain/${file}`);
  }

  e.write(
    "ModularMonolith.slnx",
    `<Solution>
  <Folder Name="/src/">
    <Project Path="src/Api/ModularMonolith.Api.csproj" />
    <Project Path="src/Common/ModularMonolith.Common/ModularMonolith.Common.csproj" />
  </Folder>
  <Folder Name="/Tests/">
    <Project Path="tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj" />
    <Project Path="tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj" />
  </Folder>
</Solution>
`,
  );

  e.edit("src/Api/Program.cs", (s) =>
    s.dropLines(new RegExp(`Modules\\.(?:${PASCAL_ALT})\\b|\\.Add(?:${PASCAL_ALT})Module\\(|\\.Map(?:${PASCAL_ALT})Endpoints\\(`), "commerce module wiring", 12),
  );

  e.edit("src/Api/Extensions/SystemAndMigrationExtensions.cs", (s) =>
    s
      .dropLines(new RegExp(`^using ModularMonolith\\.Modules\\.(?:${PASCAL_ALT})`), "commerce usings")
      .replace(/\n\s*services\.EnableDemoOpeningStock\(\);/, "", "the demo opening stock")
      .replace(/\n\s*await services\.SeedDemoCatalogAsync\(logger\);/, "", "the demo catalog seed")
      .replace(/\n\s*ILogger logger = services\.GetRequiredService<ILoggerFactory>\(\)\.CreateLogger\("ModularMonolith\.DemoSeed"\);/, "", "the demo seed logger")
      .dropBlocks(/^\s*new\($/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 }),
  );

  e.edit("tests/ModularMonolith.ArchitectureTests/ArchitectureAndBoundaryTests.cs", (s) =>
    s
      .dropLines(new RegExp(`^using ModularMonolith\\.Modules\\.(?:${PASCAL_ALT})`), "commerce usings", 0)
      .replace(
        /public static readonly ModuleDescriptor\[\] All =\s*\[[\s\S]*?\];/,
        `public static readonly ModuleDescriptor[] All =
    [
        new("Users", ModularMonolith.Modules.Users.Database.Schemas.Users)
    ];`,
        "the module descriptor list",
      ),
  );

  e.edit("tests/ModularMonolith.ArchitectureTests/ArchitectureAndBoundaryTests.cs", (s) =>
    s.replace(
      "return implementationsInCommon < 2 && !implementedByModules;",
      `// Skeleton: no module subscribes to integration events yet, so the subscriber seam has no implementation.
                bool subscriberSeam = i.Name.StartsWith("IIntegrationEventHandler", StringComparison.Ordinal);
                return implementationsInCommon < 2 && !implementedByModules && !subscriberSeam;`,
    ),
  );

  e.edit("tests/ModularMonolith.ArchitectureTests/SchemaPerModuleTests.cs", (s) =>
    s
      .dropLines(new RegExp(`^using ModularMonolith\\.Modules\\.(?:${PASCAL_ALT})`), "commerce usings")
      .dropLines(new RegExp(`BuildContext<(?:${PASCAL_ALT})DbContext>`), "commerce DbContexts", 4)
      .tidy((t) => t.replace(/,(\s*\n\s*\];)/, "$1")),
  );

  const invariants = e.edit("tests/ModularMonolith.UnitTests/Domain/DomainInvariantsTests.cs", (s) => pruneDotnetTests(s));
  if (!/\[(?:Fact|Theory)\]/.test(invariants)) e.remove("tests/ModularMonolith.UnitTests/Domain/DomainInvariantsTests.cs");

  // Commerce RBAC: domain constants, EF model seed data, migrations and the model snapshot.
  e.edit("src/Api/Modules/Users/Domain/Users/Role.cs", (s) => s.dropLines(COMMERCE_ROLE_RE, "commerce roles", 4));
  e.edit("src/Api/Modules/Users/Domain/Users/Permission.cs", (s) =>
    s.dropLines(COMMERCE_PERMISSION_RE, "commerce permissions", 9).tidy((t) => t.replace(/\n{3,}/g, "\n\n")),
  );
  e.edit("src/Api/Modules/Users/Database/PermissionConfiguration.cs", (s) =>
    s.dropLines(COMMERCE_PERMISSION_RE, "commerce permission seed", 9),
  );
  e.edit("src/Api/Modules/Users/Database/RoleConfiguration.cs", (s) =>
    s
      // Give the closing parenthesis of the last grant its own line before dropping commerce grants.
      .replace(/(Grant\([^\n]*\))\);/, "$1\n                    );", "the last role grant")
      .dropLines(COMMERCE_RBAC_RE, "commerce role grants", 10)
      .tidy(noTrailingCommaBefore("\\);"))
      .tidy((t) => t.replace(/\)\n\s*\);/, "));")),
  );
  const migrations = "src/Api/Modules/Users/Database/Migrations";
  for (const migration of e.list(migrations).filter((f) => f.endsWith(".cs"))) {
    e.edit(`${migrations}/${migration}`, (s) =>
      s
        .dropBlocks(/^\s*new$/, { when: (b) => COMMERCE_RBAC_RE.test(b), what: "commerce seed rows", min: 0 })
        .dropLines(COMMERCE_RBAC_RE, "commerce seed rows", 0)
        .tidy(noTrailingCommaBefore("\\);")),
    );
  }
  e.edit("tests/ModularMonolith.UnitTests/Domain/UsersDomainTests.cs", (s) =>
    s
      .dropLines(/Role\.FromName\("(?:CatalogManager|WarehouseOperator)"\)/, "commerce role lookups")
      .replace(/Role\.(?:CatalogManager|WarehouseOperator)\b/g, "Role.Admin", "commerce roles"),
  );
}

function pruneDotnetTests(source) {
  const commerceTypes = /\b(?:Product|Category|StockItem|StockReservation|PurchaseOrder|Order|OrderStatus|Shipment|ShipmentStatus|Catalog|Inventory|Orders|Shipments)\b/;
  source.dropBlocks(/^\s*public (?:async Task|void) \w+\(\)$/, {
    when: (b) => commerceTypes.test(b),
    what: "a commerce domain test",
    min: 0,
  });
  source.tidy((t) => t.replace(new RegExp(`^using ModularMonolith\\.Modules\\.(?:${PASCAL_ALT})[^\\n]*\\n`, "gm"), ""));
  return source;
}

// ---------------------------------------------------------------------------------------------- Rust

function applyRustSkeleton(e) {
  for (const mod of COMMERCE_MODULES) e.remove(`crates/modules/src/${mod}`);
  e.remove("crates/modular-monolith-api/tests");

  e.edit("crates/modules/src/lib.rs", (s) => s.dropLines(new RegExp(`^pub mod (?:${MOD_ALT});`), "commerce modules", 4));
  e.edit("crates/architecture-tests/src/lib.rs", (s) =>
    s.replace(
      'const MODULES: &[&str] = &["users", "catalog", "inventory", "orders", "shipments"];',
      'const MODULES: &[&str] = &["users"];',
    ),
  );

  e.edit("crates/modular-monolith-api/src/lib.rs", (s) =>
    s
      .dropLines(new RegExp(`^use modular_monolith_modules::(?:${MOD_ALT})::`), "commerce imports", 8)
      .dropLines(new RegExp(`migrate_(?:${MOD_ALT})_schema\\(`), "commerce migrations", 4)
      .dropLines(new RegExp(`pub (?:${MOD_ALT}): Arc<`), "commerce app fields", 4)
      .dropBlocks(new RegExp(`^\\s*let (?:${MOD_ALT}) = \\w+Module::new\\(`), { what: "commerce module construction", min: 4 })
      .dropLines(new RegExp(`^\\s*(?:${MOD_ALT})\\.outbox\\(\\),$`), "commerce outboxes", 4)
      .dropLines(new RegExp(`(?:${PASCAL_ALT})Module::schema_descriptor\\(\\),`), "commerce schema descriptors", 4)
      .replace(/(\.merge\(users\.router\(\)\))(?:\s*\.merge\((?:catalog|inventory|orders|shipments)\.router\(\)\))+;/, "$1;", "commerce routers")
      .dropLines(new RegExp(`^\\s+(?:${MOD_ALT}),$`), "commerce app fields", 4)
      .dropLines(/^\s*inventory\.enable_demo_opening_stock\(\);$/, "the demo opening stock")
      .replace("seed_demo_workspace(&users, &catalog, ", "seed_demo_workspace(&users, "),
  );
  e.edit("crates/modular-monolith-api/src/seed.rs", (s) =>
    s
      .dropLines(/^use modular_monolith_modules::catalog::/, "the catalog import")
      .dropLines(/^\s*catalog: &CatalogModule,$|^\s*catalog\.seed_demo_catalog\(\)\.await;$/, "the catalog seed", 2)
      .dropBlocks(/^\s*DemoPersonaDescriptor \{$/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 }),
  );
  e.edit("crates/modular-monolith-api/src/system.rs", (s) =>
    s.replace('let schemas = ["users", "catalog", "inventory", "orders", "shipments"];', 'let schemas = ["users"];'),
  );

  e.edit("crates/modules/src/users/domain/users/role.rs", (s) => s.dropLines(COMMERCE_ROLE_RE, "commerce roles", 6));
  e.edit("crates/modules/src/users/domain/users/permissions.rs", (s) => s.dropLines(COMMERCE_PERMISSION_RE, "commerce permissions", 9));
  e.edit("crates/modules/src/users/domain/users/user.rs", (s) =>
    s
      .dropLines(/\(Role::(?:CatalogManager|WarehouseOperator), "/, "commerce role names", 2)
      .replace(/Role::(?:CatalogManager|WarehouseOperator)\b/g, "Role::Admin", "commerce roles"),
  );
  dropCommerceSeedRows(e, "crates/modules/src/users/database/schema.sql");
}

// ------------------------------------------------------------------------------------------------ Go

function applyGoSkeleton(e) {
  for (const mod of COMMERCE_MODULES) e.remove(`internal/modules/${mod}`);
  // The API-level suites drive the commerce endpoints end to end.
  for (const suite of ["integration_test.go", "fault_test.go", "edge_cases_test.go", "hardening_test.go"]) {
    e.remove(`cmd/modular-monolith-api/${suite}`);
  }

  e.edit("tests/architecture/architecture_test.go", (s) =>
    s.replace(
      'var allModules = []string{"users", "catalog", "inventory", "orders", "shipments"}',
      'var allModules = []string{"users"}',
    ),
  );
  e.edit("tests/unit/domain_invariants_test.go", (s) =>
    pruneCommerceTests(s, /^func Test\w*\(t \*testing\.T\) \{$/)
      .replace('"Admin", "CatalogManager", "WarehouseOperator", "Customer"', '"Admin", "Customer"')
      .tidy((t) => dropUnusedGoImports(new (s.constructor)(t, s.rel)).text)
      .tidy((t) => t.replace(/\busersdomain\.Role(?:CatalogManager|WarehouseOperator)\b/g, "usersdomain.RoleAdmin")),
  );

  e.edit("cmd/modular-monolith-api/main.go", (s) =>
    s
      .replace("seedDemoWorkspace(ctx, usersMod, catMod, diagnostics)", "seedDemoWorkspace(ctx, usersMod, diagnostics)")
      .dropLines(new RegExp(`internal/modules/(?:${MOD_ALT})"`), "commerce imports", 4)
      .dropBlocks(/^\s*\{$/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 })
      .dropBlocks(new RegExp(`^\\s*if err := (?:${MOD_ALT}|catMod)(?:\\.\\w+)+\\(ctx(?:, pool)?\\); err != nil \\{$`), {
        what: "commerce migrations and seeding",
        min: 6,
      })
      .dropLines(/\b(?:catMod|invMod|ordMod|shpMod)\b(?! \*catalog)/, "commerce module wiring", 8)
      .dropLines(/^\s*catMod \*catalog\.Module,$/, "the catalog seed parameter")
      .dropLines(new RegExp(`^\\t(?:${PASCAL_ALT})\\s+\\*(?:${MOD_ALT})\\.Module$`), "commerce app fields", 4)
      .dropLines(new RegExp(`ModuleName: "(?:${PASCAL_ALT})"`), "commerce schema descriptors", 4)
      .replace(
        "schemas := []string{users.SchemaName, catalog.SchemaName, inventory.SchemaName, orders.SchemaName, shipments.SchemaName}",
        "schemas := []string{users.SchemaName}",
      ),
  );

  e.edit("internal/modules/users/domain/role.go", (s) => s.dropLines(COMMERCE_ROLE_RE, "commerce roles", 2));
  e.edit("internal/modules/users/domain/permission.go", (s) => s.dropLines(COMMERCE_PERMISSION_RE, "commerce permissions", 9));
  dropCommerceSeedRows(e, "internal/modules/users/database/schema.sql");
}

// ---------------------------------------------------------------------------------------- TypeScript

function applyTypeScriptSkeleton(e) {
  for (const mod of COMMERCE_MODULES) e.remove(`src/modules/${mod}`);
  e.remove("tests/integration.test.ts");
  e.edit("package.json", (s) => s.replace(" tests/integration.test.ts", ""));

  e.edit("src/api/system.ts", (s) =>
    s
      .replace(
        'const READINESS_SCHEMAS = ["users", "catalog", "inventory", "orders", "shipments"] as const;',
        'const READINESS_SCHEMAS = ["users"] as const;',
      )
      .dropBlocks(/^\s*\{$/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 }),
  );

  e.edit("src/api/app.ts", (s) =>
    s
      .dropLines(new RegExp(`from "\\.\\./modules/(?:${MOD_ALT})/index\\.js";$`), "commerce imports", 4)
      .replace("const { bus: eventBus, subscriptions, diagnostics } =", "const { bus: eventBus, diagnostics } =")
      .dropBlocks(new RegExp(`^\\s*const (?:${MOD_ALT})Module = register`), { what: "commerce module registration", min: 4 })
      .dropLines(new RegExp(`^\\s*(?:${MOD_ALT})Module\\.outboxProcessor,$`), "commerce outbox processors", 4)
      .dropLines(new RegExp(`await migrate(?:${PASCAL_ALT})Module\\(pool\\);`), "commerce migrations", 4)
      .dropLines(new RegExp(`app\\.route\\("/", (?:${MOD_ALT})Module\\.router\\);`), "commerce routers", 4)
      .dropLines(/^\s*inventoryModule\.enableDemoOpeningStock\(\);$/, "the demo opening stock")
      .dropLines(/^\s*catalogModule(?:: CatalogModuleRegistration;|,)$/, "the catalog seed parameter", 2)
      .dropBlocks(/^\s*const existingCats = /, { what: "the demo catalog lookup" })
      .dropBlocks(/^\s*if \(!existingCats\./, { what: "the demo catalog seed" }),
  );

  e.edit("tests/architecture.test.ts", (s) =>
    s
      .dropLines(new RegExp(`from "\\.\\./src/modules/(?:${MOD_ALT})/`), "commerce schema imports", 4)
      .dropLines(new RegExp(`folder: "(?:${MOD_ALT})"`), "commerce module descriptors", 4)
      .dropBlocks(/^\s*assert\.ok\($/, {
        when: (b) => b.includes("catalog-public-api.ts"),
        what: "the catalog public API assertion",
      })
      .replace(/all 5 /g, "all ", "'all 5' test names")
      .replace("contractFiles.length >= 6", "contractFiles.length >= MODULES.length")
      .replace("assert.equal(seen.size, 5)", "assert.equal(seen.size, MODULES.length)"),
  );

  e.edit("tests/unit.test.ts", (s) =>
    dropUnusedTsImports(
      pruneCommerceTests(s, /^\s*(?:it|describe)\(/).dropLines(/CatalogManager|WarehouseOperator/, "commerce role assertions", 0),
    ),
  );

  e.edit("src/modules/users/domain/users/role.ts", (s) =>
    s
      .replace('"Admin" | "CatalogManager" | "WarehouseOperator" | "Customer"', '"Admin" | "Customer"')
      .dropLines(COMMERCE_ROLE_RE, "commerce roles", 6),
  );
  dropCommerceSeedRows(e, "src/modules/users/database/schema-sql.ts");
}

// -------------------------------------------------------------------------------------------- Python

function applyPythonSkeleton(e) {
  for (const mod of COMMERCE_MODULES) e.remove(`modular_monolith/modules/${mod}`);
  e.remove("tests/test_integration.py");

  e.edit("tests/test_architecture.py", (s) =>
    s.replace(
      'EXPECTED_MODULES: tuple[str, ...] = ("users", "catalog", "inventory", "orders", "shipments")',
      'EXPECTED_MODULES: tuple[str, ...] = ("users",)',
    ),
  );
  e.edit("tests/test_unit.py", (s) =>
    dropUnusedPythonImports(dropEmptyPythonClasses(
      pruneCommerceTests(s, /^ {4}(?:async )?def test_\w+\(/, { python: true }).dropLines(
        /CatalogManager|WarehouseOperator/,
        "commerce role assertions",
        0,
      ),
    )),
  );

  e.edit("modular_monolith/api/main.py", (s) =>
    s
      .replace(
        /from modular_monolith\.modules\.catalog import \([\s\S]*?\)\n(?:from modular_monolith\.modules\.(?:inventory|orders|shipments) import [^\n]+\n)+/,
        "",
        "commerce imports",
      )
      .replace(
        'REQUIRED_SCHEMAS: tuple[str, ...] = ("users", "catalog", "inventory", "orders", "shipments")',
        'REQUIRED_SCHEMAS: tuple[str, ...] = ("users",)',
      )
      .dropBlocks(/^\s*DemoPersonaDescriptor\($/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 })
      .replace(
        "async def _seed_demo_workspace(users: UsersModule, catalog_app: CatalogModule) -> None:",
        "async def _seed_demo_workspace(users: UsersModule) -> None:",
      )
      .replace(/\n\n {4}existing_cats = await catalog_app\.get_categories\(\)[\s\S]*?(?=\n\n\nasync def _wait_for_seed_drain)/, "", "the demo catalog seed")
      .dropBlocks(new RegExp(`^\\s*(?:${MOD_ALT}) = build_(?:${MOD_ALT})_module\\(`), { what: "commerce module construction", min: 4 })
      .replace(
        "module_dbs: list[ModuleDatabase] = [users.db, catalog.db, inventory.db, orders.db, shipments.db]",
        "module_dbs: list[ModuleDatabase] = [users.db]",
      )
      .replace(/\(users, catalog, inventory, orders, shipments\)/g, "(users,)", "the module tuples")
      .dropLines(new RegExp(`await apply_(?:${MOD_ALT})_migrations\\(pool\\)`), "commerce migrations", 4)
      .dropLines(/^\s*inventory\.enable_demo_opening_stock\(\)$/, "the demo opening stock")
      .replace("await _seed_demo_workspace(users, catalog)", "await _seed_demo_workspace(users)")
      .replace(
        "event_bus, subscriptions, diagnostics = bus_runtime.bus, bus_runtime.subscriptions, bus_runtime.diagnostics",
        "event_bus, diagnostics = bus_runtime.bus, bus_runtime.diagnostics",
      )
      .tidy((t) => dropUnusedPythonImports(new (s.constructor)(t, s.rel)).text),
  );

  e.edit("modular_monolith/modules/users/domain/users/role.py", (s) => s.dropLines(COMMERCE_ROLE_RE, "commerce roles", 2));
  dropCommerceSeedRows(e, "modular_monolith/modules/users/database/schema.sql");
}

// ---------------------------------------------------------------------------------------------- Java

function applyJavaSkeleton(e) {
  const main = "src/main/java/io/modularmonolith";
  const test = "src/test/java/io/modularmonolith";
  for (const mod of COMMERCE_MODULES) e.remove(`${main}/modules/${mod}`);
  e.remove(`${test}/integration`);
  e.remove(`${test}/unit/DomainAndFacadeUnitTests.java`);
  e.remove(`${test}/unit/CommerceHardeningUnitTests.java`);

  e.edit(`${main}/api/ModularMonolithApplication.java`, (s) =>
    s
      .dropLines(new RegExp(`modules\\.(?:${MOD_ALT})\\b|\\b(?:${PASCAL_ALT})ModuleConfiguration\\.class`), "commerce configuration", 12)
      .tidy((t) => t.replace(/,(\s*\n\s*[}\)])/g, "$1")),
  );
  e.edit(`${main}/api/SystemEndpoints.java`, (s) =>
    s.replace(
      'List.of("users", "catalog", "inventory", "orders", "shipments")',
      'List.of("users")',
    ),
  );
  e.edit(`${main}/api/DemoPersonasCatalog.java`, (s) =>
    s.dropBlocks(/^\s*new DemoPersona\($/, { when: isCommercePersona, what: "the commerce demo personas", min: 2 }),
  );
  e.edit(`${main}/api/WorkspaceBootstrap.java`, (s) =>
    s
      .replace(
        'List.of("users", "catalog", "inventory", "orders", "shipments")',
        'List.of("users")',
      )
      .replace(
        /,\n\s*CatalogModule catalogFacade,\n\s*InventoryModule inventoryFacade\) \{/,
        ") {",
        "the catalog and inventory constructor parameters",
      )
      .dropLines(
        /modules\.(?:catalog\.CatalogModule|inventory\.InventoryModule);|(?:CatalogModule catalog|InventoryModule inventory)Facade;|this\.(?:catalog|inventory)Facade = (?:catalog|inventory)Facade;|catalogFacade\.seedDemoCatalog\(\);|inventoryFacade\.enableDemoOpeningStock\(\);/,
        "the demo catalog and opening stock seed",
        8,
      )
      .replace(
        `(SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL) + "
                + "(SELECT COUNT(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL)"`,
        `(SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL)"`,
      ),
  );

  e.edit(`${test}/architecture/ArchitectureAndSchemaTests.java`, (s) =>
    s
      .replace(
        /private static final Map<String, String> MODULE_SCHEMAS = Map\.of\([\s\S]*?\);/,
        'private static final Map<String, String> MODULE_SCHEMAS = Map.of("users", "users");',
        "the module schema map",
      )
      .replace(
        /@ValueSource\(strings = \{"users", "catalog", "inventory", "orders", "shipments"\}\)/g,
        '@ValueSource(strings = {"users"})',
        "the per-module test sources",
      ),
  );
  e.edit(`${test}/unit/DomainAndEventBusTests.java`, (s) =>
    pruneCommerceTests(s, /^ {4}void \w+\(\)(?: throws [\w, ]+)? \{$/),
  );

  const users = `${main}/modules/users`;
  e.edit(`${users}/domain/users/Role.java`, (s) => s.dropLines(COMMERCE_ROLE_RE, "commerce roles", 2));
  for (const mod of COMMERCE_MODULES) e.remove(`src/main/resources/db/${mod}.sql`);
  dropCommerceSeedRows(e, "src/main/resources/db/users.sql");
}
