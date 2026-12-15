namespace ModularMonolith.Common.Domain;

public abstract record DomainEvent : IDomainEvent
{
    protected DomainEvent()
        : this(Guid.CreateVersion7(), DateTime.UtcNow)
    {
    }

    protected DomainEvent(Guid id, DateTime occurredOnUtc)
    {
        Id = id;
        OccurredOnUtc = occurredOnUtc;
    }

    public Guid Id { get; init; }

    public DateTime OccurredOnUtc { get; init; }
}
