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

public sealed record DispatchShipmentCommand(
    Guid ShipmentId,
    string Carrier,
    string? TrackingCode);

internal sealed class DispatchShipmentCommandHandler(
    TimeProvider timeProvider,
    IValidator<DispatchShipmentCommand> validator,
    ShipmentsDb db)
{
    public async Task<Result> Handle(
        DispatchShipmentCommand command,
        CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeAsync(
            command.ShipmentId,
            shipment => shipment.Dispatch(command.Carrier, command.TrackingCode, timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class DispatchShipmentCommandValidator : AbstractValidator<DispatchShipmentCommand>
{
    public DispatchShipmentCommandValidator()
    {
        RuleFor(c => c.ShipmentId).NotEmpty();
        RuleFor(c => c.Carrier).NotEmpty().MaximumLength(80);
        RuleFor(c => c.TrackingCode).MaximumLength(80);
    }
}

internal static class DispatchShipmentEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/shipments/{id:guid}/dispatch", async (
            Guid id,
            Request request,
            DispatchShipmentCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(
                new DispatchShipmentCommand(id, request.Carrier, request.TrackingCode),
                cancellationToken);

            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ManageShipments)
        .WithTags(Tags.Shipments);
    }

    internal sealed record Request(string Carrier, string? TrackingCode);
}

internal sealed class ShipmentDispatchedDomainEventHandler(IEventBus eventBus)
    : DomainEventHandler<ShipmentDispatchedDomainEvent>
{
    public override async Task Handle(
        ShipmentDispatchedDomainEvent domainEvent,
        CancellationToken cancellationToken = default)
    {
        await eventBus.PublishAsync(
            new ShipmentDispatchedIntegrationEvent(
                domainEvent.Id,
                domainEvent.OccurredOnUtc,
                domainEvent.ShipmentId,
                domainEvent.ShipmentNumber,
                domainEvent.OrderId,
                domainEvent.Carrier,
                domainEvent.TrackingCode),
            cancellationToken);
    }
}
