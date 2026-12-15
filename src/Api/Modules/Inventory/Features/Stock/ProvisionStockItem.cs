using FluentValidation;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Modules.Catalog.Contracts;
using ModularMonolith.Modules.Inventory.Database;
using ModularMonolith.Modules.Inventory.Domain.Stock;

namespace ModularMonolith.Modules.Inventory.Features.Stock;

public sealed record ProvisionStockItemCommand(
    Guid ProductId,
    string Sku,
    string ProductName);

internal sealed class ProvisionStockItemCommandHandler(
    TimeProvider timeProvider,
    DemoOpeningStock demoOpeningStock,
    IValidator<ProvisionStockItemCommand> validator,
    InventoryDb db)
{
    public async Task<Result> Handle(
        ProvisionStockItemCommand command,
        CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.Session.InTransactionAsync(
            async () =>
            {
                await db.LockProductAsync(command.ProductId, cancellationToken);

                if (await db.StockItemExistsAsync(command.ProductId, cancellationToken))
                {
                    return Result.Success();
                }

                DateTime utcNow = timeProvider.GetUtcNow().UtcDateTime;
                (int openingQuantity, int reorderThreshold) = demoOpeningStock.For(command.Sku);
                (StockItem item, StockMovement? initialMovement) = StockItem.Provision(
                    command.ProductId,
                    command.Sku,
                    command.ProductName,
                    openingQuantity,
                    reorderThreshold,
                    utcNow);

                // product-discontinued was handled before this event: provision the item already discontinued.
                if (await db.WasProductDiscontinuedAsync(command.ProductId, cancellationToken))
                {
                    item.MarkDiscontinued(utcNow);
                }

                if (await db.TryInsertStockItemAsync(item, cancellationToken) && initialMovement is not null)
                {
                    await db.InsertMovementsAsync([initialMovement], cancellationToken);
                }

                return Result.Success();
            },
            cancellationToken);
    }
}

internal sealed class ProvisionStockItemCommandValidator : AbstractValidator<ProvisionStockItemCommand>
{
    public ProvisionStockItemCommandValidator()
    {
        RuleFor(c => c.ProductId).NotEmpty();
        RuleFor(c => c.Sku).NotEmpty();
        RuleFor(c => c.ProductName).NotEmpty();
    }
}

internal sealed class ProductPublishedIntegrationEventHandler(
    ProvisionStockItemCommandHandler handler)
    : IntegrationEventHandler<ProductPublishedIntegrationEvent>
{
    public override async Task Handle(
        ProductPublishedIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
    {
        Result result = await handler.Handle(
            new ProvisionStockItemCommand(
                integrationEvent.ProductId,
                integrationEvent.Sku,
                integrationEvent.Name),
            cancellationToken);

        if (result.IsFailure)
        {
            throw new AppException(nameof(ProvisionStockItemCommand), result.Error);
        }
    }
}
