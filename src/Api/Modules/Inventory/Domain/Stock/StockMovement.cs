using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Inventory.Domain.Stock;

public sealed class StockMovement : Entity
{
    private StockMovement()
    {
        Sku = string.Empty;
        Reference = string.Empty;
    }

    public Guid Id { get; private set; }

    public Guid StockItemId { get; private set; }

    public Guid ProductId { get; private set; }

    public string Sku { get; private set; }

    public StockMovementType MovementType { get; private set; }

    public int QuantityDelta { get; private set; }

    public string Reference { get; private set; }

    public DateTime OccurredAtUtc { get; private set; }

    internal static StockMovement Create(
        Guid stockItemId,
        Guid productId,
        string sku,
        StockMovementType movementType,
        int quantityDelta,
        string reference,
        DateTime occurredAtUtc) =>
        new()
        {
            Id = Guid.CreateVersion7(),
            StockItemId = stockItemId,
            ProductId = productId,
            Sku = sku,
            MovementType = movementType,
            QuantityDelta = quantityDelta,
            Reference = reference,
            OccurredAtUtc = occurredAtUtc
        };
}
