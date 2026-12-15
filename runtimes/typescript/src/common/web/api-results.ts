import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AuthenticatedPrincipal } from "../auth/auth.js";
import { type DomainError, ErrorType, Errors, type Result, isValidationError } from "../domain/index.js";
import { INT32_MAX, INT32_MIN } from "../kernel.js";

export interface AppHttpEnv {
  Variables: {
    principal?: AuthenticatedPrincipal;
    authError?: "missing" | "invalid";
  };
}

export interface ProblemDetailsPayload {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly errors?: readonly DomainError[];
}

export function toProblemDetails(error: DomainError): {
  status: ContentfulStatusCode;
  body: ProblemDetailsPayload;
} {
  let status: ContentfulStatusCode = 500;
  let type = "https://tools.ietf.org/html/rfc7231#section-6.6.1";
  let title = "Server failure";
  let detail = "An unexpected error occurred.";

  switch (error.type) {
    case ErrorType.Validation:
      status = 400;
      type = "https://tools.ietf.org/html/rfc7231#section-6.5.1";
      title = error.code;
      detail = error.description;
      break;
    case ErrorType.Problem:
      status = 400;
      type = "https://tools.ietf.org/html/rfc7231#section-6.5.1";
      title = error.code;
      detail = error.description;
      break;
    case ErrorType.NotFound:
      status = 404;
      type = "https://tools.ietf.org/html/rfc7231#section-6.5.4";
      title = error.code;
      detail = error.description;
      break;
    case ErrorType.Conflict:
      status = 409;
      type = "https://tools.ietf.org/html/rfc7231#section-6.5.8";
      title = error.code;
      detail = error.description;
      break;
    case ErrorType.Failure:
      status = 500;
      type = "https://tools.ietf.org/html/rfc7231#section-6.6.1";
      title = "Server failure";
      detail = "An unexpected error occurred.";
      break;
  }

  const body: ProblemDetailsPayload = isValidationError(error)
    ? {
        type,
        title,
        status,
        detail,
        errors: error.errors,
      }
    : {
        type,
        title,
        status,
        detail,
      };

  return { status, body };
}

export function problemResponse(c: Context<AppHttpEnv>, error: DomainError): Response {
  const { status, body } = toProblemDetails(error);
  return c.json(body, status, {
    "Content-Type": "application/problem+json; charset=utf-8",
  });
}

export function resultProblemResponse<T>(c: Context<AppHttpEnv>, result: Result<T>): Response {
  if (result.isSuccess) {
    throw new Error("Cannot convert a successful Result into a ProblemDetails response.");
  }
  return problemResponse(c, result.error);
}

/**
 * The JSON type each request field must have. `string` fields accept null (it means ""); a trailing `?` lets a
 * number, boolean or UUID be null. An `integer` must fit in 32 bits, like the `integer` column it is stored in. A one-element array describes a list of objects.
 */
export type BodyField =
  | "string"
  | "number"
  | "number?"
  | "integer"
  | "integer?"
  | "boolean"
  | "uuid"
  | readonly [BodySchema];
export interface BodySchema {
  readonly [field: string]: BodyField;
}

const UUID_PATTERN = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function invalidJson(): Result<never> {
  return {
    isSuccess: false,
    isFailure: true,
    error: Errors.validation([
      Errors.validationItem("Request.InvalidJson", "The request body is not valid JSON for this endpoint."),
    ]),
  };
}

function fieldMatches(kind: BodyField, value: unknown): boolean {
  if (Array.isArray(kind)) {
    const [itemSchema] = kind as readonly [BodySchema];
    return value === null || (Array.isArray(value) && value.every((item) => readObject(item, itemSchema) !== undefined));
  }
  if (value === null) {
    return typeof kind === "string" && (kind === "string" || kind.endsWith("?"));
  }
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "number":
    case "number?":
      return typeof value === "number";
    case "integer":
    case "integer?":
      return Number.isInteger(value) && (value as number) >= INT32_MIN && (value as number) <= INT32_MAX;
    case "boolean":
      return typeof value === "boolean";
    default:
      return typeof value === "string" && UUID_PATTERN.test(value);
  }
}

