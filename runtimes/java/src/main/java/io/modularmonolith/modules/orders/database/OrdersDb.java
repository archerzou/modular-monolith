package io.modularmonolith.modules.orders.database;

import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.modules.orders.domain.customers.Customer;
import io.modularmonolith.modules.orders.domain.orders.Order;
import io.modularmonolith.modules.orders.domain.orders.OrderStatus;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/** The orders module's database: its transaction boundary, aggregate persistence and outbox writes. */
public final class OrdersDb {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactionTemplate;
    private final ModuleOutboxSupport outbox;

    public OrdersDb(JdbcTemplate jdbc, TransactionTemplate transactionTemplate, ModuleOutboxSupport outbox) {
        this.jdbc = jdbc;
        this.transactionTemplate = transactionTemplate;
        this.outbox = outbox;
    }

    public <T> T inTransaction(Supplier<T> action) {
        return transactionTemplate.execute(status -> action.get());
    }

    // ---- Customer ----

    public Optional<Customer> getCustomerById(UUID id) {
        List<Customer> rows = jdbc.query(
                "SELECT id, email, first_name, last_name, created_at_utc FROM orders.customers WHERE id = ?",
                (rs, n) -> Customer.rehydrate(
                        rs.getObject("id", UUID.class),
                        rs.getString("email"),
                        rs.getString("first_name"),
                        rs.getString("last_name"),
                        rs.getTimestamp("created_at_utc").toInstant()),
                id);
        return rows.stream().findFirst();
    }
    public void insert(Customer c) {
        jdbc.update(
                "INSERT INTO orders.customers (id, email, first_name, last_name, created_at_utc) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
                c.id(), c.email(), c.firstName(), c.lastName(), Timestamp.from(c.createdAtUtc()));
        outbox.persistDomainEvents(List.of(c));
    }

    /**
     * Writes the profile a Users event carries unless the row already holds a newer one, so events handled out of
     * order leave the newest profile. The row order placement inserts has no profile time and is always replaced.
     */
    public void upsertProfile(Customer c, Instant profileUpdatedAtUtc) {
        jdbc.update("""
                INSERT INTO orders.customers AS c (id, email, first_name, last_name, created_at_utc, profile_updated_at_utc)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (id) DO UPDATE
                SET email = EXCLUDED.email, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
                    profile_updated_at_utc = EXCLUDED.profile_updated_at_utc
                WHERE c.profile_updated_at_utc IS NULL OR c.profile_updated_at_utc <= EXCLUDED.profile_updated_at_utc
                """,
                c.id(), c.email(), c.firstName(), c.lastName(), Timestamp.from(c.createdAtUtc()),
                Timestamp.from(profileUpdatedAtUtc));
        outbox.persistDomainEvents(List.of(c));
    }

    // ---- Order ----

    /** The unique index on (customer_id, idempotency_key). */
    public static final String IDEMPOTENCY_KEY_INDEX = "ix_orders_customer_id_idempotency_key";

    /** True when the failure is the unique violation of (customer_id, idempotency_key). */
    public static boolean isIdempotencyKeyConflict(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof SQLException sql && "23505".equals(sql.getSQLState())
                    && String.valueOf(sql.getMessage()).contains(IDEMPOTENCY_KEY_INDEX)) {
                return true;
            }
        }
        return false;
    }

    /** The order this customer already placed with {@code key}, if any. */
    public Optional<UUID> findOrderIdByIdempotencyKey(UUID customerId, String key) {
        return jdbc.query(
                "SELECT id FROM orders.orders WHERE customer_id = ? AND idempotency_key = ?",
                (rs, n) -> rs.getObject("id", UUID.class),
                customerId, key).stream().findFirst();
    }

    private static Instant instantOrNull(Timestamp ts) {
        return ts == null ? null : ts.toInstant();
    }


    /**
     * Locks the order row for a status change. The order's lines are not loaded: no transition reads them, and
     * they are only written when the order is placed.
     */
    public Optional<Order> getOrderForUpdate(UUID id) {
        return jdbc.query(
                "SELECT id, order_number, customer_id, customer_name, customer_email, shipping_street, shipping_city, shipping_country, shipping_postal_code, currency, total_amount, status, carrier, tracking_code, rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc, created_at_utc, updated_at_utc "
                        + "FROM orders.orders WHERE id = ? FOR UPDATE",
                (rs, n) -> Order.rehydrate(
                        rs.getObject("id", UUID.class),
                        rs.getString("order_number"),
                        rs.getObject("customer_id", UUID.class),
                        rs.getString("customer_name"),
                        rs.getString("customer_email"),
                        rs.getString("shipping_street"),
                        rs.getString("shipping_city"),
                        rs.getString("shipping_country"),
                        rs.getString("shipping_postal_code"),
                        rs.getString("currency"),
                        rs.getBigDecimal("total_amount"),
                        OrderStatus.valueOf(rs.getString("status")),
                        rs.getString("carrier"),
                        rs.getString("tracking_code"),
                        rs.getString("rejection_reason"),
                        rs.getString("cancellation_reason"),
                        rs.getString("idempotency_key"),
                        instantOrNull(rs.getTimestamp("fulfilment_started_at_utc")),
                        rs.getTimestamp("created_at_utc").toInstant(),
                        rs.getTimestamp("updated_at_utc").toInstant(),
                        List.of()),
                id).stream().findFirst();
    }
    public void insert(Order o) {
        jdbc.update(
                "INSERT INTO orders.orders (id, order_number, customer_id, customer_name, customer_email, shipping_street, shipping_city, shipping_country, shipping_postal_code, currency, total_amount, status, carrier, tracking_code, rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc, created_at_utc, updated_at_utc) "
                        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                o.id(), o.orderNumber(), o.customerId(), o.customerName(), o.customerEmail(),
                o.shippingStreet(), o.shippingCity(), o.shippingCountry(), o.shippingPostalCode(),
                o.currency(), o.totalAmount(), o.status().name(), o.carrier(), o.trackingCode(),
                o.rejectionReason(), o.cancellationReason(), o.idempotencyKey(),
                o.fulfilmentStartedAtUtc() == null ? null : Timestamp.from(o.fulfilmentStartedAtUtc()),
                Timestamp.from(o.createdAtUtc()), Timestamp.from(o.updatedAtUtc()));
        // All lines in one JDBC batch: one round trip whatever the size of the order.
        jdbc.batchUpdate(
                "INSERT INTO orders.order_items (id, order_id, product_id, sku, product_name, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                o.items().stream()
                        .map(i -> new Object[] {
                            i.id(), i.orderId(), i.productId(), i.sku(), i.productName(),
                            i.quantity(), i.unitPrice(), i.lineTotal()})
                        .toList());
        outbox.persistDomainEvents(List.of(o));
    }
    public void update(Order o) {
        jdbc.update(
                "UPDATE orders.orders SET status = ?, carrier = ?, tracking_code = ?, rejection_reason = ?, cancellation_reason = ?, fulfilment_started_at_utc = ?, updated_at_utc = ? WHERE id = ?",
                o.status().name(), o.carrier(), o.trackingCode(), o.rejectionReason(), o.cancellationReason(),
                o.fulfilmentStartedAtUtc() == null ? null : Timestamp.from(o.fulfilmentStartedAtUtc()),
                Timestamp.from(o.updatedAtUtc()), o.id());
        outbox.persistDomainEvents(List.of(o));
    }
}
