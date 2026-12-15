use std::sync::atomic::Ordering;

use crate::orders::domain::{Customer, Order, OrderErrors, OrderItem, OrderStatus};
use chrono::{DateTime, Utc};
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::try_active_module_tx;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::orders::database::SCHEMA;

/// The orders module database: aggregate persistence and outbox writes.
pub struct OrdersDb {
    pub(crate) pool: PgPool,
    pub(crate) wakeup: OutboxWakeupSignal,
}

impl OrdersDb {
    pub async fn get_customer_by_id(&self, id: Uuid) -> AppResult<Option<Customer>> {
        let sql =
            "SELECT id, email, first_name, last_name, created_at_utc FROM orders.customers WHERE id = $1";

        let row_opt = if let Some(shared) = try_active_module_tx("orders") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Orders.TxClosed", "Active tx missing"))?;
            sqlx::query(sql)
                .bind(id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Orders.DbError", e.to_string()))?
        } else {
            sqlx::query(sql)
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| AppError::failure("Orders.DbError", e.to_string()))?
        };

        Ok(row_opt.map(|r| Customer {
            id: r.get("id"),
            email: r.get("email"),
            first_name: r.get("first_name"),
            last_name: r.get("last_name"),
            created_at_utc: r.get("created_at_utc"),
        }))
    }

    /// Writes the customer projection from a Users event. The newest profile wins: an event older
    /// than the stored one changes nothing, so the events may be handled in any order. A row that
    /// order placement inserted (no profile timestamp) is always replaced.
    pub async fn upsert_customer(
        &self,
        customer: &Customer,
        profile_updated_at_utc: DateTime<Utc>,
    ) -> AppResult<()> {
        let sql = r#"INSERT INTO orders.customers AS c (id, email, first_name, last_name, created_at_utc, profile_updated_at_utc)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (id) DO UPDATE
                     SET email = EXCLUDED.email, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
                         profile_updated_at_utc = EXCLUDED.profile_updated_at_utc
                     WHERE c.profile_updated_at_utc IS NULL OR c.profile_updated_at_utc <= EXCLUDED.profile_updated_at_utc"#;
        let query = sqlx::query(sql)
            .bind(customer.id)
            .bind(&customer.email)
            .bind(&customer.first_name)
            .bind(&customer.last_name)
            .bind(customer.created_at_utc)
            .bind(profile_updated_at_utc);

        if let Some(shared) = try_active_module_tx("orders") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Orders.TxClosed", "Active tx missing"))?;
            query
                .execute(&mut **tx)
                .await
                .map_err(|e| AppError::failure("Orders.CustomerUpsertFailed", e.to_string()))?;
            return Ok(());
        }

        query
            .execute(&self.pool)
            .await
            .map_err(|e| AppError::failure("Orders.CustomerUpsertFailed", e.to_string()))?;
        Ok(())
    }

    /// Loads the order with a row lock, so a cancellation and a warehouse start cannot both win.
    /// Only meaningful inside a module transaction (see [`OrdersDb::in_tx`]). The lines are not
    /// loaded: they are fixed at placement and no status change reads them.
    pub async fn get_order_by_id_for_update(&self, id: Uuid) -> AppResult<Option<Order>> {
        self.load_order_for_update(id).await
    }

    /// Applies an event-driven status change under the order's row lock, writing only when the
    /// order changed (a redelivered or out-of-order event is a no-op).
    pub async fn apply_saga_change(
        &self,
        order_id: Uuid,
        change: impl FnOnce(&mut Order),
    ) -> AppResult<()> {
        self.in_tx(async {
            let Some(mut order) = self.get_order_by_id_for_update(order_id).await? else {
                return Ok(());
            };
            let updated_before = order.updated_at_utc;
            change(&mut order);
            let events = order.take_domain_events();
            if order.updated_at_utc == updated_before && events.is_empty() {
                return Ok(());
            }
            self.update_order(&order, &events).await
        })
        .await
    }

    /// Runs `fut` inside one orders transaction, joining the ambient one when there is one.
    pub async fn in_tx<F, T>(&self, fut: F) -> AppResult<T>
    where
        F: std::future::Future<Output = AppResult<T>>,
    {
        run_in_module_tx(&self.pool, SCHEMA, &self.wakeup, fut).await
    }

    /// The order this customer already placed with `key`, if any.
    pub async fn find_order_id_by_idempotency_key(
        &self,
        customer_id: Uuid,
        key: &str,
    ) -> AppResult<Option<Uuid>> {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM orders.orders WHERE customer_id = $1 AND idempotency_key = $2",
        )
        .bind(customer_id)
        .bind(key)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| AppError::failure("Orders.DbError", e.to_string()))
    }

    async fn load_order_for_update(&self, id: Uuid) -> AppResult<Option<Order>> {
        let head_sql = r#"SELECT id, order_number, customer_id, customer_name, customer_email,
                      shipping_street, shipping_city, shipping_country, shipping_postal_code,
                      currency, total_amount, status, carrier, tracking_code,
                      rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc,
                      created_at_utc, updated_at_utc
               FROM orders.orders
               WHERE id = $1
               FOR UPDATE"#;

        let head = if let Some(shared) = try_active_module_tx("orders") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Orders.TxClosed", "Active tx missing"))?;
            sqlx::query(head_sql)
                .bind(id)
                .fetch_optional(&mut **tx)
                .await
        } else {
            sqlx::query(head_sql)
                .bind(id)
                .fetch_optional(&self.pool)
                .await
        }
        .map_err(|e| AppError::failure("Orders.DbError", e.to_string()))?;
        Ok(head.map(|head| map_order(&head, Vec::new())))
    }

    pub async fn insert_order(
        &self,
        new_customer: Option<&Customer>,
        order: &Order,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("orders") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Orders.TxClosed", "Active tx missing"))?;
            write_order_insert(tx, new_customer, order).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Orders.BeginTx", e.to_string()))?;
        write_order_insert(&mut tx, new_customer, order).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Orders.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    pub async fn update_order(
        &self,
        order: &Order,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("orders") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Orders.TxClosed", "Active tx missing"))?;
            write_order_update(tx, order).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Orders.BeginTx", e.to_string()))?;
        write_order_update(&mut tx, order).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Orders.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }
}

