import { CatalogDb, isCategorySlugConflict } from "../database/catalog-db.js";
import { type DomainError, Errors, Result } from "../../../common/domain/index.js";
import { SLUG_OR_SKU_REGEX } from "./validation.js";
import { type Clock, Validator } from "../../../common/kernel.js";
import { CatalogErrors, Category } from "../domain/index.js";
import type { Hono } from "hono";
import { type AppHttpEnv, parseJsonBody, requirePermission, resultProblemResponse } from "../../../common/web/api-results.js";
import { CATALOG_MODIFY_PERMISSION } from "./permissions.js";

export interface CreateCategoryCommand {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
}

export function validateCreateCategory(cmd: CreateCategoryCommand): readonly DomainError[] {
  const v = new Validator();
  v.notEmpty("Slug", cmd.slug).maxLength("Slug", cmd.slug, 80).format("Slug", SLUG_OR_SKU_REGEX.test(cmd.slug ?? ""));
  v.notEmpty("Name", cmd.name).maxLength("Name", cmd.name, 120);
  v.maxLength("Description", cmd.description, 500);
  return v.errors;
}

export class CreateCategoryCommandHandler {
  public constructor(
    private readonly deps: {
  db: CatalogDb;
  clock: Clock;
},
  ) {}

  public async handle(command: CreateCategoryCommand): Promise<Result<string>> {
    const failures = validateCreateCategory(command);
    if (failures.length > 0) {
      return Result.fail<string>(Errors.validation(failures));
    }

    const slug = command.slug.trim().toLowerCase();
    try {
      return await this.create(command, slug);
    } catch (error) {
      // A concurrent create of the same slug committed between the check and the insert.
      if (isCategorySlugConflict(error)) {
        return Result.fail<string>(CatalogErrors.categorySlugAlreadyExists);
      }
      throw error;
    }
  }

  private create(command: CreateCategoryCommand, slug: string): Promise<Result<string>> {
    return this.deps.db.runInTransaction(async (tx) => {
      if (await tx.categoryExistsBySlug(slug)) {
        return Result.fail<string>(CatalogErrors.categorySlugAlreadyExists);
      }

      const catResult = Category.create({
        slug,
        name: command.name,
        description: command.description,
        createdAtUtc: this.deps.clock(),
      });
      if (catResult.isFailure) {
        return Result.fail<string>(catResult.error);
      }

      await tx.insertCategory(catResult.value);
      return Result.ok(catResult.value.id);
    });
  }
}

export function registerCreateCategoryEndpoint(
  router: Hono<AppHttpEnv>,
  deps: {
    readonly createCategoryHandler: CreateCategoryCommandHandler;
  },
): void {
  router.post("/api/catalog/categories", requirePermission(CATALOG_MODIFY_PERMISSION), async (c) => {
    const bodyResult = await parseJsonBody<{
      slug?: string;
      name?: string;
      description?: string | null;
    }>(c, { slug: "string", name: "string", description: "string" });
    if (bodyResult.isFailure) {
      return resultProblemResponse(c, bodyResult);
    }

    const result = await deps.createCategoryHandler.handle({
      slug: bodyResult.value.slug ?? "",
      name: bodyResult.value.name ?? "",
      description: bodyResult.value.description ?? "",
    });
    if (result.isFailure) {
      return resultProblemResponse(c, result);
    }

    return c.json({ categoryId: result.value }, 201, {
      Location: `/api/catalog/categories/${result.value}`,
    });
  });
}
