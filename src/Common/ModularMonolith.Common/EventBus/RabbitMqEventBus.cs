using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;

namespace ModularMonolith.Common.EventBus;

/// <summary>
/// RabbitMQ transport (<c>EventBus:Transport=RabbitMq</c>). Topology, identical in every runtime:
/// <list type="bullet">
/// <item>durable topic exchange <c>{Exchange}</c>, routing key = topic (<c>order-placed</c>);</item>
/// <item>one durable queue per subscription (<c>inventory.order-placed</c>) bound to its topic;</item>
/// <item>failed deliveries (after in-process retries) are rejected into <c>{subscription}.dead-letter</c>
/// through the direct exchange <c>{Exchange}.dead-letter</c>.</item>
/// </list>
/// Messages are camelCase JSON with <c>message_id</c>, <c>type</c> = topic and a W3C <c>traceparent</c> header.
/// Publishing waits for the broker's publisher confirm; consumers ack only after the inbox handler committed.
/// Each queue is consumed with prefetch and handler concurrency <see cref="EventBusOptions.ConsumerConcurrency"/>.
/// </summary>
public sealed class RabbitMqEventBus(
    EventBusSubscriptions subscriptions,
    SubscriptionDispatcher dispatcher,
    IOptions<EventBusOptions> options,
    ILogger<RabbitMqEventBus> logger) : BackgroundService, IEventBus
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly RabbitMqOptions _options = options.Value.RabbitMq;
    private readonly SemaphoreSlim _connectLock = new(1, 1);
    private readonly SemaphoreSlim _topologyLock = new(1, 1);
    private readonly ConcurrentDictionary<string, int> _unacked = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentBag<IChannel> _idlePublishChannels = [];
    private IConnection? _connection;
    private IChannel? _topologyChannel;

    public string TransportName => "rabbitmq";

    private string DeadLetterExchange => $"{_options.Exchange}.dead-letter";

    public async Task PublishAsync<TIntegrationEvent>(
        TIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
        where TIntegrationEvent : IIntegrationEvent
    {
        ArgumentNullException.ThrowIfNull(integrationEvent);

        Type eventType = integrationEvent.GetType();
        string topic = EventBusSubscriptions.TopicName(eventType);
        dispatcher.RecordPublished(topic);

        using Activity? activity = EventBusTelemetry.StartPublish(TransportName, topic, integrationEvent.Id);
        BasicProperties properties = new()
        {
            MessageId = integrationEvent.Id.ToString(),
            Type = topic,
            ContentType = "application/json",
            DeliveryMode = DeliveryModes.Persistent,
            Timestamp = new AmqpTimestamp(DateTimeOffset.UtcNow.ToUnixTimeSeconds()),
            Headers = new Dictionary<string, object?>()
        };
        if (EventBusTelemetry.ToTraceParent(activity?.Context ?? Activity.Current?.Context) is string traceParent)
        {
            properties.Headers["traceparent"] = traceParent;
        }

        byte[] body = JsonSerializer.SerializeToUtf8Bytes(integrationEvent, eventType, JsonOptions);

        await EnsureConnectedAsync(cancellationToken);
        IChannel channel = await RentPublishChannelAsync(cancellationToken);
        try
        {
            // Publisher confirms are enabled, so this throws unless the broker persisted the message.
            await channel.BasicPublishAsync(_options.Exchange, topic, mandatory: false, properties, body, cancellationToken);
        }
        finally
        {
            _idlePublishChannels.Add(channel);
        }
    }

    public async ValueTask<int> GetPendingCountAsync(string subscriptionName, CancellationToken cancellationToken = default)
    {
        int unacked = _unacked.GetValueOrDefault(subscriptionName);
        if (_topologyChannel is not { IsOpen: true } channel)
        {
            return unacked;
        }

        await _topologyLock.WaitAsync(cancellationToken);
        try
        {
            return unacked + (int)await channel.MessageCountAsync(subscriptionName, cancellationToken);
        }
        finally
        {
            _topologyLock.Release();
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await EnsureConnectedAsync(stoppingToken);
                break;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning(ex, "RabbitMQ is unreachable; retrying in 2s.");
                await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken);
            }
        }

        // One channel per subscription: the broker hands it up to ConsumerConcurrency unacked deliveries and the
        // client runs that many handlers at the same time. Each delivery is acked once its own handler committed.
        ushort concurrency = (ushort)Math.Min(options.Value.EffectiveConsumerConcurrency, ushort.MaxValue);
        foreach (EventBusSubscription subscription in subscriptions.All)
        {
            IChannel channel = await _connection!.CreateChannelAsync(
                new CreateChannelOptions(
                    publisherConfirmationsEnabled: false,
                    publisherConfirmationTrackingEnabled: false,
                    consumerDispatchConcurrency: concurrency),
                stoppingToken);
            await channel.BasicQosAsync(0, concurrency, global: false, stoppingToken);

            AsyncEventingBasicConsumer consumer = new(channel);
            consumer.ReceivedAsync += (_, delivery) => HandleDeliveryAsync(channel, subscription, delivery, stoppingToken);
            await channel.BasicConsumeAsync(subscription.Name, autoAck: false, consumer, stoppingToken);
        }

        logger.LogInformation(
            "RabbitMQ event bus consuming {SubscriptionCount} subscriptions on exchange {Exchange}, {ConsumerConcurrency} consumer(s) each.",
            subscriptions.All.Length,
            _options.Exchange,
            concurrency);
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        if (_connection is not null)
        {
            await _connection.CloseAsync(cancellationToken);
        }
    }

    public override void Dispose()
    {
        foreach (IChannel channel in _idlePublishChannels)
        {
            channel.Dispose();
        }

        _topologyChannel?.Dispose();
        _connection?.Dispose();
        _connectLock.Dispose();
        _topologyLock.Dispose();
        base.Dispose();
    }

    private async Task HandleDeliveryAsync(
        IChannel channel,
        EventBusSubscription subscription,
        BasicDeliverEventArgs delivery,
        CancellationToken stoppingToken)
    {
        _unacked.AddOrUpdate(subscription.Name, 1, (_, count) => count + 1);
        try
        {
            IIntegrationEvent? integrationEvent;
            try
            {
                integrationEvent = JsonSerializer.Deserialize(delivery.Body.Span, subscription.EventType, JsonOptions) as IIntegrationEvent;
            }
            catch (JsonException ex)
            {
                logger.LogError(ex, "Subscription {SubscriptionName} received an unreadable message; dead-lettered.", subscription.Name);
                integrationEvent = null;
            }

            bool delivered = integrationEvent is not null && await dispatcher.DeliverAsync(
                subscription,
                integrationEvent,
                ReadParentContext(delivery.BasicProperties),
                TransportName,
                stoppingToken);

            if (delivered)
            {
                await channel.BasicAckAsync(delivery.DeliveryTag, multiple: false, stoppingToken);
            }
            else
            {
                await channel.BasicNackAsync(delivery.DeliveryTag, multiple: false, requeue: false, stoppingToken);
            }
        }
        finally
        {
            _unacked.AddOrUpdate(subscription.Name, 0, (_, count) => count - 1);
        }
    }

    private static ActivityContext ReadParentContext(IReadOnlyBasicProperties properties)
    {
        if (properties.Headers?.TryGetValue("traceparent", out object? raw) == true &&
            raw is byte[] bytes &&
            ActivityContext.TryParse(Encoding.UTF8.GetString(bytes), null, isRemote: true, out ActivityContext parsed))
        {
            return parsed;
        }

        return default;
    }

    /// <summary>
    /// A channel carries one publish at a time, and a publish waits for the broker's confirm. So that concurrent
    /// publishers (the outbox workers) do not queue behind each other, each takes an idle channel, or opens one:
    /// there are never more channels than publishers at the same time.
    /// </summary>
    private async ValueTask<IChannel> RentPublishChannelAsync(CancellationToken cancellationToken)
    {
        while (_idlePublishChannels.TryTake(out IChannel? idle))
        {
            if (idle.IsOpen)
            {
                return idle;
            }

            await idle.DisposeAsync();
        }

        return await _connection!.CreateChannelAsync(
            new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: true),
            cancellationToken);
    }

    private async Task EnsureConnectedAsync(CancellationToken cancellationToken)
    {
        if (_topologyChannel is { IsOpen: true })
        {
            return;
        }

        await _connectLock.WaitAsync(cancellationToken);
        try
        {
            if (_topologyChannel is { IsOpen: true })
            {
                return;
            }

            ConnectionFactory factory = new()
            {
                Uri = new Uri(_options.ConnectionString),
                ClientProvidedName = "modular-monolith",
                AutomaticRecoveryEnabled = true
            };

            _connection ??= await factory.CreateConnectionAsync(cancellationToken);
            IChannel channel = await _connection.CreateChannelAsync(cancellationToken: cancellationToken);

            // Publish only after every subscription queue exists, so no event is routed to nowhere.
            await DeclareTopologyAsync(channel, cancellationToken);
            _topologyChannel = channel;
        }
        finally
        {
            _connectLock.Release();
        }
    }

    private async Task DeclareTopologyAsync(IChannel channel, CancellationToken cancellationToken)
    {
        await channel.ExchangeDeclareAsync(_options.Exchange, ExchangeType.Topic, durable: true, autoDelete: false, cancellationToken: cancellationToken);
        await channel.ExchangeDeclareAsync(DeadLetterExchange, ExchangeType.Direct, durable: true, autoDelete: false, cancellationToken: cancellationToken);

        foreach (EventBusSubscription subscription in subscriptions.All)
        {
            string deadLetterQueue = $"{subscription.Name}.dead-letter";
            await channel.QueueDeclareAsync(deadLetterQueue, durable: true, exclusive: false, autoDelete: false, cancellationToken: cancellationToken);
            await channel.QueueBindAsync(deadLetterQueue, DeadLetterExchange, subscription.Name, cancellationToken: cancellationToken);

            Dictionary<string, object?> arguments = new()
            {
                ["x-dead-letter-exchange"] = DeadLetterExchange,
                ["x-dead-letter-routing-key"] = subscription.Name
            };
            await channel.QueueDeclareAsync(subscription.Name, durable: true, exclusive: false, autoDelete: false, arguments, cancellationToken: cancellationToken);
            await channel.QueueBindAsync(subscription.Name, _options.Exchange, subscription.TopicName, cancellationToken: cancellationToken);
        }
    }
}
