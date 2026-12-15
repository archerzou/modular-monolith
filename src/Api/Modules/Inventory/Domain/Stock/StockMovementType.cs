namespace ModularMonolith.Modules.Inventory.Domain.Stock;

public enum StockMovementType
{
    InitialStock = 0,
    Restock = 1,
    Adjustment = 2,
    Reserved = 3,
    Released = 4,
    Dispatched = 5
}
