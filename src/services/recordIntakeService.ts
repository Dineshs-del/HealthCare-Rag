import crypto from "node:crypto";
import type { Request } from "express";
import { PDFParse } from "pdf-parse";
import {
  Allergy,
  DemographicFact,
  DemographicField,
  DiagnosisFact,
  DiagnosisPolarity,
  MedicalRecord,
  Medication,
  MedicationStatus,
  Observation,
  store,
  utcNowIso,
} from "../store.js";
import { AuthenticatedUser } from "./authService.js";
import { writeAuditLog } from "./consentService.js";
import {
  extractAllergiesFromText,
  extractDemographicsFromText,
  extractDiagnosesFromText,
  extractMedicationsFromText,
  extractObservationsFromText,
  normalizeAllergySubstance,
  normalizeDrugName,
  normalizeObservationName,
} from "./documentProcessingService.js";
import { isValidPastOrTodayIsoDate } from "./staffService.js";

export const MAX_PDF_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
export const PDF_SCAN_NO_TEXT_MESSAGE =
  "This PDF appears to be a scan. OCR is not supported yet. Please paste the text instead.";
export const INTAKE_RULE_BASED_NOTICE =
  "Extraction is rule-based and may miss or misread values. Verify before saving.";
export const INTAKE_CONSENT_REQUIRED_NOTICE =
  "This record is not visible to any doctor until the patient grants consent";

export const ALLOWED_DOCUMENT_TYPES = [
  "lab_report",
  "discharge_summary",
  "prescription",
  "clinic_note",
  "other",
] as const;

export type AllowedDocumentType = (typeof ALLOWED_DOCUMENT_TYPES)[number];

export interface ReviewObservationRow {
  name: string;
  value: number;
  unit: string | null;
  observed_date: string | null;
  reference_low: number | null;
  reference_high: number | null;
  source_page: number | null;
  source_snippet: string;
}

export interface ReviewMedicationRow {
  drug_name: string;
  dose_value: number | null;
  dose_unit: string | null;
  frequency: string | null;
  status: MedicationStatus;
  source_page: number | null;
  source_snippet: string;
}

export interface ReviewAllergyRow {
  substance: string;
  is_nkda: boolean;
  reaction: string | null;
  source_page: number | null;
  source_snippet: string;
}

export interface ReviewDemographicRow {
  field: DemographicField;
  value: string;
  source_page: number | null;
  source_snippet: string;
}

export interface ReviewDiagnosisRow {
  condition: string;
  polarity: DiagnosisPolarity;
  source_page: number | null;
  source_snippet: string;
}

export interface IntakeExtractionPreview {
  record_title: string;
  record_type: AllowedDocumentType;
  record_date: string;
  content: string;
  observations: ReviewObservationRow[];
  medications: ReviewMedicationRow[];
  allergies: ReviewAllergyRow[];
  demographics: ReviewDemographicRow[];
  diagnoses: ReviewDiagnosisRow[];
}

/**
 * Verify %PDF magic bytes, enforce 5 MB limit, and extract text in memory using pdf-parse.
 * Uploaded buffer is never written to disk.
 */
