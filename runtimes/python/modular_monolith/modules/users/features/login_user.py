from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict

from modular_monolith.common.auth import Argon2idPasswordHasher, Hs512JwtProvider
from modular_monolith.common.domain import Error, Result
from modular_monolith.common.kernel import Validator
from modular_monolith.common.web import RequestModel, problem_response
from modular_monolith.modules.users.database.users_db import UsersDb
from modular_monolith.modules.users.domain import UserErrors
from modular_monolith.modules.users.features.get_user_permissions import GetUserPermissionsQueryHandler


@dataclass(frozen=True)
class LoginUserCommand:
    email: str
    password: str


@dataclass(frozen=True)
class AuthTokenResponse:
    access_token: str
    user_id: UUID
    email: str
    first_name: str
    last_name: str
    roles: list[str]
    permissions: list[str]


_DUMMY_ARGON2ID_HASH = (
    "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"
)


class LoginUserCommandHandler:
    def __init__(
        self,
        password_hasher: Argon2idPasswordHasher,
        jwt_provider: Hs512JwtProvider,
        permissions_query: GetUserPermissionsQueryHandler,
        db: UsersDb,
    ) -> None:
        self._hasher = password_hasher
        self._jwt = jwt_provider
        self._permissions_query = permissions_query
        self._db = db

    async def handle(self, command: LoginUserCommand) -> Result[AuthTokenResponse]:
        err = (
            Validator()
            .not_empty("Email", command.email)
            .email("Email", command.email)
            .not_empty("Password", command.password)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        normalized_email = command.email.strip().lower()
        # The read returns its connection to the pool before Argon2id spends tens of milliseconds of CPU.
        user = await self._db.get_user_by_email(normalized_email)
        if user is None or not user.password_hash:
            await asyncio.to_thread(self._hasher.verify_password, command.password, _DUMMY_ARGON2ID_HASH)
            return Result.failure(UserErrors.INVALID_CREDENTIALS)

        if not await asyncio.to_thread(self._hasher.verify_password, command.password, user.password_hash):
            return Result.failure(UserErrors.INVALID_CREDENTIALS)

        if not user.is_active:
            return Result.failure(UserErrors.DEACTIVATED)

        roles = sorted(r.name for r in user.roles)
        token = self._jwt.create_token(user.id, user.identity_id, user.email, roles)
        perms_res = await self._permissions_query.handle(user.identity_id)
        permissions = sorted(perms_res.value.permissions) if perms_res.is_success else []

        return Result.success(
            AuthTokenResponse(
                access_token=token,
                user_id=user.id,
                email=user.email,
                first_name=user.first_name,
                last_name=user.last_name,
                roles=roles,
                permissions=permissions,
            )
        )


class LoginUserRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    email: str = ""
    password: str = ""


def register_login_user_endpoint(
    router: APIRouter,
    is_oidc_mode: bool,
    local_login_disabled_error: Error,
    handler: Callable[[LoginUserCommand], Awaitable[Result[AuthTokenResponse]]],
) -> None:
    @router.post("/api/users/login")
    async def login_user(body: LoginUserRequest) -> Response:
        if is_oidc_mode:
            return problem_response(local_login_disabled_error)

        res = await handler(LoginUserCommand(email=body.email, password=body.password))
        if res.is_failure:
            return problem_response(res.error)
        tok = res.value
        return JSONResponse(
            status_code=200,
            content={
                "accessToken": tok.access_token,
                "userId": str(tok.user_id),
                "email": tok.email,
                "firstName": tok.first_name,
                "lastName": tok.last_name,
                "roles": tok.roles,
                "permissions": tok.permissions,
            },
        )
