import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { store, UserRole, UserSessionRecord, utcNowIso } from "../store.js";

export const STAFF_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes for doctors and admins
export const PATIENT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes for patients
export const STAFF_ABSOLUTE_LIFETIME_MS = 8 * 60 * 60 * 1000; // 8 hours for doctors and admins
export const PATIENT_ABSOLUTE_LIFETIME_MS = 12 * 60 * 60 * 1000; // 12 hours for patients
export const PENDING_2FA_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for pending-2fa state
export const DEFAULT_STEP_UP_MAX_AGE_SECONDS = 300; // 5 minutes for step-up verification

export interface SessionData {
  user_id?: number;
  public_id?: string;
  pending_2fa_user_id?: number;
  pending_2fa_expires_at?: number;
  step_up_verified_at?: number;
  step_up_return_to?: string;
  one_time_recovery_codes?: string[];
  csrf_token?: string;
  flash_message?: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

declare global {
  namespace Express {
    interface Request {
      sessionId: string;
      session: SessionData;
      resetSession: () => void;
    }
  }
}

export const HOST_COOKIE_NAME = "__Host-healthcare_session";
export const LEGACY_COOKIE_NAME = "healthcare_session";
const ANONYMOUS_SESSION_MAX_AGE_SECONDS = 3600;
const sessions = new Map<string, SessionData>();
const FALLBACK_DEV_SECRET = crypto.randomBytes(32).toString("hex");

export function getIdleTimeoutMs(role: UserRole): number {
  return role === "patient" ? PATIENT_IDLE_TIMEOUT_MS : STAFF_IDLE_TIMEOUT_MS;
}

export function getAbsoluteLifetimeMs(role: UserRole): number {
  return role === "patient"
    ? PATIENT_ABSOLUTE_LIFETIME_MS
    : STAFF_ABSOLUTE_LIFETIME_MS;
}

/**
 * Fail fast on startup when NODE_ENV=production and SESSION_SECRET is missing or too short.
 */
export function assertProductionSessionSecret(
  env: NodeJS.ProcessEnv = process.env
): void {
  const isProd = (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  const secret = (env.SESSION_SECRET ?? "").trim();
  if (isProd && secret.length < 32) {
    throw new Error(
      "FATAL: SESSION_SECRET environment variable must be set to at least 32 characters when NODE_ENV=production."
    );
  }
}

function getSigningSecret(): string {
  const configured = (process.env.SESSION_SECRET ?? "").trim();
  return configured.length >= 16 ? configured : FALLBACK_DEV_SECRET;
}

export function signSessionId(sessionId: string): string {
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(sessionId, "utf8")
    .digest("base64url");
  return `${sessionId}.${sig}`;
}

export function unsignSessionCookie(
  rawCookieVal: string | undefined
): string | null {
  if (!rawCookieVal) {
    return null;
  }
  const dotIdx = rawCookieVal.indexOf(".");
  if (dotIdx === -1) {
    return /^[a-f0-9]{64}$/.test(rawCookieVal) ? rawCookieVal : null;
  }
  const sessionId = rawCookieVal.slice(0, dotIdx);
  const providedSig = rawCookieVal.slice(dotIdx + 1);
  if (!sessionId || !providedSig) {
    return null;
  }
  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(sessionId, "utf8")
    .digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length) {
    return null;
  }
  return crypto.timingSafeEqual(a, b) ? sessionId : null;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function shouldUseSecureCookie(req?: Request): boolean {
  const isProd =
    (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  if (isProd) {
    return true;
  }
  const envVal = (process.env.SESSION_HTTPS_ONLY ?? "true").trim().toLowerCase();
  if (envVal === "0" || envVal === "false" || envVal === "no") {
    return false;
  }
  if (!req) {
    return false;
  }
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (req.secure || forwardedProto === "https") {
    return true;
  }
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
  if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) {
    return false;
  }
  return true;
}

/**
 * Determine SameSite policy:
 * - In production or when SESSION_SAMESITE=Strict, returns "Strict".
 * - In local HTTP dev or when SESSION_SAMESITE=Lax, allows "Lax" so top-level navigation links work smoothly.
 */
export function resolveSameSiteAttribute(): "Strict" | "Lax" {
  const configured = (process.env.SESSION_SAMESITE ?? "")
    .trim()
    .toLowerCase();
  if (configured === "lax") {
    return "Lax";
  }
  if (configured === "strict") {
    return "Strict";
  }
  const isProd =
    (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  return isProd ? "Strict" : "Strict";
}

/**
 * Build the Set-Cookie header string for a session ID.
 * Uses `__Host-healthcare_session` with `Secure`, `HttpOnly`, `Path=/`, and `SameSite=Strict` (or `Lax`)
 * when running over HTTPS / in production, and falls back to `healthcare_session` on plain HTTP localhost
 * where RFC 6265bis forbids `__Host-` without `Secure`.
 */
export function buildSessionCookieHeader(
  req: Request | undefined,
  sessionId: string,
  maxAgeSeconds: number = ANONYMOUS_SESSION_MAX_AGE_SECONDS
): string {
  const secure = shouldUseSecureCookie(req);
  const cookieName = secure ? HOST_COOKIE_NAME : LEGACY_COOKIE_NAME;
  const signedVal = signSessionId(sessionId);
  const sameSite = resolveSameSiteAttribute();

  const parts = [
    `${cookieName}=${encodeURIComponent(signedVal)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSeconds}`,
    `SameSite=${sameSite}`,
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function emitSessionCookie(
  req: Request,
  res: Response,
  sessionId: string,
  maxAgeSeconds: number = ANONYMOUS_SESSION_MAX_AGE_SECONDS
): void {
  res.setHeader(
    "Set-Cookie",
    buildSessionCookieHeader(req, sessionId, maxAgeSeconds)
  );
}

/**
 * Parse a coarse device description (browser family + OS family) from User-Agent.
 */
export function parseCoarseDevice(userAgentRaw: string | undefined): string {
  const ua = (userAgentRaw ?? "").trim();
  if (!ua) {
    return "Unknown Client";
  }

  let browser = "Browser";
  if (/Edg\//i.test(ua)) {
    browser = "Edge";
  } else if (/OPR\/|Opera/i.test(ua)) {
    browser = "Opera";
  } else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) {
    browser = "Chrome";
  } else if (/Firefox\//i.test(ua)) {
    browser = "Firefox";
  } else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) {
    browser = "Safari";
  } else if (/curl|wget|node|axios|python|postman/i.test(ua)) {
    browser = "Automated Client";
  }

  let os = "Unknown OS";
  if (/iPhone|iPad|iPod/i.test(ua)) {
    os = "iOS";
  } else if (/Android/i.test(ua)) {
    os = "Android";
  } else if (/Windows NT/i.test(ua)) {
    os = "Windows";
  } else if (/Mac OS X|Macintosh/i.test(ua)) {
    os = "macOS";
  } else if (/Linux/i.test(ua)) {
    os = "Linux";
  }

  if (browser === "Automated Client" && os === "Unknown OS") {
    return "Automated Client";
  }
  return `${browser} on ${os}`;
}

/**
 * Truncate an IP address to a privacy-preserving network prefix so full IPs are never stored:
 * - IPv4 `a.b.c.d` (or `::ffff:a.b.c.d`) -> `a.b.c.0/24`
 * - IPv6 -> first 3 hextets `xxxx:xxxx:xxxx::/48` (or `::1/128` for loopback)
 */
export function truncateIpPrefix(rawIp: string | undefined): string {
  let cleaned = (rawIp ?? "").trim();
  if (!cleaned) {
    return "127.0.0.0/24";
  }
  if (cleaned.startsWith("::ffff:")) {
    cleaned = cleaned.slice(7);
  }
  // Strip port if attached to IPv4 (e.g. 127.0.0.1:54321)
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(cleaned)) {
    cleaned = cleaned.split(":")[0];
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(
    cleaned
  );
  if (ipv4Match) {
    return `${ipv4Match[1]}.${ipv4Match[2]}.${ipv4Match[3]}.0/24`;
  }

  if (cleaned === "::1" || cleaned === "0:0:0:0:0:0:0:1") {
    return "::1/128";
  }

  if (cleaned.includes(":")) {
    const hextets = cleaned.split(":").filter(Boolean);
    const prefix = hextets.slice(0, 3).join(":");
    return `${prefix || "fe80"}::/48`;
  }

  return "127.0.0.0/24";
}

export function getClientIpFromRequest(req: Request): string {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")[0]
    .trim();
  return forwarded || req.ip || req.socket?.remoteAddress || "127.0.0.1";
}

/**
 * Create and persist an authenticated session record in `store.userSessions` and the in-memory session map.
 */
export function createUserSessionRecord(params: {
  sessionId?: string;
  userId: number;
  role: UserRole;
  userAgent?: string;
  clientIp?: string;
  nowMs?: number;
  stepUpVerified?: boolean;
}): UserSessionRecord {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const sessionId = params.sessionId ?? crypto.randomBytes(32).toString("hex");
  const publicId = crypto.randomBytes(16).toString("hex");
  const idleTimeoutMs = getIdleTimeoutMs(params.role);
  const absoluteLifetimeMs = getAbsoluteLifetimeMs(params.role);
  const coarseDevice = parseCoarseDevice(params.userAgent);
  const ipPrefix = truncateIpPrefix(params.clientIp);

  const record: UserSessionRecord = {
    session_id: sessionId,
    public_id: publicId,
    user_id: params.userId,
    role: params.role,
    created_at: nowIso,
    created_at_ms: nowMs,
    last_seen_at: nowIso,
    last_seen_at_ms: nowMs,
    idle_expires_at_ms: nowMs + idleTimeoutMs,
    absolute_expires_at_ms: nowMs + absoluteLifetimeMs,
    coarse_device: coarseDevice,
    ip_prefix: ipPrefix,
    step_up_verified_at_ms: params.stepUpVerified ? nowMs : null,
    revoked: false,
    revoked_at: null,
    revoked_reason: null,
  };

  // Remove any existing record with the same session_id before inserting
  const existingIdx = store.userSessions.findIndex(
    (s) => s.session_id === sessionId
  );
  if (existingIdx !== -1) {
    store.userSessions.splice(existingIdx, 1);
  }
  store.userSessions.push(record);

  const sessionData: SessionData = sessions.get(sessionId) ?? {
    createdAt: nowMs,
    lastSeenAt: nowMs,
    expiresAt: nowMs + idleTimeoutMs,
  };
  sessionData.user_id = params.userId;
  sessionData.public_id = publicId;
  sessionData.createdAt = nowMs;
  sessionData.lastSeenAt = nowMs;
  sessionData.expiresAt = Math.min(
    nowMs + idleTimeoutMs,
    nowMs + absoluteLifetimeMs
  );
  if (params.stepUpVerified) {
    sessionData.step_up_verified_at = nowMs;
  } else {
    delete sessionData.step_up_verified_at;
  }
  delete sessionData.pending_2fa_user_id;
  delete sessionData.pending_2fa_expires_at;
  if (!sessionData.csrf_token) {
    sessionData.csrf_token = crypto.randomBytes(32).toString("base64url");
  }
  sessions.set(sessionId, sessionData);

  return record;
}

/**
 * Promote an Express request session to a full authenticated user session with session ID rotation.
 */
export function establishAuthenticatedRequestSession(params: {
  req: Request;
  res: Response;
  userId: number;
  role: UserRole;
  nowMs?: number;
  stepUpVerified?: boolean;
}): UserSessionRecord {
  const nowMs = params.nowMs ?? Date.now();
  params.req.resetSession();
  const record = createUserSessionRecord({
    sessionId: params.req.sessionId,
    userId: params.userId,
    role: params.role,
    userAgent: String(params.req.headers["user-agent"] ?? ""),
    clientIp: getClientIpFromRequest(params.req),
    nowMs,
    stepUpVerified: params.stepUpVerified,
  });

  params.req.session = sessions.get(params.req.sessionId)!;
  const maxAgeSeconds = Math.floor(getAbsoluteLifetimeMs(params.role) / 1000);
  emitSessionCookie(params.req, params.res, params.req.sessionId, maxAgeSeconds);
  return record;
}

/**
 * Validate a session ID against idle timeout, absolute lifetime, explicit revocation,
 * and active user status. Updates `last_seen_at` if valid.
 */
export function validateAndTouchSession(
  sessionId: string,
  nowMs: number = Date.now()
): {
  valid: boolean;
  reason?:
    | "not_found"
    | "revoked"
    | "user_deactivated"
    | "idle_timeout"
    | "absolute_timeout";
  userId?: number;
  sessionRecord?: UserSessionRecord;
} {
  const record = store.userSessions.find((s) => s.session_id === sessionId);
  const memData = sessions.get(sessionId);

  if (!record) {
    if (!memData || !memData.user_id) {
      return { valid: false, reason: "not_found" };
    }
    const user = store.users.find((u) => u.user_id === memData.user_id);
    if (!user || user.is_active !== 1) {
      sessions.delete(sessionId);
      return { valid: false, reason: "user_deactivated" };
    }
    const created = createUserSessionRecord({
      sessionId,
      userId: user.user_id,
      role: user.role,
      nowMs: memData.createdAt || nowMs,
    });
    return validateAndTouchSession(created.session_id, nowMs);
  }

  if (record.revoked) {
    sessions.delete(sessionId);
    return { valid: false, reason: "revoked" };
  }

  const user = store.users.find((u) => u.user_id === record.user_id);
  if (!user || user.is_active !== 1) {
    record.revoked = true;
    record.revoked_at = new Date(nowMs).toISOString();
    record.revoked_reason = "user_deactivated";
    sessions.delete(sessionId);
    return { valid: false, reason: "user_deactivated" };
  }

  const idleTimeoutMs = getIdleTimeoutMs(user.role);
  const absoluteLifetimeMs = getAbsoluteLifetimeMs(user.role);

  if (nowMs - record.created_at_ms > absoluteLifetimeMs) {
    record.revoked = true;
    record.revoked_at = new Date(nowMs).toISOString();
    record.revoked_reason = "absolute_timeout";
    sessions.delete(sessionId);
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: null,
      record_id: null,
      action: "session_absolute_timeout",
      access_result: "denied",
      reason: `Session ended after reaching ${Math.round(
        absoluteLifetimeMs / 3600000
      )}-hour absolute lifetime limit.`,
      accessed_at: new Date(nowMs).toISOString(),
    });
    return { valid: false, reason: "absolute_timeout" };
  }

  if (nowMs - record.last_seen_at_ms > idleTimeoutMs) {
    record.revoked = true;
    record.revoked_at = new Date(nowMs).toISOString();
    record.revoked_reason = "idle_timeout";
    sessions.delete(sessionId);
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: null,
      record_id: null,
      action: "session_idle_timeout",
      access_result: "denied",
      reason: `Session ended after ${Math.round(
        idleTimeoutMs / 60000
      )} minutes of inactivity.`,
      accessed_at: new Date(nowMs).toISOString(),
    });
    return { valid: false, reason: "idle_timeout" };
  }

  record.last_seen_at_ms = nowMs;
  record.last_seen_at = new Date(nowMs).toISOString();
  record.idle_expires_at_ms = nowMs + idleTimeoutMs;

  if (memData) {
    memData.lastSeenAt = nowMs;
    memData.expiresAt = Math.min(
      record.idle_expires_at_ms,
      record.absolute_expires_at_ms
    );
  } else {
    sessions.set(sessionId, {
      user_id: user.user_id,
      public_id: record.public_id,
      step_up_verified_at: record.step_up_verified_at_ms ?? undefined,
      csrf_token: crypto.randomBytes(32).toString("base64url"),
      createdAt: record.created_at_ms,
      lastSeenAt: nowMs,
      expiresAt: Math.min(
        record.idle_expires_at_ms,
        record.absolute_expires_at_ms
      ),
    });
  }

  return {
    valid: true,
    userId: user.user_id,
    sessionRecord: record,
  };
}

