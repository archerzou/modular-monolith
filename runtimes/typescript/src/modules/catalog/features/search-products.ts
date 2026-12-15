import { createPagedList, isValidUuid, type PagedList } from "../../../common/kernel.js";
import { type DbQueryExecutor } from "../../../common/database.js";
import { Errors, Result } from "../../../common/domain/index.js";
import { mapProductRow, type ProductSqlRow } from "./product-row.js";
import type { ProductResponse } from "./get-product-by-id.js";
import type { Hono } from "hono";
import { type AppHttpEnv, resultProblemResponse } from "../../../common/web/api-results.js";

export interface SearchProductsQuery {
  readonly searchTerm?: string | null;
  readonly categoryId?: string | null;
  readonly status?: string | null;
  readonly page?: number;
  readonly pageSize?: number;
}

export class SearchProductsQueryHandler {
  public constructor(
    private readonly db: DbQueryExecutor,
  ) {}

  public async handle(query: SearchProductsQuery): Promise<Result<PagedList<ProductResponse>>> {
    const page = Math.max(1, Math.trunc(query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.trunc(query.pageSize ?? 25)));
    const offset = (page - 1) * pageSize;

    const categoryId =
      query.categoryId && query.categoryId.trim().length > 0 ? query.categoryId.trim() : null;
    if (categoryId !== null && !isValidUuid(categoryId)) {
      return Result.fail<PagedList<ProductResponse>>(
        Errors.validation([
          Errors.validationItem("CategoryId.Invalid", "categoryId must be a valid UUID."),
        ]),
      );
    }

    const status = query.status && query.status.trim().length > 0 ? query.status.trim() : null;
    const searchPattern =
      query.searchTerm && query.searchTerm.trim().length > 0
        ? `%${query.searchTerm.trim()}%`
        : null;

    // Only the filters that apply go into the statement, so PostgreSQL plans each combination for what it does
    // instead of one plan full of `$n IS NULL OR ...` branches.
    const params: unknown[] = [];
    const filters: string[] = [];
    if (categoryId !== null) {
      params.push(categoryId);
      filters.push(`p.category_id = $${params.length}::uuid`);
    }
    if (status !== null) {
      params.push(status);
      filters.push(`p.status = $${params.length}::varchar`);
    }
    if (searchPattern !== null) {
      params.push(searchPattern);
      filters.push(`(p.name ILIKE $${params.length}::varchar OR p.sku ILIKE $${params.length}::varchar)`);
    }
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    params.push(pageSize, offset);
    const limit = `LIMIT $${params.length - 1} OFFSET $${params.length}`;

    // The count and the page in one statement: one round trip and one snapshot. A page past the end still
    // returns the count row, with NULL product columns.
    const sql = `
      SELECT t.total_count, p.*
      FROM (
        SELECT COUNT(*)::int AS total_count
        FROM catalog.products p
        ${where}
      ) t
      LEFT JOIN (
        SELECT
          p.id,
          p.category_id,
          c.name AS category_name,
          p.sku,
          p.name,
          p.description,
          p.unit_price,
          p.currency,
          p.weight_grams,
          p.status,
          p.created_at_utc,
          p.updated_at_utc
        FROM catalog.products p
        JOIN catalog.categories c ON c.id = p.category_id
        ${where}
        ORDER BY p.created_at_utc DESC
        ${limit}
      ) p ON true
      ORDER BY p.created_at_utc DESC
    `;
    // The best plan for a text search depends on the term (the trigram indexes for a selective one, a scan for a
    // broad one), so a search is planned for its term instead of reusing a prepared statement's generic plan.
    const rows = await this.db.query<ProductSqlRow & { total_count: number }>(sql, params, {
      prepare: searchPattern === null,
    });
    const totalCount = Number(rows[0]?.total_count ?? 0);
    const items = rows.filter((r) => r.id !== null).map(mapProductRow);

    return Result.ok(createPagedList(items, page, pageSize, totalCount));
  }
}

export function registerSearchProductsEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly searchProductsHandler: SearchProductsQueryHandler;
  },
): void {
  router.get("/api/catalog/products", async (c) => {
    const search = c.req.query("search") ?? null;
    const categoryId = c.req.query("categoryId") ?? null;
    const status = c.req.query("status") ?? null;
    const pageRaw = c.req.query("page");
    const pageSizeRaw = c.req.query("pageSize");

    const page = pageRaw ? Number.parseInt(pageRaw, 10) : 1;
    const pageSize = pageSizeRaw ? Number.parseInt(pageSizeRaw, 10) : 25;

    const result = await deps.searchProductsHandler.handle({
      searchTerm: search,
      categoryId,
      status,
      page: Number.isFinite(page) ? page : 1,
      pageSize: Number.isFinite(pageSize) ? pageSize : 25,
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }
    return c.json(result.value, 200);
  });
}
