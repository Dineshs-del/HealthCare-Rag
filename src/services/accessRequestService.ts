import crypto from "node:crypto";
import {
  AccessRequest,
  AccessRequestStatus,
  ConsentPermission,
  store,
} from "../store.js";
import {
  computeConsentStatus,
  grantRecordConsent,
  parseTime,
  VALID_PERMISSIONS,
  writeAuditLog,
} from "./consentService.js";
import { createGroupConsentGrant } from "./recordGroupService.js";

export const ALLOWED_DURATION_PRESETS = [7, 30, 90, 180, 365] as const;
export const MIN_REQUEST_DURATION_DAYS = 1;
export const MAX_REQUEST_DURATION_DAYS = 365;
export const REQUEST_EXPIRY_DAYS = 7;
export const DENIAL_COOLDOWN_HOURS = 24;
export const DAILY_DOCTOR_REQUEST_LIMIT = 10;
export const MIN_PURPOSE_LENGTH = 10;
export const MAX_PURPOSE_LENGTH = 500;
export const MAX_RESPONSE_NOTE_LENGTH = 300;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function sanitizePlainText(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

export function formatPermissionPlainEnglish(permission: ConsentPermission): string {
  if (permission === "view_and_analyze") {
    return "View & Analyze (read the records and also allow AI analysis)";
  }
  return "View Only (read the records; AI analysis not permitted)";
}

/**
 * Single helper to compute lazy expiry on read without requiring a background job.
 * Any pending request past expiresAt is treated and shown as "expired".
 */
export function getEffectiveRequestStatus(
  request: Pick<AccessRequest, "status" | "expiresAt">,
  now: Date = new Date()
): AccessRequestStatus {
  if (request.status === "pending") {
    const expires = parseTime(request.expiresAt);
    if (expires && now.getTime() >= expires.getTime()) {
      return "expired";
    }
  }
  return request.status;
}

/**
 * Materializes lazy expiry into the stored request when viewed or acted upon,
 * and records an "access_request_expired" audit entry once per expired request.
 */
export function materializeRequestStatusOnView(
  request: AccessRequest,
  now: Date = new Date()
): AccessRequestStatus {
  const effective = getEffectiveRequestStatus(request, now);
  if (request.status === "pending" && effective === "expired") {
    request.status = "expired";
    if (!request.expiredLogged) {
      request.expiredLogged = true;
      writeAuditLog({
        actorUserId: request.doctorId,
        actorHospitalId: request.hospitalId,
        patientId: request.patientId,
        recordId: null,
        action: "access_request_expired",
        accessResult: "denied",
        reason: `Access request #${request.id} expired on view without patient response (doctor_id=${request.doctorId}, hospital_id=${request.hospitalId}, permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}).`,
      });
    }
  }
  return effective;
}

/**
 * Checks whether the doctor already holds active consent for this patient
 * covering the requested permission level.
 */
export function doesDoctorHaveConsentCoveringPermission(
  doctorUserId: number,
  patientId: number,
  requestedPermission: ConsentPermission,
  now: Date = new Date()
): boolean {
  for (const c of store.patientConsents) {
    if (
      c.patient_id !== patientId ||
      c.granted_to_user_id !== doctorUserId
    ) {
      continue;
    }
    if (c.record_id !== null) {
      const rec = store.medicalRecords.find((r) => r.record_id === c.record_id);
      if (!rec || rec.is_withdrawn) {
        continue;
      }
    }
    const status = computeConsentStatus(c, now);
    if (status !== "Active") {
      continue;
    }
    if (requestedPermission === "view") {
      return true;
    }
    if (
      requestedPermission === "view_and_analyze" &&
      c.permission === "view_and_analyze"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns whether the doctor has any Active or Scheduled consent for the patient,
 * plus the active consent window and highest permission when active consent exists.
 */
export function getDoctorConsentWindowForPatient(
  doctorUserId: number,
  patientId: number,
  now: Date = new Date()
): {
  hasActiveOrScheduled: boolean;
  hasActive: boolean;
  highestActivePermission: ConsentPermission | null;
  earliestValidFrom: string | null;
  latestValidUntil: string | null;
} {
  let hasActiveOrScheduled = false;
  let hasActive = false;
  let highestActivePermission: ConsentPermission | null = null;
  let earliestValidFrom: string | null = null;
  let latestValidUntil: string | null = null;

  for (const c of store.patientConsents) {
    if (
      c.patient_id !== patientId ||
      c.granted_to_user_id !== doctorUserId
    ) {
      continue;
    }
    if (c.record_id !== null) {
      const rec = store.medicalRecords.find((r) => r.record_id === c.record_id);
      if (!rec || rec.is_withdrawn) {
        continue;
      }
    }
    const status = computeConsentStatus(c, now);
    if (status === "Active" || status === "Scheduled") {
      hasActiveOrScheduled = true;
    }
    if (status === "Active") {
      hasActive = true;
      if (
        c.permission === "view_and_analyze" ||
        highestActivePermission === null
      ) {
        highestActivePermission = c.permission;
      }
      if (!earliestValidFrom || c.valid_from < earliestValidFrom) {
        earliestValidFrom = c.valid_from;
      }
      if (
        c.valid_until &&
        (!latestValidUntil || c.valid_until > latestValidUntil)
      ) {
        latestValidUntil = c.valid_until;
      }
    }
  }

  return {
    hasActiveOrScheduled,
    hasActive,
    highestActivePermission,
    earliestValidFrom,
    latestValidUntil,
  };
}

export function getDoctorPendingRequestForPatient(
  doctorUserId: number,
  patientId: number,
  now: Date = new Date()
): AccessRequest | null {
  for (const req of store.accessRequests) {
    if (req.doctorId === doctorUserId && req.patientId === patientId) {
      const status = materializeRequestStatusOnView(req, now);
      if (status === "pending") {
        return req;
      }
    }
  }
  return null;
}

export function countPatientPendingRequests(
  patientId: number,
  now: Date = new Date()
): number {
  let count = 0;
  for (const req of store.accessRequests) {
    if (req.patientId !== patientId) {
      continue;
    }
    const status = materializeRequestStatusOnView(req, now);
    if (status !== "pending") {
      continue;
    }
    const doctor = store.users.find(
      (u) =>
        u.user_id === req.doctorId &&
        u.role === "doctor" &&
        u.is_active === 1
    );
    if (!doctor) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Doctor creates an access request for a patient in their own hospital.
 */
export function createAccessRequest(params: {
  doctorUserId: number;
  patientId: number;
  requestedPermission: string;
  requestedDurationDays: number;
  purpose: string;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  request?: AccessRequest;
} {
  const now = params.now ?? new Date();

  const doctor = store.users.find(
    (u) =>
      u.user_id === params.doctorUserId &&
      u.role === "doctor" &&
      u.is_active === 1 &&
      u.hospital_id !== null
  );
  if (!doctor || doctor.hospital_id === null) {
    return {
      success: false,
      statusCode: 403,
      error: "Only an active hospital doctor can create an access request.",
    };
  }

  const patientId = Number(params.patientId);
  const inDoctorHospital =
    Number.isInteger(patientId) &&
    patientId > 0 &&
    store.patientHospitals.some(
      (ph) =>
        ph.patient_id === patientId && ph.hospital_id === doctor.hospital_id
    ) &&
    store.patients.some((p) => p.patient_id === patientId);

  // Zero-leak: return an identical error whether the patient belongs to another
  // hospital or does not exist at all.
  if (!inDoctorHospital) {
    writeAuditLog({
      actorUserId: doctor.user_id,
      actorHospitalId: doctor.hospital_id,
      patientId: null,
      recordId: null,
      action: "access_request_rejected",
      accessResult: "denied",
      reason: `Doctor (doctor_id=${doctor.user_id}, hospital_id=${doctor.hospital_id}) attempted access request for patient not registered in hospital.`,
    });
    return {
      success: false,
      statusCode: 404,
      error: "Patient is not registered in your hospital directory.",
    };
  }

  const permissionRaw = String(params.requestedPermission ?? "").trim() as ConsentPermission;
  if (!VALID_PERMISSIONS.includes(permissionRaw)) {
    return {
      success: false,
      statusCode: 400,
      error: "Permission level must be 'view' or 'view_and_analyze'.",
    };
  }

  const durationDays = Number(params.requestedDurationDays);
  if (
    !Number.isInteger(durationDays) ||
    durationDays < MIN_REQUEST_DURATION_DAYS ||
    durationDays > MAX_REQUEST_DURATION_DAYS
  ) {
    return {
      success: false,
      statusCode: 400,
      error: `Requested duration must be between ${MIN_REQUEST_DURATION_DAYS} and ${MAX_REQUEST_DURATION_DAYS} days.`,
    };
  }

  const purpose = sanitizePlainText(String(params.purpose ?? ""));
  if (
    purpose.length < MIN_PURPOSE_LENGTH ||
    purpose.length > MAX_PURPOSE_LENGTH
  ) {
    return {
      success: false,
      statusCode: 400,
      error: `Purpose is required and must be between ${MIN_PURPOSE_LENGTH} and ${MAX_PURPOSE_LENGTH} characters of plain text.`,
    };
  }

  // Rule: If the doctor already has active consent covering the requested permission, block with a clear message.
  if (
    doesDoctorHaveConsentCoveringPermission(
      doctor.user_id,
      patientId,
      permissionRaw,
      now
    )
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "You already have active patient consent covering this permission level.",
    };
  }

  // Materialize lazy expiry on existing requests for this doctor
  for (const r of store.accessRequests) {
    if (r.doctorId === doctor.user_id) {
      materializeRequestStatusOnView(r, now);
    }
  }

  // Rule: Max 1 pending request per doctor and patient pair.
  const existingPending = store.accessRequests.find(
    (r) =>
      r.doctorId === doctor.user_id &&
      r.patientId === patientId &&
      getEffectiveRequestStatus(r, now) === "pending"
  );
  if (existingPending) {
    return {
      success: false,
      statusCode: 409,
      error:
        "You already have a pending access request for this patient. Please wait for the patient to respond.",
    };
  }

  // Rule: After a denial, a 24-hour cooldown before the same doctor can ask for the same patient again.
  const recentDenial = store.accessRequests.find((r) => {
    if (
      r.doctorId !== doctor.user_id ||
      r.patientId !== patientId ||
      r.status !== "denied" ||
      !r.respondedAt
    ) {
      return false;
    }
    const respondedTime = parseTime(r.respondedAt);
    if (!respondedTime) {
      return false;
    }
    return (
      now.getTime() - respondedTime.getTime() <
      DENIAL_COOLDOWN_HOURS * MS_PER_HOUR
    );
  });
  if (recentDenial) {
    return {
      success: false,
      statusCode: 429,
      error:
        "A previous access request for this patient was denied within the last 24 hours. Please wait 24 hours before submitting a new request.",
    };
  }

  // Rule: Max 10 requests per doctor per day across all patients.
  const requestsInLast24Hours = store.accessRequests.filter((r) => {
    if (r.doctorId !== doctor.user_id) {
      return false;
    }
    const createdTime = parseTime(r.createdAt);
    if (!createdTime) {
      return false;
    }
    return now.getTime() - createdTime.getTime() < MS_PER_DAY;
  }).length;

  if (requestsInLast24Hours >= DAILY_DOCTOR_REQUEST_LIMIT) {
    return {
      success: false,
      statusCode: 429,
      error: `Daily request limit reached: you may submit at most ${DAILY_DOCTOR_REQUEST_LIMIT} access requests per day.`,
    };
  }

  const createdAt = now.toISOString();
  const expiresAt = new Date(
    now.getTime() + REQUEST_EXPIRY_DAYS * MS_PER_DAY
  ).toISOString();

  const newRequest: AccessRequest = {
    id: store.nextIds.accessRequest++,
    doctorId: doctor.user_id,
    patientId,
    hospitalId: doctor.hospital_id,
    requestedPermission: permissionRaw,
    requestedDurationDays: durationDays,
    purpose,
    status: "pending",
    createdAt,
    expiresAt,
    respondedAt: null,
    responseNote: null,
    resultingConsentIds: [],
  };

  store.accessRequests.push(newRequest);

  // Audit log: store IDs, hospital, permission, duration, and purpose hash/length ONLY (never purpose text).
  writeAuditLog({
    actorUserId: doctor.user_id,
    actorHospitalId: doctor.hospital_id,
    patientId,
    recordId: null,
    action: "access_request_created",
    accessResult: "allowed",
    reason: `Access request #${newRequest.id} received from doctor_id=${doctor.user_id} (hospital_id=${doctor.hospital_id}) for permission=${permissionRaw}, duration_days=${durationDays} (purpose_len=${purpose.length}, purpose_sha256=${sha256Short(purpose)}).`,
  });

  return {
    success: true,
    statusCode: 201,
    request: newRequest,
  };
}

/**
 * Doctor cancels their own pending access request.
 */
export function cancelAccessRequest(params: {
  doctorUserId: number;
  requestId: number;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const now = params.now ?? new Date();
  const request = store.accessRequests.find((r) => r.id === params.requestId);
  if (!request) {
    return {
      success: false,
      statusCode: 404,
      error: "Access request not found.",
    };
  }

  if (request.doctorId !== params.doctorUserId) {
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only cancel your own access requests.",
    };
  }

  const effective = materializeRequestStatusOnView(request, now);
  if (effective === "expired") {
    return {
      success: false,
      statusCode: 400,
      error: "This access request has already expired.",
    };
  }
  if (effective !== "pending") {
    return {
      success: false,
      statusCode: 400,
      error: `Only pending requests can be cancelled (current status: ${effective}).`,
    };
  }

  request.status = "cancelled";
  request.respondedAt = now.toISOString();

  writeAuditLog({
    actorUserId: params.doctorUserId,
    actorHospitalId: request.hospitalId,
    patientId: request.patientId,
    recordId: null,
    action: "access_request_cancelled",
    accessResult: "allowed",
    reason: `Access request #${request.id} cancelled by doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}, permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}).`,
  });

  return {
    success: true,
    statusCode: 200,
  };
}

/**
 * Patient approves an access request addressed to them.
 * Calls the existing grantRecordConsent() for each selected record.
 */
export function approveAccessRequest(params: {
  patientUserId: number;
  patientId: number;
  requestId: number;
  selectedRecordIds: number[];
  grantedPermission: string;
  grantedDurationDays?: number | null;
  grantedValidUntil?: string | null;
  responseNote?: string | null;
  groupId?: number | null;
  selectionLabel?: string | null;
  selectionMode?: "manual" | "group" | "filter";
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  consentIds?: number[];
  groupGrantId?: number | null;
  skippedCount?: number;
} {
  const now = params.now ?? new Date();
  const request = store.accessRequests.find((r) => r.id === params.requestId);
  if (!request) {
    return {
      success: false,
      statusCode: 404,
      error: "Access request not found.",
    };
  }

  // Strict IDOR protection
  if (request.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: null,
      patientId: params.patientId,
      recordId: null,
      action: "access_request_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient review attempt on request #${request.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: this access request is not addressed to your account.",
    };
  }

  const effective = materializeRequestStatusOnView(request, now);
  if (effective === "expired") {
    return {
      success: false,
      statusCode: 400,
      error: "This access request has expired and can no longer be approved.",
    };
  }
  if (effective !== "pending") {
    return {
      success: false,
      statusCode: 400,
      error: `This access request has already been ${effective} and cannot be processed again.`,
    };
  }

  // Deactivated doctor check: treat their pending requests as cancelled when answered
  const doctor = store.users.find(
    (u) =>
      u.user_id === request.doctorId &&
      u.role === "doctor" &&
      u.is_active === 1
  );
  if (!doctor) {
    request.status = "cancelled";
    request.respondedAt = now.toISOString();
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: request.hospitalId,
      patientId: request.patientId,
      recordId: null,
      action: "access_request_cancelled",
      accessResult: "denied",
      reason: `Access request #${request.id} treated as cancelled because doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}) is inactive (permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}).`,
    });
    return {
      success: false,
      statusCode: 400,
      error:
        "This request has been cancelled because the requesting doctor account is no longer active.",
    };
  }

  const grantedPerm = String(params.grantedPermission ?? "").trim() as ConsentPermission;
  if (!VALID_PERMISSIONS.includes(grantedPerm)) {
    return {
      success: false,
      statusCode: 400,
      error: "Please select a valid permission level ('view' or 'view_and_analyze').",
    };
  }

  // Permission may be LOWER than requested, never higher
  if (
    request.requestedPermission === "view" &&
    grantedPerm === "view_and_analyze"
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Approval cannot grant a higher permission level than the doctor requested.",
    };
  }

  const maxAllowedDurationMs = request.requestedDurationDays * MS_PER_DAY;
  let chosenValidUntil: Date;
  let grantedDaysForAudit = request.requestedDurationDays;

  if (
    params.grantedDurationDays !== undefined &&
    params.grantedDurationDays !== null
  ) {
    const dur = Number(params.grantedDurationDays);
    if (!Number.isInteger(dur) || dur < 1) {
      return {
        success: false,
        statusCode: 400,
        error: "Chosen duration must be at least 1 day.",
      };
    }
    if (dur > request.requestedDurationDays) {
      return {
        success: false,
        statusCode: 400,
        error: `Approval cannot grant a duration longer than the requested ${request.requestedDurationDays} days.`,
      };
    }
    chosenValidUntil = new Date(now.getTime() + dur * MS_PER_DAY);
    grantedDaysForAudit = dur;
  } else if (
    params.grantedValidUntil !== undefined &&
    params.grantedValidUntil !== null &&
    String(params.grantedValidUntil).trim() !== ""
  ) {
    const rawUntil = String(params.grantedValidUntil).trim();
    const hasTz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(rawUntil);
    const parsedUntil = parseTime(hasTz ? rawUntil : `${rawUntil}Z`);
    if (!parsedUntil) {
      return {
        success: false,
        statusCode: 400,
        error: "Please provide a valid end date and time.",
      };
    }
    if (parsedUntil.getTime() <= now.getTime()) {
      return {
        success: false,
        statusCode: 400,
        error: "Consent end date must be in the future.",
      };
    }
    // End date may be SHORTER than requested, never longer (allow 60s clock-render tolerance for exact default value)
    if (parsedUntil.getTime() - now.getTime() > maxAllowedDurationMs + 60_000) {
      return {
        success: false,
        statusCode: 400,
        error: `Approval end date cannot exceed the requested duration of ${request.requestedDurationDays} days.`,
      };
    }
    // Clamp to exact maxAllowedDurationMs if within the 60s form render window
    if (parsedUntil.getTime() - now.getTime() > maxAllowedDurationMs) {
      chosenValidUntil = new Date(now.getTime() + maxAllowedDurationMs);
    } else {
      chosenValidUntil = parsedUntil;
    }
    grantedDaysForAudit = Math.max(
      1,
      Math.round((chosenValidUntil.getTime() - now.getTime()) / MS_PER_DAY)
    );
  } else {
    chosenValidUntil = new Date(now.getTime() + maxAllowedDurationMs);
  }

  const rawNote = sanitizePlainText(String(params.responseNote ?? ""));
  if (rawNote.length > MAX_RESPONSE_NOTE_LENGTH) {
    return {
      success: false,
      statusCode: 400,
      error: `Optional note cannot exceed ${MAX_RESPONSE_NOTE_LENGTH} characters.`,
    };
  }
  const responseNote = rawNote.length > 0 ? rawNote : null;

  const uniqueRecordIds = Array.from(
    new Set(
      (params.selectedRecordIds ?? [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  );

  if (uniqueRecordIds.length === 0) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Please select at least one medical record to share before approving this request.",
    };
  }

  for (const recordId of uniqueRecordIds) {
    const owned = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === params.patientId
    );
    if (!owned) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      return {
        success: false,
        statusCode: existsForAnother ? 403 : 400,
        error: existsForAnother
          ? "Access denied: you can only share your own medical records."
          : "One or more selected medical records could not be found.",
      };
    }
    if (owned.is_withdrawn) {
      return {
        success: false,
        statusCode: 400,
        error: "Cannot grant consent on a withdrawn medical record.",
      };
    }
  }

  const validFromIso = now.toISOString();
  const validUntilIso = chosenValidUntil.toISOString();
  let resultingConsentIds: number[] = [];
  let createdGroupGrantId: number | null = null;
  let skippedCount = 0;

  if (
    params.selectionMode === "group" ||
    params.selectionMode === "filter" ||
    (params.groupId !== undefined && params.groupId !== null)
  ) {
    const bulkResult = createGroupConsentGrant({
      patientUserId: params.patientUserId,
      patientId: params.patientId,
      doctorUserId: request.doctorId,
      recordIds: uniqueRecordIds,
      permission: grantedPerm,
      validFrom: validFromIso,
      validUntil: validUntilIso,
      groupId: params.groupId ?? null,
      selectionLabel: params.selectionLabel ?? null,
      selectionMode: params.selectionMode === "group" ? "group" : "filter",
      now,
    });
    if (!bulkResult.success) {
      return {
        success: false,
        statusCode: bulkResult.statusCode,
        error: bulkResult.error ?? "Unable to create group consent.",
      };
    }
    resultingConsentIds = [...bulkResult.createdConsentIds];
    createdGroupGrantId = bulkResult.groupGrant ? bulkResult.groupGrant.id : null;
    skippedCount = bulkResult.skippedRecordIds.length;
    if (resultingConsentIds.length === 0 && skippedCount > 0) {
      // Collect existing active consent IDs covering those already-shared records so request links remain clear
      for (const recordId of uniqueRecordIds) {
        const existing = store.patientConsents.find(
          (c) =>
            c.patient_id === params.patientId &&
            c.record_id === recordId &&
            c.granted_to_user_id === request.doctorId &&
            computeConsentStatus(c, now) === "Active"
        );
        if (existing) {
          resultingConsentIds.push(existing.consent_id);
        }
      }
    }
  } else {
    try {
      for (const recordId of uniqueRecordIds) {
        const res = grantRecordConsent({
          patientUserId: params.patientUserId,
          patientId: params.patientId,
          recordId,
          doctorUserId: request.doctorId,
          permission: grantedPerm,
          validFrom: validFromIso,
          validUntil: validUntilIso,
        });
        resultingConsentIds.push(res.consent_id);
      }
    } catch (err) {
      return {
        success: false,
        statusCode: 400,
        error: err instanceof Error ? err.message : "Unable to create consent.",
      };
    }
  }

  request.status = "approved";
  request.respondedAt = validFromIso;
  request.responseNote = responseNote;
  request.resultingConsentIds = resultingConsentIds;

  const noteMeta = responseNote
    ? `note_len=${responseNote.length}, note_sha256=${sha256Short(responseNote)}`
    : "note_len=0";

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: request.hospitalId,
    patientId: request.patientId,
    recordId: null,
    action: "access_request_approved",
    accessResult: "allowed",
    reason: `Access request #${request.id} approved by patient for doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}, permission=${grantedPerm}, duration_days=${grantedDaysForAudit}, record_ids=[${uniqueRecordIds.join(",")}], consent_ids=[${resultingConsentIds.join(",")}], group_grant_id=${createdGroupGrantId ?? "none"}, ${noteMeta}).`,
  });

  return {
    success: true,
    statusCode: 200,
    consentIds: resultingConsentIds,
    groupGrantId: createdGroupGrantId,
    skippedCount,
  };
}

