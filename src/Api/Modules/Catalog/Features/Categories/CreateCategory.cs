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

namespace ModularMonolith.Modules.Catalog.Features.Categories;

public sealed record CreateCategoryCommand(string Slug, string Name, string Description);

internal sealed class CreateCategoryCommandHandler(
    TimeProvider timeProvider,
    IValidator<CreateCategoryCommand> validator,
    CatalogDb db)
{
    public async Task<Result<Guid>> Handle(CreateCategoryCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        string slug = command.Slug.Trim().ToLowerInvariant();
        if (await db.CategorySlugExistsAsync(slug, cancellationToken))
        {
            return Result.Failure<Guid>(CatalogErrors.CategorySlugAlreadyExists);
        }

        Result<Category> categoryResult = Category.Create(
            slug,
            command.Name,
            command.Description,
            timeProvider.GetUtcNow().UtcDateTime);

        if (categoryResult is not Category category)
        {
            return categoryResult.Error;
        }

        try
        {
            await db.InsertCategoryAsync(category, cancellationToken);
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            return Result.Failure<Guid>(CatalogErrors.CategorySlugAlreadyExists);
        }

        return category.Id;
    }
}

internal sealed class CreateCategoryCommandValidator : AbstractValidator<CreateCategoryCommand>
{
    public CreateCategoryCommandValidator()
    {
        RuleFor(c => c.Slug).NotEmpty().MaximumLength(80).Matches("^[a-zA-Z0-9-]+$");
        RuleFor(c => c.Name).NotEmpty().MaximumLength(120);
        RuleFor(c => c.Description).MaximumLength(500);
    }
}

internal static class CreateCategoryEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/catalog/categories", async (
            Request request,
            CreateCategoryCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result<Guid> result = await handler.Handle(
                new CreateCategoryCommand(request.Slug, request.Name, request.Description ?? string.Empty),
                cancellationToken);

            return result.Match(
                id => Results.Created($"/api/catalog/categories/{id}", new { categoryId = id }),
                ApiResults.Problem);
        })
        .RequirePermission(Permissions.ModifyCatalog)
        .WithTags(Tags.Catalog);
    }

    internal sealed record Request(string Slug, string Name, string? Description);
}
