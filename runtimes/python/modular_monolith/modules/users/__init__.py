from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends

from modular_monolith.common.auth import Argon2idPasswordHasher, Hs512JwtProvider, InMemoryCacheService
from modular_monolith.common.config import AppSettings
from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock
from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor
from modular_monolith.common.web import FixedWindowRateLimiter
from modular_monolith.modules.users.database.migrations import apply_users_migrations
from modular_monolith.modules.users.database.users_db import UsersDb
from modular_monolith.modules.users.domain import (
    Role,
    UserErrors,
    UserProfileUpdatedDomainEvent,
    UserRegisteredDomainEvent,
)
from modular_monolith.modules.users.features.change_user_role import (
    ChangeUserRoleCommandHandler,
    register_change_user_role_endpoint,
)
from modular_monolith.modules.users.features.get_user import GetUserQueryHandler, register_get_current_user_endpoint
from modular_monolith.modules.users.features.get_user_permissions import GetUserPermissionsQueryHandler
from modular_monolith.modules.users.features.get_users import GetUsersQueryHandler, register_get_users_endpoint
from modular_monolith.modules.users.features.login_user import (
    LoginUserCommandHandler,
    register_login_user_endpoint,
)
from modular_monolith.modules.users.features.permission_service import UsersPermissionService
from modular_monolith.modules.users.features.provision_external_user import ProvisionExternalUserCommandHandler
from modular_monolith.modules.users.features.register_user import (
    RegisterUserCommand,
    RegisterUserCommandHandler,
    UserRegisteredDomainEventHandler,
    register_register_user_endpoint,
)
from modular_monolith.modules.users.features.update_user_profile import (
    UpdateUserProfileCommandHandler,
    UserProfileUpdatedDomainEventHandler,
    register_update_user_profile_endpoint,
)


@dataclass(frozen=True)
class UsersModule:
    router: APIRouter
    db: UsersDb
    outbox: OutboxProcessor
    permission_service: UsersPermissionService
    register_user: RegisterUserCommandHandler

    async def seed_user(self, command: RegisterUserCommand, role_name: str) -> Result[UUID]:
        """Seeder-only: registers an account with a named role. Not reachable over HTTP."""
        role = Role.from_name(role_name)
        if role is None:
            raise ValueError(f"Unknown role '{role_name}'.")
        return await self.register_user.handle_with_role(command, role)


def build_users_module(
    pool: Any,
    query_executor: PostgresQueryExecutor,
    event_bus: EventBus,
    cache: InMemoryCacheService,
    clock: Clock,
    settings: AppSettings,
    jwt_provider: Hs512JwtProvider,
    outbox_options: OutboxOptions,
    auth_rate_limit: FixedWindowRateLimiter,
) -> UsersModule:
    db = UsersDb(pool)
    hasher = Argon2idPasswordHasher()

    get_user_q = GetUserQueryHandler(query_executor)
    get_users_q = GetUsersQueryHandler(query_executor)
    get_perms_q = GetUserPermissionsQueryHandler(query_executor)

    register_h = RegisterUserCommandHandler(hasher, clock, db)
    provision_h = ProvisionExternalUserCommandHandler(clock, db)
    login_h = LoginUserCommandHandler(hasher, jwt_provider, get_perms_q, db)
    update_profile_h = UpdateUserProfileCommandHandler(db)
    change_role_h = ChangeUserRoleCommandHandler(cache, db)

    db.on(
        UserRegisteredDomainEvent,
        "UserRegisteredDomainEventHandler",
        UserRegisteredDomainEventHandler(get_user_q, event_bus).handle,
    )
    db.on(
        UserProfileUpdatedDomainEvent,
        "UserProfileUpdatedDomainEventHandler",
        UserProfileUpdatedDomainEventHandler(event_bus).handle,
    )

    router = APIRouter(tags=["Users"])
    limited = APIRouter(dependencies=[Depends(auth_rate_limit)])
    # Register, role change and provisioning open their own transaction and login needs none: registration and
    # login hash a password with no connection held, and the role change evicts the permission cache after commit.
    register_register_user_endpoint(
        limited, settings.is_oidc_mode, UserErrors.LOCAL_AUTH_DISABLED_REGISTER, register_h.handle
    )
    register_login_user_endpoint(limited, settings.is_oidc_mode, UserErrors.LOCAL_AUTH_DISABLED_LOGIN, login_h.handle)
    router.include_router(limited)
    register_get_current_user_endpoint(router, get_user_q.handle)
    register_get_users_endpoint(router, get_users_q.handle)
    register_update_user_profile_endpoint(router, db.transactional(update_profile_h.handle))
    register_change_user_role_endpoint(router, change_role_h.handle)

    return UsersModule(
        router=router,
        db=db,
        outbox=OutboxProcessor(db, outbox_options),
        permission_service=UsersPermissionService(get_perms_q, provision_h.handle, cache),
        register_user=register_h,
    )


__all__ = [
    "RegisterUserCommand",
    "UsersModule",
    "UsersPermissionService",
    "apply_users_migrations",
    "build_users_module",
]
