import { type DomainError, Errors, type IDomainEvent } from "./domain/index.js";

/** Returns the current time. Tests pass a fixed function; production uses systemClock. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

export interface PagedList<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number;
  readonly hasNextPage: boolean;
  readonly hasPreviousPage: boolean;
}

/** The range of a PostgreSQL `integer` (and a .NET `int`): request integers outside it are refused. */
export const INT32_MIN = -2_147_483_648;
export const INT32_MAX = 2_147_483_647;

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/** Clamps a requested page to 1..INT32_MAX (a page past the end is empty) and the page size to 1..MAX_PAGE_SIZE. */
export function normalizePaging(
  page: number | undefined,
  pageSize: number | undefined,
): { readonly page: number; readonly pageSize: number; readonly offset: number } {
  const p = Math.min(INT32_MAX, Math.max(1, Math.trunc(Number.isFinite(page) ? (page as number) : 1)));
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number.isFinite(pageSize) ? (pageSize as number) : DEFAULT_PAGE_SIZE)));
  return { page: p, pageSize: size, offset: (p - 1) * size };
}

/** Reads ?page= and ?pageSize= from a query string, defaulting to page 1 of DEFAULT_PAGE_SIZE. */
export function pagingFromQuery(query: (name: string) => string | undefined): { page: number; pageSize: number } {
  const page = Number.parseInt(query("page") ?? "", 10);
  const pageSize = Number.parseInt(query("pageSize") ?? "", 10);
  return { page: Number.isFinite(page) ? page : 1, pageSize: Number.isFinite(pageSize) ? pageSize : DEFAULT_PAGE_SIZE };
}

export function createPagedList<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
  totalCount: number,
): PagedList<T> {
  return {
    items,
    page,
    pageSize,
    totalCount,
    hasNextPage: page * pageSize < totalCount,
    hasPreviousPage: page > 1,
  };
}

export interface DomainEventHandler<TEvent extends IDomainEvent = IDomainEvent> {
  readonly handlerName: string;
  readonly eventType: string;
  handle(domainEvent: TEvent): Promise<void>;
}


const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Longest email address any validator accepts; longer input is rejected before it is scanned. */
export const MAX_EMAIL_LENGTH = 256;

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

/** One `@` with text on both sides, no whitespace, and a dot inside the domain. Runs in linear time. */
export function isValidEmail(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const email = value.trim();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH || /\s/.test(email)) {
    return false;
  }
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) {
    return false;
  }
  return email.slice(at + 2, -1).includes(".");
}

/**
 * Checks every field and keeps at most one error per field: the first rule that fails, coded `<Field>.<Rule>`.
 * Check rules in the order NotEmpty, length, format, numeric (conformance spec §5.1).
 */
export class Validator {
  private readonly failures: DomainError[] = [];
  private readonly failedFields = new Set<string>();

  public rule(field: string, rule: string, ok: boolean, description: string): this {
    if (!ok && !this.failedFields.has(field)) {
      this.failedFields.add(field);
      this.failures.push(Errors.validationItem(`${field}.${rule}`, description));
    }
    return this;
  }

  public notEmpty(field: string, value: string | null | undefined): this {
    return this.rule(field, "NotEmpty", (value ?? "").trim().length > 0, `'${field}' must not be empty.`);
  }

  public notEmptyUuid(field: string, value: string | null | undefined): this {
    const ok = isValidUuid(value) && !/^[0-]+$/.test(value);
    return this.rule(field, "NotEmpty", ok, `'${field}' must not be empty.`);
  }

  public minLength(field: string, value: string | null | undefined, minimum: number): this {
    return this.rule(field, "MinLength", [...(value ?? "")].length >= minimum, `'${field}' must be at least ${minimum} characters.`);
  }

  public maxLength(field: string, value: string | null | undefined, maximum: number): this {
    return this.rule(field, "MaxLength", [...(value ?? "")].length <= maximum, `'${field}' must be ${maximum} characters or fewer.`);
  }

  public length(field: string, value: string | null | undefined, exact: number): this {
    return this.rule(field, "Length", [...(value ?? "")].length === exact, `'${field}' must be ${exact} characters.`);
  }

  public format(field: string, ok: boolean): this {
    return this.rule(field, "InvalidFormat", ok, `'${field}' is not in the correct format.`);
  }

  public greaterThan(field: string, value: number, limit: number): this {
    return this.rule(field, "GreaterThan", value > limit, `'${field}' must be greater than ${limit}.`);
  }

  public greaterThanOrEqual(field: string, value: number, limit: number): this {
    return this.rule(field, "GreaterThanOrEqual", value >= limit, `'${field}' must be greater than or equal to ${limit}.`);
  }

  public lessThanOrEqual(field: string, value: number, limit: number): this {
    return this.rule(field, "LessThanOrEqual", value <= limit, `'${field}' must be less than or equal to ${limit}.`);
  }

  public between(field: string, value: number, minimum: number, maximum: number): this {
    return this.rule(field, "OutOfRange", value >= minimum && value <= maximum, `'${field}' must be between ${minimum} and ${maximum}.`);
  }

  public get errors(): readonly DomainError[] {
    return this.failures;
  }
}

export class AppError extends Error {
  public readonly domainError: DomainError;
  public readonly operationName: string;

  public constructor(operationName: string, domainError: DomainError) {
    super(`Application operation '${operationName}' failed with '${domainError.code}': ${domainError.description}`);
    this.name = "AppError";
    this.operationName = operationName;
    this.domainError = domainError;
  }
}
