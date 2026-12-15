from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Response

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import no_content_response, problem_response, require_permission
from modular_monolith.modules.shipments.database.shipments_db import ShipmentsDb
from modular_monolith.modules.shipments.features.permissions import SHIPMENTS_MANAGE


@dataclass(frozen=True)
class MarkShipmentPackedCommand:
    shipment_id: UUID


class MarkShipmentPackedCommandHandler:
    def __init__(self, clock: Clock, db: ShipmentsDb) -> None:
        self._clock = clock
        self._db = db

    async def handle(self, shipment_id: UUID) -> Result[None]:
        err = Validator().not_empty_uuid("ShipmentId", shipment_id).build_error()
        if err is not None:
            return Result.failure(err)

        return await self._db.change(shipment_id, lambda shipment: shipment.mark_packed(self._clock()))


def register_mark_shipment_packed_endpoint(
    router: APIRouter, handler: Callable[[UUID], Awaitable[Result[None]]]
) -> None:
    @router.post("/api/shipments/{shipment_id}/pack", status_code=204)
    async def mark_packed(
        shipment_id: UUID,
        _auth: AuthContext = Depends(require_permission(SHIPMENTS_MANAGE)),
    ) -> Response:
        res = await handler(shipment_id)
        if res.is_failure:
            return problem_response(res.error)
        return no_content_response()
