import {
  ConsentPermission,
  GroupGrant,
  GroupGrantDerivedStatus,
  PatientConsent,
  RecordGroup,
  store,
} from "../store.js";
import {
  computeConsentStatus,
  grantRecordConsent,
  MAX_CONSENT_VALIDITY_DAYS,
  parseTime,
  revokeConsent,
  VALID_PERMISSIONS,
  writeAuditLog,
} from "./consentService.js";

export const MIN_GROUP_NAME_LENGTH = 1;
export const MAX_GROUP_NAME_LENGTH = 60;
export const MAX_GROUP_DESCRIPTION_LENGTH = 200;
export const MAX_BULK_GRANT_RECORDS = 500;
export const MAX_GROUP_GRANTS_PER_HOUR = 30;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function sanitizePlainText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
}

export function permissionRank(permission: ConsentPermission): number {
  return permission === "view_and_analyze" ? 2 : 1;
}

function assertPatientUserAuthorized(
  patientUserId: number,
  patientId: number
): { ok: true; hospitalId: number | null } | { ok: false; error: string } {
  const link = store.patientUserLinks.find(
    (l) => l.patient_id === patientId && l.user_id === patientUserId
  );
  const patientUser = link
    ? store.users.find(
        (u) =>
          u.user_id === patientUserId &&
          u.role === "patient" &&
          u.is_active === 1
      )
    : undefined;

  if (!link || !patientUser) {
    return {
      ok: false,
      error: "This login account is not authorized for this patient.",
    };
  }
  return { ok: true, hospitalId: patientUser.hospital_id };
}

function deduplicatePositiveIds(ids: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function computeGroupGrantStatus(
  grant: GroupGrant,
  now: Date = new Date()
): GroupGrantDerivedStatus {
  const consents = grant.consentIds
    .map((id) => store.patientConsents.find((c) => c.consent_id === id))
    .filter((c): c is PatientConsent => Boolean(c));

  if (consents.length === 0) {
    if (grant.revokedAt) {
      return "Revoked";
    }
    const start = parseTime(grant.validFrom);
    const expiry = parseTime(grant.validUntil);
    if (expiry && now.getTime() >= expiry.getTime()) {
      return "Expired";
    }
    if (start && now.getTime() < start.getTime()) {
      return "Scheduled";
    }
    return "Active";
  }

  let activeCount = 0;
  let scheduledCount = 0;
  let revokedCount = 0;
  let expiredCount = 0;

  for (const c of consents) {
    const status = computeConsentStatus(c, now);
    if (status === "Active") activeCount += 1;
    else if (status === "Scheduled") scheduledCount += 1;
    else if (status === "Revoked") revokedCount += 1;
    else expiredCount += 1;
  }

  if (revokedCount === consents.length) {
    return "Revoked";
  }
  if (revokedCount > 0 && revokedCount < consents.length) {
    return "Partially revoked";
  }
  if (activeCount > 0) {
    return "Active";
  }
  if (scheduledCount > 0) {
    return "Scheduled";
  }
  if (expiredCount === consents.length) {
    return "Expired";
  }
  return "Expired";
}

export function createRecordGroup(params: {
  patientUserId: number;
  patientId: number;
  name: string;
  description?: string | null;
  recordIds?: number[];
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  group?: RecordGroup;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return { success: false, statusCode: 403, error: auth.error };
  }

  const cleanName = sanitizePlainText(String(params.name ?? ""));
  if (
    cleanName.length < MIN_GROUP_NAME_LENGTH ||
    cleanName.length > MAX_GROUP_NAME_LENGTH
  ) {
    return {
      success: false,
      statusCode: 400,
      error: `Group name is required and must be between ${MIN_GROUP_NAME_LENGTH} and ${MAX_GROUP_NAME_LENGTH} characters.`,
    };
  }

  const duplicateName = store.recordGroups.some(
    (g) =>
      g.patientId === params.patientId &&
      g.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (duplicateName) {
    return {
      success: false,
      statusCode: 409,
      error: `You already have a group named "${cleanName}". Please choose a unique name.`,
    };
  }

  const cleanDesc = sanitizePlainText(String(params.description ?? ""));
  if (cleanDesc.length > MAX_GROUP_DESCRIPTION_LENGTH) {
    return {
      success: false,
      statusCode: 400,
      error: `Description cannot exceed ${MAX_GROUP_DESCRIPTION_LENGTH} characters.`,
    };
  }

  const uniqueRecordIds = deduplicatePositiveIds(params.recordIds ?? []);
  for (const recordId of uniqueRecordIds) {
    const owned = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === params.patientId
    );
    if (!owned) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      if (existsForAnother) {
        writeAuditLog({
          actorUserId: params.patientUserId,
          actorHospitalId: auth.hospitalId,
          patientId: params.patientId,
          recordId: null,
          action: "record_group_idor_blocked",
          accessResult: "denied",
          reason: `Blocked cross-patient record assignment while creating record group.`,
        });
        return {
          success: false,
          statusCode: 403,
          error:
            "Access denied: you can only add your own medical records to a group.",
        };
      }
      return {
        success: false,
        statusCode: 400,
        error: "One or more selected medical records were not found.",
      };
    }
    if (owned.is_withdrawn) {
      return {
        success: false,
        statusCode: 400,
        error: "Withdrawn medical records cannot be added to a group.",
      };
    }
  }

  const nowIso = now.toISOString();
  const newGroup: RecordGroup = {
    id: store.nextIds.recordGroup++,
    patientId: params.patientId,
    name: cleanName,
    description: cleanDesc.length > 0 ? cleanDesc : null,
    recordIds: uniqueRecordIds,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  store.recordGroups.push(newGroup);

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "record_group_created",
    accessResult: "allowed",
    reason: `record_group_id=${newGroup.id} record_count=${newGroup.recordIds.length}`,
  });

  return {
    success: true,
    statusCode: 201,
    group: newGroup,
  };
}

