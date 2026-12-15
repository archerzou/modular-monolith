//! The shared kernel every module and the host build on, organized by concern like .NET's
//! `ModularMonolith.Common`: auth, database, domain, event bus, inbox, outbox, telemetry and web.

pub mod auth;
pub mod database;
pub mod domain;
pub mod event_bus;
pub mod inbox;
pub mod kernel;
pub mod metrics;
pub mod module;
pub mod outbox;
pub mod telemetry;
pub mod web;
