from __future__ import annotations

from uuid import UUID

from modular_monolith.common.domain import Error
from modular_monolith.modules.shipments.domain.shipments.shipment_status import ShipmentStatus


class ShipmentErrors:
    @staticmethod
    def not_found(shipment_id: UUID) -> Error:
        return Error.not_found("Shipments.NotFound", f"Shipment '{shipment_id}' was not found.")

    @staticmethod
    def invalid_transition(current: ShipmentStatus, action: str) -> Error:
        return Error.conflict(
            "Shipments.InvalidTransition",
            f"Cannot perform '{action}' when shipment is in status '{current}'.",
        )

    @staticmethod
    def changed_concurrently(shipment_id: UUID) -> Error:
        return Error.conflict(
            "Shipments.ChangedConcurrently",
            f"Shipment '{shipment_id}' was changed by another request. Reload it and try again.",
        )
