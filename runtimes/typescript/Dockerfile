# syntax=docker/dockerfile:1
# Build context MUST be repository root (`.`):
#   docker build -f runtimes/typescript/Dockerfile -t modular-monolith-api-typescript:dev .

FROM node:26-alpine AS build
WORKDIR /app

COPY runtimes/typescript/package.json runtimes/typescript/package-lock.json ./
RUN npm ci

COPY runtimes/typescript/tsconfig.json runtimes/typescript/tsconfig.build.json ./
COPY runtimes/typescript/src ./src

RUN npm run build && npm prune --omit=dev

FROM node:26-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node
EXPOSE 8080

CMD ["node", "dist/api/main.js"]