export async function extractTextFromPdfBuffer(buffer: Buffer): Promise<{
  success: boolean;
  statusCode: number;
  text?: string;
  isScanOrEmpty?: boolean;
  error?: string;
}> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return {
      success: false,
      statusCode: 400,
      error: "Uploaded PDF file is empty.",
    };
  }

  if (buffer.length > MAX_PDF_UPLOAD_BYTES) {
    return {
      success: false,
      statusCode: 413,
      error: "PDF file exceeds the maximum allowed size of 5 MB.",
    };
  }

  // Strictly check %PDF magic header (never trust file extension)
  if (
    buffer.length < 4 ||
    buffer.subarray(0, 4).toString("ascii") !== "%PDF"
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Invalid file format: file does not begin with %PDF magic bytes.",
    };
  }

  let parser: PDFParse | null = null;
  try {
    parser = new PDFParse({ data: new Uint8Array(buffer) });
    const parsed = await parser.getText();
    const cleaned = (parsed.text ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    if (!cleaned) {
      return {
        success: false,
        statusCode: 422,
        isScanOrEmpty: true,
        error: PDF_SCAN_NO_TEXT_MESSAGE,
      };
    }

    return {
      success: true,
      statusCode: 200,
      text: cleaned,
    };
  } catch {
    return {
      success: false,
      statusCode: 400,
      error:
        "Unable to parse PDF structure. The file may be corrupted or encrypted.",
    };
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export interface ParsedMultipartPayload {
  fields: Record<string, string>;
  files: Record<
    string,
    { filename: string; contentType: string; data: Buffer }
  >;
  oversizedFile: boolean;
}

/**
 * In-memory RFC 7578 multipart/form-data parser with hard byte limit protection.
 * Discards file buffers immediately after request handling (never touches disk).
 */
export async function parseMultipartRequest(
  req: Request,
  maxFileBytes: number = MAX_PDF_UPLOAD_BYTES
): Promise<ParsedMultipartPayload> {
  const contentType = String(req.headers["content-type"] ?? "");
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) {
    throw new Error("Missing multipart boundary.");
  }
  const boundary = (boundaryMatch[1] ?? boundaryMatch[2]).trim();

  const hardBodyLimit = maxFileBytes + 512 * 1024;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceededHardLimit = false;

  await new Promise<void>((resolve, reject) => {
    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > hardBodyLimit) {
        exceededHardLimit = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve());
    req.on("error", (err) => reject(err));
  });

  if (exceededHardLimit) {
    return {
      fields: {},
      files: {},
      oversizedFile: true,
    };
  }

  const rawBody = Buffer.concat(chunks);
  const boundaryBuf = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, string> = {};
  const files: Record<
    string,
    { filename: string; contentType: string; data: Buffer }
  > = {};
  let oversizedFile = false;

  let pos = rawBody.indexOf(boundaryBuf);
  while (pos !== -1) {
    const startOfPart = pos + boundaryBuf.length;
    if (
      rawBody.subarray(startOfPart, startOfPart + 2).toString("ascii") === "--"
    ) {
      break;
    }

    const nextPos = rawBody.indexOf(boundaryBuf, startOfPart);
    if (nextPos === -1) {
      break;
    }

    let partBuf = rawBody.subarray(startOfPart, nextPos);
    if (partBuf.subarray(0, 2).toString("ascii") === "\r\n") {
      partBuf = partBuf.subarray(2);
    } else if (partBuf.subarray(0, 1).toString("ascii") === "\n") {
      partBuf = partBuf.subarray(1);
    }

    if (
      partBuf.length >= 2 &&
      partBuf.subarray(partBuf.length - 2).toString("ascii") === "\r\n"
    ) {
      partBuf = partBuf.subarray(0, partBuf.length - 2);
    } else if (
      partBuf.length >= 1 &&
      partBuf.subarray(partBuf.length - 1).toString("ascii") === "\n"
    ) {
      partBuf = partBuf.subarray(0, partBuf.length - 1);
    }

    let headerEnd = partBuf.indexOf(Buffer.from("\r\n\r\n", "ascii"));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = partBuf.indexOf(Buffer.from("\n\n", "ascii"));
      sepLen = 2;
    }

    if (headerEnd !== -1) {
      const headerText = partBuf.subarray(0, headerEnd).toString("utf8");
      const contentBuf = partBuf.subarray(headerEnd + sepLen);

      const nameMatch = headerText.match(
        /Content-Disposition:[^\r\n]*\bname="([^"]+)"/i
      );
      const filenameMatch = headerText.match(
        /Content-Disposition:[^\r\n]*\bfilename="([^"]*)"/i
      );
      const ctMatch = headerText.match(/Content-Type:\s*([^\r\n;]+)/i);

      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (filenameMatch) {
          const filename = filenameMatch[1];
          if (contentBuf.length > maxFileBytes) {
            oversizedFile = true;
          }
          if (filename || contentBuf.length > 0) {
            files[fieldName] = {
              filename,
              contentType: ctMatch
                ? ctMatch[1].trim()
                : "application/octet-stream",
              data: Buffer.from(contentBuf),
            };
          }
        } else {
          fields[fieldName] = contentBuf.toString("utf8");
        }
      }
    }

    pos = nextPos;
  }

  return { fields, files, oversizedFile };
}

