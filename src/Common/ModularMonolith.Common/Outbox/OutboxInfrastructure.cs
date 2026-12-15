using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Dapper;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.Domain;
using Npgsql;

namespace ModularMonolith.Common.Outbox;

public static class OutboxTelemetry
{
    public const string ActivitySourceName = "ModularMonolith.Common.Outbox";
    public const string MeterName = "ModularMonolith.Common.Outbox";

    public static readonly ActivitySource ActivitySource = new(ActivitySourceName);
    public static readonly Meter Meter = new(MeterName);

    public static readonly Counter<long> DispatchedCounter =
        Meter.CreateCounter<long>("outbox.dispatched", description: "Domain events dispatched from PostgreSQL outbox.");

    public static readonly Counter<long> FailedCounter =
        Meter.CreateCounter<long>("outbox.failed", description: "Domain events that failed outbox processing.");
}

public sealed class OutboxMessage
{
    public Guid Id { get; init; }

    public string Type { get; init; } = string.Empty;

    public string Content { get; init; } = string.Empty;

    public string? TraceParent { get; init; }

    public DateTime OccurredOnUtc { get; init; }

    public DateTime? ProcessedOnUtc { get; set; }

    public string? Error { get; set; }

    public int AttemptCount { get; set; }

    public DateTime? NextAttemptOnUtc { get; set; }
}

public sealed class OutboxOptions
{
    public const string SectionName = "Outbox";

    /// <summary>After this many failed attempts a message stays unprocessed (a dead letter kept in the table).</summary>
    public int MaxAttempts { get; set; } = 10;

    public int RetryDelaySeconds { get; set; } = 30;

    /// <summary>
    /// Processed outbox rows and inbox records older than this are deleted (with their consumer rows), so the
    /// tables and the event payloads they hold do not grow forever. Zero or less keeps them indefinitely.
    /// </summary>
    public int RetentionDays { get; set; } = 7;

    /// <summary>
    /// Outbox workers per module in this process, competing through <c>FOR UPDATE SKIP LOCKED</c>. Capped by
    /// <see cref="OutboxWorkerCount"/> so claimed batches cannot take the whole connection pool. 1 dispatches a
    /// module's messages strictly in outbox order.
    /// </summary>
    public int Workers { get; set; } = 4;
}

/// <summary>
/// The outbox workers each module runs in this process. A worker holds its connection for the whole batch while
/// the handlers it waits for need connections of their own, so the configured number is capped at half the pool
/// divided by the number of modules.
/// </summary>
public sealed class OutboxWorkerCount
{
    public OutboxWorkerCount(
        NpgsqlDataSource dataSource,
        IEnumerable<RegisteredModuleSchema> modules,
        IOptions<OutboxOptions> options,
        ILogger<OutboxWorkerCount> logger)
    {
        int configured = options.Value.Workers;
        int poolMax = new NpgsqlConnectionStringBuilder(dataSource.ConnectionString).MaxPoolSize;
        int moduleCount = modules.Count();
        Value = Effective(configured, poolMax, moduleCount);

        if (Value != configured)
        {
            logger.LogInformation(
                "Outbox runs {Workers} worker(s) per module instead of the configured {Configured}: the pool allows {PoolMax} connections for {ModuleCount} modules.",
                Value,
                configured,
                poolMax,
                moduleCount);
        }
    }

    public int Value { get; }

    /// <summary><c>min(configured, max(1, floor(poolMax / (2 * moduleCount))))</c>, never below 1.</summary>
    public static int Effective(int configured, int poolMax, int moduleCount) =>
        Math.Min(Math.Max(1, configured), Math.Max(1, poolMax / (2 * Math.Max(1, moduleCount))));
}

/// <summary>Deletes processed outbox messages and inbox records past the retention window, in small batches.</summary>
public static class MessageRetention
{
    public static readonly TimeSpan Interval = TimeSpan.FromHours(1);

    private const int BatchSize = 1000;

