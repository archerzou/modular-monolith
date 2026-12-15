//! Dispatches a module's `<schema>.outbox_messages` rows to its domain event handlers.
//!
//! Batches are claimed with `FOR UPDATE SKIP LOCKED`, so several workers (and several instances) can
//! poll the same schema without running a handler twice. A failed row is retried after
//! `retry_delay_seconds` until it reaches `max_attempts`; then it stays parked with its last error.
//! Only `<EventName>.v1` rows are dispatched; anything else is a failure. Processed outbox rows and
//! inbox records older than `retention_days` are deleted in batches about once an hour, so the tables
//! stay bounded.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use sqlx::{AssertSqlSafe, PgPool, Postgres, Row, Transaction};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::database::{outbox_wire_name, qualified_table, OutboxWakeupSignal};
use crate::domain::{AppError, AppResult};
use crate::telemetry::{
    unix_time_nanos, with_trace_parent, RecordedSpan, SpanKind, SpanSink, W3cTraceContext,
};

pub const BATCH_SIZE: i64 = 25;
const FALLBACK_POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy)]
pub struct OutboxOptions {
    pub max_attempts: i32,
    pub retry_delay_seconds: i64,
    /// Processed outbox rows and inbox records older than this are deleted; zero or less keeps them.
    pub retention_days: i32,
    /// Competing workers per module in this process, after the host applied [`effective_workers`].
    pub workers: usize,
}

impl Default for OutboxOptions {
    fn default() -> Self {
        Self {
            max_attempts: 10,
            retry_delay_seconds: 30,
            retention_days: 7,
            workers: 4,
        }
    }
}

/// The number of outbox workers a module may run: `configured`, capped by the connection pool.
///
/// A worker keeps its connection for the whole batch while the handlers it waits for need
/// connections of their own, so the batches of all modules together may hold at most half the pool.
pub fn effective_workers(
    configured: usize,
    pool_max_connections: u32,
    module_count: usize,
) -> usize {
    let pool_share = pool_max_connections as usize / (2 * module_count.max(1));
    configured.clamp(1, pool_share.max(1))
}

const RETENTION_BATCH_SIZE: i64 = 1000;
const RETENTION_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Deletes one batch of expired processed messages and their consumer rows, returning the count.
fn purge_sql(messages: &str, consumers: &str, foreign_key: &str) -> String {
    format!(
        "WITH expired AS (
            DELETE FROM {messages}
            WHERE id IN (
                SELECT id FROM {messages}
                WHERE processed_on_utc < now() - make_interval(days => $1)
                ORDER BY processed_on_utc
                LIMIT {RETENTION_BATCH_SIZE})
            RETURNING id
        ), consumers AS (
            DELETE FROM {consumers} WHERE {foreign_key} IN (SELECT id FROM expired)
        )
        SELECT COUNT(*)::bigint FROM expired"
    )
}

type HandlerFuture = Pin<Box<dyn Future<Output = AppResult<()>> + Send>>;
type DomainEventHandler =
    Arc<dyn Fn(Uuid, DateTime<Utc>, serde_json::Value) -> HandlerFuture + Send + Sync>;

