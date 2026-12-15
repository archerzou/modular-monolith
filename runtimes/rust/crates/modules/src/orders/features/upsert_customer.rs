use crate::orders::database::OrdersDb;
use crate::orders::domain::Customer;
use crate::users::contracts::UserRegisteredIntegrationEvent;
use chrono::{DateTime, Utc};
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct UpsertCustomerHandler;

impl UpsertCustomerHandler {
    /// `profile_updated_at_utc` is when the Users event carrying this profile occurred.
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        customer_id: Uuid,
        email: &str,
        first_name: &str,
        last_name: &str,
        profile_updated_at_utc: DateTime<Utc>,
    ) -> AppResult<()> {
        let customer = Customer::create(customer_id, email, first_name, last_name, clock.utc_now());
        db.upsert_customer(&customer, profile_updated_at_utc).await
    }
}

pub struct UserRegisteredIntegrationEventHandler;

impl UserRegisteredIntegrationEventHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: UserRegisteredIntegrationEvent,
    ) -> AppResult<()> {
        UpsertCustomerHandler::handle(
            db,
            clock,
            ev.user_id,
            &ev.email,
            &ev.first_name,
            &ev.last_name,
            ev.occurred_on_utc,
        )
        .await
    }
}
