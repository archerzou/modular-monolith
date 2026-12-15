from __future__ import annotations

from modular_monolith.common.kernel import AppException
from modular_monolith.modules.orders.features.upsert_customer import (
    UpsertCustomerCommand,
    UpsertCustomerCommandHandler,
)
from modular_monolith.modules.users.contracts import UserProfileUpdatedIntegrationEvent


class UserProfileUpdatedIntegrationEventHandler:
    def __init__(self, handler: UpsertCustomerCommandHandler) -> None:
        self._handler = handler

    async def handle(self, ev: UserProfileUpdatedIntegrationEvent) -> None:
        res = await self._handler.handle(
            UpsertCustomerCommand(
                customer_id=ev.user_id,
                email=ev.email,
                first_name=ev.first_name,
                last_name=ev.last_name,
                profile_updated_at_utc=ev.occurred_on_utc,
            )
        )
        if res.is_failure:
            raise AppException("UpsertCustomerCommand", res.error)
