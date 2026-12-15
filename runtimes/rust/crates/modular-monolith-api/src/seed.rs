//! Demo personas and the Development-only demo workspace seed.

use std::time::{Duration, Instant};

use modular_monolith_common::event_bus::EventBusDiagnostics;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_modules::catalog::CatalogModule;
use modular_monolith_modules::users::{DemoUser, UsersModule};
use serde::Serialize;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoPersonaDescriptor {
    pub label: &'static str,
    pub role: &'static str,
    pub email: &'static str,
    pub password: &'static str,
    pub first_name: &'static str,
    pub last_name: &'static str,
    pub summary: &'static str,
}

pub const DEMO_PERSONAS: &[DemoPersonaDescriptor] = &[
    DemoPersonaDescriptor {
        label: "Platform Admin",
        role: "Admin",
        email: "admin@example.com",
        password: "Demo!Admin123",
        first_name: "Elena",
        last_name: "Vance",
        summary:
            "Full access across Users, Catalog, Inventory, Orders, Shipments, and System telemetry.",
    },
    DemoPersonaDescriptor {
        label: "Catalog Manager",
        role: "CatalogManager",
        email: "catalog@example.com",
        password: "Demo!Catalog123",
        first_name: "Marcus",
        last_name: "Chen",
        summary: "Manages categories, SKUs, pricing, and product lifecycle transitions.",
    },
    DemoPersonaDescriptor {
        label: "Warehouse Operator",
        role: "WarehouseOperator",
        email: "warehouse@example.com",
        password: "Demo!Warehouse123",
        first_name: "Sora",
        last_name: "Takahashi",
        summary:
            "Manages warehouse stock, restocks, picking, packing, carrier dispatch, and delivery.",
    },
    DemoPersonaDescriptor {
        label: "B2B Buyer",
        role: "Customer",
        email: "buyer@example.com",
        password: "Demo!Buyer123",
        first_name: "Liam",
        last_name: "O'Connor",
        summary: "Browses active SKUs, submits purchase orders, and tracks or cancels orders.",
    },
];

pub(crate) async fn seed_demo_workspace(
    users: &UsersModule,
    catalog: &CatalogModule,
    diagnostics: &EventBusDiagnostics,
    outboxes: &[Arc<OutboxProcessor>],
) {
    let demo_users: Vec<DemoUser<'_>> = DEMO_PERSONAS
        .iter()
        .map(|p| DemoUser {
            email: p.email,
            password: p.password,
            first_name: p.first_name,
            last_name: p.last_name,
            role: p.role,
        })
        .collect();
    users.seed_demo_users(&demo_users).await;
    catalog.seed_demo_catalog().await;
    wait_for_seed_drain(diagnostics, outboxes).await;
}

/// Waits (up to 5 s) until every outbox is idle and the bus has no work in flight.
async fn wait_for_seed_drain(diagnostics: &EventBusDiagnostics, outboxes: &[Arc<OutboxProcessor>]) {
    let start = Instant::now();
    tokio::time::sleep(Duration::from_millis(80)).await;
    while start.elapsed() < Duration::from_secs(5) {
        if !outboxes.iter().any(|o| o.is_busy())
            && diagnostics.wait_for_idle(Duration::from_millis(200)).await
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}
