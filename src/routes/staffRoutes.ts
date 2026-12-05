import { Router, type Request, type Response } from "express";
import {
  DemographicField,
  DiagnosisPolarity,
  MedicationStatus,
  store,
} from "../store.js";
import { AuthenticatedUser } from "../services/authService.js";
import {
  ALLOWED_BLOOD_GROUPS,
  ALLOWED_SEX_VALUES,
  registerPatientInHospital,
} from "../services/staffService.js";
import {
  ALLOWED_DOCUMENT_TYPES,
  buildIntakeExtractionPreview,
  confirmAndSaveIntakeRecord,
  extractTextFromPdfBuffer,
  INTAKE_CONSENT_REQUIRED_NOTICE,
  INTAKE_RULE_BASED_NOTICE,
  parseMultipartRequest,
  ReviewAllergyRow,
  ReviewDemographicRow,
  ReviewDiagnosisRow,
  ReviewMedicationRow,
  ReviewObservationRow,
  verifyStaffPatientHospitalAccess,
  withdrawMedicalRecord,
} from "../services/recordIntakeService.js";
import {
  createCsrfToken,
  popFlashMessage,
  setFlashMessage,
  verifyCsrfToken,
} from "../middleware/session.js";
import { getCurrentUser } from "./authRoutes.js";

function requireStaff(req: Request): AuthenticatedUser | null {
  const user = getCurrentUser(req);
  if (
    !user ||
    (user.role !== "doctor" && user.role !== "admin") ||
    !user.hospital_id
  ) {
    return null;
  }
  return user;
}

function getPatientForStaffView(patientId: number, hospitalId: number) {
  const patient = store.patients.find((p) => p.patient_id === patientId);
  const ph = store.patientHospitals.find(
    (item) => item.patient_id === patientId && item.hospital_id === hospitalId
  );
  if (!patient || !ph) {
    return null;
  }
  return {
    ...patient,
    local_patient_id: ph.local_patient_id,
    linked_at: ph.linked_at,
  };
}

function getStaffUploadedRecordsForPatient(
  staffUserId: number,
  hospitalId: number,
  patientId: number
) {
  return store.medicalRecords
    .filter(
      (r) =>
        r.patient_id === patientId &&
        r.hospital_id === hospitalId &&
        r.uploaded_by === staffUserId
    )
    .sort((a, b) => b.record_id - a.record_id);
}

