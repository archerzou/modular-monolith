using System.Collections.Frozen;
using System.Diagnostics;
using System.Threading.Channels;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ModularMonolith.Common.EventBus;

/// <summary>
/// Default transport: one bounded <see cref="Channel{T}"/> per subscription, routed by topic in O(1), read by
/// <see cref="EventBusOptions.ConsumerConcurrency"/> consumers.
/// <see cref="PublishAsync{TIntegrationEvent}"/> completes only after every subscriber handled the event, so a
/// dead-lettered delivery fails the publish and the outbox row stays pending for a later retry.
/// </summary>
public sealed class InMemoryEventBus : BackgroundService, IEventBus
{
    private readonly EventBusSubscriptions _subscriptions;
    private readonly SubscriptionDispatcher _dispatcher;
    private readonly ILogger<InMemoryEventBus> _logger;
    private readonly FrozenDictionary<string, Channel<Delivery>> _channels;
    private readonly int _consumerConcurrency;

    public InMemoryEventBus(
        EventBusSubscriptions subscriptions,
        SubscriptionDispatcher dispatcher,
        IOptions<EventBusOptions> options,
        ILogger<InMemoryEventBus> logger)
    {
        _subscriptions = subscriptions;
        _dispatcher = dispatcher;
        _logger = logger;

        _consumerConcurrency = options.Value.EffectiveConsumerConcurrency;

        int capacity = Math.Max(16, options.Value.ChannelCapacity);
        _channels = subscriptions.All.ToFrozenDictionary(
            s => s.Name,
            _ => Channel.CreateBounded<Delivery>(new BoundedChannelOptions(capacity)
            {
                FullMode = BoundedChannelFullMode.Wait,
                SingleReader = _consumerConcurrency == 1,
                SingleWriter = false
            }),
            StringComparer.OrdinalIgnoreCase);
    }

    public string TransportName => "in-memory";

    public async Task PublishAsync<TIntegrationEvent>(
        TIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
        where TIntegrationEvent : IIntegrationEvent
    {
        ArgumentNullException.ThrowIfNull(integrationEvent);

        Type eventType = integrationEvent.GetType();
        string topic = EventBusSubscriptions.TopicName(eventType);
        _dispatcher.RecordPublished(topic);

        using Activity? activity = EventBusTelemetry.StartPublish(TransportName, topic, integrationEvent.Id);
        ActivityContext producerContext = activity?.Context ?? Activity.Current?.Context ?? default;

        List<Task<bool>> receipts = [];
        foreach (EventBusSubscription subscription in _subscriptions.For(eventType))
        {
            TaskCompletionSource<bool> receipt = new(TaskCreationOptions.RunContinuationsAsynchronously);
            receipts.Add(receipt.Task);
            await _channels[subscription.Name].Writer.WriteAsync(
                new Delivery(integrationEvent, producerContext, receipt),
                cancellationToken);
        }

        bool[] results = await Task.WhenAll(receipts).WaitAsync(cancellationToken);
        if (results.Any(delivered => !delivered))
        {
            throw new InvalidOperationException(
                $"At least one subscriber of '{topic}' dead-lettered event {integrationEvent.Id}; the outbox message stays pending.");
        }
    }

    public ValueTask<int> GetPendingCountAsync(string subscriptionName, CancellationToken cancellationToken = default) =>
        ValueTask.FromResult(_channels.TryGetValue(subscriptionName, out Channel<Delivery>? channel) ? channel.Reader.Count : 0);

    protected override Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _logger.LogInformation(
            "In-memory event bus started with {SubscriptionCount} subscriptions, {ConsumerConcurrency} consumer(s) each.",
            _subscriptions.All.Length,
            _consumerConcurrency);

        return Task.WhenAll(
            from subscription in _subscriptions.All
            from _ in Enumerable.Range(0, _consumerConcurrency)
            select ConsumeAsync(subscription, stoppingToken));
    }

    private async Task ConsumeAsync(EventBusSubscription subscription, CancellationToken stoppingToken)
    {
        await foreach (Delivery delivery in _channels[subscription.Name].Reader.ReadAllAsync(stoppingToken))
        {
            bool delivered = await _dispatcher.DeliverAsync(
                subscription,
                delivery.Event,
                delivery.ProducerContext,
                TransportName,
                stoppingToken);
            delivery.Receipt.TrySetResult(delivered);
        }
    }

    private sealed record Delivery(
        IIntegrationEvent Event,
        ActivityContext ProducerContext,
        TaskCompletionSource<bool> Receipt);
}
