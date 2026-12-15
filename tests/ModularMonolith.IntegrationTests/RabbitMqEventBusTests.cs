using System.Collections.Concurrent;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using ModularMonolith.Common.EventBus;
using RabbitMQ.Client;
using Testcontainers.RabbitMq;
using Xunit;

namespace ModularMonolith.IntegrationTests;

/// <summary>Exercises the RabbitMQ transport against a real broker: topic routing, retries and the dead-letter queue.</summary>
public sealed class RabbitMqEventBusTests : IAsyncLifetime
{
    private readonly RabbitMqContainer _rabbitMq = new RabbitMqBuilder("rabbitmq:4-management-alpine").Build();

    public sealed record PingIntegrationEvent(Guid Id, DateTime OccurredOnUtc, string Payload)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed record PongIntegrationEvent(Guid Id, DateTime OccurredOnUtc)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed record GatedIntegrationEvent(Guid Id, DateTime OccurredOnUtc, int Number)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed class Probe
    {
        private readonly TaskCompletionSource _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _insideGate;
        private int _maxInsideGate;

        public int InsideGate => Volatile.Read(ref _insideGate);

        public int MaxInsideGate => Volatile.Read(ref _maxInsideGate);

        public ConcurrentBag<int> Gated { get; } = [];

        public void OpenGate() => _gate.TrySetResult();

        /// <summary>Keeps the delivery inside its handler, unacked, until the test opens the gate.</summary>
        public async Task PassGateAsync(int number, CancellationToken cancellationToken)
        {
            int inside = Interlocked.Increment(ref _insideGate);
            int max;
            while ((max = Volatile.Read(ref _maxInsideGate)) < inside && Interlocked.CompareExchange(ref _maxInsideGate, inside, max) != max)
            {
                // Another delivery raised the maximum first; compare again.
            }

            try
            {
                await _gate.Task.WaitAsync(TimeSpan.FromSeconds(60), cancellationToken);
            }
            finally
            {
                Interlocked.Decrement(ref _insideGate);
            }

            Gated.Add(number);
        }

        public ConcurrentBag<string> Received { get; } = [];

        public ConcurrentBag<Guid> Pongs { get; } = [];

        private int _failuresRemaining;

        public int FailuresRemaining
        {
            get => Volatile.Read(ref _failuresRemaining);
            set => Volatile.Write(ref _failuresRemaining, value);
        }

        public bool ShouldFail() => Interlocked.Decrement(ref _failuresRemaining) >= 0;
    }

    public sealed class PingHandler(Probe probe) : IntegrationEventHandler<PingIntegrationEvent>
    {
        public override Task Handle(PingIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            probe.Received.Add(integrationEvent.Payload);
            return Task.CompletedTask;
        }
    }

    public sealed class FailingPingHandler(Probe probe) : IntegrationEventHandler<PingIntegrationEvent>
    {
        public override Task Handle(PingIntegrationEvent integrationEvent, CancellationToken cancellationToken = default) =>
            probe.ShouldFail()
                ? throw new InvalidOperationException("Simulated failure.")
                : Task.CompletedTask;
    }

    public sealed class PongHandler(Probe probe) : IntegrationEventHandler<PongIntegrationEvent>
    {
        public override Task Handle(PongIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            probe.Pongs.Add(integrationEvent.Id);
            return Task.CompletedTask;
        }
    }

    public sealed class GatedHandler(Probe probe) : IntegrationEventHandler<GatedIntegrationEvent>
    {
        public override Task Handle(GatedIntegrationEvent integrationEvent, CancellationToken cancellationToken = default) =>
            probe.PassGateAsync(integrationEvent.Number, cancellationToken);
    }

    public Task InitializeAsync() => _rabbitMq.StartAsync();

    public Task DisposeAsync() => _rabbitMq.DisposeAsync().AsTask();

