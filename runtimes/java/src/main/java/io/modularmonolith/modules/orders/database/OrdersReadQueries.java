package io.modularmonolith.modules.orders.database;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.SqlFilters;
import java.math.BigDecimal;
import java.sql.Array;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

public final class OrdersReadQueries {
    private record HeadRow(
            UUID id,
            String orderNumber,
            UUID customerId,
            String customerName,
            String customerEmail,
            String street,
            String city,
            String country,
            String postal,
            String currency,
            BigDecimal totalAmount,
            String status,
            String carrier,
            String trackingCode,
            String rejectionReason,
            String cancellationReason,
            Instant createdAtUtc,
            Instant updatedAtUtc) {
    }

    private final JdbcTemplate jdbc;

    public OrdersReadQueries(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }
    /**
     * Joined after an order row source {@code o}: its lines as one array per column, in SKU order, so a read returns
     * the orders and their lines in one statement. No lines (or no page row) yields NULLs.
     */
    private static final String ITEMS_LATERAL = """
             LEFT JOIN LATERAL (
                SELECT array_agg(oi.id ORDER BY oi.sku) AS item_ids,
                       array_agg(oi.product_id ORDER BY oi.sku) AS item_product_ids,
                       array_agg(oi.sku ORDER BY oi.sku) AS item_skus,
                       array_agg(oi.product_name ORDER BY oi.sku) AS item_product_names,
                       array_agg(oi.quantity ORDER BY oi.sku) AS item_quantities,
                       array_agg(oi.unit_price ORDER BY oi.sku) AS item_unit_prices,
                       array_agg(oi.line_total ORDER BY oi.sku) AS item_line_totals
                FROM orders.order_items oi
                WHERE oi.order_id = o.id
            ) i ON true""";

    private static final String HEAD_COLUMNS = "o.id, o.order_number, o.customer_id, o.customer_name, o.customer_email, o.shipping_street, o.shipping_city, o.shipping_country, o.shipping_postal_code, o.currency, o.total_amount, o.status, o.carrier, o.tracking_code, o.rejection_reason, o.cancellation_reason, o.created_at_utc, o.updated_at_utc";

