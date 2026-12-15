using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;

namespace ModularMonolith.Modules.Inventory.Features.PurchaseOrders;

public sealed record CancelPurchaseOrderCommand(Guid Id);

internal sealed class CancelPurchaseOrderCommandHandler(
    TimeProvider clock,
    IValidator<CancelPurchaseOrderCommand> validator,
    InventoryDb db)
{
    public async Task<Result> Handle(CancelPurchaseOrderCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                PurchaseOrder? order = await db.GetPurchaseOrderForUpdateAsync(command.Id, cancellationToken);
                if (order is null)
                {
                    return PurchaseOrderErrors.NotFound;
                }

                Result result = order.Cancel(clock.GetUtcNow().UtcDateTime);
                if (result.IsSuccess)
                {
                    await db.UpdatePurchaseOrderAsync(order, cancellationToken);
                }

                return result;
            },
            cancellationToken);
    }
}

internal sealed class CancelPurchaseOrderCommandValidator : AbstractValidator<CancelPurchaseOrderCommand>
{
    public CancelPurchaseOrderCommandValidator()
    {
        RuleFor(c => c.Id).NotEmpty();
    }
}

internal static class CancelPurchaseOrderEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/inventory/purchase-orders/{id:guid}/cancel", async (
            Guid id,
            CancelPurchaseOrderCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new CancelPurchaseOrderCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyInventory)
        .WithTags(Tags.Inventory);
    }
}
