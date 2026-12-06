import crypto from "node:crypto";
import { store, User, UserRole, utcNowIso } from "../store.js";
import { seedPatientPortalDemo } from "../seed.js";
import { COMMON_BREACHED_PASSWORD_SET } from "../data/commonPasswords.js";
import {
  buildOtpAuthUri,
  decryptTotpSecret,
  encryptTotpSecret,
  formatSecretForManualEntry,
  generateTotpSecretBase32,
  verifyTotpCode,
} from "./totpService.js";
import {
  parseCoarseDevice,
  revokeAllUserSessions,
  truncateIpPrefix,
} from "../middleware/session.js";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const LOGIN_MAX_FAILED_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const TOTP_MAX_FAILED_ATTEMPTS = 5;
export const TOTP_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const MAX_PASSWORD_HISTORY = 5;
export const RECOVERY_CODE_COUNT = 10;

/**
 * Progressive lockout tiers once an account or IP reaches 5 failed attempts:
 * 5 failures -> 1 minute
 * 6 failures -> 5 minutes
 * 7 failures -> 15 minutes
 * 8+ failures -> 60 minutes
 */
export function getProgressiveLockoutDurationMs(failureCount: number): number {
  if (failureCount < LOGIN_MAX_FAILED_ATTEMPTS) {
    return 0;
  }
  if (failureCount === 5) {
    return 1 * 60 * 1000;
  }
  if (failureCount === 6) {
    return 5 * 60 * 1000;
  }
  if (failureCount === 7) {
    return 15 * 60 * 1000;
  }
  return 60 * 60 * 1000;
}

interface LockoutBucket {
  failures: number[];
  lockedUntilMs: number;
}

const failedLoginBuckets = new Map<string, LockoutBucket>();
const failedTotpBuckets = new Map<number, LockoutBucket>();

export interface AuthenticatedUser {
  user_id: number;
  full_name: string;
  email: string;
  role: UserRole;
  specialty: string | null;
  hospital_id: number | null;
  hospital_name: string | null;
  patient_id: number | null;
  must_change_password: boolean;
  totp_enabled: boolean;
  totp_enrolled_at: string | null;
  recovery_codes_remaining: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split("$");
    if (parts.length !== 3) {
      return false;
    }

    const [algorithm, saltHex, hashHex] = parts;
    if (algorithm !== "scrypt") {
      return false;
    }

    const salt = Buffer.from(saltHex, "hex");
    const expectedHash = Buffer.from(hashHex, "hex");
    const actualHash = crypto.scryptSync(password, salt, expectedHash.length, {
      N: 16384,
      r: 8,
      p: 1,
    });

    if (actualHash.length !== expectedHash.length) {
      return false;
    }

    return crypto.timingSafeEqual(actualHash, expectedHash);
  } catch {
    return false;
  }
}

// Precomputed dummy scrypt hash used when an email is unknown or inactive to equalize response timing.
const DUMMY_SCRYPT_HASH = hashPassword(
  "dummy-anti-enumeration-timing-equalizer-secret-key"
);

const IGNORED_HONORIFICS = new Set(["dr", "mr", "mrs", "ms", "prof", "md"]);
const BOOTSTRAP_FIXTURE_TOKENS = new Set(["admin", "alpha", "fixture"]);

/**
 * Validate a password against the security policy:
 * 1. Minimum 12 non-whitespace characters.
 * 2. Not in the built-in 230+ common or breached passwords list.
 * 3. Does not contain the user's name parts or email local part.
 * 4. Does not reuse any of the user's last 5 passwords.
 */
export function validatePasswordPolicy(params: {
  password: string;
  fullName?: string | null;
  email?: string | null;
  currentPasswordHash?: string | null;
  passwordHistoryHashes?: string[] | null;
  allowBootstrapFixtureTokens?: boolean;
}): { valid: boolean; error?: string } {
  const trimmed = (params.password ?? "").trim();

  if (trimmed.length < 12) {
    return {
      valid: false,
      error: "Password must contain at least 12 non-whitespace characters.",
    };
  }

  const lower = trimmed.toLowerCase();
  const strippedTrailingPunct = lower.replace(/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]+$/g, "");

  if (
    COMMON_BREACHED_PASSWORD_SET.has(lower) ||
    COMMON_BREACHED_PASSWORD_SET.has(strippedTrailingPunct)
  ) {
    return {
      valid: false,
      error:
        "This password appears in the list of common or breached passwords. Please choose a stronger, unique passphrase.",
    };
  }

  // Check if password contains the user's name tokens (length >= 3)
  if (params.fullName) {
    const nameTokens = params.fullName
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(
        (token) =>
          token.length >= 3 &&
          !IGNORED_HONORIFICS.has(token) &&
          !(params.allowBootstrapFixtureTokens && BOOTSTRAP_FIXTURE_TOKENS.has(token))
      );

    for (const token of nameTokens) {
      if (lower.includes(token)) {
        return {
          valid: false,
          error: "Password must not contain your name.",
        };
      }
    }
  }

  // Check if password contains the user's email local part (length >= 3)
  if (params.email) {
    const atIdx = params.email.indexOf("@");
    const localPart = (
      atIdx !== -1 ? params.email.slice(0, atIdx) : params.email
    )
      .trim()
      .toLowerCase();

    const localCandidates = new Set<string>();
    if (localPart.length >= 3) {
      localCandidates.add(localPart);
    }
    for (const seg of localPart.split(/[^a-z0-9]+/)) {
      if (seg.length >= 3) {
        localCandidates.add(seg);
      }
    }

    for (const candidate of localCandidates) {
      if (
        params.allowBootstrapFixtureTokens &&
        BOOTSTRAP_FIXTURE_TOKENS.has(candidate)
      ) {
        continue;
      }
      if (lower.includes(candidate)) {
        return {
          valid: false,
          error: "Password must not contain your email username.",
        };
      }
    }
  }

  // Check against current password and last 5 password hashes
  const hashesToCheck: string[] = [];
  if (params.currentPasswordHash) {
    hashesToCheck.push(params.currentPasswordHash);
  }
  if (Array.isArray(params.passwordHistoryHashes)) {
    for (const h of params.passwordHistoryHashes.slice(-MAX_PASSWORD_HISTORY)) {
      if (h && !hashesToCheck.includes(h)) {
        hashesToCheck.push(h);
      }
    }
  }

  for (const oldHash of hashesToCheck) {
    if (verifyPassword(trimmed, oldHash)) {
      return {
        valid: false,
        error: `Cannot reuse your current password or any of your last ${MAX_PASSWORD_HISTORY} passwords.`,
      };
    }
  }

  return { valid: true };
}

