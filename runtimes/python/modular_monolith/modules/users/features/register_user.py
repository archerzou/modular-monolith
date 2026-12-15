from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict

from modular_monolith.common.auth import Argon2idPasswordHasher
from modular_monolith.common.database import is_unique_violation
from modular_monolith.common.domain import Error, Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import AppException, Clock, Validator
from modular_monolith.common.web import RequestModel, problem_response
from modular_monolith.modules.users.contracts import UserRegisteredIntegrationEvent
from modular_monolith.modules.users.database.users_db import EMAIL_INDEX, UsersDb
from modular_monolith.modules.users.domain import Role, User, UserErrors, UserRegisteredDomainEvent
from modular_monolith.modules.users.features.get_user import GetUserQueryHandler


@dataclass(frozen=True)
class RegisterUserCommand:
    email: str
    password: str
    first_name: str
    last_name: str


class RegisterUserCommandHandler:
    def __init__(self, password_hasher: Argon2idPasswordHasher, clock: Clock, db: UsersDb) -> None:
        self._hasher = password_hasher
        self._clock = clock
        self._db = db

    async def handle(self, command: RegisterUserCommand) -> Result[UUID]:
        """Public self-registration: always a Customer."""
        return await self.handle_with_role(command, Role.CUSTOMER)

    async def handle_with_role(self, command: RegisterUserCommand, target_role: Role) -> Result[UUID]:
        """Registers an account with the given role. Only the demo seeder calls this; it is not mapped to HTTP."""
        err = (
            Validator()
            .not_empty("Email", command.email)
            .email("Email", command.email)
            .max_length("Email", command.email, 256)
            .not_empty("Password", command.password)
            .min_length("Password", command.password, 8)
            .max_length("Password", command.password, 128)
            .not_empty("FirstName", command.first_name)
            .max_length("FirstName", command.first_name, 100)
            .not_empty("LastName", command.last_name)
            .max_length("LastName", command.last_name, 100)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        normalized_email = command.email.strip().lower()
        if await self._db.user_exists_by_email(normalized_email):
            return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE)

        # Argon2id takes tens of milliseconds of CPU: no connection is held until the insert.
        pw_hash = await asyncio.to_thread(self._hasher.hash_password, command.password)
        created = User.create(
            email=normalized_email,
            first_name=command.first_name,
            last_name=command.last_name,
            password_hash=pw_hash,
            initial_role=target_role,
            created_at_utc=self._clock(),
        )
        if created.is_failure:
            return Result.failure(created.error)

        try:
            async with self._db.transaction_scope():
                self._db.insert_user(created.value)
                await self._db.save_changes()
        except Exception as exc:
            if not is_unique_violation(exc, EMAIL_INDEX):
                raise
            # A concurrent registration took the email between the check above and this insert.
            return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE)
        return Result.success(created.value.id)


class UserRegisteredDomainEventHandler:
    def __init__(self, get_user: GetUserQueryHandler, event_bus: EventBus) -> None:
        self._get_user = get_user
        self._event_bus = event_bus

    async def handle(self, domain_event: UserRegisteredDomainEvent) -> None:
        res = await self._get_user.handle(domain_event.user_id)
        if res.is_failure:
            raise AppException("GetUserQuery", res.error)
        u = res.value
        await self._event_bus.publish(
            UserRegisteredIntegrationEvent(
                id=domain_event.id,
                occurred_on_utc=domain_event.occurred_on_utc,
                user_id=u.id,
                email=u.email,
                first_name=u.first_name,
                last_name=u.last_name,
            )
        )


class RegisterUserRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    email: str = ""
    password: str = ""
    firstName: str = ""
    lastName: str = ""


def register_register_user_endpoint(
    router: APIRouter,
    is_oidc_mode: bool,
    local_register_disabled_error: Error,
    handler: Callable[[RegisterUserCommand], Awaitable[Result[UUID]]],
) -> None:
    @router.post("/api/users/register", status_code=201)
    async def register_user(body: RegisterUserRequest) -> Response:
        if is_oidc_mode:
            return problem_response(local_register_disabled_error)

        res = await handler(
            RegisterUserCommand(
                email=body.email,
                password=body.password,
                first_name=body.firstName,
                last_name=body.lastName,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(
            status_code=201,
            content={"userId": str(res.value)},
            headers={"Location": f"/api/users/{res.value}"},
        )
