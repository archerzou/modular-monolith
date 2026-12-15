import { isUniqueViolation, type PgPool, type SchemaTransactionContext, runInSchemaTransaction } from "../../../common/database.js";
import { Category, Product, type ProductStatus } from "../domain/index.js";
import { type OutboxWakeupSignal, insertOutboxMessages } from "../../../common/outbox/outbox.js";
import { CATALOG_SCHEMA } from "./schema.js";

interface ProductDbRow {
  id: string;
  category_id: string;
  sku: string;
  name: string;
  description: string;
  unit_price: string | number;
  currency: string;
  weight_grams: number | string;
  status: ProductStatus;
  created_at_utc: Date | string;
  updated_at_utc: Date | string;
}

/** True when `error` is a concurrent insert of the same category slug winning the unique index. */
export function isCategorySlugConflict(error: unknown): boolean {
  return isUniqueViolation(error, "ix_categories_slug");
}

/** True when `error` is a concurrent insert of the same SKU winning the unique index. */
export function isSkuConflict(error: unknown): boolean {
  return isUniqueViolation(error, "ix_products_sku");
}

/** The catalog module database: runs a unit of work inside one `catalog` schema transaction. */
export class CatalogDb {
  public constructor(
    private readonly pool: PgPool,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async runInTransaction<T>(work: (tx: CatalogTransaction) => Promise<T>): Promise<T> {
    return runInSchemaTransaction(this.pool, CATALOG_SCHEMA, (tx) => work(new CatalogTransaction(tx, this.wakeupSignal)));
  }
}

/** Reads and writes for one open `catalog` schema transaction. */
export class CatalogTransaction {
  private readonly schemaName = CATALOG_SCHEMA;

  public constructor(
    private readonly tx: SchemaTransactionContext,
    private readonly wakeupSignal: OutboxWakeupSignal,
  ) {}

  public async getCategory(id: string): Promise<Category | null> {
    const res = await this.tx.client.query<{
      id: string;
      slug: string;
      name: string;
      description: string;
      created_at_utc: Date | string;
    }>(
      `SELECT id, slug, name, description, created_at_utc
       FROM catalog.categories
       WHERE id = $1::uuid`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    return Category.rehydrate({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      createdAtUtc: new Date(row.created_at_utc),
    });
  }

  public async categoryExistsBySlug(slug: string): Promise<boolean> {
    const res = await this.tx.client.query(
      "SELECT 1 FROM catalog.categories WHERE slug = $1 LIMIT 1",
      [slug],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  public async insertCategory(category: Category): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)
       VALUES ($1, $2, $3, $4, $5)`,
      [category.id, category.slug, category.name, category.description, category.createdAtUtc],
    );
  }

  /** Loads the product and locks its row until the transaction ends, so concurrent commands apply in turn. */
  public async getProduct(id: string): Promise<Product | null> {
    const res = await this.tx.client.query<ProductDbRow>(
      `SELECT id, category_id, sku, name, description, unit_price, currency, weight_grams,
              status, created_at_utc, updated_at_utc
       FROM catalog.products
       WHERE id = $1::uuid
       FOR UPDATE`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    return Product.rehydrate({
      id: row.id,
      categoryId: row.category_id,
      sku: row.sku,
      name: row.name,
      description: row.description,
      unitPrice: Number(row.unit_price),
      currency: row.currency,
      weightGrams: Number(row.weight_grams),
      status: row.status,
      createdAtUtc: new Date(row.created_at_utc),
      updatedAtUtc: new Date(row.updated_at_utc),
    });
  }

  public async productExistsBySku(sku: string): Promise<boolean> {
    const res = await this.tx.client.query(
      "SELECT 1 FROM catalog.products WHERE sku = $1 LIMIT 1",
      [sku],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  public async insertProduct(product: Product): Promise<void> {
    await this.tx.client.query(
      `INSERT INTO catalog.products (
         id, category_id, sku, name, description, unit_price, currency,
         weight_grams, status, created_at_utc, updated_at_utc
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        product.id,
        product.categoryId,
        product.sku,
        product.name,
        product.description,
        product.unitPrice,
        product.currency,
        product.weightGrams,
        product.status,
        product.createdAtUtc,
        product.updatedAtUtc,
      ],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [product], this.wakeupSignal);
  }

  public async updateProduct(product: Product): Promise<void> {
    await this.tx.client.query(
      `UPDATE catalog.products
       SET name = $2,
           description = $3,
           unit_price = $4,
           weight_grams = $5,
           status = $6,
           updated_at_utc = $7
       WHERE id = $1::uuid`,
      [
        product.id,
        product.name,
        product.description,
        product.unitPrice,
        product.weightGrams,
        product.status,
        product.updatedAtUtc,
      ],
    );

    await insertOutboxMessages(this.tx, this.schemaName, [product], this.wakeupSignal);
  }
}
