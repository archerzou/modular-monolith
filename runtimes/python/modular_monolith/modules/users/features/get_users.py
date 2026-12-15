from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import PagedList, normalize_paging
from modular_monolith.common.web import problem_response, require_permission
from modular_monolith.modules.users.features.get_user import UserResponse, serialize_user
from modular_monolith.modules.users.features.permissions import USERS_MODIFY


@dataclass(frozen=True)
class GetUsersQuery:
    page: int | None = None
    page_size: int | None = None


class GetUsersQueryHandler:
    _SQL = """
        SELECT
            u.id,
            u.email,
            u.first_name,
            u.last_name,
            u.is_active,
            u.created_at_utc,
            ur.role_name
        FROM (
            SELECT id, email, first_name, last_name, is_active, created_at_utc
            FROM users.users
            ORDER BY created_at_utc DESC, id DESC
            LIMIT %s OFFSET %s
        ) u
        LEFT JOIN users.user_roles ur ON ur.user_id = u.id
        ORDER BY u.created_at_utc DESC, u.id DESC
    """
    _COUNT_SQL = "SELECT COUNT(*)::int AS total FROM users.users"

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, query: GetUsersQuery) -> Result[PagedList[UserResponse]]:
        page, page_size, offset = normalize_paging(query.page, query.page_size)
        total, rows = await self._db.fetch_page((self._COUNT_SQL, ()), (self._SQL, (page_size, offset)))
        ordered_ids: list[UUID] = []
        grouped: dict[UUID, list[dict[str, object]]] = {}
        for row in rows:
            uid: UUID = row["id"]
            if uid not in grouped:
                ordered_ids.append(uid)
                grouped[uid] = []
            grouped[uid].append(row)

        result: list[UserResponse] = []
        for uid in ordered_ids:
            group = grouped[uid]
            head = group[0]
            roles = sorted({str(r["role_name"]) for r in group if r["role_name"]})
            result.append(
                UserResponse(
                    id=uid,
                    email=str(head["email"]),
                    first_name=str(head["first_name"]),
                    last_name=str(head["last_name"]),
                    is_active=bool(head["is_active"]),
                    created_at_utc=head["created_at_utc"],  # type: ignore[arg-type]
                    roles=roles,
                )
            )
        return Result.success(PagedList(items=result, page=page, page_size=page_size, total_count=total))


def register_get_users_endpoint(
    router: APIRouter, handler: Callable[[GetUsersQuery], Awaitable[Result[PagedList[UserResponse]]]]
) -> None:
    @router.get("/api/users")
    async def get_users(
        page: int | None = None,
        pageSize: int | None = None,
        _auth: AuthContext = Depends(require_permission(USERS_MODIFY)),
    ) -> Response:
        res = await handler(GetUsersQuery(page=page, page_size=pageSize))
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=res.value.to_json(serialize_user))
