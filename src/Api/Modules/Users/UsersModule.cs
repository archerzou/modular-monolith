using FluentValidation;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModularMonolith.Common;
using ModularMonolith.Common.Auth;
using ModularMonolith.Common.Outbox;
using ModularMonolith.Modules.Users.Database;
using ModularMonolith.Modules.Users.Domain.Users;
using ModularMonolith.Modules.Users.Features.Authentication;
using ModularMonolith.Modules.Users.Features.Authorization;
using ModularMonolith.Modules.Users.Features.Users;

namespace ModularMonolith.Modules.Users;

public static class UsersModule
{
    public static IServiceCollection AddUsersModule(
        this IServiceCollection services,
        IConfiguration configuration)
    {
        services.AddScoped<UsersDb>();
        services.AddScoped<ChangeUserRoleCommandHandler>();
        services.AddScoped<GetUserPermissionsQueryHandler>();
        services.AddScoped<GetUserQueryHandler>();
        services.AddScoped<GetUsersQueryHandler>();
        services.AddScoped<LoginUserCommandHandler>();
        services.AddScoped<ProvisionExternalUserCommandHandler>();
        services.AddScoped<RegisterUserCommandHandler>();
        services.AddScoped<UpdateUserProfileCommandHandler>();

        services.AddSingleton<IValidator<ChangeUserRoleCommand>, ChangeUserRoleCommandValidator>();
        services.AddSingleton<IValidator<LoginUserCommand>, LoginUserCommandValidator>();
        services.AddSingleton<IValidator<ProvisionExternalUserCommand>, ProvisionExternalUserCommandValidator>();
        services.AddSingleton<IValidator<RegisterUserCommand>, RegisterUserCommandValidator>();
        services.AddSingleton<IValidator<UpdateUserProfileCommand>, UpdateUserProfileCommandValidator>();

        services.AddScoped<IDomainEventHandler<UserProfileUpdatedDomainEvent>, UserProfileUpdatedDomainEventHandler>();
        services.AddScoped<IDomainEventHandler<UserRegisteredDomainEvent>, UserRegisteredDomainEventHandler>();

        services.AddModuleDatabase<UsersDbContext>(moduleName: "Users", schemaName: Schemas.Users);

        services.AddSingleton<JwtProvider>();
        services.AddScoped<IPermissionService, PermissionService>();

        return services;
    }

    public static IEndpointRouteBuilder MapUsersEndpoints(this IEndpointRouteBuilder app)
    {
        LoginUserEndpoint.MapEndpoint(app);
        RegisterUserEndpoint.MapEndpoint(app);
        ChangeUserRoleEndpoint.MapEndpoint(app);
        GetCurrentUserEndpoint.MapEndpoint(app);
        GetUsersEndpoint.MapEndpoint(app);
        UpdateUserProfileEndpoint.MapEndpoint(app);

        return app;
    }

    public static async Task SeedDemoUsersAsync(this IServiceProvider services, IEnumerable<DemoUser> users)
    {
        RegisterUserCommandHandler registerUser = services.GetRequiredService<RegisterUserCommandHandler>();

        foreach (DemoUser user in users)
        {
            Role role = Role.FromName(user.Role)
                ?? throw new InvalidOperationException($"Unknown demo role '{user.Role}'.");
            await registerUser.Handle(
                new RegisterUserCommand(user.Email, user.Password, user.FirstName, user.LastName),
                role,
                CancellationToken.None);
        }
    }
}

public sealed record DemoUser(string Email, string Password, string FirstName, string LastName, string Role);
