from __future__ import annotations

from typing import Any

from modular_monolith.common.database import apply_module_schema, load_module_schema

USERS_SCHEMA_SQL = load_module_schema("modular_monolith.modules.users.database")


async def apply_users_migrations(pool: Any) -> None:
    """Applies the module's one cumulative schema (generated from the EF Core InitialCreate migration)."""
    await apply_module_schema(pool, USERS_SCHEMA_SQL)
