use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::{build_topic_name, IntegrationEvent, RawIntegrationEvent};

pub(crate) type HandlerFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
pub(crate) type RawHandler = Arc<dyn Fn(RawIntegrationEvent) -> HandlerFuture + Send + Sync>;

/// One named consumer of one topic. Each subscription gets its own queue on either transport.
pub struct Subscription {
    pub topic_name: String,
    pub event_type_name: String,
    pub name: String,
    pub handler_type_name: String,
    pub(crate) handler: RawHandler,
    pub(crate) delivered: AtomicU64,
    pub(crate) retried: AtomicU64,
    pub(crate) dead_lettered: AtomicU64,
}

/// The subscription table. Modules add to it while they are built; the bus freezes it on start.
#[derive(Default)]
pub struct Subscriptions {
    entries: Mutex<Vec<Arc<Subscription>>>,
    frozen: AtomicBool,
}

impl Subscriptions {
    /// Subscribes `handler` to `E`'s topic under a unique `name` (it doubles as the inbox consumer name).
    pub fn subscribe<E, F, Fut>(&self, name: &str, handler_type_name: &str, handler: F)
    where
        E: IntegrationEvent,
        F: Fn(E) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), String>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        let raw: RawHandler = Arc::new(move |event: RawIntegrationEvent| {
            let handler = Arc::clone(&handler);
            Box::pin(async move {
                let typed: E = serde_json::from_value(event.payload)
                    .map_err(|e| format!("Failed to deserialize {}: {e}", E::EVENT_TYPE_NAME))?;
                handler(typed).await
            })
        });
        self.add(E::EVENT_TYPE_NAME, name, handler_type_name, raw);
    }

    pub(crate) fn add(
        &self,
        event_type_name: &str,
        name: &str,
        handler_type_name: &str,
        handler: RawHandler,
    ) {
        assert!(
            !self.frozen.load(Ordering::SeqCst),
            "Subscription '{name}' was added after the event bus started."
        );
        let mut entries = self.entries.lock().expect("subscriptions lock");
        assert!(
            !entries.iter().any(|s| s.name.eq_ignore_ascii_case(name)),
            "Subscription '{name}' is registered twice."
        );
        entries.push(Arc::new(Subscription {
            topic_name: build_topic_name(event_type_name),
            event_type_name: event_type_name.to_string(),
            name: name.to_string(),
            handler_type_name: handler_type_name.to_string(),
            handler,
            delivered: AtomicU64::new(0),
            retried: AtomicU64::new(0),
            dead_lettered: AtomicU64::new(0),
        }));
    }

    pub(crate) fn freeze(&self) -> Vec<Arc<Subscription>> {
        self.frozen.store(true, Ordering::SeqCst);
        self.all()
    }

    pub fn all(&self) -> Vec<Arc<Subscription>> {
        self.entries.lock().expect("subscriptions lock").clone()
    }
}