    [Fact]
    public async Task RabbitMqTransport_RoutesByTopic_RetriesAndDeadLettersFailingSubscriber()
    {
        Probe probe = new() { FailuresRemaining = 5 };
        using IHost host = BuildHost(probe);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();
            Assert.Equal("rabbitmq", diagnostics.TransportName);

            // Publishing returns once the broker confirms; subscribers then consume asynchronously.
            await bus.PublishAsync(new PingIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, "hello"));
            Assert.True(await WaitUntilAsync(() => !probe.Received.IsEmpty && diagnostics.GetDeadLetters().Count == 1));
            Assert.True(await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(10)));

            Assert.Equal(["hello"], probe.Received.ToArray());
            Assert.Empty(probe.Pongs);

            DeadLetterItem deadLetter = Assert.Single(diagnostics.GetDeadLetters());
            Assert.Equal("tests.failing-ping", deadLetter.SubscriptionName);
            Assert.Equal(2, deadLetter.Attempts);
            Assert.Equal(1u, await CountQueueAsync("tests.failing-ping.dead-letter"));

            EventBusSnapshot snapshot = await diagnostics.GetSnapshotAsync();
            Assert.Equal(1, snapshot.TotalDelivered);
            Assert.Equal(1, snapshot.TotalDeadLettered);

            probe.FailuresRemaining = 0;
            Assert.True(await diagnostics.ReplayDeadLetterAsync(deadLetter.Id));
            Assert.Empty(diagnostics.GetDeadLetters());

            await bus.PublishAsync(new PongIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow));
            Assert.True(await WaitUntilAsync(() => probe.Pongs.Count == 1));
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public async Task RabbitMqTransport_HandlesUpToConsumerConcurrencyDeliveriesOfOneQueueAtTheSameTime()
    {
        const int concurrency = 4;
        const int messages = concurrency + 2;
        Probe probe = new();
        using IHost host = BuildHost(probe, concurrency);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();

            // Concurrent publishers share the transport, like the outbox workers of several modules do.
            await Task.WhenAll(Enumerable.Range(0, messages).Select(number =>
                bus.PublishAsync(new GatedIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, number))));

            // The gate is closed: the prefetch lets exactly `concurrency` deliveries in, the rest wait in the queue.
            Assert.True(await WaitUntilAsync(() => probe.InsideGate == concurrency));
            Assert.Equal((uint)(messages - concurrency), await CountQueueAsync("tests.gated"));
            Assert.Equal(messages, await bus.GetPendingCountAsync("tests.gated"));
            Assert.Equal(concurrency, probe.InsideGate);

            probe.OpenGate();
            Assert.True(await WaitUntilAsync(() => probe.Gated.Count == messages));
            Assert.True(await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(10)));

            Assert.Equal(Enumerable.Range(0, messages), probe.Gated.Order());
            Assert.Equal(concurrency, probe.MaxInsideGate);
            Assert.Equal(0, await bus.GetPendingCountAsync("tests.gated"));
            Assert.Empty(diagnostics.GetDeadLetters());
            Assert.Equal(messages, (await diagnostics.GetSnapshotAsync()).TotalDelivered);
        }
        finally
        {
            await host.StopAsync();
        }
    }

    private async Task<uint> CountQueueAsync(string queue)
    {
        ConnectionFactory factory = new() { Uri = new Uri(_rabbitMq.GetConnectionString()) };
        await using IConnection connection = await factory.CreateConnectionAsync();
        await using IChannel channel = await connection.CreateChannelAsync();
        return await channel.MessageCountAsync(queue);
    }

    private static async Task<bool> WaitUntilAsync(Func<bool> condition)
    {
        for (int i = 0; i < 200 && !condition(); i++)
        {
            await Task.Delay(50);
        }

        return condition();
    }

    private IHost BuildHost(Probe probe, int? consumerConcurrency = null)
    {
        ConfigurationBuilder configuration = new();
        configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["EventBus:Transport"] = "RabbitMq",
            ["EventBus:RabbitMq:ConnectionString"] = _rabbitMq.GetConnectionString(),
            ["EventBus:RabbitMq:Exchange"] = "tests",
            ["EventBus:MaxDeliveryAttempts"] = "2",
            ["EventBus:InitialRetryDelayMs"] = "10",
            ["EventBus:ConsumerConcurrency"] = consumerConcurrency?.ToString(System.Globalization.CultureInfo.InvariantCulture)
        });

        HostApplicationBuilder builder = Host.CreateEmptyApplicationBuilder(new HostApplicationBuilderSettings());
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton(probe);
        builder.Services.AddScoped<PingHandler>();
        builder.Services.AddScoped<FailingPingHandler>();
        builder.Services.AddScoped<PongHandler>();
        builder.Services.AddScoped<GatedHandler>();
        builder.Services.AddSingleton(EventBusSubscription.Create<PingIntegrationEvent, PingHandler>("tests.ping"));
        builder.Services.AddSingleton(EventBusSubscription.Create<PingIntegrationEvent, FailingPingHandler>("tests.failing-ping"));
        builder.Services.AddSingleton(EventBusSubscription.Create<PongIntegrationEvent, PongHandler>("tests.pong"));
        builder.Services.AddSingleton(EventBusSubscription.Create<GatedIntegrationEvent, GatedHandler>("tests.gated"));
        builder.Services.AddEventBus(configuration.Build());
        return builder.Build();
    }
}
