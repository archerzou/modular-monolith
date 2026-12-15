using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Catalog.Domain.Categories;
using ModularMonolith.Modules.Catalog.Domain.Products;
using Xunit;

namespace ModularMonolith.UnitTests.Domain;

public sealed class CatalogDomainTests
{
    private static readonly DateTime Now = new(2026, 12, 3, 12, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void Category_Create_ValidatesAndNormalizesFields()
    {
        Assert.True(Category.Create("  ", "Valid Name", "Desc", Now).IsFailure);
        Assert.True(Category.Create("valid-slug", "  ", "Desc", Now).IsFailure);

        Result<Category> created = Category.Create("  Compute-Nodes ", " Compute Nodes ", " Rack servers ", Now);
        Assert.True(created.IsSuccess);
        Category category = created.ValueOrThrow;
        Assert.NotEqual(Guid.Empty, category.Id);
        Assert.Equal("compute-nodes", category.Slug);
        Assert.Equal("Compute Nodes", category.Name);
        Assert.Equal("Rack servers", category.Description);
        Assert.Equal(Now, category.CreatedAtUtc);
    }

    [Fact]
    public void Product_CreateDraftPublishUpdatePriceDetailsAndDiscontinue_CoverAllBranches()
    {
        Guid catId = Guid.NewGuid();

        // Blank currency defaults to USD; a negative weight is clamped
        Product draft = Product.CreateDraft(
            catId,
            "  sku-abc  ",
            "  Edge Node ",
            "  Compact unit ",
            99.995m,
            "   ",
            -10,
            Now).ValueOrThrow;

        Assert.Equal("SKU-ABC", draft.Sku);
        Assert.Equal("USD", draft.Currency);
        Assert.Equal(1, draft.WeightGrams);
        Assert.Equal(100.00m, draft.UnitPrice);

        // UpdateDetails on Draft succeeds
        Assert.True(draft.UpdateDetails("Edge Node v2", "Updated desc", 0, Now.AddMinutes(1)).IsSuccess);
        Assert.Equal("Edge Node v2", draft.Name);
        Assert.Equal("Updated desc", draft.Description);
        Assert.Equal(1, draft.WeightGrams);

        // UpdatePrice with non-positive fails, as does a price that rounds to zero cents
        Assert.Equal(CatalogErrors.NonPositivePrice, draft.UpdatePrice(0m, Now).Error);
        Assert.Equal(CatalogErrors.NonPositivePrice, draft.UpdatePrice(0.004m, Now).Error);
        Assert.Equal(CatalogErrors.NonPositivePrice, draft.UpdatePrice(0.005m, Now).Error);
        Assert.Equal(
            CatalogErrors.NonPositivePrice,
            Product.CreateDraft(catId, "SKU-ZERO", "Zero", string.Empty, 0.004m, "USD", 10, Now).Error);

        // UpdatePrice with same rounded value is a no-op
        Assert.True(draft.UpdatePrice(100.00m, Now.AddMinutes(2)).IsSuccess);
        Assert.Empty(draft.DomainEvents);

        // UpdatePrice while Draft updates value without raising ProductPriceUpdatedDomainEvent
        Assert.True(draft.UpdatePrice(120.50m, Now.AddMinutes(3)).IsSuccess);
        Assert.Equal(120.50m, draft.UnitPrice);
        Assert.Empty(draft.DomainEvents);

        // Publish from Draft succeeds
        Assert.True(draft.Publish(Now.AddMinutes(4)).IsSuccess);
        Assert.Equal(ProductStatus.Active, draft.Status);

        // Publishing again fails with AlreadyPublished
        Result republish = draft.Publish(Now.AddMinutes(5));
        Assert.True(republish.IsFailure);
        Assert.Equal(CatalogErrors.ProductAlreadyPublished, republish.Error);

        // UpdatePrice while Active raises ProductPriceUpdatedDomainEvent
        draft.ClearDomainEvents();
        Assert.True(draft.UpdatePrice(150.00m, Now.AddMinutes(6)).IsSuccess);
        ProductPriceUpdatedDomainEvent priceEvent = Assert.Single(draft.DomainEvents.OfType<ProductPriceUpdatedDomainEvent>());
        Assert.Equal(120.50m, priceEvent.PreviousUnitPrice);
        Assert.Equal(150.00m, priceEvent.NewUnitPrice);

        // Discontinue from Active raises ProductDiscontinuedDomainEvent
        draft.ClearDomainEvents();
        Assert.True(draft.Discontinue(Now.AddMinutes(7)).IsSuccess);
        Assert.Single(draft.DomainEvents.OfType<ProductDiscontinuedDomainEvent>());

        // Discontinuing again fails
        Assert.Equal(CatalogErrors.ProductNotActiveForDiscontinue, draft.Discontinue(Now.AddMinutes(8)).Error);

        // Updating details on Discontinued fails
        Assert.Equal(
            CatalogErrors.CannotModifyDiscontinuedProduct,
            draft.UpdateDetails("Nope", "Nope", 10, Now.AddMinutes(9)).Error);

        // Publishing Discontinued fails
        Assert.Equal(
            CatalogErrors.CannotPublishDiscontinuedProduct,
            draft.Publish(Now.AddMinutes(10)).Error);

        // Discontinue from Draft does NOT raise ProductDiscontinuedDomainEvent
        Product draftTwo = Product.CreateDraft(catId, "DRF-2", "Draft 2", "D", 10m, "EUR", 50, Now).ValueOrThrow;
        Assert.True(draftTwo.Discontinue(Now).IsSuccess);
        Assert.Empty(draftTwo.DomainEvents);
    }

    [Fact]
    public void CatalogErrors_FactoryMethods_ReturnExpectedCodesAndTypes()
    {
        Guid id = Guid.NewGuid();
        Assert.Equal(ErrorType.NotFound, CatalogErrors.CategoryNotFound(id).Type);
        Assert.Equal(ErrorType.Conflict, CatalogErrors.CategorySlugAlreadyExists.Type);
        Assert.Equal(ErrorType.NotFound, CatalogErrors.ProductNotFound(id).Type);
        Assert.Equal(ErrorType.Conflict, CatalogErrors.DuplicateSku("SKU-1").Type);
    }
}