/**
 * Patient denies an access request addressed to them.
 * Creates zero consents and starts a 24-hour cooldown for that doctor-patient pair.
 */
export function denyAccessRequest(params: {
  patientUserId: number;
  patientId: number;
  requestId: number;
  responseNote?: string | null;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const now = params.now ?? new Date();
  const request = store.accessRequests.find((r) => r.id === params.requestId);
  if (!request) {
    return {
      success: false,
      statusCode: 404,
      error: "Access request not found.",
    };
  }

  // Strict IDOR protection
  if (request.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: null,
      patientId: params.patientId,
      recordId: null,
      action: "access_request_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient denial attempt on request #${request.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: this access request is not addressed to your account.",
    };
  }

  const effective = materializeRequestStatusOnView(request, now);
  if (effective === "expired") {
    return {
      success: false,
      statusCode: 400,
      error: "This access request has expired and can no longer be answered.",
    };
  }
  if (effective !== "pending") {
    return {
      success: false,
      statusCode: 400,
      error: `This access request has already been ${effective} and cannot be processed again.`,
    };
  }

  // Deactivated doctor check: treat their pending requests as cancelled when answered
  const doctor = store.users.find(
    (u) =>
      u.user_id === request.doctorId &&
      u.role === "doctor" &&
      u.is_active === 1
  );
  if (!doctor) {
    request.status = "cancelled";
    request.respondedAt = now.toISOString();
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: request.hospitalId,
      patientId: request.patientId,
      recordId: null,
      action: "access_request_cancelled",
      accessResult: "denied",
      reason: `Access request #${request.id} treated as cancelled because doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}) is inactive (permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}).`,
    });
    return {
      success: false,
      statusCode: 400,
      error:
        "This request has been cancelled because the requesting doctor account is no longer active.",
    };
  }

  const rawNote = sanitizePlainText(String(params.responseNote ?? ""));
  if (rawNote.length > MAX_RESPONSE_NOTE_LENGTH) {
    return {
      success: false,
      statusCode: 400,
      error: `Optional note cannot exceed ${MAX_RESPONSE_NOTE_LENGTH} characters.`,
    };
  }
  const responseNote = rawNote.length > 0 ? rawNote : null;

  request.status = "denied";
  request.respondedAt = now.toISOString();
  request.responseNote = responseNote;
  request.resultingConsentIds = [];

  const noteMeta = responseNote
    ? `note_len=${responseNote.length}, note_sha256=${sha256Short(responseNote)}`
    : "note_len=0";

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: request.hospitalId,
    patientId: request.patientId,
    recordId: null,
    action: "access_request_denied",
    accessResult: "denied",
    reason: `Access request #${request.id} denied by patient for doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}, permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}, ${noteMeta}).`,
  });

  return {
    success: true,
    statusCode: 200,
  };
}

