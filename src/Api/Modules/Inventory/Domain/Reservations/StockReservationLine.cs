using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Reservations;

public sealed class StockReservationLine : Entity
{
    private StockReservationLine()
    {
        Sku = string.Empty;
        ProductName = string.Empty;
    }

    public Guid Id { get; private set; }

    public Guid StockReservationId { get; private set; }

    public Guid ProductId { get; private set; }

    public string Sku { get; private set; }

    public string ProductName { get; private set; }

    public int Quantity { get; private set; }

    internal static StockReservationLine Create(
        Guid reservationId,
        Guid productId,
        string sku,
        string productName,
        int quantity) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            StockReservationId = reservationId,
            ProductId = productId,
            Sku = sku,
            ProductName = productName,
            Quantity = quantity
        };
}
