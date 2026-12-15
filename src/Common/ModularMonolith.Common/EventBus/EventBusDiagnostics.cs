using System.Diagnostics;

namespace ModularMonolith.Common.EventBus;

public sealed record TopicSubscriptionTelemetry(
    string TopicName,
    string EventTypeName,
    string SubscriptionName,
    string HandlerTypeName,
    int PendingMessages,
    long DeliveredCount,
    long RetriedCount,
    long DeadLetteredCount);

public sealed record DeadLetterItem(
    Guid Id,
    Guid EventId,
    string TopicName,
    string SubscriptionName,
    string ErrorMessage,
    int Attempts,
    DateTime FailedAtUtc);

/// <summary>Public, anonymous-safe view: counters and subscriptions, no error text.</summary>
public sealed record EventBusSnapshot(
    string Transport,
    long TotalPublished,
    long TotalDelivered,
    long TotalRetried,
    long TotalDeadLettered,
    int ActiveInFlight,
    IReadOnlyCollection<TopicSubscriptionTelemetry> Subscriptions);

/// <summary>Read model over the dispatcher and the selected transport for the system endpoints and tests.</summary>
public sealed class EventBusDiagnostics(
    IEventBus eventBus,
    EventBusSubscriptions subscriptions,
    SubscriptionDispatcher dispatcher)
{
    public string TransportName => eventBus.TransportName;

    public async Task<EventBusSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default)
    {
        List<TopicSubscriptionTelemetry> rows = [];
        foreach (EventBusSubscription subscription in subscriptions.All)
        {
            SubscriptionMetrics metrics = subscriptions.MetricsFor(subscription);
            rows.Add(new TopicSubscriptionTelemetry(
                subscription.TopicName,
                subscription.EventType.Name,
                subscription.Name,
                HandlerDisplayName(subscription.HandlerType),
                await eventBus.GetPendingCountAsync(subscription.Name, cancellationToken),
                metrics.Delivered,
                metrics.Retried,
                metrics.DeadLettered));
        }

        return new EventBusSnapshot(
            eventBus.TransportName,
            dispatcher.Published,
            rows.Sum(r => r.DeliveredCount),
            rows.Sum(r => r.RetriedCount),
            rows.Sum(r => r.DeadLetteredCount),
            dispatcher.InFlight,
            rows);
    }

    public IReadOnlyCollection<DeadLetterItem> GetDeadLetters() =>
        dispatcher.DeadLetters.OrderByDescending(d => d.FailedAtUtc).ToArray();

    public Task<bool> ReplayDeadLetterAsync(Guid deadLetterId, CancellationToken cancellationToken = default) =>
        dispatcher.ReplayAsync(deadLetterId, eventBus.TransportName, cancellationToken);

    public async Task<bool> WaitForIdleAsync(TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        Stopwatch stopwatch = Stopwatch.StartNew();
        while (stopwatch.Elapsed < timeout)
        {
            if (await IsIdleAsync(cancellationToken))
            {
                await Task.Delay(20, cancellationToken);
                if (await IsIdleAsync(cancellationToken))
                {
                    return true;
                }
            }

            await Task.Delay(15, cancellationToken);
        }

        return false;
    }

    private async Task<bool> IsIdleAsync(CancellationToken cancellationToken)
    {
        if (dispatcher.InFlight > 0)
        {
            return false;
        }

        foreach (EventBusSubscription subscription in subscriptions.All)
        {
            if (await eventBus.GetPendingCountAsync(subscription.Name, cancellationToken) > 0)
            {
                return false;
            }
        }

        return true;
    }

    /// <summary>The idempotent inbox wrapper is generic; report the module handler it wraps.</summary>
    private static string HandlerDisplayName(Type handlerType) =>
        handlerType.IsGenericType
            ? handlerType.GetGenericArguments().FirstOrDefault(a => typeof(IIntegrationEventHandler).IsAssignableFrom(a))?.Name
              ?? handlerType.Name
            : handlerType.Name;
}
