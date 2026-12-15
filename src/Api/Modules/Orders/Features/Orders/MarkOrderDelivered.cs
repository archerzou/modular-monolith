using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;
using ModularMonolith.Modules.Shipments.Contracts;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record MarkOrderDeliveredCommand(Guid OrderId);

internal sealed class MarkOrderDeliveredCommandHandler(
    TimeProvider timeProvider,
    OrdersDb db)
{
    public Task<Result> Handle(MarkOrderDeliveredCommand command, CancellationToken cancellationToken = default) =>
        db.ApplySagaChangeAsync(command.OrderId, order => order.MarkDelivered(timeProvider.GetUtcNow().UtcDateTime), cancellationToken);
}

internal sealed class ShipmentDeliveredIntegrationEventHandler(
    MarkOrderDeliveredCommandHandler handler)
    : IntegrationEventHandler<ShipmentDeliveredIntegrationEvent>
{
    public override async Task Handle(
        ShipmentDeliveredIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new MarkOrderDeliveredCommand(integrationEvent.OrderId),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(MarkOrderDeliveredCommand), result.Error);
        }
    }
}
