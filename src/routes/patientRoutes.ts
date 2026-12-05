import { Router, type NextFunction, type Request, type Response } from "express";
import { ConsentPermission, store } from "../store.js";
import { AuthenticatedUser } from "../services/authService.js";
import {
  computeConsentStatus,
  grantRecordConsent,
  revokeConsent,
  VALID_PERMISSIONS,
} from "../services/consentService.js";
import {
  getPatientOwnedRecord,
  resolveConfinedUploadPath,
} from "../services/recordService.js";
import {
  createCsrfToken,
  popFlashMessage,
  setFlashMessage,
  verifyCsrfToken,
} from "../middleware/session.js";
import { getCurrentUser } from "./authRoutes.js";

const ACCESS_LOG_PAGE_SIZE = 25;

interface PatientRequest extends Request {
  currentPatient?: AuthenticatedUser & { patient_id: number };
}

function parseDateTimeLocalUtc(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const hasTz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed);
  const isoCandidate = hasTz ? trimmed : `${trimmed}Z`;
  const parsed = new Date(isoCandidate);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

function formatDateTimeLocalUtc(date: Date): string {
  return date.toISOString().slice(0, 16);
}

function requirePatient(
  req: PatientRequest,
  res: Response,
  next: NextFunction
): void {
  const user = getCurrentUser(req);
  if (!user) {
    res.redirect(303, "/login");
    return;
  }

  if (user.must_change_password) {
    setFlashMessage(
      req,
      "Please update your temporary password before accessing the Patient Portal."
    );
    res.redirect(303, "/account/change-password");
    return;
  }

  if (user.role !== "patient" || user.patient_id === null) {
    res.status(403).render("forbidden", {
      user,
      csrf_token: createCsrfToken(req),
      message: "Only patient accounts can access the Patient Portal.",
    });
    return;
  }

  req.currentPatient = user as AuthenticatedUser & { patient_id: number };
  next();
}

export const patientRouter = Router();
patientRouter.use("/patient", requirePatient);

// 1. Patient Dashboard: GET /patient
patientRouter.get("/patient", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const now = new Date();

  const myRecordsCount = store.medicalRecords.filter(
    (r) => r.patient_id === patientId && !r.is_withdrawn
  ).length;

  const myConsents = store.patientConsents.filter(
    (c) => c.patient_id === patientId
  );

  let activeConsents = 0;
  let scheduledConsents = 0;
  let expiredOrRevokedConsents = 0;

  for (const consent of myConsents) {
    const status = computeConsentStatus(consent, now);
    if (status === "Active") {
      activeConsents += 1;
    } else if (status === "Scheduled") {
      scheduledConsents += 1;
    } else {
      expiredOrRevokedConsents += 1;
    }
  }

  const accessLogCount = store.auditLogs.filter(
    (a) => a.patient_id === patientId
  ).length;

  return res.render("patient_dashboard", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    stats: {
      my_records: myRecordsCount,
      active_consents: activeConsents,
      scheduled_consents: scheduledConsents,
      expired_or_revoked_consents: expiredOrRevokedConsents,
      access_log_entries: accessLogCount,
    },
  });
});

// 2a. My Records List: GET /patient/records
patientRouter.get("/patient/records", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;

  const records = store.medicalRecords
    .filter((r) => r.patient_id === patientId)
    .map((r) => {
      const hospital = store.hospitals.find(
        (h) => h.hospital_id === r.hospital_id
      );
      const uploader = store.users.find((u) => u.user_id === r.uploaded_by);
      return {
        record_id: r.record_id,
        record_title: r.record_title,
        record_type: r.record_type,
        record_date: r.record_date,
        uploaded_at: r.uploaded_at,
        hospital_name: hospital ? hospital.hospital_name : "Unknown",
        uploaded_by_name: uploader ? uploader.full_name : "Hospital Staff",
        is_withdrawn: Boolean(r.is_withdrawn),
        withdrawn_at: r.withdrawn_at ?? null,
        withdrawn_reason: r.withdrawn_reason ?? null,
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.record_id - a.record_id
    );

  return res.render("patient_records", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    records,
  });
});

