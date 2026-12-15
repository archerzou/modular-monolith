package io.modularmonolith.modules.orders;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.orders.database.OrdersDb;
import io.modularmonolith.modules.orders.database.OrdersReadQueries;
import io.modularmonolith.modules.orders.features.CancelOrder.CancelOrderCommand;
import io.modularmonolith.modules.orders.features.CancelOrder.CancelOrderCommandHandler;
import io.modularmonolith.modules.orders.features.CancelOrder.OrderCancelledDomainEventHandler;
import io.modularmonolith.modules.orders.features.ConfirmOrderStock.ConfirmOrderStockCommand;
import io.modularmonolith.modules.orders.features.ConfirmOrderStock.ConfirmOrderStockCommandHandler;
import io.modularmonolith.modules.orders.features.GetOrderById.GetOrderByIdQuery;
import io.modularmonolith.modules.orders.features.GetOrderById.GetOrderByIdQueryHandler;
import io.modularmonolith.modules.orders.features.GetOrderById.OrderResponse;
import io.modularmonolith.modules.orders.features.GetOrders.GetOrdersQuery;
import io.modularmonolith.modules.orders.features.GetOrders.GetOrdersQueryHandler;
import io.modularmonolith.modules.orders.features.GetOrdersOverview.GetOrdersOverviewQuery;
import io.modularmonolith.modules.orders.features.GetOrdersOverview.GetOrdersOverviewQueryHandler;
import io.modularmonolith.modules.orders.features.GetOrdersOverview.OrdersOverviewResponse;
import io.modularmonolith.modules.orders.features.MarkOrderDelivered.MarkOrderDeliveredCommand;
import io.modularmonolith.modules.orders.features.MarkOrderDelivered.MarkOrderDeliveredCommandHandler;
import io.modularmonolith.modules.orders.features.MarkOrderFulfilmentStarted.MarkOrderFulfilmentStartedCommand;
import io.modularmonolith.modules.orders.features.MarkOrderFulfilmentStarted.MarkOrderFulfilmentStartedCommandHandler;
import io.modularmonolith.modules.orders.features.MarkOrderShipped.MarkOrderShippedCommand;
import io.modularmonolith.modules.orders.features.MarkOrderShipped.MarkOrderShippedCommandHandler;
import io.modularmonolith.modules.orders.features.PlaceOrder.OrderPlacedDomainEventHandler;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommand;
import io.modularmonolith.modules.orders.features.PlaceOrder.PlaceOrderCommandHandler;
import io.modularmonolith.modules.orders.features.RejectOrderStock.RejectOrderStockCommand;
import io.modularmonolith.modules.orders.features.RejectOrderStock.RejectOrderStockCommandHandler;
import io.modularmonolith.modules.orders.features.UpdateCustomerProfile.UpdateCustomerProfileCommand;
import io.modularmonolith.modules.orders.features.UpdateCustomerProfile.UpdateCustomerProfileCommandHandler;
import io.modularmonolith.modules.orders.features.UpsertCustomer.UpsertCustomerCommand;
import io.modularmonolith.modules.orders.features.UpsertCustomer.UpsertCustomerCommandHandler;
import java.util.List;
import java.util.UUID;

public final class OrdersModule {
    private final UpsertCustomerCommandHandler upsertCustomerHandler;
    private final UpdateCustomerProfileCommandHandler updateCustomerProfileHandler;
    private final PlaceOrderCommandHandler placeOrderHandler;
    private final CancelOrderCommandHandler cancelOrderHandler;
    private final ConfirmOrderStockCommandHandler confirmStockHandler;
    private final RejectOrderStockCommandHandler rejectStockHandler;
    private final MarkOrderShippedCommandHandler markShippedHandler;
    private final MarkOrderDeliveredCommandHandler markDeliveredHandler;
    private final MarkOrderFulfilmentStartedCommandHandler markFulfilmentStartedHandler;
    private final GetOrderByIdQueryHandler getOrderByIdHandler;
    private final GetOrdersQueryHandler getOrdersHandler;
    private final GetOrdersOverviewQueryHandler getOverviewHandler;

