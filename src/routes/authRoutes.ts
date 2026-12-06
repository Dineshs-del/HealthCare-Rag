import crypto from "node:crypto";
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { store, utcNowIso } from "../store.js";
import {
  attemptUserLogin,
  AuthenticatedUser,
  beginTotpEnrolment,
  changeUserPassword,
  confirmTotpEnrolment,
  createInitialAccount,
  disableOwnTotp,
  getActiveUserById,
  needsInitialSetup,
  recordSuccessfulLoginEvent,
  resetPasswordWithRecoveryCode,
  verifySecondFactorCode,
  verifyStepUpCredentials,
} from "../services/authService.js";
import {
  createCsrfToken,
  DEFAULT_STEP_UP_MAX_AGE_SECONDS,
  establishAuthenticatedRequestSession,
  getAbsoluteLifetimeMs,
  getClientIpFromRequest,
  getIdleTimeoutMs,
  listActiveUserSessions,
  markStepUpVerified,
  PENDING_2FA_TIMEOUT_MS,
  popFlashMessage,
  requireRecentAuth,
  revokeAllUserSessions,
  revokeUserSessionByPublicId,
  sanitizeReturnToPath,
  setFlashMessage,
  validateAndTouchSession,
  verifyCsrfToken,
} from "../middleware/session.js";

export function getCurrentUser(req: Request): AuthenticatedUser | null {
  const userId = req.session?.user_id;
  if (!userId) {
    return null;
  }

  if (req.sessionId) {
    const sessionCheck = validateAndTouchSession(req.sessionId);
    if (!sessionCheck.valid) {
      req.resetSession();
      return null;
    }
  }

  const user = getActiveUserById(userId);
  if (!user) {
    req.resetSession();
    return null;
  }
  return user;
}

/**
 * Global authentication & security gate middleware:
 * 1. Ensures pending-2fa sessions can NEVER access any protected route.
 * 2. Rejects deactivated users or expired/revoked sessions on every request.
 * 3. Forces users with `must_change_password` to complete `/account/change-password` first.
 * 4. Forces doctors and hospital admins without 2FA (`!totp_enabled`) to enrol at `/account/security/2fa`
 *    before accessing any other route.
 */
export function enforceAuthGatesMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const path = req.path;

  // Always allow static assets and health checks
  if (
    path === "/" ||
    path === "/health" ||
    path === "/healthz" ||
    path.startsWith("/static/")
  ) {
    next();
    return;
  }

  // 1. If session is in pending-2fa state (and not a full session), block all protected routes
  if (req.session?.pending_2fa_user_id && !req.session?.user_id) {
    const allowedPendingPaths = new Set([
      "/login",
      "/login/2fa",
      "/logout",
      "/reset-password/recovery",
    ]);
    if (!allowedPendingPaths.has(path)) {
      res.redirect(303, "/login/2fa");
      return;
    }
    next();
    return;
  }

  // 2. If session claims a user_id, verify user is active and session is valid
  if (req.session?.user_id) {
    const user = getCurrentUser(req);
    if (!user) {
      res.redirect(303, "/login");
      return;
    }

    // 3. Forced temporary password change gate
    if (user.must_change_password) {
      const allowedPasswordChangePaths = new Set([
        "/account/change-password",
        "/account/reverify",
        "/logout",
      ]);
      if (!allowedPasswordChangePaths.has(path)) {
        setFlashMessage(
          req,
          "Please update your temporary password before continuing."
        );
        res.redirect(303, "/account/change-password");
        return;
      }
      next();
      return;
    }

    // 4. Mandatory 2FA enrolment gate for doctors and hospital admins
    if (
      (user.role === "doctor" || user.role === "admin") &&
      !user.totp_enabled
    ) {
      const allowed2faEnrolmentPaths = new Set([
        "/account/security/2fa",
        "/account/security/2fa/enable",
        "/account/reverify",
        "/logout",
      ]);
      if (!allowed2faEnrolmentPaths.has(path)) {
        setFlashMessage(
          req,
          "Hospital security policy requires two-factor authentication (2FA) for all doctors and administrators. Please enrol below to continue."
        );
        res.redirect(303, "/account/security/2fa");
        return;
      }
    }
  }

  next();
}

