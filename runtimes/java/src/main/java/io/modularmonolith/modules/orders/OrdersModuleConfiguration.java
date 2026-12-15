package io.modularmonolith.modules.orders;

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
import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import io.modularmonolith.modules.orders.database.OrdersSchemaMigration;
import io.modularmonolith.modules.orders.domain.orders.OrderCancelledDomainEvent;
import io.modularmonolith.modules.orders.domain.orders.OrderPlacedDomainEvent;
import io.modularmonolith.modules.orders.features.CancelOrder.CancelOrderCommandHandler;
import io.modularmonolith.modules.orders.features.GetOrderById.GetOrderByIdQueryHandler;
import io.modularmonolith.modules.orders.features.GetOrders.GetOrdersQueryHandler;
import io.modularmonolith.modules.orders.features.GetOrdersOverview.GetOrdersOverviewQueryHandler;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommandHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

@Configuration
public class OrdersModuleConfiguration {

    @Bean
    public RegisteredModuleSchema ordersModuleSchema() {
        return new RegisteredModuleSchema("Orders", "orders", "OrdersDbContext");
    }

    @Bean
    public ModuleSchemaMigration ordersSchemaMigration(JdbcTemplate jdbcTemplate) {
        return new OrdersSchemaMigration(jdbcTemplate);
    }

    @Bean
    public OutboxWakeupSignal ordersOutboxSignal() {
        return new OutboxWakeupSignal();
    }

    @Bean
    public OrdersModule ordersApplicationFacade(
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxSerializer outboxSerializer,
            OutboxWakeupSignal ordersOutboxSignal,
            ICatalogPublicApi catalogPublicApi,
            Clock dateTimeProvider,
            EventBusSubscriptions subscriptions) {
        outboxSerializer.registerDomainEvent(OrderPlacedDomainEvent.class);
        outboxSerializer.registerDomainEvent(OrderCancelledDomainEvent.class);

        ModuleOutboxSupport outbox = new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, ordersOutboxSignal, OrdersSchemaMigration.SCHEMA);
        OrdersModule facade = new OrdersModule(
                new OrdersReadQueries(jdbcTemplate),
                catalogPublicApi,
                dateTimeProvider,
                new OrdersDb(jdbcTemplate, transactionTemplate, outbox));

        OrdersInboxRegistrar.registerAll(
                subscriptions, facade, new Inbox(OrdersSchemaMigration.SCHEMA, jdbcTemplate, transactionTemplate, outboxSerializer));

        return facade;
    }

    @Bean(destroyMethod = "close")
    public OutboxProcessor ordersOutboxWorker(
            OutboxOptions outboxOptions,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal ordersOutboxSignal,
            OutboxSerializer outboxSerializer,
            OutboxActivityTracker activityTracker,
            IEventBus eventBus) {
        return new OutboxProcessor(
                OrdersSchemaMigration.SCHEMA,
                "OrdersDbContext",
                jdbcTemplate,
                transactionTemplate,
                ordersOutboxSignal,
                outboxSerializer,
                activityTracker,
                outboxOptions,
                OrdersModule.domainEventHandlers(eventBus));
    }

    @Bean
    public CancelOrderCommandHandler ordersCancelOrderHandler(OrdersModule module) {
        return module.cancelOrderHandler();
    }

    @Bean
    public GetOrderByIdQueryHandler ordersGetOrderByIdHandler(OrdersModule module) {
        return module.getOrderByIdHandler();
    }

    @Bean
    public GetOrdersQueryHandler ordersGetOrdersHandler(OrdersModule module) {
        return module.getOrdersHandler();
    }

    @Bean
    public GetOrdersOverviewQueryHandler ordersGetOverviewHandler(OrdersModule module) {
        return module.getOverviewHandler();
    }

    @Bean
    public PlaceOrderCommandHandler ordersPlaceOrderHandler(OrdersModule module) {
        return module.placeOrderHandler();
    }
}
