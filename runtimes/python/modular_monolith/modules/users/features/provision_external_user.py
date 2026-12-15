from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.database import is_unique_violation
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.modules.users.database.users_db import EMAIL_INDEX, IDENTITY_ID_INDEX, UsersDb
from modular_monolith.modules.users.domain import Role, User, UserErrors


@dataclass(frozen=True)
class ProvisionExternalUserCommand:
    identity_id: str
    email: str
    first_name: str
    last_name: str


class ProvisionExternalUserCommandHandler:
    def __init__(self, clock: Clock, db: UsersDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, command: ProvisionExternalUserCommand) -> Result[UUID]:
        err = (
            Validator()
            .not_empty("IdentityId", command.identity_id)
            .max_length("IdentityId", command.identity_id, 128)
            .not_empty("Email", command.email)
            .max_length("Email", command.email, 256)
            .not_empty("FirstName", command.first_name)
            .max_length("FirstName", command.first_name, 100)
            .not_empty("LastName", command.last_name)
            .max_length("LastName", command.last_name, 100)
            .build_error()
        )
        if err is not None:
            return Result.failure(err)

        by_identity = await self._db.get_user_by_identity_id(command.identity_id.strip())
        if by_identity is not None:
            return Result.success(by_identity.id)

        normalized_email = command.email.strip().lower()
        by_email = await self._db.get_user_by_email(normalized_email)
        if by_email is not None:
            return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE)

        created = User.create_from_external_identity(
            identity_id=command.identity_id,
            email=normalized_email,
            first_name=command.first_name,
            last_name=command.last_name,
            initial_role=Role.CUSTOMER,
            created_at_utc=self._clock(),
        )
        if created.is_failure:
            return Result.failure(created.error)

        try:
            async with self._db.transaction_scope():
                self._db.insert_user(created.value)
                await self._db.save_changes()
        except Exception as exc:
            if not (is_unique_violation(exc, IDENTITY_ID_INDEX) or is_unique_violation(exc, EMAIL_INDEX)):
                raise
            # The same identity signed in twice at once and the other request provisioned it first.
            provisioned = await self._db.get_user_by_identity_id(command.identity_id.strip())
            if provisioned is not None:
                return Result.success(provisioned.id)
            if is_unique_violation(exc, EMAIL_INDEX):
                return Result.failure(UserErrors.EMAIL_ALREADY_IN_USE)
            raise
        return Result.success(created.value.id)