function parseIndexedReviewRows(body: Record<string, unknown>): {
  observations: Partial<ReviewObservationRow>[];
  medications: Partial<ReviewMedicationRow>[];
  allergies: Partial<ReviewAllergyRow>[];
  demographics: Partial<ReviewDemographicRow>[];
  diagnoses: Partial<ReviewDiagnosisRow>[];
} {
  const observations: Partial<ReviewObservationRow>[] = [];
  const obsCount = Math.min(200, Math.max(0, Number(body.obs_count ?? 0) || 0));
  for (let i = 0; i < obsCount; i += 1) {
    if (String(body[`obs_remove_${i}`] ?? "") === "1") {
      continue;
    }
    const name = String(body[`obs_name_${i}`] ?? "").trim();
    const valStr = String(body[`obs_value_${i}`] ?? "").trim();
    if (!name || valStr === "") {
      continue;
    }
    observations.push({
      name,
      value: Number(valStr),
      unit: String(body[`obs_unit_${i}`] ?? "").trim() || null,
      observed_date: String(body[`obs_date_${i}`] ?? "").trim() || null,
      reference_low:
        String(body[`obs_ref_low_${i}`] ?? "").trim() !== ""
          ? Number(body[`obs_ref_low_${i}`])
          : null,
      reference_high:
        String(body[`obs_ref_high_${i}`] ?? "").trim() !== ""
          ? Number(body[`obs_ref_high_${i}`])
          : null,
      source_snippet: String(body[`obs_snippet_${i}`] ?? "").trim(),
    });
  }

  const medications: Partial<ReviewMedicationRow>[] = [];
  const medCount = Math.min(200, Math.max(0, Number(body.med_count ?? 0) || 0));
  for (let i = 0; i < medCount; i += 1) {
    if (String(body[`med_remove_${i}`] ?? "") === "1") {
      continue;
    }
    const drugName = String(body[`med_drug_name_${i}`] ?? "").trim();
    if (!drugName) {
      continue;
    }
    const doseStr = String(body[`med_dose_value_${i}`] ?? "").trim();
    medications.push({
      drug_name: drugName,
      dose_value: doseStr !== "" ? Number(doseStr) : null,
      dose_unit: String(body[`med_dose_unit_${i}`] ?? "").trim() || null,
      frequency: String(body[`med_frequency_${i}`] ?? "").trim() || null,
      status: (String(body[`med_status_${i}`] ?? "active")
        .trim()
        .toLowerCase() || "active") as MedicationStatus,
      source_snippet: String(body[`med_snippet_${i}`] ?? "").trim(),
    });
  }

  const allergies: Partial<ReviewAllergyRow>[] = [];
  const algCount = Math.min(200, Math.max(0, Number(body.alg_count ?? 0) || 0));
  for (let i = 0; i < algCount; i += 1) {
    if (String(body[`alg_remove_${i}`] ?? "") === "1") {
      continue;
    }
    const substance = String(body[`alg_substance_${i}`] ?? "").trim();
    if (!substance) {
      continue;
    }
    allergies.push({
      substance,
      is_nkda:
        String(body[`alg_is_nkda_${i}`] ?? "") === "true" ||
        String(body[`alg_is_nkda_${i}`] ?? "") === "1",
      reaction: String(body[`alg_reaction_${i}`] ?? "").trim() || null,
      source_snippet: String(body[`alg_snippet_${i}`] ?? "").trim(),
    });
  }

  const demographics: Partial<ReviewDemographicRow>[] = [];
  const demoCount = Math.min(
    200,
    Math.max(0, Number(body.demo_count ?? 0) || 0)
  );
  for (let i = 0; i < demoCount; i += 1) {
    if (String(body[`demo_remove_${i}`] ?? "") === "1") {
      continue;
    }
    const field = String(body[`demo_field_${i}`] ?? "")
      .trim()
      .toLowerCase() as DemographicField;
    const value = String(body[`demo_value_${i}`] ?? "").trim();
    if (!field || !value) {
      continue;
    }
    demographics.push({
      field,
      value,
      source_snippet: String(body[`demo_snippet_${i}`] ?? "").trim(),
    });
  }

  const diagnoses: Partial<ReviewDiagnosisRow>[] = [];
  const diagCount = Math.min(
    200,
    Math.max(0, Number(body.diag_count ?? 0) || 0)
  );
  for (let i = 0; i < diagCount; i += 1) {
    if (String(body[`diag_remove_${i}`] ?? "") === "1") {
      continue;
    }
    const condition = String(body[`diag_condition_${i}`] ?? "").trim();
    const polarity = (String(body[`diag_polarity_${i}`] ?? "present")
      .trim()
      .toLowerCase() || "present") as DiagnosisPolarity;
    if (!condition) {
      continue;
    }
    diagnoses.push({
      condition,
      polarity,
      source_snippet: String(body[`diag_snippet_${i}`] ?? "").trim(),
    });
  }

  return {
    observations,
    medications,
    allergies,
    demographics,
    diagnoses,
  };
}

export const staffRouter = Router();

/**
 * Part A #1: Staff (doctors and hospital admins) can register a patient in THEIR OWN hospital.
 */
staffRouter.post("/staff/patients/register", (req, res) => {
  const staff = requireStaff(req);
  if (!staff || !staff.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (staff.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const returnPath = staff.role === "admin" ? "/admin" : "/doctor/patients";

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, returnPath);
  }

  const targetHospitalRaw = req.body?.hospital_id;
  const targetHospitalId =
    targetHospitalRaw !== undefined && String(targetHospitalRaw).trim() !== ""
      ? Number(targetHospitalRaw)
      : undefined;

  const result = registerPatientInHospital({
    actor: staff,
    targetHospitalId,
    fullName: String(req.body?.full_name ?? ""),
    dateOfBirth: String(req.body?.date_of_birth ?? ""),
    sex: String(req.body?.sex ?? ""),
    bloodGroup: String(req.body?.blood_group ?? ""),
    phone: String(req.body?.phone ?? ""),
    email: String(req.body?.email ?? ""),
  });

  if (!result.success || !result.patient) {
    if (result.statusCode === 403) {
      return res.status(403).render("forbidden", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message:
          result.error ??
          "Access denied: cannot register patients outside your hospital.",
      });
    }
    setFlashMessage(req, result.error ?? "Unable to register patient.");
    return res.redirect(303, returnPath);
  }

  setFlashMessage(
    req,
    `Patient ${result.patient.full_name} (${result.local_patient_id}) registered in your hospital.`
  );
  return res.redirect(303, returnPath);
});

