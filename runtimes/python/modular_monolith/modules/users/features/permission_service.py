from __future__ import annotations

from collections.abc import Awaitable, Callable
from uuid import UUID

from modular_monolith.common.auth import ExternalIdentityInfo, InMemoryCacheService, PermissionsResponse
from modular_monolith.common.domain import Result
from modular_monolith.modules.users.features.get_user_permissions import GetUserPermissionsQueryHandler
from modular_monolith.modules.users.features.provision_external_user import ProvisionExternalUserCommand


class UsersPermissionService:
    CACHE_TTL_SECONDS = 60

    def __init__(
        self,
        permissions_query: GetUserPermissionsQueryHandler,
        provision: Callable[[ProvisionExternalUserCommand], Awaitable[Result[UUID]]],
        cache: InMemoryCacheService,
    ) -> None:
        self._permissions_query = permissions_query
        self._provision = provision
        self._cache = cache

    async def get_user_permissions(self, identity_id: str) -> Result[PermissionsResponse]:
        cache_key = f"auth:permissions:{identity_id}"
        cached = await self._cache.get(cache_key)
        if isinstance(cached, PermissionsResponse):
            return Result.success(cached)

        res = await self._permissions_query.handle(identity_id)
        if res.is_success:
            await self._cache.set(cache_key, res.value, self.CACHE_TTL_SECONDS)
        return res

    async def get_or_provision_external_user(
        self, external_identity: ExternalIdentityInfo
    ) -> Result[PermissionsResponse]:
        cache_key = f"auth:permissions:{external_identity.identity_id}"
        cached = await self._cache.get(cache_key)
        if isinstance(cached, PermissionsResponse):
            return Result.success(cached)

        existing = await self._permissions_query.handle(external_identity.identity_id)
        if existing.is_success:
            await self._cache.set(cache_key, existing.value, self.CACHE_TTL_SECONDS)
            return existing

        provisioned = await self._provision(
            ProvisionExternalUserCommand(
                identity_id=external_identity.identity_id,
                email=external_identity.email,
                first_name=external_identity.first_name,
                last_name=external_identity.last_name,
            )
        )
        if provisioned.is_failure:
            return Result.failure(provisioned.error)

        resolved = await self._permissions_query.handle(external_identity.identity_id)
        if resolved.is_success:
            await self._cache.set(cache_key, resolved.value, self.CACHE_TTL_SECONDS)
        return resolved
