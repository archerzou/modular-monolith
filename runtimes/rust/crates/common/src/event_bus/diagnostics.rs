use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use uuid::Uuid;

use super::{DeadLetterItem, EventBus, SubscriptionDispatcher, Subscriptions};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionTelemetry {
    pub topic_name: String,
    pub event_type_name: String,
    pub subscription_name: String,
    pub handler_type_name: String,
    pub pending_messages: usize,
    pub delivered_count: u64,
    pub retried_count: u64,
    pub dead_lettered_count: u64,
}

/// Counters only: dead-letter details (with their error text) are served separately to `system:read`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventBusSnapshot {
    pub transport: &'static str,
    pub total_published: u64,
    pub total_delivered: u64,
    pub total_retried: u64,
    pub total_dead_lettered: u64,
    pub active_in_flight: usize,
    pub subscriptions: Vec<SubscriptionTelemetry>,
}

/// Read side of the bus for the system endpoints and tests: counters, dead letters, replay, idle wait.
pub struct EventBusDiagnostics {
    bus: Arc<dyn EventBus>,
    subscriptions: Arc<Subscriptions>,
    dispatcher: Arc<SubscriptionDispatcher>,
}

impl EventBusDiagnostics {
    pub fn new(
        bus: Arc<dyn EventBus>,
        subscriptions: Arc<Subscriptions>,
        dispatcher: Arc<SubscriptionDispatcher>,
    ) -> Self {
        Self {
            bus,
            subscriptions,
            dispatcher,
        }
    }

    pub fn transport_name(&self) -> &'static str {
        self.bus.transport_name()
    }

    pub async fn snapshot(&self) -> EventBusSnapshot {
        let mut subscriptions = Vec::new();
        for sub in self.subscriptions.all() {
            subscriptions.push(SubscriptionTelemetry {
                topic_name: sub.topic_name.clone(),
                event_type_name: sub.event_type_name.clone(),
                subscription_name: sub.name.clone(),
                handler_type_name: sub.handler_type_name.clone(),
                pending_messages: self.bus.pending_count(&sub.name).await,
                delivered_count: sub.delivered.load(Ordering::SeqCst),
                retried_count: sub.retried.load(Ordering::SeqCst),
                dead_lettered_count: sub.dead_lettered.load(Ordering::SeqCst),
            });
        }
        subscriptions.sort_by(|a, b| {
            a.topic_name
                .cmp(&b.topic_name)
                .then_with(|| a.subscription_name.cmp(&b.subscription_name))
        });
        EventBusSnapshot {
            transport: self.transport_name(),
            total_published: self.dispatcher.total_published(),
            total_delivered: subscriptions.iter().map(|s| s.delivered_count).sum(),
            total_retried: subscriptions.iter().map(|s| s.retried_count).sum(),
            total_dead_lettered: subscriptions.iter().map(|s| s.dead_lettered_count).sum(),
            active_in_flight: self.dispatcher.in_flight(),
            subscriptions,
        }
    }

    pub fn dead_letters(&self) -> Vec<DeadLetterItem> {
        self.dispatcher.dead_letters()
    }

    pub async fn replay_dead_letter(&self, dead_letter_id: Uuid) -> bool {
        self.dispatcher
            .replay(dead_letter_id, self.transport_name())
            .await
    }

    /// True once nothing is queued or running for a short settle window.
    pub async fn wait_for_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.is_idle().await {
                tokio::time::sleep(Duration::from_millis(20)).await;
                if self.is_idle().await {
                    return true;
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        false
    }

    async fn is_idle(&self) -> bool {
        if self.dispatcher.in_flight() > 0 {
            return false;
        }
        for sub in self.subscriptions.all() {
            if self.bus.pending_count(&sub.name).await > 0 {
                return false;
            }
        }
        true
    }
}