/**
 * Part B #1: GET /staff/patients/:patientId/records/new
 * Record intake screen for doctors and admins of that patient's hospital.
 */
staffRouter.get("/staff/patients/:patientId/records/new", (req, res) => {
  const staff = requireStaff(req);
  if (!staff || !staff.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (staff.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("error_404", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message: "Invalid patient identifier.",
    });
  }

  const access = verifyStaffPatientHospitalAccess(staff, patientId);
  if (!access.allowed) {
    if (access.statusCode === 404) {
      return res.status(404).render("error_404", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message: access.error ?? "Patient not found.",
      });
    }
    return res.status(403).render("forbidden", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message:
        access.error ??
        "Access denied: this patient is not registered in your hospital.",
    });
  }

  const patient = getPatientForStaffView(patientId, staff.hospital_id);
  const myUploadedRecords = getStaffUploadedRecordsForPatient(
    staff.user_id,
    staff.hospital_id,
    patientId
  );

  const todayIso = new Date().toISOString().slice(0, 10);

  return res.render("staff_record_intake", {
    user: staff,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    error: null,
    patient,
    step: "input",
    form_values: {
      record_title: "",
      record_type: "lab_report",
      record_date: todayIso,
      content: "",
    },
    preview: null,
    saved_record: null,
    saved_counts: null,
    my_uploaded_records: myUploadedRecords,
    allowed_document_types: ALLOWED_DOCUMENT_TYPES,
    rule_based_notice: INTAKE_RULE_BASED_NOTICE,
    consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
    today_iso: todayIso,
    allowed_sex_values: ALLOWED_SEX_VALUES,
    allowed_blood_groups: ALLOWED_BLOOD_GROUPS,
  });
});

/**
 * Part B #3 & #4: POST /staff/patients/:patientId/records/new/preview
 * Accepts either urlencoded form data (paste / client-side .txt FileReader)
 * or multipart/form-data (with optional text-based .pdf file upload).
 * Runs all 5 extractors and renders the editable Review screen without saving anything yet.
 */
