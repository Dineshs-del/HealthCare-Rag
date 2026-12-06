import { Router, type Request } from "express";
import { store, utcNowIso } from "../store.js";
import {
  adminResetDoctor2fa,
  adminResetUserPassword,
  AuthenticatedUser,
  hashPassword,
  validatePasswordPolicy,
} from "../services/authService.js";
import { isConsentCurrentlyValid } from "../services/consentService.js";
import {
  ALLOWED_BLOOD_GROUPS,
  ALLOWED_SEX_VALUES,
  createPatientLoginAccount,
} from "../services/staffService.js";
import {
  createCsrfToken,
  DEFAULT_STEP_UP_MAX_AGE_SECONDS,
  popFlashMessage,
  requireRecentAuth,
  revokeAllUserSessions,
  setFlashMessage,
  verifyCsrfToken,
} from "../middleware/session.js";
import { getCurrentUser } from "./authRoutes.js";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function requireAdmin(req: Request): AuthenticatedUser | null {
  const user = getCurrentUser(req);
  if (!user || user.role !== "admin" || !user.hospital_id) {
    return null;
  }
  return user;
}

export const adminRouter = Router();

adminRouter.get("/admin", (req, res) => {
  const admin = requireAdmin(req);
  if (!admin || !admin.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (admin.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const hospitalId = admin.hospital_id;
  const now = new Date();

  const doctorIdsInHospital = new Set(
    store.users
      .filter((u) => u.hospital_id === hospitalId)
      .map((u) => u.user_id)
  );

  const activeConsentIds = new Set<number>();
  let anyConsentEverGrantedForHospital = false;
  for (const consent of store.patientConsents) {
    const rec =
      consent.record_id !== null
        ? store.medicalRecords.find((r) => r.record_id === consent.record_id)
        : undefined;
    const matchesHospital =
      consent.granted_to_hospital_id === hospitalId ||
      (consent.granted_to_user_id !== null &&
        doctorIdsInHospital.has(consent.granted_to_user_id)) ||
      Boolean(rec && rec.hospital_id === hospitalId);

    if (matchesHospital) {
      anyConsentEverGrantedForHospital = true;
    }

    if (consent.status !== "active") {
      continue;
    }

    if (
      matchesHospital &&
      isConsentCurrentlyValid(consent.valid_from, consent.valid_until, now)
    ) {
      activeConsentIds.add(consent.consent_id);
    }
  }

  const doctors = store.users
    .filter((u) => u.hospital_id === hospitalId && u.role === "doctor")
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const patients = store.patientHospitals
    .filter((ph) => ph.hospital_id === hospitalId)
    .map((ph) => {
      const patient = store.patients.find((p) => p.patient_id === ph.patient_id);
      const userLink = store.patientUserLinks.find(
        (l) => l.patient_id === ph.patient_id
      );
      const linkedUser = userLink
        ? store.users.find((u) => u.user_id === userLink.user_id)
        : undefined;
      return {
        patient_id: ph.patient_id,
        full_name: patient ? patient.full_name : "Unknown",
        date_of_birth: patient?.date_of_birth ?? null,
        gender: patient?.gender ?? null,
        blood_group: patient?.blood_group ?? null,
        phone: patient?.phone ?? null,
        email: patient?.email ?? null,
        local_patient_id: ph.local_patient_id,
        linked_at: ph.linked_at,
        has_portal_login: Boolean(linkedUser),
        portal_user_id: linkedUser ? linkedUser.user_id : null,
        portal_email: linkedUser ? linkedUser.email : null,
        must_change_password: Boolean(linkedUser?.must_change_password),
      };
    })
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const hospitalRecords = store.medicalRecords.filter(
    (r) => r.hospital_id === hospitalId && !r.is_withdrawn
  );

  const stats = {
    doctors: doctors.length,
    active_users: store.users.filter(
      (u) => u.hospital_id === hospitalId && u.is_active === 1
    ).length,
    patients: patients.length,
    records: hospitalRecords.length,
    active_consents: activeConsentIds.size,
  };

  const firstPatientId = patients.length > 0 ? patients[0].patient_id : null;
  const gettingStartedItems = [
    {
      id: "hospital_created",
      label: "Hospital created",
      done: Boolean(admin.hospital_id),
      href: "/admin",
    },
    {
      id: "doctor_registered",
      label: "Doctor registered",
      done: doctors.length > 0,
      href: "/admin#register-doctor-card",
    },
    {
      id: "patient_registered",
      label: "Patient registered",
      done: patients.length > 0,
      href: "/admin#register-patient-card",
    },
    {
      id: "first_record_uploaded",
      label: "First record uploaded",
      done: hospitalRecords.length > 0,
      href:
        firstPatientId !== null
          ? `/staff/patients/${firstPatientId}/records/new`
          : "/admin#register-patient-card",
    },
    {
      id: "first_consent_granted",
      label: "First consent granted",
      done: anyConsentEverGrantedForHospital,
      href: "/patient/consents/new",
    },
  ];

  const gettingStarted = {
    items: gettingStartedItems,
    completed_count: gettingStartedItems.filter((i) => i.done).length,
    total_count: gettingStartedItems.length,
    all_complete: gettingStartedItems.every((i) => i.done),
  };

  const todayIso = new Date().toISOString().slice(0, 10);

  return res.render("admin_dashboard", {
    user: admin,
    stats,
    doctors,
    patients,
    getting_started: gettingStarted,
    allowed_sex_values: ALLOWED_SEX_VALUES,
    allowed_blood_groups: ALLOWED_BLOOD_GROUPS,
    today_iso: todayIso,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
  });
});

adminRouter.post(
  "/admin/doctors/add",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const admin = requireAdmin(req);
    if (!admin || !admin.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/admin");
    }

    const fullName = String(req.body?.full_name ?? "").trim();
    const email = String(req.body?.email ?? "")
      .trim()
      .toLowerCase();
    const specialty = String(req.body?.specialty ?? "").trim();
    const cleanedPassword = String(req.body?.password ?? "").trim();

    if (!fullName || fullName.length > 120) {
      setFlashMessage(req, "Doctor name is required (up to 120 characters).");
      return res.redirect(303, "/admin");
    }

    if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
      setFlashMessage(req, "Please provide a valid email address.");
      return res.redirect(303, "/admin");
    }

    const policy = validatePasswordPolicy({
      password: cleanedPassword,
      fullName,
      email,
    });
    if (!policy.valid) {
      setFlashMessage(
        req,
        policy.error ??
          "Password must contain at least 12 non-whitespace characters."
      );
      return res.redirect(303, "/admin");
    }

    if (store.users.some((u) => u.email === email)) {
      setFlashMessage(req, "Email already exists.");
      return res.redirect(303, "/admin");
    }

    const now = utcNowIso();
    const passwordHash = hashPassword(cleanedPassword);
    store.users.push({
      user_id: store.nextIds.user++,
      hospital_id: admin.hospital_id,
      full_name: fullName,
      email,
      password_hash: passwordHash,
      passwordHistoryHashes: [passwordHash],
      role: "doctor",
      specialty: specialty || "General Practice",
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
      actor_user_id: admin.user_id,
      actor_hospital_id: admin.hospital_id,
      patient_id: null,
      record_id: null,
      action: "doctor_account_created",
      access_result: "allowed",
      reason: "Admin created a doctor account",
      accessed_at: now,
    });

    setFlashMessage(
      req,
      "Doctor account created successfully. The doctor will be required to enrol 2FA on first sign-in."
    );
    return res.redirect(303, "/admin");
  }
);

