from __future__ import annotations

from typing import Any
from uuid import UUID

from modular_monolith.common.database import ModuleDatabase
from modular_monolith.modules.users.database.schema import USERS_SCHEMA
from modular_monolith.modules.users.domain import Role, User

EMAIL_INDEX = "ix_users_email"
IDENTITY_ID_INDEX = "ix_users_identity_id"


class UsersDb(ModuleDatabase):
    """The users module database: its unit of work plus every query and write against the `users` schema."""

    def __init__(self, pool: Any) -> None:
        super().__init__(pool, "Users", USERS_SCHEMA, "UsersDbContext")

    _USER_SELECT_BY_ID = """
        SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc,
               ur.role_name
        FROM users.users u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        WHERE u.id = %s
    """

    # A separate statement: the select above outer-joins the roles, which a plain FOR UPDATE cannot lock.
    _USER_LOCK_BY_ID = "SELECT id FROM users.users WHERE id = %s FOR UPDATE"

    _USER_SELECT_BY_IDENTITY = """
        SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc,
               ur.role_name
        FROM users.users u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        WHERE u.identity_id = %s
    """

    _USER_SELECT_BY_EMAIL = """
        SELECT u.id, u.email, u.first_name, u.last_name, u.password_hash, u.identity_id, u.is_active, u.created_at_utc,
               ur.role_name
        FROM users.users u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        WHERE u.email = %s
    """

    _USER_EXISTS_BY_EMAIL = "SELECT 1 FROM users.users WHERE email = %s LIMIT 1"

    _USER_INSERT_USER = """
        INSERT INTO users.users
            (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
    """

    _USER_UPDATE_USER = """
        UPDATE users.users
        SET email = %s,
            first_name = %s,
            last_name = %s,
            password_hash = %s,
            identity_id = %s,
            is_active = %s
        WHERE id = %s
    """

    _USER_DELETE_ROLES = "DELETE FROM users.user_roles WHERE user_id = %s"

    _USER_INSERT_USER_ROLE = "INSERT INTO users.user_roles (user_id, role_name) VALUES (%s, %s)"

    def _rehydrate(self, rows: list[dict[str, Any]]) -> User | None:
        if not rows:
            return None
        head = rows[0]
        roles = [role for r in rows if r["role_name"] and (role := Role.from_name(str(r["role_name"]))) is not None]
        user = User(
            user_id=head["id"],
            email=head["email"],
            first_name=head["first_name"],
            last_name=head["last_name"],
            password_hash=head["password_hash"],
            identity_id=head["identity_id"],
            is_active=bool(head["is_active"]),
            created_at_utc=head["created_at_utc"],
            roles=roles,
        )
        scope = self.current_scope()
        if scope is not None:
            scope.track(user)
        return user

    async def get_user(self, user_id: UUID) -> User | None:
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._USER_SELECT_BY_ID, (user_id,))
            rows = await cur.fetchall()
        return self._rehydrate(list(rows))

    async def get_user_for_update(self, user_id: UUID) -> User | None:
        """The user under a row lock: a concurrent change of the same user waits for this transaction."""
        async with self.require_scope().conn.cursor() as cur:
            await cur.execute(self._USER_LOCK_BY_ID, (user_id,))
        return await self.get_user(user_id)

    # The three reads below also run with no transaction open, on a connection that goes back to the pool
    # as soon as they return: login and registration hash a password after them, which takes tens of
    # milliseconds of CPU, and must not hold a connection meanwhile.
    async def get_user_by_identity_id(self, identity_id: str) -> User | None:
        async with self.read_connection() as conn, conn.cursor() as cur:
            await cur.execute(self._USER_SELECT_BY_IDENTITY, (identity_id,))
            rows = await cur.fetchall()
        return self._rehydrate(list(rows))

    async def get_user_by_email(self, email: str) -> User | None:
        async with self.read_connection() as conn, conn.cursor() as cur:
            await cur.execute(self._USER_SELECT_BY_EMAIL, (email,))
            rows = await cur.fetchall()
        return self._rehydrate(list(rows))

    async def user_exists_by_email(self, email: str) -> bool:
        async with self.read_connection() as conn, conn.cursor() as cur:
            await cur.execute(self._USER_EXISTS_BY_EMAIL, (email,))
            return await cur.fetchone() is not None

    def insert_user(self, user: User) -> None:
        scope = self.require_scope()
        scope.track(user)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._USER_INSERT_USER,
                    (
                        user.id,
                        user.email,
                        user.first_name,
                        user.last_name,
                        user.password_hash,
                        user.identity_id,
                        user.is_active,
                        user.created_at_utc,
                    ),
                )
                for role in user.roles:
                    await cur.execute(self._USER_INSERT_USER_ROLE, (user.id, role.name))

        scope.stage(_op)

    def update_user(self, user: User) -> None:
        scope = self.require_scope()
        scope.track(user)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._USER_UPDATE_USER,
                    (
                        user.email,
                        user.first_name,
                        user.last_name,
                        user.password_hash,
                        user.identity_id,
                        user.is_active,
                        user.id,
                    ),
                )
                await cur.execute(self._USER_DELETE_ROLES, (user.id,))
                for role in user.roles:
                    await cur.execute(self._USER_INSERT_USER_ROLE, (user.id, role.name))

        scope.stage(_op)

    def replace_roles(self, user: User) -> None:
        """Writes only the user's roles: the profile columns stay as the user's own updates left them."""
        scope = self.require_scope()
        scope.track(user)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(self._USER_DELETE_ROLES, (user.id,))
                for role in user.roles:
                    await cur.execute(self._USER_INSERT_USER_ROLE, (user.id, role.name))

        scope.stage(_op)
