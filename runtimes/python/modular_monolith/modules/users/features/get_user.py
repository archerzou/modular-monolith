from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.web import format_utc, problem_response, require_permission
from modular_monolith.modules.users.domain import UserErrors
from modular_monolith.modules.users.features.permissions import USERS_READ


@dataclass(frozen=True)
class GetUserQuery:
    user_id: UUID


@dataclass(frozen=True)
class UserResponse:
    id: UUID
    email: str
    first_name: str
    last_name: str
    is_active: bool
    created_at_utc: datetime
    roles: list[str]


class GetUserQueryHandler:
    _SQL = """
        SELECT
            u.id,
            u.email,
            u.first_name,
            u.last_name,
            u.is_active,
            u.created_at_utc,
            ur.role_name
        FROM users.users u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        WHERE u.id = %s
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, user_id: UUID) -> Result[UserResponse]:
        rows = await self._db.fetch_all(self._SQL, (user_id,))
        if not rows:
            return Result.failure(UserErrors.not_found(user_id))
        head = rows[0]
        roles = sorted({str(r["role_name"]) for r in rows if r["role_name"]})
        return Result.success(
            UserResponse(
                id=head["id"],
                email=head["email"],
                first_name=head["first_name"],
                last_name=head["last_name"],
                is_active=bool(head["is_active"]),
                created_at_utc=head["created_at_utc"],
                roles=roles,
            )
        )


def register_get_current_user_endpoint(
    router: APIRouter, handler: Callable[[UUID], Awaitable[Result[UserResponse]]]
) -> None:
    @router.get("/api/users/me")
    async def get_current_user(auth: AuthContext = Depends(require_permission(USERS_READ))) -> Response:
        res = await handler(auth.user_id)
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=serialize_user(res.value))


def serialize_user(user: UserResponse) -> dict[str, Any]:
    return {
        "id": str(user.id),
        "email": user.email,
        "firstName": user.first_name,
        "lastName": user.last_name,
        "isActive": user.is_active,
        "createdAtUtc": format_utc(user.created_at_utc),
        "roles": user.roles,
    }
