package io.modularmonolith.api;

import com.fasterxml.jackson.annotation.JsonSetter;
import com.fasterxml.jackson.annotation.Nulls;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.auth.RequestAuthenticator;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IEventBus;
import io.modularmonolith.common.eventbus.InMemoryEventBus;
import io.modularmonolith.common.eventbus.RabbitMqEventBus;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxOptions;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.telemetry.Metrics;
import io.modularmonolith.common.telemetry.OtlpHttpExporter;
import io.modularmonolith.common.telemetry.TraceContext;
import io.modularmonolith.common.web.AuthRateLimiter;
import java.math.BigDecimal;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.jackson.autoconfigure.JsonMapperBuilderCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.StreamWriteFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.cfg.CoercionAction;
import tools.jackson.databind.cfg.CoercionInputShape;
import tools.jackson.databind.cfg.DateTimeFeature;
import tools.jackson.databind.type.LogicalType;

@Configuration
public class CommonInfrastructureConfiguration {
    private static final Logger LOG = LoggerFactory.getLogger(CommonInfrastructureConfiguration.class);

    @Bean
    public AppEnvironmentConfig appEnvironmentConfig() {
        return AppEnvironmentConfig.fromSystemEnv();
    }

    @Bean(destroyMethod = "close")
    public HikariDataSource dataSource(AppEnvironmentConfig config) {
        AppEnvironmentConfig.DatabaseConnectionSpec db = config.database();
        HikariConfig hc = new HikariConfig();
        hc.setJdbcUrl(db.jdbcUrl());
        if (db.username() != null && !db.username().isBlank()) {
            hc.setUsername(db.username());
        }
        if (db.password() != null) {
            hc.setPassword(db.password());
        }
        hc.setDriverClassName("org.postgresql.Driver");
        // A connection the network dropped silently fails a read after socketTimeout seconds instead of blocking
        // its thread (and whatever it holds) forever; keepalive lets the OS notice dead peers on idle connections.
        // A value in the connection string's own query wins over these.
        hc.addDataSourceProperty("socketTimeout", "300");
        hc.addDataSourceProperty("tcpKeepAlive", "true");
        // pgjdbc server-prepares a statement after five runs and keeps 256 of them per connection, and PostgreSQL
        // (`plan_cache_mode = auto`) then reuses one cached plan unless per-call plans are estimated to run cheaper.
        // Every query holds only the filters its caller set (see SqlFilters), so none needs a plan made per call.
        // All six runtimes cap their pool at 64 connections, so they offer PostgreSQL the same concurrency.
        hc.setMaximumPoolSize(64);
        hc.setMinimumIdle(4);
        hc.setPoolName("AppHikariPool");
        return new HikariDataSource(hc);
    }

    @Bean
    public PlatformTransactionManager transactionManager(DataSource dataSource) {
        return new DataSourceTransactionManager(dataSource);
    }

    @Bean
    public TransactionTemplate transactionTemplate(PlatformTransactionManager transactionManager) {
        return new TransactionTemplate(transactionManager);
    }

    @Bean
    public JdbcTemplate jdbcTemplate(DataSource dataSource) {
        return new JdbcTemplate(dataSource);
    }

    @Bean
    public Clock clock() {
        return Clock.system();
    }

    @Bean
    public InMemoryCache cacheService() {
        return new InMemoryCache();
    }

    @Bean(destroyMethod = "close")
    public Argon2idPasswordHasher passwordHasher() {
        return new Argon2idPasswordHasher();
    }

    @Bean
    public AppJwtCodec jwtCodec(AppEnvironmentConfig config) {
        return new AppJwtCodec(config);
    }

    @Bean
    public OutboxSerializer outboxSerializer() {
        return new OutboxSerializer();
    }

    /**
     * {@code Outbox__Workers} limited by the pool guard: the outbox workers of all modules together may hold
     * at most half of the connection pool, because every handler they wait for needs a connection too.
     */
    @Bean
    public OutboxOptions outboxOptions(
            AppEnvironmentConfig config,
            HikariDataSource dataSource,
            List<RegisteredModuleSchema> modules) {
        OutboxOptions configured = config.outboxOptions();
        int workers = OutboxOptions.effectiveWorkers(
                configured.workers(), dataSource.getMaximumPoolSize(), modules.size());
        if (workers != configured.workers()) {
            LOG.info("Outbox__Workers={} is limited to {} per module by the pool of {} connections and {} modules.",
                    configured.workers(), workers, dataSource.getMaximumPoolSize(), modules.size());
        }
        return configured.withWorkers(workers);
    }

    @Bean
    public OutboxActivityTracker outboxActivityTracker() {
        return new OutboxActivityTracker();
    }

