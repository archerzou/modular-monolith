package io.modularmonolith.modules.inventory.database;

import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.SqlFilters;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

public final class InventoryReadQueries {
    private final JdbcTemplate jdbc;

    public InventoryReadQueries(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }
    private static SqlFilters stockItemFilters(boolean lowStockOnly) {
        SqlFilters filters = new SqlFilters();
        if (lowStockOnly) {
            filters.and("((quantity_on_hand - quantity_reserved) <= reorder_threshold AND NOT is_discontinued)");
        }
        return filters;
    }

    /**
     * One page of stock items and the count of all that match, in one statement: one pooled connection, one round
     * trip and one snapshot. A page past the end still returns the count row, with NULL item columns.
     */
    public PagedList<StockItemRow> findStockItems(boolean lowStockOnly, PagedList.Paging paging) {
        String where = stockItemFilters(lowStockOnly).where();
        int[] totalCount = {0};
        List<StockItemRow> items = new ArrayList<>();
        jdbc.query(
                "SELECT t.total_count, s.* "
                        + "FROM (SELECT COUNT(*)::int AS total_count FROM inventory.stock_items" + where + ") t "
                        + "LEFT JOIN (SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, "
                        + "reorder_threshold, is_discontinued, updated_at_utc FROM inventory.stock_items" + where
                        + " ORDER BY sku ASC LIMIT ? OFFSET ?) s ON true ORDER BY s.sku ASC",
                (ResultSet rs) -> {
                    totalCount[0] = rs.getInt("total_count");
                    if (rs.getObject("id") != null) {
                        items.add(mapStockItemRow(rs));
                    }
                },
                paging.pageSize(), paging.offset());
        return PagedList.of(items, paging, totalCount[0]);
    }
    public Optional<StockItemRow> findStockByProductId(UUID productId) {
        List<StockItemRow> rows = jdbc.query(
                "SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc "
                        + "FROM inventory.stock_items WHERE product_id = ?",
                (rs, n) -> mapStockItemRow(rs),
                productId);
        return rows.stream().findFirst();
    }
    public List<StockMovementRow> findMovements(UUID productId, int limit) {
        SqlFilters filters = new SqlFilters();
        if (productId != null) {
            filters.and("product_id = ?", productId);
        }

        return jdbc.query(
                "SELECT id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc FROM inventory.stock_movements"
                        + filters.where() + " ORDER BY occurred_at_utc DESC, sku ASC, movement_type ASC LIMIT ?",
                (rs, n) -> new StockMovementRow(
                        rs.getObject("id", UUID.class),
                        rs.getObject("product_id", UUID.class),
                        rs.getString("sku"),
                        rs.getString("movement_type"),
                        rs.getInt("quantity_delta"),
                        rs.getString("reference"),
                        rs.getTimestamp("occurred_at_utc").toInstant()),
                filters.args(limit));
    }
    public int countPurchaseOrders() {
        Integer total = jdbc.queryForObject("SELECT COUNT(*)::int FROM inventory.purchase_orders", Integer.class);
        return total == null ? 0 : total;
    }

    public List<PurchaseOrderResponse> findPurchaseOrders(int limit, long offset) {
        return jdbc.query("""
                SELECT p.id, p.product_id, s.sku, s.product_name, p.supplier, p.ordered_quantity,
                       p.received_quantity, p.status, p.created_at_utc, p.updated_at_utc
                FROM inventory.purchase_orders p
                JOIN inventory.stock_items s ON s.product_id = p.product_id
                ORDER BY p.created_at_utc DESC, p.id DESC
                LIMIT ? OFFSET ?
                """, (rs, n) -> new PurchaseOrderResponse(
                        rs.getObject("id", UUID.class), rs.getObject("product_id", UUID.class),
                        rs.getString("sku"), rs.getString("product_name"), rs.getString("supplier"),
                        rs.getInt("ordered_quantity"), rs.getInt("received_quantity"), rs.getString("status"),
                        rs.getTimestamp("created_at_utc").toInstant(), rs.getTimestamp("updated_at_utc").toInstant()),
                limit, offset);
    }

    private static StockItemRow mapStockItemRow(ResultSet rs) throws SQLException {
        int onHand = rs.getInt("quantity_on_hand");
        int reserved = rs.getInt("quantity_reserved");
        int available = onHand - reserved;
        int reorder = rs.getInt("reorder_threshold");
        boolean disc = rs.getBoolean("is_discontinued");
        return new StockItemRow(
                rs.getObject("id", UUID.class),
                rs.getObject("product_id", UUID.class),
                rs.getString("sku"),
                rs.getString("product_name"),
                onHand,
                reserved,
                available,
                reorder,
                available <= reorder && !disc,
                disc,
                rs.getTimestamp("updated_at_utc").toInstant());
    }
}
