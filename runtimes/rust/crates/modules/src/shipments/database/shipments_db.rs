use std::sync::atomic::Ordering;

use crate::shipments::domain::{Shipment, ShipmentErrors, ShipmentItem, ShipmentStatus};
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::try_active_module_tx;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::shipments::database::SCHEMA;

/// The shipments module database: aggregate persistence and outbox writes.
pub struct ShipmentsDb {
    pub(crate) pool: PgPool,
    pub(crate) wakeup: OutboxWakeupSignal,
}

impl ShipmentsDb {
    pub async fn get_shipment(&self, id: Uuid) -> AppResult<Option<Shipment>> {
        let head_sql = r#"SELECT id, shipment_number, order_id, order_number, recipient_name,
                                 shipping_street, shipping_city, shipping_country, shipping_postal_code,
                                 status, carrier, tracking_code, created_at_utc, updated_at_utc,
                                 dispatched_at_utc, delivered_at_utc
                          FROM shipments.shipments
                          WHERE id = $1"#;
        let items_sql = r#"SELECT id, shipment_id, product_id, sku, product_name, quantity
                           FROM shipments.shipment_items
                           WHERE shipment_id = $1
                           ORDER BY sku ASC"#;

        if let Some(shared) = try_active_module_tx("shipments") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Shipments.TxClosed", "Active tx missing"))?;
            let Some(head) = sqlx::query(head_sql)
                .bind(id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?
            else {
                return Ok(None);
            };
            let item_rows = sqlx::query(items_sql)
                .bind(id)
                .fetch_all(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?;
            return Ok(Some(map_shipment(&head, item_rows)));
        }

        let Some(head) = sqlx::query(head_sql)
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?
        else {
            return Ok(None);
        };
        let item_rows = sqlx::query(items_sql)
            .bind(id)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?;
        Ok(Some(map_shipment(&head, item_rows)))
    }

    pub async fn get_shipment_by_order(&self, order_id: Uuid) -> AppResult<Option<Shipment>> {
        self.load_by_order(
            r#"SELECT id, shipment_number, order_id, order_number, recipient_name,
                      shipping_street, shipping_city, shipping_country, shipping_postal_code,
                      status, carrier, tracking_code, created_at_utc, updated_at_utc,
                      dispatched_at_utc, delivered_at_utc
               FROM shipments.shipments
               WHERE order_id = $1"#,
            order_id,
        )
        .await
    }

    /// The order's shipment under a row lock, so a cancellation waits for a concurrent warehouse
    /// transition and then sees its result. Only meaningful inside [`ShipmentsDb::in_tx`].
    pub async fn get_shipment_by_order_for_update(
        &self,
        order_id: Uuid,
    ) -> AppResult<Option<Shipment>> {
        self.load_by_order(
            r#"SELECT id, shipment_number, order_id, order_number, recipient_name,
                      shipping_street, shipping_city, shipping_country, shipping_postal_code,
                      status, carrier, tracking_code, created_at_utc, updated_at_utc,
                      dispatched_at_utc, delivered_at_utc
               FROM shipments.shipments
               WHERE order_id = $1
               FOR UPDATE"#,
            order_id,
        )
        .await
    }

    /// Runs `fut` inside one shipments transaction, joining the ambient one when there is one.
    pub async fn in_tx<F, T>(&self, fut: F) -> AppResult<T>
    where
        F: std::future::Future<Output = AppResult<T>>,
    {
        run_in_module_tx(&self.pool, SCHEMA, &self.wakeup, fut).await
    }

    async fn load_by_order(
        &self,
        head_sql: &'static str,
        order_id: Uuid,
    ) -> AppResult<Option<Shipment>> {
        let items_sql = r#"SELECT id, shipment_id, product_id, sku, product_name, quantity
                           FROM shipments.shipment_items
                           WHERE shipment_id = $1
                           ORDER BY sku ASC"#;

        if let Some(shared) = try_active_module_tx("shipments") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Shipments.TxClosed", "Active tx missing"))?;
            let Some(head) = sqlx::query(head_sql)
                .bind(order_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?
            else {
                return Ok(None);
            };
            let shipment_id: Uuid = head.get("id");
            let item_rows = sqlx::query(items_sql)
                .bind(shipment_id)
                .fetch_all(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?;
            return Ok(Some(map_shipment(&head, item_rows)));
        }

        let Some(head) = sqlx::query(head_sql)
            .bind(order_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?
        else {
            return Ok(None);
        };
        let shipment_id: Uuid = head.get("id");
        let item_rows = sqlx::query(items_sql)
            .bind(shipment_id)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?;
        Ok(Some(map_shipment(&head, item_rows)))
    }

    pub async fn insert(&self, shipment: &Shipment, customer_id: Option<Uuid>) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("shipments") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Shipments.TxClosed", "Active tx missing"))?;
            write_shipment_insert(tx, shipment, customer_id).await?;
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Shipments.BeginTx", e.to_string()))?;
        write_shipment_insert(&mut tx, shipment, customer_id).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Shipments.CommitTx", e.to_string()))?;
        Ok(())
    }

    /// Applies a warehouse transition with compare-and-set on the status read: the shipment is read
    /// without a lock, and the write only lands if no other request moved it first. The loser gets
    /// `Shipments.ChangedConcurrently` (409) without waiting on a row lock, and a transition the
    /// domain refuses opens no transaction. The lines are not loaded: no transition reads them.
    pub async fn change(
        &self,
        id: Uuid,
        transition: impl FnOnce(&mut Shipment) -> AppResult<()>,
    ) -> AppResult<()> {
        let head = sqlx::query(
            r#"SELECT id, shipment_number, order_id, order_number, recipient_name,
                      shipping_street, shipping_city, shipping_country, shipping_postal_code,
                      status, carrier, tracking_code, created_at_utc, updated_at_utc,
                      dispatched_at_utc, delivered_at_utc
               FROM shipments.shipments
               WHERE id = $1"#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| AppError::failure("Shipments.DbError", e.to_string()))?;
        let Some(head) = head else {
            return Err(ShipmentErrors::not_found(id));
        };
        let mut shipment = map_shipment(&head, Vec::new());
        let read_status = shipment.status;
        transition(&mut shipment)?;
        let events = shipment.take_domain_events();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Shipments.BeginTx", e.to_string()))?;
        let changed = sqlx::query(
            r#"UPDATE shipments.shipments
               SET status = $2,
                   carrier = $3,
                   tracking_code = $4,
                   updated_at_utc = $5,
                   dispatched_at_utc = $6,
                   delivered_at_utc = $7
               WHERE id = $1 AND status = $8"#,
        )
        .bind(shipment.id)
        .bind(shipment.status.as_str())
        .bind(&shipment.carrier)
        .bind(&shipment.tracking_code)
        .bind(shipment.updated_at_utc)
        .bind(shipment.dispatched_at_utc)
        .bind(shipment.delivered_at_utc)
        .bind(read_status.as_str())
        .execute(&mut *tx)
        .await
        .map_err(|e| AppError::failure("Shipments.UpdateFailed", e.to_string()))?
        .rows_affected();
        if changed == 0 {
            return Err(ShipmentErrors::changed_concurrently(id));
        }
        let wrote = insert_outbox_events(&mut tx, SCHEMA, &events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Shipments.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    pub async fn update(
        &self,
        shipment: &Shipment,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("shipments") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Shipments.TxClosed", "Active tx missing"))?;
            write_shipment_update(tx, shipment).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Shipments.BeginTx", e.to_string()))?;
        write_shipment_update(&mut tx, shipment).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Shipments.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }
}

fn map_shipment(head: &sqlx::postgres::PgRow, item_rows: Vec<sqlx::postgres::PgRow>) -> Shipment {
    let status_raw: String = head.get("status");
    let items = item_rows
        .into_iter()
        .map(|ir| ShipmentItem {
            id: ir.get("id"),
            shipment_id: ir.get("shipment_id"),
            product_id: ir.get("product_id"),
            sku: ir.get("sku"),
            product_name: ir.get("product_name"),
            quantity: ir.get("quantity"),
        })
        .collect();

    Shipment::rehydrate(
        head.get("id"),
        head.get("shipment_number"),
        head.get("order_id"),
        head.get("order_number"),
        head.get("recipient_name"),
        head.get("shipping_street"),
        head.get("shipping_city"),
        head.get("shipping_country"),
        head.get("shipping_postal_code"),
        ShipmentStatus::parse(&status_raw),
        head.get("carrier"),
        head.get("tracking_code"),
        head.get("created_at_utc"),
        head.get("updated_at_utc"),
        head.get("dispatched_at_utc"),
        head.get("delivered_at_utc"),
        items,
    )
}

async fn write_shipment_insert(
    tx: &mut Transaction<'_, Postgres>,
    shipment: &Shipment,
    customer_id: Option<Uuid>,
) -> AppResult<()> {
    let inserted = sqlx::query(
        r#"INSERT INTO shipments.shipments (
            id, shipment_number, order_id, order_number, recipient_name,
            shipping_street, shipping_city, shipping_country, shipping_postal_code,
            status, carrier, tracking_code, created_at_utc, updated_at_utc,
            dispatched_at_utc, delivered_at_utc, customer_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (order_id) DO NOTHING"#,
    )
    .bind(shipment.id)
    .bind(&shipment.shipment_number)
    .bind(shipment.order_id)
    .bind(&shipment.order_number)
    .bind(&shipment.recipient_name)
    .bind(&shipment.shipping_street)
    .bind(&shipment.shipping_city)
    .bind(&shipment.shipping_country)
    .bind(&shipment.shipping_postal_code)
    .bind(shipment.status.as_str())
    .bind(&shipment.carrier)
    .bind(&shipment.tracking_code)
    .bind(shipment.created_at_utc)
    .bind(shipment.updated_at_utc)
    .bind(shipment.dispatched_at_utc)
    .bind(shipment.delivered_at_utc)
    .bind(customer_id)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Shipments.InsertFailed", e.to_string()))?;

    if inserted.rows_affected() > 0 {
        // All items in one statement: one round trip whatever the size of the shipment.
        let items = &shipment.items;
        sqlx::query(
            r#"INSERT INTO shipments.shipment_items (
                id, shipment_id, product_id, sku, product_name, quantity
            )
            SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]),
                   unnest($4::text[]), unnest($5::text[]), unnest($6::int4[])"#,
        )
        .bind(items.iter().map(|i| i.id).collect::<Vec<_>>())
        .bind(items.iter().map(|i| i.shipment_id).collect::<Vec<_>>())
        .bind(items.iter().map(|i| i.product_id).collect::<Vec<_>>())
        .bind(items.iter().map(|i| i.sku.clone()).collect::<Vec<_>>())
        .bind(
            items
                .iter()
                .map(|i| i.product_name.clone())
                .collect::<Vec<_>>(),
        )
        .bind(items.iter().map(|i| i.quantity).collect::<Vec<_>>())
        .execute(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Shipments.ItemInsertFailed", e.to_string()))?;
    }
    Ok(())
}

async fn write_shipment_update(
    tx: &mut Transaction<'_, Postgres>,
    shipment: &Shipment,
) -> AppResult<()> {
    sqlx::query(
        r#"UPDATE shipments.shipments
           SET status = $2,
               carrier = $3,
               tracking_code = $4,
               updated_at_utc = $5,
               dispatched_at_utc = $6,
               delivered_at_utc = $7
           WHERE id = $1"#,
    )
    .bind(shipment.id)
    .bind(shipment.status.as_str())
    .bind(&shipment.carrier)
    .bind(&shipment.tracking_code)
    .bind(shipment.updated_at_utc)
    .bind(shipment.dispatched_at_utc)
    .bind(shipment.delivered_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Shipments.UpdateFailed", e.to_string()))?;
    Ok(())
}
