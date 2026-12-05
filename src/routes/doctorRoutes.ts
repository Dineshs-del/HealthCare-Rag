import { Router, type Request } from "express";
import {
  AiFeedbackReason,
  ConsentPermission,
  FlagReviewStatus,
  store,
} from "../store.js";
import { AuthenticatedUser } from "../services/authService.js";
import { isConsentCurrentlyValid } from "../services/consentService.js";
import {
  getAuthorizedRecord,
  getAuthorizedRecords,
} from "../services/recordService.js";
import { searchAuthorizedPatientRecords } from "../services/bm25Service.js";
import { buildPatientLongitudinalTimeline } from "../services/timelineService.js";
import {
  FlagFilter,
  getDoctorPatientFlags,
  saveFlagReviewDecision,
  VALID_REVIEW_STATUSES,
} from "../services/contradictionService.js";
import {
  AI_DPA_SYNTHETIC_NOTE,
  AI_REQUIRED_PERSISTENT_NOTICE,
  DEFAULT_AI_QUESTION,
  DEIDENTIFICATION_DISCLOSURE,
  generatePatientAiSummary,
  getDoctorAiPageContext,
  MAX_AI_QUESTION_LENGTH,
  recordAiStatementFeedback,
} from "../services/aiSummaryService.js";
import {
  ALLOWED_BLOOD_GROUPS,
  ALLOWED_SEX_VALUES,
  listHospitalPatientsForDoctor,
} from "../services/staffService.js";
import {
  createCsrfToken,
  popFlashMessage,
  setFlashMessage,
  verifyCsrfToken,
} from "../middleware/session.js";
import { getCurrentUser } from "./authRoutes.js";

function requireDoctor(req: Request): AuthenticatedUser | null {
  const user = getCurrentUser(req);
  if (!user || user.role !== "doctor" || !user.hospital_id) {
    return null;
  }
  return user;
}

function parseFlagFilter(raw: unknown): FlagFilter {
  const val = String(raw ?? "all").trim().toLowerCase();
  if (val === "open" || val === "reviewed" || val === "all") {
    return val;
  }
  return "all";
}

function isPatientInDoctorHospital(
  patientId: number,
  hospitalId: number | null
): boolean {
  if (!hospitalId) return false;
  return store.patientHospitals.some(
    (ph) => ph.patient_id === patientId && ph.hospital_id === hospitalId
  );
}

export const doctorRouter = Router();

