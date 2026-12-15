mod migrations;
mod shipments_db;

pub use migrations::migrate_shipments_schema;
pub(crate) use migrations::SCHEMA;
pub use shipments_db::ShipmentsDb;

use modular_monolith_common::database::try_active_module_tx;
use uuid::Uuid;

/// Serializes the inbox handlers of one order inside the active inbox transaction, and
/// records (`record_cancellation = true`) or checks whether that order was cancelled.
/// A late `order-stock-reserved` event must never create a shipment for a cancelled order.
pub(crate) async fn lock_order_and_track_cancellation(
    order_id: Uuid,
    record_cancellation: bool,
) -> Result<bool, String> {
    let shared = try_active_module_tx("shipments").ok_or("Missing inbox transaction")?;
    let mut guard = shared.tx.lock().await;
    let tx = guard.as_mut().ok_or("Closed inbox transaction")?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))")
        .bind(order_id)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
    if record_cancellation {
        sqlx::query(
            "INSERT INTO shipments.cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING",
        )
        .bind(order_id)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
        return Ok(true);
    }
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM shipments.cancelled_orders WHERE order_id = $1)",
    )
    .bind(order_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| e.to_string())
}
