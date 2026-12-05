import { Router, type Request } from "express";
import { store, utcNowIso } from "../store.js";
import { AuthenticatedUser, hashPassword } from "../services/authService.js";
import { isConsentCurrentlyValid } from "../services/consentService.js";
import {
  createCsrfToken,
  popFlashMessage,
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

  const hospitalId = admin.hospital_id;
  const now = new Date();

  const doctorIdsInHospital = new Set(
    store.users
      .filter((u) => u.hospital_id === hospitalId)
      .map((u) => u.user_id)
  );

  const activeConsentIds = new Set<number>();
  for (const consent of store.patientConsents) {
    if (consent.status !== "active") {
      continue;
    }
    const matchesHospital =
      consent.granted_to_hospital_id === hospitalId ||
      (consent.granted_to_user_id !== null &&
        doctorIdsInHospital.has(consent.granted_to_user_id));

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
      return {
        patient_id: ph.patient_id,
        full_name: patient ? patient.full_name : "Unknown",
        local_patient_id: ph.local_patient_id,
        linked_at: ph.linked_at,
      };
    })
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const stats = {
    doctors: doctors.length,
    active_users: store.users.filter(
      (u) => u.hospital_id === hospitalId && u.is_active === 1
    ).length,
    patients: patients.length,
    records: store.medicalRecords.filter((r) => r.hospital_id === hospitalId)
      .length,
    active_consents: activeConsentIds.size,
  };

  return res.render("admin_dashboard", {
    user: admin,
    stats,
    doctors,
    patients,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
  });
});

adminRouter.post("/admin/doctors/add", (req, res) => {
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
  const cleanedPassword = String(req.body?.password ?? "").trim();

  if (!fullName) {
    setFlashMessage(req, "Doctor name is required.");
    return res.redirect(303, "/admin");
  }

  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    setFlashMessage(req, "Please provide a valid email address.");
    return res.redirect(303, "/admin");
  }

  if (!cleanedPassword || cleanedPassword.length < 12) {
    setFlashMessage(
      req,
      "Password must contain at least 12 non-whitespace characters."
    );
    return res.redirect(303, "/admin");
  }

  if (store.users.some((u) => u.email === email)) {
    setFlashMessage(req, "Email already exists.");
    return res.redirect(303, "/admin");
  }

  const now = utcNowIso();
  store.users.push({
    user_id: store.nextIds.user++,
    hospital_id: admin.hospital_id,
    full_name: fullName,
    email,
    password_hash: hashPassword(cleanedPassword),
    role: "doctor",
    is_active: 1,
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

  setFlashMessage(req, "Doctor account created successfully.");
  return res.redirect(303, "/admin");
});

adminRouter.post("/admin/doctors/:doctorId/toggle", (req, res) => {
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

  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: admin.user_id,
    actor_hospital_id: admin.hospital_id,
    patient_id: null,
    record_id: null,
    action: "doctor_account_status_changed",
    access_result: "allowed",
    reason: `Doctor account active status changed to ${newStatus}`,
    accessed_at: utcNowIso(),
  });

  setFlashMessage(req, "Doctor account status updated.");
  return res.redirect(303, "/admin");
});
