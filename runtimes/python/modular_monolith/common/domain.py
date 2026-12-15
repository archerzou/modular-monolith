from __future__ import annotations

import os
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import IntEnum
from typing import ClassVar, Generic, TypeVar
from uuid import UUID

T = TypeVar("T")


def utc_now() -> datetime:
    return datetime.now(UTC)


def new_uuid(now_ms: int | None = None) -> UUID:
    """A time-ordered UUIDv7 (RFC 9562): 48-bit Unix milliseconds, then random bits. New rows land at the end
    of the primary-key index instead of scattering across it like random UUIDv4 keys."""
    millis = int(time.time() * 1000) if now_ms is None else now_ms
    value = ((millis & 0xFFFF_FFFF_FFFF) << 80) | int.from_bytes(os.urandom(10), "big")
    value = (value & ~(0xF << 76)) | (0x7 << 76)
    value = (value & ~(0x3 << 62)) | (0x2 << 62)
    return UUID(int=value)


class ErrorType(IntEnum):
    FAILURE = 0
    VALIDATION = 1
    PROBLEM = 2
    NOT_FOUND = 3
    CONFLICT = 4


@dataclass(frozen=True)
class Error:
    code: str
    description: str
    error_type: ErrorType

    NONE: ClassVar[Error]

    @staticmethod
    def failure(code: str, description: str) -> Error:
        return Error(code, description, ErrorType.FAILURE)

    @staticmethod
    def validation(code: str, description: str) -> Error:
        return Error(code, description, ErrorType.VALIDATION)

    @staticmethod
    def problem(code: str, description: str) -> Error:
        return Error(code, description, ErrorType.PROBLEM)

    @staticmethod
    def not_found(code: str, description: str) -> Error:
        return Error(code, description, ErrorType.NOT_FOUND)

    @staticmethod
    def conflict(code: str, description: str) -> Error:
        return Error(code, description, ErrorType.CONFLICT)


Error.NONE = Error("", "", ErrorType.FAILURE)


@dataclass(frozen=True)
class ValidationError(Error):
    errors: tuple[Error, ...] = ()

    @staticmethod
    def create(errors: list[Error] | tuple[Error, ...]) -> ValidationError:
        return ValidationError(
            code="General.Validation",
            description="One or more validation errors occurred.",
            error_type=ErrorType.VALIDATION,
            errors=tuple(errors),
        )


@dataclass(frozen=True, kw_only=True)
class DomainEvent:
    id: UUID = field(default_factory=new_uuid)
    occurred_on_utc: datetime = field(default_factory=utc_now)


class Entity:
    def __init__(self) -> None:
        self._domain_events: list[DomainEvent] = []

    @property
    def domain_events(self) -> tuple[DomainEvent, ...]:
        return tuple(self._domain_events)

    def clear_domain_events(self) -> None:
        self._domain_events.clear()

    def _raise(self, event: DomainEvent) -> None:
        self._domain_events.append(event)


class Result(Generic[T]):
    __slots__ = ("_is_success", "_error", "_value")

    def __init__(self, is_success: bool, error: Error, value: T | None = None) -> None:
        self._is_success = is_success
        self._error = error
        self._value = value

    @property
    def is_success(self) -> bool:
        return self._is_success

    @property
    def is_failure(self) -> bool:
        return not self._is_success

    @property
    def error(self) -> Error:
        return self._error

    @property
    def value(self) -> T:
        if not self._is_success:
            raise RuntimeError(f"Cannot access value of a failed Result ({self._error.code}).")
        return self._value  # type: ignore[return-value]

    @staticmethod
    def success(value: T | None = None) -> Result[T]:
        return Result(True, Error.NONE, value)

    @staticmethod
    def failure(error: Error) -> Result[T]:
        return Result(False, error, None)
