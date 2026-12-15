using System.Text.RegularExpressions;

namespace ModularMonolith.Common;

/// <summary>
/// SQL shared by every module's outbox and inbox. Only the schema differs, and it comes from the module's
/// own DbContext mapping, validated as a plain lower-case identifier before it is put into the statement.
/// </summary>
internal static partial class ModuleSql
{
    public static string ClaimOutboxBatch(string schema, int batchSize) =>
        $$"""
        SELECT * FROM {{Schema(schema)}}.outbox_messages
        WHERE processed_on_utc IS NULL
          AND attempt_count < @MaxAttempts
          AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now())
        ORDER BY occurred_on_utc
        LIMIT {{batchSize}}
        FOR UPDATE SKIP LOCKED
        """;

    public static string InsertOutboxMessage(string schema) =>
        $"""
        INSERT INTO {Schema(schema)}.outbox_messages (id, type, content, trace_parent, occurred_on_utc)
        VALUES (@Id, @Type, CAST(@Content AS jsonb), @TraceParent, @OccurredOnUtc)
        """;

    public static string OutboxConsumersOf(string schema) =>
        $"SELECT name FROM {Schema(schema)}.outbox_message_consumers WHERE outbox_message_id = @OutboxMessageId";

    /// <summary>
    /// Records the handlers that ran for a claimed batch and marks its dispatched messages processed. Both
    /// statements go out in one round trip, whatever the size of the batch.
    /// </summary>
    public static string CompleteOutboxBatch(string schema) =>
        $"""
        INSERT INTO {Schema(schema)}.outbox_message_consumers (outbox_message_id, name)
        SELECT unnest(@HandledMessageIds), unnest(@HandlerNames)
        ON CONFLICT DO NOTHING;

        UPDATE {Schema(schema)}.outbox_messages
        SET processed_on_utc = @ProcessedOnUtc, error = NULL, next_attempt_on_utc = NULL
        WHERE id = ANY(@ProcessedIds)
        """;

    public static string MarkOutboxFailed(string schema) =>
        $"""
        UPDATE {Schema(schema)}.outbox_messages
        SET attempt_count = @AttemptCount, error = @Error, next_attempt_on_utc = @NextAttemptOnUtc
        WHERE id = @Id
        """;

    public static string ClaimInboxConsumer(string schema) =>
        $$"""
        INSERT INTO {{Schema(schema)}}.inbox_message_consumers (inbox_message_id, name)
        VALUES (@InboxMessageId, @Name)
        ON CONFLICT DO NOTHING
        """;

    public static string RecordInboxMessage(string schema) =>
        $$"""
        INSERT INTO {{Schema(schema)}}.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)
        VALUES (@Id, @Type, CAST(@Content AS jsonb), @OccurredOnUtc, now())
        ON CONFLICT (id) DO NOTHING
        """;

    /// <summary>Deletes up to <paramref name="batchSize"/> expired processed outbox rows and their consumers; returns the count.</summary>
    public static string PurgeOutbox(string schema, int batchSize) =>
        $$"""
        WITH expired AS (
            DELETE FROM {{Schema(schema)}}.outbox_messages
            WHERE id IN (
                SELECT id FROM {{Schema(schema)}}.outbox_messages
                WHERE processed_on_utc < now() - make_interval(days => @retention_days)
                ORDER BY processed_on_utc
                LIMIT {{batchSize}})
            RETURNING id
        ), consumers AS (
            DELETE FROM {{Schema(schema)}}.outbox_message_consumers
            WHERE outbox_message_id IN (SELECT id FROM expired)
        )
        SELECT COUNT(*)::int FROM expired
        """;

    /// <summary>Deletes up to <paramref name="batchSize"/> expired inbox records and their consumers; returns the count.</summary>
    public static string PurgeInbox(string schema, int batchSize) =>
        $$"""
        WITH expired AS (
            DELETE FROM {{Schema(schema)}}.inbox_messages
            WHERE id IN (
                SELECT id FROM {{Schema(schema)}}.inbox_messages
                WHERE processed_on_utc < now() - make_interval(days => @retention_days)
                ORDER BY processed_on_utc
                LIMIT {{batchSize}})
            RETURNING id
        ), consumers AS (
            DELETE FROM {{Schema(schema)}}.inbox_message_consumers
            WHERE inbox_message_id IN (SELECT id FROM expired)
        )
        SELECT COUNT(*)::int FROM expired
        """;

    private static string Schema(string schema) =>
        SchemaName().IsMatch(schema)
            ? schema
            : throw new InvalidOperationException($"'{schema}' is not a valid module schema name.");

    [GeneratedRegex("^[a-z][a-z0-9_]*$")]
    private static partial Regex SchemaName();
}
