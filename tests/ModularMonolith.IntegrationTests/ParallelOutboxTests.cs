using System.Collections.Concurrent;
using Dapper;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using ModularMonolith.Common;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Inbox;
using ModularMonolith.Common.Outbox;
using Npgsql;
using Testcontainers.PostgreSql;
using Xunit;

namespace ModularMonolith.IntegrationTests;

/// <summary>
/// Runs the real outbox workers, in-memory event bus and inbox of one small module (schema <c>relay</c>) against
/// PostgreSQL: several workers dispatch every message exactly once, and one worker with one consumer keeps the
/// outbox order.
/// </summary>
public sealed class ParallelOutboxTests : IAsyncLifetime
{
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(60);

    private readonly PostgreSqlContainer _postgres = new PostgreSqlBuilder("postgres:18-alpine")
        .WithCommand("-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off")
        .Build();

    public sealed class RelayDbContext(DbContextOptions<RelayDbContext> options) : DbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            modelBuilder.HasDefaultSchema("relay");
            modelBuilder.ApplyConfiguration(new OutboxMessageConfiguration());
            modelBuilder.ApplyConfiguration(new OutboxMessageConsumerConfiguration());
            modelBuilder.ApplyConfiguration(new InboxMessageConfiguration());
            modelBuilder.ApplyConfiguration(new InboxMessageConsumerConfiguration());
        }
    }

    public sealed record RelayedDomainEvent(Guid Id, DateTime OccurredOnUtc, int Sequence) : DomainEvent(Id, OccurredOnUtc);

    public sealed record RelayedIntegrationEvent(Guid Id, DateTime OccurredOnUtc, int Sequence) : IntegrationEvent(Id, OccurredOnUtc);

    private sealed class Relay : Entity
    {
        public void Emit(int count)
        {
            DateTime start = DateTime.UtcNow.AddMinutes(-1);
            for (int sequence = 0; sequence < count; sequence++)
            {
                // Distinct, increasing timestamps: the claim orders by occurred_on_utc.
                Raise(new RelayedDomainEvent(Guid.CreateVersion7(), start.AddMilliseconds(sequence), sequence));
            }
        }
    }

    public sealed class Probe(int expected, bool requireOverlap)
    {
        private readonly TaskCompletionSource _overlap = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _allConsumed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _dispatching;
        private int _maxDispatching;

        public ConcurrentDictionary<int, int> Dispatched { get; } = new();

        public ConcurrentQueue<int> Consumed { get; } = new();

        public int MaxDispatching => Volatile.Read(ref _maxDispatching);

        public Task AllConsumed => _allConsumed.Task.WaitAsync(TestTimeout);

        /// <summary>
        /// A worker dispatches its batch one message at a time, so two dispatches at the same time are two
        /// workers. When an overlap is required, every dispatch waits here until one has been seen.
        /// </summary>
        public async Task DispatchAsync(int sequence, CancellationToken cancellationToken)
        {
            int dispatching = Interlocked.Increment(ref _dispatching);
            InterlockedMax(ref _maxDispatching, dispatching);
            try
            {
                Dispatched.AddOrUpdate(sequence, 1, (_, count) => count + 1);
                if (dispatching > 1)
                {
                    _overlap.TrySetResult();
                }

                if (requireOverlap)
                {
                    await _overlap.Task.WaitAsync(TestTimeout, cancellationToken);
                }
            }
            finally
            {
                Interlocked.Decrement(ref _dispatching);
            }
        }

        public void Consume(int sequence)
        {
            Consumed.Enqueue(sequence);
            if (Consumed.Count == expected)
            {
                _allConsumed.TrySetResult();
            }
        }

        private static void InterlockedMax(ref int target, int value)
        {
            int current;
            while ((current = Volatile.Read(ref target)) < value && Interlocked.CompareExchange(ref target, value, current) != current)
            {
                // Another dispatch raised the maximum first; compare again.
            }
        }
    }

    public sealed class RelayedDomainEventHandler(Probe probe, IEventBus eventBus) : DomainEventHandler<RelayedDomainEvent>
    {
        public override async Task Handle(RelayedDomainEvent domainEvent, CancellationToken cancellationToken = default)
        {
            await probe.DispatchAsync(domainEvent.Sequence, cancellationToken);
            await eventBus.PublishAsync(
                new RelayedIntegrationEvent(domainEvent.Id, domainEvent.OccurredOnUtc, domainEvent.Sequence),
                cancellationToken);
        }
    }

    public sealed class RelayedIntegrationEventHandler(Probe probe) : IntegrationEventHandler<RelayedIntegrationEvent>
    {
        public override Task Handle(RelayedIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
        {
            probe.Consume(integrationEvent.Sequence);
            return Task.CompletedTask;
        }
    }

    public Task InitializeAsync() => _postgres.StartAsync();

    public Task DisposeAsync() => _postgres.DisposeAsync().AsTask();

    [Fact]
    public async Task SeveralWorkers_DispatchEveryMessageExactlyOnce_WithAtLeastTwoInFlightAtTheSameTime()
    {
        const int messages = 200;
        Probe probe = new(messages, requireOverlap: true);
        using IHost host = await StartHostAsync(probe, outboxWorkers: 4, consumerConcurrency: 4);

        try
        {
            await EmitAsync(host, messages);
            await probe.AllConsumed;
            await WaitForEmptyOutboxAsync(host);

            Assert.True(probe.MaxDispatching >= 2);
            Assert.Equal(Enumerable.Range(0, messages), probe.Dispatched.Keys.Order());
            Assert.All(probe.Dispatched.Values, count => Assert.Equal(1, count));
            Assert.Equal(Enumerable.Range(0, messages), probe.Consumed.Order());

            await using NpgsqlConnection connection = await host.Services.GetRequiredService<NpgsqlDataSource>().OpenConnectionAsync();
            Assert.Equal(messages, await connection.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM relay.outbox_messages WHERE processed_on_utc IS NOT NULL AND attempt_count = 0"));
            Assert.Equal(messages, await connection.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM relay.outbox_message_consumers"));
            Assert.Equal(messages, await connection.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM relay.inbox_message_consumers"));
            Assert.Empty(host.Services.GetRequiredService<EventBusDiagnostics>().GetDeadLetters());
        }
        finally
        {
            await host.StopAsync();
        }
    }

    [Fact]
    public async Task OneWorkerAndOneConsumer_HandleMessagesInOutboxOrder()
    {
        // More than two batches of 25, so the order also holds from one batch to the next.
        const int messages = 60;
        Probe probe = new(messages, requireOverlap: false);
        using IHost host = await StartHostAsync(probe, outboxWorkers: 1, consumerConcurrency: 1);

        try
        {
            await EmitAsync(host, messages);
            await probe.AllConsumed;
            await WaitForEmptyOutboxAsync(host);

            Assert.Equal(1, probe.MaxDispatching);
            Assert.Equal(Enumerable.Range(0, messages), probe.Consumed);
            Assert.All(probe.Dispatched.Values, count => Assert.Equal(1, count));
        }
        finally
        {
            await host.StopAsync();
        }
    }

    /// <summary>All messages are written in one transaction, so the workers see them at once, after one pulse.</summary>
    private static async Task EmitAsync(IHost host, int messages)
    {
        await using AsyncServiceScope scope = host.Services.CreateAsyncScope();
        DbSession session = scope.ServiceProvider.GetRequiredService<DbSession>();
        ModuleOutbox<RelayDbContext> outbox = scope.ServiceProvider.GetRequiredService<ModuleOutbox<RelayDbContext>>();

        Relay relay = new();
        relay.Emit(messages);
        await session.InTransactionAsync(() => outbox.AddAsync(session, CancellationToken.None, relay), CancellationToken.None);
    }

    private static async Task WaitForEmptyOutboxAsync(IHost host)
    {
        NpgsqlDataSource dataSource = host.Services.GetRequiredService<NpgsqlDataSource>();
        OutboxActivityTracker tracker = host.Services.GetRequiredService<OutboxActivityTracker>();
        await using NpgsqlConnection connection = await dataSource.OpenConnectionAsync();

        using CancellationTokenSource timeout = new(TestTimeout);
        while (tracker.IsBusy ||
               await connection.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM relay.outbox_messages WHERE processed_on_utc IS NULL") > 0)
        {
            await Task.Delay(20, timeout.Token);
        }
    }

    private async Task<IHost> StartHostAsync(Probe probe, int outboxWorkers, int consumerConcurrency)
    {
        DefaultTypeMap.MatchNamesWithUnderscores = true;

        HostApplicationBuilder builder = Host.CreateEmptyApplicationBuilder(new HostApplicationBuilderSettings());
        builder.Logging.ClearProviders();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Outbox:Workers"] = outboxWorkers.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["EventBus:ConsumerConcurrency"] = consumerConcurrency.ToString(System.Globalization.CultureInfo.InvariantCulture)
        });

        builder.Services.AddSingleton(NpgsqlDataSource.Create(_postgres.GetConnectionString()));
        builder.Services.AddSingleton<OutboxSerializerRegistry>();
        builder.Services.AddSingleton<OutboxActivityTracker>();
        builder.Services.AddSingleton<OutboxWorkerCount>();
        builder.Services.Configure<OutboxOptions>(builder.Configuration.GetSection(OutboxOptions.SectionName));
        builder.Services.AddEventBus(builder.Configuration);
        builder.Services.AddModuleDatabase<RelayDbContext>("Relay", "relay");

        builder.Services.AddSingleton(probe);
        builder.Services.AddScoped<IDomainEventHandler<RelayedDomainEvent>, RelayedDomainEventHandler>();
        builder.Services.AddIdempotentIntegrationEventHandler<RelayedIntegrationEvent, RelayedIntegrationEventHandler, RelayDbContext>(
            "relay.relayed");

        IHost host = builder.Build();
        await using (AsyncServiceScope scope = host.Services.CreateAsyncScope())
        {
            await scope.ServiceProvider.GetRequiredService<RelayDbContext>().Database.EnsureCreatedAsync();
        }

        Assert.Equal(outboxWorkers, host.Services.GetRequiredService<OutboxWorkerCount>().Value);
        await host.StartAsync();
        return host;
    }
}