function getDefaultDestinationForRole(user: AuthenticatedUser): string {
  if (user.must_change_password) {
    return "/account/change-password";
  }
  if (
    (user.role === "doctor" || user.role === "admin") &&
    !user.totp_enabled
  ) {
    return "/account/security/2fa";
  }
  if (user.role === "admin") {
    return "/admin";
  }
  if (user.role === "doctor") {
    return "/doctor";
  }
  if (user.role === "patient") {
    return "/patient";
  }
  return "/dashboard";
}

export const authRouter = Router();

authRouter.get("/login", (req, res) => {
  const user = getCurrentUser(req);
  if (user) {
    return res.redirect(303, getDefaultDestinationForRole(user));
  }

  return res.render("login", {
    csrf_token: createCsrfToken(req),
    error: null,
    message: popFlashMessage(req),
    needs_setup: needsInitialSetup(),
  });
});

/**
 * First-run hospital and administrator setup.
 */
authRouter.post("/setup-account", (req, res) => {
  const submittedCsrf = req.body?.csrf_token;
  if (!verifyCsrfToken(req, submittedCsrf)) {
    req.resetSession();
    return res.status(403).render("login", {
      csrf_token: createCsrfToken(req),
      error: "Your session expired. Please try again.",
      message: null,
      needs_setup: needsInitialSetup(),
    });
  }

  const result = createInitialAccount({
    hospitalName: String(req.body?.hospital_name ?? ""),
    hospitalCode: String(req.body?.hospital_code ?? ""),
    fullName: String(req.body?.full_name ?? ""),
    email: String(req.body?.email ?? ""),
    password: String(req.body?.password ?? ""),
    seedPatientDemo: false,
  });

  if (!result.success || !result.user) {
    return res.status(400).render("login", {
      csrf_token: createCsrfToken(req),
      error: result.error ?? "Unable to create initial account.",
      message: null,
      needs_setup: needsInitialSetup(),
    });
  }

  establishAuthenticatedRequestSession({
    req,
    res,
    userId: result.user.user_id,
    role: result.user.role,
    stepUpVerified: true,
  });

  recordSuccessfulLoginEvent({
    userId: result.user.user_id,
    clientIp: getClientIpFromRequest(req),
    userAgent: String(req.headers["user-agent"] ?? ""),
  });

  setFlashMessage(
    req,
    "Hospital and administrator account created. Please complete mandatory Two-Factor Authentication (2FA) enrolment before accessing the Admin Dashboard."
  );

  return res.redirect(303, "/account/security/2fa");
});

/**
 * Login Step 1: Email and Password.
 * If valid and 2FA is enabled on the user account, creates ONLY a 5-minute `pending-2fa`
 * session state with zero access to data and redirects to `/login/2fa`.
 */