    public OrdersModule(
            OrdersReadQueries readQueries,
            ICatalogPublicApi catalogPublicApi,
            Clock clock,
            OrdersDb uow) {
        this.upsertCustomerHandler = new UpsertCustomerCommandHandler(clock, uow);
        this.updateCustomerProfileHandler = new UpdateCustomerProfileCommandHandler(clock, uow);
        this.placeOrderHandler = new PlaceOrderCommandHandler(catalogPublicApi, clock, uow);
        this.cancelOrderHandler = new CancelOrderCommandHandler(clock, uow);
        this.confirmStockHandler = new ConfirmOrderStockCommandHandler(clock, uow);
        this.rejectStockHandler = new RejectOrderStockCommandHandler(clock, uow);
        this.markShippedHandler = new MarkOrderShippedCommandHandler(clock, uow);
        this.markDeliveredHandler = new MarkOrderDeliveredCommandHandler(clock, uow);
        this.markFulfilmentStartedHandler = new MarkOrderFulfilmentStartedCommandHandler(clock, uow);
        this.getOrderByIdHandler = new GetOrderByIdQueryHandler(readQueries);
        this.getOrdersHandler = new GetOrdersQueryHandler(readQueries);
        this.getOverviewHandler = new GetOrdersOverviewQueryHandler(readQueries);
    }

    public Result<Void> upsertCustomer(UpsertCustomerCommand cmd) {
        return upsertCustomerHandler.handle(cmd);
    }

    public Result<Void> updateCustomerProfile(UpdateCustomerProfileCommand cmd) {
        return updateCustomerProfileHandler.handle(cmd);
    }

    public Result<UUID> placeOrder(PlaceOrderCommand cmd) {
        return placeOrderHandler.handle(cmd);
    }

    public Result<Void> cancelOrder(CancelOrderCommand cmd) {
        return cancelOrderHandler.handle(cmd);
    }

    public Result<Void> confirmStock(UUID orderId) {
        return confirmStockHandler.handle(new ConfirmOrderStockCommand(orderId));
    }

    public Result<Void> rejectStock(UUID orderId, String reason) {
        return rejectStockHandler.handle(new RejectOrderStockCommand(orderId, reason));
    }

    public Result<Void> markShipped(UUID orderId, String carrier, String trackingCode) {
        return markShippedHandler.handle(new MarkOrderShippedCommand(orderId, carrier, trackingCode));
    }

    public Result<Void> markFulfilmentStarted(UUID orderId) {
        return markFulfilmentStartedHandler.handle(new MarkOrderFulfilmentStartedCommand(orderId));
    }

    public Result<Void> markDelivered(UUID orderId) {
        return markDeliveredHandler.handle(new MarkOrderDeliveredCommand(orderId));
    }

    public Result<OrderResponse> getOrderById(UUID orderId) {
        return getOrderById(orderId, null);
    }

    public Result<OrderResponse> getOrderById(UUID orderId, UUID customerId) {
        return getOrderByIdHandler.handle(new GetOrderByIdQuery(orderId, customerId));
    }

    public Result<PagedList<OrderResponse>> getOrders(GetOrdersQuery q) {
        return getOrdersHandler.handle(q);
    }

    public Result<OrdersOverviewResponse> getOverview(UUID customerId) {
        return getOverviewHandler.handle(new GetOrdersOverviewQuery(customerId));
    }

    public static List<IDomainEventHandler<?>> domainEventHandlers(IEventBus eventBus) {
        return List.of(
                new OrderPlacedDomainEventHandler(eventBus),
                new OrderCancelledDomainEventHandler(eventBus));
    }

    public CancelOrderCommandHandler cancelOrderHandler() {
        return cancelOrderHandler;
    }

    public GetOrderByIdQueryHandler getOrderByIdHandler() {
        return getOrderByIdHandler;
    }

    public GetOrdersQueryHandler getOrdersHandler() {
        return getOrdersHandler;
    }

    public GetOrdersOverviewQueryHandler getOverviewHandler() {
        return getOverviewHandler;
    }

    public PlaceOrderCommandHandler placeOrderHandler() {
        return placeOrderHandler;
    }
}
