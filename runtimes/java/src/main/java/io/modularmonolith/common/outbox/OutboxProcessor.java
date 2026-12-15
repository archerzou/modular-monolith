package io.modularmonolith.common.outbox;

import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.telemetry.Metrics;
import io.modularmonolith.common.telemetry.TraceContext;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Dispatches one module's outbox with {@code Outbox__Workers} competing workers. Each batch is claimed with
 * {@code FOR UPDATE SKIP LOCKED}, so several workers (or app instances) never dispatch the same row. A failed
 * row gets {@code attempt_count + 1}, its error and a {@code next_attempt_on_utc}; after {@code maxAttempts}
 * it stays parked with its last error. Only {@code <EventName>.v1} rows are dispatched.
 *
 * <p>A commit wakes one idle worker, and a worker that claims a full batch wakes one more before it
 * dispatches, so the number of busy workers follows the backlog. Only the first worker also polls every
 * 2 seconds and runs the hourly purge; the others wait for a wake-up, so idle workers add no database load.
 */
public final class OutboxProcessor implements AutoCloseable {
    private static final Logger LOG = LoggerFactory.getLogger(OutboxProcessor.class);
    private static final int BATCH_SIZE = 25;
    private static final int MAX_ERROR_LENGTH = 1900;
    private static final Duration FALLBACK_POLL = Duration.ofSeconds(2);
    private static final int RETENTION_BATCH_SIZE = 1000;
    private static final Duration RETENTION_INTERVAL = Duration.ofHours(1);

    private record OutboxRow(UUID id, String type, String content, String traceParent, Instant occurredOnUtc,
            int attemptCount) {
    }

    private final String contextName;
    private final JdbcTemplate jdbcTemplate;
    private final TransactionTemplate transactionTemplate;
    private final OutboxWakeupSignal wakeupSignal;
    private final OutboxSerializer serializer;
    private final OutboxActivityTracker activityTracker;
    private final OutboxOptions options;
    private final List<IDomainEventHandler<?>> handlers;
    private final String messagesTable;
    private final String consumersTable;
    private final List<String> purgeStatements;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final List<Thread> workerThreads = new ArrayList<>();

    public OutboxProcessor(
            String schema,
            String contextName,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal wakeupSignal,
            OutboxSerializer serializer,
            OutboxActivityTracker activityTracker,
            OutboxOptions options,
            List<IDomainEventHandler<?>> handlers) {
        this.contextName = contextName;
        this.jdbcTemplate = jdbcTemplate;
        this.transactionTemplate = transactionTemplate;
        this.wakeupSignal = wakeupSignal;
        this.serializer = serializer;
        this.activityTracker = activityTracker;
        this.options = options;
        this.handlers = List.copyOf(handlers);
        this.messagesTable = ModuleSql.table(schema, "outbox_messages");
        this.consumersTable = ModuleSql.table(schema, "outbox_message_consumers");
        this.purgeStatements = List.of(
                purgeSql(messagesTable, consumersTable, "outbox_message_id"),
                purgeSql(ModuleSql.table(schema, "inbox_messages"), ModuleSql.table(schema, "inbox_message_consumers"),
                        "inbox_message_id"));
    }

    /** Deletes one batch of expired processed messages and their consumer rows, returning the count. */
    private static String purgeSql(String messages, String consumers, String foreignKey) {
        return "WITH expired AS (DELETE FROM " + messages + " WHERE id IN ("
                + "SELECT id FROM " + messages + " WHERE processed_on_utc < now() - make_interval(days => ?) "
                + "ORDER BY processed_on_utc LIMIT " + RETENTION_BATCH_SIZE + ") RETURNING id), "
                + "consumers AS (DELETE FROM " + consumers + " WHERE " + foreignKey
                + " IN (SELECT id FROM expired)) SELECT COUNT(*)::int AS deleted FROM expired";
    }

    /** Deletes processed outbox messages and inbox records older than {@code retentionDays}, in batches. */
    public int purgeExpired() {
        if (options.retentionDays() <= 0) {
            return 0;
        }
        int purged = 0;
        for (String sql : purgeStatements) {
            int deleted;
            do {
                Integer count = jdbcTemplate.queryForObject(sql, Integer.class, options.retentionDays());
                deleted = count == null ? 0 : count;
                purged += deleted;
            } while (deleted >= RETENTION_BATCH_SIZE);
        }
        return purged;
    }

    /** Runs the purge when it is due and returns when the next one is due; a failure never stops the loop. */
    long purgeIfDue(long nextPurgeNanos) {
        if (System.nanoTime() - nextPurgeNanos < 0) {
            return nextPurgeNanos;
        }
        try {
            int purged = purgeExpired();
            if (purged > 0) {
                LOG.info("Purged {} expired outbox and inbox messages for {}", purged, contextName);
            }
        } catch (RuntimeException ex) {
            LOG.warn("Purging expired messages failed for {}.", contextName, ex);
        }
        return System.nanoTime() + RETENTION_INTERVAL.toNanos();
    }

    public synchronized void start() {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        for (int worker = 0; worker < options.workers(); worker++) {
            boolean polls = worker == 0;
            workerThreads.add(Thread.ofVirtual()
                    .name("outbox-" + contextName + "-" + worker)
                    .start(() -> runLoop(polls)));
        }
    }

