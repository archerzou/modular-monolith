using System.Security.Claims;
using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Orders.Contracts;
using ModularMonolith.Modules.Orders.Database;
using ModularMonolith.Modules.Orders.Domain.Orders;

namespace ModularMonolith.Modules.Orders.Features.Orders;

public sealed record CancelOrderCommand(Guid OrderId, string Reason, Guid? CustomerId = null);

internal sealed class CancelOrderCommandHandler(
    TimeProvider timeProvider,
    IValidator<CancelOrderCommand> validator,
    OrdersDb db)
{
    public async Task<Result> Handle(CancelOrderCommand command, CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.CancelAsync(
            command.OrderId,
            command.CustomerId,
            command.Reason,
            timeProvider.GetUtcNow().UtcDateTime,
            cancellationToken);
    }
}

internal sealed class CancelOrderCommandValidator : AbstractValidator<CancelOrderCommand>
{
    public CancelOrderCommandValidator()
    {
        RuleFor(c => c.OrderId).NotEmpty();
        RuleFor(c => c.Reason).MaximumLength(500);
    }
}

internal static class CancelOrderEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/orders/{id:guid}/cancel", async (
            ClaimsPrincipal claims,
            Guid id,
            Request? request,
            CancelOrderCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            if (!claims.TryGetCustomerScope(Permissions.ManageOrders, out Guid? customerId))
            {
                return Results.Unauthorized();
            }

            Result result = await handler.Handle(
                new CancelOrderCommand(id, request?.Reason ?? "Cancelled via API", customerId),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.CreateOrders)
        .WithTags(Tags.Orders);
    }

    internal sealed record Request(string? Reason);
}

internal sealed class OrderCancelledDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<OrderCancelledDomainEvent>
{
    public override async Task Handle(
        OrderCancelledDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new OrderCancelledIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.OrderId,
                domainEvent.OrderNumber,
                domainEvent.Reason),
            cancellationToken);
    }
}
