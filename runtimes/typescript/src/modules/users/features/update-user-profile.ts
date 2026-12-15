import { UsersDb } from "../database/users-db.js";
import { type Clock, type DomainEventHandler, isValidUuid, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { UserErrors, type UserProfileUpdatedDomainEvent } from "../domain/index.js";
import { createUserProfileUpdatedIntegrationEvent } from "../contracts/user-profile-updated-integration-event.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { USERS_READ_PERMISSION } from "./permissions.js";

export interface UpdateUserProfileCommand {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName: string;
}

export function validateUpdateProfile(cmd: UpdateUserProfileCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("UserId", cmd.userId);
  v.notEmpty("FirstName", cmd.firstName).maxLength("FirstName", cmd.firstName, 100);
  v.notEmpty("LastName", cmd.lastName).maxLength("LastName", cmd.lastName, 100);
  return v.errors;
}

export class UpdateUserProfileCommandHandler {
  public constructor(
    private readonly deps: {
  db: UsersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: UpdateUserProfileCommand): Promise<Result<void>> {
    const failures = validateUpdateProfile(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const user = await tx.getUser(command.userId);
      if (!user) {
        return Result.fail(UserErrors.notFound(command.userId));
      }

      // The clock is read under the user's row lock, so two updates of one user get timestamps in commit order.
      const res = user.updateProfile(command.firstName, command.lastName, this.deps.clock());
      if (res.isFailure) {
        return res;
      }

      await tx.updateProfile(user);
      return Result.ok();
    });
  }
}

export function createUserProfileUpdatedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<UserProfileUpdatedDomainEvent> {
  return {
    handlerName: "Users.UserProfileUpdatedDomainEventHandler",
    eventType: "Users.UserProfileUpdatedDomainEvent",
    async handle(domainEvent: UserProfileUpdatedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createUserProfileUpdatedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          userId: domainEvent.userId,
          email: domainEvent.email,
          firstName: domainEvent.firstName,
          lastName: domainEvent.lastName,
        }),
      );
    },
  };
}

export function registerUpdateUserProfileEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly updateProfileHandler: UpdateUserProfileCommandHandler;
  },
): void {
  router.put("/api/users/me/profile", requirePermission(USERS_READ_PERMISSION), async (c) => {
    const principal = c.get("principal");
    if (!principal || !isValidUuid(principal.userId)) {
      return c.body(null, 401);
    }

    const bodyResult = await parseJsonBody<{
      firstName?: string;
      lastName?: string;
    }>(c, { firstName: "string", lastName: "string" });
    if (bodyResult.isFailure) {
      return resultProblemResponse(c, bodyResult);
    }

    const result = await deps.updateProfileHandler.handle({
      userId: principal.userId,
      firstName: bodyResult.value.firstName ?? "",
      lastName: bodyResult.value.lastName ?? "",
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.body(null, 204);
  });
}