    private void runLoop(boolean polls) {
        long nextPurge = System.nanoTime();
        while (running.get()) {
            try {
                int claimed;
                do {
                    claimed = processBatch();
                } while (claimed == BATCH_SIZE && running.get());
            } catch (Throwable ex) {
                // Any failure, an Error included, ends this cycle only; the worker keeps running.
                if (!running.get()) {
                    break;
                }
                LOG.warn("Outbox cycle for {} failed; will retry.", contextName, ex);
            }
            try {
                if (polls) {
                    nextPurge = purgeIfDue(nextPurge);
                    wakeupSignal.waitForSignalOrTimeout(FALLBACK_POLL);
                } else {
                    wakeupSignal.waitForSignal();
                }
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                break;
            }
        }
    }

    /** Claims and dispatches one batch; returns how many rows it claimed. */
    public int processBatch() {
        activityTracker.enterBatch();
        try {
            Integer claimed = transactionTemplate.execute(status -> claimAndDispatch());
            return claimed == null ? 0 : claimed;
        } finally {
            activityTracker.exitBatch();
        }
    }

    private int claimAndDispatch() {
        List<OutboxRow> rows = jdbcTemplate.query(
                "SELECT id, type, content, trace_parent, occurred_on_utc, attempt_count FROM " + messagesTable
                        + " WHERE processed_on_utc IS NULL AND attempt_count < ?"
                        + " AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now())"
                        + " ORDER BY occurred_on_utc, id LIMIT ? FOR UPDATE SKIP LOCKED",
                (rs, n) -> new OutboxRow(
                        rs.getObject("id", UUID.class),
                        rs.getString("type"),
                        rs.getString("content"),
                        rs.getString("trace_parent"),
                        rs.getTimestamp("occurred_on_utc").toInstant(),
                        rs.getInt("attempt_count")),
                options.maxAttempts(), BATCH_SIZE);
        if (rows.size() == BATCH_SIZE && options.workers() > 1) {
            // More rows are probably waiting: let one more idle worker claim the next batch meanwhile.
            wakeupSignal.pulse();
        }
        for (OutboxRow row : rows) {
            String error = dispatch(row);
            if (error == null) {
                Metrics.global().add(Metrics.OUTBOX_DISPATCHED, 1, Map.of("context", contextName));
                jdbcTemplate.update(
                        "UPDATE " + messagesTable
                                + " SET processed_on_utc = now(), error = NULL, next_attempt_on_utc = NULL WHERE id = ?",
                        row.id());
            } else {
                Metrics.global().add(Metrics.OUTBOX_FAILED, 1, Map.of("context", contextName));
                int attempt = row.attemptCount() + 1;
                if (attempt >= options.maxAttempts()) {
                    LOG.error("Outbox message {} ({}) in {} exhausted {} attempts and stays parked: {}",
                            row.id(), row.type(), contextName, attempt, error);
                } else {
                    LOG.warn("Outbox message {} ({}) in {} failed attempt {}/{}: {}",
                            row.id(), row.type(), contextName, attempt, options.maxAttempts(), error);
                }
                jdbcTemplate.update(
                        "UPDATE " + messagesTable + " SET attempt_count = attempt_count + 1, error = ?,"
                                + " next_attempt_on_utc = now() + make_interval(secs => ?) WHERE id = ?",
                        error, (double) options.retryDelaySeconds(), row.id());
            }
        }
        return rows.size();
    }

    /** Runs every handler that has not yet handled the row; returns the error text, or null on success. */
    private String dispatch(OutboxRow row) {
        Map<String, String> attrs = Map.of(
                "messaging.outbox.context", contextName,
                "messaging.message.id", row.id().toString(),
                "messaging.domain_event.type", row.type());
        try (TraceContext.SpanScope span = TraceContext.startSpan(
                "outbox.dispatch " + contextName, TraceContext.SpanKind.PRODUCER, row.traceParent(), attrs)) {
            try {
                IDomainEvent domainEvent = serializer.deserializeDomainEvent(
                        row.type(), row.content(), row.id(), row.occurredOnUtc());
                // Handlers are recorded in this transaction, so only a retried row can have some already.
                List<String> done = row.attemptCount() == 0 ? List.of() : jdbcTemplate.queryForList(
                        "SELECT name FROM " + consumersTable + " WHERE outbox_message_id = ?", String.class, row.id());
                for (IDomainEventHandler<?> handler : handlers) {
                    String handlerName = handler.getClass().getName();
                    if (!handler.eventType().isInstance(domainEvent) || done.contains(handlerName)) {
                        continue;
                    }
                    handler.handleRaw(domainEvent);
                    jdbcTemplate.update(
                            "INSERT INTO " + consumersTable
                                    + " (outbox_message_id, name) VALUES (?, ?) ON CONFLICT (outbox_message_id, name) DO NOTHING",
                            row.id(), handlerName);
                }
                return null;
            } catch (RuntimeException ex) {
                span.recordError(ex);
                String message = ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName();
                return message.length() > MAX_ERROR_LENGTH ? message.substring(0, MAX_ERROR_LENGTH) : message;
            }
        }
    }

    @Override
    public synchronized void close() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        workerThreads.forEach(Thread::interrupt);
        workerThreads.clear();
    }
}
