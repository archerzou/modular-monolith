use std::collections::HashMap;
use std::sync::atomic::Ordering;

use crate::inventory::domain::{
    ReservationStatus, StockItem, StockMovement, StockReservation, StockReservationLine,
};
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::try_active_module_tx;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::inventory::database::SCHEMA;

/// The inventory module database: aggregate persistence and outbox writes.
pub struct InventoryDb {
    pub(crate) pool: PgPool,
    pub(crate) wakeup: OutboxWakeupSignal,
}

impl InventoryDb {
    pub async fn get_by_product_id(&self, product_id: Uuid) -> AppResult<Option<StockItem>> {
        let sql = r#"SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
                            reorder_threshold, is_discontinued, updated_at_utc, xmin::text AS xmin_token
                     FROM inventory.stock_items
                     WHERE product_id = $1"#;

        let row_opt = if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            sqlx::query(sql)
                .bind(product_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?
        } else {
            sqlx::query(sql)
                .bind(product_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?
        };

        Ok(row_opt.map(|r| map_stock_item(&r)))
    }

    /// Runs `fut` inside one inventory transaction, joining the ambient one when there is one.
    pub async fn in_tx<F, T>(&self, fut: F) -> AppResult<T>
    where
        F: std::future::Future<Output = AppResult<T>>,
    {
        run_in_module_tx(&self.pool, SCHEMA, &self.wakeup, fut).await
    }

    /// The stock item under a row lock, so a concurrent restock or adjustment waits instead of failing
    /// its version check. Only meaningful inside [`InventoryDb::in_tx`].
    pub async fn get_by_product_id_for_update(
        &self,
        product_id: Uuid,
    ) -> AppResult<Option<StockItem>> {
        Ok(self
            .get_by_product_ids_for_update(&[product_id])
            .await?
            .remove(&product_id))
    }

    pub async fn get_by_product_ids_for_update(
        &self,
        ordered_product_ids: &[Uuid],
    ) -> AppResult<HashMap<Uuid, StockItem>> {
        if ordered_product_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut sorted = ordered_product_ids.to_vec();
        sorted.sort();

        // Deadlock-free ordered FOR UPDATE row lock with xmin system column
        let sql = r#"SELECT *, xmin::text AS xmin_token
                     FROM inventory.stock_items
                     WHERE product_id = ANY($1)
                     ORDER BY product_id
                     FOR UPDATE"#;

        let rows = if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            sqlx::query(sql)
                .bind(&sorted)
                .fetch_all(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Inventory.ForUpdateError", e.to_string()))?
        } else {
            sqlx::query(sql)
                .bind(&sorted)
                .fetch_all(&self.pool)
                .await
                .map_err(|e| AppError::failure("Inventory.ForUpdateError", e.to_string()))?
        };

        let mut map = HashMap::with_capacity(rows.len());
        for r in rows {
            let item = map_stock_item(&r);
            map.insert(item.product_id, item);
        }
        Ok(map)
    }

    pub async fn get_reservation_by_order_id(
        &self,
        order_id: Uuid,
    ) -> AppResult<Option<StockReservation>> {
        let head_sql = r#"SELECT id, order_id, order_number, recipient_name, shipping_street,
                                 shipping_city, shipping_country, shipping_postal_code,
                                 status, rejection_reason, created_at_utc, updated_at_utc
                          FROM inventory.stock_reservations
                          WHERE order_id = $1"#;
        let lines_sql = r#"SELECT id, stock_reservation_id, product_id, sku, product_name, quantity
                           FROM inventory.stock_reservation_lines
                           WHERE stock_reservation_id = $1"#;

        if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            let Some(head) = sqlx::query(head_sql)
                .bind(order_id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?
            else {
                return Ok(None);
            };
            let res_id: Uuid = head.get("id");
            let line_rows = sqlx::query(lines_sql)
                .bind(res_id)
                .fetch_all(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?;
            return Ok(Some(map_reservation(&head, line_rows)));
        }

        let Some(head) = sqlx::query(head_sql)
            .bind(order_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?
        else {
            return Ok(None);
        };
        let res_id: Uuid = head.get("id");
        let line_rows = sqlx::query(lines_sql)
            .bind(res_id)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| AppError::failure("Inventory.DbError", e.to_string()))?;
        Ok(Some(map_reservation(&head, line_rows)))
    }

    pub async fn insert_provisioned_stock(
        &self,
        item: &StockItem,
        initial_movement: Option<&StockMovement>,
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            write_provision_stock(tx, item, initial_movement).await?;
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Inventory.BeginTx", e.to_string()))?;
        write_provision_stock(&mut tx, item, initial_movement).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Inventory.CommitTx", e.to_string()))?;
        Ok(())
    }

    pub async fn update_stock_with_movement(
        &self,
        item: &StockItem,
        movement: Option<&StockMovement>,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            write_stock_update(tx, item).await?;
            if let Some(m) = movement {
                write_movement_insert(tx, m).await?;
            }
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Inventory.BeginTx", e.to_string()))?;
        write_stock_update(&mut tx, item).await?;
        if let Some(m) = movement {
            write_movement_insert(&mut tx, m).await?;
        }
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Inventory.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    pub async fn save_new_reservation_atomic(
        &self,
        updated_items: &[StockItem],
        movements: &[StockMovement],
        reservation: &StockReservation,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            write_stock_updates(tx, updated_items).await?;
            write_movements_insert(tx, movements).await?;
            write_reservation_insert(tx, reservation).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Inventory.BeginTx", e.to_string()))?;
        write_stock_updates(&mut tx, updated_items).await?;
        write_movements_insert(&mut tx, movements).await?;
        write_reservation_insert(&mut tx, reservation).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Inventory.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    pub async fn update_existing_reservation_atomic(
        &self,
        updated_items: &[StockItem],
        movements: &[StockMovement],
        reservation: &StockReservation,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("inventory") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Inventory.TxClosed", "Active tx missing"))?;
            write_stock_updates(tx, updated_items).await?;
            write_movements_insert(tx, movements).await?;
            write_reservation_status_update(tx, reservation).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Inventory.BeginTx", e.to_string()))?;
        write_stock_updates(&mut tx, updated_items).await?;
        write_movements_insert(&mut tx, movements).await?;
        write_reservation_status_update(&mut tx, reservation).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Inventory.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }
}

pub(super) fn map_stock_item(r: &sqlx::postgres::PgRow) -> StockItem {
    let mut item = StockItem::rehydrate(
        r.get("id"),
        r.get("product_id"),
        r.get("sku"),
        r.get("product_name"),
        r.get("quantity_on_hand"),
        r.get("quantity_reserved"),
        r.get("reorder_threshold"),
        r.get("is_discontinued"),
        r.get("updated_at_utc"),
    );
    item.version = Some(r.get("xmin_token"));
    item
}

fn map_reservation(
    head: &sqlx::postgres::PgRow,
    line_rows: Vec<sqlx::postgres::PgRow>,
) -> StockReservation {
    let status_raw: String = head.get("status");
    let lines = line_rows
        .into_iter()
        .map(|lr| StockReservationLine {
            id: lr.get("id"),
            stock_reservation_id: lr.get("stock_reservation_id"),
            product_id: lr.get("product_id"),
            sku: lr.get("sku"),
            product_name: lr.get("product_name"),
            quantity: lr.get("quantity"),
        })
        .collect();
    StockReservation::rehydrate(
        head.get("id"),
        head.get("order_id"),
        head.get("order_number"),
        head.get("recipient_name"),
        head.get("shipping_street"),
        head.get("shipping_city"),
        head.get("shipping_country"),
        head.get("shipping_postal_code"),
        ReservationStatus::parse(&status_raw),
        head.get("rejection_reason"),
        head.get("created_at_utc"),
        head.get("updated_at_utc"),
        lines,
    )
}

async fn write_provision_stock(
    tx: &mut Transaction<'_, Postgres>,
    item: &StockItem,
    initial_movement: Option<&StockMovement>,
) -> AppResult<()> {
    let inserted = sqlx::query(
        r#"INSERT INTO inventory.stock_items (
            id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
            reorder_threshold, is_discontinued, updated_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (product_id) DO NOTHING"#,
    )
    .bind(item.id)
    .bind(item.product_id)
    .bind(&item.sku)
    .bind(&item.product_name)
    .bind(item.quantity_on_hand)
    .bind(item.quantity_reserved)
    .bind(item.reorder_threshold)
    .bind(item.is_discontinued)
    .bind(item.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.ProvisionFailed", e.to_string()))?;

    if inserted.rows_affected() > 0 {
        if let Some(m) = initial_movement {
            write_movement_insert(tx, m).await?;
        }
    }
    Ok(())
}

pub(super) async fn write_stock_update(
    tx: &mut Transaction<'_, Postgres>,
    item: &StockItem,
) -> AppResult<()> {
    let result = sqlx::query(
        r#"UPDATE inventory.stock_items
           SET quantity_on_hand = $2,
               quantity_reserved = $3,
               reorder_threshold = $4,
               is_discontinued = $5,
               updated_at_utc = $6
           WHERE id = $1 AND xmin::text = $7"#,
    )
    .bind(item.id)
    .bind(item.quantity_on_hand)
    .bind(item.quantity_reserved)
    .bind(item.reorder_threshold)
    .bind(item.is_discontinued)
    .bind(item.updated_at_utc)
    .bind(&item.version)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.StockUpdateFailed", e.to_string()))?;
    if result.rows_affected() == 0 {
        return Err(AppError::conflict(
            "Inventory.StockChanged",
            "Stock changed during this operation. Retry the request.",
        ));
    }
    Ok(())
}

pub(super) async fn write_movement_insert(
    tx: &mut Transaction<'_, Postgres>,
    mov: &StockMovement,
) -> AppResult<()> {
    sqlx::query(
        r#"INSERT INTO inventory.stock_movements (
            id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"#,
    )
    .bind(mov.id)
    .bind(mov.stock_item_id)
    .bind(mov.product_id)
    .bind(&mov.sku)
    .bind(mov.movement_type.as_str())
    .bind(mov.quantity_delta)
    .bind(&mov.reference)
    .bind(mov.occurred_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.MovementInsertFailed", e.to_string()))?;
    Ok(())
}

/// Writes back every changed stock item in one statement. Each row must still carry the `xmin` it was read
/// with; if any moved, nothing is written and the caller gets the same conflict as a single update.
async fn write_stock_updates(
    tx: &mut Transaction<'_, Postgres>,
    items: &[StockItem],
) -> AppResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let result = sqlx::query(
        r#"UPDATE inventory.stock_items AS s
           SET quantity_on_hand = v.quantity_on_hand,
               quantity_reserved = v.quantity_reserved,
               reorder_threshold = v.reorder_threshold,
               is_discontinued = v.is_discontinued,
               updated_at_utc = v.updated_at_utc
           FROM (
               SELECT unnest($1::uuid[]) AS id, unnest($2::int4[]) AS quantity_on_hand,
                      unnest($3::int4[]) AS quantity_reserved, unnest($4::int4[]) AS reorder_threshold,
                      unnest($5::bool[]) AS is_discontinued, unnest($6::timestamptz[]) AS updated_at_utc,
                      unnest($7::text[]) AS version
           ) AS v
           WHERE s.id = v.id AND s.xmin::text = v.version"#,
    )
    .bind(items.iter().map(|i| i.id).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.quantity_on_hand).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.quantity_reserved).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.reorder_threshold).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.is_discontinued).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.updated_at_utc).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.version.clone()).collect::<Vec<_>>())
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.StockUpdateFailed", e.to_string()))?;
    if result.rows_affected() != items.len() as u64 {
        return Err(AppError::conflict(
            "Inventory.StockChanged",
            "Stock changed during this operation. Retry the request.",
        ));
    }
    Ok(())
}