/** Reads the schema's fields (matched case-insensitively), or undefined when one has the wrong JSON type. */
function readObject(value: unknown, schema: BodySchema): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const byLowerKey = new Map(Object.entries(value).map(([key, v]) => [key.toLowerCase(), v] as const));
  const result: Record<string, unknown> = {};
  for (const [field, kind] of Object.entries(schema)) {
    const lower = field.toLowerCase();
    if (!byLowerKey.has(lower)) {
      continue;
    }
    const fieldValue = byLowerKey.get(lower);
    if (!fieldMatches(kind, fieldValue)) {
      return undefined;
    }
    result[field] = Array.isArray(kind) && Array.isArray(fieldValue)
      ? fieldValue.map((item) => readObject(item, (kind as readonly [BodySchema])[0]))
      : fieldValue;
  }
  return result;
}

/**
 * Parses a JSON object body against `schema`. A missing body (unless `allowEmpty`), malformed JSON, or a field of
 * the wrong JSON type is a 400 `Request.InvalidJson` (spec §5.1). Missing fields stay undefined.
 */
export async function parseJsonBody<T extends Record<string, unknown>>(
  c: Context<AppHttpEnv>,
  schema: BodySchema,
  allowEmpty = false,
): Promise<Result<T>> {
  const rawText = await c.req.text();
  if (!rawText || rawText.trim().length === 0) {
    return allowEmpty ? { isSuccess: true, isFailure: false, value: {} as T } : invalidJson();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return invalidJson();
  }
  const value = readObject(parsed, schema);
  return value === undefined ? invalidJson() : { isSuccess: true, isFailure: false, value: value as T };
}

/** The largest request body any endpoint reads; a bigger one is refused before it is buffered. */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/** Answers 413 `Request.TooLarge` for a body over `maxBytes`, whether or not it declares a Content-Length. */
export function requestBodyLimit(maxBytes: number = MAX_REQUEST_BODY_BYTES): MiddlewareHandler<AppHttpEnv> {
  return bodyLimit({
    maxSize: maxBytes,
    onError: (c) =>
      c.json(
        {
          type: "https://tools.ietf.org/html/rfc9110#section-15.5.14",
          title: "Request.TooLarge",
          status: 413,
          detail: `The request body must be ${maxBytes} bytes or fewer.`,
        },
        413,
        { "Content-Type": "application/problem+json; charset=utf-8" },
      ),
  });
}

/** The 404 `General.NotFound` / 405 `General.MethodNotAllowed` body for an unknown route, method or path id. */
export function routingProblemResponse(status: 404 | 405): Response {
  const body =
    status === 405
      ? {
          type: "https://tools.ietf.org/html/rfc9110#section-15.5.6",
          title: "General.MethodNotAllowed",
          status,
          detail: "The HTTP method is not allowed for this resource.",
        }
      : {
          type: "https://tools.ietf.org/html/rfc9110#section-15.5.5",
          title: "General.NotFound",
          status,
          detail: "The requested resource was not found.",
        };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/problem+json; charset=utf-8" },
  });
}

/** True when `path` is mapped for some method other than `method`, so the request deserves a 405, not a 404. */
export function isMappedForAnotherMethod(
  routes: readonly { readonly method: string; readonly path: string }[],
  method: string,
  path: string,
): boolean {
  return routes.some((route) => {
    if (route.method === "ALL" || route.method === method) {
      return false;
    }
    const pattern = route.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:\w+/g, "[^/]+");
    return new RegExp(`^${pattern}$`).test(path);
  });
}

export function requirePermission(permission: string): MiddlewareHandler<AppHttpEnv> {
  return async (c, next) => {
    const principal = c.get("principal");
    if (!principal) {
      return c.body(null, 401);
    }
    if (!principal.permissions.has(permission)) {
      return c.body(null, 403);
    }
    await next();
    return;
  };
}
