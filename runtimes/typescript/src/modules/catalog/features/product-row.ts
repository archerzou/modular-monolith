import { toIsoUtc } from "../../../common/timestamps.js";
export interface ProductResponse {
  readonly id: string;
  readonly categoryId: string;
  readonly categoryName: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly unitPrice: number;
  readonly currency: string;
  readonly weightGrams: number;
  readonly status: string;
  readonly createdAtUtc: string;
  readonly updatedAtUtc: string;
}


export interface ProductSqlRow extends Record<string, unknown> {
  id: string;
  category_id: string;
  category_name: string;
  sku: string;
  name: string;
  description: string;
  unit_price: string | number;
  currency: string;
  weight_grams: number | string;
  status: string;
  created_at_utc: Date | string;
  updated_at_utc: Date | string;
}

export function mapProductRow(row: ProductSqlRow): ProductResponse {
  return {
    id: row.id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    sku: row.sku,
    name: row.name,
    description: row.description,
    unitPrice: Number(row.unit_price),
    currency: row.currency,
    weightGrams: Number(row.weight_grams),
    status: row.status,
    createdAtUtc: toIsoUtc(row.created_at_utc),
    updatedAtUtc: toIsoUtc(row.updated_at_utc),
  };
}
