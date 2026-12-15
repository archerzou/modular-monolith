export interface MappedRoute {
  readonly method: string;
  readonly path: string;
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH"]);

/** Builds the OpenAPI document from the routes the app actually mapped, so it cannot drift. */
export function buildOpenApiDocument(routes: readonly MappedRoute[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    if (!HTTP_METHODS.has(route.method) || route.path.includes("*")) {
      continue;
    }
    const path = route.path.replace(/:(\w+)/g, "{$1}");
    const params = [...route.path.matchAll(/:(\w+)/g)].map((m) => ({
      name: m[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    const segments = path.split("/").filter(Boolean);
    const tag = segments[0] === "api" && segments[1] ? segments[1].charAt(0).toUpperCase() + segments[1].slice(1) : "System";
    paths[path] ??= {};
    paths[path][route.method.toLowerCase()] = {
      operationId: route.method.toLowerCase() + segments.map((s) => s.replace(/[{}]/g, "").replace(/(^|-)(\w)/g, (_, __, c: string) => c.toUpperCase())).join(""),
      tags: [tag],
      ...(params.length > 0 ? { parameters: params } : {}),
      responses: { "200": { description: "Success" } },
    };
  }

  return {
    openapi: "3.1.0",
    info: { title: "Modular Monolith API (TypeScript runtime)", version: "1.0.0" },
    components: { securitySchemes: { Bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    paths,
  };
}
