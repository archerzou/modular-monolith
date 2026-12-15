from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Generic, TypeVar
from uuid import UUID

from modular_monolith.common.domain import Error, ValidationError, utc_now

T = TypeVar("T")

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class AppException(RuntimeError):
    def __init__(self, operation: str, error: Error) -> None:
        super().__init__(f"Operation '{operation}' failed with '{error.code}': {error.description}")
        self.operation = operation
        self.error = error


INT32_MAX = 2_147_483_647
"""The largest value of a PostgreSQL `integer` column (quantities, weights)."""

DEFAULT_PAGE_SIZE = 25
MAX_PAGE_SIZE = 100
MAX_PAGE = INT32_MAX // MAX_PAGE_SIZE
"""Pages past this one are clamped to it: the offset then always fits PostgreSQL's OFFSET, and no table here
comes near two billion rows, so the page is empty either way."""


def normalize_paging(page: int | None, page_size: int | None) -> tuple[int, int, int]:
    """Clamps paging input to 1 <= page <= MAX_PAGE and 1 <= page_size <= 100; returns (page, page_size, offset)."""
    clean_page = min(MAX_PAGE, max(1, page if page is not None else 1))
    clean_size = min(MAX_PAGE_SIZE, max(1, page_size if page_size is not None else DEFAULT_PAGE_SIZE))
    return clean_page, clean_size, (clean_page - 1) * clean_size


@dataclass(frozen=True)
class PagedList(Generic[T]):
    items: list[T]
    page: int
    page_size: int
    total_count: int

    @property
    def has_next_page(self) -> bool:
        return self.page * self.page_size < self.total_count

    @property
    def has_previous_page(self) -> bool:
        return self.page > 1

    def to_json(self, serialize: Callable[[T], Any]) -> dict[str, Any]:
        return {
            "items": [serialize(item) for item in self.items],
            "page": self.page,
            "pageSize": self.page_size,
            "totalCount": self.total_count,
            "hasNextPage": self.has_next_page,
            "hasPreviousPage": self.has_previous_page,
        }


class Validator:
    """Checks every field and keeps at most one error per field: the first rule that fails, coded
    ``<Field>.<Rule>``. Check rules in the order NotEmpty, length, format, numeric (conformance spec 5.1)."""

    def __init__(self) -> None:
        self._errors: list[Error] = []
        self._failed_fields: set[str] = set()

    def add(self, code: str, description: str) -> Validator:
        field_name = code.rsplit(".", 1)[0]
        if field_name not in self._failed_fields:
            self._failed_fields.add(field_name)
            self._errors.append(Error.validation(code, description))
        return self

    def not_empty(self, field_name: str, value: str | None) -> Validator:
        if value is None or not str(value).strip():
            self.add(f"{field_name}.NotEmpty", f"'{field_name}' must not be empty.")
        return self

    def max_length(self, field_name: str, value: str | None, limit: int) -> Validator:
        if value is not None and len(value) > limit:
            self.add(f"{field_name}.MaxLength", f"'{field_name}' must be at most {limit} characters.")
        return self

    def min_length(self, field_name: str, value: str | None, minimum: int) -> Validator:
        if value is None or len(value) < minimum:
            self.add(f"{field_name}.MinLength", f"'{field_name}' must be at least {minimum} characters.")
        return self

    def exact_length(self, field_name: str, value: str | None, length: int) -> Validator:
        if value is None or len(value) != length:
            self.add(f"{field_name}.Length", f"'{field_name}' must be exactly {length} characters.")
        return self

    def email(self, field_name: str, value: str | None) -> Validator:
        if value is not None and value.strip() and not _EMAIL_RE.match(value.strip()):
            self.add(f"{field_name}.InvalidFormat", f"'{field_name}' is not a valid email address.")
        return self

    def matches(self, field_name: str, value: str | None, pattern: re.Pattern[str]) -> Validator:
        if value is not None and value.strip() and not pattern.match(value.strip()):
            self.add(f"{field_name}.InvalidFormat", f"'{field_name}' has an invalid format.")
        return self

    def greater_than(
        self, field_name: str, value: int | float | Decimal, threshold: int | float | Decimal
    ) -> Validator:
        if value <= threshold:
            self.add(f"{field_name}.GreaterThan", f"'{field_name}' must be greater than {threshold}.")
        return self

    def greater_than_or_equal(
        self, field_name: str, value: int | float | Decimal, threshold: int | float | Decimal
    ) -> Validator:
        if value < threshold:
            self.add(f"{field_name}.GreaterThanOrEqual", f"'{field_name}' must be >= {threshold}.")
        return self

    def less_than_or_equal(
        self, field_name: str, value: int | float | Decimal, threshold: int | float | Decimal
    ) -> Validator:
        if value > threshold:
            self.add(f"{field_name}.LessThanOrEqual", f"'{field_name}' must be <= {threshold}.")
        return self

    def between(
        self,
        field_name: str,
        value: int | float | Decimal,
        minimum: int | float | Decimal,
        maximum: int | float | Decimal,
    ) -> Validator:
        if not minimum <= value <= maximum:
            self.add(f"{field_name}.OutOfRange", f"'{field_name}' must be between {minimum} and {maximum}.")
        return self

    def not_empty_uuid(self, field_name: str, value: UUID | None) -> Validator:
        if value is None or value.int == 0:
            self.add(f"{field_name}.NotEmpty", f"'{field_name}' must not be empty.")
        return self

    def not_empty_collection(self, field_name: str, items: Sequence[Any] | None) -> Validator:
        if not items:
            self.add(f"{field_name}.NotEmpty", f"'{field_name}' must contain at least one element.")
        return self

    def max_items(self, field_name: str, items: Sequence[Any] | None, limit: int) -> Validator:
        if items is not None and len(items) > limit:
            self.add(f"{field_name}.MaxLength", f"'{field_name}' must contain at most {limit} elements.")
        return self

    def build_error(self) -> ValidationError | None:
        if not self._errors:
            return None
        return ValidationError.create(self._errors)


Clock = Callable[[], datetime]
"""Returns the current UTC time. Inject `system_clock` in production and a fixed lambda in tests."""


def system_clock() -> datetime:
    return utc_now()
