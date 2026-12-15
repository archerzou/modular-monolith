using System.Text;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Inventory.Contracts;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Reservations;
using ModularMonolith.Modules.Inventory.Domain.Stock;
using ModularMonolith.Modules.Orders.Contracts;

namespace ModularMonolith.Modules.Inventory.Features.Reservations;

public sealed record ReserveOrderStockCommand(
    Guid OrderId,
    string OrderNumber,
    string RecipientName,
    string ShippingStreet,
    string ShippingCity,
    string ShippingCountry,
    string ShippingPostalCode,
    IReadOnlyCollection<ReserveOrderStockLine> Lines,
    Guid? CustomerId = null);

public sealed record ReserveOrderStockLine(Guid ProductId, string Sku, string ProductName, int Quantity);

internal sealed class ReserveOrderStockCommandHandler(
    TimeProvider timeProvider,
    InventoryDb db)
{
    /// <summary>The width of <c>rejection_reason</c> in <c>inventory.stock_reservations</c> and <c>orders.orders</c>.</summary>
    internal const int MaxRejectionReasonLength = 1000;

    public Task<Result> Handle(
        ReserveOrderStockCommand command,
        CancellationToken cancellationToken = default) =>
        db.Session.InTransactionAsync(() => ReserveAsync(command, cancellationToken), cancellationToken);

    private async Task<Result> ReserveAsync(ReserveOrderStockCommand command, CancellationToken cancellationToken)
    {
        await db.LockOrderAsync(command.OrderId, cancellationToken);
        if (await db.WasOrderCancelledAsync(command.OrderId, cancellationToken))
        {
            return Result.Success();
        }

        if (await db.ReservationExistsAsync(command.OrderId, cancellationToken))
        {
            return Result.Success();
        }

        DateTime utcNow = timeProvider.GetUtcNow().UtcDateTime;
        Guid[] distinctProductIds = command.Lines
            .Select(l => l.ProductId)
            .Distinct()
            .OrderBy(id => id)
            .ToArray();

        IReadOnlyDictionary<Guid, StockItem> lockedItems =
            await db.GetStockItemsForUpdateAsync(distinctProductIds, cancellationToken);

        // First verify availability across all lines before mutating
        List<string> shortages = [];
        foreach (ReserveOrderStockLine line in command.Lines)
        {
            if (!lockedItems.TryGetValue(line.ProductId, out StockItem? stockItem))
            {
                shortages.Add($"SKU '{line.Sku}' has not been provisioned in warehouse inventory.");
                continue;
            }

            if (stockItem.AvailableQuantity < line.Quantity)
            {
                shortages.Add(
                    $"SKU '{line.Sku}' requested {line.Quantity} but only {stockItem.AvailableQuantity} available.");
            }
        }

        if (shortages.Count > 0)
        {
            StockReservation rejected = StockReservation.CreateRejected(
                command.OrderId,
                command.OrderNumber,
                command.RecipientName,
                DescribeShortages(shortages),
                utcNow);

            await db.InsertReservationAsync(rejected, cancellationToken);
            return Result.Success();
        }

        List<ReservedLineSnapshot> reservedSnapshots = [];
        List<StockMovement> movements = [];
        foreach (ReserveOrderStockLine line in command.Lines)
        {
            StockItem stockItem = lockedItems[line.ProductId];
            Result<StockMovement> reserveResult = stockItem.Reserve(line.Quantity, command.OrderNumber, utcNow);
            if (reserveResult is not StockMovement reserveMovement)
            {
                return reserveResult.Error;
            }

            movements.Add(reserveMovement);
            reservedSnapshots.Add(new ReservedLineSnapshot(
                line.ProductId,
                stockItem.Sku,
                stockItem.ProductName,
                line.Quantity));
        }

        StockReservation reservation = StockReservation.CreateReserved(
            command.OrderId,
            command.OrderNumber,
            command.RecipientName,
            command.ShippingStreet,
            command.ShippingCity,
            command.ShippingCountry,
            command.ShippingPostalCode,
            reservedSnapshots,
            utcNow,
            command.CustomerId);

        await db.SaveStockAsync([.. lockedItems.Values], movements, cancellationToken);
        await db.InsertReservationAsync(reservation, cancellationToken);

        return Result.Success();
    }

    /// <summary>
    /// Joins one sentence per short line. When they do not all fit in <see cref="MaxRejectionReasonLength"/>, keeps
    /// as many whole sentences as fit and ends with how many lines were left out.
    /// </summary>
    internal static string DescribeShortages(List<string> shortages)
    {
        string reason = string.Join(" ", shortages);
        if (reason.Length <= MaxRejectionReasonLength)
        {
            return reason;
        }

        StringBuilder summary = new();
        int shown = 0;
        while (shown < shortages.Count)
        {
            string next = summary.Length == 0 ? shortages[shown] : $" {shortages[shown]}";
            string omittedIfStoppedHere = $" {MoreLinesShort(shortages.Count - shown - 1)}";
            if (summary.Length + next.Length + omittedIfStoppedHere.Length > MaxRejectionReasonLength)
            {
                break;
            }

            summary.Append(next);
            shown++;
        }

        string omitted = MoreLinesShort(shortages.Count - shown);
        return summary.Length == 0 ? omitted : summary.Append(' ').Append(omitted).ToString();

        static string MoreLinesShort(int count) =>
            count == 1 ? "1 more line cannot be reserved." : $"{count} more lines cannot be reserved.";
    }
}

internal sealed class OrderStockRejectedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<OrderStockRejectedDomainEvent>
{
    public override async Task Handle(
        OrderStockRejectedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new OrderStockRejectedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.OrderId,
                domainEvent.OrderNumber,
                domainEvent.Reason),
            cancellationToken);
    }
}

internal sealed class OrderStockReservedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<OrderStockReservedDomainEvent>
{
    public override async Task Handle(
        OrderStockReservedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        ReservedOrderLineContract[] lines = domainEvent.ReservedItems
            .Select(i => new ReservedOrderLineContract(i.ProductId, i.Sku, i.ProductName, i.Quantity))
            .ToArray();

        await eventBus.PublishAsync(
            new OrderStockReservedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.OrderId,
                domainEvent.OrderNumber,
                domainEvent.RecipientName,
                domainEvent.ShippingStreet,
                domainEvent.ShippingCity,
                domainEvent.ShippingCountry,
                domainEvent.ShippingPostalCode,
                lines,
                domainEvent.CustomerId),
            cancellationToken);
    }
}

internal sealed class OrderPlacedIntegrationEventHandler(
    ReserveOrderStockCommandHandler handler)
    : IntegrationEventHandler<OrderPlacedIntegrationEvent>
{
    public override async Task Handle(
        OrderPlacedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        ReserveOrderStockLine[] lines = integrationEvent.Items
            .Select(i => new ReserveOrderStockLine(i.ProductId, i.Sku, i.ProductName, i.Quantity))
            .ToArray();

        Result result = await handler.Handle(
            new ReserveOrderStockCommand(
                integrationEvent.OrderId,
                integrationEvent.OrderNumber,
                integrationEvent.RecipientName ?? integrationEvent.CustomerName,
                integrationEvent.ShippingStreet,
                integrationEvent.ShippingCity,
                integrationEvent.ShippingCountry,
                integrationEvent.ShippingPostalCode,
                lines,
                integrationEvent.CustomerId),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(ReserveOrderStockCommand), result.Error);
        }
    }
}
