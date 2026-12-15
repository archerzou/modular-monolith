use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use tokio::task::JoinHandle;

use super::{EventBus, RawIntegrationEvent, Subscription, SubscriptionDispatcher, Subscriptions};
use crate::domain::{AppError, AppResult};
use crate::telemetry::{record_publish_span, W3cTraceContext};

struct Delivery {
    event: RawIntegrationEvent,
    receipt: oneshot::Sender<bool>,
}

struct Channel {
    subscription: Arc<Subscription>,
    sender: mpsc::Sender<Delivery>,
    pending: Arc<AtomicUsize>,
}

/// One bounded `tokio::sync::mpsc` queue per subscription, routed by topic in O(1), read by
/// `concurrency` competing consumers. Publishing waits until every subscriber's handler committed,
/// so a failure keeps the outbox row for a retry.
pub struct InMemoryEventBus {
    subscriptions: Arc<Subscriptions>,
    dispatcher: Arc<SubscriptionDispatcher>,
    capacity: usize,
    concurrency: usize,
    routes: OnceLock<HashMap<String, Vec<Channel>>>,
    consumers: Mutex<Vec<JoinHandle<()>>>,
}

impl InMemoryEventBus {
    pub fn new(
        subscriptions: Arc<Subscriptions>,
        dispatcher: Arc<SubscriptionDispatcher>,
        capacity: usize,
        concurrency: usize,
    ) -> Self {
        Self {
            subscriptions,
            dispatcher,
            capacity: capacity.max(16),
            concurrency: concurrency.max(1),
            routes: OnceLock::new(),
            consumers: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl EventBus for InMemoryEventBus {
    fn transport_name(&self) -> &'static str {
        "in-memory"
    }

    async fn publish_raw(&self, mut event: RawIntegrationEvent) -> AppResult<()> {
        let routes = self.routes.get().ok_or_else(|| {
            AppError::failure("EventBus.NotStarted", "The event bus has not started.")
        })?;
        self.dispatcher.record_published(&event.topic_name);
        let Some(channels) = routes.get(&event.topic_name).filter(|c| !c.is_empty()) else {
            return Ok(());
        };

        let parent = event
            .trace_parent
            .as_deref()
            .and_then(W3cTraceContext::parse_traceparent)
            .unwrap_or_else(W3cTraceContext::generate_root);
        event.trace_parent = Some(record_publish_span(
            self.dispatcher.span_sink(),
            &parent,
            self.transport_name(),
            &event.topic_name,
            event.id,
            channels.len(),
        ));

        let mut receipts = Vec::with_capacity(channels.len());
        for channel in channels {
            let (receipt, received) = oneshot::channel();
            channel.pending.fetch_add(1, Ordering::SeqCst);
            if channel
                .sender
                .send(Delivery {
                    event: event.clone(),
                    receipt,
                })
                .await
                .is_err()
            {
                channel.pending.fetch_sub(1, Ordering::SeqCst);
                return Err(AppError::failure(
                    "EventBus.Stopped",
                    format!("Subscription '{}' is closed.", channel.subscription.name),
                ));
            }
            receipts.push(received);
        }
        for received in receipts {
            if !received.await.unwrap_or(false) {
                return Err(AppError::failure(
                    "EventBus.DeadLettered",
                    "A subscriber dead-lettered the event.",
                ));
            }
        }
        Ok(())
    }

    async fn start(&self) -> AppResult<()> {
        if self.routes.get().is_some() {
            return Ok(());
        }
        let mut routes: HashMap<String, Vec<Channel>> = HashMap::new();
        let mut consumers = Vec::new();
        for subscription in self.subscriptions.freeze() {
            let (sender, receiver) = mpsc::channel::<Delivery>(self.capacity);
            let receiver = Arc::new(AsyncMutex::new(receiver));
            let pending = Arc::new(AtomicUsize::new(0));
            for _ in 0..self.concurrency {
                let receiver = Arc::clone(&receiver);
                let dispatcher = Arc::clone(&self.dispatcher);
                let sub = Arc::clone(&subscription);
                let queued = Arc::clone(&pending);
                consumers.push(tokio::spawn(async move {
                    loop {
                        // The lock is held only while waiting for the next delivery, never while
                        // handling one, so the consumers handle deliveries side by side.
                        let Some(delivery) = receiver.lock().await.recv().await else {
                            break;
                        };
                        queued.fetch_sub(1, Ordering::SeqCst);
                        let delivered = dispatcher.deliver(&sub, delivery.event, "in-memory").await;
                        let _ = delivery.receipt.send(delivered);
                    }
                }));
            }
            routes
                .entry(subscription.topic_name.clone())
                .or_default()
                .push(Channel {
                    subscription,
                    sender,
                    pending,
                });
        }
        if self.routes.set(routes).is_ok() {
            if let Ok(mut handles) = self.consumers.lock() {
                handles.extend(consumers);
            }
        }
        Ok(())
    }

    async fn stop(&self) {
        let handles: Vec<JoinHandle<()>> = self
            .consumers
            .lock()
            .map(|mut h| h.drain(..).collect())
            .unwrap_or_default();
        for handle in handles {
            handle.abort();
        }
    }

    async fn pending_count(&self, subscription_name: &str) -> usize {
        self.routes
            .get()
            .into_iter()
            .flat_map(|routes| routes.values().flatten())
            .find(|c| c.subscription.name == subscription_name)
            .map_or(0, |c| c.pending.load(Ordering::SeqCst))
    }
}
