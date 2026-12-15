use modular_monolith_common::domain::AppError;
use uuid::Uuid;

use super::ShipmentStatus;

pub struct ShipmentErrors;

impl ShipmentErrors {
    pub fn not_found(shipment_id: Uuid) -> AppError {
        AppError::not_found(
            "Shipments.NotFound",
            format!("Shipment '{shipment_id}' was not found."),
        )
    }

    pub fn invalid_transition(current: ShipmentStatus, action: &str) -> AppError {
        AppError::conflict(
            "Shipments.InvalidTransition",
            format!(
                "Cannot perform '{action}' when shipment is in status '{}'.",
                current.as_str()
            ),
        )
    }

    pub fn changed_concurrently(shipment_id: Uuid) -> AppError {
        AppError::conflict(
            "Shipments.ChangedConcurrently",
            format!(
                "Shipment '{shipment_id}' was changed by another request. Reload it and try again."
            ),
        )
    }
}
