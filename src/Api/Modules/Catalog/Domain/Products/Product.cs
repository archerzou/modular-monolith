using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Catalog.Domain.Products;

public sealed class Product : Entity
{
    private Product()
    {
        Sku = string.Empty;
        Name = string.Empty;
        Description = string.Empty;
        Currency = "USD";
    }

    public Guid Id { get; private set; }

    public Guid CategoryId { get; private set; }

    public string Sku { get; private set; }

    public string Name { get; private set; }

    public string Description { get; private set; }

    public decimal UnitPrice { get; private set; }

    public string Currency { get; private set; }

    public int WeightGrams { get; private set; }

    public ProductStatus Status { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public DateTime UpdatedAtUtc { get; private set; }

    public static Result<Product> CreateDraft(
        Guid categoryId,
        string sku,
        string name,
        string description,
        decimal unitPrice,
        string currency,
        int weightGrams,
        DateTime createdAtUtc)
    {
        decimal roundedPrice = decimal.Round(unitPrice, 2);
        if (roundedPrice <= 0)
        {
            return Result.Failure<Product>(CatalogErrors.NonPositivePrice);
        }

        return new Product
        {
            Id = Guid.CreateVersion7(),
            CategoryId = categoryId,
            Sku = sku.Trim().ToUpperInvariant(),
            Name = name.Trim(),
            Description = description.Trim(),
            UnitPrice = roundedPrice,
            Currency = string.IsNullOrWhiteSpace(currency) ? "USD" : currency.Trim().ToUpperInvariant(),
            WeightGrams = Math.Max(1, weightGrams),
            Status = ProductStatus.Draft,
            CreatedAtUtc = createdAtUtc,
            UpdatedAtUtc = createdAtUtc
        };
    }

    public Result Publish(DateTime utcNow)
    {
        if (Status == ProductStatus.Discontinued)
        {
            return Result.Failure(CatalogErrors.CannotPublishDiscontinuedProduct);
        }

        if (Status == ProductStatus.Active)
        {
            return Result.Failure(CatalogErrors.ProductAlreadyPublished);
        }

        if (UnitPrice <= 0)
        {
            return Result.Failure(CatalogErrors.NonPositivePrice);
        }

        Status = ProductStatus.Active;
        UpdatedAtUtc = utcNow;

        Raise(new ProductPublishedDomainEvent(
            Id,
            Sku,
            Name,
            UnitPrice,
            Currency));

        return Result.Success();
    }

    public Result UpdateDetails(string name, string description, int weightGrams, DateTime utcNow)
    {
        if (Status == ProductStatus.Discontinued)
        {
            return Result.Failure(CatalogErrors.CannotModifyDiscontinuedProduct);
        }

        Name = name.Trim();
        Description = description.Trim();
        WeightGrams = Math.Max(1, weightGrams);
        UpdatedAtUtc = utcNow;

        return Result.Success();
    }

    public Result UpdatePrice(decimal newUnitPrice, DateTime utcNow)
    {
        if (Status == ProductStatus.Discontinued)
        {
            return Result.Failure(CatalogErrors.CannotModifyDiscontinuedProduct);
        }

        decimal rounded = decimal.Round(newUnitPrice, 2);
        if (rounded <= 0)
        {
            return Result.Failure(CatalogErrors.NonPositivePrice);
        }

        if (UnitPrice == rounded)
        {
            return Result.Success();
        }

        decimal previousPrice = UnitPrice;
        UnitPrice = rounded;
        UpdatedAtUtc = utcNow;

        if (Status == ProductStatus.Active)
        {
            Raise(new ProductPriceUpdatedDomainEvent(Id, Sku, previousPrice, UnitPrice, Currency));
        }

        return Result.Success();
    }

    public Result Discontinue(DateTime utcNow)
    {
        if (Status == ProductStatus.Discontinued)
        {
            return Result.Failure(CatalogErrors.ProductNotActiveForDiscontinue);
        }

        bool wasActive = Status == ProductStatus.Active;
        Status = ProductStatus.Discontinued;
        UpdatedAtUtc = utcNow;

        if (wasActive)
        {
            Raise(new ProductDiscontinuedDomainEvent(Id, Sku));
        }

        return Result.Success();
    }
}
