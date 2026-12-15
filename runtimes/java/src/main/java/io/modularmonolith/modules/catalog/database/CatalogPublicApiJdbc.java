package io.modularmonolith.modules.catalog.database;

import io.modularmonolith.modules.catalog.contracts.ICatalogPublicApi;
import io.modularmonolith.modules.catalog.contracts.ProductSnapshot;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

public final class CatalogPublicApiJdbc implements ICatalogPublicApi {
    private final JdbcTemplate jdbc;

    public CatalogPublicApiJdbc(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public Map<UUID, ProductSnapshot> getActiveProductsByIds(Collection<UUID> productIds) {
        if (productIds == null || productIds.isEmpty()) {
            return Map.of();
        }
        UUID[] ids = productIds.toArray(UUID[]::new);
        return jdbc.execute((Connection conn) -> {
            Array sqlArray = conn.createArrayOf("uuid", ids);
            try (PreparedStatement ps = conn.prepareStatement(
                    "SELECT id, sku, name, unit_price, currency, weight_grams "
                            + "FROM catalog.products WHERE id = ANY(?) AND status = 'Active'")) {
                ps.setArray(1, sqlArray);
                try (ResultSet rs = ps.executeQuery()) {
                    Map<UUID, ProductSnapshot> map = new LinkedHashMap<>();
                    while (rs.next()) {
                        UUID id = rs.getObject("id", UUID.class);
                        map.put(id, new ProductSnapshot(
                                id,
                                rs.getString("sku"),
                                rs.getString("name"),
                                rs.getBigDecimal("unit_price"),
                                rs.getString("currency"),
                                rs.getInt("weight_grams")));
                    }
                    return map;
                }
            } finally {
                sqlArray.free();
            }
        });
    }
}
