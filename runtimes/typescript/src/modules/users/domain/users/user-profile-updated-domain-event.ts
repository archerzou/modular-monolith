import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface UserProfileUpdatedDomainEvent extends IDomainEvent {
  readonly eventType: "Users.UserProfileUpdatedDomainEvent";
  readonly userId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
}
