using System.Diagnostics;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using ModularMonolith.Common.Database;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;

namespace ModularMonolith.Common.Inbox;

public static class InboxTelemetry
{
    public const string ActivitySourceName = "ModularMonolith.Common.Inbox";
    public static readonly ActivitySource ActivitySource = new(ActivitySourceName);
}

public sealed class InboxMessage
{
    public Guid Id { get; init; }

    public string Type { get; init; } = string.Empty;

    public string Content { get; init; } = string.Empty;

    public DateTime OccurredOnUtc { get; init; }

    public DateTime ProcessedOnUtc { get; init; }
}

public sealed class InboxMessageConsumer(Guid inboxMessageId, string name)
{
    public Guid InboxMessageId { get; init; } = inboxMessageId;

    public string Name { get; init; } = name;
}

public sealed class InboxMessageConfiguration : IEntityTypeConfiguration<InboxMessage>
{
    public void Configure(EntityTypeBuilder<InboxMessage> builder)
    {
        builder.ToTable("inbox_messages");

        builder.HasKey(i => i.Id);

        builder.Property(i => i.Type).HasMaxLength(300).IsRequired();
        builder.Property(i => i.Content).HasColumnType("jsonb").IsRequired();

        builder.HasIndex(i => i.ProcessedOnUtc);
    }
}

public sealed class InboxMessageConsumerConfiguration : IEntityTypeConfiguration<InboxMessageConsumer>
{
    public void Configure(EntityTypeBuilder<InboxMessageConsumer> builder)
    {
        builder.ToTable("inbox_message_consumers");

        builder.HasKey(c => new { c.InboxMessageId, c.Name });

        builder.Property(c => c.Name).HasMaxLength(500).IsRequired();
    }
}

/// <summary>
/// Exactly-once consumption per (message id, subscription). The handler's transaction first inserts the
/// <c>inbox_message_consumers</c> row with <c>ON CONFLICT DO NOTHING</c>: the primary key is the lock. A concurrent
/// duplicate blocks on that key until the first transaction commits (then it inserts nothing and skips) or rolls
/// back (then it claims the message and runs). No advisory locks and no read-then-write race.
/// </summary>
internal sealed class IdempotentIntegrationEventHandler<TIntegrationEvent, TInnerHandler, TDbContext>(
    TInnerHandler innerHandler,
    DbSession session,
    string schema,
    string subscriptionName) : IntegrationEventHandler<TIntegrationEvent>
    where TIntegrationEvent : class, IIntegrationEvent
    where TInnerHandler : class, IIntegrationEventHandler<TIntegrationEvent>
    where TDbContext : DbContext
{
    private readonly string _claimSql = ModuleSql.ClaimInboxConsumer(schema);
    private readonly string _recordSql = ModuleSql.RecordInboxMessage(schema);

    public override async Task Handle(TIntegrationEvent integrationEvent, CancellationToken cancellationToken = default)
    {
        using Activity? activity = InboxTelemetry.ActivitySource.StartActivity($"inbox.consume {subscriptionName}");
        activity?.SetTag("messaging.inbox.consumer", subscriptionName);
        activity?.SetTag("messaging.message.id", integrationEvent.Id.ToString());

        // The claim, the inbox record and everything the inner handler writes share one transaction: the inner
        // handler's own InTransactionAsync joins it.
        await session.InTransactionAsync(
            async () =>
            {
                int claimed = await session.ExecuteAsync(
                    _claimSql,
                    new { InboxMessageId = integrationEvent.Id, Name = subscriptionName },
                    cancellationToken);

                if (claimed == 0)
                {
                    activity?.SetTag("messaging.inbox.duplicate_skipped", true);
                    return;
                }

                await session.ExecuteAsync(
                    _recordSql,
                    new
                    {
                        integrationEvent.Id,
                        Type = EventBusSubscriptions.TopicName(integrationEvent.GetType()),
                        Content = JsonSerializer.Serialize(integrationEvent, integrationEvent.GetType(), OutboxSerializerRegistry.JsonOptions),
                        integrationEvent.OccurredOnUtc
                    },
                    cancellationToken);

                await innerHandler.Handle(integrationEvent, cancellationToken);
            },
            cancellationToken);
    }
}