authRouter.post("/login", (req, res) => {
  const submittedCsrf = req.body?.csrf_token;
  if (!verifyCsrfToken(req, submittedCsrf)) {
    req.resetSession();
    return res.status(403).render("login", {
      csrf_token: createCsrfToken(req),
      error: "Your session expired. Please try again.",
      message: null,
      needs_setup: needsInitialSetup(),
    });
  }

  const email = String(req.body?.email ?? "");
  const password = String(req.body?.password ?? "");
  const clientIp = getClientIpFromRequest(req);
  const userAgent = String(req.headers["user-agent"] ?? "");

  const loginAttempt = attemptUserLogin({
    email,
    password,
    clientIp,
    userAgent,
  });

  if (!loginAttempt.success || !loginAttempt.user) {
    const statusCode = loginAttempt.locked ? 429 : 401;
    return res.status(statusCode).render("login", {
      csrf_token: createCsrfToken(req),
      error:
        loginAttempt.error ?? "Invalid email or password, or account inactive.",
      message: null,
      needs_setup: needsInitialSetup(),
    });
  }

  const user = loginAttempt.user;
  const nowMs = Date.now();

  // If 2FA is enabled, issue ONLY a 5-minute pending-2fa state (no user_id, no full session)
  if (user.totp_enabled) {
    req.resetSession();
    req.session.pending_2fa_user_id = user.user_id;
    req.session.pending_2fa_expires_at = nowMs + PENDING_2FA_TIMEOUT_MS;
    req.session.csrf_token = crypto.randomBytes(32).toString("base64url");

    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: user.patient_id,
      record_id: null,
      action: "login_password_verified_pending_2fa",
      access_result: "allowed",
      reason: `Primary password verified for user_id=${user.user_id}; awaiting second-factor verification (5-minute window).`,
      accessed_at: utcNowIso(),
    });

    return res.redirect(303, "/login/2fa");
  }

  // Otherwise (unenrolled user), create full session with rotation
  establishAuthenticatedRequestSession({
    req,
    res,
    userId: user.user_id,
    role: user.role,
    nowMs,
    stepUpVerified: true,
  });

  recordSuccessfulLoginEvent({
    userId: user.user_id,
    clientIp,
    userAgent,
    nowMs,
  });

  if (user.must_change_password) {
    setFlashMessage(
      req,
      "Please update your temporary password before continuing."
    );
    return res.redirect(303, "/account/change-password");
  }

  if (user.role === "doctor" || user.role === "admin") {
    setFlashMessage(
      req,
      "Hospital security policy requires two-factor authentication (2FA). Please complete your 2FA enrolment to continue."
    );
    return res.redirect(303, "/account/security/2fa");
  }

  return res.redirect(303, getDefaultDestinationForRole(user));
});

/**
 * Login Step 2 (GET /login/2fa): Enter TOTP or one-time recovery code.
 */
authRouter.get("/login/2fa", (req, res) => {
  const fullUser = getCurrentUser(req);
  if (fullUser) {
    return res.redirect(303, getDefaultDestinationForRole(fullUser));
  }

  const pendingUserId = req.session?.pending_2fa_user_id;
  const pendingExpiresAt = req.session?.pending_2fa_expires_at ?? 0;

  if (!pendingUserId || Date.now() > pendingExpiresAt) {
    req.resetSession();
    setFlashMessage(
      req,
      "Your 5-minute two-factor verification window expired. Please sign in again."
    );
    return res.redirect(303, "/login");
  }

  const pendingUser = getActiveUserById(pendingUserId);
  if (!pendingUser || !pendingUser.totp_enabled) {
    req.resetSession();
    return res.redirect(303, "/login");
  }

  return res.render("login_2fa", {
    csrf_token: createCsrfToken(req),
    email: pendingUser.email,
    error: null,
  });
});

/**
 * Login Step 2 (POST /login/2fa): Verify TOTP or recovery code and create full rotated session.
 */
authRouter.post("/login/2fa", (req, res) => {
  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    req.resetSession();
    setFlashMessage(req, "Your session expired. Please sign in again.");
    return res.redirect(303, "/login");
  }

  const nowMs = Date.now();
  const pendingUserId = req.session?.pending_2fa_user_id;
  const pendingExpiresAt = req.session?.pending_2fa_expires_at ?? 0;

  if (!pendingUserId || nowMs > pendingExpiresAt) {
    req.resetSession();
    setFlashMessage(
      req,
      "Your 5-minute two-factor verification window expired. Please sign in again."
    );
    return res.redirect(303, "/login");
  }

  const pendingUser = getActiveUserById(pendingUserId);
  if (!pendingUser || !pendingUser.totp_enabled) {
    req.resetSession();
    return res.redirect(303, "/login");
  }

  const submittedCode = String(req.body?.code ?? "").trim();
  const verifyResult = verifySecondFactorCode({
    userId: pendingUser.user_id,
    submittedCode,
    nowMs,
  });

  if (!verifyResult.success) {
    const statusCode = verifyResult.locked ? 429 : 401;
    return res.status(statusCode).render("login_2fa", {
      csrf_token: createCsrfToken(req),
      email: pendingUser.email,
      error: verifyResult.error ?? "Invalid two-factor verification code.",
    });
  }

  // Step 2 succeeded -> promote to full session with session ID rotation
  establishAuthenticatedRequestSession({
    req,
    res,
    userId: pendingUser.user_id,
    role: pendingUser.role,
    nowMs,
    stepUpVerified: true,
  });

  recordSuccessfulLoginEvent({
    userId: pendingUser.user_id,
    clientIp: getClientIpFromRequest(req),
    userAgent: String(req.headers["user-agent"] ?? ""),
    nowMs,
  });

  if (verifyResult.method === "recovery_code") {
    setFlashMessage(
      req,
      `Signed in using a one-time recovery code. You have ${verifyResult.remainingRecoveryCodes} recovery code(s) remaining.`
    );
  }

  return res.redirect(303, getDefaultDestinationForRole(pendingUser));
});

