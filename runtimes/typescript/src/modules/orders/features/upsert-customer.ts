import { OrdersDb } from "../database/orders-db.js";
import { type Clock, AppError } from "../../../common/kernel.js";
import { type IIntegrationEventHandler } from "../../../common/event-bus/events.js";
import { Result } from "../../../common/domain/index.js";
import { Customer } from "../domain/index.js";
import type { UserRegisteredIntegrationEvent } from "../../users/contracts/index.js";

export interface UpsertCustomerCommand {
  readonly customerId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  /** When the Users event that carries this profile occurred. */
  readonly profileUpdatedAtUtc: Date;
}

export class UpsertCustomerCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: UpsertCustomerCommand): Promise<Result<void>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const customer = Customer.create({
        id: command.customerId,
        email: command.email,
        firstName: command.firstName,
        lastName: command.lastName,
        createdAtUtc: this.deps.clock(),
      });
      await tx.upsertCustomerProfile(customer, command.profileUpdatedAtUtc);
      return Result.ok();
    });
  }
}

export function createOrdersUserRegisteredIntegrationEventHandler(
  handler: UpsertCustomerCommandHandler,
): IIntegrationEventHandler<UserRegisteredIntegrationEvent> {
  return {
    handlerTypeName: "UserRegisteredIntegrationEventHandler",
    async handle(integrationEvent: UserRegisteredIntegrationEvent): Promise<void> {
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
