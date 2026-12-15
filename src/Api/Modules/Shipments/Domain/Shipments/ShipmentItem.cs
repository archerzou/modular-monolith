using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Shipments.Domain.Shipments;

public sealed class ShipmentItem : Entity
{
    private ShipmentItem()
    {
        Sku = string.Empty;
        ProductName = string.Empty;
    }

    public Guid Id { get; private set; }

    public Guid ShipmentId { get; private set; }

    public Guid ProductId { get; private set; }

    public string Sku { get; private set; }

    public string ProductName { get; private set; }

    public int Quantity { get; private set; }

    internal static ShipmentItem Create(
        Guid shipmentId,
        Guid productId,
        string sku,
        string productName,
        int quantity) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            ShipmentId = shipmentId,
            ProductId = productId,
            Sku = sku,
            ProductName = productName,
            Quantity = quantity
        };
}
