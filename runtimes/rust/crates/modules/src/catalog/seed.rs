use rust_decimal::Decimal;

use crate::catalog::features::create_category::{CreateCategoryCommand, CreateCategoryHandler};
use crate::catalog::features::create_product::{CreateProductCommand, CreateProductHandler};
use crate::catalog::features::get_categories::GetCategoriesHandler;
use crate::catalog::CatalogModule;

impl CatalogModule {
    /// Seeds the demo B2B catalog once (skipped when categories already exist).
    pub async fn seed_demo_catalog(&self) {
        if let Ok(existing) = GetCategoriesHandler::handle(&self.pool).await {
            if !existing.is_empty() {
                return;
            }
        }

        tracing::info!("Seeding initial B2B catalog and warehouse stock...");

        let compute_cat = CreateCategoryHandler::handle(
            &self.db,
            &self.clock,
            CreateCategoryCommand {
                slug: "compute-nodes".into(),
                name: "Compute & Rack Nodes".into(),
                description: "High-density rack servers and AI inference blade units.".into(),
            },
        )
        .await;

        let network_cat = CreateCategoryHandler::handle(
            &self.db,
            &self.clock,
            CreateCategoryCommand {
                slug: "optical-networking".into(),
                name: "Optical Networking".into(),
                description: "Top-of-rack switches, transceivers, and low-latency interconnects."
                    .into(),
            },
        )
        .await;

        let edge_cat = CreateCategoryHandler::handle(
            &self.db,
            &self.clock,
            CreateCategoryCommand {
                slug: "industrial-edge".into(),
                name: "Industrial Edge Gateways".into(),
                description: "Ruggedized telemetry gateways and DIN-rail sensor controllers."
                    .into(),
            },
        )
        .await;

        if let Ok(cat_id) = compute_cat {
            let _ = CreateProductHandler::handle(
                &self.db,
                &self.clock,
                CreateProductCommand {
                    category_id: cat_id,
                    sku: "SRV-BLADE-X2".into(),
                    name: "Rackmount Blade Server X2 (64-Core)".into(),
                    description: "Dual-socket 2U rackmount compute node with redundant NVMe bays."
                        .into(),
                    unit_price: Decimal::new(425000, 2),
                    currency: "USD".into(),
                    weight_grams: 14800,
                    publish_immediately: true,
                },
            )
            .await;

            let _ = CreateProductHandler::handle(
                &self.db,
                &self.clock,
                CreateProductCommand {
                    category_id: cat_id,
                    sku: "GPU-MOD-H200".into(),
                    name: "Tensor Accelerator Module 141GB".into(),
                    description:
                        "High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation."
                            .into(),
                    unit_price: Decimal::new(890000, 2),
                    currency: "USD".into(),
                    weight_grams: 3200,
                    publish_immediately: true,
                },
            )
            .await;
        }

        if let Ok(cat_id) = network_cat {
            let _ = CreateProductHandler::handle(
                &self.db,
                &self.clock,
                CreateProductCommand {
                    category_id: cat_id,
                    sku: "SW-TOR-400G".into(),
                    name: "32-Port 400GbE Top-of-Rack Switch".into(),
                    description:
                        "Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs.".into(),
                    unit_price: Decimal::new(610000, 2),
                    currency: "USD".into(),
                    weight_grams: 9400,
                    publish_immediately: true,
                },
            )
            .await;

            let _ =
                CreateProductHandler::handle(
                    &self.db,
                    &self.clock,
                    CreateProductCommand {
                        category_id: cat_id,
                        sku: "OPT-QSFP-DD".into(),
                        name: "400G QSFP-DD Optical Transceiver".into(),
                        description:
                            "Single-mode 2km optical transceiver module for data center fabrics."
                                .into(),
                        unit_price: Decimal::new(39000, 2),
                        currency: "USD".into(),
                        weight_grams: 180,
                        publish_immediately: true,
                    },
                )
                .await;
        }

        if let Ok(cat_id) = edge_cat {
            let _ = CreateProductHandler::handle(
                &self.db,
                &self.clock,
                CreateProductCommand {
                    category_id: cat_id,
                    sku: "EDG-GW-PRO".into(),
                    name: "Rugged Industrial Telemetry Gateway".into(),
                    description:
                        "IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA."
                            .into(),
                    unit_price: Decimal::new(115000, 2),
                    currency: "USD".into(),
                    weight_grams: 2100,
                    publish_immediately: true,
                },
            )
            .await;

            let _ = CreateProductHandler::handle(&self.db, &self.clock, CreateProductCommand {
                    category_id: cat_id,
                    sku: "EDG-NPU-MINI".into(),
                    name: "Compact Vision Edge Unit (Draft)".into(),
                    description:
                        "Next-generation DIN-rail optical inspection unit awaiting final QA sign-off."
                            .into(),
                    unit_price: Decimal::new(78000, 2),
                    currency: "USD".into(),
                    weight_grams: 950,
                    publish_immediately: false,
                })
                .await;
        }
    }
}