doctorRouter.get("/doctor", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor || !doctor.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const hospitalId = doctor.hospital_id;
  const doctorUserId = doctor.user_id;
  const now = new Date();

  const patients = listHospitalPatientsForDoctor({
    doctorUserId,
    searchQuery: "",
  });

  // Only include non-withdrawn records that the doctor is currently authorized to view
  const records = store.medicalRecords
    .filter((mr) => {
      if (mr.is_withdrawn) return false;
      if (mr.hospital_id !== hospitalId) return false;
      const inHospital = store.patientHospitals.some(
        (ph) =>
          ph.patient_id === mr.patient_id && ph.hospital_id === mr.hospital_id
      );
      if (!inHospital) return false;
      if (!mr.requires_explicit_consent) {
        return true;
      }
      return store.patientConsents.some(
        (c) =>
          c.patient_id === mr.patient_id &&
          c.record_id === mr.record_id &&
          c.granted_to_user_id === doctorUserId &&
          c.status === "active" &&
          isConsentCurrentlyValid(c.valid_from, c.valid_until, now)
      );
    })
    .map((mr) => {
      const patient = store.patients.find((p) => p.patient_id === mr.patient_id);
      const link = store.patientHospitals.find(
        (ph) =>
          ph.patient_id === mr.patient_id && ph.hospital_id === mr.hospital_id
      );
      return {
        record_id: mr.record_id,
        patient_id: mr.patient_id,
        record_title: mr.record_title,
        record_type: mr.record_type,
        record_date: mr.record_date,
        uploaded_at: mr.uploaded_at,
        patient_name: patient ? patient.full_name : "Unknown",
        local_patient_id: link ? link.local_patient_id : null,
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.uploaded_at.localeCompare(a.uploaded_at) ||
        b.record_id - a.record_id
    );

  interface SharedRecordView {
    record_id: number;
    patient_id: number;
    record_title: string;
    record_type: string;
    record_date: string | null;
    uploaded_at: string;
    patient_name: string;
    owning_hospital_name: string;
    permission: ConsentPermission;
  }

  const sharedByRecord = new Map<number, SharedRecordView>();

  for (const consent of store.patientConsents) {
    if (
      consent.granted_to_user_id !== doctorUserId ||
      consent.status !== "active" ||
      consent.record_id === null
    ) {
      continue;
    }

    if (!isConsentCurrentlyValid(consent.valid_from, consent.valid_until, now)) {
      continue;
    }

    const mr = store.medicalRecords.find(
      (r) =>
        r.record_id === consent.record_id &&
        r.patient_id === consent.patient_id &&
        !r.is_withdrawn
    );
    if (!mr || mr.hospital_id === hospitalId) {
      continue;
    }

    const existing = sharedByRecord.get(mr.record_id);
    if (existing) {
      if (
        consent.permission === "view_and_analyze" &&
        existing.permission !== "view_and_analyze"
      ) {
        existing.permission = "view_and_analyze";
      }
      continue;
    }

    const patient = store.patients.find((p) => p.patient_id === mr.patient_id);
    const hospital = store.hospitals.find(
      (h) => h.hospital_id === mr.hospital_id
    );

    sharedByRecord.set(mr.record_id, {
      record_id: mr.record_id,
      patient_id: mr.patient_id,
      record_title: mr.record_title,
      record_type: mr.record_type,
      record_date: mr.record_date,
      uploaded_at: mr.uploaded_at,
      patient_name: patient ? patient.full_name : "Unknown",
      owning_hospital_name: hospital ? hospital.hospital_name : "Unknown",
      permission: consent.permission,
    });
  }

  const sharedRecords = Array.from(sharedByRecord.values()).sort(
    (a, b) =>
      (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
      b.uploaded_at.localeCompare(a.uploaded_at) ||
      b.record_id - a.record_id
  );

  const stats = {
    patients: patients.length,
    records: records.length,
    shared_records: sharedRecords.length,
  };

  return res.render("doctor_dashboard", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    stats,
    patients,
    records,
    shared_records: sharedRecords,
  });
});

/**
 * Part A #3: Doctor patient list page (GET /doctor/patients).
 * Shows patients in the doctor's hospital, searchable by name, with a column
 * showing the doctor's current consent status (No consent, Active, Scheduled,
 * Expired, Revoked) WITHOUT revealing how many records exist.
 */
doctorRouter.get("/doctor/patients", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor || !doctor.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const searchQuery = String(req.query.q ?? "").trim();
  const patients = listHospitalPatientsForDoctor({
    doctorUserId: doctor.user_id,
    searchQuery,
  });
  const todayIso = new Date().toISOString().slice(0, 10);

  return res.render("doctor_patients", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    patients,
    search_query: searchQuery,
    allowed_sex_values: ALLOWED_SEX_VALUES,
    allowed_blood_groups: ALLOWED_BLOOD_GROUPS,
    today_iso: todayIso,
  });
});

/**
 * Patient overview + consent-gated BM25 search + authorized open-flag count.
 */
doctorRouter.get("/doctor/patients/:patientId", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("doctor_patient_overview", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      patient_id: null,
      patient_name: null,
      can_upload_record: false,
      authorized_records: [],
      open_flags_count: 0,
      search_query: "",
      search_result: null,
      error: "Invalid patient identifier.",
    });
  }

  const searchQuery = String(req.query.q ?? "").trim();

  const authorizedRecords = getAuthorizedRecords(
    doctor.user_id,
    patientId,
    "view",
    "patient_overview"
  );

  const openFlagsCount =
    authorizedRecords.length > 0
      ? getDoctorPatientFlags(doctor.user_id, patientId, {
          filter: "open",
          recordAuditView: false,
          auditAction: "patient_overview_flags_count",
        }).open_count
      : 0;

  const searchResult = searchQuery
    ? searchAuthorizedPatientRecords(
        doctor.user_id,
        patientId,
        searchQuery,
        10,
        "view"
      )
    : null;

  const canUploadRecord = isPatientInDoctorHospital(
    patientId,
    doctor.hospital_id
  );

  return res.render("doctor_patient_overview", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    patient_id: patientId,
    patient_name:
      authorizedRecords.length > 0 ? authorizedRecords[0].patient_name : null,
    can_upload_record: canUploadRecord,
    authorized_records: authorizedRecords,
    open_flags_count: openFlagsCount,
    search_query: searchQuery,
    search_result: searchResult,
    error: null,
  });
});

/**
 * Longitudinal Patient Timeline (requires at least `view` permission).
 * Marks observation points involved in any open flag derived from authorised records.
 */
