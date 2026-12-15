package io.modularmonolith.common.domain;

import java.security.SecureRandom;
import java.util.UUID;

/**
 * Time-ordered UUIDv7 identifiers (RFC 9562): 48-bit Unix milliseconds, then random bits. New rows land at
 * the end of the primary-key index instead of scattering across it like random UUIDv4 keys.
 */
public final class Uuids {
    private static final SecureRandom RANDOM = new SecureRandom();

    private Uuids() {
    }

    public static UUID newUuid() {
        return newUuid(System.currentTimeMillis());
    }

    public static UUID newUuid(long epochMillis) {
        long randA = RANDOM.nextLong();
        long randB = RANDOM.nextLong();
        long msb = ((epochMillis & 0xFFFF_FFFF_FFFFL) << 16) | 0x7000L | (randA & 0x0FFFL);
        long lsb = (randB & 0x3FFF_FFFF_FFFF_FFFFL) | 0x8000_0000_0000_0000L;
        return new UUID(msb, lsb);
    }
}
