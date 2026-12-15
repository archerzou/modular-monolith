import { CatalogDb } from "../database/catalog-db.js";
import { type Clock, type DomainEventHandler, isValidUuid, Validator } from "../../../common/kernel.js";
import { type IEventBus } from "../../../common/event-bus/events.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { CatalogErrors, type ProductDiscontinuedDomainEvent } from "../domain/index.js";
import { createProductDiscontinuedIntegrationEvent } from "../contracts/product-discontinued-integration-event.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { CATALOG_MODIFY_PERMISSION } from "./permissions.js";

export interface DiscontinueProductCommand {
  readonly productId: string;
}

export function validateDiscontinueProduct(cmd: DiscontinueProductCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("ProductId", cmd.productId);
  return v.errors;
}

export class DiscontinueProductCommandHandler {
  public constructor(
    private readonly deps: {
  db: CatalogDb;
  clock: Clock;
},
  ) {}

  public async handle(command: DiscontinueProductCommand): Promise<Result<void>> {
    const failures = validateDiscontinueProduct(command);
    if (failures.length > 0) {
      return Result.fail<void>(Errors.validation(failures));
    }

    return this.deps.db.runInTransaction(async (tx) => {
      const product = await tx.getProduct(command.productId);
      if (!product) {
        return Result.fail(CatalogErrors.productNotFound(command.productId));
      }

      const res = product.discontinue(this.deps.clock());
      if (res.isFailure) {
        return res;
      }

      await tx.updateProduct(product);
      return Result.ok();
    });
  }
}

export function createProductDiscontinuedDomainEventHandler(deps: {
  eventBus: IEventBus;
}): DomainEventHandler<ProductDiscontinuedDomainEvent> {
  return {
    handlerName: "Catalog.ProductDiscontinuedDomainEventHandler",
    eventType: "Catalog.ProductDiscontinuedDomainEvent",
    async handle(domainEvent: ProductDiscontinuedDomainEvent): Promise<void> {
      await deps.eventBus.publish(
        createProductDiscontinuedIntegrationEvent({
          id: domainEvent.id,
          occurredOnUtc: domainEvent.occurredOnUtc,
          productId: domainEvent.productId,
          sku: domainEvent.sku,
        }),
      );
    },
  };
}

export function registerDiscontinueProductEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly discontinueProductHandler: DiscontinueProductCommandHandler;
  },
): void {
  router.post(
    "/api/catalog/products/:id/discontinue",
    requirePermission(CATALOG_MODIFY_PERMISSION),
    async (c) => {
      const id = c.req.param("id");
      if (!isValidUuid(id)) {
        return c.body(null, 404);
      }

      const result = await deps.discontinueProductHandler.handle({ productId: id });
      if (result.isFailure) {
        return resultProblemResponse(c, result);
      }
      return c.body(null, 204);
    },
  );
}
