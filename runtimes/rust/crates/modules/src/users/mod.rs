//! Users module root: module state, HTTP routes and outbox wiring.
//! The API crate may only use this root and `contracts`.

pub mod contracts;
pub mod database;
pub mod domain;
pub mod features;
mod seed;

pub use features::permission_service::UsersPermissionService;
pub use seed::DemoUser;

use crate::users::domain::UserProfileUpdatedDomainEvent;
use crate::users::domain::UserRegisteredDomainEvent;
use axum::middleware::from_fn_with_state;
use database::UsersDb;
use database::SCHEMA;
use features::change_user_role::change_role;
use features::get_user::get_current_user;
use features::get_users::get_users;
use features::login_user::login_user;
use features::register_user::register_user;
use features::register_user::UserRegisteredDomainEventHandler;
use features::update_user_profile::update_profile;
use features::update_user_profile::UserProfileUpdatedDomainEventHandler;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::auth::InMemoryCache;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::database::RegisteredModuleSchema;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::module::ModuleContext;
use modular_monolith_common::outbox::OutboxProcessor;
use modular_monolith_common::outbox::OutboxRoutes;
use modular_monolith_common::web::rate_limit;
use modular_monolith_common::web::ApiRouter;
use modular_monolith_common::web::FixedWindowRateLimiter;
use sqlx::PgPool;
use std::sync::Arc;
use std::sync::OnceLock;

/// Everything the users handlers need, shared by endpoints and the outbox.
pub struct UsersModule {
    pub db: UsersDb,
    pub pool: PgPool,
    pub clock: Clock,
    pub event_bus: Arc<dyn EventBus>,
    pub auth_config: AuthConfig,
    pub cache: Arc<InMemoryCache>,
    auth_rate_limit: Arc<FixedWindowRateLimiter>,
    outbox: OnceLock<Arc<OutboxProcessor>>,
}

impl UsersModule {
    pub fn new(
        ctx: &ModuleContext,
        auth_config: AuthConfig,
        cache: Arc<InMemoryCache>,
        auth_rate_limit: Arc<FixedWindowRateLimiter>,
    ) -> Arc<Self> {
        let wakeup = OutboxWakeupSignal::new();
        let module = Arc::new(Self {
            db: UsersDb {
                pool: ctx.pool.clone(),
                wakeup: wakeup.clone(),
            },
            pool: ctx.pool.clone(),
            clock: ctx.clock,
            event_bus: Arc::clone(&ctx.event_bus),
            auth_config,
            cache,
            auth_rate_limit,
            outbox: OnceLock::new(),
        });

        let mut routes = OutboxRoutes::default();
        let m = Arc::clone(&module);
        routes.on(
            UserRegisteredDomainEvent::EVENT_TYPE,
            "UserRegisteredDomainEventHandler",
            move |id, at, ev: UserRegisteredDomainEvent| {
                let m = Arc::clone(&m);
                async move {
                    UserRegisteredDomainEventHandler::handle(
                        &m.pool,
                        m.event_bus.as_ref(),
                        id,
                        at,
                        ev,
                    )
                    .await
                }
            },
        );
        let m = Arc::clone(&module);
        routes.on(
            UserProfileUpdatedDomainEvent::EVENT_TYPE,
            "UserProfileUpdatedDomainEventHandler",
            move |id, at, ev: UserProfileUpdatedDomainEvent| {
                let m = Arc::clone(&m);
                async move {
                    UserProfileUpdatedDomainEventHandler::handle(m.event_bus.as_ref(), id, at, ev)
                        .await
                }
            },
        );
        let _ = module.outbox.set(Arc::new(OutboxProcessor::new(
            ctx.pool.clone(),
            SCHEMA,
            "UsersDbContext",
            routes,
            wakeup,
            ctx.outbox_options,
            ctx.span_sink.clone(),
        )));
        module
    }

    pub fn is_oidc_mode(&self) -> bool {
        self.auth_config.is_oidc_mode()
    }

    /// The permission lookup the host's auth middleware uses.
    pub fn permission_service(self: &Arc<Self>) -> Arc<UsersPermissionService> {
        Arc::new(UsersPermissionService(Arc::clone(self)))
    }

    pub fn router(self: &Arc<Self>) -> ApiRouter {
        let limiter = Arc::clone(&self.auth_rate_limit);
        let anonymous = ApiRouter::new()
            .post("/api/users/register", register_user)
            .post("/api/users/login", login_user)
            .map_router(|r| r.route_layer(from_fn_with_state(limiter, rate_limit)));
        ApiRouter::new()
            .merge(anonymous)
            .get("/api/users/me", get_current_user)
            .get("/api/users", get_users)
            .put("/api/users/me/profile", update_profile)
            .put("/api/users/{id}/role", change_role)
            .with_state(Arc::clone(self))
    }

    pub fn outbox(&self) -> Arc<OutboxProcessor> {
        Arc::clone(self.outbox.get().expect("outbox is built in new()"))
    }

    pub fn schema_descriptor() -> RegisteredModuleSchema {
        RegisteredModuleSchema {
            module_name: "Users".into(),
            schema_name: SCHEMA.into(),
            db_context: "UsersDbContext".into(),
        }
    }
}

pub use database::migrate_users_schema;