export function pushUserPasswordHash(user: User, newHash: string): void {
  const existing = Array.isArray(user.passwordHistoryHashes)
    ? [...user.passwordHistoryHashes]
    : user.password_hash
      ? [user.password_hash]
      : [];
  existing.push(newHash);
  user.password_hash = newHash;
  user.passwordHistoryHashes = existing.slice(-MAX_PASSWORD_HISTORY);
}

export function needsInitialSetup(): boolean {
  return store.users.length === 0;
}

export function createInitialAccount(params: {
  hospitalName: string;
  hospitalCode: string;
  fullName: string;
  email: string;
  password: string;
  seedPatientDemo?: boolean;
  patientFullName?: string;
  patientEmail?: string;
  patientPassword?: string;
}): {
  success: boolean;
  error?: string;
  user?: AuthenticatedUser;
  seededPatientEmail?: string;
} {
  if (!needsInitialSetup()) {
    return {
      success: false,
      error: "Initial account setup has already been completed.",
    };
  }

  const hospitalName = params.hospitalName.trim();
  const hospitalCode = params.hospitalCode.trim().toUpperCase();
  const fullName = params.fullName.trim();
  const email = params.email.trim().toLowerCase();
  const password = params.password.trim();

  if (!hospitalName || hospitalName.length > 120) {
    return {
      success: false,
      error: "Hospital name is required (up to 120 characters).",
    };
  }

  if (!hospitalCode || hospitalCode.length > 32) {
    return {
      success: false,
      error: "Hospital code is required (up to 32 characters).",
    };
  }

  if (!fullName || fullName.length > 120) {
    return {
      success: false,
      error: "Full name is required (up to 120 characters).",
    };
  }

  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return { success: false, error: "Please provide a valid email address." };
  }

  const policyCheck = validatePasswordPolicy({
    password,
    fullName,
    email,
    allowBootstrapFixtureTokens: true,
  });
  if (!policyCheck.valid) {
    return {
      success: false,
      error: policyCheck.error,
    };
  }

  const seedDemo = Boolean(params.seedPatientDemo);
  const patientFullName = (params.patientFullName ?? "").trim();
  const patientEmail = (params.patientEmail ?? "").trim().toLowerCase();
  const patientPassword = (params.patientPassword ?? "").trim();

  if (seedDemo) {
    if (!patientFullName) {
      return {
        success: false,
        error: "Demo patient full name is required when seeding patient data.",
      };
    }
    if (
      !patientEmail ||
      patientEmail.length > 254 ||
      !EMAIL_PATTERN.test(patientEmail)
    ) {
      return {
        success: false,
        error: "Please provide a valid demo patient email address.",
      };
    }
    if (patientEmail === email) {
      return {
        success: false,
        error: "Demo patient email must be different from the admin email.",
      };
    }
    const patientPolicyCheck = validatePasswordPolicy({
      password: patientPassword,
      fullName: patientFullName,
      email: patientEmail,
      allowBootstrapFixtureTokens: true,
    });
    if (!patientPolicyCheck.valid) {
      return {
        success: false,
        error: patientPolicyCheck.error,
      };
    }
  }

  const now = utcNowIso();
  const hospitalId = store.nextIds.hospital++;
  const userId = store.nextIds.user++;

  store.hospitals.push({
    hospital_id: hospitalId,
    hospital_name: hospitalName,
    hospital_code: hospitalCode,
    address: null,
    created_at: now,
  });

  const passwordHash = hashPassword(password);
  store.users.push({
    user_id: userId,
    hospital_id: hospitalId,
    full_name: fullName,
    email,
    password_hash: passwordHash,
    passwordHistoryHashes: [passwordHash],
    role: "admin",
    specialty: null,
    is_active: 1,
    must_change_password: false,
    totpSecretEncrypted: null,
    totpPendingSecretEncrypted: null,
    totpEnabled: false,
    totpEnrolledAt: null,
    recoveryCodeHashes: [],
    lastTotpStep: null,
    created_at: now,
  });

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: userId,
    actor_hospital_id: hospitalId,
    patient_id: null,
    record_id: null,
    action: "initial_admin_account_created",
    access_result: "allowed",
    reason: "Initial hospital and administrator account created.",
    accessed_at: now,
  });

  if (seedDemo) {
    seedPatientPortalDemo({
      primaryHospitalId: hospitalId,
      primaryHospitalName: hospitalName,
      primaryHospitalCode: hospitalCode,
      patientFullName,
      patientEmail,
      patientPassword,
      staffPassword: password,
    });
  }

  return {
    success: true,
    user: getActiveUserById(userId)!,
    seededPatientEmail: seedDemo ? patientEmail : undefined,
  };
}

/**
 * Constant-work user authentication: always performs an scrypt derivation even when
 * the email is unknown or the account is deactivated, preventing timing enumeration.
 */
export function authenticateUser(
  email: string,
  password: string
): AuthenticatedUser | null {
  const normalizedEmail = email.trim().toLowerCase();
  const user = store.users.find((u) => u.email === normalizedEmail);

  if (!user || user.is_active !== 1) {
    verifyPassword(password, DUMMY_SCRYPT_HASH);
    return null;
  }

  if (!verifyPassword(password, user.password_hash)) {
    return null;
  }

  return getActiveUserById(user.user_id);
}

export function resetLoginRateLimits(): void {
  failedLoginBuckets.clear();
  failedTotpBuckets.clear();
}

