using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Orders.Contracts;

namespace ModularMonolith.Modules.Inventory.Features.Reservations;

public sealed record ReleaseOrderStockCommand(Guid OrderId, string OrderNumber);

internal sealed class ReleaseOrderStockCommandHandler(
    TimeProvider timeProvider,
    InventoryDb db)
{
    public Task<Result> Handle(
        ReleaseOrderStockCommand command,
        CancellationToken cancellationToken = default) =>
        db.Session.InTransactionAsync(
            async () =>
            {
                await db.LockOrderAsync(command.OrderId, cancellationToken);
                await db.RecordCancellationAsync(command.OrderId, cancellationToken);

                StockReservation? reservation = await db.GetReservationByOrderAsync(command.OrderId, cancellationToken);
                if (reservation is null || reservation.Status != ReservationStatus.Reserved)
                {
                    return Result.Success();
                }

                DateTime utcNow = timeProvider.GetUtcNow().UtcDateTime;
                IReadOnlyDictionary<Guid, StockItem> lockedItems = await db.GetStockItemsForUpdateAsync(
                    [.. reservation.Lines.Select(l => l.ProductId)],
                    cancellationToken);

                if (!reservation.MarkReleased(utcNow))
                {
                    return Result.Success();
                }

                List<StockMovement> movements = [];
                foreach (StockReservationLine line in reservation.Lines)
                {
                    if (lockedItems.TryGetValue(line.ProductId, out StockItem? stockItem))
                    {
                        movements.Add(stockItem.ReleaseReservation(line.Quantity, command.OrderNumber, utcNow));
                    }
                }

                await db.UpdateReservationStatusAsync(reservation, cancellationToken);
                await db.SaveStockAsync([.. lockedItems.Values], movements, cancellationToken);
                return Result.Success();
            },
            cancellationToken);
}

internal sealed class OrderCancelledIntegrationEventHandler(
    ReleaseOrderStockCommandHandler handler)
    : IntegrationEventHandler<OrderCancelledIntegrationEvent>
{
    public override async Task Handle(
        OrderCancelledIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new ReleaseOrderStockCommand(integrationEvent.OrderId, integrationEvent.OrderNumber),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(ReleaseOrderStockCommand), result.Error);
        }
    }
}