export function verifyStaffPatientHospitalAccess(
  actor: Pick<AuthenticatedUser, "user_id" | "role" | "hospital_id"> | null,
  patientId: number
): {
  allowed: boolean;
  statusCode: number;
  error?: string;
} {
  if (
    !actor ||
    (actor.role !== "doctor" && actor.role !== "admin") ||
    !actor.hospital_id
  ) {
    return {
      allowed: false,
      statusCode: 403,
      error: "Only hospital doctors and administrators can access staff intake.",
    };
  }

  const patient = store.patients.find((p) => p.patient_id === patientId);
  if (!patient) {
    return {
      allowed: false,
      statusCode: 404,
      error: "Patient not found.",
    };
  }

  const inSameHospital = store.patientHospitals.some(
    (ph) =>
      ph.patient_id === patientId && ph.hospital_id === actor.hospital_id
  );

  if (!inSameHospital) {
    writeAuditLog({
      actorUserId: actor.user_id,
      actorHospitalId: actor.hospital_id,
      patientId: null,
      recordId: null,
      action: "cross_hospital_intake_denied",
      accessResult: "denied",
      reason: `Staff attempted record intake for patient_id=${patientId} outside hospital_id=${actor.hospital_id}.`,
    });
    return {
      allowed: false,
      statusCode: 403,
      error:
        "Access denied: staff cannot add records for a patient in another hospital.",
    };
  }

  return {
    allowed: true,
    statusCode: 200,
  };
}

export function validateIntakeMetadata(params: {
  recordTitle: string;
  recordType: string;
  recordDate: string;
  content: string;
}): {
  valid: boolean;
  error?: string;
  normalized?: {
    recordTitle: string;
    recordType: AllowedDocumentType;
    recordDate: string;
    content: string;
  };
} {
  const recordTitle = (params.recordTitle ?? "").trim();
  const recordTypeRaw = (params.recordType ?? "").trim().toLowerCase();
  const recordDate = (params.recordDate ?? "").trim();
  const content = (params.content ?? "").trim();

  if (!recordTitle || recordTitle.length < 2 || recordTitle.length > 160) {
    return {
      valid: false,
      error: "Record title is required (2 to 160 characters).",
    };
  }

  if (
    !ALLOWED_DOCUMENT_TYPES.includes(recordTypeRaw as AllowedDocumentType)
  ) {
    return {
      valid: false,
      error:
        "Document type must be one of: lab_report, discharge_summary, prescription, clinic_note, other.",
    };
  }

  if (!isValidPastOrTodayIsoDate(recordDate)) {
    return {
      valid: false,
      error:
        "Document date must be a valid YYYY-MM-DD date and must not be in the future.",
    };
  }

  if (!content) {
    return {
      valid: false,
      error: "Document text content is required.",
    };
  }

  if (content.length > 200000) {
    return {
      valid: false,
      error: "Document content exceeds the 200,000 character limit.",
    };
  }

  return {
    valid: true,
    normalized: {
      recordTitle,
      recordType: recordTypeRaw as AllowedDocumentType,
      recordDate,
      content,
    },
  };
}

/**
 * Step 1 of Record Intake: Run all 5 rule-based extractors and return a review preview
 * WITHOUT saving anything to the store yet.
 */
