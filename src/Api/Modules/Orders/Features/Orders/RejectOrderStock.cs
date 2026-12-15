using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Inventory.Contracts;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record RejectOrderStockCommand(Guid OrderId, string Reason);

internal sealed class RejectOrderStockCommandHandler(
    TimeProvider timeProvider,
    OrdersDb db)
{
    public Task<Result> Handle(RejectOrderStockCommand command, CancellationToken cancellationToken = default) =>
        db.ApplySagaChangeAsync(command.OrderId, order => order.RejectNoStock(command.Reason, timeProvider.GetUtcNow().UtcDateTime), cancellationToken);
}

internal sealed class OrderStockRejectedIntegrationEventHandler(
    RejectOrderStockCommandHandler handler)
    : IntegrationEventHandler<OrderStockRejectedIntegrationEvent>
{
    public override async Task Handle(
        OrderStockRejectedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new RejectOrderStockCommand(integrationEvent.OrderId, integrationEvent.Reason),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(RejectOrderStockCommand), result.Error);
        }
    }
}