// 2b. Record Detail: GET /patient/records/:recordId
patientRouter.get("/patient/records/:recordId", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const recordId = Number(req.params.recordId);

  if (!Number.isInteger(recordId) || recordId <= 0) {
    return res.status(404).render("patient_record_detail", {
      user: patient,
      csrf_token: createCsrfToken(req),
      record: null,
      active_consents: [],
      error: "Medical record not found.",
    });
  }

  const record = getPatientOwnedRecord(patientId, recordId);
  if (!record) {
    const existsForAnotherPatient = store.medicalRecords.some(
      (r) => r.record_id === recordId
    );
    const statusCode = existsForAnotherPatient ? 403 : 404;
    return res.status(statusCode).render("patient_record_detail", {
      user: patient,
      csrf_token: createCsrfToken(req),
      record: null,
      active_consents: [],
      error: existsForAnotherPatient
        ? "Access denied: this medical record does not belong to your account."
        : "Medical record not found.",
    });
  }

  const now = new Date();
  const activeConsents = store.patientConsents
    .filter(
      (c) =>
        c.patient_id === patientId &&
        c.record_id === recordId &&
        computeConsentStatus(c, now) === "Active"
    )
    .map((c) => {
      const doctor =
        c.granted_to_user_id !== null
          ? store.users.find((u) => u.user_id === c.granted_to_user_id)
          : undefined;
      const hospital =
        doctor && doctor.hospital_id !== null
          ? store.hospitals.find((h) => h.hospital_id === doctor.hospital_id)
          : undefined;
      return {
        consent_id: c.consent_id,
        doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
        doctor_specialty: doctor?.specialty || "General Practice",
        hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
        permission: c.permission,
        valid_from: c.valid_from,
        valid_until: c.valid_until,
      };
    });

  return res.render("patient_record_detail", {
    user: patient,
    csrf_token: createCsrfToken(req),
    record,
    active_consents: activeConsents,
    error: null,
  });
});

// 2c. Safe PDF download/view for own record: GET /patient/records/:recordId/pdf
patientRouter.get(
  "/patient/records/:recordId/pdf",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const recordId = Number(req.params.recordId);

    if (!Number.isInteger(recordId) || recordId <= 0) {
      return res.status(404).send("Medical record not found.");
    }

    const record = getPatientOwnedRecord(patientId, recordId);
    if (!record) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      return res
        .status(existsForAnother ? 403 : 404)
        .send(existsForAnother ? "Access denied." : "Medical record not found.");
    }

    const safePdfPath = resolveConfinedUploadPath(record.file_path);
    if (!safePdfPath) {
      return res.status(404).send("PDF file is not available on disk.");
    }

    const safeFileName = record.file_name.replace(/[^a-zA-Z0-9._-]/g, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${safeFileName}"`
    );
    return res.sendFile(safePdfPath);
  }
);

// 3a. Grant Consent Form: GET /patient/consents/new
patientRouter.get("/patient/consents/new", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;

  const records = store.medicalRecords
    .filter((r) => r.patient_id === patientId && !r.is_withdrawn)
    .map((r) => {
      const hospital = store.hospitals.find(
        (h) => h.hospital_id === r.hospital_id
      );
      return {
        record_id: r.record_id,
        record_title: r.record_title,
        record_type: r.record_type,
        record_date: r.record_date,
        hospital_name: hospital ? hospital.hospital_name : "Unknown",
      };
    });

  // Expose only safe public doctor fields (name, specialty, hospital) — never email/hash.
  const doctors = store.users
    .filter((u) => u.role === "doctor" && u.is_active === 1)
    .map((u) => {
      const hospital =
        u.hospital_id !== null
          ? store.hospitals.find((h) => h.hospital_id === u.hospital_id)
          : undefined;
      return {
        user_id: u.user_id,
        full_name: u.full_name,
        specialty: u.specialty || "General Practice",
        hospital_name: hospital ? hospital.hospital_name : "Unassigned",
      };
    })
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  const now = new Date();
  const defaultUntil = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const requestedRecordId = Number(req.query.record_id);
  const preselectedRecordId = records.some(
    (r) => r.record_id === requestedRecordId
  )
    ? requestedRecordId
    : null;

  return res.render("patient_consent_new", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    records,
    doctors,
    preselected_record_id: preselectedRecordId,
    default_valid_from: formatDateTimeLocalUtc(now),
    default_valid_until: formatDateTimeLocalUtc(defaultUntil),
  });
});