function getOrUpdateLockoutBucket(
  map: Map<string, LockoutBucket>,
  key: string,
  nowMs: number
): LockoutBucket {
  const existing = map.get(key);
  if (!existing) {
    return { failures: [], lockedUntilMs: 0 };
  }
  // Keep failure history within a 60-minute rolling window for progressive lockout
  const maxWindowMs = 60 * 60 * 1000;
  const activeFailures = existing.failures.filter(
    (ts) => nowMs - ts < maxWindowMs
  );
  const lockedUntilMs =
    existing.lockedUntilMs > nowMs ? existing.lockedUntilMs : 0;

  if (activeFailures.length === 0 && lockedUntilMs === 0) {
    map.delete(key);
    return { failures: [], lockedUntilMs: 0 };
  }

  const updated: LockoutBucket = {
    failures: activeFailures,
    lockedUntilMs,
  };
  map.set(key, updated);
  return updated;
}

function recordFailureInBucket(
  map: Map<string, LockoutBucket>,
  key: string,
  nowMs: number
): LockoutBucket {
  const bucket = getOrUpdateLockoutBucket(map, key, nowMs);
  bucket.failures.push(nowMs);
  const lockoutMs = getProgressiveLockoutDurationMs(bucket.failures.length);
  if (lockoutMs > 0) {
    bucket.lockedUntilMs = Math.max(bucket.lockedUntilMs, nowMs + lockoutMs);
  }
  map.set(key, bucket);
  return bucket;
}

function getPatientIdForUser(userId: number | null | undefined): number | null {
  if (!userId) return null;
  const link = store.patientUserLinks.find((l) => l.user_id === userId);
  return link ? link.patient_id : null;
}

/**
 * Record a successful sign-in event with coarse device (User-Agent family) and truncated IP prefix.
 * Marks whether this device+network combination is new for the user, and writes a plain-English
 * audit log entry visible on the patient's Access Log and /account/security.
 */
export function recordSuccessfulLoginEvent(params: {
  userId: number;
  clientIp?: string;
  userAgent?: string;
  nowMs?: number;
}): {
  isNewDevice: boolean;
  coarseDevice: string;
  ipPrefix: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const coarseDevice = parseCoarseDevice(params.userAgent);
  const ipPrefix = truncateIpPrefix(params.clientIp);
  const user = store.users.find((u) => u.user_id === params.userId);
  const patientId = getPatientIdForUser(params.userId);

  const seenBefore = store.loginEvents.some(
    (ev) =>
      ev.user_id === params.userId &&
      ev.outcome === "success" &&
      ev.coarse_device === coarseDevice &&
      ev.ip_prefix === ipPrefix
  );
  const isNewDevice = !seenBefore;

  store.loginEvents.push({
    id: store.nextIds.loginEvent++,
    user_id: params.userId,
    patient_id: patientId,
    outcome: "success",
    is_new_device: isNewDevice,
    coarse_device: coarseDevice,
    ip_prefix: ipPrefix,
    occurred_at: nowIso,
  });

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: params.userId,
    actor_hospital_id: user ? user.hospital_id : null,
    patient_id: patientId,
    record_id: null,
    action: isNewDevice ? "login_new_device" : "login_succeeded",
    access_result: "allowed",
    reason: isNewDevice
      ? `New device sign-in from ${coarseDevice} (network ${ipPrefix}).`
      : `Sign-in from ${coarseDevice} (network ${ipPrefix}).`,
    accessed_at: nowIso,
  });

  return {
    isNewDevice,
    coarseDevice,
    ipPrefix,
  };
}

/**
 * Rate-limited login attempt with progressive lockout per account and per IP
 * (5 failures -> 1 min, 6 -> 5 min, 7 -> 15 min, 8+ -> 60 min).
 * Uses dummy scrypt when email is unknown so timing and error message are identical.
 * Never logs the attempted password.
 */
