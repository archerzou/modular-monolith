package io.modularmonolith.common.outbox;

import io.modularmonolith.common.domain.Entity;
import io.modularmonolith.common.domain.IDomainEvent;
import io.modularmonolith.common.telemetry.TraceContext;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

public final class ModuleOutboxSupport {
    private final JdbcTemplate jdbcTemplate;
    private final OutboxSerializer serializer;
    private final OutboxWakeupSignal wakeupSignal;
    private final String insertSql;

    public ModuleOutboxSupport(
            JdbcTemplate jdbcTemplate,
            OutboxSerializer serializer,
            OutboxWakeupSignal wakeupSignal,
            String schema) {
        this.jdbcTemplate = jdbcTemplate;
        this.serializer = serializer;
        this.wakeupSignal = wakeupSignal;
        this.insertSql = "INSERT INTO " + ModuleSql.table(schema, "outbox_messages")
                + " (id, type, content, trace_parent, occurred_on_utc) VALUES (?, ?, CAST(? AS jsonb), ?, ?)";
    }

    public void persistDomainEvents(Collection<? extends Entity> entities) {
        if (entities == null || entities.isEmpty()) {
            return;
        }
        List<IDomainEvent> collected = new ArrayList<>();
        for (Entity entity : entities) {
            if (entity == null) {
                continue;
            }
            List<IDomainEvent> events = entity.domainEvents();
            if (!events.isEmpty()) {
                collected.addAll(events);
                entity.clearDomainEvents();
            }
        }
        if (collected.isEmpty()) {
            return;
        }

        String traceParent = TraceContext.currentTraceParent();
        List<Object[]> rows = new ArrayList<>(collected.size());
        for (IDomainEvent domainEvent : collected) {
            rows.add(new Object[] {
                domainEvent.id(),
                OutboxSerializer.wireName(domainEvent.getClass()),
                serializer.serialize(domainEvent),
                traceParent,
                Timestamp.from(domainEvent.occurredOnUtc())});
        }
        // A JDBC batch: one round trip however many events were raised.
        jdbcTemplate.batchUpdate(insertSql, rows);

        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    wakeupSignal.pulse();
                }
            });
        } else {
            wakeupSignal.pulse();
        }
    }
}