/**
 * List all active (non-revoked, non-expired) sessions for a user.
 */
export function listActiveUserSessions(
  userId: number,
  currentSessionId?: string,
  nowMs: number = Date.now()
): Array<{
  public_id: string;
  user_id: number;
  role: UserRole;
  created_at: string;
  last_seen_at: string;
  coarse_device: string;
  ip_prefix: string;
  is_current: boolean;
}> {
  const user = store.users.find((u) => u.user_id === userId && u.is_active === 1);
  if (!user) {
    return [];
  }
  const idleTimeoutMs = getIdleTimeoutMs(user.role);
  const absoluteLifetimeMs = getAbsoluteLifetimeMs(user.role);

  const active: Array<{
    public_id: string;
    user_id: number;
    role: UserRole;
    created_at: string;
    last_seen_at: string;
    last_seen_at_ms: number;
    coarse_device: string;
    ip_prefix: string;
    is_current: boolean;
  }> = [];

  for (const s of store.userSessions) {
    if (s.user_id !== userId || s.revoked) {
      continue;
    }
    if (
      nowMs - s.created_at_ms > absoluteLifetimeMs ||
      nowMs - s.last_seen_at_ms > idleTimeoutMs
    ) {
      s.revoked = true;
      s.revoked_at = new Date(nowMs).toISOString();
      s.revoked_reason = "expired";
      sessions.delete(s.session_id);
      continue;
    }
    active.push({
      public_id: s.public_id,
      user_id: s.user_id,
      role: s.role,
      created_at: s.created_at,
      last_seen_at: s.last_seen_at,
      last_seen_at_ms: s.last_seen_at_ms,
      coarse_device: s.coarse_device,
      ip_prefix: s.ip_prefix,
      is_current: Boolean(currentSessionId && s.session_id === currentSessionId),
    });
  }

  active.sort(
    (a, b) =>
      Number(b.is_current) - Number(a.is_current) ||
      b.last_seen_at_ms - a.last_seen_at_ms
  );

  return active.map(({ last_seen_at_ms: _ignored, ...rest }) => rest);
}