export function attemptUserLogin(params: {
  email: string;
  password: string;
  clientIp?: string;
  userAgent?: string;
  nowMs?: number;
}): {
  success: boolean;
  locked: boolean;
  requiresTwoFactor?: boolean;
  lockoutDurationMs?: number;
  lockedUntilMs?: number;
  error?: string;
  user?: AuthenticatedUser;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const normalizedEmail = (params.email ?? "").trim().toLowerCase();
  const normalizedIp = (params.clientIp ?? "127.0.0.1").trim() || "127.0.0.1";
  const coarseDevice = parseCoarseDevice(params.userAgent);
  const ipPrefix = truncateIpPrefix(normalizedIp);

  const userOnlyKey = `user:${normalizedEmail}`;
  const ipOnlyKey = `ip:${normalizedIp}`;
  const userIpKey = `user_ip:${normalizedEmail}|${normalizedIp}`;

  const userBucket = getOrUpdateLockoutBucket(
    failedLoginBuckets,
    userOnlyKey,
    nowMs
  );
  const ipBucket = getOrUpdateLockoutBucket(
    failedLoginBuckets,
    ipOnlyKey,
    nowMs
  );
  const userIpBucket = getOrUpdateLockoutBucket(
    failedLoginBuckets,
    userIpKey,
    nowMs
  );

  const matchedAccount = store.users.find((u) => u.email === normalizedEmail);
  const matchedPatientId = matchedAccount
    ? getPatientIdForUser(matchedAccount.user_id)
    : null;

  const activeLockedUntilMs = Math.max(
    userBucket.lockedUntilMs,
    ipBucket.lockedUntilMs,
    userIpBucket.lockedUntilMs
  );

  if (activeLockedUntilMs > nowMs) {
    const remainingMinutes = Math.max(
      1,
      Math.ceil((activeLockedUntilMs - nowMs) / 60000)
    );
    if (matchedAccount) {
      store.loginEvents.push({
        id: store.nextIds.loginEvent++,
        user_id: matchedAccount.user_id,
        patient_id: matchedPatientId,
        outcome: "locked",
        is_new_device: false,
        coarse_device: coarseDevice,
        ip_prefix: ipPrefix,
        occurred_at: nowIso,
      });
    }
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: matchedAccount ? matchedAccount.user_id : 0,
      actor_hospital_id: matchedAccount ? matchedAccount.hospital_id : null,
      patient_id: matchedPatientId,
      record_id: null,
      action: "login_rate_limited",
      access_result: "denied",
      reason: `Login blocked by progressive security lockout (${coarseDevice}, network ${ipPrefix}; password not logged).`,
      accessed_at: nowIso,
    });
    return {
      success: false,
      locked: true,
      lockoutDurationMs: activeLockedUntilMs - nowMs,
      lockedUntilMs: activeLockedUntilMs,
      error: `Too many failed sign-in attempts. This account or IP is temporarily locked for ${remainingMinutes} minute(s). Please wait and try again.`,
    };
  }

  const authenticated = authenticateUser(
    normalizedEmail,
    params.password ?? ""
  );
  if (!authenticated) {
    const b1 = recordFailureInBucket(failedLoginBuckets, userOnlyKey, nowMs);
    const b2 = recordFailureInBucket(failedLoginBuckets, ipOnlyKey, nowMs);
    const b3 = recordFailureInBucket(failedLoginBuckets, userIpKey, nowMs);

    const newLockedUntilMs = Math.max(
      b1.lockedUntilMs,
      b2.lockedUntilMs,
      b3.lockedUntilMs
    );
    const nowLocked = newLockedUntilMs > nowMs;

    if (matchedAccount) {
      store.loginEvents.push({
        id: store.nextIds.loginEvent++,
        user_id: matchedAccount.user_id,
        patient_id: matchedPatientId,
        outcome: nowLocked ? "locked" : "failed",
        is_new_device: false,
        coarse_device: coarseDevice,
        ip_prefix: ipPrefix,
        occurred_at: nowIso,
      });
    }

    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: matchedAccount ? matchedAccount.user_id : 0,
      actor_hospital_id: matchedAccount ? matchedAccount.hospital_id : null,
      patient_id: matchedPatientId,
      record_id: null,
      action: "login_failed",
      access_result: "denied",
      reason: matchedAccount
        ? `Failed sign-in attempt for user_id=${matchedAccount.user_id} from ${coarseDevice} (network ${ipPrefix}; password not logged).`
        : `Failed sign-in attempt for unknown account from ${coarseDevice} (network ${ipPrefix}; password not logged).`,
      accessed_at: nowIso,
    });

    if (nowLocked) {
      const remainingMinutes = Math.max(
        1,
        Math.ceil((newLockedUntilMs - nowMs) / 60000)
      );
      return {
        success: false,
        locked: true,
        lockoutDurationMs: newLockedUntilMs - nowMs,
        lockedUntilMs: newLockedUntilMs,
        error: `Too many failed sign-in attempts. This account or IP is temporarily locked for ${remainingMinutes} minute(s). Please wait and try again.`,
      };
    }

    return {
      success: false,
      locked: false,
      error: "Invalid email or password, or account inactive.",
    };
  }

  failedLoginBuckets.delete(userOnlyKey);
  failedLoginBuckets.delete(userIpKey);

  return {
    success: true,
    locked: false,
    requiresTwoFactor: authenticated.totp_enabled,
    user: authenticated,
  };
}

/**
 * Normalize a recovery code for hashing and verification (uppercase, remove spaces and hyphens).
 */
export function normalizeRecoveryCode(rawCode: string): string {
  return (rawCode ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s\-]+/g, "");
}

/**
 * Generate 10 high-entropy one-time recovery codes (formatted as XXXX-XXXX-XXXX).
 */
export function generatePlaintextRecoveryCodes(
  count: number = RECOVERY_CODE_COUNT
): string[] {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous alphanumeric
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(12);
    let chars = "";
    for (let j = 0; j < 12; j += 1) {
      chars += alphabet[bytes[j] % alphabet.length];
    }
    codes.push(`${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`);
  }
  return codes;
}

/**
 * Begin 2FA TOTP enrolment for a user.
 * Generates a Base32 secret, encrypts it at rest with AES-256-GCM in `user.totpPendingSecretEncrypted`,
 * and returns the secret and `otpauth://` URI in memory for display.
 */
export function beginTotpEnrolment(params: {
  userId: number;
  regenerate?: boolean;
}): {
  success: boolean;
  error?: string;
  base32Secret?: string;
  manualEntrySecret?: string;
  otpauthUri?: string;
} {
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user) {
    return { success: false, error: "Active user account not found." };
  }

  let base32Secret: string | null = null;
  if (!params.regenerate && user.totpPendingSecretEncrypted) {
    base32Secret = decryptTotpSecret(user.totpPendingSecretEncrypted);
  }

  if (!base32Secret) {
    base32Secret = generateTotpSecretBase32();
    user.totpPendingSecretEncrypted = encryptTotpSecret(base32Secret);
  }

  return {
    success: true,
    base32Secret,
    manualEntrySecret: formatSecretForManualEntry(base32Secret),
    otpauthUri: buildOtpAuthUri({
      accountEmail: user.email,
      base32Secret,
    }),
  };
}

function getOrUpdateTotpBucket(userId: number, nowMs: number): LockoutBucket {
  const existing = failedTotpBuckets.get(userId);
  if (!existing) {
    return { failures: [], lockedUntilMs: 0 };
  }
  const activeFailures = existing.failures.filter(
    (ts) => nowMs - ts < TOTP_LOCKOUT_WINDOW_MS
  );
  const lockedUntilMs =
    existing.lockedUntilMs > nowMs ? existing.lockedUntilMs : 0;
  if (activeFailures.length === 0 && lockedUntilMs === 0) {
    failedTotpBuckets.delete(userId);
    return { failures: [], lockedUntilMs: 0 };
  }
  const updated: LockoutBucket = {
    failures: activeFailures,
    lockedUntilMs,
  };
  failedTotpBuckets.set(userId, updated);
  return updated;
}

