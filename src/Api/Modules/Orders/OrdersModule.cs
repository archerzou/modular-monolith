using FluentValidation;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModularMonolith.Common;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Inventory.Contracts;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Orders.Features.Customers;
using ModularMonolith.Modules.Orders.Features.Orders;
using ModularMonolith.Modules.Shipments.Contracts;
using ModularMonolith.Modules.Users.Contracts;

namespace ModularMonolith.Modules.Orders;

public static class OrdersModule
{
    public static IServiceCollection AddOrdersModule(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        services.AddScoped<OrdersDb>();
        services.AddScoped<CancelOrderCommandHandler>();
        services.AddScoped<ConfirmOrderStockCommandHandler>();
        services.AddScoped<GetOrderByIdQueryHandler>();
        services.AddScoped<GetOrdersOverviewQueryHandler>();
        services.AddScoped<GetOrdersQueryHandler>();
        services.AddScoped<MarkOrderDeliveredCommandHandler>();
        services.AddScoped<MarkOrderFulfilmentStartedCommandHandler>();
        services.AddScoped<MarkOrderShippedCommandHandler>();
        services.AddScoped<PlaceOrderCommandHandler>();
        services.AddScoped<RejectOrderStockCommandHandler>();
        services.AddScoped<UpsertCustomerCommandHandler>();

        services.AddSingleton<IValidator<CancelOrderCommand>, CancelOrderCommandValidator>();
        services.AddSingleton<IValidator<PlaceOrderCommand>, PlaceOrderCommandValidator>();

        services.AddScoped<IDomainEventHandler<OrderCancelledDomainEvent>, OrderCancelledDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<OrderPlacedDomainEvent>, OrderPlacedDomainEventHandler>();

        services.AddModuleDatabase<OrdersDbContext>(moduleName: "Orders", schemaName: Schemas.Orders);

        services.AddIdempotentIntegrationEventHandler<
            UserRegisteredIntegrationEvent,
            UserRegisteredIntegrationEventHandler,
            OrdersDbContext>("orders.user-registered");

        services.AddIdempotentIntegrationEventHandler<
            UserProfileUpdatedIntegrationEvent,
            UserProfileUpdatedIntegrationEventHandler,
            OrdersDbContext>("orders.user-profile-updated");

        services.AddIdempotentIntegrationEventHandler<
            OrderStockReservedIntegrationEvent,
            OrderStockReservedIntegrationEventHandler,
            OrdersDbContext>("orders.order-stock-reserved");

        services.AddIdempotentIntegrationEventHandler<
            OrderStockRejectedIntegrationEvent,
            OrderStockRejectedIntegrationEventHandler,
            OrdersDbContext>("orders.order-stock-rejected");

        services.AddIdempotentIntegrationEventHandler<
            ShipmentDispatchedIntegrationEvent,
            ShipmentDispatchedIntegrationEventHandler,
            OrdersDbContext>("orders.shipment-dispatched");

        services.AddIdempotentIntegrationEventHandler<
            ShipmentFulfilmentStartedIntegrationEvent,
            ShipmentFulfilmentStartedIntegrationEventHandler,
            OrdersDbContext>("orders.shipment-fulfilment-started");

        services.AddIdempotentIntegrationEventHandler<
            ShipmentDeliveredIntegrationEvent,
            ShipmentDeliveredIntegrationEventHandler,
            OrdersDbContext>("orders.shipment-delivered");

        return services;
    }

    public static IEndpointRouteBuilder MapOrdersEndpoints(this IEndpointRouteBuilder app)
    {
        CancelOrderEndpoint.MapEndpoint(app);
        GetOrderByIdEndpoint.MapEndpoint(app);
        GetOrdersEndpoint.MapEndpoint(app);
        GetOrdersOverviewEndpoint.MapEndpoint(app);
        PlaceOrderEndpoint.MapEndpoint(app);

        return app;
    }
}
