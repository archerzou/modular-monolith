import { OrdersDb } from "../database/orders-db.js";
import { type Clock, type DomainEventHandler, isValidUuid, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { type OrderCancelledDomainEvent, OrderErrors } from "../domain/index.js";
import { createOrderCancelledIntegrationEvent } from "../contracts/order-cancelled-integration-event.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { ORDERS_CREATE_PERMISSION, ORDERS_MANAGE_PERMISSION } from "./permissions.js";

export interface CancelOrderCommand {
  readonly orderId: string;
  readonly customerId?: string | null;
  readonly reason: string;
}

export function validateCancelOrder(cmd: CancelOrderCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("OrderId", cmd.orderId);
  v.maxLength("Reason", cmd.reason, 500);
  return v.errors;
}

export class CancelOrderCommandHandler {
  public constructor(
    private readonly deps: {
  db: OrdersDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CancelOrderCommand): Promise<Result<void>> {
    const failures = validateCancelOrder(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const order = await tx.getOrder(command.orderId);
      if (!order || (command.customerId && order.customerId !== command.customerId)) {
        return Result.fail(OrderErrors.notFound(command.orderId));
      }

      const res = order.cancel(command.reason, this.deps.clock());
      if (res.isFailure) {
        return res;
      }

      await tx.updateOrder(order);
      return Result.ok();
    });
  }
}

export function createOrderCancelledDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<OrderCancelledDomainEvent> {
  return {
    handlerName: "Orders.OrderCancelledDomainEventHandler",
    eventType: "Orders.OrderCancelledDomainEvent",
    async handle(domainEvent: OrderCancelledDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createOrderCancelledIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          orderId: domainEvent.orderId,
          orderNumber: domainEvent.orderNumber,
          reason: domainEvent.reason,
        }),
      );
    },
  };
}

export function registerCancelOrderEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly cancelOrderHandler: CancelOrderCommandHandler;
  },
): void {
  router.post(
    "/api/orders/:id/cancel",
    requirePermission(ORDERS_CREATE_PERMISSION),
    async (c) => {
      const id = c.req.param("id");
      if (!isValidUuid(id)) {
        return c.body(null, 404);
      }

      const bodyResult = await parseJsonBody<{ reason?: string | null }>(c, { reason: "string" }, true);
      if (bodyResult.isFailure) {
        return resultProblemResponse(c, bodyResult);
      }

      const principal = c.get("principal");
      if (!principal) return c.body(null, 401);
      const customerId = principal.permissions.has(ORDERS_MANAGE_PERMISSION) ? null : principal.userId;
      const result = await deps.cancelOrderHandler.handle({
        customerId,
        orderId: id,
        reason: bodyResult.value.reason ?? "Cancelled via API",
      });

      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}
