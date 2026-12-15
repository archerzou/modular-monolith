using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Catalog.Database;
using ModularMonolith.Modules.Catalog.Domain.Categories;
using ModularMonolith.Modules.Catalog.Domain.Products;
using Npgsql;

namespace ModularMonolith.Modules.Catalog.Features.Products;

public sealed record CreateProductCommand(
    Guid CategoryId,
    string Sku,
    string Name,
    string Description,
    decimal UnitPrice,
    string Currency,
    int WeightGrams,
    bool PublishImmediately);

internal sealed class CreateProductCommandHandler(
    TimeProvider timeProvider,
    IValidator<CreateProductCommand> validator,
    CatalogDb db)
{
    public async Task<Result<Guid>> Handle(CreateProductCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        if (!await db.CategoryExistsAsync(command.CategoryId, cancellationToken))
        {
            return Result.Failure<Guid>(CatalogErrors.CategoryNotFound(command.CategoryId));
        }

        string normalizedSku = command.Sku.Trim().ToUpperInvariant();
        if (await db.SkuExistsAsync(normalizedSku, cancellationToken))
        {
            return Result.Failure<Guid>(CatalogErrors.DuplicateSku(normalizedSku));
        }

        DateTime now = timeProvider.GetUtcNow().UtcDateTime;
        Result<Product> productResult = Product.CreateDraft(
            command.CategoryId,
            normalizedSku,
            command.Name,
            command.Description,
            command.UnitPrice,
            command.Currency,
            command.WeightGrams,
            now);

        if (productResult is not Product product)
        {
            return productResult.Error;
        }

        if (command.PublishImmediately)
        {
            Result publishResult = product.Publish(now);
            if (publishResult.IsFailure)
            {
                return Result.Failure<Guid>(publishResult.Error);
            }
        }

        try
        {
            await db.Session.InTransactionAsync(() => db.InsertProductAsync(product, cancellationToken), cancellationToken);
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return Result.Failure<Guid>(CatalogErrors.DuplicateSku(normalizedSku));
        }

        return product.Id;
    }
}

internal sealed class CreateProductCommandValidator : AbstractValidator<CreateProductCommand>
{
    public CreateProductCommandValidator()
    {
        RuleFor(c => c.CategoryId).NotEmpty();
        RuleFor(c => c.Sku).NotEmpty().MaximumLength(40).Matches("^[a-zA-Z0-9-]+$");
        RuleFor(c => c.Name).NotEmpty().MaximumLength(200);
        RuleFor(c => c.Description).MaximumLength(2000);
        RuleFor(c => c.UnitPrice).GreaterThan(0)
            .Must(price => decimal.Round(price, 2) > 0)
            .WithErrorCode(ValidationRules.GreaterThan)
            .WithMessage("Unit price must be at least 0.01 once rounded to cents.");
        RuleFor(c => c.Currency).NotEmpty().Length(3);
        RuleFor(c => c.WeightGrams).GreaterThan(0);
    }
}

internal static class CreateProductEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/catalog/products", async (
            Request request,
            CreateProductCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<Guid> result = await handler.Handle(
                new CreateProductCommand(
                    request.CategoryId,
                    request.Sku,
                    request.Name,
                    request.Description ?? string.Empty,
                    request.UnitPrice,
                    request.Currency ?? "USD",
                    request.WeightGrams,
                    request.PublishImmediately),
                cancellationToken);

            return result.Match(
                id => Results.Created($"/api/catalog/products/{id}", new { productId = id }),
                ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }

    internal sealed record Request(
        Guid CategoryId,
        string Sku,
        string Name,
        string? Description,
        decimal UnitPrice,
        string? Currency,
        int WeightGrams,
        bool PublishImmediately = true);
}
