import { ShipmentsDb } from "../database/shipments-db.js";
import { type Clock, isValidUuid, Validator } from "../../../common/kernel.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { type ShipmentFulfilmentStartedDomainEvent } from "../domain/index.js";
import { createShipmentFulfilmentStartedIntegrationEvent } from "../contracts/shipment-fulfilment-started-integration-event.js";
import type { DomainEventHandler } from "../../../common/kernel.js";
import type { IEventBus } from "../../../common/event-bus/events.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { SHIPMENTS_MANAGE_PERMISSION } from "./permissions.js";

export interface StartShipmentPickingCommand {
  readonly shipmentId: string;
}

export function validateStartShipmentPicking(cmd: StartShipmentPickingCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ShipmentId", cmd.shipmentId);
  return v.errors;
}

export class StartShipmentPickingCommandHandler {
  public constructor(
    private readonly deps: {
  db: ShipmentsDb;
  clock: Clock;
},
  ) {}

  public async handle(command: StartShipmentPickingCommand): Promise<Result<void>> {
    const failures = validateStartShipmentPicking(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.changeShipment(command.shipmentId, (shipment) => shipment.startPicking(this.deps.clock()));
  }
}

export function registerStartShipmentPickingEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly startPickingHandler: StartShipmentPickingCommandHandler;
  },
): void {
  router.post(
    "/api/shipments/:id/start-picking",
    requirePermission(SHIPMENTS_MANAGE_PERMISSION),
    async (c) => {
      const id = c.req.param("id");
      if (!isValidUuid(id)) {
        return c.body(null, 404);
      }
      const result = await deps.startPickingHandler.handle({ shipmentId: id });
      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}

export function createShipmentFulfilmentStartedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<ShipmentFulfilmentStartedDomainEvent> {
  return {
    handlerName: "Shipments.ShipmentFulfilmentStartedDomainEventHandler",
    eventType: "Shipments.ShipmentFulfilmentStartedDomainEvent",
    async handle(domainEvent: ShipmentFulfilmentStartedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createShipmentFulfilmentStartedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          shipmentId: domainEvent.shipmentId,
          shipmentNumber: domainEvent.shipmentNumber,
          orderId: domainEvent.orderId,
        }),
      );
    },
  };
}
