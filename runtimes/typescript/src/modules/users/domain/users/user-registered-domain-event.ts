import type { IDomainEvent } from "../../../../common/domain/index.js";

export interface UserRegisteredDomainEvent extends IDomainEvent {
  readonly eventType: "Users.UserRegisteredDomainEvent";
  readonly userId: string;
}
