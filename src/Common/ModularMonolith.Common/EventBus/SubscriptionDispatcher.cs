using System.Collections.Concurrent;
using System.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ModularMonolith.Common.EventBus;

/// <summary>
/// Runs one subscription's handler for one event, shared by every transport: retries with exponential
/// backoff, OpenTelemetry consumer spans, delivery counters and the dead-letter list.
/// </summary>
public sealed class SubscriptionDispatcher(
    EventBusSubscriptions subscriptions,
    IServiceScopeFactory scopeFactory,
    IOptions<EventBusOptions> options,
    ILogger<SubscriptionDispatcher> logger)
{
    private readonly EventBusOptions _options = options.Value;
    private readonly ConcurrentDictionary<(Guid EventId, string Subscription), StoredDeadLetter> _deadLetters = new();
    private int _inFlight;
    private long _published;

    internal int InFlight => Volatile.Read(ref _inFlight);

    internal long Published => Interlocked.Read(ref _published);

    internal IEnumerable<DeadLetterItem> DeadLetters => _deadLetters.Values.Select(d => d.Item);

    internal void RecordPublished(string topic)
    {
        Interlocked.Increment(ref _published);
        EventBusTelemetry.PublishedCounter.Add(1, new KeyValuePair<string, object?>("topic", topic));
    }

    /// <summary>Returns <c>true</c> once the handler succeeds, or <c>false</c> after the last attempt is dead-lettered.</summary>
    public async Task<bool> DeliverAsync(
        EventBusSubscription subscription,
        IIntegrationEvent integrationEvent,
        ActivityContext producerContext,
        string transportName,
        CancellationToken cancellationToken)
    {
        Interlocked.Increment(ref _inFlight);
        try
        {
            return await DeliverWithRetryAsync(subscription, integrationEvent, producerContext, transportName, cancellationToken);
        }
        finally
        {
            Interlocked.Decrement(ref _inFlight);
        }
    }

    internal async Task<bool> ReplayAsync(Guid deadLetterId, string transportName, CancellationToken cancellationToken)
    {
        StoredDeadLetter? stored = _deadLetters.Values.FirstOrDefault(d => d.Item.Id == deadLetterId);
        if (stored is null)
        {
            return false;
        }

        await DeliverAsync(stored.Subscription, stored.Event, default, transportName, cancellationToken);
        return true;
    }

    private async Task<bool> DeliverWithRetryAsync(
        EventBusSubscription subscription,
        IIntegrationEvent integrationEvent,
        ActivityContext producerContext,
        string transportName,
        CancellationToken cancellationToken)
    {
        int maxAttempts = Math.Max(1, _options.MaxDeliveryAttempts);
        SubscriptionMetrics metrics = subscriptions.MetricsFor(subscription);
        KeyValuePair<string, object?>[] tags =
        [
            new("topic", subscription.TopicName),
            new("subscription", subscription.Name)
        ];

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            using Activity? activity = EventBusTelemetry.ActivitySource.StartActivity(
                $"process {subscription.Name}",
                ActivityKind.Consumer,
                producerContext);
            activity?.SetTag("messaging.system", transportName);
            activity?.SetTag("messaging.destination.name", subscription.TopicName);
            activity?.SetTag("messaging.consumer.group.name", subscription.Name);
            activity?.SetTag("messaging.message.id", integrationEvent.Id.ToString());
            activity?.SetTag("messaging.delivery.attempt", attempt);

            try
            {
                await using AsyncServiceScope scope = scopeFactory.CreateAsyncScope();
                IIntegrationEventHandler handler =
                    (IIntegrationEventHandler)scope.ServiceProvider.GetRequiredService(subscription.HandlerType);
                await handler.Handle(integrationEvent, cancellationToken);

                _deadLetters.TryRemove((integrationEvent.Id, subscription.Name), out _);
                metrics.RecordDelivered();
                EventBusTelemetry.DeliveredCounter.Add(1, tags);
                return true;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                activity?.SetStatus(ActivityStatusCode.Error, ex.Message);

                if (attempt >= maxAttempts)
                {
                    logger.LogError(
                        ex,
                        "Subscription {SubscriptionName} exhausted {MaxAttempts} attempts for event {EventId}; dead-lettered.",
                        subscription.Name,
                        maxAttempts,
                        integrationEvent.Id);
                    RecordDeadLetter(subscription, integrationEvent, attempt, ex);
                    metrics.RecordDeadLetter();
                    EventBusTelemetry.DeadLetteredCounter.Add(1, tags);
                    return false;
                }

                int backoffMs = _options.InitialRetryDelayMs * (1 << (attempt - 1));
                logger.LogWarning(
                    ex,
                    "Subscription {SubscriptionName} failed event {EventId} on attempt {Attempt}/{MaxAttempts}; retrying in {BackoffMs}ms.",
                    subscription.Name,
                    integrationEvent.Id,
                    attempt,
                    maxAttempts,
                    backoffMs);
                metrics.RecordRetry();
                EventBusTelemetry.RetriedCounter.Add(1, tags);
                await Task.Delay(backoffMs, cancellationToken);
            }
        }

        return false;
    }

    private void RecordDeadLetter(
        EventBusSubscription subscription,
        IIntegrationEvent integrationEvent,
        int attempts,
        Exception exception)
    {
        // A redelivery that fails again updates the existing entry, so its id stays stable for replay.
        _deadLetters.AddOrUpdate(
            (integrationEvent.Id, subscription.Name),
            _ => Store(Guid.CreateVersion7()),
            (_, existing) => Store(existing.Item.Id));

        StoredDeadLetter Store(Guid id) => new(
            new DeadLetterItem(
                id,
                integrationEvent.Id,
                subscription.TopicName,
                subscription.Name,
                exception.Message,
                attempts,
                DateTime.UtcNow),
            subscription,
            integrationEvent);
    }

    private sealed record StoredDeadLetter(DeadLetterItem Item, EventBusSubscription Subscription, IIntegrationEvent Event);
}
