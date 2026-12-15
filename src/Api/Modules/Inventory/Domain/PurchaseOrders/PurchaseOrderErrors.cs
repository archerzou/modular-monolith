using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;

public static class PurchaseOrderErrors
{
    public static readonly Error NotFound = Error.NotFound("Inventory.PurchaseOrderNotFound", "Purchase order was not found.");
    public static readonly Error Discontinued = Error.Conflict("Inventory.ProductDiscontinued", "This product is discontinued.");
    public static readonly Error Closed = Error.Conflict("Inventory.PurchaseOrderClosed", "The purchase order is closed.");
    public static readonly Error OverReceipt = Error.Conflict("Inventory.OverReceipt", "Quantity exceeds the outstanding balance.");
    public static readonly Error DuplicateReference = Error.Conflict("Inventory.ReceiptConflict", "This receipt reference was used for a different quantity.");
    public static readonly Error InvalidOrder = Error.Problem("Inventory.InvalidPurchaseOrder", "A supplier and a valid order quantity are required.");
    public static readonly Error InvalidReceipt = Error.Problem("Inventory.InvalidReceipt", "A receipt reference and a valid quantity are required.");
    public static readonly Error StockCapacityExceeded = Error.Conflict("Inventory.StockCapacityExceeded", "Receipt would exceed stock capacity.");
}
