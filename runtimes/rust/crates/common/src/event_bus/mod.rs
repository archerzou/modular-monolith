//! Integration events between modules. Publishers depend on [`EventBus`]; the transport behind it is
//! chosen by `EventBus__Transport`: bounded in-process channels (default) or RabbitMQ. Both share one
//! [`SubscriptionDispatcher`] for retries, dead letters and replay.

mod diagnostics;
mod dispatcher;
mod in_memory;
mod rabbitmq;
mod subscriptions;

use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::domain::{AppError, AppResult};
use crate::telemetry::{current_trace_parent, SpanSink};

pub use diagnostics::{EventBusDiagnostics, EventBusSnapshot, SubscriptionTelemetry};
pub use dispatcher::{DeadLetterItem, EventBusOptions, SubscriptionDispatcher};
pub use in_memory::InMemoryEventBus;
pub use rabbitmq::{RabbitMqEventBus, RabbitMqOptions};
pub use subscriptions::{Subscription, Subscriptions};

pub trait IntegrationEvent: Serialize + DeserializeOwned + Send + Sync + 'static {
    const EVENT_TYPE_NAME: &'static str;

    fn event_id(&self) -> Uuid;
    fn occurred_on_utc(&self) -> DateTime<Utc>;
}

/// An integration event as it travels: the JSON payload plus routing and tracing metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawIntegrationEvent {
    pub id: Uuid,
    pub event_type_name: String,
    pub topic_name: String,
    pub occurred_on_utc: DateTime<Utc>,
    pub payload: serde_json::Value,
    pub trace_parent: Option<String>,
}

/// `OrderPlacedIntegrationEvent` -> `order-placed`.
pub fn build_topic_name(event_type_name: &str) -> String {
    let raw = event_type_name
        .strip_suffix("IntegrationEvent")
        .filter(|s| !s.is_empty())
        .unwrap_or(event_type_name);
    let mut out = String::with_capacity(raw.len() + 8);
    for (idx, ch) in raw.chars().enumerate() {
        if idx > 0 && ch.is_ascii_uppercase() {
            out.push('-');
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

/// The publishing side of the bus. Implemented by [`InMemoryEventBus`] and [`RabbitMqEventBus`].
#[async_trait]
pub trait EventBus: Send + Sync {
    fn transport_name(&self) -> &'static str;

    /// Returns once every subscriber has the event: committed by its handler (in-memory) or
    /// confirmed by the broker (RabbitMQ). An error leaves the outbox row pending for a retry.
    async fn publish_raw(&self, event: RawIntegrationEvent) -> AppResult<()>;

    /// Freezes the subscriptions and starts consuming.
    async fn start(&self) -> AppResult<()>;

    async fn stop(&self);

    /// Messages waiting for a subscription that its handler has not picked up yet.
    async fn pending_count(&self, subscription_name: &str) -> usize;
}

pub async fn publish_integration_event<E: IntegrationEvent>(
    bus: &dyn EventBus,
    event: &E,
) -> AppResult<()> {
    let payload = serde_json::to_value(event)
        .map_err(|e| AppError::failure("EventBus.Serialize", e.to_string()))?;
    bus.publish_raw(RawIntegrationEvent {
        id: event.event_id(),
        event_type_name: E::EVENT_TYPE_NAME.to_string(),
        topic_name: build_topic_name(E::EVENT_TYPE_NAME),
        occurred_on_utc: event.occurred_on_utc(),
        payload,
        trace_parent: current_trace_parent(),
    })
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventBusTransport {
    InMemory,
    RabbitMq,
}

impl EventBusTransport {
    /// `InMemory` (default) or `RabbitMq`, case-insensitive.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "inmemory" | "in-memory" => Ok(Self::InMemory),
            "rabbitmq" => Ok(Self::RabbitMq),
            other => Err(format!(
                "EventBus:Transport '{other}' is not supported; use InMemory or RabbitMq."
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct EventBusConfig {
    pub transport: EventBusTransport,
    pub options: EventBusOptions,
    pub rabbitmq: RabbitMqOptions,
}

pub struct EventBusRuntime {
    pub bus: Arc<dyn EventBus>,
    pub subscriptions: Arc<Subscriptions>,
    pub diagnostics: Arc<EventBusDiagnostics>,
}

/// Builds the configured transport. Modules subscribe on `subscriptions` before `bus.start()`.
pub fn create_event_bus(config: EventBusConfig, span_sink: Option<SpanSink>) -> EventBusRuntime {
    let subscriptions = Arc::new(Subscriptions::default());
    let dispatcher = Arc::new(SubscriptionDispatcher::new(
        config.options.clone(),
        span_sink,
    ));
    let bus: Arc<dyn EventBus> = match config.transport {
        EventBusTransport::InMemory => Arc::new(InMemoryEventBus::new(
            Arc::clone(&subscriptions),
            Arc::clone(&dispatcher),
            config.options.channel_capacity,
            config.options.consumer_concurrency,
        )),
        EventBusTransport::RabbitMq => Arc::new(RabbitMqEventBus::new(
            config.rabbitmq,
            Arc::clone(&subscriptions),
            Arc::clone(&dispatcher),
            config.options.consumer_concurrency,
        )),
    };
    let diagnostics = Arc::new(EventBusDiagnostics::new(
        Arc::clone(&bus),
        Arc::clone(&subscriptions),
        dispatcher,
    ));
    EventBusRuntime {
        bus,
        subscriptions,
        diagnostics,
    }
}

#[cfg(test)]
mod tests;
