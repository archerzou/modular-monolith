use crate::orders::database::OrdersDb;
use crate::orders::features::upsert_customer::UpsertCustomerHandler;
use crate::users::contracts::UserProfileUpdatedIntegrationEvent;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;

pub struct UserProfileUpdatedIntegrationEventHandler;

impl UserProfileUpdatedIntegrationEventHandler {
    /// The same write as `user-registered`, so this event may be handled before it.
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: UserProfileUpdatedIntegrationEvent,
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