export interface DoctorRequestListItem {
  id: number;
  patient_id: number;
  patient_name: string;
  requested_permission: ConsentPermission;
  requested_permission_label: string;
  requested_duration_days: number;
  status: AccessRequestStatus;
  status_label: string;
  created_at: string;
  expires_at: string;
  responded_at: string | null;
  response_note: string | null;
  can_cancel: boolean;
}

export function listDoctorAccessRequests(
  doctorUserId: number,
  now: Date = new Date()
): DoctorRequestListItem[] {
  const items: DoctorRequestListItem[] = [];
  for (const r of store.accessRequests) {
    if (r.doctorId !== doctorUserId) {
      continue;
    }
    const status = materializeRequestStatusOnView(r, now);
    const patient = store.patients.find((p) => p.patient_id === r.patientId);
    const statusLabel =
      status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();

    items.push({
      id: r.id,
      patient_id: r.patientId,
      patient_name: patient ? patient.full_name : `Patient #${r.patientId}`,
      requested_permission: r.requestedPermission,
      requested_permission_label: formatPermissionPlainEnglish(
        r.requestedPermission
      ),
      requested_duration_days: r.requestedDurationDays,
      status,
      status_label: statusLabel,
      created_at: r.createdAt,
      expires_at: r.expiresAt,
      responded_at: r.respondedAt,
      response_note: r.responseNote,
      can_cancel: status === "pending",
    });
  }

  items.sort(
    (a, b) =>
      b.created_at.localeCompare(a.created_at) || b.id - a.id
  );
  return items;
}

