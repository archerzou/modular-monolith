using ModularMonolith.Common.Domain;

namespace ModularMonolith.Modules.Users.Domain.Users;

public sealed class User : Entity
{
    private readonly List<Role> _roles = [];

    private User()
    {
        Email = string.Empty;
        FirstName = string.Empty;
        LastName = string.Empty;
        PasswordHash = string.Empty;
        IdentityId = string.Empty;
    }

    public Guid Id { get; private set; }

    public string Email { get; private set; }

    public string FirstName { get; private set; }

    public string LastName { get; private set; }

    public string? PasswordHash { get; private set; }

    public string IdentityId { get; private set; }

    public bool IsActive { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    public IReadOnlyCollection<Role> Roles => _roles.AsReadOnly();

    public static Result<User> Create(
        string email,
        string firstName,
        string lastName,
        string passwordHash,
        Role initialRole,
        DateTime createdAtUtc)
    {
        if (string.IsNullOrWhiteSpace(email))
        {
            return Result.Failure<User>(Error.Problem("Users.InvalidEmail", "Email is required."));
        }

        Guid id = Guid.CreateVersion7();
        User user = new()
        {
            Id = id,
            Email = email.Trim().ToLowerInvariant(),
            FirstName = firstName.Trim(),
            LastName = lastName.Trim(),
            PasswordHash = passwordHash,
            IdentityId = id.ToString(),
            IsActive = true,
            CreatedAtUtc = createdAtUtc
        };

        user._roles.Add(initialRole);
        user.Raise(new UserRegisteredDomainEvent(user.Id));

        return user;
    }

    public static Result<User> CreateFromExternalIdentity(
        string identityId,
        string email,
        string firstName,
        string lastName,
        Role initialRole,
        DateTime createdAtUtc)
    {
        if (string.IsNullOrWhiteSpace(identityId))
        {
            return Result.Failure<User>(Error.Problem("Users.InvalidIdentityId", "External identity subject is required."));
        }

        if (string.IsNullOrWhiteSpace(email))
        {
            return Result.Failure<User>(Error.Problem("Users.InvalidEmail", "Email is required."));
        }

        User user = new()
        {
            Id = Guid.CreateVersion7(),
            Email = email.Trim().ToLowerInvariant(),
            FirstName = firstName.Trim(),
            LastName = lastName.Trim(),
            PasswordHash = null,
            IdentityId = identityId.Trim(),
            IsActive = true,
            CreatedAtUtc = createdAtUtc
        };

        user._roles.Add(initialRole);
        user.Raise(new UserRegisteredDomainEvent(user.Id));

        return user;
    }

    public Result UpdateProfile(string firstName, string lastName)
    {
        string trimmedFirst = firstName.Trim();
        string trimmedLast = lastName.Trim();

        if (FirstName == trimmedFirst && LastName == trimmedLast)
        {
            return Result.Success();
        }

        FirstName = trimmedFirst;
        LastName = trimmedLast;

        Raise(new UserProfileUpdatedDomainEvent(Id, Email, FirstName, LastName));
        return Result.Success();
    }

    /// <summary>Puts back the roles stored for a user loaded from the database.</summary>
    internal void RestoreRoles(IEnumerable<Role> roles)
    {
        _roles.Clear();
        _roles.AddRange(roles);
    }

    public void SetSingleRole(Role role)
    {
        _roles.Clear();
        _roles.Add(role);
    }
}
