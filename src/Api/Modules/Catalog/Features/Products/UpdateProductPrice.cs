using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog.Contracts;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record UpdateProductPriceCommand(Guid ProductId, decimal UnitPrice);

internal sealed class UpdateProductPriceCommandHandler(
    TimeProvider timeProvider,
    IValidator<UpdateProductPriceCommand> validator,
    CatalogDb db)
{
    public async Task<Result> Handle(UpdateProductPriceCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeProductAsync(
            command.ProductId,
            product => product.UpdatePrice(command.UnitPrice, timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class UpdateProductPriceCommandValidator : AbstractValidator<UpdateProductPriceCommand>
{
    public UpdateProductPriceCommandValidator()
    {
        RuleFor(c => c.ProductId).NotEmpty();
        RuleFor(c => c.UnitPrice).GreaterThan(0)
            .Must(price => decimal.Round(price, 2) > 0)
            .WithErrorCode(ValidationRules.GreaterThan)
            .WithMessage("Unit price must be at least 0.01 once rounded to cents.");
    }
}

internal static class UpdateProductPriceEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPut("api/catalog/products/{id:guid}/price", async (
            Guid id,
            Request request,
            UpdateProductPriceCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new UpdateProductPriceCommand(id, request.UnitPrice),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }

    internal sealed record Request(decimal UnitPrice);
}

internal sealed class ProductPriceUpdatedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<ProductPriceUpdatedDomainEvent>
{
    public override async Task Handle(
        ProductPriceUpdatedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new ProductPriceUpdatedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.ProductId,
                domainEvent.Sku,
                domainEvent.PreviousUnitPrice,
                domainEvent.NewUnitPrice,
                domainEvent.Currency),
            cancellationToken);
    }
}