doctorRouter.get("/doctor/patients/:patientId/timeline", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("doctor_patient_timeline", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      timeline: null,
      can_upload_record: false,
      open_flags_count: 0,
      open_flags_by_observation_id: {},
      error: "Invalid patient identifier.",
    });
  }

  const timeline = buildPatientLongitudinalTimeline(doctor.user_id, patientId);

  const flagsSummary =
    timeline.authorized_records.length > 0
      ? getDoctorPatientFlags(doctor.user_id, patientId, {
          filter: "open",
          recordAuditView: false,
          auditAction: "timeline_flags_check",
        })
      : null;

  const canUploadRecord = isPatientInDoctorHospital(
    patientId,
    doctor.hospital_id
  );

  return res.render("doctor_patient_timeline", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    timeline,
    can_upload_record: canUploadRecord,
    open_flags_count: flagsSummary ? flagsSummary.open_count : 0,
    open_flags_by_observation_id: flagsSummary
      ? flagsSummary.open_flags_by_observation_id
      : {},
    error: null,
  });
});

/**
 * Medical Contradiction Detection flags page (computed ON DEMAND from getAuthorizedRecords).
 */
doctorRouter.get("/doctor/patients/:patientId/flags", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  const filter = parseFlagFilter(req.query.filter);

  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("doctor_patient_flags", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      flags_result: null,
      can_upload_record: false,
      message: popFlashMessage(req),
      error: "Invalid patient identifier.",
    });
  }

  const flagsResult = getDoctorPatientFlags(doctor.user_id, patientId, {
    filter,
    recordAuditView: true,
    auditAction: "flags_viewed",
  });

  const canUploadRecord = isPatientInDoctorHospital(
    patientId,
    doctor.hospital_id
  );

  return res.render("doctor_patient_flags", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    flags_result: flagsResult,
    can_upload_record: canUploadRecord,
    message: popFlashMessage(req),
    error: null,
  });
});

/**
 * Save or update the logged-in doctor's own review decision on a flag.
 */
doctorRouter.post("/doctor/patients/:patientId/flags/review", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  const filter = parseFlagFilter(req.body?.filter);
  const redirectBase =
    Number.isInteger(patientId) && patientId > 0
      ? `/doctor/patients/${patientId}/flags?filter=${encodeURIComponent(filter)}`
      : "/doctor";

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, redirectBase);
  }

  if (!Number.isInteger(patientId) || patientId <= 0) {
    setFlashMessage(req, "Invalid patient identifier.");
    return res.redirect(303, "/doctor");
  }

  const flagFingerprint = String(req.body?.flag_fingerprint ?? "").trim();
  const statusRaw = String(req.body?.status ?? "").trim();
  const reason = String(req.body?.reason ?? "").trim();

  if (
    !flagFingerprint ||
    !VALID_REVIEW_STATUSES.includes(statusRaw as FlagReviewStatus)
  ) {
    setFlashMessage(req, "Invalid review request.");
    return res.redirect(303, redirectBase);
  }

  const saved = saveFlagReviewDecision({
    doctorUserId: doctor.user_id,
    patientId,
    flagFingerprint,
    status: statusRaw as FlagReviewStatus,
    reason,
  });

  if (!saved.success) {
    setFlashMessage(req, saved.error ?? "Unable to save review decision.");
    return res.redirect(
      303,
      `${redirectBase}#flag-${encodeURIComponent(flagFingerprint)}`
    );
  }

  const labelMap: Record<FlagReviewStatus, string> = {
    acknowledged: "Flag acknowledged.",
    verified_ok: "Flag marked as verified (no issue).",
    dismissed: "Flag dismissed with your documented reason.",
  };

  setFlashMessage(req, labelMap[statusRaw as FlagReviewStatus]);
  return res.redirect(
    303,
    `${redirectBase}#flag-${encodeURIComponent(flagFingerprint)}`
  );
});

/**
 * Evidence-Based AI Summary page (GET /doctor/patients/:patientId/ai).
 * Strictly checks `view_and_analyze` permission via getDoctorAiPageContext().
 */
