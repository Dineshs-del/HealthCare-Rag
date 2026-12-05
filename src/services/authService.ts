import crypto from "node:crypto";
import { store, UserRole, utcNowIso } from "../store.js";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface AuthenticatedUser {
  user_id: number;
  full_name: string;
  email: string;
  role: UserRole;
  hospital_id: number | null;
  hospital_name: string | null;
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
}): { success: boolean; error?: string; user?: AuthenticatedUser } {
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

  if (!hospitalName) {
    return { success: false, error: "Hospital name is required." };
  }

  if (!hospitalCode || hospitalCode.length > 32) {
    return {
      success: false,
      error: "Hospital code is required (up to 32 characters).",
    };
  }

  if (!fullName) {
    return { success: false, error: "Full name is required." };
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
    is_active: 1,
    created_at: now,
  });

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: userId,
    actor_hospital_id: hospitalId,
    patient_id: null,
    record_id: null,
    action: "initial_admin_created",
    access_result: "allowed",
    reason: "First-run hospital and admin account initialized.",
    accessed_at: now,
  });

  return {
    success: true,
    user: {
      user_id: userId,
      full_name: fullName,
      email,
      role: "admin",
      hospital_id: hospitalId,
      hospital_name: hospitalName,
    },
  };
}

export function authenticateUser(
  email: string,
  password: string
): AuthenticatedUser | null {
  const normalized = email.trim().toLowerCase();
  const user = store.users.find((u) => u.email === normalized);

  if (!user || user.is_active !== 1 || !user.password_hash) {
    return null;
  }

  if (!verifyPassword(password, user.password_hash)) {
    return null;
  }

  const hospital = user.hospital_id
    ? store.hospitals.find((h) => h.hospital_id === user.hospital_id)
    : undefined;

  return {
    user_id: user.user_id,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    hospital_id: user.hospital_id,
    hospital_name: hospital ? hospital.hospital_name : null,
  };
}

export function getActiveUserById(userId: number): AuthenticatedUser | null {
  const user = store.users.find((u) => u.user_id === userId);
  if (!user || user.is_active !== 1) {
    return null;
  }

  const hospital = user.hospital_id
    ? store.hospitals.find((h) => h.hospital_id === user.hospital_id)
    : undefined;

  return {
    user_id: user.user_id,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    hospital_id: user.hospital_id,
    hospital_name: hospital ? hospital.hospital_name : null,
  };
}
