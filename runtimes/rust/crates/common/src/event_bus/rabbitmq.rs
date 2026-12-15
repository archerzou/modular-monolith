use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use lapin::message::Delivery;
use lapin::options::{
    BasicAckOptions, BasicCancelOptions, BasicConsumeOptions, BasicNackOptions,
    BasicPublishOptions, BasicQosOptions, ConfirmSelectOptions, ExchangeDeclareOptions,
    QueueBindOptions, QueueDeclareOptions,
};
use lapin::types::{AMQPValue, FieldTable, LongString, ShortString};
use lapin::uri::AMQPUri;
use lapin::{BasicProperties, Channel, Connection, ConnectionProperties, ExchangeKind};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::{EventBus, RawIntegrationEvent, Subscription, SubscriptionDispatcher, Subscriptions};
use crate::domain::{AppError, AppResult};
use crate::telemetry::{record_publish_span, W3cTraceContext};

const TRANSPORT: &str = "rabbitmq";

#[derive(Debug, Clone)]
pub struct RabbitMqOptions {
    pub connection_string: String,
    pub exchange: String,
}

impl Default for RabbitMqOptions {
    fn default() -> Self {
        Self {
            connection_string: "amqp://guest:guest@localhost:5672/%2f".into(),
            exchange: "integration-events".into(),
        }
    }
}

struct Connected {
    connection: Connection,
    publish: Channel,
    inspect: Channel,
    consumers: Vec<(Channel, ShortString)>,
}

struct Inner {
    options: RabbitMqOptions,
    /// Prefetch and consumer loops per subscription queue.
    concurrency: u16,
    subscriptions: Arc<Subscriptions>,
    dispatcher: Arc<SubscriptionDispatcher>,
    subs: OnceLock<Vec<Arc<Subscription>>>,
    state: Mutex<Option<Connected>>,
    unacked: AtomicUsize,
    stopping: AtomicBool,
}

/// Parses an AMQP URI. A bare trailing slash (`amqp://host:5672/`) means the default `/` virtual
/// host, as the .NET, Go, Node and Python clients read it, not the empty virtual host.
fn parse_connection_string(raw: &str) -> Result<AMQPUri, String> {
    let mut uri: AMQPUri = raw
        .parse()
        .map_err(|e| format!("EventBus:RabbitMq:ConnectionString is not a valid AMQP URI: {e}"))?;
    if uri.vhost.is_empty() {
        uri.vhost = "/".into();
    }
    Ok(uri)
}

/// Publishes to a durable topic exchange (routing key = topic) and consumes one durable queue per
/// subscription with manual acks, handling up to `concurrency` deliveries of a queue at the same
/// time (the prefetch). A delivery that exhausts its retries is nacked into the subscription's
/// dead-letter queue (`<subscription>.dead-letter`). Publisher confirms are on, so a publish only
/// succeeds once the broker has the message.
pub struct RabbitMqEventBus {
    inner: Arc<Inner>,
    supervisor: StdMutex<Option<JoinHandle<()>>>,
}

impl RabbitMqEventBus {
    pub fn new(
        options: RabbitMqOptions,
        subscriptions: Arc<Subscriptions>,
        dispatcher: Arc<SubscriptionDispatcher>,
        concurrency: usize,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                options,
                concurrency: u16::try_from(concurrency.max(1)).unwrap_or(u16::MAX),
                subscriptions,
                dispatcher,
                subs: OnceLock::new(),
                state: Mutex::new(None),
                unacked: AtomicUsize::new(0),
                stopping: AtomicBool::new(false),
            }),
            supervisor: StdMutex::new(None),
        }
    }
}

impl Inner {
    fn dead_letter_exchange(&self) -> String {
        format!("{}.dead-letter", self.options.exchange)
    }

    fn subs(&self) -> &[Arc<Subscription>] {
        self.subs.get().map(Vec::as_slice).unwrap_or_default()
    }

