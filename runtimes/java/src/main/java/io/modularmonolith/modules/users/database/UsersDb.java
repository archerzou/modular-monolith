package io.modularmonolith.modules.users.database;

import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.domain.users.User;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/** The users module's database: its transaction boundary, aggregate persistence and outbox writes. */
public final class UsersDb {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactionTemplate;
    private final ModuleOutboxSupport outbox;
    private final AppEnvironmentConfig config;

    public UsersDb(JdbcTemplate jdbc, TransactionTemplate transactionTemplate, ModuleOutboxSupport outbox, AppEnvironmentConfig config) {
        this.jdbc = jdbc;
        this.transactionTemplate = transactionTemplate;
        this.outbox = outbox;
        this.config = config;
    }

    /** The unique index on email. */
    public static final String EMAIL_INDEX = "ix_users_email";
    /** The unique index on identity_id. */
    public static final String IDENTITY_ID_INDEX = "ix_users_identity_id";

    /** True when {@code error} is PostgreSQL's unique violation (23505) of the index {@code indexName}. */
    public static boolean isUniqueViolation(Throwable error, String indexName) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof SQLException sql && "23505".equals(sql.getSQLState())
                    && String.valueOf(sql.getMessage()).contains(indexName)) {
                return true;
            }
        }
        return false;
    }

    public <T> T inTransaction(Supplier<T> action) {
        return transactionTemplate.execute(status -> action.get());
    }

    // ---- User ----
    private record FlatUserRow(
            UUID id,
            String email,
            String firstName,
            String lastName,
            String passwordHash,
            String identityId,
            boolean active,
            Instant createdAtUtc,
            String roleName) {
    }


    public boolean isOidcAuthMode() {
        return config.isOidcMode();
    }
    /**
     * Loads the user for a change and locks its row until the transaction ends. The lock is taken first and the
     * roles read by a second statement: a joined read that waited for the lock would return the roles of its own
     * older snapshot, and writing those back would undo a role change committed meanwhile.
     */
    public Optional<User> getById(UUID id) {
        if (jdbc.queryForList("SELECT id FROM users.users WHERE id = ? FOR UPDATE", UUID.class, id).isEmpty()) {
            return Optional.empty();
        }
        List<FlatUserRow> rows = queryFlat(
                "SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name "
                        + "FROM users.users u LEFT JOIN users.user_roles ur ON ur.user_id = u.id WHERE u.id = ?",
                id);
        return toDomainUser(rows);
    }
    public Optional<User> getByIdentityId(String identityId) {
        List<FlatUserRow> rows = queryFlat(
                "SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name "
                        + "FROM users.users u LEFT JOIN users.user_roles ur ON ur.user_id = u.id WHERE u.identity_id = ?",
                identityId);
        return toDomainUser(rows);
    }
    public Optional<User> getByEmail(String email) {
        List<FlatUserRow> rows = queryFlat(
                "SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name "
                        + "FROM users.users u LEFT JOIN users.user_roles ur ON ur.user_id = u.id WHERE u.email = ?",
                email);
        return toDomainUser(rows);
    }
    public boolean existsByEmail(String email) {
        Boolean exists = jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM users.users WHERE email = ?)",
                Boolean.class,
                email);
        return Boolean.TRUE.equals(exists);
    }
    public void insert(User user) {
        jdbc.update(
                "INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                user.id(),
                user.email(),
                user.firstName(),
                user.lastName(),
                user.passwordHash(),
                user.identityId(),
                user.isActive(),
                Timestamp.from(user.createdAtUtc()));
        for (Role role : user.roles()) {
            jdbc.update(
                    "INSERT INTO users.user_roles (user_id, role_name) VALUES (?, ?) ON CONFLICT DO NOTHING",
                    user.id(),
                    role.name());
        }
        outbox.persistDomainEvents(List.of(user));
    }
    public void update(User user) {
        jdbc.update(
                "UPDATE users.users SET email = ?, first_name = ?, last_name = ?, password_hash = ?, identity_id = ?, is_active = ? WHERE id = ?",
                user.email(),
                user.firstName(),
                user.lastName(),
                user.passwordHash(),
                user.identityId(),
                user.isActive(),
                user.id());
        jdbc.update("DELETE FROM users.user_roles WHERE user_id = ?", user.id());
        for (Role role : user.roles()) {
            jdbc.update(
                    "INSERT INTO users.user_roles (user_id, role_name) VALUES (?, ?) ON CONFLICT DO NOTHING",
                    user.id(),
                    role.name());
        }
        outbox.persistDomainEvents(List.of(user));
    }
    public Optional<UserRow> findUserById(UUID userId) {
        List<FlatUserRow> rows = queryFlat(
                "SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name "
                        + "FROM users.users u LEFT JOIN users.user_roles ur ON ur.user_id = u.id WHERE u.id = ?",
                userId);
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        FlatUserRow first = rows.get(0);
        List<String> roles = rows.stream()
                .map(FlatUserRow::roleName)
                .filter(r -> r != null && !r.isBlank())
                .distinct()
                .sorted()
                .toList();
        return Optional.of(new UserRow(
                first.id(), first.email(), first.firstName(), first.lastName(), first.active(), first.createdAtUtc(), roles));
    }
    public int countUsers() {
        Integer total = jdbc.queryForObject("SELECT COUNT(*)::int FROM users.users", Integer.class);
        return total == null ? 0 : total;
    }

    public List<UserRow> findUsersPage(int limit, long offset) {
        List<FlatUserRow> rows = queryFlat(
                "SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc, ur.role_name "
                        + "FROM (SELECT * FROM users.users ORDER BY created_at_utc DESC, id DESC LIMIT ? OFFSET ?) u "
                        + "LEFT JOIN users.user_roles ur ON ur.user_id = u.id ORDER BY u.created_at_utc DESC, u.id DESC",
                limit, offset);
        Map<UUID, List<FlatUserRow>> grouped = new LinkedHashMap<>();
        for (FlatUserRow r : rows) {
            grouped.computeIfAbsent(r.id(), k -> new ArrayList<>()).add(r);
        }
        List<UserRow> result = new ArrayList<>(grouped.size());
        for (List<FlatUserRow> group : grouped.values()) {
            FlatUserRow head = group.get(0);
            List<String> roles = group.stream()
                    .map(FlatUserRow::roleName)
                    .filter(rn -> rn != null && !rn.isBlank())
                    .distinct()
                    .sorted()
                    .toList();
            result.add(new UserRow(
                    head.id(), head.email(), head.firstName(), head.lastName(), head.active(), head.createdAtUtc(), roles));
        }
        return result;
    }
    public Optional<IPermissionService.PermissionsResponse> findActivePermissions(String identityId) {
        record PermRow(UUID userId, String code) {
        }
        List<PermRow> rows = jdbc.query(
                "SELECT DISTINCT u.id AS user_id, rp.permission_code "
                        + "FROM users.users u "
                        + "JOIN users.user_roles ur ON ur.user_id = u.id "
                        + "JOIN users.role_permissions rp ON rp.role_name = ur.role_name "
                        + "WHERE u.identity_id = ? AND u.is_active = TRUE",
                (rs, rowNum) -> new PermRow(rs.getObject("user_id", UUID.class), rs.getString("permission_code")),
                identityId);
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        Set<String> perms = new LinkedHashSet<>();
        for (PermRow r : rows) {
            perms.add(r.code());
        }
        return Optional.of(new IPermissionService.PermissionsResponse(rows.get(0).userId(), Set.copyOf(perms)));
    }

    private List<FlatUserRow> queryFlat(String sql, Object... args) {
        return jdbc.query(
                sql,
                (rs, rowNum) -> new FlatUserRow(
                        rs.getObject("id", UUID.class),
                        rs.getString("email"),
                        rs.getString("first_name"),
                        rs.getString("last_name"),
                        rs.getString("password_hash"),
                        rs.getString("identity_id"),
                        rs.getBoolean("is_active"),
                        rs.getTimestamp("created_at_utc").toInstant(),
                        rs.getString("role_name")),
                args);
    }

    private static Optional<User> toDomainUser(List<FlatUserRow> rows) {
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        FlatUserRow first = rows.get(0);
        List<Role> roles = rows.stream()
                .map(FlatUserRow::roleName)
                .filter(rn -> rn != null && !rn.isBlank())
                .distinct()
                .map(Role::fromName)
                .filter(r -> r != null)
                .toList();
        return Optional.of(User.rehydrate(
                first.id(),
                first.email(),
                first.firstName(),
                first.lastName(),
                first.passwordHash(),
                first.identityId(),
                first.active(),
                first.createdAtUtc(),
                roles));
    }
}
