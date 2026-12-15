use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{RawIntegrationEvent, Subscription};
use crate::domain::iso_utc;
use crate::metrics::{
    metrics, EVENT_BUS_DEAD_LETTERED, EVENT_BUS_DELIVERED, EVENT_BUS_PUBLISHED, EVENT_BUS_RETRIED,
};
use crate::telemetry::{
    unix_time_nanos, with_trace_parent, RecordedSpan, SpanKind, SpanSink, W3cTraceContext,
};

#[derive(Debug, Clone)]
pub struct EventBusOptions {
    pub channel_capacity: usize,
    pub max_delivery_attempts: u32,
    pub initial_retry_delay_ms: u64,
    /// Deliveries of one subscription handled at the same time; `1` handles them strictly in order.
    pub consumer_concurrency: usize,
}

impl Default for EventBusOptions {
    fn default() -> Self {
        Self {
            channel_capacity: 1024,
            max_delivery_attempts: 3,
            initial_retry_delay_ms: 75,
            consumer_concurrency: 4,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeadLetterItem {
    pub id: Uuid,
    pub event_id: Uuid,
    pub topic_name: String,
    pub subscription_name: String,
    pub error_message: String,
    pub attempts: u32,
    #[serde(with = "iso_utc")]
    pub failed_at_utc: DateTime<Utc>,
}

struct StoredDeadLetter {
    item: DeadLetterItem,
    subscription: Arc<Subscription>,
    event: RawIntegrationEvent,
}

/// Runs a subscription's handler with retries and exponential backoff, and keeps the dead letters
/// of deliveries that exhausted their attempts so they can be listed and replayed. Shared by both
/// transports.
pub struct SubscriptionDispatcher {
    options: EventBusOptions,
    span_sink: Option<SpanSink>,
    dead_letters: Mutex<HashMap<(String, Uuid), StoredDeadLetter>>,
    in_flight: AtomicUsize,
    published: AtomicU64,
}

impl SubscriptionDispatcher {
    pub fn new(options: EventBusOptions, span_sink: Option<SpanSink>) -> Self {
        Self {
            options,
            span_sink,
            dead_letters: Mutex::new(HashMap::new()),
            in_flight: AtomicUsize::new(0),
            published: AtomicU64::new(0),
        }
    }

    pub(crate) fn span_sink(&self) -> Option<&SpanSink> {
        self.span_sink.as_ref()
    }

    pub(crate) fn record_published(&self, topic: &str) {
        self.published.fetch_add(1, Ordering::SeqCst);
        metrics().add(EVENT_BUS_PUBLISHED, 1, &[("topic", topic)]);
    }

    fn count(name: &str, sub: &Subscription) {
        metrics().add(
            name,
            1,
            &[("topic", &sub.topic_name), ("subscription", &sub.name)],
        );
    }

    pub fn total_published(&self) -> u64 {
        self.published.load(Ordering::SeqCst)
    }

    pub fn in_flight(&self) -> usize {
        self.in_flight.load(Ordering::SeqCst)
    }

    /// Delivers `event` to one subscription. Returns `false` when every attempt failed; the event
    /// is then kept as a dead letter.
    pub async fn deliver(
        &self,
        subscription: &Arc<Subscription>,
        event: RawIntegrationEvent,
        transport: &str,
    ) -> bool {
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        let delivered = self
            .deliver_with_retry(subscription, &event, transport)
            .await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        delivered
    }

    async fn deliver_with_retry(
        &self,
        sub: &Arc<Subscription>,
        event: &RawIntegrationEvent,
        transport: &str,
    ) -> bool {
        let max_attempts = self.options.max_delivery_attempts.max(1);
        for attempt in 1..=max_attempts {
            let parent = event
                .trace_parent
                .as_deref()
                .and_then(W3cTraceContext::parse_traceparent)
                .unwrap_or_else(W3cTraceContext::generate_root);
            let (ctx, parent_span_id) = parent.child_span();
            let start_ns = unix_time_nanos();
            let result =
                with_trace_parent(Some(ctx.to_traceparent()), (sub.handler)(event.clone())).await;
            if let Some(sink) = &self.span_sink {
                sink.record_span(RecordedSpan {
                    trace_id: ctx.trace_id,
                    span_id: ctx.span_id,
                    parent_span_id: Some(parent_span_id),
                    name: format!("process {}", sub.name),
                    kind: SpanKind::Consumer,
                    start_time_unix_nano: start_ns,
                    end_time_unix_nano: unix_time_nanos(),
                    status_error: result.as_ref().err().cloned(),
                    attributes: vec![
                        ("messaging.system".into(), transport.to_string()),
                        ("messaging.destination.name".into(), sub.topic_name.clone()),
                        ("messaging.consumer.group.name".into(), sub.name.clone()),
                        ("messaging.message.id".into(), event.id.to_string()),
                        ("messaging.delivery.attempt".into(), attempt.to_string()),
                    ],
                });
            }

            match result {
                Ok(()) => {
                    sub.delivered.fetch_add(1, Ordering::SeqCst);
                    Self::count(EVENT_BUS_DELIVERED, sub);
                    if let Ok(mut letters) = self.dead_letters.lock() {
                        letters.remove(&(sub.name.clone(), event.id));
                    }
                    return true;
                }
                Err(error) if attempt < max_attempts => {
                    sub.retried.fetch_add(1, Ordering::SeqCst);
                    Self::count(EVENT_BUS_RETRIED, sub);
                    let backoff_ms = self
                        .options
                        .initial_retry_delay_ms
                        .saturating_mul(1u64 << (attempt - 1).min(16));
                    tracing::warn!(
                        subscription = %sub.name,
                        event_id = %event.id,
                        attempt,
                        backoff_ms,
                        %error,
                        "Subscription delivery failed; retrying"
                    );
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                }
                Err(error) => {
                    sub.dead_lettered.fetch_add(1, Ordering::SeqCst);
                    Self::count(EVENT_BUS_DEAD_LETTERED, sub);
                    tracing::error!(
                        subscription = %sub.name,
                        event_id = %event.id,
                        max_attempts,
                        %error,
                        "Subscription exhausted its delivery attempts; dead-lettered"
                    );
                    self.store_dead_letter(sub, event, error, attempt);
                }
            }
        }
        false
    }

    fn store_dead_letter(
        &self,
        sub: &Arc<Subscription>,
        event: &RawIntegrationEvent,
        error: String,
        attempts: u32,
    ) {
        let Ok(mut letters) = self.dead_letters.lock() else {
            return;
        };
        let key = (sub.name.clone(), event.id);
        // A redelivered event keeps its dead-letter id, so a replay link stays valid.
        let id = letters
            .get(&key)
            .map_or_else(Uuid::now_v7, |entry| entry.item.id);
        letters.insert(
            key,
            StoredDeadLetter {
                item: DeadLetterItem {
                    id,
                    event_id: event.id,
                    topic_name: sub.topic_name.clone(),
                    subscription_name: sub.name.clone(),
                    error_message: error,
                    attempts,
                    failed_at_utc: Utc::now(),
                },
                subscription: Arc::clone(sub),
                event: event.clone(),
            },
        );
    }

    /// Newest first.
    pub fn dead_letters(&self) -> Vec<DeadLetterItem> {
        let mut items: Vec<DeadLetterItem> = self
            .dead_letters
            .lock()
            .map(|letters| letters.values().map(|s| s.item.clone()).collect())
            .unwrap_or_default();
        items.sort_by_key(|d| std::cmp::Reverse(d.failed_at_utc));
        items
    }

    /// Runs a dead-lettered delivery again. The inbox makes this safe if the event was handled meanwhile.
    pub async fn replay(&self, dead_letter_id: Uuid, transport: &str) -> bool {
        let stored = self.dead_letters.lock().ok().and_then(|mut letters| {
            let key = letters
                .iter()
                .find(|(_, entry)| entry.item.id == dead_letter_id)
                .map(|(key, _)| key.clone())?;
            letters.remove(&key)
        });
        match stored {
            Some(entry) => {
                self.deliver(&entry.subscription, entry.event, transport)
                    .await;
                true
            }
            None => false,
        }
    }
}