export interface PatientRequestListItem {
  id: number;
  doctor_id: number;
  doctor_name: string;
  doctor_specialty: string;
  hospital_name: string;
  requested_permission: ConsentPermission;
  requested_permission_label: string;
  requested_duration_days: number;
  purpose: string;
  status: AccessRequestStatus;
  status_label: string;
  created_at: string;
  expires_at: string;
  responded_at: string | null;
  response_note: string | null;
  resulting_consent_ids: number[];
}

export function listPatientAccessRequests(
  patientId: number,
  now: Date = new Date()
): {
  pending: PatientRequestListItem[];
  history: PatientRequestListItem[];
} {
  const pending: PatientRequestListItem[] = [];
  const history: PatientRequestListItem[] = [];

  for (const r of store.accessRequests) {
    if (r.patientId !== patientId) {
      continue;
    }
    let status = materializeRequestStatusOnView(r, now);
    const doctor = store.users.find((u) => u.user_id === r.doctorId);

    // If a pending request's doctor was deactivated, mark as cancelled on view
    if (status === "pending" && (!doctor || doctor.is_active !== 1)) {
      r.status = "cancelled";
      r.respondedAt = now.toISOString();
      status = "cancelled";
      writeAuditLog({
        actorUserId: r.doctorId,
        actorHospitalId: r.hospitalId,
        patientId: r.patientId,
        recordId: null,
        action: "access_request_cancelled",
        accessResult: "denied",
        reason: `Access request #${r.id} cancelled because doctor_id=${r.doctorId} (hospital_id=${r.hospitalId}) is inactive (permission=${r.requestedPermission}, duration_days=${r.requestedDurationDays}).`,
      });
    }

    const hospital = store.hospitals.find(
      (h) => h.hospital_id === r.hospitalId
    );
    const statusLabel =
      status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();

    const item: PatientRequestListItem = {
      id: r.id,
      doctor_id: r.doctorId,
      doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
      doctor_specialty: doctor?.specialty || "General Practice",
      hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
      requested_permission: r.requestedPermission,
      requested_permission_label: formatPermissionPlainEnglish(
        r.requestedPermission
      ),
      requested_duration_days: r.requestedDurationDays,
      purpose: r.purpose,
      status,
      status_label: statusLabel,
      created_at: r.createdAt,
      expires_at: r.expiresAt,
      responded_at: r.respondedAt,
      response_note: r.responseNote,
      resulting_consent_ids: [...r.resultingConsentIds],
    };

    if (status === "pending") {
      pending.push(item);
    } else {
      history.push(item);
    }
  }

  pending.sort(
    (a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id
  );
  history.sort(
    (a, b) =>
      (b.responded_at ?? b.created_at).localeCompare(
        a.responded_at ?? a.created_at
      ) || b.id - a.id
  );

  return { pending, history };
}

function extractField(reason: string | null | undefined, key: string): string | null {
  if (!reason) return null;
  const re = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`);
  const m = re.exec(reason);
  return m ? m[1] : null;
}

function resolveDoctorNameFromReason(reason: string | null | undefined): string {
  const idRaw = extractField(reason, "doctor_id");
  const id = idRaw ? Number(idRaw) : NaN;
  if (Number.isInteger(id) && id > 0) {
    const doc = store.users.find((u) => u.user_id === id);
    if (doc) return doc.full_name;
  }
  return "your selected doctor";
}

/**
 * Formats an audit log action and reason into plain English for the Patient Access Log.
 */
export function describeAuditActionInPlainEnglish(
  action: string,
  actorName: string,
  hospitalName: string,
  recordTitle: string,
  accessResult: string,
  reason?: string | null
): string {
  switch (action) {
    case "access_request_created":
      return `Access request received from ${actorName} (${hospitalName}). Waiting for your review.`;
    case "access_request_approved":
      return `You approved an access request and granted consent for selected records.`;
    case "access_request_denied":
      return `You denied an access request. No access was granted.`;
    case "access_request_cancelled":
      return `Access request from ${actorName} (${hospitalName}) was cancelled.`;
    case "access_request_expired":
      return `Access request from ${actorName} (${hospitalName}) expired after 7 days without response.`;
    case "consent_granted":
      return `You granted consent on "${recordTitle}".`;
    case "consent_revoked":
      return `You revoked consent on "${recordTitle}".`;
    case "group_grant_created": {
      const doctorName = resolveDoctorNameFromReason(reason);
      const count = extractField(reason, "count") ?? "selected";
      const validUntilRaw = extractField(reason, "valid_until");
      const validUntilLabel = validUntilRaw
        ? validUntilRaw.slice(0, 16).replace("T", " ") + " UTC"
        : "expiry";
      return `You shared ${count} record${count === "1" ? "" : "s"} with ${doctorName} until ${validUntilLabel}.`;
    }
    case "group_grant_updated": {
      const doctorName = resolveDoctorNameFromReason(reason);
      const added = extractField(reason, "added") ?? "0";
      const removed = extractField(reason, "removed") ?? "0";
      return `You updated shared records for ${doctorName} (added ${added}, removed ${removed}).`;
    }
    case "group_grant_revoked": {
      const doctorName = resolveDoctorNameFromReason(reason);
      const count = extractField(reason, "revoked_count") ?? "selected";
      return `You revoked bulk access for ${doctorName} (${count} record${count === "1" ? "" : "s"} immediately blocked).`;
    }
    case "record_group_created": {
      const count = extractField(reason, "record_count") ?? "0";
      const gid = extractField(reason, "record_group_id");
      return `You created record group ${gid ? `#${gid} ` : ""}with ${count} record${count === "1" ? "" : "s"}.`;
    }
    case "record_group_updated": {
      const count = extractField(reason, "record_count") ?? "0";
      const gid = extractField(reason, "record_group_id");
      return `You updated record group ${gid ? `#${gid} ` : ""}(now ${count} record${count === "1" ? "" : "s"}; existing consents unchanged).`;
    }
    case "record_group_deleted": {
      const gid = extractField(reason, "record_group_id");
      return `You deleted record group ${gid ? `#${gid}` : ""}. Existing doctor consents were not changed.`;
    }
    case "record_view":
    case "record_access":
      return accessResult === "allowed"
        ? `${actorName} (${hospitalName}) viewed record "${recordTitle}".`
        : `${actorName} (${hospitalName}) was denied access to record "${recordTitle}".`;
    case "patient_overview":
      return accessResult === "allowed"
        ? `${actorName} (${hospitalName}) viewed your patient overview.`
        : `${actorName} (${hospitalName}) opened your patient overview (no records authorised).`;
    case "timeline_view":
      return `${actorName} (${hospitalName}) viewed your longitudinal clinical timeline.`;
    case "flags_viewed":
      return `${actorName} (${hospitalName}) reviewed clinical discrepancy flags across your authorised records.`;
    case "ai_summary_generated":
      return `${actorName} (${hospitalName}) generated a de-identified AI clinical summary from your authorised records.`;
    case "login_new_device":
      return `New device sign-in to your patient account${reason ? `: ${reason}` : "."}`;
    case "login_succeeded":
      return `Successful sign-in to your patient account${reason ? `: ${reason}` : "."}`;
    case "login_failed":
      return `Failed sign-in attempt on your account was blocked${reason ? `: ${reason}` : "."}`;
    case "login_rate_limited":
      return `Repeated failed sign-in attempts triggered a temporary security lockout on your account.`;
    case "login_password_verified_pending_2fa":
      return `Password verified; waiting for second-factor (2FA) confirmation.`;
    case "totp_enrolled":
      return `You enabled two-factor authentication (TOTP) on your account.`;
    case "totp_verified":
      return `Two-factor authentication code verified.`;
    case "totp_verification_failed":
      return `A failed two-factor authentication code attempt was blocked.`;
    case "totp_replay_rejected":
      return `A replayed two-factor authentication code was rejected.`;
    case "totp_rate_limited":
      return `Repeated failed two-factor attempts triggered a 15-minute 2FA lockout.`;
    case "totp_disabled":
      return `You disabled two-factor authentication on your account.`;
    case "recovery_code_used":
      return `A one-time recovery code was used to verify your account.`;
    case "step_up_required":
      return `Step-up re-verification was requested before a sensitive account or consent action.`;
    case "step_up_verified":
      return `You completed step-up verification for a sensitive action.`;
    case "step_up_failed":
      return `A step-up verification attempt failed.`;
    case "password_changed":
      return `You changed your account password and signed out other sessions.`;
    case "password_reset_by_admin":
      return `A hospital administrator issued a temporary password for your account.`;
    case "password_reset_via_recovery_code":
      return `You reset your account password using a one-time recovery code.`;
    default:
      return `${actorName} (${hospitalName}) performed action "${action}" (${accessResult}).`;
  }
}
