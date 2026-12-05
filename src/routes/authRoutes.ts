import crypto from "node:crypto";
import { Router, type Request } from "express";
import {
  attemptUserLogin,
  AuthenticatedUser,
  changeUserPassword,
  createInitialAccount,
  getActiveUserById,
  needsInitialSetup,
} from "../services/authService.js";
import {
  createCsrfToken,
  popFlashMessage,
  setFlashMessage,
  verifyCsrfToken,
} from "../middleware/session.js";

export function getCurrentUser(req: Request): AuthenticatedUser | null {
  const userId = req.session.user_id;
  if (!userId) {
    return null;
  }
  const user = getActiveUserById(userId);
  if (!user) {
    req.resetSession();
    return null;
  }
  return user;
}

function getClientIp(req: Request): string {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")[0]
    .trim();
  return forwarded || req.ip || req.socket?.remoteAddress || "127.0.0.1";
}

export const authRouter = Router();

authRouter.get("/login", (req, res) => {
  const user = getCurrentUser(req);
  if (user) {
    if (user.must_change_password) {
      return res.redirect(303, "/account/change-password");
    }
    return res.redirect(303, "/dashboard");
  }

  return res.render("login", {
    csrf_token: createCsrfToken(req),
    error: null,
    needs_setup: needsInitialSetup(),
  });
});

/**
 * First-run hospital and administrator setup.
 * Note: Web UI demo seeding is disabled here (moved exclusively to CLI `npm run seed:sample`).
 */
authRouter.post("/setup-account", (req, res) => {
  const submittedCsrf = req.body?.csrf_token;
  if (!verifyCsrfToken(req, submittedCsrf)) {
    req.resetSession();
    return res.status(403).render("login", {
      csrf_token: createCsrfToken(req),
      error: "Your session expired. Please try again.",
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
      needs_setup: needsInitialSetup(),
    });
  }

  req.resetSession();
  req.session.user_id = result.user.user_id;
  req.session.csrf_token = crypto.randomBytes(32).toString("base64url");

  setFlashMessage(
    req,
    "Hospital and administrator account created. Follow the Getting Started checklist below to register doctors, patients, and medical records."
  );

  return res.redirect(303, "/admin");
});

authRouter.post("/login", (req, res) => {
  const submittedCsrf = req.body?.csrf_token;
  if (!verifyCsrfToken(req, submittedCsrf)) {
    req.resetSession();
    return res.status(403).render("login", {
      csrf_token: createCsrfToken(req),
      error: "Your session expired. Please try again.",
      needs_setup: needsInitialSetup(),
    });
  }

  const email = String(req.body?.email ?? "");
  const password = String(req.body?.password ?? "");
  const loginAttempt = attemptUserLogin({
    email,
    password,
    clientIp: getClientIp(req),
  });

  if (!loginAttempt.success || !loginAttempt.user) {
    const statusCode = loginAttempt.locked ? 429 : 401;
    return res.status(statusCode).render("login", {
      csrf_token: createCsrfToken(req),
      error:
        loginAttempt.error ?? "Invalid email or password, or account inactive.",
      needs_setup: needsInitialSetup(),
    });
  }

  const user = loginAttempt.user;
  req.resetSession();
  req.session.user_id = user.user_id;
  req.session.csrf_token = crypto.randomBytes(32).toString("base64url");

  if (user.must_change_password) {
    setFlashMessage(
      req,
      "Please update your temporary password before continuing."
    );
    return res.redirect(303, "/account/change-password");
  }

  return res.redirect(303, "/dashboard");
});

/**
 * Forced password change screen (/account/change-password) for patient logins
 * created with a temporary password, or any logged-in user updating their password.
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

authRouter.post("/account/change-password", (req, res) => {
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
  const destination =
    updatedUser?.role === "patient"
      ? "/patient"
      : updatedUser?.role === "doctor"
        ? "/doctor"
        : updatedUser?.role === "admin"
          ? "/admin"
          : "/dashboard";

  setFlashMessage(req, "Your password has been updated.");
  return res.redirect(303, destination);
});

authRouter.get("/dashboard", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  if (user.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const roleDescriptions: Record<string, string> = {
    admin: "Manage hospital users, onboard patients, and oversee hospital records.",
    doctor: "Access patient records only when authorized by patient consent.",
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

  req.resetSession();
  return res.redirect(303, "/login");
});
