using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Shipments.Contracts;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record MarkOrderFulfilmentStartedCommand(Guid OrderId);

internal sealed class MarkOrderFulfilmentStartedCommandHandler(
    TimeProvider timeProvider,
    OrdersDb db)
{
    public Task<Result> Handle(MarkOrderFulfilmentStartedCommand command, CancellationToken cancellationToken = default) =>
        db.ApplySagaChangeAsync(command.OrderId, order => order.MarkFulfilmentStarted(timeProvider.GetUtcNow().UtcDateTime), cancellationToken);
}

internal sealed class ShipmentFulfilmentStartedIntegrationEventHandler(
    MarkOrderFulfilmentStartedCommandHandler handler)
    : IntegrationEventHandler<ShipmentFulfilmentStartedIntegrationEvent>
{
    public override Task Handle(
        ShipmentFulfilmentStartedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default) =>
        handler.Handle(new MarkOrderFulfilmentStartedCommand(integrationEvent.OrderId), cancellationToken);
}