/**
 * Self-service patient password reset using a one-time 2FA recovery code (no email reset exists).
 */
authRouter.get("/reset-password/recovery", (req, res) => {
  return res.render("reset_password_recovery", {
    csrf_token: createCsrfToken(req),
    error: null,
    email: "",
  });
});

authRouter.post("/reset-password/recovery", (req, res) => {
  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    req.resetSession();
    return res.status(403).render("reset_password_recovery", {
      csrf_token: createCsrfToken(req),
      error: "Your session expired. Please try again.",
      email: "",
    });
  }

  const email = String(req.body?.email ?? "").trim();
  const recoveryCode = String(req.body?.recovery_code ?? "").trim();
  const newPassword = String(req.body?.new_password ?? "");
  const confirmPassword = String(req.body?.confirm_password ?? "");

  const result = resetPasswordWithRecoveryCode({
    email,
    recoveryCode,
    newPassword,
    confirmPassword,
    clientIp: getClientIpFromRequest(req),
  });

  if (!result.success) {
    return res.status(result.statusCode).render("reset_password_recovery", {
      csrf_token: createCsrfToken(req),
      error: result.error ?? "Unable to reset password.",
      email,
    });
  }

  req.resetSession();
  setFlashMessage(
    req,
    "Your password has been reset using your one-time recovery code and all previous sessions have been signed out. Please sign in with your new password."
  );
  return res.redirect(303, "/login");
});

/**
 * Step-Up Re-Verification Page (GET /account/reverify & POST /account/reverify).
 */
authRouter.get("/account/reverify", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const returnTo = sanitizeReturnToPath(
    req.query.returnTo ?? req.session.step_up_return_to,
    getDefaultDestinationForRole(user)
  );
  req.session.step_up_return_to = returnTo;

  return res.render("step_up_reverify", {
    user,
    csrf_token: createCsrfToken(req),
    return_to: returnTo,
    error: null,
  });
});

authRouter.post("/account/reverify", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const returnTo = sanitizeReturnToPath(
    req.body?.return_to ?? req.session.step_up_return_to,
    getDefaultDestinationForRole(user)
  );

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    return res.status(403).render("step_up_reverify", {
      user,
      csrf_token: createCsrfToken(req),
      return_to: returnTo,
      error: "Your session expired. Please submit the form again.",
    });
  }

  const password = String(req.body?.password ?? "");
  const code = String(req.body?.code ?? "");

  const result = verifyStepUpCredentials({
    userId: user.user_id,
    password,
    totpOrRecoveryCode: code,
  });

  if (!result.success) {
    const statusCode = result.locked ? 429 : 401;
    return res.status(statusCode).render("step_up_reverify", {
      user,
      csrf_token: createCsrfToken(req),
      return_to: returnTo,
      error: result.error ?? "Step-up verification failed.",
    });
  }

  markStepUpVerified(req);
  delete req.session.step_up_return_to;
  setFlashMessage(
    req,
    "Step-up verification confirmed (valid for 5 minutes). You may now complete your action."
  );
  return res.redirect(303, returnTo);
});

/**
 * Account Security Hub (GET /account/security):
 * Displays 2FA status, active session summary, password policy info, and "Recent sign-ins".
 */
authRouter.get("/account/security", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const activeSessions = listActiveUserSessions(user.user_id, req.sessionId);
  const recentSignIns = store.loginEvents
    .filter((ev) => ev.user_id === user.user_id)
    .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at) || b.id - a.id)
    .slice(0, 20);

  return res.render("account_security", {
    user,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    active_sessions_count: activeSessions.length,
    idle_timeout_minutes: Math.round(getIdleTimeoutMs(user.role) / 60000),
    absolute_lifetime_hours: Math.round(
      getAbsoluteLifetimeMs(user.role) / 3600000
    ),
    recent_sign_ins: recentSignIns,
  });
});

