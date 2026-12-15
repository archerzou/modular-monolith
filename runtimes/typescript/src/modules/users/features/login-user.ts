import { GetUserPermissionsQueryHandler } from "./get-user-permissions.js";
import { UsersDb } from "../database/users-db.js";
import { isValidEmail, Validator } from "../../../common/kernel.js";
import { type HmacJwtProvider } from "../../../common/auth/jwt.js";
import { type Argon2idPasswordHasher } from "../../../common/auth/crypto.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { UserErrors } from "../domain/index.js";

import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, problemResponse, resultProblemResponse } from "../../../common/web/api-results.js";

export interface LoginUserCommand {
  readonly email: string;
  readonly password: string;
}

export interface AuthTokenResponse {
  readonly accessToken: string;
  readonly userId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

export function validateLoginUser(cmd: LoginUserCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmpty("Email", cmd.email).format("Email", isValidEmail(cmd.email));
  v.notEmpty("Password", cmd.password);
  return v.errors;
}

const DUMMY_ARGON2ID_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY";

export class LoginUserCommandHandler {
  public constructor(
    private readonly deps: {
  db: UsersDb;
  passwordHasher: Argon2idPasswordHasher;
  jwtProvider: HmacJwtProvider;
  getUserPermissionsHandler: GetUserPermissionsQueryHandler;
},
  ) {}

  public async handle(command: LoginUserCommand): Promise<Result<AuthTokenResponse>> {
    const failures = validateLoginUser(command);
    if (failures.length > 0) {
      return Result.fail<AuthTokenResponse>(Errors.validation(failures));
    }

    const normalizedEmail = command.email.trim().toLowerCase();
    const user = await this.deps.db.findUserByEmail(normalizedEmail);

    if (!user || !user.passwordHash) {
      await this.deps.passwordHasher.verify(command.password, DUMMY_ARGON2ID_HASH);
      return Result.fail<AuthTokenResponse>(UserErrors.invalidCredentials);
    }

    if (!(await this.deps.passwordHasher.verify(command.password, user.passwordHash))) {
      return Result.fail<AuthTokenResponse>(UserErrors.invalidCredentials);
    }

    if (!user.isActive) {
      return Result.fail<AuthTokenResponse>(UserErrors.deactivated);
    }


    const roles = user.roles.map((r) => r.name).sort();
    const accessToken = await this.deps.jwtProvider.createToken(
      user.id,
      user.identityId,
      user.email,
      roles,
    );

    const permRes = await this.deps.getUserPermissionsHandler.handle({ identityId: user.identityId });
    const permissions = permRes.isSuccess ? Array.from(permRes.value.permissions).sort() : [];

    return Result.ok({
      accessToken,
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      roles,
      permissions,
    });
  }
}

export function registerLoginUserEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly isOidcMode: boolean;
    readonly loginUserHandler: LoginUserCommandHandler;
  },
): void {
  router.post("/api/users/login", async (c) => {
    if (deps.isOidcMode) {
      return problemResponse(c, UserErrors.localAuthDisabledLogin);
    }

    const bodyResult = await parseJsonBody<{
      email?: string;
      password?: string;
    }>(c, { email: "string", password: "string" });
    if (bodyResult.isFailure) {
      return resultProblemResponse(c, bodyResult);
    }

    const result = await deps.loginUserHandler.handle({
      email: bodyResult.value.email ?? "",
      password: bodyResult.value.password ?? "",
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }

    return c.json(result.value, 200);
  });
}
