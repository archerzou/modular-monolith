package io.modularmonolith.modules.inventory;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.inbox.Inbox;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxProcessor;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.InventorySchemaMigration;
import io.modularmonolith.modules.inventory.domain.reservations.OrderStockRejectedDomainEvent;
import io.modularmonolith.modules.inventory.domain.reservations.OrderStockReservedDomainEvent;
import io.modularmonolith.modules.inventory.domain.stock.LowStockDetectedDomainEvent;
import io.modularmonolith.modules.inventory.features.AdjustStock.AdjustStockCommandHandler;
import io.modularmonolith.modules.inventory.features.CancelPurchaseOrder.CancelPurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.CreatePurchaseOrder.CreatePurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.GetStockByProduct.GetStockByProductQueryHandler;
import io.modularmonolith.modules.inventory.features.GetStockItems.GetStockItemsQueryHandler;
import io.modularmonolith.modules.inventory.features.GetStockMovements.GetStockMovementsQueryHandler;
import io.modularmonolith.modules.inventory.features.ListPurchaseOrders.ListPurchaseOrdersHandler;
import io.modularmonolith.modules.inventory.features.ReceivePurchaseOrder.ReceivePurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.RestockItem.RestockItemCommandHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

@Configuration
public class InventoryModuleConfiguration {

    @Bean
    public RegisteredModuleSchema inventoryModuleSchema() {
        return new RegisteredModuleSchema("Inventory", "inventory", "InventoryDbContext");
    }

    @Bean
    public ModuleSchemaMigration inventorySchemaMigration(JdbcTemplate jdbcTemplate) {
        return new InventorySchemaMigration(jdbcTemplate);
    }

    @Bean
    public OutboxWakeupSignal inventoryOutboxSignal() {
        return new OutboxWakeupSignal();
    }

    @Bean
    public InventoryModule inventoryApplicationFacade(
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxSerializer outboxSerializer,
            OutboxWakeupSignal inventoryOutboxSignal,
            Clock dateTimeProvider,
            EventBusSubscriptions subscriptions) {
        outboxSerializer.registerDomainEvent(OrderStockReservedDomainEvent.class);
        outboxSerializer.registerDomainEvent(OrderStockRejectedDomainEvent.class);
        outboxSerializer.registerDomainEvent(LowStockDetectedDomainEvent.class);

        ModuleOutboxSupport outbox = new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, inventoryOutboxSignal, InventorySchemaMigration.SCHEMA);
        InventoryModule facade = new InventoryModule(
                new InventoryReadQueries(jdbcTemplate),
                dateTimeProvider,
                new InventoryDb(jdbcTemplate, transactionTemplate, outbox));

        InventoryInboxRegistrar.registerAll(
                subscriptions, facade, new Inbox(InventorySchemaMigration.SCHEMA, jdbcTemplate, transactionTemplate, outboxSerializer));

        return facade;
    }

    @Bean(destroyMethod = "close")
    public OutboxProcessor inventoryOutboxWorker(
            OutboxOptions outboxOptions,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal inventoryOutboxSignal,
            OutboxSerializer outboxSerializer,
            OutboxActivityTracker activityTracker,
            IEventBus eventBus) {
        return new OutboxProcessor(
                InventorySchemaMigration.SCHEMA,
                "InventoryDbContext",
                jdbcTemplate,
                transactionTemplate,
                inventoryOutboxSignal,
                outboxSerializer,
                activityTracker,
                outboxOptions,
                InventoryModule.domainEventHandlers(eventBus));
    }

    @Bean
    public AdjustStockCommandHandler inventoryAdjustHandler(InventoryModule module) {
        return module.adjustHandler();
    }

    @Bean
    public CancelPurchaseOrderHandler inventoryCancelPurchaseOrder(InventoryModule module) {
        return module.cancelPurchaseOrderHandler();
    }

    @Bean
    public CreatePurchaseOrderHandler inventoryCreatePurchaseOrder(InventoryModule module) {
        return module.createPurchaseOrderHandler();
    }

    @Bean
    public GetStockMovementsQueryHandler inventoryGetMovementsHandler(InventoryModule module) {
        return module.getMovementsHandler();
    }

    @Bean
    public GetStockByProductQueryHandler inventoryGetStockByProductHandler(InventoryModule module) {
        return module.getStockByProductHandler();
    }

    @Bean
    public GetStockItemsQueryHandler inventoryGetStockItemsHandler(InventoryModule module) {
        return module.getStockItemsHandler();
    }

    @Bean
    public ListPurchaseOrdersHandler inventoryListPurchaseOrders(InventoryModule module) {
        return module.listPurchaseOrdersHandler();
    }

    @Bean
    public ReceivePurchaseOrderHandler inventoryReceivePurchaseOrder(InventoryModule module) {
        return module.receivePurchaseOrderHandler();
    }

    @Bean
    public RestockItemCommandHandler inventoryRestockHandler(InventoryModule module) {
        return module.restockHandler();
    }
}
