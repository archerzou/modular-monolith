namespace ModularMonolith.Modules.Inventory.Domain.PurchaseOrders;

public sealed record PurchaseOrderReceipt(Guid PurchaseOrderId, string ReceiptReference, int Quantity);
