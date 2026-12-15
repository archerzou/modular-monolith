mod catalog_db;
mod migrations;

pub use catalog_db::CatalogDb;
pub use migrations::migrate_catalog_schema;
pub(crate) use migrations::SCHEMA;
