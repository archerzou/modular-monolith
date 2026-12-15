using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Orders.Contracts;
using ModularMonolith.Modules.Shipments.Database;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Features.Shipments;

public sealed record CancelShipmentByOrderCommand(Guid OrderId);

internal sealed class CancelShipmentByOrderCommandHandler(
    TimeProvider timeProvider,
    ShipmentsDb db)
{
    public async Task<Result> Handle(
        CancelShipmentByOrderCommand command,
        CancellationToken cancellationToken = default)
    {
        return await db.Session.InTransactionAsync(
            async () =>
            {
                await db.LockOrderAsync(command.OrderId, cancellationToken);
                await db.RecordCancellationAsync(command.OrderId, cancellationToken);

                Shipment? shipment = await db.GetByOrderForUpdateAsync(command.OrderId, cancellationToken);

                // A shipment that is already dispatched stays active, which preserves warehouse integrity.
                if (shipment is not null && shipment.CancelBeforeDispatch(timeProvider.GetUtcNow().UtcDateTime).IsSuccess)
                {
                    await db.UpdateAsync(shipment, cancellationToken);
                }

                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class OrderCancelledIntegrationEventHandler(
    CancelShipmentByOrderCommandHandler handler)
    : IntegrationEventHandler<OrderCancelledIntegrationEvent>
{
    public override async Task Handle(
        OrderCancelledIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new CancelShipmentByOrderCommand(integrationEvent.OrderId),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(CancelShipmentByOrderCommand), result.Error);
        }
    }
}
