from __future__ import annotations

from typing import Any

from modular_monolith.common.database import apply_module_schema, load_module_schema

CATALOG_SCHEMA_SQL = load_module_schema("modular_monolith.modules.catalog.database")


async def apply_catalog_migrations(pool: Any) -> None:
    """Applies the module's one cumulative schema (generated from the EF Core InitialCreate migration)."""
    await apply_module_schema(pool, CATALOG_SCHEMA_SQL)
