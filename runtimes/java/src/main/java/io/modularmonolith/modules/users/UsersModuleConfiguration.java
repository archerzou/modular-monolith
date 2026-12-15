package io.modularmonolith.modules.users;

import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.ModuleSchemaMigration;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.outbox.ModuleOutboxSupport;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxProcessor;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import io.modularmonolith.modules.users.database.UsersDb;
import io.modularmonolith.modules.users.database.UsersSchemaMigration;
import io.modularmonolith.modules.users.domain.users.UserProfileUpdatedDomainEvent;
import io.modularmonolith.modules.users.domain.users.UserRegisteredDomainEvent;
import io.modularmonolith.modules.users.features.ChangeUserRole.ChangeUserRoleCommandHandler;
import io.modularmonolith.modules.users.features.GetUser.GetUserQueryHandler;
import io.modularmonolith.modules.users.features.GetUsers.GetUsersQueryHandler;
import io.modularmonolith.modules.users.features.LoginUser.LoginUserCommandHandler;
import io.modularmonolith.modules.users.features.RegisterUser.RegisterUserCommandHandler;
import io.modularmonolith.modules.users.features.UpdateUserProfile.UpdateUserProfileCommandHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

@Configuration
public class UsersModuleConfiguration {

    @Bean
    public RegisteredModuleSchema usersModuleSchema() {
        return new RegisteredModuleSchema("Users", "users", "UsersDbContext");
    }

    @Bean
    public ModuleSchemaMigration usersSchemaMigration(JdbcTemplate jdbcTemplate) {
        return new UsersSchemaMigration(jdbcTemplate);
    }

    @Bean
    public OutboxWakeupSignal usersOutboxSignal() {
        return new OutboxWakeupSignal();
    }

    @Bean
    public UsersModule usersApplicationFacade(
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxSerializer outboxSerializer,
            OutboxWakeupSignal usersOutboxSignal,
            AppEnvironmentConfig config,
            Argon2idPasswordHasher argon2Hasher,
            AppJwtCodec jwtCodec,
            InMemoryCache cacheService,
            Clock dateTimeProvider,
            IEventBus eventBus) {
        outboxSerializer.registerDomainEvent(UserRegisteredDomainEvent.class);
        outboxSerializer.registerDomainEvent(UserProfileUpdatedDomainEvent.class);

        ModuleOutboxSupport outboxSupport = new ModuleOutboxSupport(
                jdbcTemplate, outboxSerializer, usersOutboxSignal, UsersSchemaMigration.SCHEMA);

        return new UsersModule(
                argon2Hasher,
                jwtCodec,
                cacheService,
                dateTimeProvider,
                new UsersDb(jdbcTemplate, transactionTemplate, outboxSupport, config),
                eventBus);
    }

    @Bean(destroyMethod = "close")
    public OutboxProcessor usersOutboxWorker(
            OutboxOptions outboxOptions,
            JdbcTemplate jdbcTemplate,
            TransactionTemplate transactionTemplate,
            OutboxWakeupSignal usersOutboxSignal,
            OutboxSerializer outboxSerializer,
            OutboxActivityTracker activityTracker,
            UsersModule usersFacade) {
        return new OutboxProcessor(
                UsersSchemaMigration.SCHEMA,
                "UsersDbContext",
                jdbcTemplate,
                transactionTemplate,
                usersOutboxSignal,
                outboxSerializer,
                activityTracker,
                outboxOptions,
                usersFacade.domainEventHandlers());
    }

    @Bean
    public ChangeUserRoleCommandHandler usersChangeRoleHandler(UsersModule module) {
        return module.changeRoleHandler();
    }

    @Bean
    public GetUserQueryHandler usersGetUserHandler(UsersModule module) {
        return module.getUserHandler();
    }

    @Bean
    public GetUsersQueryHandler usersGetUsersHandler(UsersModule module) {
        return module.getUsersHandler();
    }

    @Bean
    public LoginUserCommandHandler usersLoginHandler(UsersModule module) {
        return module.loginHandler();
    }

    @Bean
    public UsersDb usersReadQueries(UsersModule module) {
        return module.readQueries();
    }

    @Bean
    public RegisterUserCommandHandler usersRegisterHandler(UsersModule module) {
        return module.registerHandler();
    }

    @Bean
    public UpdateUserProfileCommandHandler usersUpdateProfileHandler(UsersModule module) {
        return module.updateProfileHandler();
    }
}