export function renameRecordGroup(params: {
  patientUserId: number;
  patientId: number;
  groupId: number;
  name: string;
  description?: string | null;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  group?: RecordGroup;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return { success: false, statusCode: 403, error: auth.error };
  }

  const group = store.recordGroups.find((g) => g.id === params.groupId);
  if (!group) {
    return { success: false, statusCode: 404, error: "Record group not found." };
  }
  if (group.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: auth.hospitalId,
      patientId: params.patientId,
      recordId: null,
      action: "record_group_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient rename attempt on group_id=${group.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only modify your own record groups.",
    };
  }

  const cleanName = sanitizePlainText(String(params.name ?? ""));
  if (
    cleanName.length < MIN_GROUP_NAME_LENGTH ||
    cleanName.length > MAX_GROUP_NAME_LENGTH
  ) {
    return {
      success: false,
      statusCode: 400,
      error: `Group name is required and must be between ${MIN_GROUP_NAME_LENGTH} and ${MAX_GROUP_NAME_LENGTH} characters.`,
    };
  }

  const duplicateName = store.recordGroups.some(
    (g) =>
      g.id !== group.id &&
      g.patientId === params.patientId &&
      g.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (duplicateName) {
    return {
      success: false,
      statusCode: 409,
      error: `You already have another group named "${cleanName}".`,
    };
  }

  const cleanDesc =
    params.description !== undefined
      ? sanitizePlainText(String(params.description ?? ""))
      : group.description ?? "";
  if (cleanDesc.length > MAX_GROUP_DESCRIPTION_LENGTH) {
    return {
      success: false,
      statusCode: 400,
      error: `Description cannot exceed ${MAX_GROUP_DESCRIPTION_LENGTH} characters.`,
    };
  }

  group.name = cleanName;
  group.description = cleanDesc.length > 0 ? cleanDesc : null;
  group.updatedAt = now.toISOString();

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "record_group_updated",
    accessResult: "allowed",
    reason: `record_group_id=${group.id} record_count=${group.recordIds.length}`,
  });

  return {
    success: true,
    statusCode: 200,
    group,
  };
}

