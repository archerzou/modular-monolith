using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Orders.Domain.Orders;

public static class OrderErrors
{
    public static Error NotFound(Guid orderId) =>
        Error.NotFound("Orders.NotFound", $"Order '{orderId}' was not found.");

    public static Error CustomerNotFound(Guid customerId) =>
        Error.NotFound("Orders.CustomerNotFound", $"Customer '{customerId}' has not been registered in Orders.");

    public static Error ProductUnavailable(Guid productId) =>
        Error.Problem("Orders.ProductUnavailable", $"Product '{productId}' is not active in the catalog.");

    public static readonly Error EmptyOrder =
        Error.Problem("Orders.EmptyItems", "An order must contain at least one line item.");

    public static readonly Error MixedCurrenciesNotSupported =
        Error.Problem("Orders.MixedCurrencies", "All items in an order must share the same currency.");

    public static readonly Error FulfilmentStarted =
        Error.Conflict("Orders.FulfilmentStarted", "The warehouse has started picking this order, so it can no longer be cancelled.");

    public static Error CannotCancelInStatus(OrderStatus status) =>
        Error.Conflict("Orders.CannotCancel", $"Order in status '{status}' cannot be cancelled.");
}
