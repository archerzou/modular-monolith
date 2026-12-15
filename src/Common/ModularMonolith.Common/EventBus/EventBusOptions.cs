using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace ModularMonolith.Common.EventBus;

public static class EventBusTransports
{
    public const string InMemory = "InMemory";
    public const string RabbitMq = "RabbitMq";
}

public sealed class EventBusOptions
{
    public const string SectionName = "EventBus";

    /// <summary><c>InMemory</c> (default) or <c>RabbitMq</c>.</summary>
    public string Transport { get; set; } = EventBusTransports.InMemory;

    public int ChannelCapacity { get; set; } = 1024;

    public int MaxDeliveryAttempts { get; set; } = 3;

    public int InitialRetryDelayMs { get; set; } = 75;

    /// <summary>
    /// Deliveries of one subscription handled at the same time (the RabbitMQ prefetch). 1 handles a subscription's
    /// events strictly in the order they were published.
    /// </summary>
    public int ConsumerConcurrency { get; set; } = 4;

    public RabbitMqOptions RabbitMq { get; set; } = new();

    /// <summary><see cref="ConsumerConcurrency"/>, where values below 1 mean 1.</summary>
    public int EffectiveConsumerConcurrency => Math.Max(1, ConsumerConcurrency);

    public bool UsesRabbitMq =>
        string.Equals(Transport, EventBusTransports.RabbitMq, StringComparison.OrdinalIgnoreCase);
}

public sealed class RabbitMqOptions
{
    public string ConnectionString { get; set; } = "amqp://guest:guest@localhost:5672/";

    /// <summary>Durable topic exchange that integration events are published to (routing key = topic).</summary>
    public string Exchange { get; set; } = "integration-events";
}

public static class EventBusTelemetry
{
    public const string ActivitySourceName = "ModularMonolith.Common.EventBus";
    public const string MeterName = "ModularMonolith.Common.EventBus";

    public static readonly ActivitySource ActivitySource = new(ActivitySourceName);
    public static readonly Meter Meter = new(MeterName);

    public static readonly Counter<long> PublishedCounter =
        Meter.CreateCounter<long>("eventbus.published", description: "Integration events published to topics.");

    public static readonly Counter<long> DeliveredCounter =
        Meter.CreateCounter<long>("eventbus.delivered", description: "Subscription deliveries completed.");

    public static readonly Counter<long> RetriedCounter =
        Meter.CreateCounter<long>("eventbus.retried", description: "Subscription delivery retries.");

    public static readonly Counter<long> DeadLetteredCounter =
        Meter.CreateCounter<long>("eventbus.dead_lettered", description: "Subscription messages moved to the dead-letter list.");

    public static Activity? StartPublish(string transport, string topic, Guid messageId)
    {
        Activity? activity = ActivitySource.StartActivity($"publish {topic}", ActivityKind.Producer);
        activity?.SetTag("messaging.system", transport);
        activity?.SetTag("messaging.destination.name", topic);
        activity?.SetTag("messaging.message.id", messageId.ToString());
        return activity;
    }

    public static string? ToTraceParent(ActivityContext? context)
    {
        if (context is not ActivityContext ctx || ctx.TraceId == default)
        {
            return null;
        }

        string flags = ctx.TraceFlags.HasFlag(ActivityTraceFlags.Recorded) ? "01" : "00";
        return $"00-{ctx.TraceId}-{ctx.SpanId}-{flags}";
    }
}