    public static async Task<int> PurgeAsync(NpgsqlDataSource dataSource, string schema, int retentionDays, CancellationToken cancellationToken)
    {
        if (retentionDays <= 0)
        {
            return 0;
        }

        await using NpgsqlConnection connection = await dataSource.OpenConnectionAsync(cancellationToken);
        int purged = 0;
        foreach (string sql in new[] { ModuleSql.PurgeOutbox(schema, BatchSize), ModuleSql.PurgeInbox(schema, BatchSize) })
        {
            int deleted;
            do
            {
                deleted = await connection.ExecuteScalarAsync<int>(
                    new CommandDefinition(sql, new { retention_days = retentionDays }, cancellationToken: cancellationToken));
                purged += deleted;
            }
            while (deleted == BatchSize);
        }

        return purged;
    }
}

public sealed class OutboxMessageConsumer(Guid outboxMessageId, string name)
{
    public Guid OutboxMessageId { get; init; } = outboxMessageId;

    public string Name { get; init; } = name;
}

public sealed class OutboxMessageConfiguration : IEntityTypeConfiguration<OutboxMessage>
{
    public void Configure(EntityTypeBuilder<OutboxMessage> builder)
    {
        builder.ToTable("outbox_messages");

        builder.HasKey(o => o.Id);

        builder.Property(o => o.Type).HasMaxLength(300).IsRequired();
        builder.Property(o => o.Content).HasColumnType("jsonb").IsRequired();
        builder.Property(o => o.TraceParent).HasMaxLength(128);
        builder.Property(o => o.Error).HasMaxLength(2000);

        builder.Property(o => o.AttemptCount).HasDefaultValue(0);

        // Pending rows are claimed oldest first; processed rows are found by age for retention.
        builder.HasIndex(o => o.OccurredOnUtc)
            .HasDatabaseName("ix_outbox_messages_pending")
            .HasFilter("processed_on_utc IS NULL");
        builder.HasIndex(o => o.ProcessedOnUtc)
            .HasDatabaseName("ix_outbox_messages_processed_on_utc")
            .HasFilter("processed_on_utc IS NOT NULL");
    }
}

public sealed class OutboxMessageConsumerConfiguration : IEntityTypeConfiguration<OutboxMessageConsumer>
{
    public void Configure(EntityTypeBuilder<OutboxMessageConsumer> builder)
    {
        builder.ToTable("outbox_message_consumers");

        builder.HasKey(c => new { c.OutboxMessageId, c.Name });

        builder.Property(c => c.Name).HasMaxLength(500).IsRequired();
    }
}

/// <summary>
/// Wakes a module's outbox workers. The channel holds at most one pulse and each pulse is read by one worker, so
/// a pulse wakes one idle worker (or the next one to become idle), never all of them.
/// </summary>
public sealed class OutboxWakeupSignal<TDbContext>
    where TDbContext : DbContext
{
    private readonly Channel<bool> _channel = Channel.CreateBounded<bool>(
        new BoundedChannelOptions(1)
        {
            FullMode = BoundedChannelFullMode.DropWrite,
            SingleReader = false,
            SingleWriter = false
        });

    public void Pulse() => _channel.Writer.TryWrite(true);

    public async ValueTask WaitForSignalAsync(CancellationToken cancellationToken) =>
        await _channel.Reader.ReadAsync(cancellationToken);

    public async ValueTask WaitForSignalOrTimeoutAsync(TimeSpan fallbackInterval, CancellationToken cancellationToken)
    {
        using CancellationTokenSource timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(fallbackInterval);

        try
        {
            await _channel.Reader.ReadAsync(timeoutCts.Token);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            // Fallback polling interval elapsed; check outbox for pending messages.
        }
    }
}