    /// Keeps a connection open, reconnecting every 2 s while the broker is unreachable.
    async fn supervise(self: Arc<Self>) {
        while !self.stopping.load(Ordering::SeqCst) {
            match self.connect().await {
                Ok(()) => {
                    tracing::info!(
                        exchange = %self.options.exchange,
                        subscriptions = self.subs().len(),
                        "RabbitMQ event bus consuming"
                    );
                    loop {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        if self.stopping.load(Ordering::SeqCst) {
                            return;
                        }
                        let connected = self
                            .state
                            .lock()
                            .await
                            .as_ref()
                            .is_some_and(|s| s.connection.status().connected());
                        if !connected {
                            tracing::warn!("RabbitMQ connection lost; reconnecting");
                            self.state.lock().await.take();
                            break;
                        }
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "RabbitMQ is unreachable; retrying in 2s");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        }
    }

    async fn connect(self: &Arc<Self>) -> Result<(), String> {
        let uri = parse_connection_string(&self.options.connection_string)?;
        self.open(uri).await.map_err(|e| e.to_string())
    }

    async fn open(self: &Arc<Self>, uri: AMQPUri) -> Result<(), lapin::Error> {
        let connection = Connection::connect_uri(uri, ConnectionProperties::default()).await?;
        let publish = connection.create_channel().await?;
        publish
            .confirm_select(ConfirmSelectOptions::default())
            .await?;
        // Publish only after every subscription queue exists, so no event is routed to nowhere.
        self.declare_topology(&publish).await?;
        let inspect = connection.create_channel().await?;

        let mut consumers = Vec::new();
        for sub in self.subs() {
            let channel = connection.create_channel().await?;
            channel
                .basic_qos(self.concurrency, BasicQosOptions::default())
                .await?;
            let tag = ShortString::from(format!("{}-{}", sub.name, Uuid::now_v7()));
            let consumer = channel
                .basic_consume(
                    sub.name.as_str().into(),
                    tag.clone(),
                    BasicConsumeOptions::default(),
                    FieldTable::default(),
                )
                .await?;
            // The loops share the one consumer and hold its lock only while waiting for the next
            // delivery. Each acks its own delivery after handling it, and the prefetch lets the
            // broker hand out one delivery per loop.
            let consumer = Arc::new(Mutex::new(consumer));
            for _ in 0..self.concurrency {
                let inner = Arc::clone(self);
                let sub = Arc::clone(sub);
                let consumer = Arc::clone(&consumer);
                tokio::spawn(async move {
                    loop {
                        let Some(Ok(delivery)) = consumer.lock().await.next().await else {
                            break;
                        };
                        inner.handle(&sub, delivery).await;
                    }
                });
            }
            consumers.push((channel, tag));
        }

        *self.state.lock().await = Some(Connected {
            connection,
            publish,
            inspect,
            consumers,
        });
        Ok(())
    }

    async fn declare_topology(&self, channel: &Channel) -> Result<(), lapin::Error> {
        let durable = ExchangeDeclareOptions {
            durable: true,
            ..ExchangeDeclareOptions::default()
        };
        channel
            .exchange_declare(
                self.options.exchange.as_str().into(),
                ExchangeKind::Topic,
                durable,
                FieldTable::default(),
            )
            .await?;
        let dead_letter_exchange = self.dead_letter_exchange();
        channel
            .exchange_declare(
                dead_letter_exchange.as_str().into(),
                ExchangeKind::Direct,
                durable,
                FieldTable::default(),
            )
            .await?;
        let durable_queue = QueueDeclareOptions {
            durable: true,
            ..QueueDeclareOptions::default()
        };
        for sub in self.subs() {
            let dead_letter_queue = format!("{}.dead-letter", sub.name);
            channel
                .queue_declare(
                    dead_letter_queue.as_str().into(),
                    durable_queue,
                    FieldTable::default(),
                )
                .await?;
            channel
                .queue_bind(
                    dead_letter_queue.as_str().into(),
                    dead_letter_exchange.as_str().into(),
                    sub.name.as_str().into(),
                    QueueBindOptions::default(),
                    FieldTable::default(),
                )
                .await?;
            let mut args = FieldTable::default();
            args.insert(
                "x-dead-letter-exchange".into(),
                AMQPValue::LongString(LongString::from(dead_letter_exchange.as_str())),
            );
            args.insert(
                "x-dead-letter-routing-key".into(),
                AMQPValue::LongString(LongString::from(sub.name.as_str())),
            );
            channel
                .queue_declare(sub.name.as_str().into(), durable_queue, args)
                .await?;
            channel
                .queue_bind(
                    sub.name.as_str().into(),
                    self.options.exchange.as_str().into(),
                    sub.topic_name.as_str().into(),
                    QueueBindOptions::default(),
                    FieldTable::default(),
                )
                .await?;
        }
        Ok(())
    }

    async fn handle(&self, sub: &Arc<Subscription>, delivery: Delivery) {
        self.unacked.fetch_add(1, Ordering::SeqCst);
        let delivered = match decode_delivery(sub, &delivery) {
            Ok(event) => self.dispatcher.deliver(sub, event, TRANSPORT).await,
            Err(error) => {
                tracing::error!(subscription = %sub.name, %error, "Unreadable message; dead-lettered");
                false
            }
        };
        let settled = if delivered {
            delivery.acker.ack(BasicAckOptions::default()).await
        } else {
            delivery
                .acker
                .nack(BasicNackOptions {
                    requeue: false,
                    ..BasicNackOptions::default()
                })
                .await
        };
        if let Err(error) = settled {
            tracing::warn!(subscription = %sub.name, %error, "RabbitMQ acknowledgement failed; the broker will redeliver");
        }
        self.unacked.fetch_sub(1, Ordering::SeqCst);
    }

    /// Gives a starting or reconnecting bus a moment before a publish fails.
    async fn publish_channel(&self, timeout: Duration) -> AppResult<Channel> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(state) = self.state.lock().await.as_ref() {
                if state.publish.status().connected() {
                    return Ok(state.publish.clone());
                }
            }
            if Instant::now() >= deadline {
                return Err(AppError::failure(
                    "EventBus.Disconnected",
                    "RabbitMQ is not connected.",
                ));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

fn decode_delivery(sub: &Subscription, delivery: &Delivery) -> Result<RawIntegrationEvent, String> {
    let payload: serde_json::Value =
        serde_json::from_slice(&delivery.data).map_err(|e| e.to_string())?;
    let id = delivery
        .properties
        .message_id()
        .as_ref()
        .and_then(|m| Uuid::parse_str(m.as_str()).ok())
        .or_else(|| {
            payload
                .get("id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok())
        })
        .ok_or("message has no event id")?;
    let occurred_on_utc = payload
        .get("occurredOnUtc")
        .and_then(|v| v.as_str())
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map_or_else(Utc::now, |d| d.with_timezone(&Utc));
    let trace_parent = delivery
        .properties
        .headers()
        .as_ref()
        .and_then(|h| h.inner().get("traceparent"))
        .and_then(|v| match v {
            AMQPValue::LongString(s) => Some(String::from_utf8_lossy(s.as_bytes()).into_owned()),
            _ => None,
        });
    Ok(RawIntegrationEvent {
        id,
        event_type_name: sub.event_type_name.clone(),
        topic_name: sub.topic_name.clone(),
        occurred_on_utc,
        payload,
        trace_parent,
    })
}

#[async_trait]
impl EventBus for RabbitMqEventBus {
    fn transport_name(&self) -> &'static str {
        TRANSPORT
    }

    async fn publish_raw(&self, event: RawIntegrationEvent) -> AppResult<()> {
        let inner = &self.inner;
        inner.dispatcher.record_published(&event.topic_name);
        let parent = event
            .trace_parent
            .as_deref()
            .and_then(W3cTraceContext::parse_traceparent)
            .unwrap_or_else(W3cTraceContext::generate_root);
        let traceparent = record_publish_span(
            inner.dispatcher.span_sink(),
            &parent,
            TRANSPORT,
            &event.topic_name,
            event.id,
            1,
        );
        let body = serde_json::to_vec(&event.payload)
            .map_err(|e| AppError::failure("EventBus.Serialize", e.to_string()))?;
        let mut headers = FieldTable::default();
        headers.insert(
            "traceparent".into(),
            AMQPValue::LongString(LongString::from(traceparent.as_str())),
        );
        let properties = BasicProperties::default()
            .with_message_id(event.id.to_string().into())
            .with_type(event.topic_name.as_str().into())
            .with_content_type("application/json".into())
            .with_delivery_mode(2)
            .with_timestamp(Utc::now().timestamp().max(0) as u64)
            .with_headers(headers);

        let channel = inner.publish_channel(Duration::from_secs(10)).await?;
        let failed = |e: lapin::Error| AppError::failure("EventBus.PublishFailed", e.to_string());
        let confirmation = channel
            .basic_publish(
                inner.options.exchange.as_str().into(),
                event.topic_name.as_str().into(),
                BasicPublishOptions::default(),
                &body,
                properties,
            )
            .await
            .map_err(failed)?
            .await
            .map_err(failed)?;
        if confirmation.is_nack() {
            return Err(AppError::failure(
                "EventBus.PublishRejected",
                format!("RabbitMQ rejected event {}.", event.id),
            ));
        }
        Ok(())
    }

    async fn start(&self) -> AppResult<()> {
        if self
            .inner
            .subs
            .set(self.inner.subscriptions.freeze())
            .is_err()
        {
            return Ok(());
        }
        let handle = tokio::spawn(Arc::clone(&self.inner).supervise());
        if let Ok(mut supervisor) = self.supervisor.lock() {
            *supervisor = Some(handle);
        }
        Ok(())
    }

    /// Stops consuming, lets in-flight handlers settle their acks (up to 5 s), then closes.
    async fn stop(&self) {
        let inner = &self.inner;
        inner.stopping.store(true, Ordering::SeqCst);
        if let Some(state) = inner.state.lock().await.as_ref() {
            for (channel, tag) in &state.consumers {
                let _ = channel
                    .basic_cancel(tag.clone(), BasicCancelOptions::default())
                    .await;
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while inner.unacked.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        if let Some(state) = inner.state.lock().await.take() {
            let _ = state.connection.close(200, "shutdown".into()).await;
        }
        let handle = self.supervisor.lock().ok().and_then(|mut s| s.take());
        if let Some(handle) = handle {
            handle.abort();
        }
    }

    async fn pending_count(&self, subscription_name: &str) -> usize {
        let inspect = match self.inner.state.lock().await.as_ref() {
            Some(state) => state.inspect.clone(),
            None => return 0,
        };
        let passive = QueueDeclareOptions {
            passive: true,
            ..QueueDeclareOptions::default()
        };
        // Unacked deliveries are counted by the dispatcher's in-flight gauge.
        inspect
            .queue_declare(subscription_name.into(), passive, FieldTable::default())
            .await
            .map_or(0, |q| q.message_count() as usize)
    }
}

#[cfg(test)]
mod uri_tests {
    use super::parse_connection_string;

    #[test]
    fn trailing_slash_and_encoded_slash_both_mean_the_default_vhost() {
        for raw in [
            "amqp://guest:guest@rabbit:5672/",
            "amqp://guest:guest@rabbit:5672/%2f",
            "amqp://guest:guest@rabbit:5672",
        ] {
            assert_eq!(parse_connection_string(raw).unwrap().vhost, "/", "{raw}");
        }
        assert_eq!(
            parse_connection_string("amqp://rabbit/orders")
                .unwrap()
                .vhost,
            "orders"
        );
        assert!(parse_connection_string("not a uri").is_err());
    }
}
