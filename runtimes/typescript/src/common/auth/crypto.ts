import { promisify } from "node:util";
import { argon2, randomBytes, timingSafeEqual } from "node:crypto";

const deriveArgon2 = promisify(argon2);

const SALT_SIZE_BYTES = 16;
const HASH_SIZE_BYTES = 32;
const ARGON2_MEMORY_KIB = 19_456;
const ARGON2_PASSES = 2;
const ARGON2_PARALLELISM = 1;

const BASE64_UNPADDED_REGEX = /^[A-Za-z0-9+/]+$/;

/** Argon2id PHC hashing; Argon2id is the only accepted password hash format. */
export class Argon2idPasswordHasher {
  public hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_SIZE_BYTES);
    return this.hashWithSalt(password, salt);
  }

  public async hashWithSalt(password: string, salt: Buffer): Promise<string> {
    if (salt.length < 8) {
      throw new Error("Argon2id salt must be at least 8 bytes.");
    }
    const derived = await deriveArgon2("argon2id", {
      message: Buffer.from(password, "utf8"),
      nonce: salt,
      memory: ARGON2_MEMORY_KIB,
      passes: ARGON2_PASSES,
      parallelism: ARGON2_PARALLELISM,
      tagLength: HASH_SIZE_BYTES,
    });
    const saltB64 = salt.toString("base64").replace(/=+$/, "");
    const hashB64 = derived.toString("base64").replace(/=+$/, "");
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${saltB64}$${hashB64}`;
  }

  public async verify(password: string, passwordHash: string): Promise<boolean> {
    if (!passwordHash) {
      return false;
    }
    return verifyArgon2idPhc(password, passwordHash);
  }
}

async function verifyArgon2idPhc(password: string, phcHash: string): Promise<boolean> {
  const parts = phcHash.split("$");
  if (parts.length !== 6 || parts[1] !== "argon2id" || parts[2] !== "v=19") {
    return false;
  }

  let memory = 0;
  let passes = 0;
  let parallelism = 0;
  for (const token of (parts[3] ?? "").split(",")) {
    const [k, v] = token.split("=");
    if (!k || !v || !/^\d+$/.test(v)) {
      return false;
    }
    const parsed = Number.parseInt(v, 10);
    if (k === "m") {
      memory = parsed;
    } else if (k === "t") {
      passes = parsed;
    } else if (k === "p") {
      parallelism = parsed;
    } else {
      return false;
    }
  }

  if (
    memory < 8 ||
    memory > 524_288 ||
    passes < 1 ||
    passes > 32 ||
    parallelism < 1 ||
    parallelism > 16
  ) {
    return false;
  }

  const saltB64 = parts[4] ?? "";
  const hashB64 = parts[5] ?? "";
  if (!BASE64_UNPADDED_REGEX.test(saltB64) || !BASE64_UNPADDED_REGEX.test(hashB64)) {
    return false;
  }

  const salt = Buffer.from(saltB64, "base64");
  const expectedHash = Buffer.from(hashB64, "base64");
  if (salt.length < 8 || expectedHash.length < 16) {
    return false;
  }

  const actualHash = await deriveArgon2("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    memory,
    passes,
    parallelism,
    tagLength: expectedHash.length,
  });

  return expectedHash.length === actualHash.length && timingSafeEqual(expectedHash, actualHash);
}
