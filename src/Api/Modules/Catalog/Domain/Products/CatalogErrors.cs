using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public static class CatalogErrors
{
    public static Error CategoryNotFound(Guid categoryId) =>
        Error.NotFound("Catalog.CategoryNotFound", $"Category '{categoryId}' was not found.");

    public static readonly Error CategorySlugAlreadyExists =
        Error.Conflict("Catalog.CategorySlugExists", "A category with the same slug already exists.");

    public static Error ProductNotFound(Guid productId) =>
        Error.NotFound("Catalog.ProductNotFound", $"Product '{productId}' was not found.");

    public static Error DuplicateSku(string sku) =>
        Error.Conflict("Catalog.DuplicateSku", $"A product with SKU '{sku}' already exists.");

    public static readonly Error NonPositivePrice =
        Error.Problem("Catalog.NonPositivePrice", "Unit price must be greater than zero.");

    public static readonly Error CannotPublishDiscontinuedProduct =
        Error.Problem("Catalog.CannotPublishDiscontinued", "A discontinued product cannot be republished.");

    public static readonly Error ProductAlreadyPublished =
        Error.Conflict("Catalog.AlreadyPublished", "Product is already active in the catalog.");

    public static readonly Error CannotModifyDiscontinuedProduct =
        Error.Problem("Catalog.ProductDiscontinued", "Discontinued products cannot be modified.");

    public static readonly Error ProductNotActiveForDiscontinue =
        Error.Problem("Catalog.NotActive", "Only active or draft products can be discontinued.");
}
