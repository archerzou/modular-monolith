package io.modularmonolith.modules.shipments;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.shipments.database.ShipmentsDb;
import io.modularmonolith.modules.shipments.database.ShipmentsReadQueries;
import io.modularmonolith.modules.shipments.features.CancelShipmentByOrder.CancelShipmentByOrderCommand;
import io.modularmonolith.modules.shipments.features.CancelShipmentByOrder.CancelShipmentByOrderCommandHandler;
import io.modularmonolith.modules.shipments.features.ConfirmShipmentDelivery.ConfirmShipmentDeliveryCommand;
import io.modularmonolith.modules.shipments.features.ConfirmShipmentDelivery.ConfirmShipmentDeliveryCommandHandler;
import io.modularmonolith.modules.shipments.features.ConfirmShipmentDelivery.ShipmentDeliveredDomainEventHandler;
import io.modularmonolith.modules.shipments.features.CreateShipmentForOrder.CreateShipmentForOrderCommand;
import io.modularmonolith.modules.shipments.features.CreateShipmentForOrder.CreateShipmentForOrderCommandHandler;
import io.modularmonolith.modules.shipments.features.DispatchShipment.DispatchShipmentCommand;
import io.modularmonolith.modules.shipments.features.DispatchShipment.DispatchShipmentCommandHandler;
import io.modularmonolith.modules.shipments.features.DispatchShipment.ShipmentDispatchedDomainEventHandler;
import io.modularmonolith.modules.shipments.features.StartShipmentPicking.ShipmentFulfilmentStartedDomainEventHandler;
import io.modularmonolith.modules.shipments.features.GetShipmentById.GetShipmentByIdQuery;
import io.modularmonolith.modules.shipments.features.GetShipmentById.GetShipmentByIdQueryHandler;
import io.modularmonolith.modules.shipments.features.GetShipmentById.ShipmentResponse;
import io.modularmonolith.modules.shipments.features.GetShipments.GetShipmentsQuery;
import io.modularmonolith.modules.shipments.features.GetShipments.GetShipmentsQueryHandler;
import io.modularmonolith.modules.shipments.features.MarkShipmentPacked.MarkShipmentPackedCommand;
import io.modularmonolith.modules.shipments.features.MarkShipmentPacked.MarkShipmentPackedCommandHandler;
import io.modularmonolith.modules.shipments.features.StartShipmentPicking.StartShipmentPickingCommand;
import io.modularmonolith.modules.shipments.features.StartShipmentPicking.StartShipmentPickingCommandHandler;
import java.util.List;
import java.util.UUID;

public final class ShipmentsModule {
    private final CreateShipmentForOrderCommandHandler createShipmentHandler;
    private final StartShipmentPickingCommandHandler startPickingHandler;
    private final MarkShipmentPackedCommandHandler markPackedHandler;
    private final DispatchShipmentCommandHandler dispatchHandler;
    private final ConfirmShipmentDeliveryCommandHandler confirmDeliveryHandler;
    private final CancelShipmentByOrderCommandHandler cancelByOrderHandler;
    private final GetShipmentsQueryHandler getShipmentsHandler;
    private final GetShipmentByIdQueryHandler getShipmentByIdHandler;

    public ShipmentsModule(
            ShipmentsReadQueries readQueries,
            Clock clock,
            ShipmentsDb uow) {
        this.createShipmentHandler = new CreateShipmentForOrderCommandHandler(clock, uow);
        this.startPickingHandler = new StartShipmentPickingCommandHandler(clock, uow);
        this.markPackedHandler = new MarkShipmentPackedCommandHandler(clock, uow);
        this.dispatchHandler = new DispatchShipmentCommandHandler(clock, uow);
        this.confirmDeliveryHandler = new ConfirmShipmentDeliveryCommandHandler(clock, uow);
        this.cancelByOrderHandler = new CancelShipmentByOrderCommandHandler(clock, uow);
        this.getShipmentsHandler = new GetShipmentsQueryHandler(readQueries);
        this.getShipmentByIdHandler = new GetShipmentByIdQueryHandler(readQueries);
    }

    public Result<UUID> createShipmentForOrder(CreateShipmentForOrderCommand cmd) {
        return createShipmentHandler.handle(cmd);
    }

    public Result<Void> startPicking(UUID shipmentId) {
        return startPickingHandler.handle(new StartShipmentPickingCommand(shipmentId));
    }

    public Result<Void> markPacked(UUID shipmentId) {
        return markPackedHandler.handle(new MarkShipmentPackedCommand(shipmentId));
    }

    public Result<Void> dispatch(DispatchShipmentCommand cmd) {
        return dispatchHandler.handle(cmd);
    }

    public Result<Void> confirmDelivery(UUID shipmentId) {
        return confirmDeliveryHandler.handle(new ConfirmShipmentDeliveryCommand(shipmentId));
    }

    public Result<Void> cancelByOrder(UUID orderId) {
        return cancelByOrderHandler.handle(new CancelShipmentByOrderCommand(orderId));
    }

    public Result<PagedList<ShipmentResponse>> getShipments(String status) {
        return getShipments(status, null);
    }

    public Result<PagedList<ShipmentResponse>> getShipments(String status, UUID customerId) {
        return getShipmentsHandler.handle(new GetShipmentsQuery(status, customerId));
    }

    public Result<ShipmentResponse> getShipmentById(UUID shipmentId) {
        return getShipmentById(shipmentId, null);
    }

    public Result<ShipmentResponse> getShipmentById(UUID shipmentId, UUID customerId) {
        return getShipmentByIdHandler.handle(new GetShipmentByIdQuery(shipmentId, customerId));
    }

    public static List<IDomainEventHandler<?>> domainEventHandlers(IEventBus eventBus) {
        return List.of(
                new ShipmentFulfilmentStartedDomainEventHandler(eventBus),
                new ShipmentDispatchedDomainEventHandler(eventBus),
                new ShipmentDeliveredDomainEventHandler(eventBus));
    }

    public ConfirmShipmentDeliveryCommandHandler confirmDeliveryHandler() {
        return confirmDeliveryHandler;
    }

    public DispatchShipmentCommandHandler dispatchHandler() {
        return dispatchHandler;
    }

    public GetShipmentByIdQueryHandler getShipmentByIdHandler() {
        return getShipmentByIdHandler;
    }

    public GetShipmentsQueryHandler getShipmentsHandler() {
        return getShipmentsHandler;
    }

    public MarkShipmentPackedCommandHandler markPackedHandler() {
        return markPackedHandler;
    }

    public StartShipmentPickingCommandHandler startPickingHandler() {
        return startPickingHandler;
    }
}
