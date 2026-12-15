FROM golang:1.27-alpine AS build
WORKDIR /src

COPY runtimes/go/go.mod runtimes/go/go.sum* ./runtimes/go/
WORKDIR /src/runtimes/go
RUN go mod download

COPY runtimes/go/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/modular-monolith-api ./cmd/modular-monolith-api

FROM alpine:3.25 AS final
RUN apk --no-cache add ca-certificates tzdata \
    && adduser -D -u 10001 modular_monolith
WORKDIR /app
COPY --from=build /out/modular-monolith-api /app/modular-monolith-api
USER modular_monolith
EXPOSE 8080
ENTRYPOINT ["/app/modular-monolith-api"]
