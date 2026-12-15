import { randomBytes } from "node:crypto";

export interface IDomainEvent {
  readonly id: string;
  readonly eventType: string;
  readonly occurredOnUtc: Date;
}

/**
 * A time-ordered UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, then random bits. New rows land at the
 * end of their primary-key index instead of at random pages, which keeps inserts cheap.
 */
export function newUuid(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ms = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatDateStampUtc(date: Date): string {
  const year = date.getUTCFullYear().toString().padStart(4, "0");
  const month = (date.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = date.getUTCDate().toString().padStart(2, "0");
  return `${year}${month}${day}`;
}

/** The last `length` hex digits of a UUID, upper-cased: the random part of a UUIDv7. */
export function compactUuidSuffixUpper(uuid: string, length: number): string {
  return uuid.replace(/-/g, "").slice(-length).toUpperCase();
}

export abstract class Entity {
  private readonly _domainEvents: IDomainEvent[] = [];

  public get domainEvents(): readonly IDomainEvent[] {
    return this._domainEvents;
  }

  protected raise<TEvent extends IDomainEvent>(domainEvent: TEvent): void {
    this._domainEvents.push(domainEvent);
  }

  public pullDomainEvents(): IDomainEvent[] {
    const copy = [...this._domainEvents];
    this._domainEvents.length = 0;
    return copy;
  }

  public clearDomainEvents(): void {
    this._domainEvents.length = 0;
  }
}