doctorRouter.get("/doctor/patients/:patientId/ai", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("doctor_patient_ai", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      patient_id: null,
      page_context: null,
      can_upload_record: false,
      ai_result: null,
      question: DEFAULT_AI_QUESTION,
      max_question_length: MAX_AI_QUESTION_LENGTH,
      persistent_notice: AI_REQUIRED_PERSISTENT_NOTICE,
      dpa_notice: AI_DPA_SYNTHETIC_NOTE,
      deid_disclosure: DEIDENTIFICATION_DISCLOSURE,
      message: popFlashMessage(req),
      error: "Invalid patient identifier.",
    });
  }

  const pageContext = getDoctorAiPageContext(doctor.user_id, patientId);
  const canUploadRecord = isPatientInDoctorHospital(
    patientId,
    doctor.hospital_id
  );

  return res.render("doctor_patient_ai", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    patient_id: patientId,
    page_context: pageContext,
    can_upload_record: canUploadRecord,
    ai_result: null,
    question: DEFAULT_AI_QUESTION,
    max_question_length: MAX_AI_QUESTION_LENGTH,
    persistent_notice: AI_REQUIRED_PERSISTENT_NOTICE,
    dpa_notice: AI_DPA_SYNTHETIC_NOTE,
    deid_disclosure: DEIDENTIFICATION_DISCLOSURE,
    message: popFlashMessage(req),
    error: null,
  });
});

/**
 * Generate Evidence-Based AI Summary (POST /doctor/patients/:patientId/ai).
 */
doctorRouter.post("/doctor/patients/:patientId/ai", async (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.redirect(303, "/doctor");
  }

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, `/doctor/patients/${patientId}/ai`);
  }

  const rawQuestion = String(req.body?.question ?? "").trim();
  const pageContext = getDoctorAiPageContext(doctor.user_id, patientId);
  const aiResult = await generatePatientAiSummary({
    doctorUserId: doctor.user_id,
    patientId,
    question: rawQuestion || DEFAULT_AI_QUESTION,
  });
  const canUploadRecord = isPatientInDoctorHospital(
    patientId,
    doctor.hospital_id
  );

  const statusCode =
    aiResult.status === "rate_limited"
      ? 429
      : aiResult.status === "no_analyze_permission"
        ? 403
        : aiResult.status === "invalid_question"
          ? 400
          : 200;

  return res.status(statusCode).render("doctor_patient_ai", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    patient_id: patientId,
    page_context: pageContext,
    can_upload_record: canUploadRecord,
    ai_result: aiResult,
    question: aiResult.question,
    max_question_length: MAX_AI_QUESTION_LENGTH,
    persistent_notice: AI_REQUIRED_PERSISTENT_NOTICE,
    dpa_notice: AI_DPA_SYNTHETIC_NOTE,
    deid_disclosure: DEIDENTIFICATION_DISCLOSURE,
    message: popFlashMessage(req),
    error: null,
  });
});

/**
 * Record per-statement doctor feedback ("citation_wrong" | "not_helpful").
 */
doctorRouter.post("/doctor/patients/:patientId/ai/feedback", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.redirect(303, "/doctor");
  }

  const redirectUrl = `/doctor/patients/${patientId}/ai`;

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, redirectUrl);
  }

  const statementHash = String(req.body?.statement_hash ?? "").trim();
  const reasonRaw = String(req.body?.reason ?? "").trim() as AiFeedbackReason;

  const saved = recordAiStatementFeedback({
    doctorUserId: doctor.user_id,
    patientId,
    statementHash,
    reason: reasonRaw,
  });

  if (!saved.success) {
    setFlashMessage(req, saved.error ?? "Unable to record statement feedback.");
    return res.redirect(303, redirectUrl);
  }

  const label =
    reasonRaw === "citation_wrong" ? "Citation wrong" : "Not helpful";
  setFlashMessage(
    req,
    `Feedback recorded (${label}) for statement hash ${statementHash.slice(0, 12)}... (no patient text stored).`
  );
  return res.redirect(303, redirectUrl);
});

doctorRouter.get("/doctor/records/:recordId", (req, res) => {
  const doctor = requireDoctor(req);
  if (!doctor) {
    return res.redirect(303, "/login");
  }

  if (doctor.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const recordId = Number(req.params.recordId);
  if (!Number.isInteger(recordId) || recordId <= 0) {
    return res.status(404).render("doctor_record", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      record: null,
      error: "Medical record not found.",
    });
  }

  const result = getAuthorizedRecord(
    doctor.user_id,
    recordId,
    "view",
    "record_view"
  );

  if (!result.success || !result.record) {
    let statusCode = 404;
    let errorMessage = result.message || "Unable to open medical record.";

    if (result.notFound) {
      statusCode = 404;
      errorMessage = result.reason || result.message;
    } else if (!result.allowed) {
      statusCode = 403;
      errorMessage = result.reason || "Access denied.";
    }

    return res.status(statusCode).render("doctor_record", {
      user: doctor,
      csrf_token: createCsrfToken(req),
      record: null,
      error: errorMessage,
    });
  }

  return res.render("doctor_record", {
    user: doctor,
    csrf_token: createCsrfToken(req),
    record: result.record,
    error: null,
  });
});
