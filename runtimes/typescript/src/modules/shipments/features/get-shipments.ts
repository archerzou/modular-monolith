import type { ShipmentItemResponse } from "./shipment-row.js";
import type { ShipmentResponse } from "./shipment-row.js";
import type { DbQueryExecutor } from "../../../common/database.js";
import { Result } from "../../../common/domain/index.js";
import { createPagedList, normalizePaging, type PagedList, pagingFromQuery } from "../../../common/kernel.js";
import { mapShipmentHead, type ShipmentHeadSqlRow } from "./shipment-row.js";
export type { ShipmentItemResponse, ShipmentResponse } from "./shipment-row.js";
import type { Hono } from "hono";
import { type AppHttpEnv, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { SHIPMENTS_MANAGE_PERMISSION, SHIPMENTS_READ_PERMISSION } from "./permissions.js";

export interface GetShipmentsQuery {
  readonly customerId?: string | null;
  readonly status?: string | null;
  readonly page?: number;
  readonly pageSize?: number;
}



export class GetShipmentsQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: GetShipmentsQuery): Promise<Result<PagedList<ShipmentResponse>>> {
    const status = query.status && query.status.trim().length > 0 ? query.status.trim() : null;
    const { page, pageSize, offset } = normalizePaging(query.page, query.pageSize);
    const params: unknown[] = [];
    const filters: string[] = [];
    if (status !== null) {
      params.push(status);
      filters.push(`s.status = $${params.length}::varchar`);
    }
    if (query.customerId) {
      params.push(query.customerId);
      filters.push(`s.customer_id = $${params.length}::uuid`);
    }
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    params.push(pageSize, offset);

    // The count, the page and each shipment's lines in one statement: one pooled connection and one round trip.
    // A page past the end still returns the count row, with NULL shipment columns.
    const sql = `
      SELECT t.total_count, p.*,
        (SELECT json_agg(json_build_object(
                  'id', si.id, 'productId', si.product_id, 'sku', si.sku,
                  'productName', si.product_name, 'quantity', si.quantity
                ) ORDER BY si.sku)
         FROM shipments.shipment_items si
         WHERE si.shipment_id = p.id) AS items
      FROM (
        SELECT COUNT(*)::int AS total_count
        FROM shipments.shipments s
        ${where}
      ) t
      LEFT JOIN (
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
        ${where}
        ORDER BY s.created_at_utc DESC, s.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      ) p ON true
      ORDER BY p.created_at_utc DESC, p.id DESC
    `;
    const rows = await this.db.query<
      ShipmentHeadSqlRow & { total_count: number; items: ShipmentItemResponse[] | null }
    >(sql, params);
    const totalCount = Number(rows[0]?.total_count ?? 0);
    const items = rows.filter((r) => r.id !== null).map((r) => mapShipmentHead(r, r.items ?? []));
    return Result.ok(createPagedList(items, page, pageSize, totalCount));
  }
}

export function registerGetShipmentsEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly getShipmentsHandler: GetShipmentsQueryHandler;
  },
): void {
  router.get("/api/shipments", requirePermission(SHIPMENTS_READ_PERMISSION), async (c) => {
    const status = c.req.query("status") ?? null;
    const principal = c.get("principal");
    if (!principal) return c.body(null, 401);
    const customerId = principal.permissions.has(SHIPMENTS_MANAGE_PERMISSION) ? null : principal.userId;
    const result = await deps.getShipmentsHandler.handle({
      customerId,
      status,
      ...pagingFromQuery((name) => c.req.query(name)),
    });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
