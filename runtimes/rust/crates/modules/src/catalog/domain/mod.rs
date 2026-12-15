mod catalog_errors;
pub mod categories;
pub mod products;

pub use catalog_errors::CatalogErrors;
pub use categories::Category;
pub use products::{
    Product, ProductDiscontinuedDomainEvent, ProductPriceUpdatedDomainEvent,
    ProductPublishedDomainEvent, ProductStatus,
};
