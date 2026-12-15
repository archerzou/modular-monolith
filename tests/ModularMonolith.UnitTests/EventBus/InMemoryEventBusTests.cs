using System.Collections.Concurrent;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using ModularMonolith.Common.EventBus;
using Xunit;

namespace ModularMonolith.UnitTests.EventBus;

public sealed class InMemoryEventBusTests
{
    public sealed record AlphaTopicIntegrationEvent(Guid Id, DateTime OccurredOnUtc, string Payload)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed record BetaTopicIntegrationEvent(Guid Id, DateTime OccurredOnUtc, int Value)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed record UnsubscribedTopicIntegrationEvent(Guid Id, DateTime OccurredOnUtc)
        : IntegrationEvent(Id, OccurredOnUtc);

    public sealed record GatedTopicIntegrationEvent(Guid Id, DateTime OccurredOnUtc, int Number)
        : IntegrationEvent(Id, OccurredOnUtc);

    /// <summary>Holds every delivery inside its handler until the test opens that delivery's gate.</summary>
    private sealed class GateState(int deliveries)
    {
        private readonly TaskCompletionSource[] _gates =
            [.. Enumerable.Range(0, deliveries).Select(_ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))];
        private readonly TaskCompletionSource[] _entered =
            [.. Enumerable.Range(0, deliveries).Select(_ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))];
        private int _insideHandler;

        public int FailingNumber { get; init; } = -1;

        public int InsideHandler => Volatile.Read(ref _insideHandler);

        public ConcurrentQueue<int> Order { get; } = new();

        public Task Entered(int number) => _entered[number].Task.WaitAsync(TestTimeout);

        public void Open(int number) => _gates[number].TrySetResult();

        public async Task PassAsync(int number, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref _insideHandler);
            Order.Enqueue(number);
            _entered[number].TrySetResult();
            try
            {
                await _gates[number].Task.WaitAsync(TestTimeout, cancellationToken);
            }
            finally
            {
                Interlocked.Decrement(ref _insideHandler);
            }
        }
    }

    private sealed class GatedConsumer(GateState gates)
        : IntegrationEventHandler<GatedTopicIntegrationEvent>
    {
        public override async Task Handle(GatedTopicIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            await gates.PassAsync(integrationEvent.Number, cancellationToken);
            if (integrationEvent.Number == gates.FailingNumber)
            {
                throw new InvalidOperationException("Simulated poison message.");
            }
        }
    }

    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(30);

    private sealed class SubscriberProbeState
    {
        public ConcurrentBag<string> AlphaConsumerOneMessages { get; } = [];
        public ConcurrentBag<string> AlphaConsumerTwoMessages { get; } = [];
        public ConcurrentBag<int> BetaConsumerMessages { get; } = [];
        public int FlakyThrowRemaining;
        public ConcurrentBag<string> FlakyRecoveredMessages { get; } = [];
    }

    private sealed class AlphaConsumerOne(SubscriberProbeState state)
        : IntegrationEventHandler<AlphaTopicIntegrationEvent>
    {
        public override Task Handle(AlphaTopicIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            state.AlphaConsumerOneMessages.Add(integrationEvent.Payload);
            return Task.CompletedTask;
        }
    }

    private sealed class AlphaConsumerTwo(SubscriberProbeState state)
        : IntegrationEventHandler<AlphaTopicIntegrationEvent>
    {
        public override Task Handle(AlphaTopicIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            state.AlphaConsumerTwoMessages.Add(integrationEvent.Payload);
            return Task.CompletedTask;
        }
    }

    private sealed class BetaConsumer(SubscriberProbeState state)
        : IntegrationEventHandler<BetaTopicIntegrationEvent>
    {
        public override Task Handle(BetaTopicIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            state.BetaConsumerMessages.Add(integrationEvent.Value);
            return Task.CompletedTask;
        }
    }

    private sealed class FlakyAlphaConsumer(SubscriberProbeState state)
        : IntegrationEventHandler<AlphaTopicIntegrationEvent>
    {
        public override Task Handle(AlphaTopicIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Decrement(ref state.FlakyThrowRemaining) >= 0)
            {
                throw new InvalidOperationException("Simulated downstream transient failure.");
            }

            state.FlakyRecoveredMessages.Add(integrationEvent.Payload);
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task PublishAsync_RoutesStrictlyByTopicToSubscribedChannels_NeverFanOutToUnrelatedSubscribers()
    {
        SubscriberProbeState state = new();
        using IHost host = BuildTestHost(state, includeFlakyConsumer: false, maxDeliveryAttempts: 2);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();

            // Publish an unsubscribed event (0 channel writes) + an Alpha event (2 subscribers, Beta untouched)
            await bus.PublishAsync(new UnsubscribedTopicIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow));
            await bus.PublishAsync(new AlphaTopicIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, "order-42"));

            bool idle = await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(5));
            Assert.True(idle);

            Assert.Equal(["order-42"], state.AlphaConsumerOneMessages.ToArray());
            Assert.Equal(["order-42"], state.AlphaConsumerTwoMessages.ToArray());
            Assert.Empty(state.BetaConsumerMessages);

            EventBusSnapshot snapshot = await diagnostics.GetSnapshotAsync();
            Assert.Equal(2, snapshot.TotalPublished);
            Assert.Equal(2, snapshot.TotalDelivered);

            TopicSubscriptionTelemetry betaTelemetry =
                snapshot.Subscriptions.Single(s => s.SubscriptionName == "beta.consumer");
            Assert.Equal(0, betaTelemetry.DeliveredCount);
            Assert.Equal(0, betaTelemetry.PendingMessages);
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public async Task FailingSubscriber_IsolatesRetriesAndDeadLettering_WithoutReinvokingHealthySiblingSubscriber()
    {
        SubscriberProbeState state = new() { FlakyThrowRemaining = 2 };
        using IHost host = BuildTestHost(state, includeFlakyConsumer: true, maxDeliveryAttempts: 2);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();

            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                bus.PublishAsync(new AlphaTopicIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, "critical-event")));

            bool idle = await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(5));
            Assert.True(idle);

            // Healthy sibling subscribers ran ONCE and were unaffected by FlakyAlphaConsumer's 2 failures!
            Assert.Single(state.AlphaConsumerOneMessages);
            Assert.Single(state.AlphaConsumerTwoMessages);
            Assert.Empty(state.FlakyRecoveredMessages);

            DeadLetterItem deadLetter = Assert.Single(diagnostics.GetDeadLetters());
            Assert.Equal("alpha.flaky", deadLetter.SubscriptionName);
            Assert.Equal(2, deadLetter.Attempts);

            // Now replay the dead-lettered message (FlakyThrowRemaining is now 0, so replay succeeds!)
            bool replayed = await diagnostics.ReplayDeadLetterAsync(deadLetter.Id);
            Assert.True(replayed);

            Assert.True(await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(5)));

            Assert.Equal(["critical-event"], state.FlakyRecoveredMessages.ToArray());
            Assert.Single(state.AlphaConsumerOneMessages);
            Assert.Empty(diagnostics.GetDeadLetters());
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public async Task RepeatedFailureKeepsOneDeadLetterUntilSubscriberAcknowledges()
    {
        SubscriberProbeState state = new() { FlakyThrowRemaining = 2 };
        using IHost host = BuildTestHost(state, includeFlakyConsumer: true, maxDeliveryAttempts: 1);
        await host.StartAsync();
        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();
            AlphaTopicIntegrationEvent message = new(Guid.NewGuid(), DateTime.UtcNow, "retry");
            await Assert.ThrowsAsync<InvalidOperationException>(() => bus.PublishAsync(message));
            Guid firstId = Assert.Single(diagnostics.GetDeadLetters()).Id;
            await Assert.ThrowsAsync<InvalidOperationException>(() => bus.PublishAsync(message));
            Assert.Equal(firstId, Assert.Single(diagnostics.GetDeadLetters()).Id);
            await bus.PublishAsync(message);
            Assert.Empty(diagnostics.GetDeadLetters());
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public async Task ConsumerConcurrency_HandlesDeliveriesOfOneSubscriptionAtTheSameTime_AndEachPublishCompletesWithItsOwnDelivery()
    {
        const int concurrency = 4;
        GateState gates = new(concurrency) { FailingNumber = 0 };
        using IHost host = BuildTestHost(new SubscriberProbeState(), includeFlakyConsumer: false, maxDeliveryAttempts: 1, concurrency, gates);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();

            Task[] publishes = [.. Enumerable.Range(0, concurrency).Select(number =>
                bus.PublishAsync(new GatedTopicIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, number)))];

            // Every gate is still closed, so all deliveries are inside the handler at the same time.
            await Task.WhenAll(Enumerable.Range(0, concurrency).Select(gates.Entered));
            Assert.Equal(concurrency, gates.InsideHandler);
            EventBusSnapshot busy = await diagnostics.GetSnapshotAsync();
            Assert.Equal(concurrency, busy.ActiveInFlight);
            Assert.Equal(0, busy.Subscriptions.Single(s => s.SubscriptionName == "gated.consumer").PendingMessages);
            Assert.All(publishes, publish => Assert.False(publish.IsCompleted));

            // A publish completes with its own delivery, whatever the others are doing.
            gates.Open(2);
            await publishes[2].WaitAsync(TestTimeout);
            Assert.All(new[] { publishes[0], publishes[1], publishes[3] }, publish => Assert.False(publish.IsCompleted));

            // A dead-lettered delivery fails its own publish only.
            gates.Open(0);
            await Assert.ThrowsAsync<InvalidOperationException>(() => publishes[0].WaitAsync(TestTimeout));
            Assert.All(new[] { publishes[1], publishes[3] }, publish => Assert.False(publish.IsCompleted));

            gates.Open(1);
            gates.Open(3);
            await Task.WhenAll(publishes[1], publishes[3]).WaitAsync(TestTimeout);

            Assert.True(await diagnostics.WaitForIdleAsync(TimeSpan.FromSeconds(5)));
            DeadLetterItem deadLetter = Assert.Single(diagnostics.GetDeadLetters());
            Assert.Equal("gated.consumer", deadLetter.SubscriptionName);

            EventBusSnapshot snapshot = await diagnostics.GetSnapshotAsync();
            Assert.Equal(concurrency, snapshot.TotalPublished);
            Assert.Equal(concurrency - 1, snapshot.TotalDelivered);
            Assert.Equal(1, snapshot.TotalDeadLettered);
            Assert.Equal(0, snapshot.ActiveInFlight);
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Theory]
    [InlineData(1)]
    [InlineData(0)]
    public async Task ConsumerConcurrencyOfOneOrLess_HandlesOneDeliveryAtATime_InPublishOrder(int consumerConcurrency)
    {
        const int deliveries = 3;
        GateState gates = new(deliveries);
        using IHost host = BuildTestHost(new SubscriberProbeState(), includeFlakyConsumer: false, maxDeliveryAttempts: 1, consumerConcurrency, gates);
        await host.StartAsync();

        try
        {
            IEventBus bus = host.Services.GetRequiredService<IEventBus>();
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();

            // PublishAsync writes to the subscription's channel before it first yields, so the channel order is 0, 1, 2.
            Task[] publishes = [.. Enumerable.Range(0, deliveries).Select(number =>
                bus.PublishAsync(new GatedTopicIntegrationEvent(Guid.NewGuid(), DateTime.UtcNow, number)))];

            for (int number = 0; number < deliveries; number++)
            {
                await gates.Entered(number);
                Assert.Equal(1, gates.InsideHandler);

                EventBusSnapshot snapshot = await diagnostics.GetSnapshotAsync();
                Assert.Equal(1, snapshot.ActiveInFlight);
                Assert.Equal(
                    deliveries - number - 1,
                    snapshot.Subscriptions.Single(s => s.SubscriptionName == "gated.consumer").PendingMessages);

                gates.Open(number);
                await publishes[number].WaitAsync(TestTimeout);
            }

            Assert.Equal([0, 1, 2], gates.Order.ToArray());
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public void Subscriptions_DeriveKebabCaseTopics_AndIgnoreDuplicateRegistrations()
    {
        EventBusSubscriptions subscriptions = new(
        [
            EventBusSubscription.Create<AlphaTopicIntegrationEvent, AlphaConsumerOne>("sub.a"),
            EventBusSubscription.Create<AlphaTopicIntegrationEvent, AlphaConsumerOne>("SUB.A"),
            EventBusSubscription.Create<BetaTopicIntegrationEvent, BetaConsumer>("sub.b")
        ]);

        Assert.Equal(2, subscriptions.All.Length);
        Assert.Equal("alpha-topic", EventBusSubscriptions.TopicName(typeof(AlphaTopicIntegrationEvent)));
        Assert.Equal("string", EventBusSubscriptions.TopicName(typeof(string)));
        Assert.Empty(subscriptions.For(typeof(UnsubscribedTopicIntegrationEvent)));
        Assert.Throws<ArgumentException>(() => EventBusSubscription.Create<AlphaTopicIntegrationEvent, AlphaConsumerOne>(" "));
    }

    [Fact]
    public void AddEventBus_RejectsUnknownTransport()
    {
        ConfigurationBuilder configBuilder = new();
        configBuilder.AddInMemoryCollection(new Dictionary<string, string?> { ["EventBus:Transport"] = "Kafka" });
        ServiceCollection services = new();

        Assert.Throws<InvalidOperationException>(() => services.AddEventBus(configBuilder.Build()));
    }

    [Fact]
    public async Task UnknownDeadLetter_IsNotReplayed()
    {
        using IHost host = BuildTestHost(new SubscriberProbeState(), includeFlakyConsumer: false, maxDeliveryAttempts: 1);
        await host.StartAsync();
        try
        {
            EventBusDiagnostics diagnostics = host.Services.GetRequiredService<EventBusDiagnostics>();
            Assert.Equal("in-memory", diagnostics.TransportName);
            Assert.False(await diagnostics.ReplayDeadLetterAsync(Guid.NewGuid()));
        }
        finally
        {
            await host.StopAsync();
        }
    }

    private static IHost BuildTestHost(
        SubscriberProbeState state,
        bool includeFlakyConsumer,
        int maxDeliveryAttempts,
        int? consumerConcurrency = null,
        GateState? gates = null)
    {
        ConfigurationBuilder configBuilder = new();
        configBuilder.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["EventBus:Transport"] = "InMemory",
            ["EventBus:ChannelCapacity"] = "64",
            ["EventBus:MaxDeliveryAttempts"] = maxDeliveryAttempts.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["EventBus:InitialRetryDelayMs"] = "15",
            ["EventBus:ConsumerConcurrency"] = consumerConcurrency?.ToString(System.Globalization.CultureInfo.InvariantCulture)
        });
        IConfiguration configuration = configBuilder.Build();

        HostApplicationBuilder builder = Host.CreateEmptyApplicationBuilder(new HostApplicationBuilderSettings());
        builder.Logging.ClearProviders();

        builder.Services.AddSingleton(state);
        builder.Services.AddScoped<AlphaConsumerOne>();
        builder.Services.AddScoped<AlphaConsumerTwo>();
        builder.Services.AddScoped<BetaConsumer>();
        builder.Services.AddScoped<FlakyAlphaConsumer>();

        builder.Services.AddSingleton(EventBusSubscription.Create<AlphaTopicIntegrationEvent, AlphaConsumerOne>("alpha.one"));
        builder.Services.AddSingleton(EventBusSubscription.Create<AlphaTopicIntegrationEvent, AlphaConsumerTwo>("alpha.two"));
        builder.Services.AddSingleton(EventBusSubscription.Create<BetaTopicIntegrationEvent, BetaConsumer>("beta.consumer"));
        if (includeFlakyConsumer)
        {
            builder.Services.AddSingleton(EventBusSubscription.Create<AlphaTopicIntegrationEvent, FlakyAlphaConsumer>("alpha.flaky"));
        }

        if (gates is not null)
        {
            builder.Services.AddSingleton(gates);
            builder.Services.AddScoped<GatedConsumer>();
            builder.Services.AddSingleton(EventBusSubscription.Create<GatedTopicIntegrationEvent, GatedConsumer>("gated.consumer"));
        }

        builder.Services.AddEventBus(configuration);
        return builder.Build();
    }
}
