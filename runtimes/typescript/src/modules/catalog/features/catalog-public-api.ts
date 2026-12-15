import type { PgPool } from "../../../common/database.js";
import type { ICatalogPublicApi } from "../contracts/catalog-public-api.js";
import type { ProductSnapshot } from "../contracts/product-snapshot.js";

export class PgCatalogPublicApi implements ICatalogPublicApi {
  private readonly pool: PgPool;

  public constructor(pool: PgPool) {
    this.pool = pool;
  }

  public async getActiveProductsByIds(
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, ProductSnapshot>> {
    if (productIds.length === 0) {
      return new Map();
    }

    const res = await this.pool.query<{
      id: string;
      sku: string;
      name: string;
      unit_price: string | number;
      currency: string;
      weight_grams: number | string;
    }>(
      `SELECT id, sku, name, unit_price, currency, weight_grams
       FROM catalog.products
       WHERE id = ANY($1::uuid[]) AND status = 'Active'`,
      [[...productIds]],
    );

    const map = new Map<string, ProductSnapshot>();
    for (const row of res.rows) {
      map.set(row.id.toLowerCase(), {
        productId: row.id,
        sku: row.sku,
        name: row.name,
        unitPrice: Number(row.unit_price),
        currency: row.currency,
        weightGrams: Number(row.weight_grams),
      });
    }
    return map;
  }
}
