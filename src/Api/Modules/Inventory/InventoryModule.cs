using FluentValidation;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModularMonolith.Common;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Catalog.Contracts;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Inventory.Features.Movements;
using ModularMonolith.Modules.Inventory.Features.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Features.Reservations;
using ModularMonolith.Modules.Inventory.Features.Stock;
using ModularMonolith.Modules.Orders.Contracts;
using ModularMonolith.Modules.Shipments.Contracts;

namespace ModularMonolith.Modules.Inventory;

public static class InventoryModule
{
    public static IServiceCollection AddInventoryModule(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        services.AddScoped<InventoryDb>();
        services.AddScoped<AdjustStockCommandHandler>();
        services.AddScoped<CancelPurchaseOrderCommandHandler>();
        services.AddScoped<CommitDispatchedStockCommandHandler>();
        services.AddScoped<CreatePurchaseOrderCommandHandler>();
        services.AddScoped<GetPurchaseOrdersQueryHandler>();
        services.AddScoped<GetStockByProductQueryHandler>();
        services.AddScoped<GetStockItemsQueryHandler>();
        services.AddScoped<GetStockMovementsQueryHandler>();
        services.AddScoped<MarkStockDiscontinuedCommandHandler>();
        services.AddScoped<ProvisionStockItemCommandHandler>();
        services.AddSingleton<DemoOpeningStock>();
        services.AddScoped<ReceivePurchaseOrderCommandHandler>();
        services.AddScoped<ReleaseOrderStockCommandHandler>();
        services.AddScoped<ReserveOrderStockCommandHandler>();
        services.AddScoped<RestockItemCommandHandler>();

        services.AddSingleton<IValidator<AdjustStockCommand>, AdjustStockCommandValidator>();
        services.AddSingleton<IValidator<CancelPurchaseOrderCommand>, CancelPurchaseOrderCommandValidator>();
        services.AddSingleton<IValidator<CreatePurchaseOrderCommand>, CreatePurchaseOrderCommandValidator>();
        services.AddSingleton<IValidator<ProvisionStockItemCommand>, ProvisionStockItemCommandValidator>();
        services.AddSingleton<IValidator<ReceivePurchaseOrderCommand>, ReceivePurchaseOrderCommandValidator>();
        services.AddSingleton<IValidator<RestockItemCommand>, RestockItemCommandValidator>();

        services.AddScoped<IDomainEventHandler<LowStockDetectedDomainEvent>, LowStockDetectedDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<OrderStockRejectedDomainEvent>, OrderStockRejectedDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<OrderStockReservedDomainEvent>, OrderStockReservedDomainEventHandler>();

        services.AddModuleDatabase<InventoryDbContext>(moduleName: "Inventory", schemaName: Schemas.Inventory);

        services.AddIdempotentIntegrationEventHandler<
            ProductPublishedIntegrationEvent,
            ProductPublishedIntegrationEventHandler,
            InventoryDbContext>("inventory.product-published");

        services.AddIdempotentIntegrationEventHandler<
            ProductDiscontinuedIntegrationEvent,
            ProductDiscontinuedIntegrationEventHandler,
            InventoryDbContext>("inventory.product-discontinued");

        services.AddIdempotentIntegrationEventHandler<
            OrderPlacedIntegrationEvent,
            OrderPlacedIntegrationEventHandler,
            InventoryDbContext>("inventory.order-placed");

        services.AddIdempotentIntegrationEventHandler<
            OrderCancelledIntegrationEvent,
            OrderCancelledIntegrationEventHandler,
            InventoryDbContext>("inventory.order-cancelled");

        services.AddIdempotentIntegrationEventHandler<
            ShipmentDispatchedIntegrationEvent,
            ShipmentDispatchedIntegrationEventHandler,
            InventoryDbContext>("inventory.shipment-dispatched");

        return services;
    }

    /// <summary>Gives the demo products their opening stock when Inventory provisions them.</summary>
    public static void EnableDemoOpeningStock(this IServiceProvider services) =>
        services.GetRequiredService<DemoOpeningStock>().Enable();

    public static IEndpointRouteBuilder MapInventoryEndpoints(this IEndpointRouteBuilder app)
    {
        GetStockMovementsEndpoint.MapEndpoint(app);
        CancelPurchaseOrderEndpoint.MapEndpoint(app);
        CreatePurchaseOrderEndpoint.MapEndpoint(app);
        GetPurchaseOrdersEndpoint.MapEndpoint(app);
        ReceivePurchaseOrderEndpoint.MapEndpoint(app);
        AdjustStockEndpoint.MapEndpoint(app);
        GetStockByProductEndpoint.MapEndpoint(app);
        GetStockItemsEndpoint.MapEndpoint(app);
        RestockItemEndpoint.MapEndpoint(app);

        return app;
    }
}
