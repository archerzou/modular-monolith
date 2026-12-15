using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Features.PurchaseOrders;

public sealed record ReceivePurchaseOrderCommand(Guid Id, int Quantity, string ReceiptReference);

internal sealed class ReceivePurchaseOrderCommandHandler(
    TimeProvider clock,
    IValidator<ReceivePurchaseOrderCommand> validator,
    InventoryDb db)
{
    public async Task<Result> Handle(ReceivePurchaseOrderCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(() => ReceiveAsync(command, cancellationToken), cancellationToken);
    }

    private async Task<Result> ReceiveAsync(ReceivePurchaseOrderCommand command, CancellationToken cancellationToken)
    {
        PurchaseOrder? order = await db.GetPurchaseOrderForUpdateAsync(command.Id, cancellationToken);
        if (order is null)
        {
            return PurchaseOrderErrors.NotFound;
        }

        string reference = command.ReceiptReference.Trim();
        if (await db.GetReceiptQuantityAsync(order.Id, reference, cancellationToken) is int previousQuantity)
        {
            return previousQuantity == command.Quantity ? Result.Success() : PurchaseOrderErrors.DuplicateReference;
        }

        DateTime now = clock.GetUtcNow().UtcDateTime;
        StockItem item = await db.GetStockItemForUpdateAsync(order.ProductId, cancellationToken)
            ?? throw new InvalidOperationException($"Purchase order {order.Id} has no stock item.");
        if (item.IsDiscontinued)
        {
            return PurchaseOrderErrors.Discontinued;
        }

        if (item.QuantityOnHand > int.MaxValue - command.Quantity)
        {
            return PurchaseOrderErrors.StockCapacityExceeded;
        }

        Result<PurchaseOrderReceipt> receipt = order.Receive(reference, command.Quantity, now);
        if (receipt is not PurchaseOrderReceipt newReceipt)
        {
            return receipt.Error;
        }

        Result<StockMovement> movement = item.Restock(command.Quantity, reference, now);
        if (movement is not StockMovement restock)
        {
            return movement.Error;
        }

        await db.UpdatePurchaseOrderAsync(order, cancellationToken);
        await db.InsertReceiptAsync(newReceipt, cancellationToken);
        await db.SaveStockAsync([item], [restock], cancellationToken);
        return Result.Success();
    }
}

internal sealed class ReceivePurchaseOrderCommandValidator : AbstractValidator<ReceivePurchaseOrderCommand>
{
    public ReceivePurchaseOrderCommandValidator()
    {
        RuleFor(c => c.Id).NotEmpty();
        RuleFor(c => c.Quantity).InclusiveBetween(1, PurchaseOrder.MaxQuantity);
        RuleFor(c => c.ReceiptReference)
            .Must(reference => !string.IsNullOrWhiteSpace(reference))
            .WithErrorCode(ValidationRules.NotEmpty)
            .WithMessage("Receipt reference is required.")
            .Must(PurchaseOrder.IsValidReceiptReference)
            .WithErrorCode(ValidationRules.MaxLength)
            .WithMessage($"Receipt reference must be at most {PurchaseOrder.ReferenceMaxLength} characters.");
    }
}

internal static class ReceivePurchaseOrderEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/inventory/purchase-orders/{id:guid}/receive", async (
            Guid id,
            Request request,
            ReceivePurchaseOrderCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new ReceivePurchaseOrderCommand(id, request.Quantity, request.ReceiptReference?.Trim() ?? string.Empty), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyInventory)
        .WithTags(Tags.Inventory);
    }

    internal sealed record Request(int Quantity, string? ReceiptReference);
}