/// Which handlers run for which domain event, keyed by the `<EventName>.v1` wire name.
#[derive(Default)]
pub struct OutboxRoutes {
    routes: HashMap<String, Vec<(&'static str, DomainEventHandler)>>,
}

impl OutboxRoutes {
    /// Runs `handler` (recorded as `handler_name`) for every `event_type` row.
    pub fn on<E, F, Fut>(&mut self, event_type: &str, handler_name: &'static str, handler: F)
    where
        E: DeserializeOwned + Send + 'static,
        F: Fn(Uuid, DateTime<Utc>, E) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = AppResult<()>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        let erased: DomainEventHandler = Arc::new(move |id, occurred_on_utc, content| {
            let handler = Arc::clone(&handler);
            Box::pin(async move {
                let event: E = serde_json::from_value(content)
                    .map_err(|e| AppError::failure("Outbox.Deserialize", e.to_string()))?;
                handler(id, occurred_on_utc, event).await
            })
        });
        self.routes
            .entry(outbox_wire_name(event_type))
            .or_default()
            .push((handler_name, erased));
    }
}

/// The handlers that ran in a batch, as parallel arrays: one `outbox_message_consumers` row each.
#[derive(Default)]
struct HandledBy {
    message_ids: Vec<Uuid>,
    handler_names: Vec<&'static str>,
}

pub struct OutboxProcessor {
    pool: PgPool,
    context_name: &'static str,
    messages_table: String,
    consumers_table: String,
    // Built once from the module's compile-time schema name, so they carry no runtime input.
    purge_queries: [Arc<str>; 2],
    routes: OutboxRoutes,
    wakeup: OutboxWakeupSignal,
    options: OutboxOptions,
    span_sink: Option<SpanSink>,
    busy: AtomicUsize,
}

impl OutboxProcessor {
    pub fn new(
        pool: PgPool,
        schema: &'static str,
        context_name: &'static str,
        routes: OutboxRoutes,
        wakeup: OutboxWakeupSignal,
        options: OutboxOptions,
        span_sink: Option<SpanSink>,
    ) -> Self {
        Self {
            pool,
            context_name,
            messages_table: qualified_table(schema, "outbox_messages"),
            consumers_table: qualified_table(schema, "outbox_message_consumers"),
            purge_queries: [
                purge_sql(
                    &qualified_table(schema, "outbox_messages"),
                    &qualified_table(schema, "outbox_message_consumers"),
                    "outbox_message_id",
                )
                .into(),
                purge_sql(
                    &qualified_table(schema, "inbox_messages"),
                    &qualified_table(schema, "inbox_message_consumers"),
                    "inbox_message_id",
                )
                .into(),
            ],
            routes,
            wakeup,
            options: OutboxOptions {
                max_attempts: options.max_attempts.max(1),
                retry_delay_seconds: options.retry_delay_seconds.max(0),
                retention_days: options.retention_days,
                workers: options.workers.max(1),
            },
            span_sink,
            busy: AtomicUsize::new(0),
        }
    }

    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst) > 0
    }

    /// Starts the module's workers. A commit that wrote outbox rows wakes one idle worker, and a
    /// worker that claims a full batch wakes one more, so the busy workers follow the backlog. Only
    /// the first worker also polls every 2 s as a fallback and purges expired rows; the others wait
    /// for a wake-up, so idle workers add no database load.
    pub fn spawn(self: &Arc<Self>) -> Vec<JoinHandle<()>> {
        (0..self.options.workers)
            .map(|index| {
                let processor = Arc::clone(self);
                tokio::spawn(async move { processor.run(index == 0).await })
            })
            .collect()
    }

    async fn run(&self, polls_on_timer: bool) {
        let mut next_purge = tokio::time::Instant::now();
        loop {
            if let Err(error) = self.process_pending().await {
                tracing::warn!(context = self.context_name, %error, "Outbox cycle failed; will retry");
            }
            if !polls_on_timer {
                self.wakeup.wait().await;
                continue;
            }
            if tokio::time::Instant::now() >= next_purge {
                next_purge = tokio::time::Instant::now() + RETENTION_INTERVAL;
                match self.purge_expired().await {
                    Ok(0) => {}
                    Ok(purged) => {
                        tracing::info!(
                            context = self.context_name,
                            purged,
                            "Purged expired outbox and inbox messages"
                        );
                    }
                    Err(error) => {
                        tracing::warn!(context = self.context_name, %error, "Purging expired messages failed");
                    }
                }
            }
            self.wakeup.wait_or_timeout(FALLBACK_POLL).await;
        }
    }

    /// Deletes processed outbox messages and inbox records older than `retention_days`, in batches.
    pub async fn purge_expired(&self) -> Result<i64, String> {
        if self.options.retention_days <= 0 {
            return Ok(0);
        }
        let mut purged = 0;
        for sql in &self.purge_queries {
            loop {
                let deleted: i64 = sqlx::query_scalar(AssertSqlSafe(Arc::clone(sql)))
                    .bind(self.options.retention_days)
                    .fetch_one(&self.pool)
                    .await
                    .map_err(|e| e.to_string())?;
                purged += deleted;
                if deleted < RETENTION_BATCH_SIZE {
                    break;
                }
            }
        }
        Ok(purged)
    }

    /// Dispatches batches until no message is due.
    pub async fn process_pending(&self) -> Result<(), String> {
        while self.process_batch().await? == BATCH_SIZE as usize {}
        Ok(())
    }

    /// Claims and dispatches one batch; returns how many rows it claimed.
    pub async fn process_batch(&self) -> Result<usize, String> {
        self.busy.fetch_add(1, Ordering::SeqCst);
        let result = self.claim_and_dispatch().await;
        self.busy.fetch_sub(1, Ordering::SeqCst);
        result
    }

    async fn claim_and_dispatch(&self) -> Result<usize, String> {
        let mut tx = self.pool.begin().await.map_err(|e| e.to_string())?;
        let rows = sqlx::query(AssertSqlSafe(format!(
            "SELECT id, type, content, trace_parent, occurred_on_utc, attempt_count FROM {} \
             WHERE processed_on_utc IS NULL AND attempt_count < $1 \
             AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now()) \
             ORDER BY occurred_on_utc LIMIT $2 FOR UPDATE SKIP LOCKED",
            self.messages_table
        )))
        .bind(self.options.max_attempts)
        .bind(BATCH_SIZE)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        // A full batch means more rows are probably due, so one more worker starts claiming while
        // this one dispatches.
        if rows.len() == BATCH_SIZE as usize && self.options.workers > 1 {
            self.wakeup.pulse();
        }

        // What succeeded is written once for the whole batch after the loop, instead of two statements
        // per message. It commits with the batch either way.
        let mut processed: Vec<Uuid> = Vec::with_capacity(rows.len());
        let mut handled = HandledBy::default();
        for row in &rows {
            let id: Uuid = row.get("id");
            let event_type: String = row.get("type");
            let attempt_count: i32 = row.get("attempt_count");
            let outcome = self
                .dispatch(&mut tx, row, id, &event_type, &mut handled)
                .await;
            match outcome {
                Ok(()) => {
                    crate::metrics::metrics().add(
                        crate::metrics::OUTBOX_DISPATCHED,
                        1,
                        &[("context", self.context_name)],
                    );
                    processed.push(id);
                }
                Err(error) => {
                    crate::metrics::metrics().add(
                        crate::metrics::OUTBOX_FAILED,
                        1,
                        &[("context", self.context_name)],
                    );
                    let error: String = error.chars().take(1900).collect();
                    self.log_failure(id, &event_type, attempt_count + 1, &error);
                    sqlx::query(AssertSqlSafe(format!(
                        "UPDATE {} SET attempt_count = attempt_count + 1, error = $2, \
                         next_attempt_on_utc = now() + make_interval(secs => $3) WHERE id = $1",
                        self.messages_table
                    )))
                    .bind(id)
                    .bind(&error)
                    .bind(self.options.retry_delay_seconds as f64)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        if !handled.message_ids.is_empty() {
            sqlx::query(AssertSqlSafe(format!(
                "INSERT INTO {} (outbox_message_id, name) SELECT * FROM unnest($1::uuid[], $2::text[]) \
                 ON CONFLICT (outbox_message_id, name) DO NOTHING",
                self.consumers_table
            )))
            .bind(&handled.message_ids)
            .bind(&handled.handler_names)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        }
        if !processed.is_empty() {
            sqlx::query(AssertSqlSafe(format!(
                "UPDATE {} SET processed_on_utc = now(), error = NULL, next_attempt_on_utc = NULL WHERE id = ANY($1)",
                self.messages_table
            )))
            .bind(&processed)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        }
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(rows.len())
    }

    async fn dispatch(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        row: &sqlx::postgres::PgRow,
        id: Uuid,
        event_type: &str,
        handled: &mut HandledBy,
    ) -> Result<(), String> {
        let content: serde_json::Value = row.get("content");
        let trace_parent: Option<String> = row.get("trace_parent");
        let occurred_on_utc: DateTime<Utc> = row.get("occurred_on_utc");

        let parent = trace_parent
            .as_deref()
            .and_then(W3cTraceContext::parse_traceparent)
            .unwrap_or_else(W3cTraceContext::generate_root);
        let (ctx, parent_span_id) = parent.child_span();
        let traceparent = ctx.to_traceparent();
        let start_ns = unix_time_nanos();

        let result = async {
            let handlers = self
                .routes
                .routes
                .get(event_type)
                .ok_or_else(|| format!("Unsupported outbox event type '{event_type}'."))?;
            // A retried message skips the handlers that already ran; a first attempt has none to skip.
            let attempt_count: i32 = row.get("attempt_count");
            let done: Vec<String> = if attempt_count == 0 {
                Vec::new()
            } else {
                sqlx::query_scalar(AssertSqlSafe(format!(
                    "SELECT name FROM {} WHERE outbox_message_id = $1",
                    self.consumers_table
                )))
                .bind(id)
                .fetch_all(&mut **tx)
                .await
                .map_err(|e| e.to_string())?
            };
            for (handler_name, handler) in handlers {
                if done.iter().any(|d| d == handler_name) {
                    continue;
                }
                with_trace_parent(
                    Some(traceparent.clone()),
                    handler(id, occurred_on_utc, content.clone()),
                )
                .await
                .map_err(|e| e.to_string())?;
                handled.message_ids.push(id);
                handled.handler_names.push(handler_name);
            }
            Ok(())
        }
        .await;

        if let Some(sink) = &self.span_sink {
            sink.record_span(RecordedSpan {
                trace_id: ctx.trace_id,
                span_id: ctx.span_id,
                parent_span_id: Some(parent_span_id),
                name: format!("outbox.dispatch {}", self.context_name),
                kind: SpanKind::Producer,
                start_time_unix_nano: start_ns,
                end_time_unix_nano: unix_time_nanos(),
                status_error: result.as_ref().err().cloned(),
                attributes: vec![
                    ("messaging.outbox.context".into(), self.context_name.into()),
                    ("messaging.message.id".into(), id.to_string()),
                    ("messaging.domain_event.type".into(), event_type.to_string()),
                ],
            });
        }
        result
    }

    fn log_failure(&self, id: Uuid, event_type: &str, attempt: i32, error: &str) {
        if attempt >= self.options.max_attempts {
            tracing::error!(
                context = self.context_name,
                %id,
                event_type,
                attempt,
                error,
                "Outbox message exhausted its attempts and stays parked"
            );
        } else {
            tracing::warn!(
                context = self.context_name,
                %id,
                event_type,
                attempt,
                retry_in_seconds = self.options.retry_delay_seconds,
                error,
                "Outbox message failed; retrying"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_workers_are_capped_by_half_the_pool_shared_between_the_modules() {
        // (configured, pool max connections, modules) -> workers per module
        let cases = [
            ((4, 64, 5), 4),
            ((8, 64, 5), 6),
            ((6, 64, 5), 6),
            ((2, 64, 5), 2),
            ((1, 64, 5), 1),
            ((4, 39, 5), 3),
            ((4, 10, 5), 1),
            ((4, 5, 5), 1),
            ((4, 0, 5), 1),
            ((0, 64, 5), 1),
            ((4, 64, 1), 4),
            ((64, 64, 1), 32),
            ((4, 64, 0), 4),
        ];
        for ((configured, pool_max_connections, module_count), expected) in cases {
            assert_eq!(
                effective_workers(configured, pool_max_connections, module_count),
                expected,
                "configured {configured}, pool {pool_max_connections}, modules {module_count}"
            );
        }
        assert_eq!(OutboxOptions::default().workers, 4);
    }
}