// 3b. Grant Consent Submit: POST /patient/consents/new
patientRouter.post("/patient/consents/new", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, "/patient/consents/new");
  }

  const rawRecordId = String(req.body?.record_id ?? "").trim();
  const doctorUserId = Number(req.body?.doctor_user_id);
  const permission = String(req.body?.permission ?? "").trim();
  const validFromRaw = String(req.body?.valid_from ?? "").trim();
  const validUntilRaw = String(req.body?.valid_until ?? "").trim();

  if (!Number.isInteger(doctorUserId) || doctorUserId <= 0) {
    setFlashMessage(req, "Please select an active doctor.");
    return res.redirect(303, "/patient/consents/new");
  }

  if (!VALID_PERMISSIONS.includes(permission as ConsentPermission)) {
    setFlashMessage(req, "Please select a valid permission level.");
    return res.redirect(303, "/patient/consents/new");
  }

  const validFromIso = parseDateTimeLocalUtc(validFromRaw);
  const validUntilIso = parseDateTimeLocalUtc(validUntilRaw);

  if (!validFromIso) {
    setFlashMessage(req, "Please provide a valid start date and time.");
    return res.redirect(303, "/patient/consents/new");
  }

  if (!validUntilIso) {
    setFlashMessage(req, "Please provide a valid expiry date and time.");
    return res.redirect(303, "/patient/consents/new");
  }

  let targetRecordIds: number[] = [];

  if (rawRecordId.toLowerCase() === "all") {
    targetRecordIds = store.medicalRecords
      .filter((r) => r.patient_id === patientId && !r.is_withdrawn)
      .map((r) => r.record_id);

    if (targetRecordIds.length === 0) {
      setFlashMessage(req, "You have no active medical records to grant consent on.");
      return res.redirect(303, "/patient/consents/new");
    }
  } else {
    const recordId = Number(rawRecordId);
    if (!Number.isInteger(recordId) || recordId <= 0) {
      setFlashMessage(req, "Please select a valid medical record.");
      return res.redirect(303, "/patient/consents/new");
    }

    // Strictly block cross-patient record grant attempts with HTTP 403.
    const ownedRecord = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === patientId
    );
    if (!ownedRecord) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      if (existsForAnother) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message:
            "Access denied: you can only grant consent on your own medical records.",
        });
      }
      setFlashMessage(req, "Selected medical record was not found.");
      return res.redirect(303, "/patient/consents/new");
    }

    if (ownedRecord.is_withdrawn) {
      setFlashMessage(
        req,
        "Cannot grant consent on a medical record that has been marked as withdrawn."
      );
      return res.redirect(303, "/patient/consents/new");
    }

    targetRecordIds = [recordId];
  }

  try {
    for (const recId of targetRecordIds) {
      grantRecordConsent({
        patientUserId: patient.user_id,
        patientId,
        recordId: recId,
        doctorUserId,
        permission: permission as ConsentPermission,
        validFrom: validFromIso,
        validUntil: validUntilIso,
      });
    }

    setFlashMessage(
      req,
      targetRecordIds.length > 1
        ? `Consent granted successfully across ${targetRecordIds.length} records.`
        : "Consent granted successfully."
    );
    return res.redirect(303, "/patient/consents");
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : "Unable to grant consent.";
    setFlashMessage(req, errorMessage);
    return res.redirect(303, "/patient/consents/new");
  }
});

// 4a. My Consents List: GET /patient/consents
patientRouter.get("/patient/consents", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const now = new Date();

  const consents = store.patientConsents
    .filter((c) => c.patient_id === patientId)
    .map((c) => {
      const computedStatus = computeConsentStatus(c, now);
      const doctor =
        c.granted_to_user_id !== null
          ? store.users.find((u) => u.user_id === c.granted_to_user_id)
          : undefined;
      const hospital =
        doctor && doctor.hospital_id !== null
          ? store.hospitals.find((h) => h.hospital_id === doctor.hospital_id)
          : c.granted_to_hospital_id !== null
            ? store.hospitals.find(
                (h) => h.hospital_id === c.granted_to_hospital_id
              )
            : undefined;
      const record =
        c.record_id !== null
          ? store.medicalRecords.find((r) => r.record_id === c.record_id)
          : undefined;

      return {
        consent_id: c.consent_id,
        doctor_name: doctor ? doctor.full_name : "Hospital-Wide",
        doctor_specialty: doctor?.specialty || "General Practice",
        hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
        record_id: c.record_id,
        record_title: record ? record.record_title : "All Records",
        record_is_withdrawn: Boolean(record?.is_withdrawn),
        permission: c.permission,
        valid_from: c.valid_from,
        valid_until: c.valid_until,
        revoked_at: c.revoked_at,
        computed_status: computedStatus,
        can_revoke:
          computedStatus === "Active" || computedStatus === "Scheduled",
      };
    })
    .sort((a, b) => b.consent_id - a.consent_id);

  return res.render("patient_consents", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    consents,
  });
});

