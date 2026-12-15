package io.modularmonolith.modules.shipments.database;

import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.modules.shipments.domain.shipments.Shipment;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentErrors;
import io.modularmonolith.modules.shipments.domain.shipments.ShipmentStatus;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/** The shipments module's database: its transaction boundary, aggregate persistence and outbox writes. */
public final class ShipmentsDb {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactionTemplate;
    private final ModuleOutboxSupport outbox;

    public ShipmentsDb(JdbcTemplate jdbc, TransactionTemplate transactionTemplate, ModuleOutboxSupport outbox) {
        this.jdbc = jdbc;
        this.transactionTemplate = transactionTemplate;
        this.outbox = outbox;
    }

    public <T> T inTransaction(Supplier<T> action) {
        return transactionTemplate.execute(status -> action.get());
    }

    // ---- Shipment ----

    private static final String SELECT_SHIPMENT =
            "SELECT id, shipment_number, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code, created_at_utc, updated_at_utc, dispatched_at_utc, delivered_at_utc "
                    + "FROM shipments.shipments";

    private static final String UPDATE_SHIPMENT =
            "UPDATE shipments.shipments SET status = ?, carrier = ?, tracking_code = ?, updated_at_utc = ?, dispatched_at_utc = ?, delivered_at_utc = ? WHERE id = ?";

    public void lockOrder(UUID orderId) {
        jdbc.query("SELECT pg_advisory_xact_lock(hashtextextended(CAST(? AS text), 0))",
                rs -> { }, orderId);
    }
    public boolean isCancelled(UUID orderId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM shipments.cancelled_orders WHERE order_id = ?)", Boolean.class, orderId));
    }
    public void recordCancellation(UUID orderId) {
        jdbc.update("INSERT INTO shipments.cancelled_orders (order_id) VALUES (?) ON CONFLICT DO NOTHING", orderId);
    }

    /**
     * Applies a warehouse transition with compare-and-set on the status that was read: the shipment is read without
     * a lock, and the write only lands if no other request moved it in the meantime. The losing request gets
     * {@code Shipments.ChangedConcurrently} (409) instead of waiting on the row lock and writing a second set of
     * events, and a transition the domain refuses opens no transaction. The lines are not loaded: no transition
     * reads them.
     */
    public Result<Void> change(UUID shipmentId, Function<Shipment, Result<Void>> transition) {
        Optional<Shipment> found = jdbc.query(
                SELECT_SHIPMENT + " WHERE id = ?", (rs, n) -> mapShipment(rs), shipmentId).stream().findFirst();
        if (found.isEmpty()) {
            return Result.failure(ShipmentErrors.notFound(shipmentId));
        }
        Shipment s = found.get();
        ShipmentStatus readStatus = s.status();
        Result<Void> changed = transition.apply(s);
        if (changed.isFailure()) {
            return changed;
        }
        return inTransaction(() -> {
            int updated = jdbc.update(
                    UPDATE_SHIPMENT + " AND status = ?",
                    s.status().name(), s.carrier(), s.trackingCode(), Timestamp.from(s.updatedAtUtc()),
                    timestampOrNull(s.dispatchedAtUtc()), timestampOrNull(s.deliveredAtUtc()),
                    s.id(), readStatus.name());
            if (updated == 0) {
                return Result.failure(ShipmentErrors.changedConcurrently(shipmentId));
            }
            outbox.persistDomainEvents(List.of(s));
            return Result.success();
        });
    }

    /** Locks the order's shipment row, so an order cancellation and a warehouse transition never both win. */
    public Optional<Shipment> getByOrderForUpdate(UUID orderId) {
        return jdbc.query(
                SELECT_SHIPMENT + " WHERE order_id = ? FOR UPDATE", (rs, n) -> mapShipment(rs), orderId)
                .stream().findFirst();
    }

    public Optional<UUID> findIdByOrder(UUID orderId) {
        return jdbc.query(
                "SELECT id FROM shipments.shipments WHERE order_id = ?",
                (rs, n) -> rs.getObject("id", UUID.class), orderId).stream().findFirst();
    }

    public void insert(Shipment s, UUID customerId) {
        jdbc.update(
                "INSERT INTO shipments.shipments (customer_id, id, shipment_number, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code, created_at_utc, updated_at_utc, dispatched_at_utc, delivered_at_utc) "
                        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                customerId, s.id(), s.shipmentNumber(), s.orderId(), s.orderNumber(), s.recipientName(),
                s.shippingStreet(), s.shippingCity(), s.shippingCountry(), s.shippingPostalCode(),
                s.status().name(), s.carrier(), s.trackingCode(),
                Timestamp.from(s.createdAtUtc()), Timestamp.from(s.updatedAtUtc()),
                timestampOrNull(s.dispatchedAtUtc()), timestampOrNull(s.deliveredAtUtc()));
        // All lines in one JDBC batch: one round trip whatever the size of the shipment.
        jdbc.batchUpdate(
                "INSERT INTO shipments.shipment_items (id, shipment_id, product_id, sku, product_name, quantity) VALUES (?, ?, ?, ?, ?, ?)",
                s.items().stream()
                        .map(i -> new Object[] {
                            i.id(), i.shipmentId(), i.productId(), i.sku(), i.productName(), i.quantity()})
                        .toList());
        outbox.persistDomainEvents(List.of(s));
    }
    public void update(Shipment s) {
        jdbc.update(
                UPDATE_SHIPMENT,
                s.status().name(), s.carrier(), s.trackingCode(), Timestamp.from(s.updatedAtUtc()),
                timestampOrNull(s.dispatchedAtUtc()), timestampOrNull(s.deliveredAtUtc()), s.id());
        outbox.persistDomainEvents(List.of(s));
    }

    private static Timestamp timestampOrNull(Instant instant) {
        return instant != null ? Timestamp.from(instant) : null;
    }

    private static Shipment mapShipment(ResultSet rs) throws SQLException {
        Timestamp disp = rs.getTimestamp("dispatched_at_utc");
        Timestamp deliv = rs.getTimestamp("delivered_at_utc");
        return Shipment.rehydrate(
                rs.getObject("id", UUID.class),
                rs.getString("shipment_number"),
                rs.getObject("order_id", UUID.class),
                rs.getString("order_number"),
                rs.getString("recipient_name"),
                rs.getString("shipping_street"),
                rs.getString("shipping_city"),
                rs.getString("shipping_country"),
                rs.getString("shipping_postal_code"),
                ShipmentStatus.valueOf(rs.getString("status")),
                rs.getString("carrier"),
                rs.getString("tracking_code"),
                rs.getTimestamp("created_at_utc").toInstant(),
                rs.getTimestamp("updated_at_utc").toInstant(),
                disp != null ? disp.toInstant() : null,
                deliv != null ? deliv.toInstant() : null,
                List.of());
    }
}