export function updateRecordGroupMembers(params: {
  patientUserId: number;
  patientId: number;
  groupId: number;
  recordIds: number[];
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  group?: RecordGroup;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return { success: false, statusCode: 403, error: auth.error };
  }

  const group = store.recordGroups.find((g) => g.id === params.groupId);
  if (!group) {
    return { success: false, statusCode: 404, error: "Record group not found." };
  }
  if (group.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: auth.hospitalId,
      patientId: params.patientId,
      recordId: null,
      action: "record_group_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient membership update on group_id=${group.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only modify your own record groups.",
    };
  }

  const uniqueRecordIds = deduplicatePositiveIds(params.recordIds);
  for (const recordId of uniqueRecordIds) {
    const owned = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === params.patientId
    );
    if (!owned) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      if (existsForAnother) {
        writeAuditLog({
          actorUserId: params.patientUserId,
          actorHospitalId: auth.hospitalId,
          patientId: params.patientId,
          recordId: null,
          action: "record_group_idor_blocked",
          accessResult: "denied",
          reason: `Blocked cross-patient record assignment on group_id=${group.id}.`,
        });
        return {
          success: false,
          statusCode: 403,
          error:
            "Access denied: you can only add your own medical records to a group.",
        };
      }
      return {
        success: false,
        statusCode: 400,
        error: "One or more selected medical records were not found.",
      };
    }
    if (owned.is_withdrawn) {
      return {
        success: false,
        statusCode: 400,
        error: "Withdrawn medical records cannot be added to a group.",
      };
    }
  }

  group.recordIds = uniqueRecordIds;
  group.updatedAt = now.toISOString();

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "record_group_updated",
    accessResult: "allowed",
    reason: `record_group_id=${group.id} record_count=${group.recordIds.length}`,
  });

  return {
    success: true,
    statusCode: 200,
    group,
  };
}

export function deleteRecordGroup(params: {
  patientUserId: number;
  patientId: number;
  groupId: number;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
} {
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return { success: false, statusCode: 403, error: auth.error };
  }

  const idx = store.recordGroups.findIndex((g) => g.id === params.groupId);
  if (idx === -1) {
    return { success: false, statusCode: 404, error: "Record group not found." };
  }
  const group = store.recordGroups[idx];
  if (group.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: auth.hospitalId,
      patientId: params.patientId,
      recordId: null,
      action: "record_group_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient delete attempt on group_id=${group.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only delete your own record groups.",
    };
  }

  // Deleting a group never revokes existing consents or group grants.
  store.recordGroups.splice(idx, 1);

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "record_group_deleted",
    accessResult: "allowed",
    reason: `record_group_id=${group.id} consents_changed=0`,
  });

  return {
    success: true,
    statusCode: 200,
  };
}

export function getActiveGroupRecordIds(
  patientId: number,
  group: RecordGroup
): number[] {
  const activeSet = new Set(
    store.medicalRecords
      .filter((r) => r.patient_id === patientId && !r.is_withdrawn)
      .map((r) => r.record_id)
  );
  return group.recordIds.filter((id) => activeSet.has(id));
}

export interface GroupGrantAdditionAlert {
  grant_id: number;
  doctor_id: number;
  doctor_name: string;
  status: GroupGrantDerivedStatus;
  added_record_ids: number[];
  added_count: number;
}

export function getActiveGrantsWithPendingGroupAdditions(
  patientId: number,
  groupId: number,
  now: Date = new Date()
): GroupGrantAdditionAlert[] {
  const group = store.recordGroups.find(
    (g) => g.id === groupId && g.patientId === patientId
  );
  if (!group) {
    return [];
  }
  const currentActiveGroupIds = getActiveGroupRecordIds(patientId, group);
  const alerts: GroupGrantAdditionAlert[] = [];

  for (const grant of store.groupGrants) {
    if (grant.patientId !== patientId || grant.groupId !== groupId) {
      continue;
    }
    const status = computeGroupGrantStatus(grant, now);
    if (status !== "Active" && status !== "Scheduled" && status !== "Partially revoked") {
      continue;
    }
    // Also make sure the grant isn't past validUntil
    const expiry = parseTime(grant.validUntil);
    if (expiry && now.getTime() >= expiry.getTime()) {
      continue;
    }
    const snapshotSet = new Set(grant.recordIdsSnapshot);
    const addedRecordIds = currentActiveGroupIds.filter(
      (id) => !snapshotSet.has(id)
    );
    if (addedRecordIds.length === 0) {
      continue;
    }
    const doctor = store.users.find((u) => u.user_id === grant.doctorId);
    alerts.push({
      grant_id: grant.id,
      doctor_id: grant.doctorId,
      doctor_name: doctor ? doctor.full_name : "Doctor",
      status,
      added_record_ids: addedRecordIds,
      added_count: addedRecordIds.length,
    });
  }

  return alerts;
}

