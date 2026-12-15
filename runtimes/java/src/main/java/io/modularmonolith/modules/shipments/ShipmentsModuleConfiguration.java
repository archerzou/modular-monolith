package io.modularmonolith.modules.shipments;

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
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.database.ShipmentsReadQueries;
import io.modularmonolith.modules.shipments.database.ShipmentsSchemaMigration;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentDeliveredDomainEvent;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentDispatchedDomainEvent;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentFulfilmentStartedDomainEvent;
import io.modularmonolith.modules.shipments.features.ConfirmShipmentDelivery.ConfirmShipmentDeliveryCommandHandler;
import io.modularmonolith.modules.shipments.features.DispatchShipment.DispatchShipmentCommandHandler;
import io.modularmonolith.modules.shipments.features.GetShipmentById.GetShipmentByIdQueryHandler;
import io.modularmonolith.modules.shipments.features.GetShipments.GetShipmentsQueryHandler;
import io.modularmonolith.modules.shipments.features.MarkShipmentPacked.MarkShipmentPackedCommandHandler;
import io.modularmonolith.modules.shipments.features.StartShipmentPicking.StartShipmentPickingCommandHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

@Configuration
public class ShipmentsModuleConfiguration {

    @Bean
    public RegisteredModuleSchema shipmentsModuleSchema() {
        return new RegisteredModuleSchema("Shipments", "shipments", "ShipmentsDbContext");
    }

    @Bean
    public ModuleSchemaMigration shipmentsSchemaMigration(JdbcTemplate jdbcTemplate) {
        return new ShipmentsSchemaMigration(jdbcTemplate);
    }

    @Bean
    public OutboxWakeupSignal shipmentsOutboxSignal() {
        return new OutboxWakeupSignal();
    }

    @Bean
    public ShipmentsModule shipmentsApplicationFacade(
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxSerializer outboxSerializer,
            OutboxWakeupSignal shipmentsOutboxSignal,
            Clock dateTimeProvider,
            EventBusSubscriptions subscriptions) {
        outboxSerializer.registerDomainEvent(ShipmentDispatchedDomainEvent.class);
        outboxSerializer.registerDomainEvent(ShipmentDeliveredDomainEvent.class);
        outboxSerializer.registerDomainEvent(ShipmentFulfilmentStartedDomainEvent.class);

        ModuleOutboxSupport outbox = new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, shipmentsOutboxSignal, ShipmentsSchemaMigration.SCHEMA);
        ShipmentsModule facade = new ShipmentsModule(
                new ShipmentsReadQueries(jdbcTemplate),
                dateTimeProvider,
                new ShipmentsDb(jdbcTemplate, transactionTemplate, outbox));

        ShipmentsInboxRegistrar.registerAll(
                subscriptions, facade, new Inbox(ShipmentsSchemaMigration.SCHEMA, jdbcTemplate, transactionTemplate, outboxSerializer));

        return facade;
    }

    @Bean(destroyMethod = "close")
    public OutboxProcessor shipmentsOutboxWorker(
            OutboxOptions outboxOptions,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal shipmentsOutboxSignal,
            OutboxSerializer outboxSerializer,
            OutboxActivityTracker activityTracker,
            IEventBus eventBus) {
        return new OutboxProcessor(
                ShipmentsSchemaMigration.SCHEMA,
                "ShipmentsDbContext",
                jdbcTemplate,
                transactionTemplate,
                shipmentsOutboxSignal,
                outboxSerializer,
                activityTracker,
                outboxOptions,
                ShipmentsModule.domainEventHandlers(eventBus));
    }

    @Bean
    public ConfirmShipmentDeliveryCommandHandler shipmentsConfirmDeliveryHandler(ShipmentsModule module) {
        return module.confirmDeliveryHandler();
    }

    @Bean
    public DispatchShipmentCommandHandler shipmentsDispatchHandler(ShipmentsModule module) {
        return module.dispatchHandler();
    }

    @Bean
    public GetShipmentByIdQueryHandler shipmentsGetShipmentByIdHandler(ShipmentsModule module) {
        return module.getShipmentByIdHandler();
    }

    @Bean
    public GetShipmentsQueryHandler shipmentsGetShipmentsHandler(ShipmentsModule module) {
        return module.getShipmentsHandler();
    }

    @Bean
    public MarkShipmentPackedCommandHandler shipmentsMarkPackedHandler(ShipmentsModule module) {
        return module.markPackedHandler();
    }

    @Bean
    public StartShipmentPickingCommandHandler shipmentsStartPickingHandler(ShipmentsModule module) {
        return module.startPickingHandler();
    }
}
