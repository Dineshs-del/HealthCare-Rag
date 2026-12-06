import {
  AccessResult,
  ComputedConsentStatus,
  ConsentPermission,
  PatientConsent,
  store,
  utcNowIso,
} from "../store.js";

export const VALID_PERMISSIONS: readonly ConsentPermission[] = [
  "view",
  "view_and_analyze",
];

export const MAX_CONSENT_VALIDITY_DAYS = 365;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseTime(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function computeConsentStatus(
  consent: Pick<PatientConsent, "status" | "valid_from" | "valid_until">,
  now: Date = new Date()
): ComputedConsentStatus {
  if (consent.status === "revoked") {
    return "Revoked";
  }
  if (consent.status === "expired") {
    return "Expired";
  }

  const start = parseTime(consent.valid_from);
  const expiry = parseTime(consent.valid_until);

  if (expiry && now.getTime() >= expiry.getTime()) {
    return "Expired";
  }

  if (start && now.getTime() < start.getTime()) {
    return "Scheduled";
  }

  return "Active";
}

export function isConsentCurrentlyValid(
  validFrom: string | null | undefined,
  validUntil: string | null | undefined,
  now: Date = new Date()
): boolean {
  const start = parseTime(validFrom);
  const expiry = parseTime(validUntil);

  if (start && now.getTime() < start.getTime()) {
    return false;
  }

  if (expiry && now.getTime() >= expiry.getTime()) {
    return false;
  }

  return true;
}

export function writeAuditLog(params: {
  actorUserId: number;
  actorHospitalId: number | null;
  patientId: number | null;
  recordId: number | null;
  action: string;
  accessResult: AccessResult;
  reason: string;
}): void {
  store.auditLogs.push({
    audit_id: store.nextIds.audit++,
    actor_user_id: params.actorUserId,
    actor_hospital_id: params.actorHospitalId,
    patient_id: params.patientId,
    record_id: params.recordId,
    action: params.action,
    access_result: params.accessResult,
    reason: params.reason,
    accessed_at: utcNowIso(),
  });
}

export function grantRecordConsent(params: {
  patientUserId: number;
  patientId: number;
  recordId: number;
  doctorUserId: number;
  permission?: ConsentPermission;
  validFrom?: string | null;
  validUntil?: string | null;
  groupGrantId?: number | null;
}): { success: true; consent_id: number; message: string } {
  const permission = params.permission ?? "view";
  if (!VALID_PERMISSIONS.includes(permission)) {
    throw new Error("Permission must be 'view' or 'view_and_analyze'.");
  }

  const now = new Date();
  let start = now;
  if (params.validFrom) {
    const parsedStart = parseTime(params.validFrom);
    if (!parsedStart) {
      throw new Error("Invalid valid_from date/time.");
    }
    start = parsedStart;
  }

  let expiry: Date | null = null;
  if (
    params.validUntil !== undefined &&
    params.validUntil !== null &&
    params.validUntil !== ""
  ) {
    const parsedExpiry = parseTime(params.validUntil);
    if (!parsedExpiry) {
      throw new Error("Invalid valid_until date/time.");
    }
    if (parsedExpiry.getTime() <= now.getTime()) {
      throw new Error("Consent expiry must be in the future.");
    }
    if (parsedExpiry.getTime() <= start.getTime()) {
      throw new Error("Valid until must be after valid from.");
    }
    if (
      parsedExpiry.getTime() - start.getTime() >
      MAX_CONSENT_VALIDITY_DAYS * MS_PER_DAY
    ) {
      throw new Error(
        `Consent validity period cannot exceed ${MAX_CONSENT_VALIDITY_DAYS} days.`
      );
    }
    expiry = parsedExpiry;
  }

  const link = store.patientUserLinks.find(
    (l) =>
      l.patient_id === params.patientId && l.user_id === params.patientUserId
  );
  const patientUser = link
    ? store.users.find(
        (u) =>
          u.user_id === params.patientUserId &&
          u.role === "patient" &&
          u.is_active === 1
      )
    : undefined;

  if (!link || !patientUser) {
    throw new Error("This login account is not authorized for this patient.");
  }

  const doctor = store.users.find(
    (u) =>
      u.user_id === params.doctorUserId &&
      u.role === "doctor" &&
      u.is_active === 1
  );
  if (!doctor) {
    throw new Error("Active doctor account not found.");
  }

  const record = store.medicalRecords.find(
    (r) =>
      r.record_id === params.recordId && r.patient_id === params.patientId
  );
  if (!record) {
    throw new Error(
      "The requested medical record does not belong to this patient."
    );
  }

  if (record.is_withdrawn) {
    throw new Error("Cannot grant consent on a withdrawn medical record.");
  }

  const grantedAt = utcNowIso();

  // If an active or scheduled consent already exists for this patient, record, and doctor,
  // update its permission and validity window in place so re-granting never fails.
  const existingConsent = store.patientConsents.find((c) => {
    if (
      c.patient_id !== params.patientId ||
      c.record_id !== params.recordId ||
      c.granted_to_user_id !== params.doctorUserId
    ) {
      return false;
    }
    const status = computeConsentStatus(c, now);
    return status === "Active" || status === "Scheduled";
  });

  if (existingConsent) {
    existingConsent.permission = permission;
    existingConsent.status = "active";
    existingConsent.granted_by_user_id = params.patientUserId;
    existingConsent.granted_at = grantedAt;
    existingConsent.valid_from = start.toISOString();
    existingConsent.valid_until = expiry ? expiry.toISOString() : null;
    existingConsent.revoked_at = null;
    if (params.groupGrantId !== undefined) {
      existingConsent.groupGrantId = params.groupGrantId;
    }

    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: patientUser.hospital_id,
      patientId: params.patientId,
      recordId: params.recordId,
      action: "consent_granted",
      accessResult: "allowed",
      reason: `Consent (${permission}) updated for ${doctor.full_name}`,
    });

    return {
      success: true,
      consent_id: existingConsent.consent_id,
      message: "Medical record access granted successfully.",
    };
  }

  const consentId = store.nextIds.consent++;

  store.patientConsents.push({
    consent_id: consentId,
    patient_id: params.patientId,
    granted_to_hospital_id: null,
    granted_to_user_id: params.doctorUserId,
    record_id: params.recordId,
    record_type: null,
    permission,
    status: "active",
    granted_by_user_id: params.patientUserId,
    granted_at: grantedAt,
    valid_from: start.toISOString(),
    valid_until: expiry ? expiry.toISOString() : null,
    revoked_at: null,
    groupGrantId: params.groupGrantId ?? null,
  });

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: patientUser.hospital_id,
    patientId: params.patientId,
    recordId: params.recordId,
    action: "consent_granted",
    accessResult: "allowed",
    reason: `Consent (${permission}) granted to ${doctor.full_name}`,
  });

  return {
    success: true,
    consent_id: consentId,
    message: "Medical record access granted successfully.",
  };
}

