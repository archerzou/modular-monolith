package io.modularmonolith.modules.users;

import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.IDomainEventHandler;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.domain.users.Role;
import io.modularmonolith.modules.users.features.ChangeUserRole.ChangeUserRoleCommand;
import io.modularmonolith.modules.users.features.ChangeUserRole.ChangeUserRoleCommandHandler;
import io.modularmonolith.modules.users.features.GetUser.GetUserQuery;
import io.modularmonolith.modules.users.features.GetUser.GetUserQueryHandler;
import io.modularmonolith.modules.users.features.GetUser.UserResponse;
import io.modularmonolith.modules.users.features.GetUserPermissions.GetUserPermissionsQuery;
import io.modularmonolith.modules.users.features.GetUserPermissions.GetUserPermissionsQueryHandler;
import io.modularmonolith.modules.users.features.GetUsers.GetUsersQuery;
import io.modularmonolith.modules.users.features.GetUsers.GetUsersQueryHandler;
import io.modularmonolith.modules.users.features.LoginUser.AuthTokenResponse;
import io.modularmonolith.modules.users.features.LoginUser.LoginUserCommand;
import io.modularmonolith.modules.users.features.LoginUser.LoginUserCommandHandler;
import io.modularmonolith.modules.users.features.ProvisionExternalUser.ProvisionExternalUserCommand;
import io.modularmonolith.modules.users.features.ProvisionExternalUser.ProvisionExternalUserCommandHandler;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserCommand;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserCommandHandler;
import io.modularmonolith.modules.users.features.RegisterUser.UserRegisteredDomainEventHandler;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UpdateUserProfileCommand;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UpdateUserProfileCommandHandler;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UserProfileUpdatedDomainEventHandler;
import java.util.List;
import java.util.UUID;

public final class UsersModule implements IPermissionService {
    private final RegisterUserCommandHandler registerHandler;
    private final ProvisionExternalUserCommandHandler provisionExternalHandler;
    private final LoginUserCommandHandler loginHandler;
    private final UpdateUserProfileCommandHandler updateProfileHandler;
    private final ChangeUserRoleCommandHandler changeRoleHandler;
    private final GetUserQueryHandler getUserHandler;
    private final GetUsersQueryHandler getUsersHandler;
    private final GetUserPermissionsQueryHandler getUserPermissionsHandler;
    private final List<IDomainEventHandler<?>> domainEventHandlers;
    private final UsersDb uow;

    public UsersModule(
            Argon2idPasswordHasher hasher,
            AppJwtCodec jwtProvider,
            InMemoryCache cache,
            Clock clock,
            UsersDb uow,
            IEventBus eventBus) {
        this.uow = uow;
        this.registerHandler = new RegisterUserCommandHandler(hasher, clock, uow);
        this.provisionExternalHandler = new ProvisionExternalUserCommandHandler(clock, uow);
        this.loginHandler = new LoginUserCommandHandler(hasher, jwtProvider, uow);
        this.updateProfileHandler = new UpdateUserProfileCommandHandler(clock, uow);
        this.changeRoleHandler = new ChangeUserRoleCommandHandler(cache, uow);
        this.getUserHandler = new GetUserQueryHandler(uow);
        this.getUsersHandler = new GetUsersQueryHandler(uow);
        this.getUserPermissionsHandler = new GetUserPermissionsQueryHandler(uow);
        this.domainEventHandlers = List.of(
                new UserRegisteredDomainEventHandler(this.getUserHandler, eventBus),
                new UserProfileUpdatedDomainEventHandler(eventBus));
    }

    public boolean isOidcAuthMode() {
        return uow.isOidcAuthMode();
    }

    public Result<UUID> register(RegisterUserCommand cmd) {
        return registerHandler.handle(cmd);
    }

    public Result<UUID> provisionExternal(ProvisionExternalUserCommand cmd) {
        return provisionExternalHandler.handle(cmd);
    }

    public Result<AuthTokenResponse> authenticateLocal(LoginUserCommand cmd) {
        return loginHandler.handle(cmd);
    }

    public Result<Void> updateProfile(UpdateUserProfileCommand cmd) {
        return updateProfileHandler.handle(cmd);
    }

    public Result<Void> changeRole(ChangeUserRoleCommand cmd) {
        return changeRoleHandler.handle(cmd);
    }

    public Result<UserResponse> getUserById(UUID userId) {
        return getUserHandler.handle(new GetUserQuery(userId));
    }

    public Result<PagedList<UserResponse>> getUsers(Integer page, Integer pageSize) {
        return getUsersHandler.handle(new GetUsersQuery(page, pageSize));
    }

    @Override
    public Result<PermissionsResponse> getUserPermissions(String identityId) {
        return getUserPermissionsHandler.handle(new GetUserPermissionsQuery(identityId));
    }

    @Override
    public Result<PermissionsResponse> getOrProvisionExternalUser(ExternalIdentityInfo externalIdentity) {
        Result<UUID> provisioned = provisionExternal(new ProvisionExternalUserCommand(
                externalIdentity.identityId(),
                externalIdentity.email(),
                externalIdentity.firstName(),
                externalIdentity.lastName()));
        if (provisioned.isFailure()) {
            return Result.failure(provisioned.error());
        }
        return getUserPermissions(externalIdentity.identityId());
    }

    public List<IDomainEventHandler<?>> domainEventHandlers() {
        return domainEventHandlers;
    }

    public ChangeUserRoleCommandHandler changeRoleHandler() {
        return changeRoleHandler;
    }

    public GetUserQueryHandler getUserHandler() {
        return getUserHandler;
    }

    public GetUsersQueryHandler getUsersHandler() {
        return getUsersHandler;
    }

    public LoginUserCommandHandler loginHandler() {
        return loginHandler;
    }

    public UsersDb readQueries() {
        return uow;
    }

    public RegisterUserCommandHandler registerHandler() {
        return registerHandler;
    }

    public UpdateUserProfileCommandHandler updateProfileHandler() {
        return updateProfileHandler;
    }

    /** Registers a demo persona; the host calls this when demo data is enabled. */
    public Result<UUID> registerDemoUser(String email, String password, String firstName, String lastName, String role) {
        Role parsed = Role.fromName(role);
        if (parsed == null) {
            throw new IllegalArgumentException("Unknown demo role: " + role);
        }
        return registerHandler.handle(new RegisterUserCommand(email, password, firstName, lastName), parsed);
    }
}
