import { type DomainError, Errors } from "../../../../common/domain/index.js";

export const CatalogErrors = {
  categoryNotFound(categoryId: string): DomainError {
    return Errors.notFound("Catalog.CategoryNotFound", `Category '${categoryId}' was not found.`);
  },
  categorySlugAlreadyExists: Errors.conflict(
    "Catalog.CategorySlugExists",
    "A category with the same slug already exists.",
  ),
  productNotFound(productId: string): DomainError {
    return Errors.notFound("Catalog.ProductNotFound", `Product '${productId}' was not found.`);
  },
  duplicateSku(sku: string): DomainError {
    return Errors.conflict("Catalog.DuplicateSku", `A product with SKU '${sku}' already exists.`);
  },
  nonPositivePrice: Errors.problem(
    "Catalog.NonPositivePrice",
    "Unit price must be greater than zero.",
  ),
  cannotPublishDiscontinuedProduct: Errors.problem(
    "Catalog.CannotPublishDiscontinued",
    "A discontinued product cannot be republished.",
  ),
  productAlreadyPublished: Errors.conflict(
    "Catalog.AlreadyPublished",
    "Product is already active in the catalog.",
  ),
  cannotModifyDiscontinuedProduct: Errors.problem(
    "Catalog.ProductDiscontinued",
    "Discontinued products cannot be modified.",
  ),
  productNotActiveForDiscontinue: Errors.problem(
    "Catalog.NotActive",
    "Only active or draft products can be discontinued.",
  ),
} as const;
