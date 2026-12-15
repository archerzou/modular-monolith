use std::sync::Arc;

use crate::users::features::get_user_permissions::GetUserPermissionsHandler;
use crate::users::features::provision_external_user::{
    ProvisionExternalUserCommand, ProvisionExternalUserHandler,
};
use crate::users::UsersModule;
use modular_monolith_common::auth::ExternalIdentityInfo;
use modular_monolith_common::auth::PermissionsResponse;
use modular_monolith_common::domain::AppResult;

/// Resolves a caller's permissions for the host's auth middleware, provisioning OIDC users on first sight.
pub struct UsersPermissionService(pub(crate) Arc<UsersModule>);

impl UsersPermissionService {
    pub async fn get_user_permissions(&self, identity_id: &str) -> AppResult<PermissionsResponse> {
        GetUserPermissionsHandler::handle(&self.0.pool, identity_id).await
    }

    pub async fn get_or_provision_external_user(
        &self,
        ext: ExternalIdentityInfo,
    ) -> AppResult<PermissionsResponse> {
        ProvisionExternalUserHandler::handle(
            &self.0.db,
            &self.0.clock,
            ProvisionExternalUserCommand {
                identity_id: ext.identity_id.clone(),
                email: ext.email,
                first_name: ext.first_name,
                last_name: ext.last_name,
            },
        )
        .await?;
        GetUserPermissionsHandler::handle(&self.0.pool, &ext.identity_id).await
    }
}
