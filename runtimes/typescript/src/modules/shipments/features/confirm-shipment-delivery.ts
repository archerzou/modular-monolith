import { ShipmentsDb } from "../database/shipments-db.js";
import { type Clock, type DomainEventHandler, isValidUuid, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { type ShipmentDeliveredDomainEvent } from "../domain/index.js";
import { createShipmentDeliveredIntegrationEvent } from "../contracts/shipment-delivered-integration-event.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { SHIPMENTS_MANAGE_PERMISSION } from "./permissions.js";

export interface ConfirmShipmentDeliveryCommand {
  readonly shipmentId: string;
}

export function validateConfirmShipmentDelivery(cmd: ConfirmShipmentDeliveryCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ShipmentId", cmd.shipmentId);
  return v.errors;
}

export class ConfirmShipmentDeliveryCommandHandler {
  public constructor(
    private readonly deps: {
  db: ShipmentsDb;
  clock: Clock;
},
  ) {}

  public async handle(command: ConfirmShipmentDeliveryCommand): Promise<Result<void>> {
    const failures = validateConfirmShipmentDelivery(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.changeShipment(command.shipmentId, (shipment) => shipment.confirmDelivery(this.deps.clock()));
  }
}

export function createShipmentDeliveredDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<ShipmentDeliveredDomainEvent> {
  return {
    handlerName: "Shipments.ShipmentDeliveredDomainEventHandler",
    eventType: "Shipments.ShipmentDeliveredDomainEvent",
    async handle(domainEvent: ShipmentDeliveredDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createShipmentDeliveredIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          shipmentId: domainEvent.shipmentId,
          shipmentNumber: domainEvent.shipmentNumber,
          orderId: domainEvent.orderId,
          deliveredAtUtc: domainEvent.deliveredAtUtc,
        }),
      );
    },
  };
}

export function registerConfirmShipmentDeliveryEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly confirmDeliveryHandler: ConfirmShipmentDeliveryCommandHandler;
  },
): void {
  router.post(
    "/api/shipments/:id/deliver",
    requirePermission(SHIPMENTS_MANAGE_PERMISSION),
    async (c) => {
      const id = c.req.param("id");
      if (!isValidUuid(id)) {
        return c.body(null, 404);
      }
      const result = await deps.confirmDeliveryHandler.handle({ shipmentId: id });
      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}