// 4b. Revoke Consent: POST /patient/consents/:consentId/revoke
patientRouter.post(
  "/patient/consents/:consentId/revoke",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/patient/consents");
    }

    const consentId = Number(req.params.consentId);
    if (!Number.isInteger(consentId) || consentId <= 0) {
      setFlashMessage(req, "Invalid consent ID.");
      return res.redirect(303, "/patient/consents");
    }

    // Strictly block cross-patient revocation attempts with HTTP 403.
    const ownedConsent = store.patientConsents.find(
      (c) => c.consent_id === consentId && c.patient_id === patientId
    );
    if (!ownedConsent) {
      const existsForAnother = store.patientConsents.some(
        (c) => c.consent_id === consentId
      );
      if (existsForAnother) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: "Access denied: you can only revoke your own consents.",
        });
      }
      setFlashMessage(req, "Consent not found.");
      return res.redirect(303, "/patient/consents");
    }

    try {
      revokeConsent({
        patientUserId: patient.user_id,
        patientId,
        consentId,
      });
      setFlashMessage(req, "Consent revoked successfully.");
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : "Unable to revoke consent.";
      setFlashMessage(req, errorMessage);
    }

    return res.redirect(303, "/patient/consents");
  }
);

// 5. Access Log: GET /patient/access-log (newest first, 25 per page)
patientRouter.get("/patient/access-log", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;

  const allLogs = store.auditLogs
    .filter((a) => a.patient_id === patientId)
    .sort(
      (a, b) =>
        b.accessed_at.localeCompare(a.accessed_at) || b.audit_id - a.audit_id
    );

  const totalItems = allLogs.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / ACCESS_LOG_PAGE_SIZE));
  const rawPage = Number(req.query.page ?? 1);
  const page =
    Number.isInteger(rawPage) && rawPage >= 1
      ? Math.min(rawPage, totalPages)
      : 1;

  const startIndex = (page - 1) * ACCESS_LOG_PAGE_SIZE;
  const pageSlice = allLogs.slice(startIndex, startIndex + ACCESS_LOG_PAGE_SIZE);

  // Only expose safe actor info (name, specialty, hospital) — never email/user_id/secrets.
  const logs = pageSlice.map((entry) => {
    const actor = store.users.find((u) => u.user_id === entry.actor_user_id);
    const hospitalId = entry.actor_hospital_id ?? actor?.hospital_id ?? null;
    const hospital =
      hospitalId !== null
        ? store.hospitals.find((h) => h.hospital_id === hospitalId)
        : undefined;
    const record =
      entry.record_id !== null
        ? store.medicalRecords.find(
            (r) => r.record_id === entry.record_id && r.patient_id === patientId
          )
        : undefined;

    return {
      actor_name: actor ? actor.full_name : "Unknown User",
      actor_role: actor ? actor.role : "unknown",
      actor_specialty:
        actor?.role === "doctor" ? actor.specialty || "General Practice" : null,
      hospital_name: hospital ? hospital.hospital_name : "—",
      record_title: record ? record.record_title : "—",
      action: entry.action,
      access_result: entry.access_result,
      reason: entry.reason || "—",
      accessed_at: entry.accessed_at,
    };
  });

  return res.render("patient_access_log", {
    user: patient,
    csrf_token: createCsrfToken(req),
    logs,
    pagination: {
      page,
      total_pages: totalPages,
      total_items: totalItems,
      page_size: ACCESS_LOG_PAGE_SIZE,
      has_prev: page > 1,
      has_next: page < totalPages,
    },
  });
});
