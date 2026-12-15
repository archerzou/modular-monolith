import { Entity, Errors, newUuid, Result } from "../../../../common/domain/index.js";
import type { Role } from "./role.js";
import type { UserProfileUpdatedDomainEvent } from "./user-profile-updated-domain-event.js";
import type { UserRegisteredDomainEvent } from "./user-registered-domain-event.js";

export interface UserProps {
  readonly id: string;
  readonly email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  identityId: string;
  isActive: boolean;
  readonly createdAtUtc: Date;
  roles: Role[];
}

export class User extends Entity {
  private readonly props: UserProps;

  private constructor(props: UserProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get email(): string {
    return this.props.email;
  }
  public get firstName(): string {
    return this.props.firstName;
  }
  public get lastName(): string {
    return this.props.lastName;
  }
  public get passwordHash(): string | null {
    return this.props.passwordHash;
  }
  public get identityId(): string {
    return this.props.identityId;
  }
  public get isActive(): boolean {
    return this.props.isActive;
  }
  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }
  public get roles(): readonly Role[] {
    return this.props.roles;
  }

  public static create(params: {
    email: string;
    firstName: string;
    lastName: string;
    passwordHash: string;
    initialRole: Role;
    createdAtUtc: Date;
  }): Result<User> {
    if (!params.email || params.email.trim().length === 0) {
      return Result.fail<User>(Errors.problem("Users.InvalidEmail", "Email is required."));
    }

    const id = newUuid();
    const user = new User({
      id,
      email: params.email.trim().toLowerCase(),
      firstName: params.firstName.trim(),
      lastName: params.lastName.trim(),
      passwordHash: params.passwordHash,
      identityId: id,
      isActive: true,
      createdAtUtc: params.createdAtUtc,
      roles: [params.initialRole],
    });

    user.raise({
      id: newUuid(),
      eventType: "Users.UserRegisteredDomainEvent",
      occurredOnUtc: params.createdAtUtc,
      userId: user.id,
    } satisfies UserRegisteredDomainEvent);

    return Result.ok(user);
  }

  public static createFromExternalIdentity(params: {
    identityId: string;
    email: string;
    firstName: string;
    lastName: string;
    initialRole: Role;
    createdAtUtc: Date;
  }): Result<User> {
    if (!params.identityId || params.identityId.trim().length === 0) {
      return Result.fail<User>(
        Errors.problem("Users.InvalidIdentityId", "External identity subject is required."),
      );
    }
    if (!params.email || params.email.trim().length === 0) {
      return Result.fail<User>(Errors.problem("Users.InvalidEmail", "Email is required."));
    }

    const user = new User({
      id: newUuid(),
      email: params.email.trim().toLowerCase(),
      firstName: params.firstName.trim(),
      lastName: params.lastName.trim(),
      passwordHash: null,
      identityId: params.identityId.trim(),
      isActive: true,
      createdAtUtc: params.createdAtUtc,
      roles: [params.initialRole],
    });

    user.raise({
      id: newUuid(),
      eventType: "Users.UserRegisteredDomainEvent",
      occurredOnUtc: params.createdAtUtc,
      userId: user.id,
    } satisfies UserRegisteredDomainEvent);

    return Result.ok(user);
  }

  public static rehydrate(props: UserProps): User {
    return new User({
      ...props,
      roles: [...props.roles],
    });
  }

  public linkExternalIdentity(identityId: string): void {
    if (identityId && identityId.trim().length > 0) {
      this.props.identityId = identityId.trim();
    }
  }

  public updateProfile(firstName: string, lastName: string, occurredOnUtc: Date = new Date()): Result<void> {
    const trimmedFirst = firstName.trim();
    const trimmedLast = lastName.trim();

    if (this.props.firstName === trimmedFirst && this.props.lastName === trimmedLast) {
      return Result.ok();
    }

    this.props.firstName = trimmedFirst;
    this.props.lastName = trimmedLast;

    this.raise({
      id: newUuid(),
      eventType: "Users.UserProfileUpdatedDomainEvent",
      occurredOnUtc,
      userId: this.props.id,
      email: this.props.email,
      firstName: trimmedFirst,
      lastName: trimmedLast,
    } satisfies UserProfileUpdatedDomainEvent);

    return Result.ok();
  }

  public setSingleRole(role: Role): void {
    this.props.roles = [role];
  }

  public deactivate(): void {
    this.props.isActive = false;
  }

  public activate(): void {
    this.props.isActive = true;
  }
}
