from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.auth import PermissionsResponse
from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Error, Result


@dataclass(frozen=True)
class GetUserPermissionsQuery:
    identity_id: str


class GetUserPermissionsQueryHandler:
    _SQL = """
        SELECT DISTINCT
            u.id AS user_id,
            rp.permission_code AS permission
        FROM users.users u
        JOIN users.user_roles ur ON ur.user_id = u.id
        JOIN users.role_permissions rp ON rp.role_name = ur.role_name
        WHERE u.identity_id = %s AND u.is_active = TRUE
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, identity_id: str) -> Result[PermissionsResponse]:
        rows = await self._db.fetch_all(self._SQL, (identity_id,))
        if not rows:
            return Result.failure(
                Error.not_found(
                    "Users.PermissionsNotFound",
                    f"No active permissions found for identity '{identity_id}'.",
                )
            )
        user_id: UUID = rows[0]["user_id"]
        perms = frozenset(str(r["permission"]) for r in rows)
        return Result.success(PermissionsResponse(user_id=user_id, permissions=perms))
