package io.modularmonolith.modules.inventory.database;

import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.modules.inventory.domain.purchaseorders.PurchaseOrder;
import io.modularmonolith.modules.inventory.domain.reservations.ReservationStatus;
import io.modularmonolith.modules.inventory.domain.reservations.StockReservation;
import io.modularmonolith.modules.inventory.domain.stock.StockItem;
import io.modularmonolith.modules.inventory.domain.stock.StockMovement;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/** The inventory module's database: its transaction boundary, aggregate persistence and outbox writes. */
public final class InventoryDb {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactionTemplate;
    private final ModuleOutboxSupport outbox;

    public InventoryDb(JdbcTemplate jdbc, TransactionTemplate transactionTemplate, ModuleOutboxSupport outbox) {
        this.jdbc = jdbc;
        this.transactionTemplate = transactionTemplate;
        this.outbox = outbox;
    }

    public <T> T inTransaction(Supplier<T> action) {
        return transactionTemplate.execute(status -> action.get());
    }

    // ---- PurchaseOrder ----

    public Optional<PurchaseOrder> lock(UUID id) {
        return jdbc.query("""
                SELECT id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc
                FROM inventory.purchase_orders WHERE id = ? FOR UPDATE
                """, (rs, n) -> new PurchaseOrder(
                        rs.getObject("id", UUID.class), rs.getObject("product_id", UUID.class), rs.getString("supplier"),
                        rs.getInt("ordered_quantity"), rs.getInt("received_quantity"),
                        PurchaseOrder.Status.valueOf(rs.getString("status")),
                        rs.getTimestamp("created_at_utc").toInstant(), rs.getTimestamp("updated_at_utc").toInstant()),
                id).stream().findFirst();
    }
    public void insert(PurchaseOrder order) {
        jdbc.update("""
                INSERT INTO inventory.purchase_orders
                    (id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """, order.id(), order.productId(), order.supplier(), order.orderedQuantity(), order.receivedQuantity(),
                order.status().name(), Timestamp.from(order.createdAtUtc()), Timestamp.from(order.updatedAtUtc()));
    }
    public void update(PurchaseOrder order) {
        jdbc.update("UPDATE inventory.purchase_orders SET received_quantity = ?, status = ?, updated_at_utc = ? WHERE id = ?",
                order.receivedQuantity(), order.status().name(), Timestamp.from(order.updatedAtUtc()), order.id());
    }
    public Optional<Integer> receiptQuantity(UUID orderId, String reference) {
        return jdbc.queryForList("""
                SELECT quantity FROM inventory.purchase_order_receipts
                WHERE purchase_order_id = ? AND receipt_reference = ?
                """, Integer.class, orderId, reference).stream().findFirst();
    }
    public void recordReceipt(UUID orderId, String reference, int quantity) {
        jdbc.update("INSERT INTO inventory.purchase_order_receipts (purchase_order_id, receipt_reference, quantity) VALUES (?, ?, ?)",
                orderId, reference, quantity);
    }

    // ---- Stock ----

    public Optional<StockItem> getByProductId(UUID productId) {
        List<StockItem> rows = jdbc.query(
                "SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc "
                        + "FROM inventory.stock_items WHERE product_id = ? FOR UPDATE",
                (rs, n) -> mapStockItem(rs),
                productId);
        return rows.stream().findFirst();
    }
    public Map<UUID, StockItem> getByProductIdsForUpdate(Collection<UUID> productIds) {
        if (productIds == null || productIds.isEmpty()) {
            return Map.of();
        }
        UUID[] ordered = productIds.stream().distinct().sorted().toArray(UUID[]::new);
        return jdbc.execute((Connection conn) -> {
            Array arr = conn.createArrayOf("uuid", ordered);
            try (PreparedStatement ps = conn.prepareStatement(
                    "SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc, xmin::text "
                            + "FROM inventory.stock_items WHERE product_id = ANY(?) ORDER BY product_id FOR UPDATE")) {
                ps.setArray(1, arr);
                try (ResultSet rs = ps.executeQuery()) {
                    Map<UUID, StockItem> locked = new LinkedHashMap<>();
                    while (rs.next()) {
                        StockItem item = mapStockItem(rs);
                        locked.put(item.productId(), item);
                    }
                    return locked;
                }
            } finally {
                arr.free();
            }
        });
    }
    public void insertStockItem(StockItem i) {
        jdbc.update(
                "INSERT INTO inventory.stock_items (id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                i.id(), i.productId(), i.sku(), i.productName(), i.quantityOnHand(), i.quantityReserved(),
                i.reorderThreshold(), i.isDiscontinued(), Timestamp.from(i.updatedAtUtc()));
        outbox.persistDomainEvents(List.of(i));
    }
    public void updateStockItem(StockItem i) {
        saveStock(List.of(i), List.of());
    }
    public void insertMovement(StockMovement m) {
        saveStock(List.of(), List.of(m));
    }

    /**
     * Writes the stock rows a use case changed and the movements it recorded as two JDBC batches, so a multi-line
     * order costs the same round trips as a single-line one. The rows are already locked by the caller.
     */
    public void saveStock(Collection<StockItem> items, List<StockMovement> movements) {
        if (!items.isEmpty()) {
            jdbc.batchUpdate(
                    "UPDATE inventory.stock_items SET quantity_on_hand = ?, quantity_reserved = ?, reorder_threshold = ?, is_discontinued = ?, updated_at_utc = ? WHERE id = ?",
                    items.stream()
                            .map(i -> new Object[] {
                                i.quantityOnHand(), i.quantityReserved(), i.reorderThreshold(), i.isDiscontinued(),
                                Timestamp.from(i.updatedAtUtc()), i.id()})
                            .toList());
            outbox.persistDomainEvents(items);
        }
        if (!movements.isEmpty()) {
            jdbc.batchUpdate(
                    "INSERT INTO inventory.stock_movements (id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    movements.stream()
                            .map(m -> new Object[] {
                                m.id(), m.stockItemId(), m.productId(), m.sku(), m.movementType().name(),
                                m.quantityDelta(), m.reference(), Timestamp.from(m.occurredAtUtc())})
                            .toList());
        }
    }