/**
 * Revoke a single session owned by `userId` by its public handle `publicId`.
 */
export function revokeUserSessionByPublicId(
  userId: number,
  publicId: string,
  reason: string = "user_revoked",
  nowMs: number = Date.now()
): boolean {
  const record = store.userSessions.find(
    (s) => s.user_id === userId && s.public_id === publicId && !s.revoked
  );
  if (!record) {
    return false;
  }
  record.revoked = true;
  record.revoked_at = new Date(nowMs).toISOString();
  record.revoked_reason = reason;
  sessions.delete(record.session_id);
  return true;
}

/**
 * Revoke all active sessions for a user (optionally keeping one `exceptSessionId`).
 */
export function revokeAllUserSessions(
  userId: number,
  reason: string = "revoke_all",
  exceptSessionId?: string,
  nowMs: number = Date.now()
): number {
  let revokedCount = 0;
  const nowIso = new Date(nowMs).toISOString();
  for (const s of store.userSessions) {
    if (s.user_id !== userId || s.revoked) {
      continue;
    }
    if (exceptSessionId && s.session_id === exceptSessionId) {
      continue;
    }
    s.revoked = true;
    s.revoked_at = nowIso;
    s.revoked_reason = reason;
    sessions.delete(s.session_id);
    revokedCount += 1;
  }

  for (const [sid, data] of sessions.entries()) {
    if (data.user_id === userId && sid !== exceptSessionId) {
      sessions.delete(sid);
    }
  }

  return revokedCount;
}