public sealed class OutboxSerializerRegistry
{
    private readonly ConcurrentDictionary<string, Type> _domainEventTypes = new(StringComparer.Ordinal);

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.AllowReadingFromString
    };

    public OutboxSerializerRegistry(IEnumerable<RegisteredModuleSchema>? descriptors = null)
    {
        foreach (Assembly assembly in (descriptors ?? []).Select(d => d.DbContextType.Assembly).Distinct())
        {
            RegisterDomainEventsFrom(assembly);
        }
    }

    public void RegisterDomainEventsFrom(Assembly assembly)
    {
        IEnumerable<Type> eventTypes = assembly
            .GetTypes()
            .Where(t => t is { IsAbstract: false, IsInterface: false } && typeof(IDomainEvent).IsAssignableFrom(t));

        foreach (Type type in eventTypes)
        {
            _domainEventTypes[WireName(type)] = type;
        }
    }

    public static string WireName(Type eventType) => $"{eventType.Name}.v1";

    public IDomainEvent Deserialize(string typeName, string json, Guid? rowId = null, DateTime? rowTime = null)
    {
        if (!_domainEventTypes.TryGetValue(typeName, out Type? eventType))
        {
            throw new InvalidOperationException($"Unregistered domain event type '{typeName}'.");
        }

        JsonObject payload = JsonNode.Parse(json)?.AsObject() ?? throw new JsonException("Missing outbox payload.");
        if (rowId.HasValue && rowTime.HasValue)
        {
            payload["id"] ??= JsonValue.Create(rowId.Value);
            payload["occurredOnUtc"] ??= JsonValue.Create(rowTime.Value);
        }

        return (IDomainEvent)(payload.Deserialize(eventType, JsonOptions)
            ?? throw new InvalidOperationException($"Failed to deserialize domain event '{typeName}'."));
    }
}

/// <summary>
/// Writes a module's domain events to its <c>outbox_messages</c> table inside the use case's transaction, and wakes
/// the module's outbox processor once that transaction commits.
/// </summary>
public sealed class ModuleOutbox<TDbContext>(
    IEnumerable<RegisteredModuleSchema> modules,
    OutboxWakeupSignal<TDbContext> signal)
    where TDbContext : DbContext
{
    private readonly string _insertSql = ModuleSql.InsertOutboxMessage(
        modules.FirstOrDefault(m => m.DbContextType == typeof(TDbContext))?.SchemaName
        ?? throw new InvalidOperationException($"{typeof(TDbContext).Name} is not a registered module."));

    /// <summary>Moves the domain events raised on <paramref name="entities"/> into the outbox.</summary>
    public async Task AddAsync(DbSession session, CancellationToken cancellationToken, params IEnumerable<Entity> entities)
    {
        string? traceParent = Activity.Current?.Id;
        bool wrote = false;

        foreach (Entity entity in entities)
        {
            IDomainEvent[] domainEvents = [.. entity.DomainEvents];
            entity.ClearDomainEvents();

            foreach (IDomainEvent domainEvent in domainEvents)
            {
                await session.ExecuteAsync(
                    _insertSql,
                    new
                    {
                        domainEvent.Id,
                        Type = OutboxSerializerRegistry.WireName(domainEvent.GetType()),
                        Content = JsonSerializer.Serialize(domainEvent, domainEvent.GetType(), OutboxSerializerRegistry.JsonOptions),
                        TraceParent = traceParent,
                        domainEvent.OccurredOnUtc
                    },
                    cancellationToken);
                wrote = true;
            }
        }

        if (wrote)
        {
            session.AfterCommit(signal.Pulse);
        }
    }
}

public sealed class OutboxActivityTracker
{
    private int _inFlightBatches;

    public bool IsBusy => Volatile.Read(ref _inFlightBatches) > 0;

    internal void EnterBatch() => Interlocked.Increment(ref _inFlightBatches);

    internal void ExitBatch() => Interlocked.Decrement(ref _inFlightBatches);
}

