import { AppError } from "../../../common/kernel.js";
import type { IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import type { UserProfileUpdatedIntegrationEvent } from "../../users/contracts/index.js";
import type { UpsertCustomerCommandHandler } from "./upsert-customer.js";

export function createOrdersUserProfileUpdatedIntegrationEventHandler(
  handler: UpsertCustomerCommandHandler,
): IIntegrationEventHandler<UserProfileUpdatedIntegrationEvent> {
  return {
    handlerTypeName: "UserProfileUpdatedIntegrationEventHandler",
    async handle(integrationEvent: UserProfileUpdatedIntegrationEvent): Promise<void> {
      const res = await handler.handle({
        customerId: integrationEvent.userId,
        email: integrationEvent.email,
        firstName: integrationEvent.firstName,
        lastName: integrationEvent.lastName,
        profileUpdatedAtUtc: integrationEvent.occurredOnUtc,
      });
      if (res.isFailure) {
        throw new AppError("UpsertCustomerCommand", res.error);
      }
    },
  };
}
