import {
  AccessResult,
  ConsentPermission,
  store,
  utcNowIso,
} from "../store.js";

export const VALID_PERMISSIONS: readonly ConsentPermission[] = [
  "view",
  "view_and_analyze",
];

export function parseTime(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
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
  validUntil?: string | null;
}): { success: true; consent_id: number; message: string } {
  const permission = params.permission ?? "view";
  if (!VALID_PERMISSIONS.includes(permission)) {
    throw new Error("Permission must be 'view' or 'view_and_analyze'.");
  }

  let expiry: Date | null = null;
  if (params.validUntil) {
    expiry = parseTime(params.validUntil);
    if (!expiry || expiry.getTime() <= Date.now()) {
      throw new Error("Consent expiry must be in the future.");
    }
  }

  const link = store.patientUserLinks.find(
    (l) => l.patient_id === params.patientId && l.user_id === params.patientUserId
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
    (r) => r.record_id === params.recordId && r.patient_id === params.patientId
  );
  if (!record) {
    throw new Error(
      "The requested medical record does not belong to this patient."
    );
  }

  const now = utcNowIso();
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
    granted_at: now,
    valid_from: now,
    valid_until: expiry ? expiry.toISOString() : null,
  });

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: patientUser.hospital_id,
    patientId: params.patientId,
    recordId: params.recordId,
    action: "consent_granted",
    accessResult: "allowed",
    reason: `Consent granted to doctor user ${params.doctorUserId}`,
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
  requiredPermission: ConsentPermission = "view"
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
      action: "record_access",
      accessResult: "denied",
      reason: `Medical record ${recordId} not found.`,
    });

    return {
      allowed: false,
      notFound: true,
      reason: "Medical record not found.",
    };
  }

  let allowed = false;
  let reason = "No active patient consent exists.";

  if (doctor.role !== "doctor" || doctor.is_active !== 1) {
    reason = "Doctor account is inactive or invalid.";
  } else if (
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
    action: "record_access",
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
    (l) => l.patient_id === params.patientId && l.user_id === params.patientUserId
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
    (c) => c.consent_id === params.consentId && c.patient_id === params.patientId
  );
  if (!consent) {
    throw new Error("Consent not found for this patient.");
  }

  if (consent.status !== "active") {
    throw new Error("This consent is already revoked or expired.");
  }

  consent.status = "revoked";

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
