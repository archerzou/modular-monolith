use modular_monolith_common::domain::AppError;
use uuid::Uuid;

pub struct CatalogErrors;

impl CatalogErrors {
    pub fn category_not_found(id: Uuid) -> AppError {
        AppError::not_found(
            "Catalog.CategoryNotFound",
            format!("Category '{id}' was not found."),
        )
    }

    pub fn category_slug_exists() -> AppError {
        AppError::conflict(
            "Catalog.CategorySlugExists",
            "A category with the same slug already exists.",
        )
    }

    pub fn product_not_found(id: Uuid) -> AppError {
        AppError::not_found(
            "Catalog.ProductNotFound",
            format!("Product '{id}' was not found."),
        )
    }

    pub fn duplicate_sku(sku: &str) -> AppError {
        AppError::conflict(
            "Catalog.DuplicateSku",
            format!("A product with SKU '{sku}' already exists."),
        )
    }

    pub fn non_positive_price() -> AppError {
        AppError::problem(
            "Catalog.NonPositivePrice",
            "Unit price must be greater than zero.",
        )
    }

    pub fn cannot_publish_discontinued() -> AppError {
        AppError::problem(
            "Catalog.CannotPublishDiscontinued",
            "A discontinued product cannot be republished.",
        )
    }

    pub fn already_published() -> AppError {
        AppError::conflict(
            "Catalog.AlreadyPublished",
            "Product is already active in the catalog.",
        )
    }

    pub fn cannot_modify_discontinued() -> AppError {
        AppError::problem(
            "Catalog.ProductDiscontinued",
            "Discontinued products cannot be modified.",
        )
    }

    pub fn not_active_for_discontinue() -> AppError {
        AppError::problem(
            "Catalog.NotActive",
            "Only active or draft products can be discontinued.",
        )
    }
}