export function clearAllInMemorySessions(): void {
  sessions.clear();
}

export function getInMemorySession(sessionId: string): SessionData | undefined {
  return sessions.get(sessionId);
}

export function sessionMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const cookies = parseCookies(req.headers.cookie);
  const rawCookie =
    cookies[HOST_COOKIE_NAME] ?? cookies[LEGACY_COOKIE_NAME] ?? undefined;
  const existingId = unsignSessionCookie(rawCookie);
  const now = Date.now();

  let sessionId = existingId ?? undefined;
  let data = sessionId ? sessions.get(sessionId) : undefined;

  // Check if session exists in persisted store.userSessions even after process restart
  if (!data && sessionId) {
    const check = validateAndTouchSession(sessionId, now);
    if (check.valid) {
      data = sessions.get(sessionId);
    }
  } else if (data && data.user_id && sessionId) {
    const check = validateAndTouchSession(sessionId, now);
    if (!check.valid) {
      data = undefined;
    }
  }

  // Expire pending-2fa state after 5 minutes
  if (
    data &&
    data.pending_2fa_user_id &&
    data.pending_2fa_expires_at &&
    now > data.pending_2fa_expires_at
  ) {
    delete data.pending_2fa_user_id;
    delete data.pending_2fa_expires_at;
  }

  if (!data || data.expiresAt <= now) {
    if (sessionId) {
      sessions.delete(sessionId);
    }
    sessionId = crypto.randomBytes(32).toString("hex");
    data = {
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + ANONYMOUS_SESSION_MAX_AGE_SECONDS * 1000,
    };
    sessions.set(sessionId, data);
    emitSessionCookie(req, res, sessionId);
  } else if (!data.user_id) {
    data.lastSeenAt = now;
    data.expiresAt = now + ANONYMOUS_SESSION_MAX_AGE_SECONDS * 1000;
  }

  req.sessionId = sessionId!;
  req.session = data;

  req.resetSession = () => {
    const oldSessionRecord = store.userSessions.find(
      (s) => s.session_id === req.sessionId && !s.revoked
    );
    if (oldSessionRecord) {
      oldSessionRecord.revoked = true;
      oldSessionRecord.revoked_at = utcNowIso();
      oldSessionRecord.revoked_reason = "session_rotated";
    }
    sessions.delete(req.sessionId);
    const freshNow = Date.now();
    const freshId = crypto.randomBytes(32).toString("hex");
    const freshData: SessionData = {
      createdAt: freshNow,
      lastSeenAt: freshNow,
      expiresAt: freshNow + ANONYMOUS_SESSION_MAX_AGE_SECONDS * 1000,
    };
    sessions.set(freshId, freshData);
    req.sessionId = freshId;
    req.session = freshData;
    emitSessionCookie(req, res, freshId);
  };

  next();
}

