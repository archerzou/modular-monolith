using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Users.Domain.Users;

public sealed record UserRegisteredDomainEvent(Guid UserId) : DomainEvent;
