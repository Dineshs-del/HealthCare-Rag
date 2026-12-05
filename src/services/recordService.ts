import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConsentPermission, MedicalRecord, store } from "../store.js";
import { checkRecordAccess, writeAuditLog } from "./consentService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = path.resolve(__dirname, "..", "..");
export const UPLOAD_DIR = path.resolve(BASE_DIR, "uploads");

export interface AuthorizedRecordView {
  record_id: number;
  patient_id: number;
  hospital_id: number;
  record_title: string;
  record_type: string;
  record_date: string | null;
  uploaded_at: string;
  updated_at: string;
  extracted_text: string;
  patient_name: string;
  hospital_name: string;
  is_cross_hospital: boolean;
}

export interface AuthorizedRecordResult {
  success: boolean;
  allowed: boolean;
  notFound: boolean;
  message: string;
  reason?: string;
  record?: AuthorizedRecordView;
}

/**
 * Resolve a stored relative file path and enforce strict confinement inside uploads/.
 * Returns null if the path escapes UPLOAD_DIR or does not exist as a file.
 */
export function resolveConfinedUploadPath(filePath: string): string | null {
  if (!filePath || typeof filePath !== "string") {
    return null;
  }
  const resolved = path.resolve(BASE_DIR, filePath);
  if (!resolved.startsWith(UPLOAD_DIR + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return null;
  }
  return resolved;
}

/**
 * Retrieve a record strictly owned by the logged-in patient (includes withdrawn status so patient can see it).
 */
export function getPatientOwnedRecord(
  patientId: number,
  recordId: number
): (MedicalRecord & {
  hospital_name: string;
  has_pdf_file: boolean;
  uploaded_by_name: string;
}) | null {
  const record = store.medicalRecords.find(
    (r) => r.record_id === recordId && r.patient_id === patientId
  );
  if (!record) {
    return null;
  }
  const hospital = store.hospitals.find(
    (h) => h.hospital_id === record.hospital_id
  );
  const uploader = store.users.find((u) => u.user_id === record.uploaded_by);
  return {
    ...record,
    hospital_name: hospital ? hospital.hospital_name : "Unknown",
    has_pdf_file: resolveConfinedUploadPath(record.file_path) !== null,
    uploaded_by_name: uploader ? uploader.full_name : "Hospital Staff",
  };
}

/**
 * SINGLE ENTRY POINT for doctor/analysis retrieval of a patient's records.
 *
 * Every candidate record is evaluated live through checkRecordAccess()
 * (handling active/scheduled/expired/revoked consents, withdrawn exclusions,
 * and logging every allowed and denied access attempt). Unauthorized or
 * withdrawn records are never returned, counted, or surfaced to callers.
 */
export function getAuthorizedRecords(
  doctorUserId: number,
  patientId: number,
  requiredPermission: ConsentPermission = "view",
  action = "record_retrieval"
): AuthorizedRecordView[] {
  const doctor = store.users.find((u) => u.user_id === doctorUserId);
  if (!doctor || doctor.role !== "doctor" || doctor.is_active !== 1) {
    if (doctor) {
      writeAuditLog({
        actorUserId: doctorUserId,
        actorHospitalId: doctor.hospital_id,
        patientId: null,
        recordId: null,
        action,
        accessResult: "denied",
        reason: "Doctor account is inactive or invalid.",
      });
    }
    return [];
  }

  const candidateRecords = store.medicalRecords.filter(
    (r) => r.patient_id === patientId && !r.is_withdrawn
  );

  if (candidateRecords.length === 0) {
    const patientExists = store.patients.some(
      (p) => p.patient_id === patientId
    );
    writeAuditLog({
      actorUserId: doctorUserId,
      actorHospitalId: doctor.hospital_id,
      patientId: patientExists ? patientId : null,
      recordId: null,
      action,
      accessResult: "denied",
      reason: patientExists
        ? "No medical records available for this patient."
        : `Patient ${patientId} not found.`,
    });
    return [];
  }

  const authorized: AuthorizedRecordView[] = [];

  for (const record of candidateRecords) {
    const access = checkRecordAccess(
      doctorUserId,
      record.record_id,
      requiredPermission,
      action
    );
    if (!access.allowed) {
      continue;
    }

    const patient = store.patients.find(
      (p) => p.patient_id === record.patient_id
    );
    const hospital = store.hospitals.find(
      (h) => h.hospital_id === record.hospital_id
    );

    authorized.push({
      record_id: record.record_id,
      patient_id: record.patient_id,
      hospital_id: record.hospital_id,
      record_title: record.record_title,
      record_type: record.record_type,
      record_date: record.record_date,
      uploaded_at: record.uploaded_at,
      updated_at: record.updated_at,
      extracted_text: record.extracted_text,
      patient_name: patient ? patient.full_name : "Unknown",
      hospital_name: hospital ? hospital.hospital_name : "Unknown",
      is_cross_hospital: doctor.hospital_id !== record.hospital_id,
    });
  }

  // Return newest first by document date, falling back to upload date and record ID.
  authorized.sort(
    (a, b) =>
      (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
      b.uploaded_at.localeCompare(a.uploaded_at) ||
      b.record_id - a.record_id
  );

  return authorized;
}

/**
 * Single-record authorized retrieval gated through checkRecordAccess().
 */
export function getAuthorizedRecord(
  doctorUserId: number,
  recordId: number,
  requiredPermission: ConsentPermission = "view",
  action = "record_access"
): AuthorizedRecordResult {
  const accessResult = checkRecordAccess(
    doctorUserId,
    recordId,
    requiredPermission,
    action
  );

  if (!accessResult.allowed) {
    return {
      success: false,
      allowed: false,
      notFound: accessResult.notFound,
      message: accessResult.notFound
        ? "Medical record not found."
        : "Access denied.",
      reason: accessResult.reason,
    };
  }

  const record = store.medicalRecords.find((r) => r.record_id === recordId);
  if (!record || record.is_withdrawn) {
    return {
      success: false,
      allowed: false,
      notFound: true,
      message: "Record metadata not found.",
    };
  }

  if (!record.extracted_text.trim()) {
    return {
      success: false,
      allowed: true,
      notFound: false,
      message: "No readable text found in the PDF.",
    };
  }

  const doctor = store.users.find((u) => u.user_id === doctorUserId);
  const patient = store.patients.find((p) => p.patient_id === record.patient_id);
  const hospital = store.hospitals.find(
    (h) => h.hospital_id === record.hospital_id
  );

  return {
    success: true,
    allowed: true,
    notFound: false,
    message: "Medical record retrieved successfully.",
    record: {
      record_id: record.record_id,
      patient_id: record.patient_id,
      hospital_id: record.hospital_id,
      record_title: record.record_title,
      record_type: record.record_type,
      record_date: record.record_date,
      uploaded_at: record.uploaded_at,
      updated_at: record.updated_at,
      extracted_text: record.extracted_text,
      patient_name: patient ? patient.full_name : "Unknown",
      hospital_name: hospital ? hospital.hospital_name : "Unknown",
      is_cross_hospital: Boolean(doctor && doctor.hospital_id !== record.hospital_id),
    },
  };
}
