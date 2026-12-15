---
name: frontend-feature
description: >-
  Builds or extends views, forms, API client methods, and RBAC-gated actions in the React 19 +
  TypeScript + TailwindCSS v4 operations console (src/Web). Use this skill when adding UI support
  for new backend endpoints, modules, or async workflows.
---

# Extend the React + TailwindCSS Operations UI (`src/Web`)

## Steps

1. **Add Typed DTOs & Client Functions (`src/Web/src/api.ts`)**:
   - Mirror the backend `Response` / `Request` record shapes in TypeScript interfaces.
   - Add methods on the exported `api` object using the shared `request<T>(path, options, token)` helper so `Authorization: Bearer <token>` and RFC 9457 `ProblemDetails` / `ValidationError` parsing work automatically.

2. **Respect Permission Codes (`src/Web/src/App.tsx` or Feature Components)**:
   - Gate mutating buttons/forms with `hasPermission('<module>:<action>')` matching the `.RequirePermission(...)` string on the endpoint in `src/Api/Modules/<Module>/Features/` (permission codes live in `src/Api/Modules/Users/Domain/Users/Permission.cs`).
   - Keep read-only status badges clear across async lifecycle states using `statusBadgeClass(...)`.

3. **Handle Asynchronous Outbox / EventBus Transitions Smoothly**:
   - When an HTTP command triggers cross-module integration events (e.g., publishing a product or placing an order), display immediate feedback (`pushToast`) and perform a short poll or delayed `refreshAll()` (~200–300ms) so the eventual-consistency transition (`PendingStock` -> `Confirmed` / `StockRejected`) updates live in the UI.

4. **Verify Frontend & Container Build**:
   - Run `npm run build` inside `src/Web` (`tsc -b && vite build`) and ensure **0 TypeScript or Vite errors**.
   - If new API top-level prefixes outside `/api/`, `/health`, or `/ready` are introduced, add matching `location` proxy blocks in `src/Web/nginx.conf` and `src/Web/vite.config.ts`.