/// <summary>
/// Polls one module's outbox with <see cref="OutboxWorkerCount"/> workers. Rows are claimed with
/// <c>FOR UPDATE SKIP LOCKED</c> inside a transaction, so any number of workers and instances can run side by side
/// without dispatching the same message twice. Each worker dispatches its batch in claim order. A failed message is
/// retried after <see cref="OutboxOptions.RetryDelaySeconds"/> until <see cref="OutboxOptions.MaxAttempts"/>.
/// </summary>
internal sealed class ModuleOutboxProcessor<TDbContext>(
    IServiceScopeFactory scopeFactory,
    NpgsqlDataSource dataSource,
    IEnumerable<RegisteredModuleSchema> modules,
    OutboxWakeupSignal<TDbContext> signal,
    OutboxSerializerRegistry serializerRegistry,
    OutboxActivityTracker activityTracker,
    OutboxWorkerCount workerCount,
    IOptions<OutboxOptions> options,
    ILogger<ModuleOutboxProcessor<TDbContext>> logger) : BackgroundService
    where TDbContext : DbContext
{
    private const int BatchSize = 25;
    private const int FallbackPollSeconds = 2;
    private readonly OutboxOptions _options = options.Value;
    private readonly string _schema = modules.FirstOrDefault(m => m.DbContextType == typeof(TDbContext))?.SchemaName
        ?? throw new InvalidOperationException($"{typeof(TDbContext).Name} is not a registered module.");
    private DateTime _nextPurgeUtc = DateTime.MinValue;

    private string ClaimSql => field ??= ModuleSql.ClaimOutboxBatch(_schema, BatchSize);

    private string ConsumersSql => field ??= ModuleSql.OutboxConsumersOf(_schema);

    private string CompleteBatchSql => field ??= ModuleSql.CompleteOutboxBatch(_schema);

    private string FailedSql => field ??= ModuleSql.MarkOutboxFailed(_schema);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await Task.Delay(TimeSpan.FromMilliseconds(250), stoppingToken);

        await Task.WhenAll(Enumerable.Range(0, workerCount.Value).Select(worker => RunWorkerAsync(worker, stoppingToken)));
    }

    /// <summary>
    /// A commit pulses the signal and wakes one idle worker. A worker that claims a full batch wakes one more
    /// before it dispatches, so the number of busy workers follows the backlog. Only the first worker also polls
    /// on a timer (and purges), so idle workers add no database load.
    /// </summary>
    private async Task RunWorkerAsync(int worker, CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                int processed;
                do
                {
                    processed = await ProcessBatchAsync(stoppingToken);
                }
                while (processed == BatchSize && !stoppingToken.IsCancellationRequested);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning(
                    ex,
                    "Outbox poll cycle for {DbContextName} encountered an error; will retry.",
                    typeof(TDbContext).Name);
            }

            if (worker == 0)
            {
                await PurgeExpiredMessagesAsync(stoppingToken);
                await signal.WaitForSignalOrTimeoutAsync(TimeSpan.FromSeconds(FallbackPollSeconds), stoppingToken);
            }
            else
            {
                await signal.WaitForSignalAsync(stoppingToken);
            }
        }
    }

    private async Task PurgeExpiredMessagesAsync(CancellationToken cancellationToken)
    {
        if (DateTime.UtcNow < _nextPurgeUtc)
        {
            return;
        }

        _nextPurgeUtc = DateTime.UtcNow.Add(MessageRetention.Interval);
        try
        {
            int purged = await MessageRetention.PurgeAsync(dataSource, _schema, _options.RetentionDays, cancellationToken);
            if (purged > 0)
            {
                logger.LogInformation("Purged {Count} expired outbox and inbox messages from {Schema}.", purged, _schema);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning(ex, "Purging expired messages for {DbContextName} failed; will retry.", typeof(TDbContext).Name);
        }
    }

    private async Task<int> ProcessBatchAsync(CancellationToken cancellationToken)
    {
        activityTracker.EnterBatch();
        try
        {
            await using AsyncServiceScope scope = scopeFactory.CreateAsyncScope();
            DbSession session = scope.ServiceProvider.GetRequiredService<DbSession>();
            int count = 0;

            // Domain event handlers that write run on the same session, so they join this transaction.
            await session.InTransactionAsync(
                async () =>
                {
                    List<OutboxMessage> messages = await session.QueryAsync<OutboxMessage>(
                        ClaimSql,
                        new { _options.MaxAttempts },
                        cancellationToken);

                    if (messages.Count == BatchSize && workerCount.Value > 1)
                    {
                        // More may be waiting behind a full batch: let one more worker claim while this one dispatches.
                        signal.Pulse();
                    }

                    BatchOutcome outcome = new();
                    foreach (OutboxMessage message in messages)
                    {
                        await DispatchAsync(scope.ServiceProvider, session, message, outcome, cancellationToken);
                    }

                    await CompleteBatchAsync(session, outcome, cancellationToken);
                    count = messages.Count;
                },
                cancellationToken);

            return count;
        }
        finally
        {
            activityTracker.ExitBatch();
        }
    }

    /// <summary>
    /// The batch commits or rolls back as one transaction, so what its messages have to write back (the handlers
    /// that ran, the messages that are done) is written once at the end instead of after every message.
    /// </summary>
    private async Task CompleteBatchAsync(DbSession session, BatchOutcome outcome, CancellationToken cancellationToken)
    {
        if (outcome.HandledMessageIds.Count == 0 && outcome.ProcessedIds.Count == 0)
        {
            return;
        }

        await session.ExecuteAsync(
            CompleteBatchSql,
            new
            {
                HandledMessageIds = outcome.HandledMessageIds.ToArray(),
                HandlerNames = outcome.HandlerNames.ToArray(),
                ProcessedOnUtc = DateTime.UtcNow,
                ProcessedIds = outcome.ProcessedIds.ToArray()
            },
            cancellationToken);

        if (outcome.ProcessedIds.Count > 0)
        {
            OutboxTelemetry.DispatchedCounter.Add(
                outcome.ProcessedIds.Count,
                new KeyValuePair<string, object?>("context", typeof(TDbContext).Name));
        }
    }

    private async Task DispatchAsync(
        IServiceProvider services,
        DbSession session,
        OutboxMessage message,
        BatchOutcome outcome,
        CancellationToken cancellationToken)
    {
        string contextName = typeof(TDbContext).Name;
        ActivityContext parentContext = default;
        if (!string.IsNullOrWhiteSpace(message.TraceParent))
        {
            ActivityContext.TryParse(message.TraceParent, null, out parentContext);
        }

        using Activity? activity = OutboxTelemetry.ActivitySource.StartActivity(
            $"outbox.dispatch {contextName}",
            ActivityKind.Producer,
            parentContext);
        activity?.SetTag("messaging.outbox.context", contextName);
        activity?.SetTag("messaging.message.id", message.Id.ToString());
        activity?.SetTag("messaging.domain_event.type", message.Type);

        try
        {
            IDomainEvent domainEvent = serializerRegistry.Deserialize(message.Type, message.Content, message.Id, message.OccurredOnUtc);
            Type handlerServiceType = typeof(IDomainEventHandler<>).MakeGenericType(domainEvent.GetType());
            IDomainEventHandler[] handlers = services.GetServices(handlerServiceType).OfType<IDomainEventHandler>().ToArray();
            if (handlers.Length == 0)
            {
                throw new InvalidOperationException($"No handler registered for outbox event '{message.Type}'.");
            }

            // A retried message skips the handlers that already ran (each is recorded with its batch once it succeeds).
            HashSet<string> alreadyHandled = message.AttemptCount == 0
                ? []
                : [.. await session.QueryAsync<string>(ConsumersSql, new { OutboxMessageId = message.Id }, cancellationToken)];

            foreach (IDomainEventHandler handler in handlers)
            {
                string handlerName = handler.GetType().Name;
                if (alreadyHandled.Contains(handlerName))
                {
                    continue;
                }

                await handler.Handle(domainEvent, cancellationToken);
                outcome.RecordHandled(message.Id, handlerName);
            }

            outcome.ProcessedIds.Add(message.Id);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            int attempt = message.AttemptCount + 1;
            string error = ex.Message.Length > 2000 ? ex.Message[..2000] : ex.Message;
            await session.ExecuteAsync(
                FailedSql,
                new { message.Id, AttemptCount = attempt, Error = error, NextAttemptOnUtc = DateTime.UtcNow.AddSeconds(_options.RetryDelaySeconds) },
                cancellationToken);
            activity?.SetStatus(ActivityStatusCode.Error, ex.Message);
            OutboxTelemetry.FailedCounter.Add(1, new KeyValuePair<string, object?>("context", contextName));

            logger.LogError(
                ex,
                "Failed outbox message {MessageId} ({MessageType}) in {DbContextName}, attempt {Attempt}/{MaxAttempts}.",
                message.Id,
                message.Type,
                contextName,
                attempt,
                _options.MaxAttempts);
        }
    }

    /// <summary>What one claimed batch writes back when it completes.</summary>
    private sealed class BatchOutcome
    {
        public List<Guid> HandledMessageIds { get; } = [];

        public List<string> HandlerNames { get; } = [];

        public List<Guid> ProcessedIds { get; } = [];

        public void RecordHandled(Guid messageId, string handlerName)
        {
            HandledMessageIds.Add(messageId);
            HandlerNames.Add(handlerName);
        }
    }
}