fn map_order(head: &sqlx::postgres::PgRow, item_rows: Vec<sqlx::postgres::PgRow>) -> Order {
    let status_raw: String = head.get("status");
    let items = item_rows
        .into_iter()
        .map(|ir| OrderItem {
            id: ir.get("id"),
            order_id: ir.get("order_id"),
            product_id: ir.get("product_id"),
            sku: ir.get("sku"),
            product_name: ir.get("product_name"),
            quantity: ir.get("quantity"),
            unit_price: ir.get("unit_price"),
            line_total: ir.get("line_total"),
        })
        .collect();
    Order::rehydrate(
        head.get("id"),
        head.get("order_number"),
        head.get("customer_id"),
        head.get("customer_name"),
        head.get("customer_email"),
        head.get("shipping_street"),
        head.get("shipping_city"),
        head.get("shipping_country"),
        head.get("shipping_postal_code"),
        head.get("currency"),
        head.get("total_amount"),
        OrderStatus::parse(&status_raw),
        head.get("carrier"),
        head.get("tracking_code"),
        head.get("rejection_reason"),
        head.get("cancellation_reason"),
        head.get("idempotency_key"),
        head.get("fulfilment_started_at_utc"),
        head.get("created_at_utc"),
        head.get("updated_at_utc"),
        items,
    )
}

async fn write_order_insert(
    tx: &mut Transaction<'_, Postgres>,
    new_customer: Option<&Customer>,
    order: &Order,
) -> AppResult<()> {
    if let Some(c) = new_customer {
        sqlx::query(
            r#"INSERT INTO orders.customers (id, email, first_name, last_name, created_at_utc)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (id) DO NOTHING"#,
        )
        .bind(c.id)
        .bind(&c.email)
        .bind(&c.first_name)
        .bind(&c.last_name)
        .bind(c.created_at_utc)
        .execute(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Orders.CustomerInsertFailed", e.to_string()))?;
    }

    sqlx::query(
        r#"INSERT INTO orders.orders (
            id, order_number, customer_id, customer_name, customer_email,
            shipping_street, shipping_city, shipping_country, shipping_postal_code,
            currency, total_amount, status, carrier, tracking_code,
            rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc,
            created_at_utc, updated_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                  $19, $20)"#,
    )
    .bind(order.id)
    .bind(&order.order_number)
    .bind(order.customer_id)
    .bind(&order.customer_name)
    .bind(&order.customer_email)
    .bind(&order.shipping_street)
    .bind(&order.shipping_city)
    .bind(&order.shipping_country)
    .bind(&order.shipping_postal_code)
    .bind(&order.currency)
    .bind(order.total_amount)
    .bind(order.status.as_str())
    .bind(&order.carrier)
    .bind(&order.tracking_code)
    .bind(&order.rejection_reason)
    .bind(&order.cancellation_reason)
    .bind(&order.idempotency_key)
    .bind(order.fulfilment_started_at_utc)
    .bind(order.created_at_utc)
    .bind(order.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| {
        if is_idempotency_key_conflict(&e) {
            OrderErrors::idempotency_key_conflict()
        } else {
            AppError::failure("Orders.InsertFailed", e.to_string())
        }
    })?;

    // All lines in one statement: one round trip whatever the size of the order.
    let items = &order.items;
    sqlx::query(
        r#"INSERT INTO orders.order_items (
            id, order_id, product_id, sku, product_name, quantity, unit_price, line_total
        )
        SELECT unnest($1::uuid[]), unnest($2::uuid[]), unnest($3::uuid[]), unnest($4::text[]),
               unnest($5::text[]), unnest($6::int4[]), unnest($7::numeric[]), unnest($8::numeric[])"#,
    )
    .bind(items.iter().map(|i| i.id).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.order_id).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.product_id).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.sku.clone()).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.product_name.clone()).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.quantity).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.unit_price).collect::<Vec<_>>())
    .bind(items.iter().map(|i| i.line_total).collect::<Vec<_>>())
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Orders.ItemInsertFailed", e.to_string()))?;
    Ok(())
}

async fn write_order_update(tx: &mut Transaction<'_, Postgres>, order: &Order) -> AppResult<()> {
    sqlx::query(
        r#"UPDATE orders.orders
           SET status = $2,
               carrier = $3,
               tracking_code = $4,
               rejection_reason = $5,
               cancellation_reason = $6,
               fulfilment_started_at_utc = $7,
               updated_at_utc = $8
           WHERE id = $1"#,
    )
    .bind(order.id)
    .bind(order.status.as_str())
    .bind(&order.carrier)
    .bind(&order.tracking_code)
    .bind(&order.rejection_reason)
    .bind(&order.cancellation_reason)
    .bind(order.fulfilment_started_at_utc)
    .bind(order.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Orders.UpdateFailed", e.to_string()))?;
    Ok(())
}

const IDEMPOTENCY_KEY_INDEX: &str = "ix_orders_customer_id_idempotency_key";

fn is_idempotency_key_conflict(error: &sqlx::Error) -> bool {
    error.as_database_error().is_some_and(|db| {
        db.code().as_deref() == Some("23505") && db.constraint() == Some(IDEMPOTENCY_KEY_INDEX)
    })
}
