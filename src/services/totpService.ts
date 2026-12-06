import crypto from "node:crypto";

/**
 * RFC 4648 Base32 alphabet (A-Z, 2-7).
 */
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP: Record<string, number> = {};
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_LOOKUP[BASE32_ALPHABET[i]] = i;
}

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1; // Accept +/- 1 step

const FALLBACK_DEV_ENCRYPTION_KEY_MATERIAL = crypto
  .randomBytes(32)
  .toString("hex");

/**
 * Fail fast on startup when NODE_ENV=production and AUTH_ENCRYPTION_KEY is missing or shorter than 32 characters.
 */
export function assertProductionAuthEncryptionKey(
  env: NodeJS.ProcessEnv = process.env
): void {
  const isProd = (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const key = (env.AUTH_ENCRYPTION_KEY ?? "").trim();
  if (isProd && key.length < 32) {
    throw new Error(
      "FATAL: AUTH_ENCRYPTION_KEY environment variable must be set to at least 32 characters when NODE_ENV=production."
    );
  }
}

/**
 * Derive a 256-bit (32-byte) AES key from AUTH_ENCRYPTION_KEY using SHA-256 / HKDF-style derivation.
 */
function deriveAes256Key(env: NodeJS.ProcessEnv = process.env): Buffer {
  assertProductionAuthEncryptionKey(env);
  const raw = (env.AUTH_ENCRYPTION_KEY ?? "").trim();
  const material =
    raw.length >= 16 ? raw : FALLBACK_DEV_ENCRYPTION_KEY_MATERIAL;
  return crypto
    .createHash("sha256")
    .update(`healthcare-rag-totp-aes256gcm:${material}`, "utf8")
    .digest();
}

/**
 * Encrypts a plaintext TOTP secret using AES-256-GCM with a random 96-bit (12-byte) IV.
 * Output format: `v1:<ivHex>:<authTagHex>:<ciphertextHex>`
 */
export function encryptTotpSecret(
  plaintextSecret: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const key = deriveAes256Key(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintextSecret, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts an AES-256-GCM encrypted TOTP secret (`v1:<ivHex>:<authTagHex>:<ciphertextHex>`).
 * Returns null if tampered, malformed, or encrypted with a different key.
 */
export function decryptTotpSecret(
  encryptedPayload: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!encryptedPayload || typeof encryptedPayload !== "string") {
    return null;
  }
  const parts = encryptedPayload.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    return null;
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  if (!ivHex || !tagHex || !cipherHex) {
    return null;
  }
  try {
    const key = deriveAes256Key(env);
    const iv = Buffer.from(ivHex, "hex");
    const authTag = Buffer.from(tagHex, "hex");
    const ciphertext = Buffer.from(cipherHex, "hex");
    if (iv.length !== 12 || authTag.length !== 16) {
      return null;
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Encode a Buffer into RFC 4648 Base32 (without '=' padding, uppercase).
 */
export function base32Encode(buffer: Buffer): string {
  if (buffer.length === 0) {
    return "";
  }
  let bits = 0;
  let value = 0;
  let output = "";

  for (let i = 0; i < buffer.length; i += 1) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/**
 * Decode an RFC 4648 Base32 string (case-insensitive, ignores spaces, hyphens, and '=' padding) into a Buffer.
 * Throws an Error if invalid Base32 characters are encountered.
 */
export function base32Decode(encoded: string): Buffer {
  const cleaned = encoded
    .trim()
    .toUpperCase()
    .replace(/[\s\-=]+/g, "");
  if (!cleaned) {
    return Buffer.alloc(0);
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const idx = BASE32_LOOKUP[ch];
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character: "${ch}"`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generate a fresh 160-bit (20-byte) cryptographically random TOTP secret encoded as 32-character Base32.
 */
export function generateTotpSecretBase32(byteLength = 20): string {
  return base32Encode(crypto.randomBytes(byteLength));
}

/**
 * Format a Base32 secret into 4-character groups for easy manual entry (e.g. "JBSW Y3DP EHPK 3PXP ...").
 */
export function formatSecretForManualEntry(base32Secret: string): string {
  return (
    base32Secret
      .replace(/\s+/g, "")
      .toUpperCase()
      .match(/.{1,4}/g)
      ?.join(" ") ?? base32Secret
  );
}

/**
 * Build standard otpauth:// URI for authenticator apps.
 */
export function buildOtpAuthUri(params: {
  accountEmail: string;
  base32Secret: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? "HealthcareRAG";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(
    params.accountEmail
  )}`;
  const query = new URLSearchParams({
    secret: params.base32Secret.replace(/\s+/g, "").toUpperCase(),
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/**
 * Compute RFC 4226 / RFC 6238 HOTP/TOTP value at an integer time-step counter
 * using HMAC-SHA1 and dynamic truncation.
 */
export function generateTotpAtStep(
  secretBuffer: Buffer,
  step: number | bigint,
  digits: number = TOTP_DIGITS
): string {
  const stepBig = typeof step === "bigint" ? step : BigInt(Math.floor(step));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(stepBig, 0);

  const hmac = crypto
    .createHmac("sha1", secretBuffer)
    .update(counterBuf)
    .digest();

  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const modulus = 10 ** digits;
  const otp = binary % modulus;
  return String(otp).padStart(digits, "0");
}

/**
 * Compute the integer TOTP time step for a given timestamp in milliseconds.
 */
export function getTotpStep(
  nowMs: number = Date.now(),
  stepSeconds: number = TOTP_STEP_SECONDS
): number {
  return Math.floor(Math.floor(nowMs / 1000) / stepSeconds);
}

/**
 * Generate a TOTP code for a Base32-encoded secret at a given timestamp in ms.
 */
export function generateTotpCode(
  base32Secret: string,
  nowMs: number = Date.now(),
  digits: number = TOTP_DIGITS,
  stepSeconds: number = TOTP_STEP_SECONDS
): string {
  const secretBuf = base32Decode(base32Secret);
  const step = getTotpStep(nowMs, stepSeconds);
  return generateTotpAtStep(secretBuf, step, digits);
}

/**
 * Verify a 6-digit TOTP code against a Base32 secret, accepting +/- 1 step
 * and rejecting replayed steps (any step <= lastUsedStep).
 */
export function verifyTotpCode(params: {
  base32Secret: string;
  submittedCode: string;
  nowMs?: number;
  lastUsedStep?: number | null;
  windowSteps?: number;
}): {
  valid: boolean;
  replayed: boolean;
  matchedStep?: number;
} {
  const cleanedCode = (params.submittedCode ?? "").trim().replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanedCode)) {
    return { valid: false, replayed: false };
  }

  let secretBuf: Buffer;
  try {
    secretBuf = base32Decode(params.base32Secret);
  } catch {
    return { valid: false, replayed: false };
  }

  if (secretBuf.length === 0) {
    return { valid: false, replayed: false };
  }

  const nowMs = params.nowMs ?? Date.now();
  const currentStep = getTotpStep(nowMs, TOTP_STEP_SECONDS);
  const windowSteps = params.windowSteps ?? TOTP_WINDOW_STEPS;
  const submittedBuf = Buffer.from(cleanedCode, "utf8");

  let matchedStep: number | null = null;
  // Check current step first, then -1, then +1
  const candidateOffsets = [0];
  for (let d = 1; d <= windowSteps; d += 1) {
    candidateOffsets.push(-d, d);
  }

  for (const offset of candidateOffsets) {
    const candidateStep = currentStep + offset;
    if (candidateStep < 0) continue;
    const expectedCode = generateTotpAtStep(
      secretBuf,
      candidateStep,
      TOTP_DIGITS
    );
    const expectedBuf = Buffer.from(expectedCode, "utf8");
    if (
      expectedBuf.length === submittedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, submittedBuf)
    ) {
      matchedStep = candidateStep;
      break;
    }
  }

  if (matchedStep === null) {
    return { valid: false, replayed: false };
  }

  if (
    params.lastUsedStep !== undefined &&
    params.lastUsedStep !== null &&
    matchedStep <= params.lastUsedStep
  ) {
    return {
      valid: false,
      replayed: true,
      matchedStep,
    };
  }

  return {
    valid: true,
    replayed: false,
    matchedStep,
  };
}
