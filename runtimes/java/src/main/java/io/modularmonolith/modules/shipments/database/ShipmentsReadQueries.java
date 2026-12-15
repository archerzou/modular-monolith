package io.modularmonolith.modules.shipments.database;

import io.modularmonolith.common.SqlFilters;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

public final class ShipmentsReadQueries {
    private record HeadRow(
            UUID id,
            String shipmentNumber,
            UUID orderId,
            String orderNumber,
            String recipientName,
            String street,
            String city,
            String country,
            String postal,
            String status,
            String carrier,
            String trackingCode,
            Instant createdAtUtc,
            Instant dispatchedAtUtc,
            Instant deliveredAtUtc) {
    }

    private final JdbcTemplate jdbc;

    public ShipmentsReadQueries(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }
    private static SqlFilters shipmentFilters(String status, UUID customerId) {
        SqlFilters filters = new SqlFilters();
        if (customerId != null) {
            filters.and("customer_id = ?", customerId);
        }
        if (status != null) {
            filters.and("status = ?", status);
        }
        return filters;
    }

    public int countShipments(String status, UUID customerId) {
        SqlFilters filters = shipmentFilters(status, customerId);
        Integer total = jdbc.queryForObject(
                "SELECT COUNT(*)::int FROM shipments.shipments" + filters.where(), Integer.class, filters.args());
        return total == null ? 0 : total;
    }

    public List<ShipmentRow> findShipments(String status, UUID customerId, int limit, long offset) {
        SqlFilters filters = shipmentFilters(status, customerId);
        String sql = "SELECT id, shipment_number, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code, created_at_utc, dispatched_at_utc, delivered_at_utc"
                + " FROM shipments.shipments" + filters.where() + " ORDER BY created_at_utc DESC, id DESC LIMIT ? OFFSET ?";
        List<HeadRow> heads = jdbc.query(sql, (rs, n) -> mapHead(rs), filters.args(limit, offset));
        if (heads.isEmpty()) {
            return List.of();
        }
        UUID[] shipmentIds = heads.stream().map(HeadRow::id).toArray(UUID[]::new);
        Map<UUID, List<ShipmentItemRow>> itemsMap = fetchItemsByShipmentIds(shipmentIds);
        return heads.stream()
                .map(h -> toRow(h, itemsMap.getOrDefault(h.id(), List.of())))
                .toList();
    }
    public Optional<ShipmentRow> findShipmentById(UUID shipmentId, UUID customerId) {
        SqlFilters filters = new SqlFilters().and("id = ?", shipmentId);
        if (customerId != null) {
            filters.and("customer_id = ?", customerId);
        }
        List<HeadRow> heads = jdbc.query(
                "SELECT id, shipment_number, order_id, order_number, recipient_name, shipping_street, shipping_city, shipping_country, shipping_postal_code, status, carrier, tracking_code, created_at_utc, dispatched_at_utc, delivered_at_utc "
                        + "FROM shipments.shipments" + filters.where(),
                (rs, n) -> mapHead(rs),
                filters.args());
        if (heads.isEmpty()) {
            return Optional.empty();
        }
        List<ShipmentItemRow> items = jdbc.query(
                "SELECT id, product_id, sku, product_name, quantity "
                        + "FROM shipments.shipment_items WHERE shipment_id = ? ORDER BY sku ASC",
                (rs, n) -> new ShipmentItemRow(
                        rs.getObject("id", UUID.class),
                        rs.getObject("product_id", UUID.class),
                        rs.getString("sku"),
                        rs.getString("product_name"),
                        rs.getInt("quantity")),
                shipmentId);
        return Optional.of(toRow(heads.get(0), items));
    }

    private Map<UUID, List<ShipmentItemRow>> fetchItemsByShipmentIds(UUID[] shipmentIds) {
        return jdbc.execute((Connection conn) -> {
            Array arr = conn.createArrayOf("uuid", shipmentIds);
            try (PreparedStatement ps = conn.prepareStatement(
                    "SELECT shipment_id, id, product_id, sku, product_name, quantity "
                            + "FROM shipments.shipment_items WHERE shipment_id = ANY(?) ORDER BY sku ASC")) {
                ps.setArray(1, arr);
                try (ResultSet rs = ps.executeQuery()) {
                    Map<UUID, List<ShipmentItemRow>> map = new LinkedHashMap<>();
                    while (rs.next()) {
                        UUID sid = rs.getObject("shipment_id", UUID.class);
                        map.computeIfAbsent(sid, k -> new ArrayList<>()).add(new ShipmentItemRow(
                                rs.getObject("id", UUID.class),
                                rs.getObject("product_id", UUID.class),
                                rs.getString("sku"),
                                rs.getString("product_name"),
                                rs.getInt("quantity")));
                    }
                    return map;
                }
            } finally {
                arr.free();
            }
        });
    }

    private static HeadRow mapHead(ResultSet rs) throws SQLException {
        Timestamp disp = rs.getTimestamp("dispatched_at_utc");
        Timestamp deliv = rs.getTimestamp("delivered_at_utc");
        return new HeadRow(
                rs.getObject("id", UUID.class),
                rs.getString("shipment_number"),
                rs.getObject("order_id", UUID.class),
                rs.getString("order_number"),
                rs.getString("recipient_name"),
                rs.getString("shipping_street"),
                rs.getString("shipping_city"),
                rs.getString("shipping_country"),
                rs.getString("shipping_postal_code"),
                rs.getString("status"),
                rs.getString("carrier"),
                rs.getString("tracking_code"),
                rs.getTimestamp("created_at_utc").toInstant(),
                disp != null ? disp.toInstant() : null,
                deliv != null ? deliv.toInstant() : null);
    }

    private static ShipmentRow toRow(HeadRow h, List<ShipmentItemRow> items) {
        return new ShipmentRow(
                h.id(), h.shipmentNumber(), h.orderId(), h.orderNumber(), h.recipientName(),
                h.street(), h.city(), h.country(), h.postal(), h.status(), h.carrier(), h.trackingCode(),
                h.createdAtUtc(), h.dispatchedAtUtc(), h.deliveredAtUtc(), items);
    }
}
