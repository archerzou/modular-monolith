package io.modularmonolith.modules.inventory;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.inventory.database.InventoryDb;
import io.modularmonolith.modules.inventory.database.InventoryReadQueries;
import io.modularmonolith.modules.inventory.database.PurchaseOrderResponse;
import io.modularmonolith.modules.inventory.features.AdjustStock.AdjustStockCommand;
import io.modularmonolith.modules.inventory.features.AdjustStock.AdjustStockCommandHandler;
import io.modularmonolith.modules.inventory.features.AdjustStock.LowStockDetectedDomainEventHandler;
import io.modularmonolith.modules.inventory.features.CancelPurchaseOrder.CancelPurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.CommitDispatchedStock.CommitDispatchedStockCommand;
import io.modularmonolith.modules.inventory.features.CommitDispatchedStock.CommitDispatchedStockCommandHandler;
import io.modularmonolith.modules.inventory.features.CreatePurchaseOrder.CreatePurchaseOrderCommand;
import io.modularmonolith.modules.inventory.features.CreatePurchaseOrder.CreatePurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.GetStockByProduct.GetStockByProductQuery;
import io.modularmonolith.modules.inventory.features.GetStockByProduct.GetStockByProductQueryHandler;
import io.modularmonolith.modules.inventory.features.GetStockItems.GetStockItemsQuery;
import io.modularmonolith.modules.inventory.features.GetStockItems.GetStockItemsQueryHandler;
import io.modularmonolith.modules.inventory.features.GetStockItems.StockItemResponse;
import io.modularmonolith.modules.inventory.features.GetStockMovements.GetStockMovementsQuery;
import io.modularmonolith.modules.inventory.features.GetStockMovements.GetStockMovementsQueryHandler;
import io.modularmonolith.modules.inventory.features.GetStockMovements.StockMovementResponse;
import io.modularmonolith.modules.inventory.features.ListPurchaseOrders.ListPurchaseOrdersHandler;
import io.modularmonolith.modules.inventory.features.MarkStockDiscontinued.MarkStockDiscontinuedCommand;
import io.modularmonolith.modules.inventory.features.MarkStockDiscontinued.MarkStockDiscontinuedCommandHandler;
import io.modularmonolith.modules.inventory.features.DemoOpeningStock;
import io.modularmonolith.modules.inventory.features.ProvisionStockItem.ProvisionStockItemCommand;
import io.modularmonolith.modules.inventory.features.ProvisionStockItem.ProvisionStockItemCommandHandler;
import io.modularmonolith.modules.inventory.features.ReceivePurchaseOrder.ReceivePurchaseOrderCommand;
import io.modularmonolith.modules.inventory.features.ReceivePurchaseOrder.ReceivePurchaseOrderHandler;
import io.modularmonolith.modules.inventory.features.ReleaseOrderStock.ReleaseOrderStockCommand;
import io.modularmonolith.modules.inventory.features.ReleaseOrderStock.ReleaseOrderStockCommandHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.OrderStockRejectedDomainEventHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.OrderStockReservedDomainEventHandler;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.ReserveOrderStockCommand;
import io.modularmonolith.modules.inventory.features.ReserveOrderStock.ReserveOrderStockCommandHandler;
import io.modularmonolith.modules.inventory.features.RestockItem.RestockItemCommand;
import io.modularmonolith.modules.inventory.features.RestockItem.RestockItemCommandHandler;
import java.util.List;
import java.util.UUID;

public final class InventoryModule {
    private final DemoOpeningStock demoOpeningStock = new DemoOpeningStock();
    private final ProvisionStockItemCommandHandler provisionHandler;
    private final RestockItemCommandHandler restockHandler;
    private final AdjustStockCommandHandler adjustHandler;
    private final ReserveOrderStockCommandHandler reserveHandler;
    private final ReleaseOrderStockCommandHandler releaseHandler;
    private final CommitDispatchedStockCommandHandler commitHandler;
    private final MarkStockDiscontinuedCommandHandler markDiscontinuedHandler;
    private final CreatePurchaseOrderHandler createPurchaseOrderHandler;
    private final ReceivePurchaseOrderHandler receivePurchaseOrderHandler;
    private final CancelPurchaseOrderHandler cancelPurchaseOrderHandler;
    private final ListPurchaseOrdersHandler listPurchaseOrdersHandler;
    private final GetStockItemsQueryHandler getStockItemsHandler;
    private final GetStockByProductQueryHandler getStockByProductHandler;
    private final GetStockMovementsQueryHandler getMovementsHandler;