    @Bean
    public EventBusSubscriptions eventBusSubscriptions() {
        return new EventBusSubscriptions();
    }

    @Bean
    public SubscriptionDispatcher subscriptionDispatcher(AppEnvironmentConfig config) {
        return new SubscriptionDispatcher(config.eventBusOptions());
    }

    /** {@code EventBus__Transport}: {@code InMemory} (default) or {@code RabbitMq}. */
    @Bean(destroyMethod = "close")
    public IEventBus eventBus(
            AppEnvironmentConfig config,
            EventBusSubscriptions subscriptions,
            SubscriptionDispatcher dispatcher,
            OutboxSerializer serializer) {
        return "RabbitMq".equals(config.eventBusTransport())
                ? new RabbitMqEventBus(config.rabbitMqOptions(), subscriptions, dispatcher, serializer.objectMapper())
                : new InMemoryEventBus(subscriptions, dispatcher, config.eventBusOptions().channelCapacity(),
                        config.eventBusOptions().consumerConcurrency());
    }

    @Bean
    public EventBusDiagnostics eventBusDiagnostics(
            IEventBus eventBus,
            EventBusSubscriptions subscriptions,
            SubscriptionDispatcher dispatcher) {
        return new EventBusDiagnostics(eventBus, subscriptions, dispatcher);
    }

    @Bean(destroyMethod = "close")
    public OtlpHttpExporter otlpHttpExporter(
            AppEnvironmentConfig config,
            OutboxSerializer serializer) {
        OtlpHttpExporter exporter = new OtlpHttpExporter(
                config.otelServiceName(),
                config.otlpHttpTracesUrl(),
                serializer.objectMapper(),
                Metrics.global(),
                config.otelMetricExportIntervalMillis());
        exporter.start();
        TraceContext.setGlobalExporter(exporter);
        return exporter;
    }

    @Bean
    public AuthRateLimiter authRateLimiter(AppEnvironmentConfig config) {
        return new AuthRateLimiter(
                config.authRateLimitPermits(),
                Duration.ofSeconds(config.authRateLimitWindowSeconds()),
                config.trustedProxies());
    }

    @Bean
    public RequestAuthenticator requestAuthenticator(
            AppEnvironmentConfig config,
            AppJwtCodec jwtCodec,
            InMemoryCache cacheService,
            ObjectProvider<IPermissionService> permissionServiceProvider) {
        return new RequestAuthenticator(config, jwtCodec, cacheService, permissionServiceProvider::getObject);
    }

    @Bean
    public JsonMapperBuilderCustomizer appJacksonCustomizer() {
        // Request bodies are read strictly (spec 5.1): a JSON value of the wrong type, or null for a number, boolean
        // or UUID, is Request.InvalidJson instead of being coerced. A null string still means "".
        return builder -> builder
                .disable(DateTimeFeature.WRITE_DATES_AS_TIMESTAMPS)
                .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .disable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
                .enable(StreamWriteFeature.WRITE_BIGDECIMAL_AS_PLAIN)
                .withCoercionConfig(LogicalType.Textual, c -> c
                        .setCoercion(CoercionInputShape.Integer, CoercionAction.Fail)
                        .setCoercion(CoercionInputShape.Float, CoercionAction.Fail)
                        .setCoercion(CoercionInputShape.Boolean, CoercionAction.Fail))
                .withCoercionConfig(LogicalType.Integer, c -> c
                        .setCoercion(CoercionInputShape.String, CoercionAction.Fail)
                        .setCoercion(CoercionInputShape.EmptyString, CoercionAction.Fail))
                .withCoercionConfig(LogicalType.Float, c -> c
                        .setCoercion(CoercionInputShape.String, CoercionAction.Fail)
                        .setCoercion(CoercionInputShape.EmptyString, CoercionAction.Fail))
                .withCoercionConfig(LogicalType.Boolean, c -> c
                        .setCoercion(CoercionInputShape.String, CoercionAction.Fail)
                        .setCoercion(CoercionInputShape.Integer, CoercionAction.Fail))
                .withConfigOverride(UUID.class, o -> o.setNullHandling(JsonSetter.Value.forValueNulls(Nulls.FAIL)))
                .withConfigOverride(int.class, o -> o.setNullHandling(JsonSetter.Value.forValueNulls(Nulls.FAIL)))
                .withConfigOverride(boolean.class, o -> o.setNullHandling(JsonSetter.Value.forValueNulls(Nulls.FAIL)))
                .withConfigOverride(BigDecimal.class, o -> o.setNullHandling(JsonSetter.Value.forValueNulls(Nulls.FAIL)));
    }
}