async fn write_movements_insert(
    tx: &mut Transaction<'_, Postgres>,
    movements: &[StockMovement],
) -> AppResult<()> {
    if movements.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r#"INSERT INTO inventory.stock_movements (
            id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc
        )
        SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]), unnest($4::text[]),
               unnest($5::text[]), unnest($6::int4[]), unnest($7::text[]), unnest($8::timestamptz[])"#,
    )
    .bind(movements.iter().map(|m| m.id).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.stock_item_id).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.product_id).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.sku.clone()).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.movement_type.as_str().to_string()).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.quantity_delta).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.reference.clone()).collect::<Vec<_>>())
    .bind(movements.iter().map(|m| m.occurred_at_utc).collect::<Vec<_>>())
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.MovementInsertFailed", e.to_string()))?;
    Ok(())
}

async fn write_reservation_insert(
    tx: &mut Transaction<'_, Postgres>,
    reservation: &StockReservation,
) -> AppResult<()> {
    sqlx::query(
        r#"INSERT INTO inventory.stock_reservations (
            id, order_id, order_number, recipient_name, shipping_street, shipping_city,
            shipping_country, shipping_postal_code, status, rejection_reason,
            created_at_utc, updated_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)"#,
    )
    .bind(reservation.id)
    .bind(reservation.order_id)
    .bind(&reservation.order_number)
    .bind(&reservation.recipient_name)
    .bind(&reservation.shipping_street)
    .bind(&reservation.shipping_city)
    .bind(&reservation.shipping_country)
    .bind(&reservation.shipping_postal_code)
    .bind(reservation.status.as_str())
    .bind(&reservation.rejection_reason)
    .bind(reservation.created_at_utc)
    .bind(reservation.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.ReservationInsertFailed", e.to_string()))?;

    if !reservation.lines.is_empty() {
        let lines = &reservation.lines;
        sqlx::query(
            r#"INSERT INTO inventory.stock_reservation_lines (
                id, stock_reservation_id, product_id, sku, product_name, quantity
            )
            SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]),
                   unnest($4::text[]), unnest($5::text[]), unnest($6::int4[])"#,
        )
        .bind(lines.iter().map(|l| l.id).collect::<Vec<_>>())
        .bind(
            lines
                .iter()
                .map(|l| l.stock_reservation_id)
                .collect::<Vec<_>>(),
        )
        .bind(lines.iter().map(|l| l.product_id).collect::<Vec<_>>())
        .bind(lines.iter().map(|l| l.sku.clone()).collect::<Vec<_>>())
        .bind(
            lines
                .iter()
                .map(|l| l.product_name.clone())
                .collect::<Vec<_>>(),
        )
        .bind(lines.iter().map(|l| l.quantity).collect::<Vec<_>>())
        .execute(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Inventory.ReservationLineInsertFailed", e.to_string()))?;
    }
    Ok(())
}

async fn write_reservation_status_update(
    tx: &mut Transaction<'_, Postgres>,
    reservation: &StockReservation,
) -> AppResult<()> {
    sqlx::query(
        r#"UPDATE inventory.stock_reservations
           SET status = $2, updated_at_utc = $3
           WHERE id = $1"#,
    )
    .bind(reservation.id)
    .bind(reservation.status.as_str())
    .bind(reservation.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Inventory.ReservationUpdateFailed", e.to_string()))?;
    Ok(())
}
