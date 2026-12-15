using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Shipments.Contracts;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record MarkOrderShippedCommand(Guid OrderId, string Carrier, string TrackingCode);

internal sealed class MarkOrderShippedCommandHandler(
    TimeProvider timeProvider,
    OrdersDb db)
{
    public Task<Result> Handle(MarkOrderShippedCommand command, CancellationToken cancellationToken = default) =>
        db.ApplySagaChangeAsync(command.OrderId, order => order.MarkShipped(command.Carrier, command.TrackingCode, timeProvider.GetUtcNow().UtcDateTime), cancellationToken);
}

internal sealed class ShipmentDispatchedIntegrationEventHandler(
    MarkOrderShippedCommandHandler handler)
    : IntegrationEventHandler<ShipmentDispatchedIntegrationEvent>
{
    public override async Task Handle(
        ShipmentDispatchedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new MarkOrderShippedCommand(
                integrationEvent.OrderId,
                integrationEvent.Carrier,
                integrationEvent.TrackingCode),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(MarkOrderShippedCommand), result.Error);
        }
    }
}