staffRouter.post(
  "/staff/patients/:patientId/records/new/preview",
  async (req: Request, res: Response) => {
    const staff = requireStaff(req);
    if (!staff || !staff.hospital_id) {
      return res.redirect(303, "/login");
    }

    if (staff.must_change_password) {
      return res.redirect(303, "/account/change-password");
    }

    const patientId = Number(req.params.patientId);
    if (!Number.isInteger(patientId) || patientId <= 0) {
      return res.status(404).render("error_404", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message: "Invalid patient identifier.",
      });
    }

    const access = verifyStaffPatientHospitalAccess(staff, patientId);
    if (!access.allowed) {
      return res.status(access.statusCode).render("forbidden", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message:
          access.error ??
          "Access denied: cannot add records for a patient in another hospital.",
      });
    }

    const patient = getPatientForStaffView(patientId, staff.hospital_id);
    const myUploadedRecords = getStaffUploadedRecordsForPatient(
      staff.user_id,
      staff.hospital_id,
      patientId
    );
    const todayIso = new Date().toISOString().slice(0, 10);

    let csrfTokenSubmitted = "";
    let recordTitle = "";
    let recordType = "lab_report";
    let recordDate = todayIso;
    let content = "";
    let pdfError: string | null = null;
    let pdfErrorStatus = 400;

    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      try {
        const parsed = await parseMultipartRequest(req);
        if (parsed.oversizedFile) {
          pdfError = "PDF file exceeds the maximum allowed size of 5 MB.";
          pdfErrorStatus = 413;
        } else {
          csrfTokenSubmitted = String(parsed.fields.csrf_token ?? "");
          recordTitle = String(parsed.fields.record_title ?? "");
          recordType = String(parsed.fields.record_type ?? "lab_report");
          recordDate = String(parsed.fields.record_date ?? todayIso);
          content = String(parsed.fields.content ?? "");

          const pdfFile = parsed.files.pdf_file;
          if (pdfFile && pdfFile.data.length > 0) {
            const pdfResult = await extractTextFromPdfBuffer(pdfFile.data);
            if (!pdfResult.success) {
              pdfError = pdfResult.error ?? "Unable to extract text from PDF.";
              pdfErrorStatus = pdfResult.statusCode;
            } else {
              content = pdfResult.text ?? "";
            }
          }
        }
      } catch {
        pdfError = "Malformed multipart upload request.";
        pdfErrorStatus = 400;
      }
    } else {
      csrfTokenSubmitted = String(req.body?.csrf_token ?? "");
      recordTitle = String(req.body?.record_title ?? "");
      recordType = String(req.body?.record_type ?? "lab_report");
      recordDate = String(req.body?.record_date ?? todayIso);
      content = String(req.body?.content ?? "");
    }

    if (!pdfError && !verifyCsrfToken(req, csrfTokenSubmitted)) {
      return res.status(403).render("staff_record_intake", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message: null,
        error: "Your session expired. Please submit the form again.",
        patient,
        step: "input",
        form_values: {
          record_title: recordTitle,
          record_type: recordType,
          record_date: recordDate,
          content,
        },
        preview: null,
        saved_record: null,
        saved_counts: null,
        my_uploaded_records: myUploadedRecords,
        allowed_document_types: ALLOWED_DOCUMENT_TYPES,
        rule_based_notice: INTAKE_RULE_BASED_NOTICE,
        consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
        today_iso: todayIso,
      });
    }

    if (pdfError) {
      return res.status(pdfErrorStatus).render("staff_record_intake", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message: null,
        error: pdfError,
        patient,
        step: "input",
        form_values: {
          record_title: recordTitle,
          record_type: recordType,
          record_date: recordDate,
          content,
        },
        preview: null,
        saved_record: null,
        saved_counts: null,
        my_uploaded_records: myUploadedRecords,
        allowed_document_types: ALLOWED_DOCUMENT_TYPES,
        rule_based_notice: INTAKE_RULE_BASED_NOTICE,
        consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
        today_iso: todayIso,
      });
    }

    const previewResult = buildIntakeExtractionPreview({
      actor: staff,
      patientId,
      recordTitle,
      recordType,
      recordDate,
      content,
    });

    if (!previewResult.success || !previewResult.preview) {
      return res.status(previewResult.statusCode).render("staff_record_intake", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message: null,
        error: previewResult.error ?? "Unable to extract structured items.",
        patient,
        step: "input",
        form_values: {
          record_title: recordTitle,
          record_type: recordType,
          record_date: recordDate,
          content,
        },
        preview: null,
        saved_record: null,
        saved_counts: null,
        my_uploaded_records: myUploadedRecords,
        allowed_document_types: ALLOWED_DOCUMENT_TYPES,
        rule_based_notice: INTAKE_RULE_BASED_NOTICE,
        consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
        today_iso: todayIso,
      });
    }

    return res.render("staff_record_intake", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message: null,
      error: null,
      patient,
      step: "review",
      form_values: {
        record_title: previewResult.preview.record_title,
        record_type: previewResult.preview.record_type,
        record_date: previewResult.preview.record_date,
        content: previewResult.preview.content,
      },
      preview: previewResult.preview,
      saved_record: null,
      saved_counts: null,
      my_uploaded_records: myUploadedRecords,
      allowed_document_types: ALLOWED_DOCUMENT_TYPES,
      rule_based_notice: INTAKE_RULE_BASED_NOTICE,
      consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
      today_iso: todayIso,
    });
  }
);

/**
 * Part B #5, #6, #7: POST /staff/patients/:patientId/records/new/confirm
 * Saves the record and ONLY the staff-confirmed structured items after review.
 */
