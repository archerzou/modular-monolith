using FluentValidation;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModularMonolith.Common;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Inventory.Contracts;
using ModularMonolith.Modules.Orders.Contracts;
using ModularMonolith.Modules.Shipments.Database;
using ModularMonolith.Modules.Shipments.Domain.Shipments;
using ModularMonolith.Modules.Shipments.Features.Shipments;

namespace ModularMonolith.Modules.Shipments;

public static class ShipmentsModule
{
    public static IServiceCollection AddShipmentsModule(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        services.AddScoped<ShipmentsDb>();
        services.AddScoped<CancelShipmentByOrderCommandHandler>();
        services.AddScoped<ConfirmShipmentDeliveryCommandHandler>();
        services.AddScoped<CreateShipmentForOrderCommandHandler>();
        services.AddScoped<DispatchShipmentCommandHandler>();
        services.AddScoped<GetShipmentByIdQueryHandler>();
        services.AddScoped<GetShipmentsQueryHandler>();
        services.AddScoped<MarkShipmentPackedCommandHandler>();
        services.AddScoped<StartShipmentPickingCommandHandler>();

        services.AddSingleton<IValidator<ConfirmShipmentDeliveryCommand>, ConfirmShipmentDeliveryCommandValidator>();
        services.AddSingleton<IValidator<DispatchShipmentCommand>, DispatchShipmentCommandValidator>();
        services.AddSingleton<IValidator<MarkShipmentPackedCommand>, MarkShipmentPackedCommandValidator>();
        services.AddSingleton<IValidator<StartShipmentPickingCommand>, StartShipmentPickingCommandValidator>();

        services.AddScoped<IDomainEventHandler<ShipmentDeliveredDomainEvent>, ShipmentDeliveredDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<ShipmentDispatchedDomainEvent>, ShipmentDispatchedDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<ShipmentFulfilmentStartedDomainEvent>, ShipmentFulfilmentStartedDomainEventHandler>();

        services.AddModuleDatabase<ShipmentsDbContext>(moduleName: "Shipments", schemaName: Schemas.Shipments);

        services.AddIdempotentIntegrationEventHandler<
            OrderStockReservedIntegrationEvent,
            OrderStockReservedIntegrationEventHandler,
            ShipmentsDbContext>("shipments.order-stock-reserved");

        services.AddIdempotentIntegrationEventHandler<
            OrderCancelledIntegrationEvent,
            OrderCancelledIntegrationEventHandler,
            ShipmentsDbContext>("shipments.order-cancelled");

        return services;
    }

    public static IEndpointRouteBuilder MapShipmentsEndpoints(this IEndpointRouteBuilder app)
    {
        ConfirmShipmentDeliveryEndpoint.MapEndpoint(app);
        DispatchShipmentEndpoint.MapEndpoint(app);
        GetShipmentByIdEndpoint.MapEndpoint(app);
        GetShipmentsEndpoint.MapEndpoint(app);
        MarkShipmentPackedEndpoint.MapEndpoint(app);
        StartShipmentPickingEndpoint.MapEndpoint(app);

        return app;
    }
}