function recordTotpFailure(userId: number, nowMs: number): LockoutBucket {
  const bucket = getOrUpdateTotpBucket(userId, nowMs);
  bucket.failures.push(nowMs);
  if (bucket.failures.length >= TOTP_MAX_FAILED_ATTEMPTS) {
    bucket.lockedUntilMs = Math.max(
      bucket.lockedUntilMs,
      nowMs + TOTP_LOCKOUT_WINDOW_MS
    );
  }
  failedTotpBuckets.set(userId, bucket);
  return bucket;
}

/**
 * Confirm 2FA enrolment by verifying a valid 6-digit TOTP code against the pending secret.
 * Enables 2FA, records `lastTotpStep`, generates 10 one-time recovery codes (storing only scrypt hashes),
 * and returns the 10 plaintext recovery codes ONCE.
 */
export function confirmTotpEnrolment(params: {
  userId: number;
  submittedCode: string;
  nowMs?: number;
}): {
  success: boolean;
  locked?: boolean;
  error?: string;
  recoveryCodes?: string[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user) {
    return { success: false, error: "Active user account not found." };
  }

  const bucket = getOrUpdateTotpBucket(user.user_id, nowMs);
  if (bucket.lockedUntilMs > nowMs) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: getPatientIdForUser(user.user_id),
      record_id: null,
      action: "totp_rate_limited",
      access_result: "denied",
      reason:
        "2FA verification temporarily locked after 5 failed attempts within 15 minutes.",
      accessed_at: nowIso,
    });
    return {
      success: false,
      locked: true,
      error:
        "Too many failed two-factor attempts (5 in 15 minutes). Please wait 15 minutes and try again.",
    };
  }

  if (!user.totpPendingSecretEncrypted) {
    return {
      success: false,
      error: "No pending 2FA enrolment found. Please generate a new secret.",
    };
  }

  const pendingSecret = decryptTotpSecret(user.totpPendingSecretEncrypted);
  if (!pendingSecret) {
    return {
      success: false,
      error: "Unable to decrypt pending 2FA secret. Please regenerate.",
    };
  }

  const verification = verifyTotpCode({
    base32Secret: pendingSecret,
    submittedCode: params.submittedCode,
    nowMs,
    lastUsedStep: user.lastTotpStep,
  });

  if (!verification.valid) {
    const updatedBucket = recordTotpFailure(user.user_id, nowMs);
    const isLocked = updatedBucket.lockedUntilMs > nowMs;
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: getPatientIdForUser(user.user_id),
      record_id: null,
      action: "totp_enrolment_failed",
      access_result: "denied",
      reason: verification.replayed
        ? "Rejected replayed TOTP code during 2FA enrolment."
        : "Invalid TOTP verification code during 2FA enrolment.",
      accessed_at: nowIso,
    });
    return {
      success: false,
      locked: isLocked,
      error: isLocked
        ? "Too many failed two-factor attempts (5 in 15 minutes). Please wait 15 minutes and try again."
        : verification.replayed
          ? "That code was already used. Please wait for the next 30-second code."
          : "Invalid 6-digit verification code. Check your authenticator clock and try again.",
    };
  }

  failedTotpBuckets.delete(user.user_id);
  const recoveryCodes = generatePlaintextRecoveryCodes(RECOVERY_CODE_COUNT);
  const recoveryHashes = recoveryCodes.map((code) =>
    hashPassword(normalizeRecoveryCode(code))
  );

  user.totpSecretEncrypted = user.totpPendingSecretEncrypted;
  user.totpPendingSecretEncrypted = null;
  user.totpEnabled = true;
  user.totpEnrolledAt = nowIso;
  user.recoveryCodeHashes = recoveryHashes;
  user.lastTotpStep = verification.matchedStep!;

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: getPatientIdForUser(user.user_id),
    record_id: null,
    action: "totp_enrolled",
    access_result: "allowed",
    reason: `Two-factor authentication enrolled for user_id=${user.user_id}.`,
    accessed_at: nowIso,
  });

  return {
    success: true,
    recoveryCodes,
  };
}

/**
 * Verify a second-factor code (either a 6-digit TOTP code or a one-time recovery code).
 * - Rejects replayed TOTP steps (`matchedStep <= user.lastTotpStep`).
 * - Consumes matching recovery code hash immediately (each recovery code works once only).
 * - Rate-limits wrong attempts (5 wrong attempts per 15 minutes per user -> 15-minute lockout).
 */
