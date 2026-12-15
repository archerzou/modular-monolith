using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Stock;

public static class InventoryErrors
{
    public static Error StockItemNotFound(Guid productId) =>
        Error.NotFound("Inventory.StockItemNotFound", $"Stock item for product '{productId}' was not found.");

    public static Error ReservationNotFound(Guid orderId) =>
        Error.NotFound("Inventory.ReservationNotFound", $"Stock reservation for order '{orderId}' was not found.");

    public static readonly Error InvalidQuantity =
        Error.Problem("Inventory.InvalidQuantity", "Stock quantity must be positive.");

    public static readonly Error DiscontinuedRestockForbidden =
        Error.Problem("Inventory.DiscontinuedProduct", "Cannot restock a discontinued product.");

    public static Error InsufficientStock(string sku, int requested, int available) =>
        Error.Conflict(
            "Inventory.InsufficientStock",
            $"Insufficient available stock for SKU '{sku}': requested {requested}, available {available}.");

    public static readonly Error StockCapacityExceeded =
        Error.Conflict("Inventory.StockCapacityExceeded", "Stock on hand would exceed its capacity.");

    public static readonly Error NegativeOnHandResult =
        Error.Problem("Inventory.NegativeOnHand", "Stock adjustment cannot reduce available stock below zero.");
}
