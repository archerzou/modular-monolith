package io.modularmonolith.unit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.bouncycastle.crypto.generators.Argon2BytesGenerator;
import org.bouncycastle.crypto.params.Argon2Parameters;
import org.junit.jupiter.api.Test;

class Argon2idHasherTests {

    // Whichever implementation computes the hash (libsodium when installed, BouncyCastle otherwise), it must be the
    // standard Argon2id, so hashes stored by any runtime verify in every other one.
    @Test
    void hashMatchesTheReferenceImplementation() {
        byte[] salt = new byte[16];
        for (int i = 0; i < salt.length; i++) {
            salt[i] = (byte) i;
        }
        try (Argon2idPasswordHasher hasher = new Argon2idPasswordHasher()) {
            String encoded = hasher.hashWithSalt("Pässword!123", salt);

            Argon2BytesGenerator generator = new Argon2BytesGenerator();
            generator.init(new Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
                    .withVersion(Argon2Parameters.ARGON2_VERSION_13)
                    .withMemoryAsKB(19_456)
                    .withIterations(2)
                    .withParallelism(1)
                    .withSalt(salt)
                    .build());
            byte[] expected = new byte[32];
            generator.generateBytes("Pässword!123".getBytes(StandardCharsets.UTF_8), expected);

            String encoder = Base64.getEncoder().withoutPadding().encodeToString(expected);
            assertEquals("$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$" + encoder, encoded);
            assertTrue(hasher.verify("Pässword!123", encoded));
            assertFalse(hasher.verify("Pässword!124", encoded));
            assertTrue(hasher.verify("", hasher.hash("")));
        }
    }
}
