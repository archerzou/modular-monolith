package main

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users"
)

type demoPersona struct {
	Label     string `json:"label"`
	Role      string `json:"role"`
	Email     string `json:"email"`
	Password  string `json:"password"`
	FirstName string `json:"firstName"`
	LastName  string `json:"lastName"`
	Summary   string `json:"summary"`
}

var demoPersonas = []demoPersona{
	{
		Label:     "Platform Admin",
		Role:      "Admin",
		Email:     "admin@example.com",
		Password:  "Demo!Admin123",
		FirstName: "Elena",
		LastName:  "Vance",
		Summary:   "Full access across Users, Catalog, Inventory, Orders, Shipments, and System telemetry.",
	},
	{
		Label:     "Catalog Manager",
		Role:      "CatalogManager",
		Email:     "catalog@example.com",
		Password:  "Demo!Catalog123",
		FirstName: "Marcus",
		LastName:  "Chen",
		Summary:   "Manages categories, SKUs, pricing, and product lifecycle transitions.",
	},
	{
		Label:     "Warehouse Operator",
		Role:      "WarehouseOperator",
		Email:     "warehouse@example.com",
		Password:  "Demo!Warehouse123",
		FirstName: "Sora",
		LastName:  "Takahashi",
		Summary:   "Manages warehouse stock, restocks, picking, packing, carrier dispatch, and delivery.",
	},
	{
		Label:     "B2B Buyer",
		Role:      "Customer",
		Email:     "buyer@example.com",
		Password:  "Demo!Buyer123",
		FirstName: "Liam",
		LastName:  "O'Connor",
		Summary:   "Browses active SKUs, submits purchase orders, and tracks or cancels orders.",
	},
}

// outboxModuleCount is the number of modules that run an outbox (Users, Catalog, Inventory, Orders, Shipments).
const outboxModuleCount = 5

type App struct {
	Handler     http.Handler
	Pool        *pgxpool.Pool
	Config      common.Config
	Cache       *auth.Cache
	Hasher      *auth.Argon2idPasswordHasher
	JWTMgr      *auth.JWTManager
	Tracer      *common.Telemetry
	Bus         eventbus.Bus
	Diagnostics *eventbus.Diagnostics
	Guard       *auth.Guard
	Users       *users.Module
	Catalog     *catalog.Module
	Inventory   *inventory.Module
	Orders      *orders.Module
	Shipments   *shipments.Module
	outboxes    []*outbox.Processor
}