/**
 * Sanitize an internal return path to prevent open redirects.
 */
export function sanitizeReturnToPath(
  candidate: unknown,
  fallback = "/dashboard"
): string {
  const raw = typeof candidate === "string" ? candidate.trim() : "";
  if (
    !raw ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    raw.startsWith("/login") ||
    raw.startsWith("/logout")
  ) {
    return fallback;
  }
  return raw;
}

/**
 * Map a sensitive POST path to a safe GET page where the user can resume their action after step-up.
 */
function resolveSafeReturnUrlForRequest(req: Request): string {
  if (req.method === "GET") {
    return sanitizeReturnToPath(req.originalUrl, "/dashboard");
  }
  const path = req.path;
  if (path === "/patient/consents/new") {
    return "/patient/consents/new";
  }
  if (path === "/patient/consents/revoke-all") {
    return "/patient/consents";
  }
  const groupGrantRevokeMatch = /^\/patient\/consents\/groups\/(\d+)\/revoke$/.exec(
    path
  );
  if (groupGrantRevokeMatch) {
    return "/patient/consents";
  }
  const groupGrantUpdateMatch = /^\/patient\/consents\/groups\/(\d+)\/update$/.exec(
    path
  );
  if (groupGrantUpdateMatch) {
    return `/patient/consents/groups/${groupGrantUpdateMatch[1]}/edit`;
  }
  const patientReqMatch = /^\/patient\/requests\/(\d+)\/(approve|deny)$/.exec(
    path
  );
  if (patientReqMatch) {
    return `/patient/requests/${patientReqMatch[1]}/review`;
  }
  if (path.startsWith("/admin")) {
    return "/admin";
  }
  if (path === "/account/change-password") {
    return "/account/change-password";
  }
  if (path.startsWith("/account/security/2fa")) {
    return "/account/security/2fa";
  }
  return "/dashboard";
}

