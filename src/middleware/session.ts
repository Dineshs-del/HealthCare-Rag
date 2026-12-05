import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export interface SessionData {
  user_id?: number;
  csrf_token?: string;
  flash_message?: string;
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

const COOKIE_NAME = "healthcare_session";
const SESSION_MAX_AGE_SECONDS = 3600;
const sessions = new Map<string, SessionData>();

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
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

function shouldUseSecureCookie(req: Request): boolean {
  const envVal = (process.env.SESSION_HTTPS_ONLY ?? "true").trim().toLowerCase();
  if (envVal === "0" || envVal === "false" || envVal === "no") {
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

function emitSessionCookie(
  req: Request,
  res: Response,
  sessionId: string
): void {
  const secure = shouldUseSecureCookie(req);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];
  if (secure) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function sessionMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const cookies = parseCookies(req.headers.cookie);
  const existingId = cookies[COOKIE_NAME];
  const now = Date.now();

  let sessionId = existingId;
  let data = sessionId ? sessions.get(sessionId) : undefined;

  if (!data || data.expiresAt <= now) {
    if (sessionId) {
      sessions.delete(sessionId);
    }
    sessionId = crypto.randomBytes(32).toString("hex");
    data = { expiresAt: now + SESSION_MAX_AGE_SECONDS * 1000 };
    sessions.set(sessionId, data);
    emitSessionCookie(req, res, sessionId);
  } else {
    data.expiresAt = now + SESSION_MAX_AGE_SECONDS * 1000;
  }

  req.sessionId = sessionId;
  req.session = data;

  req.resetSession = () => {
    sessions.delete(req.sessionId);
    const freshId = crypto.randomBytes(32).toString("hex");
    const freshData: SessionData = {
      expiresAt: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
    };
    sessions.set(freshId, freshData);
    req.sessionId = freshId;
    req.session = freshData;
    emitSessionCookie(req, res, freshId);
  };

  next();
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
    return Boolean(expectedHost) && parsedOrigin.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

export function verifyCsrfToken(req: Request, submittedToken: unknown): boolean {
  if (!verifyOrigin(req)) {
    return false;
  }
  const expected = req.session.csrf_token;
  if (typeof expected !== "string" || typeof submittedToken !== "string" || !expected) {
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
