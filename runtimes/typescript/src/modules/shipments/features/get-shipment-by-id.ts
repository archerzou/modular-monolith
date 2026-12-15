import { type DbQueryExecutor } from "../../../common/database.js";
import { isValidUuid } from "../../../common/kernel.js";
import { Result } from "../../../common/domain/index.js";
import { ShipmentErrors } from "../domain/index.js";
import { mapShipmentHead, type ShipmentHeadSqlRow, type ShipmentItemSqlRow } from "./shipment-row.js";
import type { ShipmentItemResponse, ShipmentResponse } from "./get-shipments.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { SHIPMENTS_MANAGE_PERMISSION, SHIPMENTS_READ_PERMISSION } from "./permissions.js";

export interface GetShipmentByIdQuery {
  readonly customerId?: string | null;
  readonly shipmentId: string;
}

export class GetShipmentByIdQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetShipmentByIdQuery): Promise<Result<ShipmentResponse>> {
    const headSql = `
      SELECT
        s.id,
        s.shipment_number,
        s.order_id,
        s.order_number,
        s.recipient_name,
        s.shipping_street,
        s.shipping_city,
        s.shipping_country,
        s.shipping_postal_code,
        s.status,
        s.carrier,
        s.tracking_code,
        s.created_at_utc,
        s.dispatched_at_utc,
        s.delivered_at_utc
      FROM shipments.shipments s
      WHERE s.id = $1::uuid AND ($2::uuid IS NULL OR s.customer_id = $2)
    `;
    const headRows = await this.db.query<ShipmentHeadSqlRow>(headSql, [query.shipmentId, query.customerId ?? null]);
    const head = headRows[0];
    if (!head) {
      return Result.fail<ShipmentResponse>(ShipmentErrors.notFound(query.shipmentId));
    }

    const itemsSql = `
      SELECT
        si.shipment_id,
        si.id,
        si.product_id,
        si.sku,
        si.product_name,
        si.quantity
      FROM shipments.shipment_items si
      WHERE si.shipment_id = $1::uuid
      ORDER BY si.sku ASC
    `;
    const itemRows = await this.db.query<ShipmentItemSqlRow>(itemsSql, [query.shipmentId]);
    const items: ShipmentItemResponse[] = itemRows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      sku: r.sku,
      productName: r.product_name,
      quantity: Number(r.quantity),
    }));

    return Result.ok(mapShipmentHead(head, items));
  }
}

export function registerGetShipmentByIdEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getShipmentByIdHandler: GetShipmentByIdQueryHandler;
  },
): void {
  router.get("/api/shipments/:id", requirePermission(SHIPMENTS_READ_PERMISSION), async (c) => {
    const id = c.req.param("id");
    if (!isValidUuid(id)) {
      return c.body(null, 404);
    }
    const principal = c.get("principal");
    if (!principal) return c.body(null, 401);
    const customerId = principal.permissions.has(SHIPMENTS_MANAGE_PERMISSION) ? null : principal.userId;
    const result = await deps.getShipmentByIdHandler.handle({ customerId, shipmentId: id });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
