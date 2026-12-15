//! What the host hands every module when it builds it.

use std::sync::Arc;

use sqlx::PgPool;

use crate::event_bus::{EventBus, Subscriptions};
use crate::kernel::Clock;
use crate::outbox::OutboxOptions;
use crate::telemetry::SpanSink;

#[derive(Clone)]
pub struct ModuleContext {
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    /// Modules subscribe here while they are built, before the bus starts.
    pub subscriptions: Arc<Subscriptions>,
    pub span_sink: Option<SpanSink>,
    pub outbox_options: OutboxOptions,
}