    public Optional<OrderRow> findOrderById(UUID orderId) {
        List<OrderRow> rows = jdbc.query(
                "SELECT " + HEAD_COLUMNS + ", i.* FROM orders.orders o" + ITEMS_LATERAL + " WHERE o.id = ?",
                (rs, n) -> toOrderRow(mapHead(rs), mapItems(rs)),
                orderId);
        return rows.stream().findFirst();
    }
    public PagedList<OrderRow> findOrders(UUID customerId, String status, int page, int pageSize) {
        SqlFilters filters = new SqlFilters();
        if (customerId != null) {
            filters.and("customer_id = ?", customerId);
        }
        if (status != null) {
            filters.and("status = ?", status);
        }
        String where = filters.where();

        // The count, the page and its lines in one statement: one pooled connection, one round trip and one
        // snapshot. A page past the end still returns the count row, with NULL order columns.
        int[] totalCount = {0};
        List<OrderRow> orders = new ArrayList<>();
        Object[] whereArgs = filters.args();
        Object[] args = new Object[whereArgs.length * 2 + 2];
        System.arraycopy(whereArgs, 0, args, 0, whereArgs.length);
        System.arraycopy(whereArgs, 0, args, whereArgs.length, whereArgs.length);
        args[args.length - 2] = pageSize;
        args[args.length - 1] = (long) (page - 1) * pageSize;
        jdbc.query(
                "SELECT t.total_count, " + HEAD_COLUMNS + ", i.* "
                        + "FROM (SELECT COUNT(*)::int AS total_count FROM orders.orders" + where + ") t "
                        + "LEFT JOIN (SELECT * FROM orders.orders" + where
                        + " ORDER BY created_at_utc DESC LIMIT ? OFFSET ?) o ON true"
                        + ITEMS_LATERAL
                        + " ORDER BY o.created_at_utc DESC",
                (ResultSet rs) -> {
                    totalCount[0] = rs.getInt("total_count");
                    if (rs.getObject("id") != null) {
                        orders.add(toOrderRow(mapHead(rs), mapItems(rs)));
                    }
                },
                args);
        return PagedList.of(orders, page, pageSize, totalCount[0]);
    }
    public OrdersOverviewRow computeOverview(UUID customerId) {
        SqlFilters filters = new SqlFilters();
        if (customerId != null) {
            filters.and("customer_id = ?", customerId);
        }
        return jdbc.queryForObject(
                "SELECT COUNT(*)::int AS total_orders, "
                        + "COUNT(*) FILTER (WHERE status = 'PendingStock')::int AS pending_count, "
                        + "COUNT(*) FILTER (WHERE status = 'Confirmed')::int AS confirmed_count, "
                        + "COUNT(*) FILTER (WHERE status = 'Shipped')::int AS shipped_count, "
                        + "COUNT(*) FILTER (WHERE status = 'Delivered')::int AS delivered_count, "
                        + "COUNT(*) FILTER (WHERE status IN ('StockRejected', 'Cancelled'))::int AS rejected_cancelled, "
                        + "COALESCE(SUM(total_amount) FILTER (WHERE status IN ('Confirmed', 'Shipped', 'Delivered')), 0) AS revenue "
                        + "FROM orders.orders" + filters.where(),
                (rs, n) -> new OrdersOverviewRow(
                        rs.getInt("total_orders"),
                        rs.getInt("pending_count"),
                        rs.getInt("confirmed_count"),
                        rs.getInt("shipped_count"),
                        rs.getInt("delivered_count"),
                        rs.getInt("rejected_cancelled"),
                        rs.getBigDecimal("revenue")), filters.args());
    }

    /** The lines {@link #ITEMS_LATERAL} aggregated onto the current row. */
    private static List<OrderItemRow> mapItems(ResultSet rs) throws SQLException {
        Array ids = rs.getArray("item_ids");
        if (ids == null) {
            return List.of();
        }
        UUID[] itemIds = (UUID[]) ids.getArray();
        UUID[] productIds = (UUID[]) rs.getArray("item_product_ids").getArray();
        String[] skus = (String[]) rs.getArray("item_skus").getArray();
        String[] productNames = (String[]) rs.getArray("item_product_names").getArray();
        Integer[] quantities = (Integer[]) rs.getArray("item_quantities").getArray();
        BigDecimal[] unitPrices = (BigDecimal[]) rs.getArray("item_unit_prices").getArray();
        BigDecimal[] lineTotals = (BigDecimal[]) rs.getArray("item_line_totals").getArray();
        List<OrderItemRow> items = new ArrayList<>(itemIds.length);
        for (int k = 0; k < itemIds.length; k++) {
            items.add(new OrderItemRow(
                    itemIds[k], productIds[k], skus[k], productNames[k], quantities[k], unitPrices[k], lineTotals[k]));
        }
        return items;
    }

    private static HeadRow mapHead(ResultSet rs) throws SQLException {
        return new HeadRow(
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
                rs.getString("status"),
                rs.getString("carrier"),
                rs.getString("tracking_code"),
                rs.getString("rejection_reason"),
                rs.getString("cancellation_reason"),
                rs.getTimestamp("created_at_utc").toInstant(),
                rs.getTimestamp("updated_at_utc").toInstant());
    }

    private static OrderRow toOrderRow(HeadRow h, List<OrderItemRow> items) {
        return new OrderRow(
                h.id(), h.orderNumber(), h.customerId(), h.customerName(), h.customerEmail(),
                h.street(), h.city(), h.country(), h.postal(), h.currency(), h.totalAmount(),
                h.status(), h.carrier(), h.trackingCode(), h.rejectionReason(), h.cancellationReason(),
                h.createdAtUtc(), h.updatedAtUtc(), items);
    }
}
