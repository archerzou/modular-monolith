import type { ProductSnapshot } from "./product-snapshot.js";

export interface ICatalogPublicApi {
  getActiveProductsByIds(
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, ProductSnapshot>>;
}