export function filterPatientRecordsForBulk(params: {
  patientId: number;
  recordType?: string | null;
  hospitalId?: number | null;
  dateFrom?: string | null;
  dateTo?: string | null;
}): {
  recordIds: number[];
  selectionLabel: string;
} {
  const recordType = sanitizePlainText(String(params.recordType ?? ""));
  const hospitalId =
    params.hospitalId !== undefined &&
    params.hospitalId !== null &&
    Number(params.hospitalId) > 0
      ? Number(params.hospitalId)
      : null;
  const dateFrom = sanitizePlainText(String(params.dateFrom ?? ""));
  const dateTo = sanitizePlainText(String(params.dateTo ?? ""));

  const matched = store.medicalRecords.filter((r) => {
    if (r.patient_id !== params.patientId || r.is_withdrawn) {
      return false;
    }
    if (recordType && recordType !== "all" && r.record_type !== recordType) {
      return false;
    }
    if (hospitalId !== null && r.hospital_id !== hospitalId) {
      return false;
    }
    const effectiveDate = r.record_date || r.uploaded_at.slice(0, 10);
    if (dateFrom && effectiveDate < dateFrom) {
      return false;
    }
    if (dateTo && effectiveDate > dateTo) {
      return false;
    }
    return true;
  });

  const parts: string[] = [];
  if (recordType && recordType !== "all") {
    parts.push(recordType.replace(/_/g, " "));
  } else {
    parts.push("Filtered records");
  }
  if (hospitalId !== null) {
    const h = store.hospitals.find((x) => x.hospital_id === hospitalId);
    if (h) {
      parts.push(`at ${h.hospital_name}`);
    }
  }
  if (dateFrom && dateTo) {
    parts.push(`from ${dateFrom} to ${dateTo}`);
  } else if (dateFrom) {
    parts.push(`from ${dateFrom}`);
  } else if (dateTo) {
    parts.push(`until ${dateTo}`);
  }

  return {
    recordIds: matched.map((r) => r.record_id),
    selectionLabel: parts.join(" "),
  };
}

