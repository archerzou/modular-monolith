import { UsersDb } from "./database/users-db.js";
import { Hono, type MiddlewareHandler } from "hono";
import type { InMemoryCacheService } from "../../common/auth/cache.js";
import type { Clock, DomainEventHandler } from "../../common/kernel.js";
import type { DbQueryExecutor } from "../../common/database.js";
import type { IEventBus } from "../../common/event-bus/events.js";
import type { IPermissionService } from "../../common/auth/auth.js";
import type { HmacJwtProvider } from "../../common/auth/jwt.js";
import type { Argon2idPasswordHasher } from "../../common/auth/crypto.js";
import { ModuleOutboxProcessor, type OutboxActivityTracker, type OutboxOptions, OutboxSerializerRegistry, OutboxWakeupSignal } from "../../common/outbox/outbox.js";
import { type ModuleSchemaRegistry } from "../../common/migration.js";
import { type PgPool } from "../../common/database.js";
import type { AppHttpEnv } from "../../common/web/api-results.js";
import { type RegisterUserCommand, RegisterUserCommandHandler, createUserRegisteredDomainEventHandler, registerRegisterUserEndpoint } from "./features/register-user.js";
import { ChangeUserRoleCommandHandler, registerChangeUserRoleEndpoint } from "./features/change-user-role.js";
import { GetUserPermissionsQueryHandler } from "./features/get-user-permissions.js";
import { GetUserQueryHandler, registerGetCurrentUserEndpoint } from "./features/get-user.js";
import { GetUsersQueryHandler, registerGetUsersEndpoint } from "./features/get-users.js";
import { LoginUserCommandHandler, registerLoginUserEndpoint } from "./features/login-user.js";
import { ProvisionExternalUserCommandHandler } from "./features/provision-external-user.js";
import { UpdateUserProfileCommandHandler, createUserProfileUpdatedDomainEventHandler, registerUpdateUserProfileEndpoint } from "./features/update-user-profile.js";
import { Role, type UserProfileUpdatedDomainEvent, type UserRegisteredDomainEvent } from "./domain/index.js";
import type { Result } from "../../common/domain/index.js";
import { createPermissionService } from "./features/permission-service.js";
import { migrateUsersModule } from "./database/migrations.js";
import { USERS_SCHEMA } from "./database/schema.js";

export { USERS_SCHEMA, migrateUsersModule };

export interface UsersModuleRegistration {
  readonly router: Hono<AppHttpEnv>;
  readonly outboxProcessor: ModuleOutboxProcessor;
  readonly permissionService: IPermissionService;
  readonly registerUserHandler: RegisterUserCommandHandler;
  /** Seeder-only: registers an account with a named role. Not reachable over HTTP. */
  seedUserWithRole(command: RegisterUserCommand, roleName: string): Promise<Result<string>>;
}