export function checkRecordAccess(
  doctorUserId: number,
  recordId: number,
  requiredPermission: ConsentPermission = "view",
  action = "record_access"
): { allowed: boolean; notFound: boolean; reason: string } {
  if (!VALID_PERMISSIONS.includes(requiredPermission)) {
    throw new Error("Invalid required permission.");
  }

  const doctor = store.users.find((u) => u.user_id === doctorUserId);
  if (!doctor) {
    return {
      allowed: false,
      notFound: false,
      reason: "Doctor account does not exist.",
    };
  }

  const record = store.medicalRecords.find((r) => r.record_id === recordId);
  if (!record) {
    writeAuditLog({
      actorUserId: doctorUserId,
      actorHospitalId: doctor.hospital_id,
      patientId: null,
      recordId: null,
      action,
      accessResult: "denied",
      reason: `Medical record ${recordId} not found.`,
    });

    return {
      allowed: false,
      notFound: true,
      reason: "Medical record not found.",
    };
  }

  if (record.is_withdrawn) {
    writeAuditLog({
      actorUserId: doctorUserId,
      actorHospitalId: doctor.hospital_id,
      patientId: record.patient_id,
      recordId: record.record_id,
      action,
      accessResult: "denied",
      reason: "Medical record has been withdrawn.",
    });

    return {
      allowed: false,
      notFound: false,
      reason: "Medical record has been withdrawn.",
    };
  }

  let allowed = false;
  let reason = "No active patient consent exists.";

  if (doctor.role !== "doctor" || doctor.is_active !== 1) {
    reason = "Doctor account is inactive or invalid.";
  } else if (
    !record.requires_explicit_consent &&
    doctor.hospital_id === record.hospital_id &&
    requiredPermission === "view"
  ) {
    allowed = true;
    reason = "Doctor belongs to the hospital owning this record.";
  } else {
    const consents = store.patientConsents
      .filter(
        (c) =>
          c.patient_id === record.patient_id &&
          c.record_id === recordId &&
          c.granted_to_user_id === doctorUserId &&
          c.status === "active"
      )
      .sort((a, b) => b.consent_id - a.consent_id);

    if (consents.length > 0) {
      const now = new Date();
      let sawInsufficientPermission = false;
      let sawNotYetValid = false;
      let sawExpired = false;

      for (const consent of consents) {
        const start = parseTime(consent.valid_from);
        const expiry = parseTime(consent.valid_until);

        if (expiry && now.getTime() >= expiry.getTime()) {
          consent.status = "expired";
          sawExpired = true;
          continue;
        }

        if (start && now.getTime() < start.getTime()) {
          sawNotYetValid = true;
          continue;
        }

        if (
          requiredPermission === "view_and_analyze" &&
          consent.permission !== "view_and_analyze"
        ) {
          sawInsufficientPermission = true;
          continue;
        }

        allowed = true;
        reason = "Valid patient consent found.";
      }

      if (!allowed) {
        if (sawInsufficientPermission) {
          reason = "Consent does not allow record analysis.";
        } else if (sawNotYetValid) {
          reason = "Consent is not valid yet.";
        } else if (sawExpired) {
          reason = "Patient consent has expired.";
        } else {
          reason = "No active patient consent exists.";
        }
      }
    }
  }

  writeAuditLog({
    actorUserId: doctorUserId,
    actorHospitalId: doctor.hospital_id,
    patientId: record.patient_id,
    recordId: record.record_id,
    action,
    accessResult: allowed ? "allowed" : "denied",
    reason,
  });

  return {
    allowed,
    notFound: false,
    reason,
  };
}

