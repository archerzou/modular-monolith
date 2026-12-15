FROM node:26-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ARG VITE_OIDC_CLIENT_ID=modular-monolith-web
ARG VITE_OIDC_SCOPE="openid profile email"
ARG VITE_OIDC_RESOURCE=""
RUN npm run build

FROM nginx:1.31-alpine AS final
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