export function registerUsersModule(deps: {
  pool: PgPool;
  dbQuery: DbQueryExecutor;
  eventBus: IEventBus;
  cacheService: InMemoryCacheService;
  clock: Clock;
  passwordHasher: Argon2idPasswordHasher;
  jwtProvider: HmacJwtProvider;
  isOidcMode: boolean;
  schemaRegistry: ModuleSchemaRegistry;
  outboxActivityTracker: OutboxActivityTracker;
  outboxOptions: OutboxOptions;
  authRateLimit: MiddlewareHandler<AppHttpEnv>;
}): UsersModuleRegistration {
  deps.schemaRegistry.register({
    moduleName: "Users",
    schemaName: USERS_SCHEMA,
    dbContext: "UsersDbContext",
  });

  const wakeupSignal = new OutboxWakeupSignal();
  const db = new UsersDb(deps.pool, wakeupSignal);

  const getUserHandler = new GetUserQueryHandler(deps.dbQuery);
  const getUsersHandler = new GetUsersQueryHandler(deps.dbQuery);
  const getUserPermissionsHandler = new GetUserPermissionsQueryHandler(deps.dbQuery);

  const registerUserHandler = new RegisterUserCommandHandler({
    db,
    passwordHasher: deps.passwordHasher,
    clock: deps.clock,
  });

  const provisionExternalUserHandler = new ProvisionExternalUserCommandHandler({
    db,
    clock: deps.clock,
  });

  const loginUserHandler = new LoginUserCommandHandler({
    db,
    passwordHasher: deps.passwordHasher,
    jwtProvider: deps.jwtProvider,
    getUserPermissionsHandler,
  });

  const updateProfileHandler = new UpdateUserProfileCommandHandler({
    db,
    clock: deps.clock,
  });

  const changeRoleHandler = new ChangeUserRoleCommandHandler({
    db,
    cacheService: deps.cacheService,
  });

  const permissionService = createPermissionService({
    getUserPermissionsHandler,
    provisionExternalUserHandler,
  });

  const serializer = createUsersOutboxSerializer();

  const domainHandlers: readonly DomainEventHandler[] = [
    createUserRegisteredDomainEventHandler({
      getUserHandler,
      eventBus: deps.eventBus,
    }) as DomainEventHandler<UserRegisteredDomainEvent> as DomainEventHandler,
    createUserProfileUpdatedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<UserProfileUpdatedDomainEvent> as DomainEventHandler,
  ];

  const outboxProcessor = new ModuleOutboxProcessor({
    pool: deps.pool,
    schemaName: USERS_SCHEMA,
    contextName: "UsersDbContext",
    signal: wakeupSignal,
    serializer,
    activityTracker: deps.outboxActivityTracker,
    handlers: domainHandlers,
    options: deps.outboxOptions,
  });

  const router = createUsersRouter({
    isOidcMode: deps.isOidcMode,
    registerUserHandler,
    loginUserHandler,
    getUserHandler,
    getUsersHandler,
    updateProfileHandler,
    changeRoleHandler,
    authRateLimit: deps.authRateLimit,
  });

  return {
    router,
    outboxProcessor,
    permissionService,
    registerUserHandler,
    seedUserWithRole: async (command, roleName) => {
      const role = Role.fromName(roleName);
      if (!role) {
        throw new Error(`Unknown role '${roleName}'.`);
      }
      return registerUserHandler.handleWithRole(command, role);
    },
  };
}

export function createUsersOutboxSerializer(): OutboxSerializerRegistry {
  const serializer = new OutboxSerializerRegistry();
  serializer.register("Users.UserRegisteredDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Users.UserRegisteredDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    userId: String(raw["userId"]),
  }));
  serializer.register("Users.UserProfileUpdatedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Users.UserProfileUpdatedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    userId: String(raw["userId"]),
    email: String(raw["email"]),
    firstName: String(raw["firstName"]),
    lastName: String(raw["lastName"]),
  }));
  return serializer;
}

export interface UsersEndpointsDeps {
  readonly isOidcMode: boolean;
  readonly registerUserHandler: RegisterUserCommandHandler;
  readonly loginUserHandler: LoginUserCommandHandler;
  readonly getUserHandler: GetUserQueryHandler;
  readonly getUsersHandler: GetUsersQueryHandler;
  readonly updateProfileHandler: UpdateUserProfileCommandHandler;
  readonly changeRoleHandler: ChangeUserRoleCommandHandler;
  readonly authRateLimit: MiddlewareHandler<AppHttpEnv>;
}

export function createUsersRouter(deps: UsersEndpointsDeps): Hono<AppHttpEnv> {
  const router = new Hono<AppHttpEnv>();

  router.use("/api/users/register", deps.authRateLimit);
  router.use("/api/users/login", deps.authRateLimit);
  registerRegisterUserEndpoint(router, deps);
  registerLoginUserEndpoint(router, deps);
  registerGetCurrentUserEndpoint(router, deps);
  registerGetUsersEndpoint(router, deps);
  registerUpdateUserProfileEndpoint(router, deps);
  registerChangeUserRoleEndpoint(router, deps);

  return router;
}