    public InventoryModule(
            InventoryReadQueries readQueries,
            Clock clock,
            InventoryDb uow) {
        this.createPurchaseOrderHandler = new CreatePurchaseOrderHandler(clock, uow);
        this.receivePurchaseOrderHandler = new ReceivePurchaseOrderHandler(clock, uow);
        this.cancelPurchaseOrderHandler = new CancelPurchaseOrderHandler(clock, uow);
        this.listPurchaseOrdersHandler = new ListPurchaseOrdersHandler(readQueries);
        this.provisionHandler = new ProvisionStockItemCommandHandler(clock, uow);
        this.restockHandler = new RestockItemCommandHandler(clock, uow);
        this.adjustHandler = new AdjustStockCommandHandler(clock, uow);
        this.reserveHandler = new ReserveOrderStockCommandHandler(clock, uow);
        this.releaseHandler = new ReleaseOrderStockCommandHandler(clock, uow);
        this.commitHandler = new CommitDispatchedStockCommandHandler(clock, uow);
        this.markDiscontinuedHandler = new MarkStockDiscontinuedCommandHandler(clock, uow);
        this.getStockItemsHandler = new GetStockItemsQueryHandler(readQueries);
        this.getStockByProductHandler = new GetStockByProductQueryHandler(readQueries);
        this.getMovementsHandler = new GetStockMovementsQueryHandler(readQueries);
    }

    public Result<UUID> createPurchaseOrder(CreatePurchaseOrderCommand cmd) {
        return createPurchaseOrderHandler.handle(cmd);
    }

    public Result<Void> receivePurchaseOrder(ReceivePurchaseOrderCommand cmd) {
        return receivePurchaseOrderHandler.handle(cmd);
    }

    public Result<Void> cancelPurchaseOrder(UUID id) {
        return cancelPurchaseOrderHandler.handle(id);
    }

    public PagedList<PurchaseOrderResponse> listPurchaseOrders(Integer page, Integer pageSize) {
        return listPurchaseOrdersHandler.handle(page, pageSize);
    }

    /** Gives the demo catalog its opening stock when it is provisioned; called only when seeding. */
    public void enableDemoOpeningStock() {
        demoOpeningStock.enable();
    }

    public DemoOpeningStock demoOpeningStock() {
        return demoOpeningStock;
    }

    public Result<Void> provisionStockItem(ProvisionStockItemCommand cmd) {
        return provisionHandler.handle(cmd);
    }

    public Result<Void> restock(RestockItemCommand cmd) {
        return restockHandler.handle(cmd);
    }

    public Result<Void> adjust(AdjustStockCommand cmd) {
        return adjustHandler.handle(cmd);
    }

    public Result<Void> reserveOrderStock(ReserveOrderStockCommand cmd) {
        return reserveHandler.handle(cmd);
    }

    public Result<Void> releaseOrderStock(ReleaseOrderStockCommand cmd) {
        return releaseHandler.handle(cmd);
    }

    public Result<Void> commitDispatchedStock(CommitDispatchedStockCommand cmd) {
        return commitHandler.handle(cmd);
    }

    public Result<Void> markDiscontinued(MarkStockDiscontinuedCommand cmd) {
        return markDiscontinuedHandler.handle(cmd);
    }

    public Result<PagedList<StockItemResponse>> getStockItems(boolean lowStockOnly) {
        return getStockItemsHandler.handle(new GetStockItemsQuery(lowStockOnly));
    }

    public Result<StockItemResponse> getStockByProduct(UUID productId) {
        return getStockByProductHandler.handle(new GetStockByProductQuery(productId));
    }

    public Result<List<StockMovementResponse>> getMovements(UUID productId, int limit) {
        return getMovementsHandler.handle(new GetStockMovementsQuery(productId, limit));
    }

    public static List<IDomainEventHandler<?>> domainEventHandlers(IEventBus eventBus) {
        return List.of(
                new OrderStockReservedDomainEventHandler(eventBus),
                new OrderStockRejectedDomainEventHandler(eventBus),
                new LowStockDetectedDomainEventHandler(eventBus));
    }

    public AdjustStockCommandHandler adjustHandler() {
        return adjustHandler;
    }

    public CancelPurchaseOrderHandler cancelPurchaseOrderHandler() {
        return cancelPurchaseOrderHandler;
    }

    public CreatePurchaseOrderHandler createPurchaseOrderHandler() {
        return createPurchaseOrderHandler;
    }

    public GetStockMovementsQueryHandler getMovementsHandler() {
        return getMovementsHandler;
    }

    public GetStockByProductQueryHandler getStockByProductHandler() {
        return getStockByProductHandler;
    }

    public GetStockItemsQueryHandler getStockItemsHandler() {
        return getStockItemsHandler;
    }

    public ListPurchaseOrdersHandler listPurchaseOrdersHandler() {
        return listPurchaseOrdersHandler;
    }

    public ReceivePurchaseOrderHandler receivePurchaseOrderHandler() {
        return receivePurchaseOrderHandler;
    }

    public RestockItemCommandHandler restockHandler() {
        return restockHandler;
    }
}
