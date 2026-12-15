using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Orders.Domain.Customers;

public sealed class Customer : Entity
{
    private Customer()
    {
        Email = string.Empty;
        FirstName = string.Empty;
        LastName = string.Empty;
    }

    public Guid Id { get; private set; }

    public string Email { get; private set; }

    public string FirstName { get; private set; }

    public string LastName { get; private set; }

    public string FullName => $"{FirstName} {LastName}".Trim();

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>
    /// When the Users event this name came from occurred. Null while the row only holds the fallback written at
    /// order placement, so any Users event replaces it and an older event never replaces a newer one.
    /// </summary>
    public DateTime? ProfileUpdatedAtUtc { get; private set; }

    public static Customer Create(
        Guid id,
        string email,
        string firstName,
        string lastName,
        DateTime createdAtUtc,
        DateTime? profileUpdatedAtUtc = null) =>
        new()
        {
            Id = id,
            Email = email.Trim().ToLowerInvariant(),
            FirstName = firstName.Trim(),
            LastName = lastName.Trim(),
            CreatedAtUtc = createdAtUtc,
            ProfileUpdatedAtUtc = profileUpdatedAtUtc
        };

    public void UpdateName(string firstName, string lastName)
    {
        FirstName = firstName.Trim();
        LastName = lastName.Trim();
    }
}
