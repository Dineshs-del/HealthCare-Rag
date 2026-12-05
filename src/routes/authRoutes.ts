import crypto from "node:crypto";
import { Router, type Request } from "express";
import {
  AuthenticatedUser,
  authenticateUser,
  createInitialAccount,
  getActiveUserById,
  needsInitialSetup,
} from "../services/authService.js";
import {
  createCsrfToken,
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

export const authRouter = Router();

authRouter.get("/login", (req, res) => {
  if (getCurrentUser(req)) {
    return res.redirect(303, "/dashboard");
  }

  return res.render("login", {
    csrf_token: createCsrfToken(req),
    error: null,
    needs_setup: needsInitialSetup(),
  });
});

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
    "Hospital and administrator account created. You can now add doctors below."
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
  const user = authenticateUser(email, password);

  if (!user) {
    return res.status(401).render("login", {
      csrf_token: createCsrfToken(req),
      error: "Invalid email or password, or account inactive.",
      needs_setup: needsInitialSetup(),
    });
  }

  req.resetSession();
  req.session.user_id = user.user_id;
  req.session.csrf_token = crypto.randomBytes(32).toString("base64url");

  return res.redirect(303, "/dashboard");
});

authRouter.get("/dashboard", (req, res) => {
  const user = getCurrentUser(req);
  if (!user) {
    return res.redirect(303, "/login");
  }

  const roleDescriptions: Record<string, string> = {
    admin: "Manage hospital users and oversee hospital records.",
    doctor: "Access patient records only when authorized by consent.",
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