export function revokeConsent(params: {
  patientUserId: number;
  patientId: number;
  consentId: number;
}): { success: true; message: string } {
  const link = store.patientUserLinks.find(
    (l) =>
      l.patient_id === params.patientId && l.user_id === params.patientUserId
  );
  const patientUser = link
    ? store.users.find(
        (u) =>
          u.user_id === params.patientUserId &&
          u.role === "patient" &&
          u.is_active === 1
      )
    : undefined;

  if (!link || !patientUser) {
    throw new Error("This login account is not authorized for this patient.");
  }

  const consent = store.patientConsents.find(
    (c) =>
      c.consent_id === params.consentId && c.patient_id === params.patientId
  );
  if (!consent) {
    throw new Error("Consent not found for this patient.");
  }

  const currentStatus = computeConsentStatus(consent);
  if (currentStatus === "Expired") {
    consent.status = "expired";
    throw new Error("This consent has already expired.");
  }
  if (currentStatus !== "Active" && currentStatus !== "Scheduled") {
    throw new Error("This consent is already revoked or expired.");
  }

  consent.status = "revoked";
  consent.revoked_at = utcNowIso();

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: patientUser.hospital_id,
    patientId: params.patientId,
    recordId: consent.record_id,
    action: "consent_revoked",
    accessResult: "allowed",
    reason: `Consent ${params.consentId} revoked by patient.`,
  });

  return {
    success: true,
    message: "Patient consent revoked successfully.",
  };
}