/**
 * Two-Factor Authentication Enrolment & Management (GET /account/security/2fa).
 */
authRouter.get("/account/security/2fa", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const oneTimeRecoveryCodes = req.session.one_time_recovery_codes ?? null;
  delete req.session.one_time_recovery_codes;

  const regenerate = String(req.query.regenerate ?? "") === "1";
  let setupData: {
    base32Secret?: string;
    manualEntrySecret?: string;
    otpauthUri?: string;
  } | null = null;

  if (!user.totp_enabled || regenerate) {
    const enrolled = beginTotpEnrolment({
      userId: user.user_id,
      regenerate,
    });
    if (enrolled.success) {
      setupData = {
        base32Secret: enrolled.base32Secret,
        manualEntrySecret: enrolled.manualEntrySecret,
        otpauthUri: enrolled.otpauthUri,
      };
    }
  }

  return res.render("account_security_2fa", {
    user,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    error: null,
    setup_data: setupData,
    one_time_recovery_codes: oneTimeRecoveryCodes,
    is_mandatory_for_role: user.role === "doctor" || user.role === "admin",
  });
});

/**
 * Confirm 2FA Enrolment (POST /account/security/2fa/enable).
 */
authRouter.post("/account/security/2fa/enable", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Your session expired. Please try again.");
    return res.redirect(303, "/account/security/2fa");
  }

  const submittedCode = String(req.body?.code ?? "").trim();
  const confirmResult = confirmTotpEnrolment({
    userId: user.user_id,
    submittedCode,
  });

  if (!confirmResult.success) {
    const enrolled = beginTotpEnrolment({
      userId: user.user_id,
      regenerate: false,
    });
    const statusCode = confirmResult.locked ? 429 : 400;
    return res.status(statusCode).render("account_security_2fa", {
      user,
      csrf_token: createCsrfToken(req),
      message: null,
      error: confirmResult.error ?? "Unable to verify two-factor code.",
      setup_data: enrolled.success
        ? {
            base32Secret: enrolled.base32Secret,
            manualEntrySecret: enrolled.manualEntrySecret,
            otpauthUri: enrolled.otpauthUri,
          }
        : null,
      one_time_recovery_codes: null,
      is_mandatory_for_role: user.role === "doctor" || user.role === "admin",
    });
  }

  req.session.one_time_recovery_codes = confirmResult.recoveryCodes ?? [];
  markStepUpVerified(req);
  setFlashMessage(
    req,
    "Two-factor authentication is now enabled. Save your 10 one-time recovery codes below—they will only be shown once."
  );
  return res.redirect(303, "/account/security/2fa");
});

/**
 * Disable Own 2FA (POST /account/security/2fa/disable) — Patients only, requires step-up.
 */
authRouter.post(
  "/account/security/2fa/disable",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const user = getCurrentUser(req);
    if (!user) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Your session expired. Please try again.");
      return res.redirect(303, "/account/security/2fa");
    }

    const result = disableOwnTotp({
      userId: user.user_id,
      currentSessionId: req.sessionId,
    });

    if (!result.success) {
      setFlashMessage(req, result.error ?? "Unable to disable 2FA.");
      return res.redirect(303, "/account/security/2fa");
    }

    setFlashMessage(
      req,
      "Two-factor authentication has been disabled on your account."
    );
    return res.redirect(303, "/account/security/2fa");
  }
);

/**
 * Active Sessions Management Page (GET /account/security/sessions).
 */
authRouter.get("/account/security/sessions", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const sessionsList = listActiveUserSessions(user.user_id, req.sessionId);

  return res.render("account_security_sessions", {
    user,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    sessions: sessionsList,
    idle_timeout_minutes: Math.round(getIdleTimeoutMs(user.role) / 60000),
    absolute_lifetime_hours: Math.round(
      getAbsoluteLifetimeMs(user.role) / 3600000
    ),
  });
});

/**
 * Revoke a Single Active Session (POST /account/security/sessions/:publicId/revoke).
 */
