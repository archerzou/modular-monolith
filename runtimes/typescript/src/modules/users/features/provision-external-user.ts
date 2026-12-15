import { UsersDb } from "../database/users-db.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { type Clock, Validator } from "../../../common/kernel.js";
import { Role, User, UserErrors } from "../domain/index.js";

export interface ProvisionExternalUserCommand {
  readonly identityId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
}

export function validateProvisionExternalUser(cmd: ProvisionExternalUserCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmpty("IdentityId", cmd.identityId).maxLength("IdentityId", cmd.identityId, 128);
  v.notEmpty("Email", cmd.email).maxLength("Email", cmd.email, 256);
  v.notEmpty("FirstName", cmd.firstName).maxLength("FirstName", cmd.firstName, 100);
  v.notEmpty("LastName", cmd.lastName).maxLength("LastName", cmd.lastName, 100);
  return v.errors;
}

export class ProvisionExternalUserCommandHandler {
  public constructor(
    private readonly deps: {
  db: UsersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ProvisionExternalUserCommand): Promise<Result<string>> {
    const failures = validateProvisionExternalUser(command);
    if (failures.length > 0) {
      return Result.fail<string>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const byIdentity = await tx.getUserByIdentityId(command.identityId.trim());
      if (byIdentity) {
        return Result.ok(byIdentity.id);
      }

      const normalizedEmail = command.email.trim().toLowerCase();
      const byEmail = await tx.getUserByEmail(normalizedEmail);
      if (byEmail) {
        return Result.fail<string>(UserErrors.emailAlreadyInUse);
      }

      const created = User.createFromExternalIdentity({
        identityId: command.identityId,
        email: normalizedEmail,
        firstName: command.firstName,
        lastName: command.lastName,
        initialRole: Role.Customer,
        createdAtUtc: this.deps.clock(),
      });
      if (created.isFailure) {
        return Result.fail<string>(created.error);
      }

      await tx.insertUser(created.value);
      return Result.ok(created.value.id);
    });
  }
}