staffRouter.post("/staff/patients/:patientId/records/new/confirm", (req, res) => {
  const staff = requireStaff(req);
  if (!staff || !staff.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (staff.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const patientId = Number(req.params.patientId);
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return res.status(404).render("error_404", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message: "Invalid patient identifier.",
    });
  }

  const access = verifyStaffPatientHospitalAccess(staff, patientId);
  if (!access.allowed) {
    return res.status(access.statusCode).render("forbidden", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message:
        access.error ??
        "Access denied: cannot save records for a patient in another hospital.",
    });
  }

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, `/staff/patients/${patientId}/records/new`);
  }

  const recordTitle = String(req.body?.record_title ?? "");
  const recordType = String(req.body?.record_type ?? "lab_report");
  const recordDate = String(req.body?.record_date ?? "");
  const content = String(req.body?.content ?? "");

  const parsedRows = parseIndexedReviewRows(
    (req.body ?? {}) as Record<string, unknown>
  );

  const saveResult = confirmAndSaveIntakeRecord({
    actor: staff,
    patientId,
    recordTitle,
    recordType,
    recordDate,
    content,
    observations: parsedRows.observations,
    medications: parsedRows.medications,
    allergies: parsedRows.allergies,
    demographics: parsedRows.demographics,
    diagnoses: parsedRows.diagnoses,
  });

  const patient = getPatientForStaffView(patientId, staff.hospital_id);
  const myUploadedRecords = getStaffUploadedRecordsForPatient(
    staff.user_id,
    staff.hospital_id,
    patientId
  );
  const todayIso = new Date().toISOString().slice(0, 10);

  if (!saveResult.success || !saveResult.record) {
    return res.status(saveResult.statusCode).render("staff_record_intake", {
      user: staff,
      csrf_token: createCsrfToken(req),
      message: null,
      error: saveResult.error ?? "Unable to confirm and save record.",
      patient,
      step: "input",
      form_values: {
        record_title: recordTitle,
        record_type: recordType,
        record_date: recordDate,
        content,
      },
      preview: null,
      saved_record: null,
      saved_counts: null,
      my_uploaded_records: myUploadedRecords,
      allowed_document_types: ALLOWED_DOCUMENT_TYPES,
      rule_based_notice: INTAKE_RULE_BASED_NOTICE,
      consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
      today_iso: todayIso,
    });
  }

  return res.status(201).render("staff_record_intake", {
    user: staff,
    csrf_token: createCsrfToken(req),
    message: "Medical record confirmed and saved.",
    error: null,
    patient,
    step: "saved",
    form_values: {
      record_title: "",
      record_type: "lab_report",
      record_date: todayIso,
      content: "",
    },
    preview: null,
    saved_record: saveResult.record,
    saved_counts: saveResult.counts ?? null,
    my_uploaded_records: myUploadedRecords,
    allowed_document_types: ALLOWED_DOCUMENT_TYPES,
    rule_based_notice: INTAKE_RULE_BASED_NOTICE,
    consent_required_notice: INTAKE_CONSENT_REQUIRED_NOTICE,
    today_iso: todayIso,
  });
});

/**
 * Part B #10: POST /staff/records/:recordId/withdraw
 * Staff who uploaded a record can mark it "Withdrawn" with a required reason.
 */
staffRouter.post("/staff/records/:recordId/withdraw", (req, res) => {
  const staff = requireStaff(req);
  if (!staff || !staff.hospital_id) {
    return res.redirect(303, "/login");
  }

  if (staff.must_change_password) {
    return res.redirect(303, "/account/change-password");
  }

  const recordId = Number(req.params.recordId);
  const existingRecord = Number.isInteger(recordId)
    ? store.medicalRecords.find((r) => r.record_id === recordId)
    : undefined;

  const fallbackRedirect =
    existingRecord && existingRecord.hospital_id === staff.hospital_id
      ? `/staff/patients/${existingRecord.patient_id}/records/new`
      : staff.role === "admin"
        ? "/admin"
        : "/doctor/patients";

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, fallbackRedirect);
  }

  const reason = String(req.body?.reason ?? "").trim();
  const result = withdrawMedicalRecord({
    actor: staff,
    recordId,
    reason,
  });

  if (!result.success) {
    if (result.statusCode === 403) {
      return res.status(403).render("forbidden", {
        user: staff,
        csrf_token: createCsrfToken(req),
        message:
          result.error ??
          "Access denied: only the staff member who uploaded this record can mark it as withdrawn.",
      });
    }
    setFlashMessage(req, result.error ?? "Unable to withdraw medical record.");
    return res.redirect(303, fallbackRedirect);
  }

  setFlashMessage(
    req,
    `Record "${result.record?.record_title}" has been marked as Withdrawn.`
  );
  return res.redirect(303, fallbackRedirect);
});
