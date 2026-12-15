package io.modularmonolith.modules.inventory.domain.stock;

public enum StockMovementType {
    InitialStock,
    Restock,
    Adjustment,
    Reserved,
    Released,
    Dispatched
}
