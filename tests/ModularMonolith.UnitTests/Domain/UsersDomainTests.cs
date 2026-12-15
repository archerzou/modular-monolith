using ModularMonolith.Common.Domain;
using ModularMonolith.Modules.Users.Domain.Users;
using Xunit;

namespace ModularMonolith.UnitTests.Domain;

public sealed class UsersDomainTests
{
    private static readonly DateTime Now = new(2026, 12, 3, 12, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void Role_Permission_And_UserErrors_CoverAllMembers()
    {
        Assert.Same(Role.Admin, Role.FromName("Admin"));
        Assert.Same(Role.CatalogManager, Role.FromName("CatalogManager"));
        Assert.Same(Role.WarehouseOperator, Role.FromName("WarehouseOperator"));
        Assert.Same(Role.Customer, Role.FromName("Customer"));
        Assert.Null(Role.FromName("SuperHero"));

        Permission custom = new("custom:read");
        Assert.Equal("custom:read", custom.Code);
        Assert.Equal("system:read", Permission.ReadSystem.Code);

        Assert.Equal(ErrorType.NotFound, UserErrors.NotFound(Guid.NewGuid()).Type);
        Assert.Equal(ErrorType.Conflict, UserErrors.EmailAlreadyInUse.Type);
        Assert.Equal(ErrorType.Problem, UserErrors.InvalidCredentials.Type);
        Assert.Equal(ErrorType.Problem, UserErrors.Deactivated.Type);
        Assert.Equal(ErrorType.Problem, UserErrors.InvalidRole("BadRole").Type);
    }

    [Fact]
    public void User_CreateExternalIdentityProfileRolesAndActivation_WorkCorrectly()
    {
        Assert.True(User.Create("   ", "A", "B", "hash", Role.Customer, Now).IsFailure);

        User local = User.Create("  Alice@Example.COM ", " Alice ", " Smith ", "hash", Role.Customer, Now).ValueOrThrow;
        Assert.Equal("alice@example.com", local.Email);
        Assert.Equal("Alice", local.FirstName);
        Assert.Equal("Smith", local.LastName);
        Assert.True(local.IsActive);
        Assert.Single(local.DomainEvents.OfType<UserRegisteredDomainEvent>());

        Assert.Equal(local.Id.ToString(), local.IdentityId);

        // UpdateProfile with identical names is a no-op
        local.ClearDomainEvents();
        Assert.True(local.UpdateProfile(" Alice ", " Smith ").IsSuccess);
        Assert.Empty(local.DomainEvents);

        // UpdateProfile with changed names raises UserProfileUpdatedDomainEvent
        Assert.True(local.UpdateProfile(" Alicia ", " Jones ").IsSuccess);
        Assert.Equal("Alicia", local.FirstName);
        Assert.Equal("Jones", local.LastName);
        Assert.Equal(
            ("alice@example.com", "Alicia", "Jones"),
            local.DomainEvents.OfType<UserProfileUpdatedDomainEvent>().Select(e => (e.Email, e.FirstName, e.LastName)).Single());

        // SetSingleRole replaces role list
        local.SetSingleRole(Role.WarehouseOperator);
        Assert.Equal([Role.WarehouseOperator], local.Roles);

        // CreateFromExternalIdentity validation and happy path
        Assert.True(User.CreateFromExternalIdentity("  ", "a@b.io", "A", "B", Role.Customer, Now).IsFailure);
        Assert.True(User.CreateFromExternalIdentity("sub-1", "  ", "A", "B", Role.Customer, Now).IsFailure);

        User external = User.CreateFromExternalIdentity("  clerk|u1  ", "Ext@Acme.io", "Nadia", "Kowalski", Role.Customer, Now).ValueOrThrow;
        Assert.Equal("clerk|u1", external.IdentityId);
        Assert.Equal("ext@acme.io", external.Email);
        Assert.Null(external.PasswordHash);
    }
}
