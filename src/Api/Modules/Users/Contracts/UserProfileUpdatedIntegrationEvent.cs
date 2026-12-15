using ModularMonolith.Common.EventBus;

namespace ModularMonolith.Modules.Users.Contracts;

public sealed record UserProfileUpdatedIntegrationEvent(
    Guid Id,
    DateTime OccurredOnUtc,
    Guid UserId,
    string Email,
    string FirstName,
    string LastName) : IntegrationEvent(Id, OccurredOnUtc);
