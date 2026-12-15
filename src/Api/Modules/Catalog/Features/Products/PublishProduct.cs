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

public sealed record PublishProductCommand(Guid ProductId);

internal sealed class PublishProductCommandHandler(
    TimeProvider timeProvider,
    IValidator<PublishProductCommand> validator,
    CatalogDb db)
{
    public async Task<Result> Handle(PublishProductCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeProductAsync(
            command.ProductId,
            product => product.Publish(timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class PublishProductCommandValidator : AbstractValidator<PublishProductCommand>
{
    public PublishProductCommandValidator() => RuleFor(c => c.ProductId).NotEmpty();
}

internal static class PublishProductEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/catalog/products/{id:guid}/publish", async (
            Guid id,
            PublishProductCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(new PublishProductCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }
}

internal sealed class ProductPublishedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<ProductPublishedDomainEvent>
{
    public override async Task Handle(
        ProductPublishedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new ProductPublishedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.ProductId,
                domainEvent.Sku,
                domainEvent.Name,
                domainEvent.UnitPrice,
                domainEvent.Currency),
            cancellationToken);
    }
}