    private static StockItem mapStockItem(ResultSet rs) throws SQLException {
        return StockItem.rehydrate(
                rs.getObject("id", UUID.class),
                rs.getObject("product_id", UUID.class),
                rs.getString("sku"),
                rs.getString("product_name"),
                rs.getInt("quantity_on_hand"),
                rs.getInt("quantity_reserved"),
                rs.getInt("reorder_threshold"),
                rs.getBoolean("is_discontinued"),
                rs.getTimestamp("updated_at_utc").toInstant());
    }

    // ---- Discontinued products ----

    /** Serialises the product-published and product-discontinued handlers of one product. */
    public void lockProduct(UUID productId) {
        jdbc.query("SELECT pg_advisory_xact_lock(hashtextextended(CAST(? AS text), 0))",
                rs -> { }, productId);
    }
    public boolean isProductDiscontinued(UUID productId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM inventory.discontinued_products WHERE product_id = ?)", Boolean.class, productId));
    }
    public void recordDiscontinuedProduct(UUID productId) {
        jdbc.update("INSERT INTO inventory.discontinued_products (product_id) VALUES (?) ON CONFLICT (product_id) DO NOTHING",
                productId);
    }

    // ---- StockReservation ----

    public void lockOrder(UUID orderId) {
        jdbc.query("SELECT pg_advisory_xact_lock(hashtextextended(CAST(? AS text), 0))",
                rs -> { }, orderId);
    }
    public boolean isCancelled(UUID orderId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM inventory.cancelled_orders WHERE order_id = ?)", Boolean.class, orderId));
    }
    public void recordCancellation(UUID orderId) {
        jdbc.update("INSERT INTO inventory.cancelled_orders (order_id) VALUES (?) ON CONFLICT DO NOTHING", orderId);
    }
    public Optional<StockReservation> getReservationByOrderId(UUID orderId) {
        record Head(
                UUID id,
                UUID orderId,
                String orderNumber,
                String recipientName,
                String street,
                String city,
                String country,
                String postal,
                ReservationStatus status,
                String reason,
                Instant created,
                Instant updated) {
        }
        List<Head> heads = jdbc.query(
                "SELECT id, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc "
                        + "FROM inventory.stock_reservations WHERE order_id = ?",
                (rs, n) -> new Head(
                        rs.getObject("id", UUID.class),
                        rs.getObject("order_id", UUID.class),
                        rs.getString("order_number"),
                        rs.getString("recipient_name"),
                        rs.getString("shipping_street"),
                        rs.getString("shipping_city"),
                        rs.getString("shipping_country"),
                        rs.getString("shipping_postal_code"),
                        ReservationStatus.valueOf(rs.getString("status")),
                        rs.getString("rejection_reason"),
                        rs.getTimestamp("created_at_utc").toInstant(),
                        rs.getTimestamp("updated_at_utc").toInstant()),
                orderId);
        if (heads.isEmpty()) {
            return Optional.empty();
        }
        Head h = heads.get(0);
        List<StockReservation.ReservationLine> lines = jdbc.query(
                "SELECT id, stock_reservation_id, product_id, sku, product_name, quantity "
                        + "FROM inventory.stock_reservation_lines WHERE stock_reservation_id = ?",
                (rs, n) -> new StockReservation.ReservationLine(
                        rs.getObject("id", UUID.class),
                        rs.getObject("stock_reservation_id", UUID.class),
                        rs.getObject("product_id", UUID.class),
                        rs.getString("sku"),
                        rs.getString("product_name"),
                        rs.getInt("quantity")),
                h.id());
        return Optional.of(StockReservation.rehydrate(
                h.id(), h.orderId(), h.orderNumber(), h.recipientName(),
                h.street(), h.city(), h.country(), h.postal(),
                h.status(), h.reason(), h.created(), h.updated(), lines));
    }
    public void insertReservation(StockReservation r) {
        jdbc.update(
                "INSERT INTO inventory.stock_reservations (id, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                r.id(), r.orderId(), r.orderNumber(), r.recipientName(),
                r.shippingStreet(), r.shippingCity(), r.shippingCountry(), r.shippingPostalCode(),
                r.status().name(), r.rejectionReason(),
                Timestamp.from(r.createdAtUtc()), Timestamp.from(r.updatedAtUtc()));
        if (!r.lines().isEmpty()) {
            jdbc.batchUpdate(
                    "INSERT INTO inventory.stock_reservation_lines (id, stock_reservation_id, product_id, sku, product_name, quantity) VALUES (?, ?, ?, ?, ?, ?)",
                    r.lines().stream()
                            .map(l -> new Object[] {
                                l.id(), l.stockReservationId(), l.productId(), l.sku(), l.productName(), l.quantity()})
                            .toList());
        }
        outbox.persistDomainEvents(List.of(r));
    }
    public void updateReservation(StockReservation r) {
        jdbc.update(
                "UPDATE inventory.stock_reservations SET status = ?, rejection_reason = ?, updated_at_utc = ? WHERE id = ?",
                r.status().name(), r.rejectionReason(), Timestamp.from(r.updatedAtUtc()), r.id());
        outbox.persistDomainEvents(List.of(r));
    }
}
