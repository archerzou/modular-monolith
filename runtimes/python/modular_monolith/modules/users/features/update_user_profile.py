from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Validator
from modular_monolith.common.web import RequestModel, no_content_response, problem_response, require_permission
from modular_monolith.modules.users.contracts import UserProfileUpdatedIntegrationEvent
from modular_monolith.modules.users.database.users_db import UsersDb
from modular_monolith.modules.users.domain import UserErrors, UserProfileUpdatedDomainEvent
from modular_monolith.modules.users.features.permissions import USERS_READ


@dataclass(frozen=True)
class UpdateUserProfileCommand:
    user_id: UUID
    first_name: str
    last_name: str


class UpdateUserProfileCommandHandler:
    def __init__(self, db: UsersDb) -> None:
        self._db = db

    async def handle(self, command: UpdateUserProfileCommand) -> Result[None]:
        err = (
            Validator()
            .not_empty_uuid("UserId", command.user_id)
            .not_empty("FirstName", command.first_name)
            .max_length("FirstName", command.first_name, 100)
            .not_empty("LastName", command.last_name)
            .max_length("LastName", command.last_name, 100)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        user = await self._db.get_user_for_update(command.user_id)
        if user is None:
            return Result.failure(UserErrors.not_found(command.user_id))

        # The profile-updated event takes its timestamp here, under the row lock, so two updates of one user
        # are stamped in the order they commit. Consumers keep the profile with the newest timestamp.
        res = user.update_profile(command.first_name, command.last_name)
        if res.is_failure:
            return res

        self._db.update_user(user)
        await self._db.save_changes()
        return Result.success()


class UserProfileUpdatedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, domain_event: UserProfileUpdatedDomainEvent) -> None:
        await self._event_bus.publish(
            UserProfileUpdatedIntegrationEvent(
                id=domain_event.id,
                occurred_on_utc=domain_event.occurred_on_utc,
                user_id=domain_event.user_id,
                email=domain_event.email,
                first_name=domain_event.first_name,
                last_name=domain_event.last_name,
            )
        )


class UpdateProfileRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    firstName: str = ""
    lastName: str = ""


def register_update_user_profile_endpoint(
    router: APIRouter, handler: Callable[[UpdateUserProfileCommand], Awaitable[Result[None]]]
) -> None:
    @router.put("/api/users/me/profile", status_code=204)
    async def update_my_profile(
        body: UpdateProfileRequest,
        auth: AuthContext = Depends(require_permission(USERS_READ)),
    ) -> Response:
        res = await handler(
            UpdateUserProfileCommand(
                user_id=auth.user_id,
                first_name=body.firstName,
                last_name=body.lastName,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
