package io.modularmonolith.common.auth;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Supplier;
import org.bouncycastle.crypto.generators.Argon2BytesGenerator;
import org.bouncycastle.crypto.params.Argon2Parameters;

/**
 * Argon2id password hashing. One hash is pure computation over about 19 MiB for tens of milliseconds, and a virtual
 * thread is never preempted, so on the request's virtual thread it would hold a carrier thread for that long while
 * other requests wait. Hashes therefore run on one platform thread per core, which the operating system schedules;
 * the calling virtual thread parks until the result is ready. The pool size also caps the memory that concurrent
 * sign-ins and registrations can take. The hash itself is computed natively by libsodium when it is installed (see
 * {@link NativeArgon2id}), as in the .NET runtime, and by BouncyCastle otherwise.
 */
public final class Argon2idPasswordHasher implements AutoCloseable {
    private static final int ARGON2_VERSION = Argon2Parameters.ARGON2_VERSION_13; // 19
    private static final int ARGON2_MEMORY_KIB = 19_456;
    private static final int ARGON2_ITERATIONS = 2;
    private static final int ARGON2_PARALLELISM = 1;
    private static final int SALT_BYTES = 16;
    private static final int HASH_BYTES = 32;
    private static final String CANONICAL_PREFIX = "$argon2id$v=19$m=19456,t=2,p=1$";

    // Canonical dummy hash used to equalize work when a user account is not found during login.
    private static final String DUMMY_HASH =
            "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY";

    private static final Base64.Encoder B64_NO_PAD = Base64.getEncoder().withoutPadding();
    private static final Base64.Decoder B64_DECODER = Base64.getDecoder();

    private final SecureRandom secureRandom = new SecureRandom();
    private final ExecutorService hashingThreads = Executors.newFixedThreadPool(
            Math.max(1, Runtime.getRuntime().availableProcessors()),
            Thread.ofPlatform().daemon().name("argon2id-", 0).factory());

    public String hash(String password) {
        byte[] salt = new byte[SALT_BYTES];
        secureRandom.nextBytes(salt);
        return hashWithSalt(password, salt);
    }

    public String hashWithSalt(String password, byte[] salt) {
        byte[] derived = onHashingThread(() -> deriveArgon2id(
                password, salt, ARGON2_VERSION, ARGON2_MEMORY_KIB, ARGON2_ITERATIONS, ARGON2_PARALLELISM, HASH_BYTES));
        return CANONICAL_PREFIX + B64_NO_PAD.encodeToString(salt) + "$" + B64_NO_PAD.encodeToString(derived);
    }

    public boolean verify(String password, String encodedHash) {
        if (password == null || encodedHash == null || encodedHash.isBlank()) {
            return false;
        }
        return onHashingThread(() -> verifyArgon2id(password, encodedHash));
    }

    public void verifyDummy(String password) {
        onHashingThread(() -> verifyArgon2id(password != null ? password : "", DUMMY_HASH));
    }

    private <T> T onHashingThread(Supplier<T> work) {
        return CompletableFuture.supplyAsync(work, hashingThreads).join();
    }

    @Override
    public void close() {
        hashingThreads.shutdown();
    }

    private static boolean verifyArgon2id(String password, String phc) {
        String[] parts = phc.split("\\$");
        // Expected: ["", "argon2id", "v=19", "m=...,t=...,p=...", "<salt>", "<hash>"]
        if (parts.length != 6 || !"argon2id".equals(parts[1]) || !parts[2].startsWith("v=")) {
            return false;
        }
        try {
            int version = Integer.parseInt(parts[2].substring(2));
            if (version != ARGON2_VERSION) {
                return false;
            }
            int memoryKib = -1;
            int iterations = -1;
            int parallelism = -1;
            for (String kv : parts[3].split(",")) {
                if (kv.startsWith("m=")) {
                    memoryKib = Integer.parseInt(kv.substring(2));
                } else if (kv.startsWith("t=")) {
                    iterations = Integer.parseInt(kv.substring(2));
                } else if (kv.startsWith("p=")) {
                    parallelism = Integer.parseInt(kv.substring(2));
                } else {
                    return false;
                }
            }
            if (memoryKib < 8 || memoryKib > 1_048_576
                    || iterations < 1 || iterations > 100
                    || parallelism < 1 || parallelism > 64) {
                return false;
            }

            byte[] salt = B64_DECODER.decode(parts[4]);
            byte[] expectedHash = B64_DECODER.decode(parts[5]);
            if (salt.length < 8 || salt.length > 64 || expectedHash.length < 16 || expectedHash.length > 64) {
                return false;
            }

            byte[] actualHash = deriveArgon2id(
                    password, salt, version, memoryKib, iterations, parallelism, expectedHash.length);
            return MessageDigest.isEqual(expectedHash, actualHash);
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    private static byte[] deriveArgon2id(
            String password,
            byte[] salt,
            int version,
            int memoryKib,
            int iterations,
            int parallelism,
            int hashLength) {
        if (version == ARGON2_VERSION && NativeArgon2id.supports(parallelism, salt.length)) {
            return NativeArgon2id.derive(password, salt, memoryKib, iterations, hashLength);
        }
        Argon2Parameters params = new Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
                .withVersion(version)
                .withMemoryAsKB(memoryKib)
                .withIterations(iterations)
                .withParallelism(parallelism)
                .withSalt(salt)
                .build();
        Argon2BytesGenerator generator = new Argon2BytesGenerator();
        generator.init(params);
        byte[] output = new byte[hashLength];
        generator.generateBytes(password.getBytes(StandardCharsets.UTF_8), output);
        return output;
    }
}
