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

public sealed record DiscontinueProductCommand(Guid ProductId);

internal sealed class DiscontinueProductCommandHandler(
    TimeProvider timeProvider,
    IValidator<DiscontinueProductCommand> validator,
    CatalogDb db)
{
    public async Task<Result> Handle(DiscontinueProductCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeProductAsync(
            command.ProductId,
            product => product.Discontinue(timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class DiscontinueProductCommandValidator : AbstractValidator<DiscontinueProductCommand>
{
    public DiscontinueProductCommandValidator() => RuleFor(c => c.ProductId).NotEmpty();
}

internal static class DiscontinueProductEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/catalog/products/{id:guid}/discontinue", async (
            Guid id,
            DiscontinueProductCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(new DiscontinueProductCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }
}

internal sealed class ProductDiscontinuedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<ProductDiscontinuedDomainEvent>
{
    public override async Task Handle(
        ProductDiscontinuedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new ProductDiscontinuedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.ProductId,
                domainEvent.Sku),
            cancellationToken);
    }
}