func newApp(ctx context.Context, pool *pgxpool.Pool, cfg common.Config) (*App, error) {
	clock := common.Clock(common.SystemClock)
	cache := auth.NewCache()
	hasher := auth.NewArgon2idPasswordHasher()
	jwtMgr := auth.NewJWTManager(cfg)
	tracer := common.NewTelemetry(cfg)
	tracer.Start(ctx)
	// Every log record also goes to OTLP /v1/logs with the request's trace id when an endpoint is configured.
	slog.SetDefault(slog.New(tracer.LogHandler(slog.NewTextHandler(os.Stderr, nil))))

	subs := eventbus.NewSubscriptions()
	dispatcher := eventbus.NewDispatcher(eventbus.Options{
		ChannelCapacity:     cfg.EventBusChannelCapacity,
		MaxDeliveryAttempts: cfg.EventBusMaxDeliveryAttempts,
		InitialRetryDelayMs: cfg.EventBusInitialRetryDelayMs,
		ConsumerConcurrency: cfg.EventBusConsumerConcurrency,
	}, tracer)
	bus, err := eventbus.New(cfg, subs, dispatcher, tracer)
	if err != nil {
		return nil, err
	}
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	outboxOpts := outbox.OptionsFrom(cfg)
	outboxOpts.Workers = outbox.EffectiveWorkers(cfg.OutboxWorkers, int(pool.Config().MaxConns), outboxModuleCount)
	if outboxOpts.Workers != cfg.OutboxWorkers {
		slog.Info("outbox workers per module limited by the connection pool",
			"configured", cfg.OutboxWorkers, "effective", outboxOpts.Workers, "poolMaxConnections", pool.Config().MaxConns)
	}

	usersMod := users.New(pool, cfg.AuthMode, hasher, jwtMgr, clock, cache, bus, tracer, outboxOpts)
	catMod := catalog.New(pool, clock, bus, tracer, outboxOpts)
	invMod := inventory.New(pool, clock, bus, subs, tracer, outboxOpts)
	ordMod := orders.New(pool, catMod.PublicAPI, clock, bus, subs, tracer, outboxOpts)
	shpMod := shipments.New(pool, clock, bus, subs, tracer, outboxOpts)
	guard := auth.NewGuard(jwtMgr, usersMod.PermissionService, cache, cfg.OidcAutoProvisionUsers)

	if cfg.ApplyMigrationsOnStartup {
		slog.Info("applying module schema migrations")
		if err := applyMigrations(ctx, pool); err != nil {
			return nil, err
		}
		slog.Info("verified schema-per-module isolation: 0 tables in the public schema")
	}

	// Freeze routing, start the transport's consumers and every module's outbox processor.
	bus.Start(ctx)
	usersMod.Outbox.Start(ctx)
	catMod.Outbox.Start(ctx)
	invMod.Outbox.Start(ctx)
	ordMod.Outbox.Start(ctx)
	shpMod.Outbox.Start(ctx)
	outboxes := []*outbox.Processor{usersMod.Outbox}
	outboxes = append(outboxes, catMod.Outbox)
	outboxes = append(outboxes, invMod.Outbox)
	outboxes = append(outboxes, ordMod.Outbox)
	outboxes = append(outboxes, shpMod.Outbox)

	if cfg.SeedDemoData {
		invMod.EnableDemoOpeningStock()
		if err := seedDemoWorkspace(ctx, usersMod, catMod, diagnostics); err != nil {
			return nil, err
		}
	}

	router := web.NewRouter()
	trustedProxies, err := web.ParseTrustedProxies(cfg.TrustedProxies)
	if err != nil {
		return nil, err
	}
	authLimiter := web.NewRateLimiter(cfg.AuthRateLimitPermits, time.Duration(cfg.AuthRateLimitWindowSeconds)*time.Second).
		WithTrustedProxies(trustedProxies)
	usersMod.MapEndpoints(router, guard, authLimiter)
	catMod.MapEndpoints(router, guard)
	invMod.MapEndpoints(router, guard)
	ordMod.MapEndpoints(router, guard)
	shpMod.MapEndpoints(router, guard)
	mapSystemEndpoints(router, pool, cfg, tracer, bus, diagnostics, guard)

	handler := web.CORSMiddleware(
		cfg.CorsAllowedOrigins,
		web.TraceAndRecoveryMiddleware(tracer, router),
	)

	return &App{
		Handler:     handler,
		Pool:        pool,
		Config:      cfg,
		Cache:       cache,
		Hasher:      hasher,
		JWTMgr:      jwtMgr,
		Tracer:      tracer,
		Bus:         bus,
		Diagnostics: diagnostics,
		Guard:       guard,
		Users:       usersMod,
		Catalog:     catMod,
		Inventory:   invMod,
		Orders:      ordMod,
		Shipments:   shpMod,
		outboxes:    outboxes,
	}, nil
}

func main() {
	cfg, err := common.LoadConfigFromEnv()
	if err != nil {
		fatal("configuration error", err)
	}

	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := connectPoolWithRetry(signalCtx, cfg.DatabaseURL, 20*time.Second)
	if err != nil {
		fatal("database connection failed", err)
	}
	defer pool.Close()

	// The outbox workers, bus consumers and telemetry exporter outlive the signal: they stop only once the
	// HTTP server has drained, so in-flight requests can still commit and publish.
	appCtx, stopApp := context.WithCancel(context.Background())
	defer stopApp()
	app, err := newApp(appCtx, pool, cfg)
	if err != nil {
		fatal("application startup failed", err)
	}

	srv := &http.Server{
		Addr:              "0.0.0.0:" + cfg.Port,
		Handler:           app.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-signalCtx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutCtx); err != nil {
			slog.Warn("http server did not drain in time", "error", err)
		}
	}()

	slog.Info("modular monolith listening", "runtime", runtime.Version(), "address", srv.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal("http server error", err)
	}
	<-shutdownDone
	stopApp()
	app.waitForWorkers(5 * time.Second)
	slog.Info("modular monolith stopped")
}

