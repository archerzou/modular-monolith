//! Business modules. Each module is a folder with contracts, domain, features and database
//! parts; other modules may only use its contracts (checked by the architecture tests).

pub mod catalog;
pub mod inventory;
pub mod orders;
pub mod shipments;
pub mod users;
