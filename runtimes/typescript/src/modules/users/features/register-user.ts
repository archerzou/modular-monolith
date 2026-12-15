import { GetUserQueryHandler } from "./get-user.js";
import { isEmailConflict, UsersDb } from "../database/users-db.js";
import { type Clock, type DomainEventHandler, isValidEmail, AppError, MAX_EMAIL_LENGTH, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type Argon2idPasswordHasher } from "../../../common/auth/crypto.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { Role, User, UserErrors, type UserRegisteredDomainEvent } from "../domain/index.js";
import { createUserRegisteredIntegrationEvent } from "../contracts/user-registered-integration-event.js";

import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, problemResponse, resultProblemResponse } from "../../../common/web/api-results.js";

export interface RegisterUserCommand {
  readonly email: string;
  readonly password: string;
  readonly firstName: string;
  readonly lastName: string;
}

export function validateRegisterUser(cmd: RegisterUserCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmpty("Email", cmd.email).maxLength("Email", cmd.email, MAX_EMAIL_LENGTH).format("Email", isValidEmail(cmd.email));
  v.notEmpty("Password", cmd.password).minLength("Password", cmd.password, 8).maxLength("Password", cmd.password, 128);
  v.notEmpty("FirstName", cmd.firstName).maxLength("FirstName", cmd.firstName, 100);
  v.notEmpty("LastName", cmd.lastName).maxLength("LastName", cmd.lastName, 100);
  return v.errors;
}

export class RegisterUserCommandHandler {
  public constructor(
    private readonly deps: {
  db: UsersDb;
  passwordHasher: Argon2idPasswordHasher;
  clock: Clock;
},
  ) {}

  /** Public self-registration: always a Customer. */
  public handle(command: RegisterUserCommand): Promise<Result<string>> {
    return this.handleWithRole(command, Role.Customer);
  }

  /** Seeder-only path that registers an account with a given role. Never mapped to HTTP. */
  public async handleWithRole(command: RegisterUserCommand, targetRole: Role): Promise<Result<string>> {
    const failures = validateRegisterUser(command);
    if (failures.length > 0) {
      return Result.fail<string>(Errors.validation(failures));
    }

    const normalizedEmail = command.email.trim().toLowerCase();
    const passwordHash = await this.deps.passwordHasher.hash(command.password);
    try {
      return await this.register(command, normalizedEmail, passwordHash, targetRole);
    } catch (error) {
      // A concurrent registration of the same email committed between the check and the insert.
      if (isEmailConflict(error)) {
        return Result.fail<string>(UserErrors.emailAlreadyInUse);
      }
      throw error;
    }
  }

  private register(command: RegisterUserCommand, normalizedEmail: string, passwordHash: string, targetRole: Role): Promise<Result<string>> {
    return this.deps.db.runInTransaction(async (tx) => {
      if (await tx.userExistsByEmail(normalizedEmail)) {
        return Result.fail<string>(UserErrors.emailAlreadyInUse);
      }

      const createResult = User.create({
        email: normalizedEmail,
        firstName: command.firstName,
        lastName: command.lastName,
        passwordHash,
        initialRole: targetRole,
        createdAtUtc: this.deps.clock(),
      });

      if (createResult.isFailure) {
        return Result.fail<string>(createResult.error);
      }

      await tx.insertUser(createResult.value);
      return Result.ok(createResult.value.id);
    });
  }
}

export function createUserRegisteredDomainEventHandler(deps: {
  getUserHandler: GetUserQueryHandler;
  eventBus: IEventBus;
}): DomainEventHandler<UserRegisteredDomainEvent> {
  return {
    handlerName: "Users.UserRegisteredDomainEventHandler",
    eventType: "Users.UserRegisteredDomainEvent",
    async handle(domainEvent: UserRegisteredDomainEvent): Promise<void> {
      const res = await deps.getUserHandler.handle({ userId: domainEvent.userId });
      if (res.isFailure) {
        throw new AppError("GetUserQuery", res.error);
      }

      await deps.eventBus.publish(
        createUserRegisteredIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          userId: res.value.id,
          email: res.value.email,
          firstName: res.value.firstName,
          lastName: res.value.lastName,
        }),
      );
    },
  };
}

export function registerRegisterUserEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly isOidcMode: boolean;
    readonly registerUserHandler: RegisterUserCommandHandler;
  },
): void {
  router.post("/api/users/register", async (c) => {
    if (deps.isOidcMode) {
      return problemResponse(c, UserErrors.localAuthDisabledRegister);
    }

    const bodyResult = await parseJsonBody<{
      email?: string;
      password?: string;
      firstName?: string;
      lastName?: string;
    }>(c, { email: "string", password: "string", firstName: "string", lastName: "string" });
    if (bodyResult.isFailure) {
      return resultProblemResponse(c, bodyResult);
    }

    const result = await deps.registerUserHandler.handle({
      email: bodyResult.value.email ?? "",
      password: bodyResult.value.password ?? "",
      firstName: bodyResult.value.firstName ?? "",
      lastName: bodyResult.value.lastName ?? "",
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }

    return c.json({ userId: result.value }, 201, {
      Location: `/api/users/${result.value}`,
    });
  });
}
