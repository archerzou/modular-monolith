package io.modularmonolith.api;

import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxProcessor;
import io.modularmonolith.modules.catalog.CatalogModule;
import io.modularmonolith.modules.inventory.InventoryModule;
import io.modularmonolith.modules.users.UsersModule;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public final class WorkspaceBootstrap implements SmartInitializingSingleton {
    private static final Logger LOG = LoggerFactory.getLogger(WorkspaceBootstrap.class);
    private static final List<String> MIGRATION_ORDER =
            List.of("users", "catalog", "inventory", "orders", "shipments");

    private final AppEnvironmentConfig config;
    private final JdbcTemplate jdbcTemplate;
    private final List<ModuleSchemaMigration> migrations;
    private final IEventBus eventBus;
    private final EventBusDiagnostics diagnostics;
    private final List<OutboxProcessor> outboxWorkers;
    private final OutboxActivityTracker outboxTracker;
    private final UsersModule usersFacade;
    private final CatalogModule catalogFacade;
    private final InventoryModule inventoryFacade;

    public WorkspaceBootstrap(
            AppEnvironmentConfig config,
            JdbcTemplate jdbcTemplate,
            List<ModuleSchemaMigration> migrations,
            IEventBus eventBus,
            EventBusDiagnostics diagnostics,
            List<OutboxProcessor> outboxWorkers,
            OutboxActivityTracker outboxTracker,
            UsersModule usersFacade,
            CatalogModule catalogFacade,
            InventoryModule inventoryFacade) {
        this.config = config;
        this.jdbcTemplate = jdbcTemplate;
        this.migrations = migrations;
        this.eventBus = eventBus;
        this.diagnostics = diagnostics;
        this.outboxWorkers = outboxWorkers;
        this.outboxTracker = outboxTracker;
        this.usersFacade = usersFacade;
        this.catalogFacade = catalogFacade;
        this.inventoryFacade = inventoryFacade;
    }

    @Override
    public void afterSingletonsInstantiated() {
        if (config.applyMigrationsOnStartup()) {
            applyModuleMigrations();
            verifyZeroPublicSchemaTables(jdbcTemplate);
        }

        eventBus.start();
        for (OutboxProcessor worker : outboxWorkers) {
            worker.start();
        }

        if (config.seedDemoData()) {
            seedDemoWorkspace();
            awaitInitialOutboxDrain();
        }
    }

    private void applyModuleMigrations() {
        Map<String, ModuleSchemaMigration> bySchema = migrations.stream()
                .collect(Collectors.toMap(ModuleSchemaMigration::schemaName, Function.identity()));
        for (String schema : MIGRATION_ORDER) {
            ModuleSchemaMigration m = bySchema.get(schema);
            if (m != null) {
                LOG.info("Applying migrations for {} (schema '{}')...", m.moduleName(), m.schemaName());
                m.migrate();
            }
        }
    }

    public static void verifyZeroPublicSchemaTables(JdbcTemplate jdbc) {
        List<String> leaked = jdbc.queryForList(
                "SELECT table_name FROM information_schema.tables "
                        + "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
                String.class);
        if (!leaked.isEmpty()) {
            throw new IllegalStateException(
                    "Schema isolation violation: tables found in 'public' schema: " + String.join(", ", leaked));
        }
        LOG.info("Verified strict schema-per-module isolation: 0 tables in 'public' schema.");
    }

    private void seedDemoWorkspace() {
        for (DemoPersonasCatalog.DemoPersona p : DemoPersonasCatalog.ALL) {
            usersFacade.registerDemoUser(p.email(), p.password(), p.firstName(), p.lastName(), p.role());
        }

        inventoryFacade.enableDemoOpeningStock();
        catalogFacade.seedDemoCatalog();
    }

    private void awaitInitialOutboxDrain() {
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        String sql = "SELECT "
                + "(SELECT COUNT(*) FROM users.outbox_messages WHERE processed_on_utc IS NULL) + "
                + "(SELECT COUNT(*) FROM catalog.outbox_messages WHERE processed_on_utc IS NULL)";
        while (System.nanoTime() < deadline) {
            Long pending = jdbcTemplate.queryForObject(sql, Long.class);
            if (pending != null && pending == 0L
                    && !outboxTracker.isBusy()
                    && diagnostics.waitForIdle(Duration.ofMillis(100))) {
                return;
            }
            try {
                Thread.sleep(25);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }
}