export function buildIntakeExtractionPreview(params: {
  actor: Pick<AuthenticatedUser, "user_id" | "role" | "hospital_id">;
  patientId: number;
  recordTitle: string;
  recordType: string;
  recordDate: string;
  content: string;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  preview?: IntakeExtractionPreview;
} {
  const access = verifyStaffPatientHospitalAccess(
    params.actor,
    params.patientId
  );
  if (!access.allowed) {
    return {
      success: false,
      statusCode: access.statusCode,
      error: access.error,
    };
  }

  const meta = validateIntakeMetadata(params);
  if (!meta.valid || !meta.normalized) {
    return {
      success: false,
      statusCode: 400,
      error: meta.error,
    };
  }

  const { recordTitle, recordType, recordDate, content } = meta.normalized;

  const observations: ReviewObservationRow[] = extractObservationsFromText(
    content
  ).map((o) => ({
    name: o.name,
    value: o.value,
    unit: o.unit,
    observed_date: recordDate,
    reference_low: o.reference_low,
    reference_high: o.reference_high,
    source_page: o.source_page,
    source_snippet: o.source_snippet,
  }));

  const medications: ReviewMedicationRow[] = extractMedicationsFromText(
    content
  ).map((m) => ({
    drug_name: m.drug_name,
    dose_value: m.dose_value,
    dose_unit: m.dose_unit,
    frequency: m.frequency,
    status: m.status,
    source_page: m.source_page,
    source_snippet: m.source_snippet,
  }));

  const allergies: ReviewAllergyRow[] = extractAllergiesFromText(content).map(
    (a) => ({
      substance: a.substance,
      is_nkda: a.is_nkda,
      reaction: a.reaction,
      source_page: a.source_page,
      source_snippet: a.source_snippet,
    })
  );

  const demographics: ReviewDemographicRow[] = extractDemographicsFromText(
    content
  ).map((d) => ({
    field: d.field,
    value: d.value,
    source_page: d.source_page,
    source_snippet: d.source_snippet,
  }));

  const diagnoses: ReviewDiagnosisRow[] = extractDiagnosesFromText(content).map(
    (d) => ({
      condition: d.condition,
      polarity: d.polarity,
      source_page: d.source_page,
      source_snippet: d.source_snippet,
    })
  );

  return {
    success: true,
    statusCode: 200,
    preview: {
      record_title: recordTitle,
      record_type: recordType,
      record_date: recordDate,
      content,
      observations,
      medications,
      allergies,
      demographics,
      diagnoses,
    },
  };
}

/**
 * Step 2 of Record Intake: Save the record and ONLY the staff-confirmed
 * (edited, kept, or manually added) structured rows.
 * Marks the record as requiring explicit patient consent before any doctor can see it.
 * Audit-logs creation with SHA-256 content hash (never raw patient text).
 */
export function confirmAndSaveIntakeRecord(params: {
  actor: Pick<AuthenticatedUser, "user_id" | "role" | "hospital_id">;
  patientId: number;
  recordTitle: string;
  recordType: string;
  recordDate: string;
  content: string;
  observations: Partial<ReviewObservationRow>[];
  medications: Partial<ReviewMedicationRow>[];
  allergies: Partial<ReviewAllergyRow>[];
  demographics: Partial<ReviewDemographicRow>[];
  diagnoses: Partial<ReviewDiagnosisRow>[];
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  record?: MedicalRecord;
  counts?: {
    observations: number;
    medications: number;
    allergies: number;
    demographics: number;
    diagnoses: number;
  };
} {
  const access = verifyStaffPatientHospitalAccess(
    params.actor,
    params.patientId
  );
  if (!access.allowed) {
    return {
      success: false,
      statusCode: access.statusCode,
      error: access.error,
    };
  }

  const meta = validateIntakeMetadata(params);
  if (!meta.valid || !meta.normalized) {
    return {
      success: false,
      statusCode: 400,
      error: meta.error,
    };
  }

  const { recordTitle, recordType, recordDate, content } = meta.normalized;
  const now = utcNowIso();
  const recordId = store.nextIds.record++;

  const record: MedicalRecord = {
    record_id: recordId,
    patient_id: params.patientId,
    hospital_id: params.actor.hospital_id!,
    uploaded_by: params.actor.user_id,
    record_title: recordTitle,
    record_type: recordType,
    file_name: "clinical_intake.txt",
    file_path: "",
    record_date: recordDate,
    uploaded_at: now,
    updated_at: now,
    extracted_text: content,
    staff_confirmed: true,
    requires_explicit_consent: true,
    is_withdrawn: false,
    withdrawn_at: null,
    withdrawn_by: null,
    withdrawn_reason: null,
  };

  store.medicalRecords.push(record);

  let savedObs = 0;
  for (const obs of params.observations ?? []) {
    const rawName = String(obs.name ?? "").trim();
    const numericVal = Number(obs.value);
    if (!rawName || !Number.isFinite(numericVal)) {
      continue;
    }
    const normalizedName = normalizeObservationName(rawName);
    const unit = obs.unit ? String(obs.unit).trim() || null : null;
    const obsDateRaw = obs.observed_date
      ? String(obs.observed_date).trim()
      : recordDate;
    const obsDate = isValidPastOrTodayIsoDate(obsDateRaw)
      ? obsDateRaw
      : recordDate;
    const refLow =
      obs.reference_low !== null &&
      obs.reference_low !== undefined &&
      String(obs.reference_low).trim() !== "" &&
      Number.isFinite(Number(obs.reference_low))
        ? Number(obs.reference_low)
        : null;
    const refHigh =
      obs.reference_high !== null &&
      obs.reference_high !== undefined &&
      String(obs.reference_high).trim() !== "" &&
      Number.isFinite(Number(obs.reference_high))
        ? Number(obs.reference_high)
        : null;
    const snippet =
      String(obs.source_snippet ?? "").trim() ||
      `${normalizedName}: ${numericVal}${unit ? " " + unit : ""}`;

    const row: Observation = {
      observation_id: store.nextIds.observation++,
      record_id: recordId,
      patient_id: params.patientId,
      name: normalizedName,
      value: numericVal,
      unit,
      reference_low: refLow,
      reference_high: refHigh,
      observed_date: obsDate,
      source_page: obs.source_page ?? 1,
      source_snippet: snippet.slice(0, 260),
      extracted_at: now,
      staff_confirmed: true,
    };
    store.observations.push(row);
    savedObs += 1;
  }

  let savedMeds = 0;
  for (const med of params.medications ?? []) {
    const rawDrug = String(med.drug_name ?? "").trim();
    if (!rawDrug) {
      continue;
    }
    const normalizedDrug =
      normalizeDrugName(rawDrug) ?? rawDrug.toLowerCase();
    const doseVal =
      med.dose_value !== null &&
      med.dose_value !== undefined &&
      String(med.dose_value).trim() !== "" &&
      Number.isFinite(Number(med.dose_value))
        ? Number(med.dose_value)
        : null;
    const doseUnit = med.dose_unit
      ? String(med.dose_unit).trim() || null
      : null;
    const frequency = med.frequency
      ? String(med.frequency).trim() || null
      : null;
    const statusRaw = String(med.status ?? "active")
      .trim()
      .toLowerCase();
    const status: MedicationStatus =
      statusRaw === "stopped" || statusRaw === "unknown"
        ? statusRaw
        : "active";
    const snippet =
      String(med.source_snippet ?? "").trim() ||
      `Medication: ${normalizedDrug}`;

    const row: Medication = {
      medication_id: store.nextIds.medication++,
      record_id: recordId,
      patient_id: params.patientId,
      drug_name: normalizedDrug,
      dose_value: doseVal,
      dose_unit: doseUnit,
      frequency,
      status,
      document_date: recordDate,
      source_page: med.source_page ?? 1,
      source_snippet: snippet.slice(0, 260),
      extracted_at: now,
      staff_confirmed: true,
    };
    store.medications.push(row);
    savedMeds += 1;
  }

  let savedAllergies = 0;
  for (const alg of params.allergies ?? []) {
    const rawSub = String(alg.substance ?? "").trim();
    if (!rawSub) {
      continue;
    }
    const isNkda =
      Boolean(alg.is_nkda) ||
      rawSub.toLowerCase() === "no_known_drug_allergies" ||
      rawSub.toLowerCase() === "nkda";
    const substance = isNkda
      ? "no_known_drug_allergies"
      : normalizeAllergySubstance(rawSub);
    const reaction =
      !isNkda && alg.reaction ? String(alg.reaction).trim() || null : null;
    const snippet =
      String(alg.source_snippet ?? "").trim() ||
      (isNkda ? "No known drug allergies" : `Allergy: ${substance}`);

    const row: Allergy = {
      allergy_id: store.nextIds.allergy++,
      record_id: recordId,
      patient_id: params.patientId,
      substance,
      is_nkda: isNkda,
      reaction,
      document_date: recordDate,
      source_page: alg.source_page ?? 1,
      source_snippet: snippet.slice(0, 260),
      extracted_at: now,
      staff_confirmed: true,
    };
    store.allergies.push(row);
    savedAllergies += 1;
  }

  let savedDemos = 0;
  for (const demo of params.demographics ?? []) {
    const fieldRaw = String(demo.field ?? "")
      .trim()
      .toLowerCase();
    const val = String(demo.value ?? "").trim();
    if (
      (fieldRaw !== "dob" &&
        fieldRaw !== "sex" &&
        fieldRaw !== "blood_group") ||
      !val
    ) {
      continue;
    }
    const snippet =
      String(demo.source_snippet ?? "").trim() || `${fieldRaw}: ${val}`;

    const row: DemographicFact = {
      demographic_id: store.nextIds.demographic++,
      record_id: recordId,
      patient_id: params.patientId,
      field: fieldRaw as DemographicField,
      value: val,
      document_date: recordDate,
      source_page: demo.source_page ?? 1,
      source_snippet: snippet.slice(0, 260),
      extracted_at: now,
      staff_confirmed: true,
    };
    store.demographics.push(row);
    savedDemos += 1;
  }

  let savedDiags = 0;
  for (const diag of params.diagnoses ?? []) {
    const cond = String(diag.condition ?? "")
      .trim()
      .toLowerCase();
    const polRaw = String(diag.polarity ?? "present")
      .trim()
      .toLowerCase();
    if (!cond) {
      continue;
    }
    const polarity: DiagnosisPolarity =
      polRaw === "absent" ? "absent" : "present";
    const snippet =
      String(diag.source_snippet ?? "").trim() ||
      `${cond} (${polarity})`;

    const row: DiagnosisFact = {
      diagnosis_id: store.nextIds.diagnosis++,
      record_id: recordId,
      patient_id: params.patientId,
      condition: cond,
      polarity,
      document_date: recordDate,
      source_page: diag.source_page ?? 1,
      source_snippet: snippet.slice(0, 260),
      extracted_at: now,
      staff_confirmed: true,
    };
    store.diagnoses.push(row);
    savedDiags += 1;
  }

  const contentHash = crypto
    .createHash("sha256")
    .update(content, "utf8")
    .digest("hex");

  writeAuditLog({
    actorUserId: params.actor.user_id,
    actorHospitalId: params.actor.hospital_id,
    patientId: params.patientId,
    recordId,
    action: "record_intake_created",
    accessResult: "allowed",
    reason: `Record intake confirmed (record_id=${recordId}, hospital_id=${params.actor.hospital_id}, content_sha256=${contentHash}, obs=${savedObs}, meds=${savedMeds}, allergies=${savedAllergies}, demo=${savedDemos}, diag=${savedDiags}).`,
  });

  return {
    success: true,
    statusCode: 201,
    record,
    counts: {
      observations: savedObs,
      medications: savedMeds,
      allergies: savedAllergies,
      demographics: savedDemos,
      diagnoses: savedDiags,
    },
  };
}

/**
 * Part B #10: Staff who uploaded a record can mark it "Withdrawn" with a reason (soft delete).
 * Withdrawn records are excluded by getAuthorizedRecords for everyone and are shown to the patient as withdrawn.
 */
export function withdrawMedicalRecord(params: {
  actor: Pick<AuthenticatedUser, "user_id" | "role" | "hospital_id">;
  recordId: number;
  reason: string;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  record?: MedicalRecord;
} {
  const { actor } = params;
  if (
    !actor ||
    (actor.role !== "doctor" && actor.role !== "admin") ||
    !actor.hospital_id
  ) {
    return {
      success: false,
      statusCode: 403,
      error: "Only hospital staff can withdraw a medical record.",
    };
  }

  const record = store.medicalRecords.find(
    (r) => r.record_id === params.recordId
  );
  if (!record) {
    return {
      success: false,
      statusCode: 404,
      error: "Medical record not found.",
    };
  }

  if (
    record.hospital_id !== actor.hospital_id ||
    record.uploaded_by !== actor.user_id
  ) {
    writeAuditLog({
      actorUserId: actor.user_id,
      actorHospitalId: actor.hospital_id,
      patientId: null,
      recordId: record.record_id,
      action: "record_withdrawal_denied",
      accessResult: "denied",
      reason: `Staff user_id=${actor.user_id} attempted to withdraw record_id=${record.record_id} uploaded by user_id=${record.uploaded_by}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error:
        "Access denied: only the staff member who uploaded this record in your hospital can mark it as withdrawn.",
    };
  }

  if (record.is_withdrawn) {
    return {
      success: false,
      statusCode: 400,
      error: "This medical record has already been marked as withdrawn.",
    };
  }

  const cleanedReason = (params.reason ?? "").trim();
  if (!cleanedReason || cleanedReason.length < 3 || cleanedReason.length > 300) {
    return {
      success: false,
      statusCode: 400,
      error:
        "A withdrawal reason (3 to 300 characters) is required to withdraw a record.",
    };
  }

  const now = utcNowIso();
  record.is_withdrawn = true;
  record.withdrawn_at = now;
  record.withdrawn_by = actor.user_id;
  record.withdrawn_reason = cleanedReason;
  record.updated_at = now;

  writeAuditLog({
    actorUserId: actor.user_id,
    actorHospitalId: actor.hospital_id,
    patientId: record.patient_id,
    recordId: record.record_id,
    action: "record_withdrawn",
    accessResult: "allowed",
    reason: `Record ${record.record_id} marked withdrawn by uploader (user_id=${actor.user_id}).`,
  });

  return {
    success: true,
    statusCode: 200,
    record,
  };
}