authRouter.post("/account/security/sessions/:publicId/revoke", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Your session expired. Please try again.");
    return res.redirect(303, "/account/security/sessions");
  }

  const publicId = String(req.params.publicId ?? "").trim();
  const isCurrentSession = req.session?.public_id === publicId;

  const revoked = revokeUserSessionByPublicId(
    user.user_id,
    publicId,
    "user_revoked_from_security_page"
  );

  if (revoked) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: user.user_id,
      actor_hospital_id: user.hospital_id,
      patient_id: user.patient_id,
      record_id: null,
      action: "session_revoked",
      access_result: "allowed",
      reason: `User revoked session public_id=${publicId.slice(0, 8)}.`,
      accessed_at: utcNowIso(),
    });
  }

  if (isCurrentSession) {
    req.resetSession();
    return res.redirect(303, "/login");
  }

  setFlashMessage(
    req,
    revoked ? "Session revoked." : "Session was not found or already ended."
  );
  return res.redirect(303, "/account/security/sessions");
});

/**
 * Sign Out Everywhere (POST /account/security/sessions/revoke-all).
 */
authRouter.post("/account/security/sessions/revoke-all", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Your session expired. Please try again.");
    return res.redirect(303, "/account/security/sessions");
  }

  const count = revokeAllUserSessions(user.user_id, "sign_out_everywhere");
  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: user.user_id,
    actor_hospital_id: user.hospital_id,
    patient_id: user.patient_id,
    record_id: null,
    action: "sessions_revoked_all",
    access_result: "allowed",
    reason: `User signed out everywhere (${count} active session(s) revoked).`,
    accessed_at: utcNowIso(),
  });

  req.resetSession();
  return res.redirect(303, "/login");
});

/**
 * Forced or voluntary password change screen (/account/change-password).
 */
authRouter.get("/account/change-password", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  return res.render("change_password", {
    user,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    error: null,
  });
});

authRouter.post(
  "/account/change-password",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const user = getCurrentUser(req);
    if (!user) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      return res.status(403).render("change_password", {
        user,
        csrf_token: createCsrfToken(req),
        message: null,
        error: "Your session expired. Please submit the form again.",
      });
    }

    const currentPassword = String(req.body?.current_password ?? "");
    const newPassword = String(req.body?.new_password ?? "");
    const confirmPassword = String(req.body?.confirm_password ?? "");

    const result = changeUserPassword({
      userId: user.user_id,
      currentPassword,
      newPassword,
      confirmPassword,
      currentSessionId: req.sessionId,
    });

    if (!result.success) {
      return res.status(400).render("change_password", {
        user,
        csrf_token: createCsrfToken(req),
        message: null,
        error: result.error ?? "Unable to update password.",
      });
    }

    const updatedUser = getCurrentUser(req);
    const destination = updatedUser
      ? getDefaultDestinationForRole(updatedUser)
      : "/login";

    setFlashMessage(
      req,
      "Your password has been updated and all other sessions have been signed out."
    );
    return res.redirect(303, destination);
  }
);

authRouter.get("/dashboard", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  if (user.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  if (
    (user.role === "doctor" || user.role === "admin") &&
    !user.totp_enabled
  ) {
    return res.redirect(303, "/account/security/2fa");
  }

  const roleDescriptions: Record<string, string> = {
    admin:
      "Manage hospital users, onboard patients, and oversee hospital records.",
    doctor:
      "Access patient records only when authorized by patient consent.",
    patient: "Manage consent and review your authorized health records.",
  };

  return res.render("dashboard", {
    user,
    description:
      roleDescriptions[user.role] ?? "Welcome to the healthcare platform.",
    csrf_token: createCsrfToken(req),
  });
});

authRouter.post("/logout", (req, res) => {
  const submittedCsrf = req.body?.csrf_token;
  if (!verifyCsrfToken(req, submittedCsrf)) {
    return res.redirect(303, "/dashboard");
  }

  if (req.session?.user_id && req.session?.public_id) {
    revokeUserSessionByPublicId(
      req.session.user_id,
      req.session.public_id,
      "user_logged_out"
    );
  }

  req.resetSession();
  return res.redirect(303, "/login");
});
