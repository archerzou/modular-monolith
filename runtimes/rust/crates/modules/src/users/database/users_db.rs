use std::sync::atomic::Ordering;

use crate::users::domain::{Role, User, UserErrors};
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::try_active_module_tx;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::users::database::SCHEMA;

/// The users module database: aggregate persistence and outbox writes.
pub struct UsersDb {
    pub(crate) pool: PgPool,
    pub(crate) wakeup: OutboxWakeupSignal,
}

impl UsersDb {
    pub async fn load_roles(&self, user_id: Uuid) -> AppResult<Vec<Role>> {
        let rows = sqlx::query(
            "SELECT role_name FROM users.user_roles WHERE user_id = $1 ORDER BY role_name ASC",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| AppError::failure("Users.DbError", e.to_string()))?;

        Ok(rows
            .into_iter()
            .filter_map(|r| Role::from_name(&r.get::<String, _>("role_name")))
            .collect())
    }
}

impl UsersDb {
    /// Runs `fut` inside one users transaction, joining the ambient one when there is one.
    pub async fn in_tx<F, T>(&self, fut: F) -> AppResult<T>
    where
        F: std::future::Future<Output = AppResult<T>>,
    {
        run_in_module_tx(&self.pool, SCHEMA, &self.wakeup, fut).await
    }

    /// The user under a row lock, so two changes of one user run one after the other. Only
    /// meaningful inside [`UsersDb::in_tx`].
    pub async fn get_by_id_for_update(&self, id: Uuid) -> AppResult<Option<User>> {
        let shared = try_active_module_tx("users")
            .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
        let mut guard = shared.tx.lock().await;
        let tx = guard
            .as_mut()
            .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
        let row_opt = sqlx::query(
            "SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc FROM users.users WHERE id = $1 FOR UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Users.DbError", e.to_string()))?;

        let Some(row) = row_opt else {
            return Ok(None);
        };
        let role_rows = sqlx::query(
            "SELECT role_name FROM users.user_roles WHERE user_id = $1 ORDER BY role_name ASC",
        )
        .bind(id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Users.DbError", e.to_string()))?;
        let roles = role_rows
            .into_iter()
            .filter_map(|r| Role::from_name(&r.get::<String, _>("role_name")))
            .collect();
        Ok(Some(User::rehydrate(
            row.get("id"),
            row.get("email"),
            row.get("first_name"),
            row.get("last_name"),
            row.get("password_hash"),
            row.get("identity_id"),
            row.get("is_active"),
            row.get("created_at_utc"),
            roles,
        )))
    }

    pub async fn get_by_identity_id(&self, identity_id: &str) -> AppResult<Option<User>> {
        let row_opt = sqlx::query(
            "SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc FROM users.users WHERE identity_id = $1",
        )
        .bind(identity_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| AppError::failure("Users.DbError", e.to_string()))?;

        let Some(row) = row_opt else {
            return Ok(None);
        };
        let id: Uuid = row.get("id");
        let roles = self.load_roles(id).await?;
        Ok(Some(User::rehydrate(
            id,
            row.get("email"),
            row.get("first_name"),
            row.get("last_name"),
            row.get("password_hash"),
            row.get("identity_id"),
            row.get("is_active"),
            row.get("created_at_utc"),
            roles,
        )))
    }

    pub async fn get_by_email(&self, email: &str) -> AppResult<Option<User>> {
        let row_opt = sqlx::query(
            "SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc FROM users.users WHERE email = $1",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| AppError::failure("Users.DbError", e.to_string()))?;

        let Some(row) = row_opt else {
            return Ok(None);
        };
        let id: Uuid = row.get("id");
        let roles = self.load_roles(id).await?;
        Ok(Some(User::rehydrate(
            id,
            row.get("email"),
            row.get("first_name"),
            row.get("last_name"),
            row.get("password_hash"),
            row.get("identity_id"),
            row.get("is_active"),
            row.get("created_at_utc"),
            roles,
        )))
    }

    pub async fn exists_by_email(&self, email: &str) -> AppResult<bool> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users.users WHERE email = $1)")
            .bind(email)
            .fetch_one(&self.pool)
            .await
            .map_err(|e| AppError::failure("Users.DbError", e.to_string()))
    }

    pub async fn insert(&self, user: &User, events: &[DomainEventEnvelope]) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("users") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
            write_user_insert(tx, user).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Users.BeginTx", e.to_string()))?;
        write_user_insert(&mut tx, user).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Users.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    /// Rewrites only the user's roles, leaving the profile columns alone. Only meaningful inside
    /// [`UsersDb::in_tx`], after [`UsersDb::get_by_id_for_update`].
    pub async fn replace_roles(&self, user: &User) -> AppResult<()> {
        let shared = try_active_module_tx("users")
            .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
        let mut guard = shared.tx.lock().await;
        let tx = guard
            .as_mut()
            .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
        write_user_roles(tx, user).await
    }

    pub async fn update(&self, user: &User, events: &[DomainEventEnvelope]) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("users") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Users.TxClosed", "Active tx missing"))?;
            write_user_update(tx, user).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Users.BeginTx", e.to_string()))?;
        write_user_update(&mut tx, user).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Users.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }
}

async fn write_user_insert(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &User,
) -> AppResult<()> {
    let res = sqlx::query(
        r#"INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"#,
    )
    .bind(user.id)
    .bind(&user.email)
    .bind(&user.first_name)
    .bind(&user.last_name)
    .bind(&user.password_hash)
    .bind(&user.identity_id)
    .bind(user.is_active)
    .bind(user.created_at_utc)
    .execute(&mut **tx)
    .await;

    if let Err(err) = res {
        if let Some(db_err) = err.as_database_error() {
            if db_err.code().as_deref() == Some("23505") {
                return Err(UserErrors::email_already_in_use());
            }
        }
        return Err(AppError::failure("Users.InsertFailed", err.to_string()));
    }

    for role in &user.roles {
        sqlx::query("INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)")
            .bind(user.id)
            .bind(role.as_str())
            .execute(&mut **tx)
            .await
            .map_err(|e| AppError::failure("Users.RoleInsertFailed", e.to_string()))?;
    }
    Ok(())
}

async fn write_user_update(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &User,
) -> AppResult<()> {
    sqlx::query(
        r#"UPDATE users.users
           SET email = $2, first_name = $3, last_name = $4, password_hash = $5, identity_id = $6, is_active = $7
           WHERE id = $1"#,
    )
    .bind(user.id)
    .bind(&user.email)
    .bind(&user.first_name)
    .bind(&user.last_name)
    .bind(&user.password_hash)
    .bind(&user.identity_id)
    .bind(user.is_active)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Users.UpdateFailed", e.to_string()))?;

    write_user_roles(tx, user).await
}

async fn write_user_roles(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &User,
) -> AppResult<()> {
    sqlx::query("DELETE FROM users.user_roles WHERE user_id = $1")
        .bind(user.id)
        .execute(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Users.RoleDeleteFailed", e.to_string()))?;

    for role in &user.roles {
        sqlx::query("INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)")
            .bind(user.id)
            .bind(role.as_str())
            .execute(&mut **tx)
            .await
            .map_err(|e| AppError::failure("Users.RoleInsertFailed", e.to_string()))?;
    }
    Ok(())
}
