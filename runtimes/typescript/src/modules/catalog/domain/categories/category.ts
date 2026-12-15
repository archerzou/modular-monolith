import { Entity, Errors, newUuid, Result } from "../../../../common/domain/index.js";

export interface CategoryProps {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly createdAtUtc: Date;
}

export class Category extends Entity {
  private readonly props: CategoryProps;

  private constructor(props: CategoryProps) {
    super();
    this.props = props;
  }

  public get id(): string {
    return this.props.id;
  }
  public get slug(): string {
    return this.props.slug;
  }
  public get name(): string {
    return this.props.name;
  }
  public get description(): string {
    return this.props.description;
  }
  public get createdAtUtc(): Date {
    return this.props.createdAtUtc;
  }

  public static create(params: {
    slug: string;
    name: string;
    description: string;
    createdAtUtc: Date;
  }): Result<Category> {
    if (!params.slug || params.slug.trim().length === 0 || !params.name || params.name.trim().length === 0) {
      return Result.fail<Category>(
        Errors.problem("Catalog.InvalidCategory", "Category slug and name are required."),
      );
    }

    return Result.ok(
      new Category({
        id: newUuid(),
        slug: params.slug.trim().toLowerCase(),
        name: params.name.trim(),
        description: params.description.trim(),
        createdAtUtc: params.createdAtUtc,
      }),
    );
  }

  public static rehydrate(props: CategoryProps): Category {
    return new Category({ ...props });
  }
}
