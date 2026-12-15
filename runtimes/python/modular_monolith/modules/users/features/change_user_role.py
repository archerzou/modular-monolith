from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, ConfigDict

from modular_monolith.common.auth import AuthContext, InMemoryCacheService
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import Validator
from modular_monolith.common.web import no_content_response, problem_response, require_permission
from modular_monolith.modules.users.database.users_db import UsersDb
from modular_monolith.modules.users.domain import Role, UserErrors
from modular_monolith.modules.users.features.permissions import USERS_MODIFY


@dataclass(frozen=True)
class ChangeUserRoleCommand:
    user_id: UUID
    role_name: str


class ChangeUserRoleCommandHandler:
    def __init__(self, cache: InMemoryCacheService, db: UsersDb) -> None:
        self._cache = cache
        self._db = db

    async def handle(self, command: ChangeUserRoleCommand) -> Result[None]:
        err = (
            Validator()
            .not_empty_uuid("UserId", command.user_id)
            .not_empty("RoleName", command.role_name)
            .max_length("RoleName", command.role_name, 50)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        role = Role.from_name(command.role_name.strip())
        if role is None:
            return Result.failure(UserErrors.invalid_role(command.role_name))

        async with self._db.transaction_scope():
            user = await self._db.get_user_for_update(command.user_id)
            if user is None:
                return Result.failure(UserErrors.not_found(command.user_id))

            user.set_single_role(role)
            self._db.replace_roles(user)
            await self._db.save_changes()

        # Evicted once the new role is committed: a request in between would otherwise cache the old one again.
        await self._cache.remove(f"auth:permissions:{user.identity_id}")
        return Result.success()


class ChangeRoleRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    roleName: str = ""


def register_change_user_role_endpoint(
    router: APIRouter, handler: Callable[[ChangeUserRoleCommand], Awaitable[Result[None]]]
) -> None:
    @router.put("/api/users/{user_id}/role", status_code=204)
    async def change_user_role(
        user_id: UUID,
        body: ChangeRoleRequest,
        _auth: AuthContext = Depends(require_permission(USERS_MODIFY)),
    ) -> Response:
        res = await handler(ChangeUserRoleCommand(user_id=user_id, role_name=body.roleName))
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
