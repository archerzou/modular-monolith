namespace ModularMonolith.Common.EventBus;

/// <summary>
/// Publishes integration events to topic subscribers. Two transports implement it:
/// <see cref="InMemoryEventBus"/> (bounded channels, the default) and <see cref="RabbitMqEventBus"/>.
/// Pick one with <c>EventBus:Transport</c> (<c>InMemory</c> or <c>RabbitMq</c>).
/// </summary>
public interface IEventBus
{
    /// <summary>Short transport name reported by diagnostics and telemetry.</summary>
    string TransportName { get; }

    Task PublishAsync<TIntegrationEvent>(
        TIntegrationEvent integrationEvent,
        CancellationToken cancellationToken = default)
        where TIntegrationEvent : IIntegrationEvent;

    /// <summary>Messages waiting for, or being processed by, one subscription.</summary>
    ValueTask<int> GetPendingCountAsync(string subscriptionName, CancellationToken cancellationToken = default);
}