export function createGroupConsentGrant(params: {
  patientUserId: number;
  patientId: number;
  doctorUserId: number;
  recordIds: number[];
  permission: ConsentPermission;
  validFrom: string;
  validUntil: string;
  groupId?: number | null;
  selectionLabel?: string | null;
  selectionMode?: "single" | "group" | "filter" | "all";
  requireExplicitAllConfirm?: boolean;
  confirmAllRecords?: boolean;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  groupGrant?: GroupGrant | null;
  createdConsentIds: number[];
  skippedRecordIds: number[];
  message?: string;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return {
      success: false,
      statusCode: 403,
      error: auth.error,
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  // Rate limit: max 30 bulk/group grants per hour per patient
  const grantsLastHour = store.groupGrants.filter((g) => {
    if (g.patientId !== params.patientId) return false;
    const t = parseTime(g.createdAt);
    return t !== null && now.getTime() - t.getTime() < MS_PER_HOUR;
  }).length;
  if (grantsLastHour >= MAX_GROUP_GRANTS_PER_HOUR) {
    return {
      success: false,
      statusCode: 429,
      error: `Rate limit reached: you can create at most ${MAX_GROUP_GRANTS_PER_HOUR} group or bulk grants per hour.`,
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  if (!VALID_PERMISSIONS.includes(params.permission)) {
    return {
      success: false,
      statusCode: 400,
      error: "Permission must be 'view' or 'view_and_analyze'.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  if (
    params.selectionMode === "all" &&
    params.requireExplicitAllConfirm &&
    !params.confirmAllRecords
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Please confirm explicitly that you intend to share all of your currently existing records.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  const start = parseTime(params.validFrom);
  if (!start) {
    return {
      success: false,
      statusCode: 400,
      error: "Invalid valid_from date/time.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }
  const expiry = parseTime(params.validUntil);
  if (!expiry) {
    return {
      success: false,
      statusCode: 400,
      error: "Invalid valid_until date/time.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }
  if (expiry.getTime() <= now.getTime()) {
    return {
      success: false,
      statusCode: 400,
      error: "Consent expiry must be in the future.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }
  if (expiry.getTime() <= start.getTime()) {
    return {
      success: false,
      statusCode: 400,
      error: "Valid until must be after valid from.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }
  if (expiry.getTime() - start.getTime() > MAX_CONSENT_VALIDITY_DAYS * MS_PER_DAY) {
    return {
      success: false,
      statusCode: 400,
      error: `Consent validity period cannot exceed ${MAX_CONSENT_VALIDITY_DAYS} days.`,
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  const doctor = store.users.find(
    (u) =>
      u.user_id === params.doctorUserId &&
      u.role === "doctor" &&
      u.is_active === 1
  );
  if (!doctor) {
    return {
      success: false,
      statusCode: 400,
      error: "Active doctor account not found.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  let linkedGroup: RecordGroup | null = null;
  if (params.groupId !== undefined && params.groupId !== null) {
    const foundGroup = store.recordGroups.find((g) => g.id === params.groupId);
    if (!foundGroup) {
      return {
        success: false,
        statusCode: 404,
        error: "Selected record group was not found.",
        createdConsentIds: [],
        skippedRecordIds: [],
      };
    }
    if (foundGroup.patientId !== params.patientId) {
      writeAuditLog({
        actorUserId: params.patientUserId,
        actorHospitalId: auth.hospitalId,
        patientId: params.patientId,
        recordId: null,
        action: "record_group_idor_blocked",
        accessResult: "denied",
        reason: `Blocked cross-patient group grant attempt on group_id=${foundGroup.id}.`,
      });
      return {
        success: false,
        statusCode: 403,
        error: "Access denied: you can only grant access using your own record groups.",
        createdConsentIds: [],
        skippedRecordIds: [],
      };
    }
    linkedGroup = foundGroup;
  }

  const uniqueRecordIds = deduplicatePositiveIds(params.recordIds);
  if (uniqueRecordIds.length === 0) {
    return {
      success: false,
      statusCode: 400,
      error: "Please select at least one medical record to share.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }
  if (uniqueRecordIds.length > MAX_BULK_GRANT_RECORDS) {
    return {
      success: false,
      statusCode: 400,
      error: `Bulk consent is limited to at most ${MAX_BULK_GRANT_RECORDS} records per grant (received ${uniqueRecordIds.length}).`,
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  // All-or-nothing pre-validation: reject ENTIRE grant if any record fails ownership/withdrawn checks
  for (const recordId of uniqueRecordIds) {
    const owned = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === params.patientId
    );
    if (!owned) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      if (existsForAnother) {
        writeAuditLog({
          actorUserId: params.patientUserId,
          actorHospitalId: auth.hospitalId,
          patientId: params.patientId,
          recordId: null,
          action: "group_grant_idor_blocked",
          accessResult: "denied",
          reason: `Blocked cross-patient record_id=${recordId} in bulk grant.`,
        });
        return {
          success: false,
          statusCode: 403,
          error:
            "Access denied: one or more selected records belong to another patient. Zero consents were created.",
          createdConsentIds: [],
          skippedRecordIds: [],
        };
      }
      return {
        success: false,
        statusCode: 400,
        error: `Medical record #${recordId} could not be found. Zero consents were created.`,
        createdConsentIds: [],
        skippedRecordIds: [],
      };
    }

    if (owned.is_withdrawn) {
      return {
        success: false,
        statusCode: 400,
        error: `Cannot grant consent on withdrawn medical record "${owned.record_title}". Zero consents were created.`,
        createdConsentIds: [],
        skippedRecordIds: [],
      };
    }
  }

  // Partition into duplicate-skipped (already Active with equal or higher permission) vs records to grant
  const toGrantIds: number[] = [];
  const skippedRecordIds: number[] = [];
  const requestedRank = permissionRank(params.permission);

  for (const recordId of uniqueRecordIds) {
    const existingActiveEqualOrHigher = store.patientConsents.some(
      (c) =>
        c.patient_id === params.patientId &&
        c.record_id === recordId &&
        c.granted_to_user_id === params.doctorUserId &&
        computeConsentStatus(c, now) === "Active" &&
        permissionRank(c.permission) >= requestedRank
    );
    if (existingActiveEqualOrHigher) {
      skippedRecordIds.push(recordId);
    } else {
      toGrantIds.push(recordId);
    }
  }

  if (toGrantIds.length === 0) {
    const count = skippedRecordIds.length;
    return {
      success: true,
      statusCode: 200,
      groupGrant: null,
      createdConsentIds: [],
      skippedRecordIds,
      message: `${count} record${count === 1 ? " was" : "s were"} already shared with equal or higher active permission.`,
    };
  }

  const labelCandidate = sanitizePlainText(String(params.selectionLabel ?? ""));
  const resolvedLabel = labelCandidate
    ? labelCandidate.slice(0, 120)
    : linkedGroup
      ? `Group: ${linkedGroup.name}`
      : params.selectionMode === "all"
        ? `All existing records (${toGrantIds.length})`
        : `Selected records (${toGrantIds.length})`;

  const groupGrantId = store.nextIds.groupGrant++;
  const validFromIso = start.toISOString();
  const validUntilIso = expiry.toISOString();

  // Atomic all-or-nothing execution with rollback snapshot of patientConsents/auditLogs lengths
  const consentsLengthBefore = store.patientConsents.length;
  const auditLengthBefore = store.auditLogs.length;
  const consentNextIdBefore = store.nextIds.consent;
  const createdConsentIds: number[] = [];

  try {
    for (const recordId of toGrantIds) {
      const res = grantRecordConsent({
        patientUserId: params.patientUserId,
        patientId: params.patientId,
        recordId,
        doctorUserId: params.doctorUserId,
        permission: params.permission,
        validFrom: validFromIso,
        validUntil: validUntilIso,
        groupGrantId,
      });
      createdConsentIds.push(res.consent_id);
    }
  } catch (err) {
    store.patientConsents.length = consentsLengthBefore;
    store.auditLogs.length = auditLengthBefore;
    store.nextIds.consent = consentNextIdBefore;
    store.nextIds.groupGrant = groupGrantId;
    return {
      success: false,
      statusCode: 400,
      error:
        err instanceof Error
          ? `${err.message} Zero consents were created.`
          : "Bulk consent creation failed; zero consents were created.",
      createdConsentIds: [],
      skippedRecordIds: [],
    };
  }

  const groupGrant: GroupGrant = {
    id: groupGrantId,
    patientId: params.patientId,
    doctorId: params.doctorUserId,
    groupId: linkedGroup ? linkedGroup.id : null,
    selectionLabel: resolvedLabel,
    recordIdsSnapshot: [...toGrantIds],
    permission: params.permission,
    validFrom: validFromIso,
    validUntil: validUntilIso,
    consentIds: [...createdConsentIds],
    createdAt: now.toISOString(),
    revokedAt: null,
  };

  store.groupGrants.push(groupGrant);

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "group_grant_created",
    accessResult: "allowed",
    reason: `group_grant_id=${groupGrant.id} doctor_id=${params.doctorUserId} group_id=${groupGrant.groupId ?? "none"} count=${createdConsentIds.length} skipped=${skippedRecordIds.length} permission=${params.permission} valid_from=${validFromIso} valid_until=${validUntilIso}`,
  });

  const parts: string[] = [
    `Shared ${createdConsentIds.length} record${createdConsentIds.length === 1 ? "" : "s"} with ${doctor.full_name}.`,
  ];
  if (skippedRecordIds.length > 0) {
    parts.push(
      `${skippedRecordIds.length} record${skippedRecordIds.length === 1 ? " was" : "s were"} already shared.`
    );
  }

  return {
    success: true,
    statusCode: 201,
    groupGrant,
    createdConsentIds,
    skippedRecordIds,
    message: parts.join(" "),
  };
}

export function revokeGroupGrant(params: {
  patientUserId: number;
  patientId: number;
  groupGrantId: number;
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  revokedCount: number;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return {
      success: false,
      statusCode: 403,
      error: auth.error,
      revokedCount: 0,
    };
  }

  const grant = store.groupGrants.find((g) => g.id === params.groupGrantId);
  if (!grant) {
    return {
      success: false,
      statusCode: 404,
      error: "Group grant not found.",
      revokedCount: 0,
    };
  }

  if (grant.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: auth.hospitalId,
      patientId: params.patientId,
      recordId: null,
      action: "group_grant_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient revoke attempt on group_grant_id=${grant.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only revoke your own group grants.",
      revokedCount: 0,
    };
  }

  let revokedCount = 0;
  for (const consentId of grant.consentIds) {
    const consent = store.patientConsents.find(
      (c) => c.consent_id === consentId && c.patient_id === params.patientId
    );
    if (!consent) continue;
    const status = computeConsentStatus(consent, now);
    if (status === "Active" || status === "Scheduled") {
      revokeConsent({
        patientUserId: params.patientUserId,
        patientId: params.patientId,
        consentId: consent.consent_id,
      });
      revokedCount += 1;
    }
  }

  if (revokedCount === 0) {
    return {
      success: false,
      statusCode: 400,
      error:
        "This group grant has no active or scheduled consents remaining to revoke.",
      revokedCount: 0,
    };
  }

  grant.revokedAt = now.toISOString();

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "group_grant_revoked",
    accessResult: "allowed",
    reason: `group_grant_id=${grant.id} doctor_id=${grant.doctorId} revoked_count=${revokedCount}`,
  });

  return {
    success: true,
    statusCode: 200,
    revokedCount,
  };
}

export function updateGroupGrantRecords(params: {
  patientUserId: number;
  patientId: number;
  groupGrantId: number;
  targetRecordIds: number[];
  now?: Date;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  addedCount: number;
  removedCount: number;
  skippedCount: number;
  grant?: GroupGrant;
} {
  const now = params.now ?? new Date();
  const auth = assertPatientUserAuthorized(
    params.patientUserId,
    params.patientId
  );
  if (!auth.ok) {
    return {
      success: false,
      statusCode: 403,
      error: auth.error,
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  const grant = store.groupGrants.find((g) => g.id === params.groupGrantId);
  if (!grant) {
    return {
      success: false,
      statusCode: 404,
      error: "Group grant not found.",
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  if (grant.patientId !== params.patientId) {
    writeAuditLog({
      actorUserId: params.patientUserId,
      actorHospitalId: auth.hospitalId,
      patientId: params.patientId,
      recordId: null,
      action: "group_grant_idor_blocked",
      accessResult: "denied",
      reason: `Blocked cross-patient update attempt on group_grant_id=${grant.id}.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: you can only update your own group grants.",
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  const derivedStatus = computeGroupGrantStatus(grant, now);
  const expiry = parseTime(grant.validUntil);
  if (
    derivedStatus === "Expired" ||
    derivedStatus === "Revoked" ||
    (expiry && now.getTime() >= expiry.getTime())
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Cannot update an expired or fully revoked grant. Create a new grant instead.",
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  const doctor = store.users.find(
    (u) =>
      u.user_id === grant.doctorId && u.role === "doctor" && u.is_active === 1
  );
  if (!doctor) {
    return {
      success: false,
      statusCode: 400,
      error: "The doctor for this grant is no longer active.",
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  const uniqueTargetIds = deduplicatePositiveIds(params.targetRecordIds);
  if (uniqueTargetIds.length === 0) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Select at least one record to keep shared, or click Revoke All to remove access completely.",
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }
  if (uniqueTargetIds.length > MAX_BULK_GRANT_RECORDS) {
    return {
      success: false,
      statusCode: 400,
      error: `A group grant cannot cover more than ${MAX_BULK_GRANT_RECORDS} records.`,
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
    };
  }

  // Validate all target records before mutating anything
  for (const recordId of uniqueTargetIds) {
    const owned = store.medicalRecords.find(
      (r) => r.record_id === recordId && r.patient_id === params.patientId
    );
    if (!owned) {
      const existsForAnother = store.medicalRecords.some(
        (r) => r.record_id === recordId
      );
      if (existsForAnother) {
        writeAuditLog({
          actorUserId: params.patientUserId,
          actorHospitalId: auth.hospitalId,
          patientId: params.patientId,
          recordId: null,
          action: "group_grant_idor_blocked",
          accessResult: "denied",
          reason: `Blocked cross-patient record_id=${recordId} during grant update.`,
        });
        return {
          success: false,
          statusCode: 403,
          error:
            "Access denied: you can only share your own medical records.",
          addedCount: 0,
          removedCount: 0,
          skippedCount: 0,
        };
      }
      return {
        success: false,
        statusCode: 400,
        error: `Medical record #${recordId} could not be found.`,
        addedCount: 0,
        removedCount: 0,
        skippedCount: 0,
      };
    }
    if (owned.is_withdrawn) {
      return {
        success: false,
        statusCode: 400,
        error: `Cannot add withdrawn medical record "${owned.record_title}" to this grant.`,
        addedCount: 0,
        removedCount: 0,
        skippedCount: 0,
      };
    }
  }

  const targetSet = new Set(uniqueTargetIds);
  const currentActiveRecordIds = new Set<number>();
  let removedCount = 0;

  for (const consentId of grant.consentIds) {
    const consent = store.patientConsents.find(
      (c) => c.consent_id === consentId && c.patient_id === params.patientId
    );
    if (!consent || consent.record_id === null) continue;
    const status = computeConsentStatus(consent, now);
    if (status === "Active" || status === "Scheduled") {
      if (!targetSet.has(consent.record_id)) {
        revokeConsent({
          patientUserId: params.patientUserId,
          patientId: params.patientId,
          consentId: consent.consent_id,
        });
        removedCount += 1;
      } else {
        currentActiveRecordIds.add(consent.record_id);
      }
    }
  }

  let addedCount = 0;
  let skippedCount = 0;
  const requestedRank = permissionRank(grant.permission);

  for (const recordId of uniqueTargetIds) {
    if (currentActiveRecordIds.has(recordId)) {
      continue;
    }

    const existingOtherActive = store.patientConsents.some(
      (c) =>
        c.patient_id === params.patientId &&
        c.record_id === recordId &&
        c.granted_to_user_id === grant.doctorId &&
        computeConsentStatus(c, now) === "Active" &&
        permissionRank(c.permission) >= requestedRank
    );
    if (existingOtherActive) {
      skippedCount += 1;
      continue;
    }

    const res = grantRecordConsent({
      patientUserId: params.patientUserId,
      patientId: params.patientId,
      recordId,
      doctorUserId: grant.doctorId,
      permission: grant.permission,
      validFrom: grant.validFrom,
      validUntil: grant.validUntil,
      groupGrantId: grant.id,
    });
    if (!grant.consentIds.includes(res.consent_id)) {
      grant.consentIds.push(res.consent_id);
    }
    currentActiveRecordIds.add(recordId);
    addedCount += 1;
  }

  grant.recordIdsSnapshot = Array.from(currentActiveRecordIds);

  writeAuditLog({
    actorUserId: params.patientUserId,
    actorHospitalId: auth.hospitalId,
    patientId: params.patientId,
    recordId: null,
    action: "group_grant_updated",
    accessResult: "allowed",
    reason: `group_grant_id=${grant.id} doctor_id=${grant.doctorId} added=${addedCount} removed=${removedCount} skipped=${skippedCount} permission=${grant.permission} valid_until=${grant.validUntil}`,
  });

  return {
    success: true,
    statusCode: 200,
    addedCount,
    removedCount,
    skippedCount,
    grant,
  };
}
