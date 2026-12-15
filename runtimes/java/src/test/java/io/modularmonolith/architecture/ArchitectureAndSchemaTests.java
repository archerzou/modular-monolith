package io.modularmonolith.architecture;

import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.library.dependencies.SlicesRuleDefinition;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ArchitectureAndSchemaTests {
    private static final Map<String, String> MODULE_SCHEMAS = Map.of(
            "users", "users",
            "catalog", "catalog",
            "inventory", "inventory",
            "orders", "orders",
            "shipments", "shipments");

    private static final Pattern STRING_LITERAL_PATTERN =
            Pattern.compile("\"(?:\\\\.|[^\"\\\\\\r\\n])*\"");

    private static final Pattern TEXT_BLOCK_PATTERN =
            Pattern.compile("\"\"\"[ \\t\\f]*\\R(.*?)\"\"\"", Pattern.DOTALL);

    /**
     * Tables the host (composition root) may name in SQL: catalog views for the startup and readiness checks, and
     * the module outboxes it waits on after seeding. Anything else in {@code api/} fails the scan.
     */
    private static final Set<String> HOST_SQL_TABLES = Set.of(
            "information_schema.tables",
            "information_schema.schemata",
            "users.outbox_messages",
            "catalog.outbox_messages");

    // JOIN LATERAL (subquery) names no table, as in the Rust guardrail; the subquery's own FROM is still scanned.
    private static final Pattern SQL_TABLE_CLAUSE_PATTERN = Pattern.compile(
            "(?i)\\b(?:FROM|JOIN|INTO|(?<!FOR\\s)(?<!DO\\s)UPDATE)\\s+(?!LATERAL\\s*\\()(?:(?<schema>[a-zA-Z_][a-zA-Z0-9_]*)\\.)?(?<table>[a-zA-Z_][a-zA-Z0-9_]*)\\b");

    private static JavaClasses importedClasses;

    @BeforeAll
    static void importProductionClasses() {
        importedClasses = new ClassFileImporter()
                .withImportOption(ImportOption.Predefined.DO_NOT_INCLUDE_TESTS)
                .importPackages("io.modularmonolith");
        assertFalse(importedClasses.isEmpty(), "Expected io.modularmonolith production classes to be imported.");
    }

    @ParameterizedTest
    @ValueSource(strings = {"users", "catalog", "inventory", "orders", "shipments"})
    void moduleShouldOnlyDependOnOtherModulesContracts(String module) {
        List<String> forbidden = new ArrayList<>();
        for (String other : MODULE_SCHEMAS.keySet()) {
            if (other.equals(module)) {
                continue;
            }
            forbidden.add("io.modularmonolith.modules." + other);
            forbidden.add("io.modularmonolith.modules." + other + ".domain..");
            forbidden.add("io.modularmonolith.modules." + other + ".features..");
            forbidden.add("io.modularmonolith.modules." + other + ".database..");
        }

        if (forbidden.isEmpty()) {
            return;
        }

        noClasses()
                .that().resideInAPackage("io.modularmonolith.modules." + module + "..")
                .should().dependOnClassesThat().resideInAnyPackage(forbidden.toArray(String[]::new))
                .check(importedClasses);
    }

    @ParameterizedTest
    @ValueSource(strings = {"users", "catalog", "inventory", "orders", "shipments"})
    void moduleHasOnlyRootContractsDomainFeaturesAndDatabasePackages(String module) throws IOException {
        Path moduleDir = Path.of("src", "main", "java", "io", "modularmonolith", "modules", module);
        List<String> allowed = List.of("contracts", "domain", "features", "database");
        for (String folder : allowed) {
            assertTrue(Files.isDirectory(moduleDir.resolve(folder)), "Missing " + folder + "/ in module " + module);
        }
        try (Stream<Path> children = Files.list(moduleDir)) {
            List<String> unexpected = children
                    .filter(Files::isDirectory)
                    .map(p -> p.getFileName().toString())
                    .filter(name -> !allowed.contains(name))
                    .toList();
            assertTrue(unexpected.isEmpty(), "Unexpected packages in module " + module + ": " + unexpected);
        }
    }

    @Test
    void hostOnlyUsesModuleRootsAndContracts() {
        noClasses()
                .that().resideInAPackage("io.modularmonolith.api..")
                .should().dependOnClassesThat().resideInAnyPackage(
                        "io.modularmonolith.modules..domain..",
                        "io.modularmonolith.modules..features..",
                        "io.modularmonolith.modules..database..")
                .check(importedClasses);
        noClasses()
                .that().resideInAPackage("io.modularmonolith.common..")
                .should().dependOnClassesThat().resideInAnyPackage("io.modularmonolith.modules..", "io.modularmonolith.api..")
                .check(importedClasses);
    }

    @Test
    void contractsShouldNeverDependOnModuleInternals() {
        noClasses()
                .that().resideInAPackage("io.modularmonolith.modules..contracts..")
                .should().dependOnClassesThat().resideInAnyPackage(
                        "io.modularmonolith.modules.*",
                        "io.modularmonolith.modules..domain..",
                        "io.modularmonolith.modules..features..",
                        "io.modularmonolith.modules..database..",
                        "org.springframework..",
                        "java.sql..",
                        "javax.sql..")
                .check(importedClasses);
    }

    @Test
    void domainShouldBePureJavaWithZeroFrameworkOrSqlDependencies() {
        noClasses()
                .that().resideInAnyPackage("io.modularmonolith.common.domain..", "io.modularmonolith.modules..domain..")
                .should().dependOnClassesThat().resideInAnyPackage(
                        "io.modularmonolith.common.auth..",
                        "io.modularmonolith.common.eventbus..",
                        "io.modularmonolith.common.outbox..",
                        "io.modularmonolith.common.inbox..",
                        "io.modularmonolith.common.telemetry..",
                        "io.modularmonolith.common.web..",
                        "io.modularmonolith.modules.*",
                        "io.modularmonolith.modules..features..",
                        "io.modularmonolith.modules..database..",
                        "io.modularmonolith.modules..contracts..",
                        "org.springframework..",
                        "jakarta..",
                        "java.sql..",
                        "javax.sql..")
                .check(importedClasses);
    }

    @Test
    void featuresShouldNotDependOnModuleRootsHostOrSqlDrivers() {
        noClasses()
                .that().resideInAPackage("io.modularmonolith.modules..features..")
                .should().dependOnClassesThat().resideInAnyPackage(
                        "io.modularmonolith.modules.*",
                        "io.modularmonolith.api..",
                        "org.springframework.jdbc..",
                        "java.sql..",
                        "javax.sql..")
                .check(importedClasses);
    }

    @Test
    void databaseShouldNotDependOnFeaturesModuleRootsHttpOrHost() {
        noClasses()
                .that().resideInAPackage("io.modularmonolith.modules..database..")
                .should().dependOnClassesThat().resideInAnyPackage(
                        "io.modularmonolith.modules.*",
                        "io.modularmonolith.modules..features..",
                        "io.modularmonolith.api..",
                        "io.modularmonolith.common.web..",
                        "org.springframework.web..",
                        "jakarta.servlet..")
                .check(importedClasses);
    }

    @Test
    void featuresAndDatabaseDeclareNoServiceInterfaces() {
        noClasses()
                .that().resideInAnyPackage("io.modularmonolith.modules..features..", "io.modularmonolith.modules..database..")
                .should().beInterfaces()
                .because("handlers, repositories and the module database are concrete classes")
                .check(importedClasses);
    }

    @Test
    void onlyFeaturesDefineHttpEndpoints() {
        noClasses()
                .that().resideInAPackage("io.modularmonolith.modules..")
                .and().resideOutsideOfPackage("io.modularmonolith.modules..features..")
                .should().dependOnClassesThat().resideInAnyPackage("org.springframework.web..", "jakarta.servlet..")
                .check(importedClasses);
    }

    private static final java.util.Set<String> ALLOWED_COMMON_SEAMS = java.util.Set.of(
            // Implemented by two transports (in-memory, RabbitMQ).
            "io.modularmonolith.common.eventbus.IEventBus",
            // Implemented by the modules.
            "io.modularmonolith.common.eventbus.IIntegrationEvent",
            "io.modularmonolith.common.eventbus.IIntegrationEventHandler",
            "io.modularmonolith.common.domain.IDomainEvent",
            "io.modularmonolith.common.outbox.IDomainEventHandler",
            "io.modularmonolith.common.auth.IPermissionService",
            "io.modularmonolith.common.ModuleSchemaMigration",
            // No-op and OTLP exporters.
            "io.modularmonolith.common.telemetry.TraceContext$Exporter");

    @Test
    void interfacesOnlyExistInContractsOrAsCommonSeams() {
        List<String> offenders = importedClasses.stream()
                .filter(c -> c.isInterface() && !c.isAnnotation())
                .map(c -> c.getName())
                .filter(name -> !name.matches("io\\.modularmonolith\\.modules\\.\\w+\\.contracts\\..*"))
                .filter(name -> !ALLOWED_COMMON_SEAMS.contains(name))
                .sorted()
                .toList();
        assertTrue(offenders.isEmpty(),
                "Interfaces are only allowed in a module's contracts or as common seams with several implementations: "
                        + offenders);
    }

    @Test
    void noRepositoryServiceOrUnitOfWorkClasses() {
        List<String> offenders = importedClasses.stream()
                .map(c -> c.getSimpleName())
                .filter(n -> n.endsWith("Repository") || n.endsWith("ApplicationService") || n.endsWith("UnitOfWork"))
                .sorted()
                .toList();
        assertTrue(offenders.isEmpty(), "Use the module database class directly, found: " + offenders);
    }

    @Test
    void commonIsOrganizedByConcern() throws IOException {
        Path commonDir = Path.of("src", "main", "java", "io", "modularmonolith", "common");
        List<String> allowed = List.of("auth", "domain", "eventbus", "inbox", "outbox", "telemetry", "web");
        try (Stream<Path> children = Files.list(commonDir)) {
            List<String> unexpected = children
                    .filter(Files::isDirectory)
                    .map(p -> p.getFileName().toString())
                    .filter(name -> !allowed.contains(name))
                    .toList();
            assertTrue(unexpected.isEmpty(), "Unexpected packages in common: " + unexpected);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"users", "catalog", "inventory", "orders", "shipments"})
    void sqlLivesOnlyInTheModuleDatabasePackage(String module) throws IOException {
        Path moduleDir = Path.of("src", "main", "java", "io", "modularmonolith", "modules", module);
        Path databaseDir = moduleDir.resolve("database");
        try (Stream<Path> files = Files.walk(moduleDir)) {
            for (Path file : files.filter(p -> p.toString().endsWith(".java") && !p.startsWith(databaseDir)).toList()) {
                for (String literal : stringLiterals(Files.readString(file))) {
                    assertFalse(
                            looksLikeSqlFragment(literal) && SQL_TABLE_CLAUSE_PATTERN.matcher(literal).find(),
                            "SQL found in " + file + ". Move it to the module's database package.");
                }
            }
        }
    }

    @Test
    void allAppPackagesShouldBeStrictlyFreeOfCycles() {
        SlicesRuleDefinition.slices()
                .matching("io.modularmonolith.(**)")
                .should().beFreeOfCycles()
                .check(importedClasses);
    }

    @ParameterizedTest
    @ValueSource(strings = {"users", "catalog", "inventory", "orders", "shipments"})
    void moduleSqlStatementsMustExplicitlyPrefixOwnedSchemaAndNeverTouchPublicOrOtherSchemas(String module)
            throws IOException {
        String expectedSchema = MODULE_SCHEMAS.get(module);
        Path moduleDir = Path.of("src", "main", "java", "io", "modularmonolith", "modules", module);
        assertTrue(Files.isDirectory(moduleDir), "Missing module directory: " + moduleDir);

        int verifiedTableRefs = 0;
        try (Stream<Path> files = Files.walk(moduleDir)) {
            List<Path> javaFiles = files.filter(p -> p.toString().endsWith(".java")).toList();
            assertFalse(javaFiles.isEmpty(), "Expected Java source files in " + moduleDir);

            for (Path file : javaFiles) {
                StringBuilder combinedLiterals = new StringBuilder();
                for (String unquoted : stringLiterals(Files.readString(file))) {
                    combinedLiterals.append(' ').append(unquoted);

                    if (!looksLikeSqlFragment(unquoted)) {
                        continue;
                    }
                    verifiedTableRefs += verifySqlFragment(unquoted, expectedSchema, file);
                }

                // Also verify concatenated multiline SQL statements inside each file
                if (looksLikeSqlFragment(combinedLiterals.toString())) {
                    verifySqlFragment(combinedLiterals.toString(), expectedSchema, file);
                }
            }
        }
        assertTrue(verifiedTableRefs > 0, "Expected at least one SQL table reference in module " + module);
    }

    @Test
    void hostSqlIsSchemaQualifiedAndOnlyNamesAllowListedTables() throws IOException {
        Path hostDir = Path.of("src", "main", "java", "io", "modularmonolith", "api");
        Set<String> found = new TreeSet<>();
        try (Stream<Path> files = Files.walk(hostDir)) {
            for (Path file : files.filter(p -> p.toString().endsWith(".java")).toList()) {
                for (String literal : stringLiterals(Files.readString(file))) {
                    if (!looksLikeSqlFragment(literal)) {
                        continue;
                    }
                    Matcher m = SQL_TABLE_CLAUSE_PATTERN.matcher(literal);
                    while (m.find()) {
                        String schema = m.group("schema");
                        String table = m.group("table");
                        assertFalse(schema == null || schema.isBlank(),
                                "Unqualified SQL table '" + table + "' in " + file + ".");
                        String reference = (schema + "." + table).toLowerCase(Locale.ROOT);
                        assertTrue(HOST_SQL_TABLES.contains(reference),
                                "Host SQL in " + file + " names '" + reference + "'. Move it into the owning module, "
                                        + "or add it to HOST_SQL_TABLES if the host really must read it.");
                        found.add(reference);
                    }
                }
            }
        }
        assertEquals(new TreeSet<>(HOST_SQL_TABLES), found, "HOST_SQL_TABLES lists tables the host no longer uses.");
    }

    @Test
    void sqlScannerReadsTextBlocksAndOrdinaryLiterals() {
        String source = "class Sample {\n"
                + "    String a = \"\"\"\n        SELECT id\n        FROM public.leak\n        \"\"\";\n"
                + "    String b = \"SELECT 1 FROM orders.orders\";\n"
                + "}\n";
        List<String> literals = stringLiterals(source);
        assertEquals(2, literals.size(), literals.toString());
        assertTrue(literals.get(0).contains("FROM public.leak"), literals.toString());
        assertEquals("SELECT 1 FROM orders.orders", literals.get(1));
        Matcher m = SQL_TABLE_CLAUSE_PATTERN.matcher(literals.get(0));
        assertTrue(m.find());
        assertEquals("public", m.group("schema"));
    }

    /** The contents of every string literal in a source file: {@code """} text blocks, then ordinary literals. */
    private static List<String> stringLiterals(String source) {
        List<String> literals = new ArrayList<>();
        Matcher blocks = TEXT_BLOCK_PATTERN.matcher(source);
        StringBuilder rest = new StringBuilder();
        while (blocks.find()) {
            literals.add(blocks.group(1));
            blocks.appendReplacement(rest, " ");
        }
        blocks.appendTail(rest);
        Matcher plain = STRING_LITERAL_PATTERN.matcher(rest);
        while (plain.find()) {
            String raw = plain.group();
            literals.add(raw.substring(1, raw.length() - 1));
        }
        return literals;
    }

    private static int verifySqlFragment(String sqlText, String expectedSchema, Path sourceFile) {
        int count = 0;
        Matcher m = SQL_TABLE_CLAUSE_PATTERN.matcher(sqlText);
        while (m.find()) {
            String schema = m.group("schema");
            String table = m.group("table");
            assertFalse(
                    schema == null || schema.isBlank(),
                    "Unqualified SQL table '" + table + "' in " + sourceFile
                            + " — must prefix with '" + expectedSchema + ".'");
            assertFalse(
                    "public".equalsIgnoreCase(schema),
                    "Forbidden 'public." + table + "' reference in " + sourceFile);
            assertEquals(
                    expectedSchema,
                    schema.toLowerCase(Locale.ROOT),
                    "Cross-schema SQL violation in " + sourceFile + ": referenced '"
                            + schema + "." + table + "', but module owns '" + expectedSchema + "'.");
            count++;
        }
        return count;
    }

    private static boolean looksLikeSqlFragment(String s) {
        String upper = s.toUpperCase(Locale.ROOT);
        return upper.contains("SELECT ")
                || upper.contains("INSERT INTO ")
                || upper.contains("UPDATE ")
                || upper.contains("DELETE FROM ")
                || upper.contains("CREATE TABLE ")
                || upper.contains("CREATE INDEX ")
                || upper.contains("CREATE UNIQUE INDEX ")
                || upper.contains("FROM " + "USERS.")
                || upper.contains("FROM " + "CATALOG.")
                || upper.contains("FROM " + "INVENTORY.")
                || upper.contains("FROM " + "ORDERS.")
                || upper.contains("FROM " + "SHIPMENTS.");
    }
}
