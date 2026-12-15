using FluentValidation;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using ModularMonolith.Common;
using ModularMonolith.Common.Domain;
using ModularMonolith.Common.Web;
using ModularMonolith.Modules.Shipments.Database;
using ModularMonolith.Modules.Shipments.Domain.Shipments;

namespace ModularMonolith.Modules.Shipments.Features.Shipments;

public sealed record MarkShipmentPackedCommand(Guid ShipmentId);

internal sealed class MarkShipmentPackedCommandHandler(
    TimeProvider timeProvider,
    IValidator<MarkShipmentPackedCommand> validator,
    ShipmentsDb db)
{
    public async Task<Result> Handle(
        MarkShipmentPackedCommand command,
        CancellationToken cancellationToken = default)
    {
        if (await validator.ValidateToErrorAsync(command, cancellationToken) is Error validationError)
        {
            return validationError;
        }

        return await db.ChangeAsync(
            command.ShipmentId,
            shipment => shipment.MarkPacked(timeProvider.GetUtcNow().UtcDateTime),
            cancellationToken);
    }
}

internal sealed class MarkShipmentPackedCommandValidator : AbstractValidator<MarkShipmentPackedCommand>
{
    public MarkShipmentPackedCommandValidator() => RuleFor(c => c.ShipmentId).NotEmpty();
}

internal static class MarkShipmentPackedEndpoint
{
    public static void MapEndpoint(IEndpointRouteBuilder app)
    {
        app.MapPost("api/shipments/{id:guid}/pack", async (
            Guid id,
            MarkShipmentPackedCommandHandler handler,
            CancellationToken cancellationToken) =>
        {
            Result result = await handler.Handle(new MarkShipmentPackedCommand(id), cancellationToken);
            return result.Match(Results.NoContent, ApiResults.Problem);
        })
        .RequirePermission(Permissions.ManageShipments)
        .WithTags(Tags.Shipments);
    }
}
