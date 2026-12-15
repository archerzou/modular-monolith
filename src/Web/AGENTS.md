# React + TailwindCSS UI Guidelines (`src/Web/`)

`src/Web` is a lightweight, practical React 19 + TypeScript + Vite + TailwindCSS v4 single-page console for operating and inspecting the modular monolith.

## Conventions

- **API Layer (`src/api.ts`)**: Keep all `fetch` calls and TypeScript DTO interfaces centralized in `src/api.ts`. Parse RFC 9457 `ProblemDetails` (`detail`, `title`, and `errors[]` from `ValidationError`) so backend domain errors surface cleanly in UI toast notifications.
- **Authentication & Permissions**: Attach `Authorization: Bearer <accessToken>` on protected endpoints and gate mutating controls using `session.permissions.includes('<module>:<action>')` matching the backend permission codes.
- **Eventual Consistency UX**: Cross-module side effects (e.g., `Catalog` publish provisioning `Inventory` stock, or `Orders` placement awaiting `Inventory` reservation) complete asynchronously over the event bus (in-memory or RabbitMQ). Poll briefly or trigger a workspace refresh after mutating commands so status transitions (`PendingStock` -> `Confirmed` / `StockRejected`) render smoothly.
- **Verification**: Always run `npm run build` inside `src/Web` (`tsc -b && vite build`) to ensure zero TypeScript or Vite bundling errors.
