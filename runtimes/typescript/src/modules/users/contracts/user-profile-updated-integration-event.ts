import type { IIntegrationEvent } from "../../../common/event-bus/events.js";

export interface UserProfileUpdatedIntegrationEvent extends IIntegrationEvent {
  readonly eventTypeName: "UserProfileUpdatedIntegrationEvent";
  readonly userId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
}

export function createUserProfileUpdatedIntegrationEvent(params: {
  id: string;
  occurredOnUtc: Date;
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
}): UserProfileUpdatedIntegrationEvent {
  return {
    id: params.id,
    eventTypeName: "UserProfileUpdatedIntegrationEvent",
    occurredOnUtc: params.occurredOnUtc,
    userId: params.userId,
    email: params.email,
    firstName: params.firstName,
    lastName: params.lastName,
  };
}