export function verifySecondFactorCode(params: {
  userId: number;
  submittedCode: string;
  nowMs?: number;
}): {
  success: boolean;
  locked: boolean;
  replayed?: boolean;
  method?: "totp" | "recovery_code";
  remainingRecoveryCodes?: number;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user || !user.totpEnabled || !user.totpSecretEncrypted) {
    return {
      success: false,
      locked: false,
      error: "Two-factor authentication is not active for this account.",
    };
  }

  const patientId = getPatientIdForUser(user.user_id);
  const bucket = getOrUpdateTotpBucket(user.user_id, nowMs);
  if (bucket.lockedUntilMs > nowMs) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: patientId,
      record_id: null,
      action: "totp_rate_limited",
      access_result: "denied",
      reason:
        "2FA verification blocked due to 5 failed attempts within 15 minutes.",
      accessed_at: nowIso,
    });
    return {
      success: false,
      locked: true,
      error:
        "Too many failed two-factor attempts (5 in 15 minutes). This account is temporarily locked for 15 minutes.",
    };
  }

  const rawCode = (params.submittedCode ?? "").trim();
  const digitsOnly = rawCode.replace(/\s+/g, "");

  // 1. If 6 digits, verify as TOTP code
  if (/^\d{6}$/.test(digitsOnly)) {
    const secret = decryptTotpSecret(user.totpSecretEncrypted);
    if (!secret) {
      return {
        success: false,
        locked: false,
        error: "Unable to verify two-factor configuration.",
      };
    }

    const result = verifyTotpCode({
      base32Secret: secret,
      submittedCode: digitsOnly,
      nowMs,
      lastUsedStep: user.lastTotpStep,
    });

    if (result.valid && result.matchedStep !== undefined) {
      user.lastTotpStep = Math.max(
        user.lastTotpStep ?? 0,
        result.matchedStep
      );
      failedTotpBuckets.delete(user.user_id);
      store.auditLogs.push({
        audit_id: store.nextIds.audit++,
        actor_user_id: user.user_id,
        actor_hospital_id: user.hospital_id,
        patient_id: patientId,
        record_id: null,
        action: "totp_verified",
        access_result: "allowed",
        reason: `Two-factor TOTP verification succeeded for user_id=${user.user_id}.`,
        accessed_at: nowIso,
      });
      return {
        success: true,
        locked: false,
        method: "totp",
      };
    }

    const updatedBucket = recordTotpFailure(user.user_id, nowMs);
    const nowLocked = updatedBucket.lockedUntilMs > nowMs;

    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: patientId,
      record_id: null,
      action: result.replayed
        ? "totp_replay_rejected"
        : "totp_verification_failed",
      access_result: "denied",
      reason: result.replayed
        ? `Rejected replayed TOTP step for user_id=${user.user_id}.`
        : `Failed TOTP verification attempt for user_id=${user.user_id}.`,
      accessed_at: nowIso,
    });

    return {
      success: false,
      locked: nowLocked,
      replayed: result.replayed,
      error: nowLocked
        ? "Too many failed two-factor attempts (5 in 15 minutes). This account is temporarily locked for 15 minutes."
        : result.replayed
          ? "This two-factor code has already been used. Please wait for the next 30-second code."
          : "Invalid or expired two-factor code.",
    };
  }

  // 2. Otherwise check against one-time recovery code hashes
  const normalizedRecovery = normalizeRecoveryCode(rawCode);
  const hashes = Array.isArray(user.recoveryCodeHashes)
    ? user.recoveryCodeHashes
    : [];

  if (normalizedRecovery.length >= 8 && hashes.length > 0) {
    let matchedIndex = -1;
    for (let i = 0; i < hashes.length; i += 1) {
      if (verifyPassword(normalizedRecovery, hashes[i])) {
        matchedIndex = i;
        break;
      }
    }

    if (matchedIndex !== -1) {
      user.recoveryCodeHashes!.splice(matchedIndex, 1);
      failedTotpBuckets.delete(user.user_id);

      store.auditLogs.push({
        audit_id: store.nextIds.audit++,
        actor_user_id: user.user_id,
        actor_hospital_id: user.hospital_id,
        patient_id: patientId,
        record_id: null,
        action: "recovery_code_used",
        access_result: "allowed",
        reason: `One-time recovery code consumed for user_id=${user.user_id} (${user.recoveryCodeHashes!.length} remaining).`,
        accessed_at: nowIso,
      });

      return {
        success: true,
        locked: false,
        method: "recovery_code",
        remainingRecoveryCodes: user.recoveryCodeHashes!.length,
      };
    }
  }

  const updatedBucket = recordTotpFailure(user.user_id, nowMs);
  const nowLocked = updatedBucket.lockedUntilMs > nowMs;

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: patientId,
    record_id: null,
    action: "totp_verification_failed",
    access_result: "denied",
    reason: `Failed two-factor or recovery code verification for user_id=${user.user_id}.`,
    accessed_at: nowIso,
  });

  return {
    success: false,
    locked: nowLocked,
    error: nowLocked
      ? "Too many failed two-factor attempts (5 in 15 minutes). This account is temporarily locked for 15 minutes."
      : "Invalid two-factor code or recovery code.",
  };
}

/**
 * Verify step-up credentials (current password + TOTP/recovery code if 2FA is enabled).
 */
export function verifyStepUpCredentials(params: {
  userId: number;
  password: string;
  totpOrRecoveryCode?: string;
  nowMs?: number;
}): {
  success: boolean;
  locked?: boolean;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user) {
    return { success: false, error: "Active user account not found." };
  }

  const patientId = getPatientIdForUser(user.user_id);

  if (!verifyPassword(params.password ?? "", user.password_hash)) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: patientId,
      record_id: null,
      action: "step_up_failed",
      access_result: "denied",
      reason: `Step-up password verification failed for user_id=${user.user_id}.`,
      accessed_at: nowIso,
    });
    return {
      success: false,
      error: "Incorrect password.",
    };
  }

  if (user.totpEnabled) {
    const code = (params.totpOrRecoveryCode ?? "").trim();
    if (!code) {
      return {
        success: false,
        error: "Please enter your 6-digit two-factor code or a recovery code.",
      };
    }
    const secondFactor = verifySecondFactorCode({
      userId: user.user_id,
      submittedCode: code,
      nowMs,
    });
    if (!secondFactor.success) {
      return {
        success: false,
        locked: secondFactor.locked,
        error: secondFactor.error ?? "Invalid two-factor verification code.",
      };
    }
  }

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: patientId,
    record_id: null,
    action: "step_up_verified",
    access_result: "allowed",
    reason: `Step-up verification confirmed for user_id=${user.user_id}.`,
    accessed_at: nowIso,
  });

  return { success: true };
}

/**
 * Patient disables their own 2FA (requires step-up verification at the route layer).
 * Doctors and hospital admins are not permitted to disable 2FA because 2FA is mandatory for staff.
 */
export function disableOwnTotp(params: {
  userId: number;
  currentSessionId?: string;
  nowMs?: number;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user) {
    return {
      success: false,
      statusCode: 404,
      error: "Active user account not found.",
    };
  }

  if (user.role === "doctor" || user.role === "admin") {
    return {
      success: false,
      statusCode: 403,
      error:
        "Two-factor authentication is mandatory for doctors and hospital administrators and cannot be disabled.",
    };
  }

  user.totpSecretEncrypted = null;
  user.totpPendingSecretEncrypted = null;
  user.totpEnabled = false;
  user.totpEnrolledAt = null;
  user.recoveryCodeHashes = [];
  user.lastTotpStep = null;

  revokeAllUserSessions(
    user.user_id,
    "totp_disabled",
    params.currentSessionId,
    nowMs
  );

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: getPatientIdForUser(user.user_id),
    record_id: null,
    action: "totp_disabled",
    access_result: "allowed",
    reason: `Patient disabled two-factor authentication for user_id=${user.user_id}.`,
    accessed_at: nowIso,
  });

  return { success: true, statusCode: 200 };
}

