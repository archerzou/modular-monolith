using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Orders.Domain.Orders;

public sealed class OrderItem : Entity
{
    private OrderItem()
    {
        Sku = string.Empty;
        ProductName = string.Empty;
    }

    public Guid Id { get; private set; }

    public Guid OrderId { get; private set; }

    public Guid ProductId { get; private set; }

    public string Sku { get; private set; }

    public string ProductName { get; private set; }

    public int Quantity { get; private set; }

    public decimal UnitPrice { get; private set; }

    public decimal LineTotal { get; private set; }

    internal static OrderItem Create(
        Guid orderId,
        Guid productId,
        string sku,
        string productName,
        int quantity,
        decimal unitPrice) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            OrderId = orderId,
            ProductId = productId,
            Sku = sku,
            ProductName = productName,
            Quantity = quantity,
            UnitPrice = unitPrice,
            LineTotal = decimal.Round(unitPrice * quantity, 2)
        };
}