// waitForWorkers waits, after the context given to newApp is cancelled, for every module's outbox workers to
// return and for the telemetry exporter to flush, so the pool closes only once nothing is using it.
func (a *App) waitForWorkers(timeout time.Duration) {
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		for _, processor := range a.outboxes {
			processor.Wait()
		}
	}()
	select {
	case <-stopped:
	case <-time.After(timeout):
		slog.Warn("outbox workers did not stop in time", "timeout", timeout)
	}
	a.Tracer.Wait(timeout)
}

func fatal(msg string, err error) {
	slog.Error(msg, "error", err)
	os.Exit(1)
}

func connectPoolWithRetry(ctx context.Context, dbURL string, maxWait time.Duration) (*pgxpool.Pool, error) {
	deadline := time.Now().Add(maxWait)
	var lastErr error
	for {
		pool, err := common.NewPgPool(ctx, dbURL)
		if err == nil {
			return pool, nil
		}
		lastErr = err
		if time.Now().After(deadline) {
			return nil, lastErr
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func applyMigrations(ctx context.Context, pool *pgxpool.Pool) error {
	if err := users.Migrate(ctx, pool); err != nil {
		return err
	}
	if err := catalog.Migrate(ctx, pool); err != nil {
		return err
	}
	if err := inventory.Migrate(ctx, pool); err != nil {
		return err
	}
	if err := orders.Migrate(ctx, pool); err != nil {
		return err
	}
	if err := shipments.Migrate(ctx, pool); err != nil {
		return err
	}
	return common.VerifyZeroPublicSchemaTables(ctx, pool)
}

func seedDemoWorkspace(
	ctx context.Context,
	usersMod *users.Module,
	catMod *catalog.Module,
	diagnostics *eventbus.Diagnostics,
) error {
	demoUsers := make([]users.DemoUser, 0, len(demoPersonas))
	for _, p := range demoPersonas {
		demoUsers = append(demoUsers, users.DemoUser{Email: p.Email, Password: p.Password, FirstName: p.FirstName, LastName: p.LastName, Role: p.Role})
	}
	if err := usersMod.SeedDemoUsers(ctx, demoUsers); err != nil {
		return err
	}
	if err := catMod.SeedDemoCatalog(ctx); err != nil {
		return err
	}

	// Converge initial outbox -> eventbus -> inbox projections before opening HTTP traffic.
	if err := usersMod.Outbox.ProcessPending(ctx); err != nil {
		return err
	}
	if err := catMod.Outbox.ProcessPending(ctx); err != nil {
		return err
	}
	diagnostics.WaitForIdle(ctx, 5*time.Second)
	return nil
}

type readinessCheck struct {
	Name       string  `json:"name"`
	Status     string  `json:"status"`
	DurationMs float64 `json:"durationMs"`
	Error      *string `json:"error"`
}

type healthReport struct {
	Status          string           `json:"status"`
	TotalDurationMs float64          `json:"totalDurationMs"`
	Checks          []readinessCheck `json:"checks"`
}

type moduleDescriptor struct {
	ModuleName string `json:"moduleName"`
	SchemaName string `json:"schemaName"`
	DbContext  string `json:"dbContext"`
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func mapSystemEndpoints(
	router *web.Router,
	pool *pgxpool.Pool,
	cfg common.Config,
	tracer *common.Telemetry,
	bus eventbus.Bus,
	diagnostics *eventbus.Diagnostics,
	guard *auth.Guard,
) {
	router.Handle("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		web.WriteJSON(w, http.StatusOK, healthReport{
			Status:          "Healthy",
			TotalDurationMs: 0.01,
			Checks:          make([]readinessCheck, 0),
		})
	})

	router.Handle("GET /ready", func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		schemas := []string{users.SchemaName, catalog.SchemaName, inventory.SchemaName, orders.SchemaName, shipments.SchemaName}
		checks := make([]readinessCheck, 0, len(schemas))
		overall := "Healthy"
		httpStatus := http.StatusOK

		for _, sc := range schemas {
			cStart := time.Now()
			err := common.CheckSchemaReady(r.Context(), pool, sc)
			check := readinessCheck{
				Name:       "schema:" + sc,
				Status:     "Healthy",
				DurationMs: round2(float64(time.Since(cStart).Microseconds()) / 1000.0),
			}
			if err != nil {
				overall = "Unhealthy"
				httpStatus = http.StatusServiceUnavailable
				msg := err.Error()
				check.Status = "Unhealthy"
				check.Error = &msg
			}
			checks = append(checks, check)
		}

		web.WriteJSON(w, httpStatus, healthReport{
			Status:          overall,
			TotalDurationMs: round2(float64(time.Since(start).Microseconds()) / 1000.0),
			Checks:          checks,
		})
	})

	// Anonymous: the web console reads the auth mode from here before sign-in. No error text or endpoints.
	router.Handle("GET /api/system/architecture", func(w http.ResponseWriter, r *http.Request) {
		var oidcAuthority *string
		if strings.EqualFold(cfg.AuthMode, "Oidc") && cfg.OidcAuthority != "" {
			a := cfg.OidcAuthority
			oidcAuthority = &a
		}

		web.WriteJSON(w, http.StatusOK, map[string]any{
			"service":            "Modular Monolith",
			"runtime":            "Go " + strings.TrimPrefix(runtime.Version(), "go") + " (net/http + pgx)",
			"databaseEngine":     "PostgreSQL 18 (Schema-per-Module)",
			"messagingTransport": bus.TransportName(),
			"authentication": map[string]any{
				"mode":               cfg.AuthMode,
				"authorizationModel": "In-App RBAC (permissions resolved by the Users module)",
				"oidcAuthority":      oidcAuthority,
			},
			"openTelemetry": map[string]any{
				"otlpExporterEnabled": tracer.Enabled(),
				"signals":             []string{"Traces", "Metrics", "Logs"},
			},
			"modules": []moduleDescriptor{
				{ModuleName: "Catalog", SchemaName: catalog.SchemaName, DbContext: "CatalogPostgresStore"},
				{ModuleName: "Inventory", SchemaName: inventory.SchemaName, DbContext: "InventoryPostgresStore"},
				{ModuleName: "Orders", SchemaName: orders.SchemaName, DbContext: "OrdersPostgresStore"},
				{ModuleName: "Shipments", SchemaName: shipments.SchemaName, DbContext: "ShipmentsPostgresStore"},
				{ModuleName: "Users", SchemaName: users.SchemaName, DbContext: "UsersPostgresStore"},
			},
			"eventBus": diagnostics.Snapshot(r.Context()),
		})
	})

	router.Handle("GET /api/system/event-bus/dead-letters", guard.RequirePermission(auth.PermSystemRead, func(w http.ResponseWriter, _ *http.Request) {
		web.WriteJSON(w, http.StatusOK, diagnostics.DeadLetters())
	}))

	router.Handle("POST /api/system/event-bus/dead-letters/{id}/replay", guard.RequirePermission(auth.PermSystemManage, func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		if !diagnostics.ReplayDeadLetter(r.Context(), id) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))

	// Always mapped: an empty list tells the console there is nothing to offer.
	router.Handle("GET /api/system/demo-personas", func(w http.ResponseWriter, _ *http.Request) {
		if !cfg.SeedDemoData {
			web.WriteJSON(w, http.StatusOK, []demoPersona{})
			return
		}
		web.WriteJSON(w, http.StatusOK, demoPersonas)
	})

	router.Handle("GET /openapi/v1.json", func(w http.ResponseWriter, _ *http.Request) {
		web.WriteJSON(w, http.StatusOK, router.OpenAPI("Modular Monolith API (Go runtime)", "1.0.0"))
	})
}