/**
 * Hospital admin resets a doctor's 2FA within the same hospital (requires admin step-up).
 * Clears the doctor's encrypted TOTP secret and recovery codes, revokes all active sessions,
 * audit-logs the reset, and forces the doctor to re-enrol at next login.
 */
export function adminResetDoctor2fa(params: {
  adminUserId: number;
  doctorUserId: number;
  nowMs?: number;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const admin = store.users.find(
    (u) =>
      u.user_id === params.adminUserId &&
      u.role === "admin" &&
      u.is_active === 1 &&
      u.hospital_id !== null
  );
  if (!admin || !admin.hospital_id) {
    return {
      success: false,
      statusCode: 403,
      error: "Only an active hospital administrator can reset a doctor's 2FA.",
    };
  }

  const doctor = store.users.find(
    (u) =>
      u.user_id === params.doctorUserId &&
      u.role === "doctor" &&
      u.hospital_id === admin.hospital_id
  );
  if (!doctor) {
    return {
      success: false,
      statusCode: 404,
      error: "Doctor not found in your hospital.",
    };
  }

  doctor.totpSecretEncrypted = null;
  doctor.totpPendingSecretEncrypted = null;
  doctor.totpEnabled = false;
  doctor.totpEnrolledAt = null;
  doctor.recoveryCodeHashes = [];
  doctor.lastTotpStep = null;

  revokeAllUserSessions(doctor.user_id, "2fa_reset_by_admin", undefined, nowMs);

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: admin.user_id,
    actor_hospital_id: admin.hospital_id,
    patient_id: null,
    record_id: null,
    action: "doctor_2fa_reset_by_admin",
    access_result: "allowed",
    reason: `Admin user_id=${admin.user_id} reset 2FA for doctor user_id=${doctor.user_id}; all doctor sessions revoked and re-enrolment required at next login.`,
    accessed_at: nowIso,
  });

  return { success: true, statusCode: 200 };
}

/**
 * Change user password, enforce password policy (12+ chars, 200+ common list, no name/email,
 * no reuse of last 5 passwords), clear must_change_password flag, and revoke all other sessions.
 */
export function changeUserPassword(params: {
  userId: number;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  currentSessionId?: string;
  nowMs?: number;
}): { success: boolean; error?: string } {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const user = store.users.find(
    (u) => u.user_id === params.userId && u.is_active === 1
  );
  if (!user) {
    return { success: false, error: "Active user account not found." };
  }

  if (!verifyPassword(params.currentPassword ?? "", user.password_hash)) {
    return { success: false, error: "Current password is incorrect." };
  }

  const trimmedNew = (params.newPassword ?? "").trim();
  const trimmedConfirm = (params.confirmPassword ?? "").trim();

  if (trimmedNew !== trimmedConfirm) {
    return {
      success: false,
      error: "New password and confirmation do not match.",
    };
  }

  const policy = validatePasswordPolicy({
    password: trimmedNew,
    fullName: user.full_name,
    email: user.email,
    currentPasswordHash: user.password_hash,
    passwordHistoryHashes: user.passwordHistoryHashes,
  });

  if (!policy.valid) {
    return {
      success: false,
      error: policy.error,
    };
  }

  const newHash = hashPassword(trimmedNew);
  pushUserPasswordHash(user, newHash);
  user.must_change_password = false;

  revokeAllUserSessions(
    user.user_id,
    "password_changed",
    params.currentSessionId,
    nowMs
  );

  const link = store.patientUserLinks.find((l) => l.user_id === user.user_id);

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: link ? link.patient_id : null,
    record_id: null,
    action: "password_changed",
    access_result: "allowed",
    reason: "User completed password update; other active sessions revoked.",
    accessed_at: nowIso,
  });

  return { success: true };
}

/**
 * Hospital admin sets a temporary password for a doctor in their hospital or a patient registered in their hospital.
 * Forces password change at next login and revokes all of that user's active sessions.
 */
export function adminResetUserPassword(params: {
  adminUserId: number;
  targetUserId: number;
  temporaryPassword: string;
  nowMs?: number;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const admin = store.users.find(
    (u) =>
      u.user_id === params.adminUserId &&
      u.role === "admin" &&
      u.is_active === 1 &&
      u.hospital_id !== null
  );
  if (!admin || !admin.hospital_id) {
    return {
      success: false,
      statusCode: 403,
      error: "Only an active hospital administrator can reset user passwords.",
    };
  }

  const targetUser = store.users.find(
    (u) => u.user_id === params.targetUserId
  );
  if (!targetUser) {
    return {
      success: false,
      statusCode: 404,
      error: "Target user account not found.",
    };
  }

  let authorizedTarget = false;
  let linkedPatientId: number | null = null;

  if (
    targetUser.role === "doctor" &&
    targetUser.hospital_id === admin.hospital_id
  ) {
    authorizedTarget = true;
  } else if (targetUser.role === "patient") {
    const link = store.patientUserLinks.find(
      (l) => l.user_id === targetUser.user_id
    );
    if (link) {
      linkedPatientId = link.patient_id;
      authorizedTarget = store.patientHospitals.some(
        (ph) =>
          ph.patient_id === link.patient_id &&
          ph.hospital_id === admin.hospital_id
      );
    }
  }

  if (!authorizedTarget) {
    return {
      success: false,
      statusCode: 403,
      error:
        "Access denied: you can only reset passwords for doctors or patients in your own hospital.",
    };
  }

  const policy = validatePasswordPolicy({
    password: params.temporaryPassword,
    fullName: targetUser.full_name,
    email: targetUser.email,
    currentPasswordHash: targetUser.password_hash,
    passwordHistoryHashes: targetUser.passwordHistoryHashes,
  });

  if (!policy.valid) {
    return {
      success: false,
      statusCode: 400,
      error: policy.error,
    };
  }

  const newHash = hashPassword(params.temporaryPassword.trim());
  pushUserPasswordHash(targetUser, newHash);
  targetUser.must_change_password = true;

  revokeAllUserSessions(
    targetUser.user_id,
    "password_reset_by_admin",
    undefined,
    nowMs
  );

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: admin.user_id,
    actor_hospital_id: admin.hospital_id,
    patient_id: linkedPatientId,
    record_id: null,
    action: "password_reset_by_admin",
    access_result: "allowed",
    reason: `Admin user_id=${admin.user_id} set a temporary password for user_id=${targetUser.user_id}; all active sessions revoked and password change required at next login.`,
    accessed_at: nowIso,
  });

  return { success: true, statusCode: 200 };
}

