import { CatalogDb, isSkuConflict } from "../database/catalog-db.js";
import { type Clock, Validator } from "../../../common/kernel.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { SLUG_OR_SKU_REGEX } from "./validation.js";
import { CatalogErrors, Product } from "../domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { CATALOG_MODIFY_PERMISSION } from "./permissions.js";

export interface CreateProductCommand {
  readonly categoryId: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string;
  readonly unitPrice: number;
  readonly currency: string;
  readonly weightGrams: number;
  readonly publishImmediately: boolean;
}

export function validateCreateProduct(cmd: CreateProductCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmptyUuid("CategoryId", cmd.categoryId);
  v.notEmpty("Sku", cmd.sku).maxLength("Sku", cmd.sku, 40).format("Sku", SLUG_OR_SKU_REGEX.test(cmd.sku ?? ""));
  v.notEmpty("Name", cmd.name).maxLength("Name", cmd.name, 200);
  v.maxLength("Description", cmd.description, 2000);
  v.greaterThan("UnitPrice", cmd.unitPrice, 0);
  v.notEmpty("Currency", cmd.currency).length("Currency", cmd.currency, 3);
  v.greaterThan("WeightGrams", cmd.weightGrams, 0);
  return v.errors;
}

export class CreateProductCommandHandler {
  public constructor(
    private readonly deps: {
  db: CatalogDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CreateProductCommand): Promise<Result<string>> {
    const failures = validateCreateProduct(command);
    if (failures.length > 0) {
      return Result.fail<string>(Errors.validation(failures));
    }

    const normalizedSku = command.sku.trim().toUpperCase();
    try {
      return await this.create(command, normalizedSku);
    } catch (error) {
      // A concurrent create of the same SKU committed between the check and the insert.
      if (isSkuConflict(error)) {
        return Result.fail<string>(CatalogErrors.duplicateSku(normalizedSku));
      }
      throw error;
    }
  }

  private create(command: CreateProductCommand, normalizedSku: string): Promise<Result<string>> {
    return this.deps.db.runInTransaction(async (tx) => {
      const category = await tx.getCategory(command.categoryId);
      if (!category) {
        return Result.fail<string>(CatalogErrors.categoryNotFound(command.categoryId));
      }

      if (await tx.productExistsBySku(normalizedSku)) {
        return Result.fail<string>(CatalogErrors.duplicateSku(normalizedSku));
      }

      const now = this.deps.clock();
      const draftResult = Product.createDraft({
        categoryId: command.categoryId,
        sku: normalizedSku,
        name: command.name,
        description: command.description,
        unitPrice: command.unitPrice,
        currency: command.currency,
        weightGrams: command.weightGrams,
        createdAtUtc: now,
      });

      if (draftResult.isFailure) {
        return Result.fail<string>(draftResult.error);
      }

      const product = draftResult.value;
      if (command.publishImmediately) {
        const pubResult = product.publish(now);
        if (pubResult.isFailure) {
          return Result.fail<string>(pubResult.error);
        }
      }

      await tx.insertProduct(product);
      return Result.ok(product.id);
    });
  }
}

export function registerCreateProductEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly createProductHandler: CreateProductCommandHandler;
  },
): void {
  router.post("/api/catalog/products", requirePermission(CATALOG_MODIFY_PERMISSION), async (c) => {
    const bodyResult = await parseJsonBody<{
      categoryId?: string;
      sku?: string;
      name?: string;
      description?: string | null;
      unitPrice?: number;
      currency?: string | null;
      weightGrams?: number;
      publishImmediately?: boolean;
    }>(c, { categoryId: "uuid", sku: "string", name: "string", description: "string", unitPrice: "number", currency: "string", weightGrams: "integer", publishImmediately: "boolean" });
    if (bodyResult.isFailure) {
      return resultProblemResponse(c, bodyResult);
    }

    const b = bodyResult.value;
    const result = await deps.createProductHandler.handle({
      categoryId: b.categoryId ?? "",
      sku: b.sku ?? "",
      name: b.name ?? "",
      description: b.description ?? "",
      unitPrice: b.unitPrice ?? 0,
      currency: b.currency ?? "",
      weightGrams: b.weightGrams ?? 0,
      publishImmediately: b.publishImmediately ?? true,
    });

    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }

    return c.json({ productId: result.value }, 201, {
      Location: `/api/catalog/products/${result.value}`,
    });
  });
}
