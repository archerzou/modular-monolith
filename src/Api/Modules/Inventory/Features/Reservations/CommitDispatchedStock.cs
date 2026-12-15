using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Shipments.Contracts;

namespace ModularMonolith.Modules.Inventory.Features.Reservations;

public sealed record CommitDispatchedStockCommand(Guid OrderId, string ShipmentNumber);

internal sealed class CommitDispatchedStockCommandHandler(
    TimeProvider timeProvider,
    InventoryDb db)
{
    public Task<Result> Handle(
        CommitDispatchedStockCommand command,
        CancellationToken cancellationToken = default) =>
        db.Session.InTransactionAsync(
            async () =>
            {
                // Same per-order lock as reserve and release, so a cancellation and a dispatch never interleave.
                await db.LockOrderAsync(command.OrderId, cancellationToken);

                StockReservation? reservation = await db.GetReservationByOrderAsync(command.OrderId, cancellationToken);
                if (reservation is null || reservation.Status is not (ReservationStatus.Reserved or ReservationStatus.Released))
                {
                    return Result.Success();
                }

                bool wasReleased = reservation.Status == ReservationStatus.Released;
                DateTime utcNow = timeProvider.GetUtcNow().UtcDateTime;
                IReadOnlyDictionary<Guid, StockItem> lockedItems = await db.GetStockItemsForUpdateAsync(
                    [.. reservation.Lines.Select(l => l.ProductId)],
                    cancellationToken);

                reservation.MarkCommitted(utcNow);

                List<StockMovement> movements = [];
                foreach (StockReservationLine line in reservation.Lines)
                {
                    if (lockedItems.TryGetValue(line.ProductId, out StockItem? stockItem))
                    {
                        movements.Add(wasReleased
                            ? stockItem.DispatchReleased(line.Quantity, command.ShipmentNumber, utcNow)
                            : stockItem.CommitDispatch(line.Quantity, command.ShipmentNumber, utcNow));
                    }
                }

                await db.UpdateReservationStatusAsync(reservation, cancellationToken);
                await db.SaveStockAsync([.. lockedItems.Values], movements, cancellationToken);
                return Result.Success();
            },
            cancellationToken);
}

internal sealed class ShipmentDispatchedIntegrationEventHandler(
    CommitDispatchedStockCommandHandler handler)
    : IntegrationEventHandler<ShipmentDispatchedIntegrationEvent>
{
    public override async Task Handle(
        ShipmentDispatchedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new CommitDispatchedStockCommand(integrationEvent.OrderId, integrationEvent.ShipmentNumber),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(CommitDispatchedStockCommand), result.Error);
        }
    }
}
