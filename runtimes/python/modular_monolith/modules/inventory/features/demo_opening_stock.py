from __future__ import annotations

from dataclasses import dataclass

# Opening stock for the demo catalog. Inventory owns stock levels and reorder thresholds, so the demo seed
# says here, by SKU, what the warehouse holds when each demo product is first provisioned. Every other
# product starts empty and is stocked through restocks and supplier purchase orders.


@dataclass(frozen=True)
class OpeningLevel:
    quantity: int
    reorder_threshold: int


_EMPTY = OpeningLevel(0, 0)

_DEMO_LEVELS: dict[str, OpeningLevel] = {
    "SRV-BLADE-X2": OpeningLevel(18, 5),
    "GPU-MOD-H200": OpeningLevel(2, 3),
    "SW-TOR-400G": OpeningLevel(12, 4),
    "OPT-QSFP-DD": OpeningLevel(60, 15),
    "EDG-GW-PRO": OpeningLevel(24, 6),
    "EDG-NPU-MINI": OpeningLevel(15, 5),
}


class DemoOpeningStock:
    def __init__(self) -> None:
        self._enabled = False

    def enable(self) -> None:
        """Turns on the demo opening stock; the host calls it only when it seeds demo data."""
        self._enabled = True

    def level_for(self, sku: str) -> OpeningLevel:
        """The opening quantity and reorder threshold for a SKU, or zeros."""
        if not self._enabled:
            return _EMPTY
        return _DEMO_LEVELS.get(sku.strip().upper(), _EMPTY)