export function isStepUpValid(
  req: Request,
  maxAgeSeconds: number = DEFAULT_STEP_UP_MAX_AGE_SECONDS,
  nowMs: number = Date.now()
): boolean {
  const sessionRecord = store.userSessions.find(
    (s) => s.session_id === req.sessionId && !s.revoked
  );
  const stepUpAt =
    sessionRecord?.step_up_verified_at_ms ??
    req.session?.step_up_verified_at ??
    null;
  if (stepUpAt === null || stepUpAt === undefined) {
    return false;
  }
  return nowMs - stepUpAt <= maxAgeSeconds * 1000;
}

export function markStepUpVerified(
  req: Request,
  nowMs: number = Date.now()
): void {
  req.session.step_up_verified_at = nowMs;
  const sessionRecord = store.userSessions.find(
    (s) => s.session_id === req.sessionId && !s.revoked
  );
  if (sessionRecord) {
    sessionRecord.step_up_verified_at_ms = nowMs;
  }
}

/**
 * Reusable middleware requiring fresh step-up verification (password + TOTP if enabled)
 * within `maxAgeSeconds` (defaults to 300 seconds = 5 minutes).
 */
export function requireRecentAuth(
  maxAgeSeconds: number = DEFAULT_STEP_UP_MAX_AGE_SECONDS
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const userId = req.session?.user_id;
    if (!userId) {
      res.redirect(303, "/login");
      return;
    }

    const user = store.users.find(
      (u) => u.user_id === userId && u.is_active === 1
    );
    if (!user) {
      req.resetSession();
      res.redirect(303, "/login");
      return;
    }

    if (isStepUpValid(req, maxAgeSeconds)) {
      next();
      return;
    }

    const returnTo = resolveSafeReturnUrlForRequest(req);
    req.session.step_up_return_to = returnTo;

    const link = store.patientUserLinks.find((l) => l.user_id === user.user_id);
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: link ? link.patient_id : null,
      record_id: null,
      action: "step_up_required",
      access_result: "denied",
      reason: `Step-up re-verification required before sensitive action (${req.method} ${req.path}).`,
      accessed_at: utcNowIso(),
    });

    res.redirect(
      303,
      `/account/reverify?returnTo=${encodeURIComponent(returnTo)}`
    );
  };
}

