using System.Collections.Frozen;
using System.Collections.Immutable;

namespace ModularMonolith.Common.EventBus;

/// <summary>
/// One named subscriber of a topic. Registered as a singleton by
/// <c>AddIdempotentIntegrationEventHandler</c>; the handler type is resolved from a fresh scope per delivery.
/// </summary>
public sealed record EventBusSubscription(Type EventType, string TopicName, string Name, Type HandlerType)
{
    public static EventBusSubscription Create<TIntegrationEvent, THandler>(string name)
        where TIntegrationEvent : class, IIntegrationEvent
        where THandler : class, IIntegrationEventHandler<TIntegrationEvent>
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        return new EventBusSubscription(
            typeof(TIntegrationEvent),
            EventBusSubscriptions.TopicName(typeof(TIntegrationEvent)),
            name,
            typeof(THandler));
    }
}

internal sealed class SubscriptionMetrics
{
    private long _delivered;
    private long _retried;
    private long _deadLettered;

    public long Delivered => Interlocked.Read(ref _delivered);

    public long Retried => Interlocked.Read(ref _retried);

    public long DeadLettered => Interlocked.Read(ref _deadLettered);

    public void RecordDelivered() => Interlocked.Increment(ref _delivered);

    public void RecordRetry() => Interlocked.Increment(ref _retried);

    public void RecordDeadLetter() => Interlocked.Increment(ref _deadLettered);
}

/// <summary>Frozen routing table: event type -> its subscriptions, built once at startup.</summary>
public sealed class EventBusSubscriptions
{
    private readonly FrozenDictionary<Type, ImmutableArray<EventBusSubscription>> _byEventType;
    private readonly FrozenDictionary<string, SubscriptionMetrics> _metrics;

    public EventBusSubscriptions(IEnumerable<EventBusSubscription> subscriptions)
    {
        All = subscriptions
            .DistinctBy(s => (s.EventType, s.Name.ToUpperInvariant()))
            .OrderBy(s => s.TopicName, StringComparer.Ordinal)
            .ThenBy(s => s.Name, StringComparer.Ordinal)
            .ToImmutableArray();

        _byEventType = All
            .GroupBy(s => s.EventType)
            .ToFrozenDictionary(g => g.Key, g => g.ToImmutableArray());
        _metrics = All.ToFrozenDictionary(s => s.Name, _ => new SubscriptionMetrics(), StringComparer.OrdinalIgnoreCase);
    }

    public ImmutableArray<EventBusSubscription> All { get; }

    public ImmutableArray<EventBusSubscription> For(Type eventType) =>
        _byEventType.TryGetValue(eventType, out ImmutableArray<EventBusSubscription> matching) ? matching : [];

    internal SubscriptionMetrics MetricsFor(EventBusSubscription subscription) => _metrics[subscription.Name];

    /// <summary><c>UserRegisteredIntegrationEvent</c> -> <c>user-registered</c>.</summary>
    public static string TopicName(Type eventType)
    {
        ArgumentNullException.ThrowIfNull(eventType);

        string raw = eventType.Name;
        const string suffix = "IntegrationEvent";
        if (raw.EndsWith(suffix, StringComparison.Ordinal) && raw.Length > suffix.Length)
        {
            raw = raw[..^suffix.Length];
        }

        return string.Concat(raw.Select((ch, i) =>
            i > 0 && char.IsUpper(ch) ? "-" + char.ToLowerInvariant(ch) : char.ToLowerInvariant(ch).ToString()));
    }
}
