import crypto from "node:crypto";
import { store, UserRole, utcNowIso } from "../store.js";
import { seedPatientPortalDemo } from "../seed.js";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const LOGIN_MAX_FAILED_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

const failedLoginBuckets = new Map<string, number[]>();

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
    return { success: false, error: "Hospital name is required (up to 120 characters)." };
  }

  if (!hospitalCode || hospitalCode.length > 32) {
    return {
      success: false,
      error: "Hospital code is required (up to 32 characters).",
    };
  }

  if (!fullName || fullName.length > 120) {
    return { success: false, error: "Full name is required (up to 120 characters)." };
  }

  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return { success: false, error: "Please provide a valid email address." };
  }

  if (password.length < 12) {
    return {
      success: false,
      error: "Password must contain at least 12 non-whitespace characters.",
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
    if (patientPassword.length < 12) {
      return {
        success: false,
        error:
          "Demo patient password must contain at least 12 non-whitespace characters.",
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

  store.users.push({
    user_id: userId,
    hospital_id: hospitalId,
    full_name: fullName,
    email,
    password_hash: hashPassword(password),
    role: "admin",
    specialty: null,
    is_active: 1,
    must_change_password: false,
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
    user: {
      user_id: userId,
      full_name: fullName,
      email,
      role: "admin",
      specialty: null,
      hospital_id: hospitalId,
      hospital_name: hospitalName,
      patient_id: null,
      must_change_password: false,
    },
    seededPatientEmail: seedDemo ? patientEmail : undefined,
  };
}

export function authenticateUser(
  email: string,
  password: string
): AuthenticatedUser | null {
  const normalizedEmail = email.trim().toLowerCase();
  const user = store.users.find((u) => u.email === normalizedEmail);

  if (!user || user.is_active !== 1) {
    return null;
  }

  if (!verifyPassword(password, user.password_hash)) {
    return null;
  }

  return getActiveUserById(user.user_id);
}

export function resetLoginRateLimits(): void {
  failedLoginBuckets.clear();
}

function pruneBucket(key: string, nowMs: number): number[] {
  const existing = failedLoginBuckets.get(key) ?? [];
  const active = existing.filter(
    (ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS
  );
  if (active.length > 0) {
    failedLoginBuckets.set(key, active);
  } else {
    failedLoginBuckets.delete(key);
  }
  return active;
}

/**
 * Rate-limited login attempt (5 failed attempts per 15 minutes per email and IP).
 * Logs failed login attempts and lockouts to store.auditLogs WITHOUT ever storing
 * the attempted password.
 */
export function attemptUserLogin(params: {
  email: string;
  password: string;
  clientIp?: string;
  nowMs?: number;
}): {
  success: boolean;
  locked: boolean;
  error?: string;
  user?: AuthenticatedUser;
} {
  const nowMs = params.nowMs ?? Date.now();
  const normalizedEmail = (params.email ?? "").trim().toLowerCase();
  const normalizedIp = (params.clientIp ?? "127.0.0.1").trim() || "127.0.0.1";

  const userIpKey = `user_ip:${normalizedEmail}|${normalizedIp}`;
  const userOnlyKey = `user:${normalizedEmail}`;

  const userIpAttempts = pruneBucket(userIpKey, nowMs);
  const userOnlyAttempts = pruneBucket(userOnlyKey, nowMs);

  const matchedAccount = store.users.find((u) => u.email === normalizedEmail);

  if (
    userIpAttempts.length >= LOGIN_MAX_FAILED_ATTEMPTS ||
    userOnlyAttempts.length >= LOGIN_MAX_FAILED_ATTEMPTS
  ) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: matchedAccount ? matchedAccount.user_id : 0,
      actor_hospital_id: matchedAccount ? matchedAccount.hospital_id : null,
      patient_id: null,
      record_id: null,
      action: "login_rate_limited",
      access_result: "denied",
      reason:
        "Login blocked due to 5 failed attempts within 15 minutes (password not logged).",
      accessed_at: utcNowIso(),
    });
    return {
      success: false,
      locked: true,
      error:
        "Too many failed sign-in attempts (5 in 15 minutes). This account or IP is temporarily locked. Please wait 15 minutes and try again.",
    };
  }

  const authenticated = authenticateUser(normalizedEmail, params.password ?? "");
  if (!authenticated) {
    userIpAttempts.push(nowMs);
    failedLoginBuckets.set(userIpKey, userIpAttempts);
    userOnlyAttempts.push(nowMs);
    failedLoginBuckets.set(userOnlyKey, userOnlyAttempts);

    const nowLocked =
      userIpAttempts.length >= LOGIN_MAX_FAILED_ATTEMPTS ||
      userOnlyAttempts.length >= LOGIN_MAX_FAILED_ATTEMPTS;

    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: matchedAccount ? matchedAccount.user_id : 0,
      actor_hospital_id: matchedAccount ? matchedAccount.hospital_id : null,
      patient_id: null,
      record_id: null,
      action: "login_failed",
      access_result: "denied",
      reason: matchedAccount
        ? `Failed sign-in attempt for user_id=${matchedAccount.user_id} (password not logged).`
        : "Failed sign-in attempt for unknown account (password not logged).",
      accessed_at: utcNowIso(),
    });

    if (nowLocked) {
      return {
        success: false,
        locked: true,
        error:
          "Too many failed sign-in attempts (5 in 15 minutes). This account or IP is temporarily locked. Please wait 15 minutes and try again.",
      };
    }

    return {
      success: false,
      locked: false,
      error: "Invalid email or password, or account inactive.",
    };
  }

  failedLoginBuckets.delete(userIpKey);
  failedLoginBuckets.delete(userOnlyKey);

  return {
    success: true,
    locked: false,
    user: authenticated,
  };
}

/**
 * Change user password and clear must_change_password flag.
 */
export function changeUserPassword(params: {
  userId: number;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): { success: boolean; error?: string } {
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

  if (trimmedNew.length < 12) {
    return {
      success: false,
      error: "New password must contain at least 12 non-whitespace characters.",
    };
  }

  if (trimmedNew !== trimmedConfirm) {
    return {
      success: false,
      error: "New password and confirmation do not match.",
    };
  }

  if (verifyPassword(trimmedNew, user.password_hash)) {
    return {
      success: false,
      error: "New password must be different from your current temporary password.",
    };
  }

  user.password_hash = hashPassword(trimmedNew);
  user.must_change_password = false;

  const link = store.patientUserLinks.find((l) => l.user_id === user.user_id);

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: link ? link.patient_id : null,
    record_id: null,
    action: "password_changed",
    access_result: "allowed",
    reason: "User completed password update.",
    accessed_at: utcNowIso(),
  });

  return { success: true };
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
  };
}
