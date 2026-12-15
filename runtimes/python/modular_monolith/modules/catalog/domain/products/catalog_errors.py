from __future__ import annotations

from uuid import UUID

from modular_monolith.common.domain import Error


class CatalogErrors:
    CATEGORY_SLUG_EXISTS = Error.conflict(
        "Catalog.CategorySlugExists",
        "A category with the same slug already exists.",
    )
    NON_POSITIVE_PRICE = Error.problem(
        "Catalog.NonPositivePrice",
        "Unit price must be greater than zero.",
    )
    CANNOT_PUBLISH_DISCONTINUED = Error.problem(
        "Catalog.CannotPublishDiscontinued",
        "A discontinued product cannot be republished.",
    )
    ALREADY_PUBLISHED = Error.conflict(
        "Catalog.AlreadyPublished",
        "Product is already active in the catalog.",
    )
    PRODUCT_DISCONTINUED = Error.problem(
        "Catalog.ProductDiscontinued",
        "Discontinued products cannot be modified.",
    )
    NOT_ACTIVE = Error.problem(
        "Catalog.NotActive",
        "Only active or draft products can be discontinued.",
    )

    @staticmethod
    def category_not_found(category_id: UUID) -> Error:
        return Error.not_found("Catalog.CategoryNotFound", f"Category '{category_id}' was not found.")

    @staticmethod
    def product_not_found(product_id: UUID) -> Error:
        return Error.not_found("Catalog.ProductNotFound", f"Product '{product_id}' was not found.")

    @staticmethod
    def duplicate_sku(sku: str) -> Error:
        return Error.conflict("Catalog.DuplicateSku", f"A product with SKU '{sku}' already exists.")