export function createCsrfToken(req: Request): string {
  if (!req.session.csrf_token) {
    req.session.csrf_token = crypto.randomBytes(32).toString("base64url");
  }
  return req.session.csrf_token;
}

export function verifyOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }
  try {
    const parsedOrigin = new URL(origin);
    const expectedHost = String(
      req.headers["x-forwarded-host"] || req.headers.host || ""
    )
      .split(",")[0]
      .trim()
      .toLowerCase();
    return (
      Boolean(expectedHost) && parsedOrigin.host.toLowerCase() === expectedHost
    );
  } catch {
    return false;
  }
}

export function verifyCsrfToken(
  req: Request,
  submittedToken: unknown
): boolean {
  if (!verifyOrigin(req)) {
    return false;
  }
  const expected = req.session.csrf_token;
  if (
    typeof expected !== "string" ||
    typeof submittedToken !== "string" ||
    !expected
  ) {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const submittedBuf = Buffer.from(submittedToken, "utf8");
  if (expectedBuf.length !== submittedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, submittedBuf);
}

export function setFlashMessage(req: Request, message: string): void {
  req.session.flash_message = message;
}

export function popFlashMessage(req: Request): string {
  const message = req.session.flash_message ?? "";
  delete req.session.flash_message;
  return message;
}
