from __future__ import annotations

from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity, Error, Result, new_uuid
from modular_monolith.modules.users.domain.users.role import Role
from modular_monolith.modules.users.domain.users.user_profile_updated_domain_event import UserProfileUpdatedDomainEvent
from modular_monolith.modules.users.domain.users.user_registered_domain_event import UserRegisteredDomainEvent


class User(Entity):
    def __init__(
        self,
        user_id: UUID,
        email: str,
        first_name: str,
        last_name: str,
        password_hash: str | None,
        identity_id: str,
        is_active: bool,
        created_at_utc: datetime,
        roles: list[Role],
    ) -> None:
        super().__init__()
        self.id = user_id
        self.email = email
        self.first_name = first_name
        self.last_name = last_name
        self.password_hash = password_hash
        self.identity_id = identity_id
        self.is_active = is_active
        self.created_at_utc = created_at_utc
        self._roles: list[Role] = list(roles)

    @property
    def roles(self) -> tuple[Role, ...]:
        return tuple(self._roles)

    @staticmethod
    def create(
        email: str,
        first_name: str,
        last_name: str,
        password_hash: str,
        initial_role: Role,
        created_at_utc: datetime,
    ) -> Result[User]:
        if not email or not email.strip():
            return Result.failure(Error.problem("Users.InvalidEmail", "Email is required."))
        uid = new_uuid()
        user = User(
            user_id=uid,
            email=email.strip().lower(),
            first_name=first_name.strip(),
            last_name=last_name.strip(),
            password_hash=password_hash,
            identity_id=str(uid),
            is_active=True,
            created_at_utc=created_at_utc,
            roles=[initial_role],
        )
        user._raise(UserRegisteredDomainEvent(user_id=uid))
        return Result.success(user)

    @staticmethod
    def create_from_external_identity(
        identity_id: str,
        email: str,
        first_name: str,
        last_name: str,
        initial_role: Role,
        created_at_utc: datetime,
    ) -> Result[User]:
        if not identity_id or not identity_id.strip():
            return Result.failure(Error.problem("Users.InvalidIdentityId", "External identity subject is required."))
        if not email or not email.strip():
            return Result.failure(Error.problem("Users.InvalidEmail", "Email is required."))
        uid = new_uuid()
        user = User(
            user_id=uid,
            email=email.strip().lower(),
            first_name=first_name.strip(),
            last_name=last_name.strip(),
            password_hash=None,
            identity_id=identity_id.strip(),
            is_active=True,
            created_at_utc=created_at_utc,
            roles=[initial_role],
        )
        user._raise(UserRegisteredDomainEvent(user_id=uid))
        return Result.success(user)

    def link_external_identity(self, identity_id: str) -> None:
        if identity_id and identity_id.strip():
            self.identity_id = identity_id.strip()

    def update_profile(self, first_name: str, last_name: str) -> Result[None]:
        trimmed_first = first_name.strip()
        trimmed_last = last_name.strip()
        if self.first_name == trimmed_first and self.last_name == trimmed_last:
            return Result.success()
        self.first_name = trimmed_first
        self.last_name = trimmed_last
        self._raise(
            UserProfileUpdatedDomainEvent(
                user_id=self.id,
                email=self.email,
                first_name=self.first_name,
                last_name=self.last_name,
            )
        )
        return Result.success()

    def set_single_role(self, role: Role) -> None:
        self._roles.clear()
        self._roles.append(role)
