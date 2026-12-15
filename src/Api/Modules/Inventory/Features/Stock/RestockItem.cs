using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Features.Stock;

public sealed record RestockItemCommand(Guid ProductId, int Quantity, string Reference);

internal sealed class RestockItemCommandHandler(
    TimeProvider timeProvider,
    IValidator<RestockItemCommand> validator,
    InventoryDb db)
{
    public async Task<Result> Handle(RestockItemCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                StockItem? item = await db.GetStockItemForUpdateAsync(command.ProductId, cancellationToken);
                if (item is null)
                {
                    return Result.Failure(InventoryErrors.StockItemNotFound(command.ProductId));
                }

                Result<StockMovement> result = item.Restock(command.Quantity, command.Reference, timeProvider.GetUtcNow().UtcDateTime);
                if (result is not StockMovement movement)
                {
                    return result.Error;
                }

                await db.SaveStockAsync([item], [movement], cancellationToken);
                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class RestockItemCommandValidator : AbstractValidator<RestockItemCommand>
{
    public RestockItemCommandValidator()
    {
        RuleFor(c => c.ProductId).NotEmpty();
        RuleFor(c => c.Quantity).GreaterThan(0);
        RuleFor(c => c.Reference).MaximumLength(250);
    }
}

internal static class RestockItemEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/inventory/stock/{productId:guid}/restock", async (
            Guid productId,
            Request request,
            RestockItemCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new RestockItemCommand(productId, request.Quantity, request.Reference ?? string.Empty),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyInventory)
        .WithTags(Tags.Inventory);
    }

    internal sealed record Request(int Quantity, string? Reference);
}