/**
 * Self-service patient password reset using a one-time 2FA recovery code (no email reset exists).
 * Consumes the recovery code, enforces password policy and history, and invalidates all active sessions.
 */
export function resetPasswordWithRecoveryCode(params: {
  email: string;
  recoveryCode: string;
  newPassword: string;
  confirmPassword: string;
  clientIp?: string;
  nowMs?: number;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const normalizedEmail = (params.email ?? "").trim().toLowerCase();
  const normalizedIp = (params.clientIp ?? "127.0.0.1").trim() || "127.0.0.1";
  const userIpKey = `recovery_reset:${normalizedEmail}|${normalizedIp}`;

  const bucket = getOrUpdateLockoutBucket(failedLoginBuckets, userIpKey, nowMs);
  if (bucket.lockedUntilMs > nowMs) {
    return {
      success: false,
      statusCode: 429,
      error:
        "Too many failed recovery reset attempts. Please wait and try again.",
    };
  }

  const trimmedNew = (params.newPassword ?? "").trim();
  const trimmedConfirm = (params.confirmPassword ?? "").trim();
  if (trimmedNew !== trimmedConfirm) {
    return {
      success: false,
      statusCode: 400,
      error: "New password and confirmation do not match.",
    };
  }

  const user = store.users.find(
    (u) => u.email === normalizedEmail && u.is_active === 1
  );

  if (
    !user ||
    user.role !== "patient" ||
    !user.totpEnabled ||
    !Array.isArray(user.recoveryCodeHashes) ||
    user.recoveryCodeHashes.length === 0
  ) {
    verifyPassword(params.recoveryCode ?? "", DUMMY_SCRYPT_HASH);
    recordFailureInBucket(failedLoginBuckets, userIpKey, nowMs);
    return {
      success: false,
      statusCode: 401,
      error:
        "Invalid email or recovery code, or account is not eligible for recovery-code password reset.",
    };
  }

  const normalizedRecovery = normalizeRecoveryCode(params.recoveryCode ?? "");
  let matchedIndex = -1;
  for (let i = 0; i < user.recoveryCodeHashes.length; i += 1) {
    if (verifyPassword(normalizedRecovery, user.recoveryCodeHashes[i])) {
      matchedIndex = i;
      break;
    }
  }

  if (matchedIndex === -1) {
    recordFailureInBucket(failedLoginBuckets, userIpKey, nowMs);
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: null,
      patient_id: getPatientIdForUser(user.user_id),
      record_id: null,
      action: "password_recovery_reset_failed",
      access_result: "denied",
      reason: `Failed recovery-code password reset attempt for user_id=${user.user_id}.`,
      accessed_at: nowIso,
    });
    return {
      success: false,
      statusCode: 401,
      error:
        "Invalid email or recovery code, or account is not eligible for recovery-code password reset.",
    };
  }

  const policy = validatePasswordPolicy({
    password: trimmedNew,
    fullName: user.full_name,
    email: user.email,
    currentPasswordHash: user.password_hash,
    passwordHistoryHashes: user.passwordHistoryHashes,
  });

  if (!policy.valid) {
    return {
      success: false,
      statusCode: 400,
      error: policy.error,
    };
  }

  // Consume the one-time recovery code and update the password
  user.recoveryCodeHashes.splice(matchedIndex, 1);
  const newHash = hashPassword(trimmedNew);
  pushUserPasswordHash(user, newHash);
  user.must_change_password = false;
  failedLoginBuckets.delete(userIpKey);

  revokeAllUserSessions(
    user.user_id,
    "password_reset_via_recovery_code",
    undefined,
    nowMs
  );

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: null,
    patient_id: getPatientIdForUser(user.user_id),
    record_id: null,
    action: "password_reset_via_recovery_code",
    access_result: "allowed",
    reason: `Patient reset password using a one-time recovery code for user_id=${user.user_id}; all active sessions revoked.`,
    accessed_at: nowIso,
  });

  return { success: true, statusCode: 200 };
}

export function getActiveUserById(userId: number): AuthenticatedUser | null {
  const user = store.users.find(
    (u) => u.user_id === userId && u.is_active === 1
  );
  if (!user) {
    return null;
  }

  const hospital =
    user.hospital_id !== null
      ? store.hospitals.find((h) => h.hospital_id === user.hospital_id)
      : undefined;

  const patientLink =
    user.role === "patient"
      ? store.patientUserLinks.find((l) => l.user_id === user.user_id)
      : undefined;

  return {
    user_id: user.user_id,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    specialty: user.specialty,
    hospital_id: user.hospital_id,
    hospital_name: hospital ? hospital.hospital_name : null,
    patient_id: patientLink ? patientLink.patient_id : null,
    must_change_password: Boolean(user.must_change_password),
    totp_enabled: Boolean(user.totpEnabled),
    totp_enrolled_at: user.totpEnrolledAt ?? null,
    recovery_codes_remaining: Array.isArray(user.recoveryCodeHashes)
      ? user.recoveryCodeHashes.length
      : 0,
  };
}
