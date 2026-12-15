package io.modularmonolith.common.auth;

import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.Linker;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.SymbolLookup;
import java.lang.foreign.ValueLayout;
import java.lang.invoke.MethodHandle;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Optional;

/**
 * Argon2id computed by libsodium through the Foreign Function and Memory API: several times faster than the pure-Java
 * implementation, and its 19 MiB working memory never touches the Java heap. This is the same library the .NET runtime
 * uses. libsodium computes one lane and takes 16-byte salts, which is what {@link Argon2idPasswordHasher} produces;
 * other parameters, or a machine without libsodium, fall back to BouncyCastle.
 */
final class NativeArgon2id {
    private static final int SALT_BYTES = 16; // crypto_pwhash_SALTBYTES
    private static final int ALG_ARGON2ID13 = 2; // crypto_pwhash_ALG_ARGON2ID13

    // Sonames of libsodium 1.0.18 (Debian, Ubuntu), 1.0.19 and later (Alpine), the development symlink and macOS.
    private static final List<String> LIBRARY_NAMES =
            List.of("libsodium.so.26", "libsodium.so.23", "libsodium.so", "libsodium.dylib");

    private static final Optional<MethodHandle> PWHASH = load();

    private NativeArgon2id() {
    }

    static boolean supports(int parallelism, int saltLength) {
        return PWHASH.isPresent() && parallelism == 1 && saltLength == SALT_BYTES;
    }

    /** Derives the hash; call only when {@link #supports} is true. */
    static byte[] derive(String password, byte[] salt, int memoryKib, int iterations, int hashLength) {
        MethodHandle pwhash = PWHASH.orElseThrow();
        byte[] passwordBytes = password.getBytes(StandardCharsets.UTF_8);
        try (Arena arena = Arena.ofConfined()) {
            MemorySegment out = arena.allocate(hashLength);
            MemorySegment passwordSegment = arena.allocate(Math.max(1, passwordBytes.length));
            MemorySegment.copy(passwordBytes, 0, passwordSegment, ValueLayout.JAVA_BYTE, 0, passwordBytes.length);
            MemorySegment saltSegment = arena.allocateFrom(ValueLayout.JAVA_BYTE, salt);
            int result = (int) pwhash.invokeExact(out, (long) hashLength, passwordSegment, (long) passwordBytes.length,
                    saltSegment, (long) iterations, (long) memoryKib * 1024, ALG_ARGON2ID13);
            if (result != 0) {
                throw new IllegalStateException("libsodium crypto_pwhash failed (out of memory)");
            }
            return out.toArray(ValueLayout.JAVA_BYTE);
        } catch (RuntimeException | Error ex) {
            throw ex;
        } catch (Throwable ex) {
            throw new IllegalStateException("libsodium crypto_pwhash failed", ex);
        }
    }

    // Loading a native library is a restricted operation; the image runs with --enable-native-access=ALL-UNNAMED.
    @SuppressWarnings("restricted")
    private static Optional<MethodHandle> load() {
        Linker linker = Linker.nativeLinker();
        for (String name : LIBRARY_NAMES) {
            try {
                SymbolLookup sodium = SymbolLookup.libraryLookup(name, Arena.global());
                MethodHandle init = linker.downcallHandle(
                        sodium.find("sodium_init").orElseThrow(), FunctionDescriptor.of(ValueLayout.JAVA_INT));
                if ((int) init.invokeExact() < 0) {
                    return Optional.empty();
                }
                // int crypto_pwhash(unsigned char *out, unsigned long long outlen, const char *passwd,
                //   unsigned long long passwdlen, const unsigned char *salt, unsigned long long opslimit,
                //   size_t memlimit, int alg)
                return Optional.of(linker.downcallHandle(sodium.find("crypto_pwhash").orElseThrow(),
                        FunctionDescriptor.of(ValueLayout.JAVA_INT, ValueLayout.ADDRESS, ValueLayout.JAVA_LONG,
                                ValueLayout.ADDRESS, ValueLayout.JAVA_LONG, ValueLayout.ADDRESS, ValueLayout.JAVA_LONG,
                                ValueLayout.JAVA_LONG, ValueLayout.JAVA_INT)));
            } catch (IllegalArgumentException | IllegalCallerException | java.util.NoSuchElementException ex) {
                // Not installed under this name, or native access is not enabled: try the next one.
            } catch (Throwable ex) {
                return Optional.empty();
            }
        }
        return Optional.empty();
    }
}
