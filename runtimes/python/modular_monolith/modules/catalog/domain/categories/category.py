from __future__ import annotations

from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity, Error, Result, new_uuid


class Category(Entity):
    def __init__(
        self,
        category_id: UUID,
        slug: str,
        name: str,
        description: str,
        created_at_utc: datetime,
    ) -> None:
        super().__init__()
        self.id = category_id
        self.slug = slug
        self.name = name
        self.description = description
        self.created_at_utc = created_at_utc

    @staticmethod
    def create(slug: str, name: str, description: str, created_at_utc: datetime) -> Result[Category]:
        if not slug or not slug.strip() or not name or not name.strip():
            return Result.failure(Error.problem("Catalog.InvalidCategory", "Category slug and name are required."))
        return Result.success(
            Category(
                category_id=new_uuid(),
                slug=slug.strip().lower(),
                name=name.strip(),
                description=description.strip(),
                created_at_utc=created_at_utc,
            )
        )
