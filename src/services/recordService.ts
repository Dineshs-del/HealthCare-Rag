import { ConsentPermission, store } from "../store.js";
import { checkRecordAccess } from "./consentService.js";

export interface AuthorizedRecordResult {
  success: boolean;
  allowed: boolean;
  notFound: boolean;
  message: string;
  reason?: string;
  record?: {
    record_id: number;
    patient_id: number;
    hospital_id: number;
    record_title: string;
    record_type: string;
    record_date: string | null;
    extracted_text: string;
    patient_name?: string;
    hospital_name?: string;
  };
}

export function getAuthorizedRecord(
  doctorUserId: number,
  recordId: number,
  requiredPermission: ConsentPermission = "view"
): AuthorizedRecordResult {
  const accessResult = checkRecordAccess(
    doctorUserId,
    recordId,
    requiredPermission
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
  if (!record) {
    return {
      success: false,
      allowed: true,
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
      extracted_text: record.extracted_text,
    },
  };
}