adminRouter.post(
  "/admin/doctors/:doctorId/toggle",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const admin = requireAdmin(req);
    if (!admin || !admin.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/admin");
    }

    const doctorId = Number(req.params.doctorId);
    const doctor = Number.isInteger(doctorId)
      ? store.users.find(
          (u) =>
            u.user_id === doctorId &&
            u.hospital_id === admin.hospital_id &&
            u.role === "doctor"
        )
      : undefined;

    if (!doctor) {
      setFlashMessage(req, "Doctor not found in your hospital.");
      return res.redirect(303, "/admin");
    }

    const newStatus = doctor.is_active ? 0 : 1;
    doctor.is_active = newStatus;

    let revokedCount = 0;
    if (newStatus === 0) {
      revokedCount = revokeAllUserSessions(
        doctor.user_id,
        "account_deactivated"
      );
    }

    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: admin.user_id,
      actor_hospital_id: admin.hospital_id,
      patient_id: null,
      record_id: null,
      action: "doctor_account_status_changed",
      access_result: "allowed",
      reason: `Doctor account active status changed to ${newStatus}${newStatus === 0 ? ` (${revokedCount} active session(s) revoked)` : ""}`,
      accessed_at: utcNowIso(),
    });

    setFlashMessage(
      req,
      newStatus === 0
        ? "Doctor account deactivated and all active sessions signed out immediately."
        : "Doctor account reactivated."
    );
    return res.redirect(303, "/admin");
  }
);

