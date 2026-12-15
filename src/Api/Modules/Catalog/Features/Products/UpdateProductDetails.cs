using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Domain.Products;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record UpdateProductDetailsCommand(
    Guid ProductId,
    string Name,
    string Description,
    int WeightGrams);

internal sealed class UpdateProductDetailsCommandHandler(
    TimeProvider timeProvider,
    IValidator<UpdateProductDetailsCommand> validator,
    CatalogDb db)
{
    public async Task<Result> Handle(
        UpdateProductDetailsCommand command,
        CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeProductAsync(
            command.ProductId,
            product => product.UpdateDetails(
                command.Name,
                command.Description,
                command.WeightGrams,
                timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class UpdateProductDetailsCommandValidator : AbstractValidator<UpdateProductDetailsCommand>
{
    public UpdateProductDetailsCommandValidator()
    {
        RuleFor(c => c.ProductId).NotEmpty();
        RuleFor(c => c.Name).NotEmpty().MaximumLength(200);
        RuleFor(c => c.Description).MaximumLength(2000);
        RuleFor(c => c.WeightGrams).GreaterThan(0);
    }
}

internal static class UpdateProductDetailsEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPut("api/catalog/products/{id:guid}", async (
            Guid id,
            Request request,
            UpdateProductDetailsCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new UpdateProductDetailsCommand(id, request.Name, request.Description ?? string.Empty, request.WeightGrams),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }

    internal sealed record Request(string Name, string? Description, int WeightGrams);
}
