using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.EventBus;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Shipments.Contracts;
using ModularMonolith.Modules.Shipments.Database;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Features.Shipments;

public sealed record ConfirmShipmentDeliveryCommand(Guid ShipmentId);

internal sealed class ConfirmShipmentDeliveryCommandHandler(
    TimeProvider timeProvider,
    IValidator<ConfirmShipmentDeliveryCommand> validator,
    ShipmentsDb db)
{
    public async Task<Result> Handle(
        ConfirmShipmentDeliveryCommand command,
        CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeAsync(
            command.ShipmentId,
            shipment => shipment.ConfirmDelivery(timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class ConfirmShipmentDeliveryCommandValidator : AbstractValidator<ConfirmShipmentDeliveryCommand>
{
    public ConfirmShipmentDeliveryCommandValidator() => RuleFor(c => c.ShipmentId).NotEmpty();
}

internal static class ConfirmShipmentDeliveryEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/shipments/{id:guid}/deliver", async (
            Guid id,
            ConfirmShipmentDeliveryCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(new ConfirmShipmentDeliveryCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ManageShipments)
        .WithTags(Tags.Shipments);
    }
}

internal sealed class ShipmentDeliveredDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<ShipmentDeliveredDomainEvent>
{
    public override async Task Handle(
        ShipmentDeliveredDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new ShipmentDeliveredIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.ShipmentId,
                domainEvent.ShipmentNumber,
                domainEvent.OrderId,
                domainEvent.DeliveredAtUtc),
            cancellationToken);
    }
}