/**
 * Admin resets a doctor's 2FA (requires step-up verification).
 * Audit-logged; clears encrypted TOTP secret and recovery codes; forces re-enrolment at next login.
 * Admins can never view secrets or recovery codes.
 */
adminRouter.post(
  "/admin/doctors/:doctorId/reset-2fa",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const admin = requireAdmin(req);
    if (!admin || !admin.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/admin");
    }

    const doctorId = Number(req.params.doctorId);
    if (!Number.isInteger(doctorId) || doctorId <= 0) {
      setFlashMessage(req, "Invalid doctor identifier.");
      return res.redirect(303, "/admin");
    }

    const result = adminResetDoctor2fa({
      adminUserId: admin.user_id,
      doctorUserId: doctorId,
    });

    if (!result.success) {
      setFlashMessage(req, result.error ?? "Unable to reset doctor 2FA.");
      return res.redirect(303, "/admin");
    }

    setFlashMessage(
      req,
      "Doctor two-factor authentication has been reset. All their active sessions were signed out and they must re-enrol on next login."
    );
    return res.redirect(303, "/admin");
  }
);

/**
 * Admin sets a temporary password for a doctor or patient in their hospital (requires step-up).
 * Forces password change at next login and revokes all active sessions.
 */
adminRouter.post(
  "/admin/users/:userId/reset-password",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const admin = requireAdmin(req);
    if (!admin || !admin.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/admin");
    }

    const targetUserId = Number(req.params.userId);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      setFlashMessage(req, "Invalid user identifier.");
      return res.redirect(303, "/admin");
    }

    const temporaryPassword = String(req.body?.temporary_password ?? "");
    const result = adminResetUserPassword({
      adminUserId: admin.user_id,
      targetUserId,
      temporaryPassword,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: admin,
          csrf_token: createCsrfToken(req),
          message:
            result.error ??
            "Access denied: user does not belong to your hospital.",
        });
      }
      setFlashMessage(
        req,
        result.error ?? "Unable to reset user password."
      );
      return res.redirect(303, "/admin");
    }

    setFlashMessage(
      req,
      "Temporary password issued. All existing sessions for that user were signed out and they must set a new password at next login."
    );
    return res.redirect(303, "/admin");
  }
);

/**
 * Part A #2: Admin provisions a patient portal login linked to a patient record in their hospital
 * with a temporary password (forces password change on first login).
 */
adminRouter.post(
  "/admin/patients/:patientId/create-login",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req, res) => {
    const admin = requireAdmin(req);
    if (!admin || !admin.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/admin");
    }

    const patientId = Number(req.params.patientId);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      setFlashMessage(req, "Invalid patient identifier.");
      return res.redirect(303, "/admin");
    }

    const result = createPatientLoginAccount({
      admin,
      patientId,
      email: String(req.body?.email ?? ""),
      temporaryPassword: String(req.body?.temporary_password ?? ""),
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: admin,
          csrf_token: createCsrfToken(req),
          message:
            result.error ??
            "Access denied: patient does not belong to your hospital.",
        });
      }
      setFlashMessage(
        req,
        result.error ?? "Unable to create patient portal login."
      );
      return res.redirect(303, "/admin");
    }

    setFlashMessage(
      req,
      "Patient portal login created. The patient will be required to change their temporary password on first sign-in."
    );
    return res.redirect(303, "/admin");
  }
);
