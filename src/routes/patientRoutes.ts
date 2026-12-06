import { Router, type NextFunction, type Request, type Response } from "express";
import { ConsentPermission, store } from "../store.js";
import { AuthenticatedUser } from "../services/authService.js";
import {
  computeConsentStatus,
  grantRecordConsent,
  revokeConsent,
  VALID_PERMISSIONS,
  writeAuditLog,
} from "../services/consentService.js";
import {
  getPatientOwnedRecord,
  resolveConfinedUploadPath,
} from "../services/recordService.js";
import { ALLOWED_DOCUMENT_TYPES } from "../services/recordIntakeService.js";
import {
  approveAccessRequest,
  countPatientPendingRequests,
  denyAccessRequest,
  describeAuditActionInPlainEnglish,
  formatPermissionPlainEnglish,
  listPatientAccessRequests,
  MAX_RESPONSE_NOTE_LENGTH,
} from "../services/accessRequestService.js";
import {
  computeGroupGrantStatus,
  createGroupConsentGrant,
  createRecordGroup,
  deleteRecordGroup,
  filterPatientRecordsForBulk,
  getActiveGroupRecordIds,
  getActiveGrantsWithPendingGroupAdditions,
  MAX_GROUP_DESCRIPTION_LENGTH,
  MAX_GROUP_NAME_LENGTH,
  renameRecordGroup,
  revokeGroupGrant,
  updateGroupGrantRecords,
  updateRecordGroupMembers,
} from "../services/recordGroupService.js";
import {
  createCsrfToken,
  DEFAULT_STEP_UP_MAX_AGE_SECONDS,
  popFlashMessage,
  requireRecentAuth,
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
  res.locals.pending_requests_count = countPatientPendingRequests(
    user.patient_id
  );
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

  const pendingRequestsCount = countPatientPendingRequests(patientId, now);
  res.locals.pending_requests_count = pendingRequestsCount;

  const accessLogCount = store.auditLogs.filter(
    (a) => a.patient_id === patientId
  ).length;

  const groupsCount = store.recordGroups.filter(
    (g) => g.patientId === patientId
  ).length;

  return res.render("patient_dashboard", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    pending_requests_count: pendingRequestsCount,
    stats: {
      my_records: myRecordsCount,
      record_groups: groupsCount,
      active_consents: activeConsents,
      scheduled_consents: scheduledConsents,
      expired_or_revoked_consents: expiredOrRevokedConsents,
      pending_requests: pendingRequestsCount,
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

// 2d. Manage Record Groups: GET /patient/groups
patientRouter.get("/patient/groups", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const now = new Date();

  const patientRecords = store.medicalRecords
    .filter((r) => r.patient_id === patientId)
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
        is_withdrawn: Boolean(r.is_withdrawn),
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.record_id - a.record_id
    );

  const groups = store.recordGroups
    .filter((g) => g.patientId === patientId)
    .map((g) => {
      const activeIds = getActiveGroupRecordIds(patientId, g);
      const pendingAdditions = getActiveGrantsWithPendingGroupAdditions(
        patientId,
        g.id,
        now
      );
      const activeGrantsCount = store.groupGrants.filter((gr) => {
        if (gr.patientId !== patientId || gr.groupId !== g.id) return false;
        const s = computeGroupGrantStatus(gr, now);
        return s === "Active" || s === "Scheduled" || s === "Partially revoked";
      }).length;
      return {
        id: g.id,
        name: g.name,
        description: g.description,
        active_record_count: activeIds.length,
        total_member_count: g.recordIds.length,
        active_grants_count: activeGrantsCount,
        pending_addition_alerts: pendingAdditions,
        updated_at: g.updatedAt,
      };
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);

  return res.render("patient_groups", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    error: null,
    groups,
    records: patientRecords,
    max_name_length: MAX_GROUP_NAME_LENGTH,
    max_description_length: MAX_GROUP_DESCRIPTION_LENGTH,
  });
});

// 2e. Create Record Group: POST /patient/groups
patientRouter.post("/patient/groups", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;

  if (!verifyCsrfToken(req, req.body?.csrf_token)) {
    setFlashMessage(req, "Session expired. Please try again.");
    return res.redirect(303, "/patient/groups");
  }

  const name = String(req.body?.name ?? "");
  const description = String(req.body?.description ?? "");
  const rawRecordIds = req.body?.record_ids;
  const recordIds: number[] = Array.isArray(rawRecordIds)
    ? rawRecordIds.map((v: unknown) => Number(v))
    : rawRecordIds !== undefined && String(rawRecordIds).trim() !== ""
      ? [Number(rawRecordIds)]
      : [];

  const result = createRecordGroup({
    patientUserId: patient.user_id,
    patientId,
    name,
    description,
    recordIds,
  });

  if (!result.success) {
    if (result.statusCode === 403) {
      return res.status(403).render("forbidden", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message:
          result.error ??
          "Access denied: you can only group your own medical records.",
      });
    }
    setFlashMessage(req, result.error ?? "Unable to create record group.");
    return res.redirect(303, "/patient/groups");
  }

  setFlashMessage(
    req,
    `Record group "${result.group!.name}" created with ${result.group!.recordIds.length} record${result.group!.recordIds.length === 1 ? "" : "s"}.`
  );
  return res.redirect(303, `/patient/groups/${result.group!.id}`);
});

// 2f. Group Detail: GET /patient/groups/:groupId
patientRouter.get("/patient/groups/:groupId", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const groupId = Number(req.params.groupId);
  const now = new Date();

  if (!Number.isInteger(groupId) || groupId <= 0) {
    return res.status(404).render("patient_group_detail", {
      user: patient,
      csrf_token: createCsrfToken(req),
      message: popFlashMessage(req),
      error: "Record group not found.",
      group: null,
      records: [],
      addition_alerts: [],
      linked_grants: [],
      max_name_length: MAX_GROUP_NAME_LENGTH,
      max_description_length: MAX_GROUP_DESCRIPTION_LENGTH,
    });
  }

  const group = store.recordGroups.find((g) => g.id === groupId);
  if (!group) {
    return res.status(404).render("patient_group_detail", {
      user: patient,
      csrf_token: createCsrfToken(req),
      message: popFlashMessage(req),
      error: "Record group not found.",
      group: null,
      records: [],
      addition_alerts: [],
      linked_grants: [],
      max_name_length: MAX_GROUP_NAME_LENGTH,
      max_description_length: MAX_GROUP_DESCRIPTION_LENGTH,
    });
  }

  if (group.patientId !== patientId) {
    return res.status(403).render("forbidden", {
      user: patient,
      csrf_token: createCsrfToken(req),
      message: "Access denied: you can only view your own record groups.",
    });
  }

  const memberSet = new Set(group.recordIds);
  const records = store.medicalRecords
    .filter((r) => r.patient_id === patientId)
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
        is_withdrawn: Boolean(r.is_withdrawn),
        in_group: memberSet.has(r.record_id),
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.record_id - a.record_id
    );

  const additionAlerts = getActiveGrantsWithPendingGroupAdditions(
    patientId,
    group.id,
    now
  );

  const linkedGrants = store.groupGrants
    .filter((gr) => gr.patientId === patientId && gr.groupId === group.id)
    .map((gr) => {
      const doctor = store.users.find((u) => u.user_id === gr.doctorId);
      return {
        id: gr.id,
        doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
        permission: gr.permission,
        valid_from: gr.validFrom,
        valid_until: gr.validUntil,
        status: computeGroupGrantStatus(gr, now),
        snapshot_count: gr.recordIdsSnapshot.length,
      };
    })
    .sort((a, b) => b.id - a.id);

  return res.render("patient_group_detail", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    error: null,
    group: {
      id: group.id,
      name: group.name,
      description: group.description,
      updated_at: group.updatedAt,
      active_member_count: getActiveGroupRecordIds(patientId, group).length,
    },
    records,
    addition_alerts: additionAlerts,
    linked_grants: linkedGrants,
    max_name_length: MAX_GROUP_NAME_LENGTH,
    max_description_length: MAX_GROUP_DESCRIPTION_LENGTH,
  });
});

// 2g. Rename Record Group: POST /patient/groups/:groupId/rename
patientRouter.post(
  "/patient/groups/:groupId/rename",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const groupId = Number(req.params.groupId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(
        303,
        Number.isInteger(groupId) && groupId > 0
          ? `/patient/groups/${groupId}`
          : "/patient/groups"
      );
    }

    const result = renameRecordGroup({
      patientUserId: patient.user_id,
      patientId,
      groupId,
      name: String(req.body?.name ?? ""),
      description: String(req.body?.description ?? ""),
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: result.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, result.error ?? "Unable to update group.");
      return res.redirect(
        303,
        Number.isInteger(groupId) && groupId > 0
          ? `/patient/groups/${groupId}`
          : "/patient/groups"
      );
    }

    setFlashMessage(req, `Group updated to "${result.group!.name}".`);
    return res.redirect(303, `/patient/groups/${groupId}`);
  }
);

// 2h. Update Group Membership: POST /patient/groups/:groupId/records
patientRouter.post(
  "/patient/groups/:groupId/records",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const groupId = Number(req.params.groupId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(
        303,
        Number.isInteger(groupId) && groupId > 0
          ? `/patient/groups/${groupId}`
          : "/patient/groups"
      );
    }

    const rawRecordIds = req.body?.record_ids;
    const recordIds: number[] = Array.isArray(rawRecordIds)
      ? rawRecordIds.map((v: unknown) => Number(v))
      : rawRecordIds !== undefined && String(rawRecordIds).trim() !== ""
        ? [Number(rawRecordIds)]
        : [];

    const result = updateRecordGroupMembers({
      patientUserId: patient.user_id,
      patientId,
      groupId,
      recordIds,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: result.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, result.error ?? "Unable to update group records.");
      return res.redirect(
        303,
        Number.isInteger(groupId) && groupId > 0
          ? `/patient/groups/${groupId}`
          : "/patient/groups"
      );
    }

    setFlashMessage(
      req,
      `Group records saved (${result.group!.recordIds.length} record${result.group!.recordIds.length === 1 ? "" : "s"}). Existing consents were not modified.`
    );
    return res.redirect(303, `/patient/groups/${groupId}`);
  }
);

// 2i. Delete Record Group: POST /patient/groups/:groupId/delete
patientRouter.post(
  "/patient/groups/:groupId/delete",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const groupId = Number(req.params.groupId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/patient/groups");
    }

    const result = deleteRecordGroup({
      patientUserId: patient.user_id,
      patientId,
      groupId,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: result.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, result.error ?? "Unable to delete record group.");
      return res.redirect(303, "/patient/groups");
    }

    setFlashMessage(
      req,
      "Record group deleted. Existing doctor consents remain unchanged."
    );
    return res.redirect(303, "/patient/groups");
  }
);

// 3a. Grant Consent Wizard Form: GET /patient/consents/new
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
        hospital_id: r.hospital_id,
        hospital_name: hospital ? hospital.hospital_name : "Unknown",
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.record_id - a.record_id
    );

  const hospitalMap = new Map<number, string>();
  for (const rec of records) {
    if (!hospitalMap.has(rec.hospital_id)) {
      hospitalMap.set(rec.hospital_id, rec.hospital_name);
    }
  }
  const hospitals = Array.from(hospitalMap.entries())
    .map(([hospital_id, hospital_name]) => ({ hospital_id, hospital_name }))
    .sort((a, b) => a.hospital_name.localeCompare(b.hospital_name));

  const groups = store.recordGroups
    .filter((g) => g.patientId === patientId)
    .map((g) => {
      const activeRecordIds = getActiveGroupRecordIds(patientId, g);
      return {
        id: g.id,
        name: g.name,
        description: g.description,
        record_ids: activeRecordIds,
        record_count: activeRecordIds.length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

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

  const requestedGroupId = Number(req.query.group_id);
  const preselectedGroupId = groups.some((g) => g.id === requestedGroupId)
    ? requestedGroupId
    : null;

  const rawMode = String(req.query.mode ?? "").trim();
  const preselectedMode =
    preselectedGroupId !== null || rawMode === "group"
      ? "group"
      : rawMode === "filter"
        ? "filter"
        : rawMode === "all"
          ? "all"
          : "single";

  return res.render("patient_consent_new", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    records,
    groups,
    hospitals,
    record_types: ALLOWED_DOCUMENT_TYPES,
    doctors,
    preselected_record_id: preselectedRecordId,
    preselected_group_id: preselectedGroupId,
    preselected_mode: preselectedMode,
    default_valid_from: formatDateTimeLocalUtc(now),
    default_valid_until: formatDateTimeLocalUtc(defaultUntil),
  });
});

// 3b. Grant Consent Submit: POST /patient/consents/new (requires step-up verification)
patientRouter.post(
  "/patient/consents/new",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/patient/consents/new");
    }

    const selectionModeRaw = String(req.body?.selection_mode ?? "").trim();
    const rawRecordId = String(req.body?.record_id ?? "").trim();
    const rawSelectedRecordIds = req.body?.selected_record_ids;
    const wizardSubmit = String(req.body?.wizard_submit ?? "") === "1";
    const confirmReview = String(req.body?.confirm_review ?? "") === "1";
    const confirmAllRecords =
      String(req.body?.confirm_all_records ?? "") === "1";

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

    if (wizardSubmit && !confirmReview) {
      setFlashMessage(
        req,
        "Please tick the Step 4 review confirmation box before granting consent."
      );
      return res.redirect(303, "/patient/consents/new");
    }

    const postedSelectedIds: number[] = Array.isArray(rawSelectedRecordIds)
      ? rawSelectedRecordIds
          .map((v: unknown) => Number(v))
          .filter((n) => Number.isInteger(n) && n > 0)
      : rawSelectedRecordIds !== undefined &&
          String(rawSelectedRecordIds).trim() !== ""
        ? [Number(rawSelectedRecordIds)].filter(
            (n) => Number.isInteger(n) && n > 0
          )
        : [];

    const isBulkOrGroupFlow =
      selectionModeRaw === "group" ||
      selectionModeRaw === "filter" ||
      selectionModeRaw === "all" ||
      rawRecordId.toLowerCase() === "all" ||
      postedSelectedIds.length > 1;

    // Preserve exact legacy single-record behavior when no bulk/group mode is active
    if (!isBulkOrGroupFlow) {
      const singleRecordId =
        postedSelectedIds.length === 1 ? postedSelectedIds[0] : Number(rawRecordId);

      if (!Number.isInteger(singleRecordId) || singleRecordId <= 0) {
        setFlashMessage(req, "Please select a valid medical record.");
        return res.redirect(303, "/patient/consents/new");
      }

      const ownedRecord = store.medicalRecords.find(
        (r) => r.record_id === singleRecordId && r.patient_id === patientId
      );
      if (!ownedRecord) {
        const existsForAnother = store.medicalRecords.some(
          (r) => r.record_id === singleRecordId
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

      try {
        grantRecordConsent({
          patientUserId: patient.user_id,
          patientId,
          recordId: singleRecordId,
          doctorUserId,
          permission: permission as ConsentPermission,
          validFrom: validFromIso,
          validUntil: validUntilIso,
        });

        setFlashMessage(req, "Consent granted successfully.");
        return res.redirect(303, "/patient/consents");
      } catch (err) {
        const errorMessage =
          err instanceof Error ? err.message : "Unable to grant consent.";
        setFlashMessage(req, errorMessage);
        return res.redirect(303, "/patient/consents/new");
      }
    }

    // Group / Filter / All bulk grant flow
    let resolvedRecordIds = postedSelectedIds;
    let groupId: number | null = null;
    let selectionLabel: string | null = null;
    const effectiveMode: "group" | "filter" | "all" =
      selectionModeRaw === "group"
        ? "group"
        : selectionModeRaw === "filter"
          ? "filter"
          : "all";

    if (effectiveMode === "group") {
      const rawGroupId = Number(req.body?.group_id);
      if (!Number.isInteger(rawGroupId) || rawGroupId <= 0) {
        setFlashMessage(req, "Please choose a valid record group.");
        return res.redirect(303, "/patient/consents/new?mode=group");
      }
      groupId = rawGroupId;
      const foundGroup = store.recordGroups.find((g) => g.id === groupId);
      if (!foundGroup) {
        setFlashMessage(req, "Selected record group was not found.");
        return res.redirect(303, "/patient/consents/new?mode=group");
      }
      if (foundGroup.patientId !== patientId) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message:
            "Access denied: you can only share records using your own record groups.",
        });
      }
      selectionLabel = `Group: ${foundGroup.name}`;
      if (resolvedRecordIds.length === 0) {
        resolvedRecordIds = getActiveGroupRecordIds(patientId, foundGroup);
      }
    } else if (effectiveMode === "filter") {
      const filterResult = filterPatientRecordsForBulk({
        patientId,
        recordType: String(req.body?.filter_record_type ?? ""),
        hospitalId: req.body?.filter_hospital_id
          ? Number(req.body.filter_hospital_id)
          : null,
        dateFrom: String(req.body?.filter_date_from ?? ""),
        dateTo: String(req.body?.filter_date_to ?? ""),
      });
      selectionLabel = filterResult.selectionLabel;
      if (resolvedRecordIds.length === 0 && !wizardSubmit) {
        resolvedRecordIds = filterResult.recordIds;
      }
    } else if (effectiveMode === "all") {
      if (resolvedRecordIds.length === 0 && !wizardSubmit) {
        resolvedRecordIds = store.medicalRecords
          .filter((r) => r.patient_id === patientId && !r.is_withdrawn)
          .map((r) => r.record_id);
      }
      selectionLabel = `All existing records (${resolvedRecordIds.length})`;
    }

    const bulkResult = createGroupConsentGrant({
      patientUserId: patient.user_id,
      patientId,
      doctorUserId,
      recordIds: resolvedRecordIds,
      permission: permission as ConsentPermission,
      validFrom: validFromIso,
      validUntil: validUntilIso,
      groupId,
      selectionLabel,
      selectionMode: effectiveMode,
      requireExplicitAllConfirm: wizardSubmit && effectiveMode === "all",
      confirmAllRecords,
    });

    if (!bulkResult.success) {
      if (bulkResult.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: bulkResult.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, bulkResult.error ?? "Unable to grant bulk consent.");
      return res.redirect(303, "/patient/consents/new");
    }

    setFlashMessage(
      req,
      bulkResult.message ?? "Bulk consent granted successfully."
    );
    return res.redirect(303, "/patient/consents");
  }
);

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
        group_grant_id: c.groupGrantId ?? null,
        doctor_name: doctor ? doctor.full_name : "Hospital-Wide",
        doctor_specialty: doctor?.specialty || "General Practice",
        hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
        record_id: c.record_id,
        record_title: record ? record.record_title : "All Records",
        record_type: record ? record.record_type : "—",
        record_date: record ? record.record_date : null,
        record_hospital_name: record
          ? (store.hospitals.find((h) => h.hospital_id === record.hospital_id)
              ?.hospital_name ?? "Unknown Hospital")
          : "—",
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

  const consentById = new Map(consents.map((c) => [c.consent_id, c]));

  const groupGrants = store.groupGrants
    .filter((g) => g.patientId === patientId)
    .map((g) => {
      const doctor = store.users.find((u) => u.user_id === g.doctorId);
      const hospital =
        doctor && doctor.hospital_id !== null
          ? store.hospitals.find((h) => h.hospital_id === doctor.hospital_id)
          : undefined;
      const status = computeGroupGrantStatus(g, now);
      const childConsents = g.consentIds
        .map((id) => consentById.get(id))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));

      const linkedGroup =
        g.groupId !== null
          ? store.recordGroups.find(
              (grp) => grp.id === g.groupId && grp.patientId === patientId
            )
          : undefined;
      const snapshotSet = new Set(g.recordIdsSnapshot);
      const newInGroupCount = linkedGroup
        ? getActiveGroupRecordIds(patientId, linkedGroup).filter(
            (id) => !snapshotSet.has(id)
          ).length
        : 0;

      const expiry = g.validUntil ? new Date(g.validUntil) : null;
      const isWindowStillValid =
        !expiry || now.getTime() < expiry.getTime();
      const canRevokeAll = childConsents.some((c) => c.can_revoke);
      const canUpdateRecords =
        status !== "Expired" && status !== "Revoked" && isWindowStillValid;

      return {
        id: g.id,
        group_id: g.groupId,
        selection_label: g.selectionLabel,
        doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
        doctor_specialty: doctor?.specialty || "General Practice",
        hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
        permission: g.permission,
        valid_from: g.validFrom,
        valid_until: g.validUntil,
        record_count: childConsents.length || g.recordIdsSnapshot.length,
        status,
        can_revoke_all: canRevokeAll,
        can_update_records: canUpdateRecords,
        new_in_group_count: newInGroupCount,
        child_consents: childConsents,
      };
    })
    .sort((a, b) => b.id - a.id);

  return res.render("patient_consents", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    consents,
    group_grants: groupGrants,
    active_or_scheduled_count: consents.filter((c) => c.can_revoke).length,
  });
});

// 4a-ter. Revoke All Consents in a Specific Group Grant: POST /patient/consents/groups/:grantId/revoke (requires step-up)
patientRouter.post(
  "/patient/consents/groups/:grantId/revoke",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const grantId = Number(req.params.grantId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/patient/consents");
    }

    const result = revokeGroupGrant({
      patientUserId: patient.user_id,
      patientId,
      groupGrantId: grantId,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: result.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, result.error ?? "Unable to revoke group grant.");
      return res.redirect(303, "/patient/consents");
    }

    setFlashMessage(
      req,
      `Revoked ${result.revokedCount} consent${result.revokedCount === 1 ? "" : "s"} in group grant. Doctor access is blocked immediately.`
    );
    return res.redirect(303, "/patient/consents");
  }
);

// 4a-quater. Update Shared Records in a Group Grant (GET edit page): GET /patient/consents/groups/:grantId/edit
patientRouter.get(
  "/patient/consents/groups/:grantId/edit",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const grantId = Number(req.params.grantId);
    const now = new Date();

    const grant = store.groupGrants.find((g) => g.id === grantId);
    if (!grant) {
      return res.status(404).render("patient_group_grant_edit", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: popFlashMessage(req),
        error: "Group grant not found.",
        grant_view: null,
        records: [],
      });
    }

    if (grant.patientId !== patientId) {
      return res.status(403).render("forbidden", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: "Access denied: you can only edit your own group grants.",
      });
    }

    const doctor = store.users.find((u) => u.user_id === grant.doctorId);
    const hospital =
      doctor && doctor.hospital_id !== null
        ? store.hospitals.find((h) => h.hospital_id === doctor.hospital_id)
        : undefined;
    const status = computeGroupGrantStatus(grant, now);

    const activeConsentRecordSet = new Set<number>();
    for (const cid of grant.consentIds) {
      const c = store.patientConsents.find((x) => x.consent_id === cid);
      if (c && c.record_id !== null) {
        const cs = computeConsentStatus(c, now);
        if (cs === "Active" || cs === "Scheduled") {
          activeConsentRecordSet.add(c.record_id);
        }
      }
    }

    const linkedGroup =
      grant.groupId !== null
        ? store.recordGroups.find(
            (g) => g.id === grant.groupId && g.patientId === patientId
          )
        : undefined;
    const groupMemberSet = new Set(linkedGroup ? linkedGroup.recordIds : []);
    const snapshotSet = new Set(grant.recordIdsSnapshot);

    const records = store.medicalRecords
      .filter((r) => r.patient_id === patientId)
      .map((r) => {
        const recHosp = store.hospitals.find(
          (h) => h.hospital_id === r.hospital_id
        );
        return {
          record_id: r.record_id,
          record_title: r.record_title,
          record_type: r.record_type,
          record_date: r.record_date,
          hospital_name: recHosp ? recHosp.hospital_name : "Unknown",
          is_withdrawn: Boolean(r.is_withdrawn),
          currently_shared: activeConsentRecordSet.has(r.record_id),
          in_linked_group: groupMemberSet.has(r.record_id),
          newly_added_to_group:
            groupMemberSet.has(r.record_id) &&
            !snapshotSet.has(r.record_id) &&
            !r.is_withdrawn,
        };
      })
      .sort(
        (a, b) =>
          (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
          b.record_id - a.record_id
      );

    return res.render("patient_group_grant_edit", {
      user: patient,
      csrf_token: createCsrfToken(req),
      message: popFlashMessage(req),
      error: null,
      grant_view: {
        id: grant.id,
        selection_label: grant.selectionLabel,
        doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
        hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
        permission: grant.permission,
        valid_from: grant.validFrom,
        valid_until: grant.validUntil,
        status,
        can_update: status !== "Expired" && status !== "Revoked",
        linked_group_name: linkedGroup ? linkedGroup.name : null,
      },
      records,
    });
  }
);

// 4a-quinquies. Update Shared Records in a Group Grant (POST): POST /patient/consents/groups/:grantId/update (requires step-up)
patientRouter.post(
  "/patient/consents/groups/:grantId/update",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const grantId = Number(req.params.grantId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(
        303,
        Number.isInteger(grantId) && grantId > 0
          ? `/patient/consents/groups/${grantId}/edit`
          : "/patient/consents"
      );
    }

    const rawRecordIds = req.body?.record_ids;
    const targetRecordIds: number[] = Array.isArray(rawRecordIds)
      ? rawRecordIds.map((v: unknown) => Number(v))
      : rawRecordIds !== undefined && String(rawRecordIds).trim() !== ""
        ? [Number(rawRecordIds)]
        : [];

    const result = updateGroupGrantRecords({
      patientUserId: patient.user_id,
      patientId,
      groupGrantId: grantId,
      targetRecordIds,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message: result.error ?? "Access denied.",
        });
      }
      setFlashMessage(req, result.error ?? "Unable to update shared records.");
      return res.redirect(303, `/patient/consents/groups/${grantId}/edit`);
    }

    const summaryParts: string[] = [];
    if (result.addedCount > 0) summaryParts.push(`added ${result.addedCount}`);
    if (result.removedCount > 0)
      summaryParts.push(`removed ${result.removedCount}`);
    if (result.skippedCount > 0)
      summaryParts.push(`${result.skippedCount} already shared`);

    setFlashMessage(
      req,
      summaryParts.length > 0
        ? `Updated shared records (${summaryParts.join(", ")}). Permission and end date were kept unchanged.`
        : "No changes were needed for this group grant."
    );
    return res.redirect(303, "/patient/consents");
  }
);

// 4a-bis. Bulk Revoke All Active/Scheduled Consents: POST /patient/consents/revoke-all (requires step-up)
patientRouter.post(
  "/patient/consents/revoke-all",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(303, "/patient/consents");
    }

    const now = new Date();
    const revocableConsents = store.patientConsents.filter((c) => {
      if (c.patient_id !== patientId) {
        return false;
      }
      const status = computeConsentStatus(c, now);
      return status === "Active" || status === "Scheduled";
    });

    if (revocableConsents.length === 0) {
      setFlashMessage(
        req,
        "There are no active or scheduled consents to revoke."
      );
      return res.redirect(303, "/patient/consents");
    }

    let revokedCount = 0;
    for (const consent of revocableConsents) {
      revokeConsent({
        patientUserId: patient.user_id,
        patientId,
        consentId: consent.consent_id,
      });
      revokedCount += 1;
    }

    setFlashMessage(
      req,
      `Revoked ${revokedCount} active or scheduled consent${revokedCount === 1 ? "" : "s"}. All doctors have lost access immediately.`
    );
    return res.redirect(303, "/patient/consents");
  }
);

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

function buildPatientReviewContext(
  patientId: number,
  requestId: number,
  now: Date = new Date()
) {
  const request = store.accessRequests.find((r) => r.id === requestId);
  if (!request) {
    return { notFound: true as const };
  }
  if (request.patientId !== patientId) {
    return { forbidden: true as const, request };
  }

  let effectiveStatus = request.status;
  const expires = request.expiresAt ? new Date(request.expiresAt) : null;
  if (effectiveStatus === "pending" && expires && now.getTime() >= expires.getTime()) {
    request.status = "expired";
    effectiveStatus = "expired";
  }

  const doctor = store.users.find((u) => u.user_id === request.doctorId);

  if (effectiveStatus === "pending" && (!doctor || doctor.is_active !== 1)) {
    request.status = "cancelled";
    request.respondedAt = now.toISOString();
    effectiveStatus = "cancelled";
    writeAuditLog({
      actorUserId: request.doctorId,
      actorHospitalId: request.hospitalId,
      patientId: request.patientId,
      recordId: null,
      action: "access_request_cancelled",
      accessResult: "denied",
      reason: `Access request #${request.id} cancelled because doctor_id=${request.doctorId} (hospital_id=${request.hospitalId}) is inactive (permission=${request.requestedPermission}, duration_days=${request.requestedDurationDays}).`,
    });
  }

  const hospital = store.hospitals.find(
    (h) => h.hospital_id === request.hospitalId
  );

  const records = store.medicalRecords
    .filter((r) => r.patient_id === patientId && !r.is_withdrawn)
    .map((r) => {
      const recHospital = store.hospitals.find(
        (h) => h.hospital_id === r.hospital_id
      );
      return {
        record_id: r.record_id,
        record_title: r.record_title,
        record_type: r.record_type,
        record_date: r.record_date,
        hospital_id: r.hospital_id,
        hospital_name: recHospital ? recHospital.hospital_name : "Unknown",
      };
    })
    .sort(
      (a, b) =>
        (b.record_date ?? "").localeCompare(a.record_date ?? "") ||
        b.record_id - a.record_id
    );

  const hospitalMap = new Map<number, string>();
  for (const r of records) {
    if (!hospitalMap.has(r.hospital_id)) {
      hospitalMap.set(r.hospital_id, r.hospital_name);
    }
  }
  const recordHospitals = Array.from(hospitalMap.entries())
    .map(([hospital_id, hospital_name]) => ({ hospital_id, hospital_name }))
    .sort((a, b) => a.hospital_name.localeCompare(b.hospital_name));

  const groups = store.recordGroups
    .filter((g) => g.patientId === patientId)
    .map((g) => {
      const activeIds = getActiveGroupRecordIds(patientId, g);
      return {
        id: g.id,
        name: g.name,
        record_ids: activeIds,
        record_count: activeIds.length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const maxValidUntilDate = new Date(
    now.getTime() + request.requestedDurationDays * 24 * 60 * 60 * 1000
  );
  const minValidUntilDate = new Date(now.getTime() + 60 * 60 * 1000);

  return {
    notFound: false as const,
    forbidden: false as const,
    request_view: {
      id: request.id,
      doctor_id: request.doctorId,
      doctor_name: doctor ? doctor.full_name : "Unknown Doctor",
      doctor_specialty: doctor?.specialty || "General Practice",
      hospital_name: hospital ? hospital.hospital_name : "Unknown Hospital",
      requested_permission: request.requestedPermission,
      requested_permission_label: formatPermissionPlainEnglish(
        request.requestedPermission
      ),
      requested_duration_days: request.requestedDurationDays,
      purpose: request.purpose,
      status: effectiveStatus,
      status_label:
        effectiveStatus.charAt(0).toUpperCase() +
        effectiveStatus.slice(1).toLowerCase(),
      created_at: request.createdAt,
      expires_at: request.expiresAt,
      responded_at: request.respondedAt,
      response_note: request.responseNote,
      resulting_consent_ids: [...request.resultingConsentIds],
    },
    records,
    groups,
    hospitals: recordHospitals,
    record_types: ALLOWED_DOCUMENT_TYPES,
    default_valid_until: formatDateTimeLocalUtc(maxValidUntilDate),
    max_valid_until: formatDateTimeLocalUtc(maxValidUntilDate),
    min_valid_until: formatDateTimeLocalUtc(minValidUntilDate),
  };
}

// 4c. Doctor Access Requests for Patient: GET /patient/requests
patientRouter.get("/patient/requests", (req: PatientRequest, res) => {
  const patient = req.currentPatient!;
  const patientId = patient.patient_id;
  const now = new Date();

  const { pending, history } = listPatientAccessRequests(patientId, now);
  res.locals.pending_requests_count = pending.length;

  return res.render("patient_requests", {
    user: patient,
    csrf_token: createCsrfToken(req),
    message: popFlashMessage(req),
    pending_requests: pending,
    history_requests: history,
  });
});

// 4d. Review & Approve/Deny a Specific Request: GET /patient/requests/:requestId/review
patientRouter.get(
  "/patient/requests/:requestId/review",
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const requestId = Number(req.params.requestId);

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(404).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: popFlashMessage(req),
        error: "Access request not found.",
        request_view: null,
        records: [],
        groups: [],
        hospitals: [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: [],
        chosen_permission: "view",
        chosen_valid_until: "",
        max_valid_until: "",
        min_valid_until: "",
        response_note: "",
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    const ctx = buildPatientReviewContext(patientId, requestId);
    if (ctx.notFound) {
      return res.status(404).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: popFlashMessage(req),
        error: "Access request not found.",
        request_view: null,
        records: [],
        groups: [],
        hospitals: [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: [],
        chosen_permission: "view",
        chosen_valid_until: "",
        max_valid_until: "",
        min_valid_until: "",
        response_note: "",
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    if (ctx.forbidden) {
      writeAuditLog({
        actorUserId: patient.user_id,
        actorHospitalId: null,
        patientId,
        recordId: null,
        action: "access_request_idor_blocked",
        accessResult: "denied",
        reason: `Blocked cross-patient view attempt on request #${requestId}.`,
      });
      return res.status(403).render("forbidden", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message:
          "Access denied: you can only view and respond to access requests addressed to your account.",
      });
    }

    res.locals.pending_requests_count = countPatientPendingRequests(patientId);

    return res.render("patient_request_review", {
      user: patient,
      csrf_token: createCsrfToken(req),
      message: popFlashMessage(req),
      error: null,
      request_view: ctx.request_view,
      records: ctx.records,
      groups: ctx.groups,
      hospitals: ctx.hospitals,
      record_types: ctx.record_types,
      selected_record_ids: [], // Default none preselected so approval is a deliberate choice
      chosen_permission: ctx.request_view.requested_permission,
      chosen_valid_until: ctx.default_valid_until,
      max_valid_until: ctx.max_valid_until,
      min_valid_until: ctx.min_valid_until,
      response_note: "",
      max_note_length: MAX_RESPONSE_NOTE_LENGTH,
    });
  }
);

// 4e. Approve Access Request: POST /patient/requests/:requestId/approve (requires step-up)
patientRouter.post(
  "/patient/requests/:requestId/approve",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const requestId = Number(req.params.requestId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(
        303,
        Number.isInteger(requestId) && requestId > 0
          ? `/patient/requests/${requestId}/review`
          : "/patient/requests"
      );
    }

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(404).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: null,
        error: "Access request not found.",
        request_view: null,
        records: [],
        groups: [],
        hospitals: [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: [],
        chosen_permission: "view",
        chosen_valid_until: "",
        max_valid_until: "",
        min_valid_until: "",
        response_note: "",
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    const rawRecordIds = req.body?.record_ids;
    let selectedRecordIds: number[] = Array.isArray(rawRecordIds)
      ? rawRecordIds.map((v: unknown) => Number(v))
      : rawRecordIds !== undefined && String(rawRecordIds).trim() !== ""
        ? [Number(rawRecordIds)]
        : [];

    const selectionModeRaw = String(req.body?.selection_mode ?? "manual").trim();
    const selectionMode: "manual" | "group" | "filter" =
      selectionModeRaw === "group"
        ? "group"
        : selectionModeRaw === "filter"
          ? "filter"
          : "manual";

    let groupId: number | null = null;
    let selectionLabel: string | null = null;

    if (selectionMode === "group") {
      const rawGroupId = Number(req.body?.group_id);
      if (Number.isInteger(rawGroupId) && rawGroupId > 0) {
        const grp = store.recordGroups.find((g) => g.id === rawGroupId);
        if (grp && grp.patientId !== patientId) {
          return res.status(403).render("forbidden", {
            user: patient,
            csrf_token: createCsrfToken(req),
            message:
              "Access denied: you can only share records using your own record groups.",
          });
        }
        if (grp) {
          groupId = grp.id;
          selectionLabel = `Group: ${grp.name}`;
          if (selectedRecordIds.length === 0) {
            selectedRecordIds = getActiveGroupRecordIds(patientId, grp);
          }
        }
      }
    } else if (selectionMode === "filter") {
      const f = filterPatientRecordsForBulk({
        patientId,
        recordType: String(req.body?.filter_record_type ?? ""),
        hospitalId: req.body?.filter_hospital_id
          ? Number(req.body.filter_hospital_id)
          : null,
        dateFrom: String(req.body?.filter_date_from ?? ""),
        dateTo: String(req.body?.filter_date_to ?? ""),
      });
      selectionLabel = f.selectionLabel;
      if (selectedRecordIds.length === 0) {
        selectedRecordIds = f.recordIds;
      }
    }

    const grantedPermission = String(req.body?.permission ?? "").trim();
    const grantedValidUntil = String(req.body?.valid_until ?? "").trim();
    const rawDurationDays = req.body?.duration_days;
    const grantedDurationDays =
      rawDurationDays !== undefined && String(rawDurationDays).trim() !== ""
        ? Number(rawDurationDays)
        : null;
    const responseNote = String(req.body?.response_note ?? "");

    const result = approveAccessRequest({
      patientUserId: patient.user_id,
      patientId,
      requestId,
      selectedRecordIds,
      grantedPermission,
      grantedDurationDays,
      grantedValidUntil: grantedValidUntil || null,
      responseNote,
      groupId,
      selectionLabel,
      selectionMode,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message:
            result.error ??
            "Access denied: you can only respond to your own access requests.",
        });
      }

      const ctx = buildPatientReviewContext(patientId, requestId);
      res.locals.pending_requests_count = countPatientPendingRequests(patientId);

      return res.status(result.statusCode).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: null,
        error: result.error ?? "Unable to approve access request.",
        request_view: !ctx.notFound && !ctx.forbidden ? ctx.request_view : null,
        records: !ctx.notFound && !ctx.forbidden ? ctx.records : [],
        groups: !ctx.notFound && !ctx.forbidden ? ctx.groups : [],
        hospitals: !ctx.notFound && !ctx.forbidden ? ctx.hospitals : [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: selectedRecordIds.filter(
          (id) => Number.isInteger(id) && id > 0
        ),
        chosen_permission: grantedPermission || "view",
        chosen_valid_until:
          grantedValidUntil ||
          (!ctx.notFound && !ctx.forbidden ? ctx.default_valid_until : ""),
        max_valid_until:
          !ctx.notFound && !ctx.forbidden ? ctx.max_valid_until : "",
        min_valid_until:
          !ctx.notFound && !ctx.forbidden ? ctx.min_valid_until : "",
        response_note: responseNote,
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    const count = result.consentIds?.length ?? 1;
    setFlashMessage(
      req,
      `Access request approved. ${count} consent${count === 1 ? "" : "s"} created. You can revoke access at any time below.`
    );
    return res.redirect(303, "/patient/consents");
  }
);

// 4f. Deny Access Request: POST /patient/requests/:requestId/deny (requires step-up)
patientRouter.post(
  "/patient/requests/:requestId/deny",
  requireRecentAuth(DEFAULT_STEP_UP_MAX_AGE_SECONDS),
  (req: PatientRequest, res) => {
    const patient = req.currentPatient!;
    const patientId = patient.patient_id;
    const requestId = Number(req.params.requestId);

    if (!verifyCsrfToken(req, req.body?.csrf_token)) {
      setFlashMessage(req, "Session expired. Please try again.");
      return res.redirect(
        303,
        Number.isInteger(requestId) && requestId > 0
          ? `/patient/requests/${requestId}/review`
          : "/patient/requests"
      );
    }

    if (!Number.isInteger(requestId) || requestId <= 0) {
      return res.status(404).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: null,
        error: "Access request not found.",
        request_view: null,
        records: [],
        groups: [],
        hospitals: [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: [],
        chosen_permission: "view",
        chosen_valid_until: "",
        max_valid_until: "",
        min_valid_until: "",
        response_note: "",
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    const responseNote = String(req.body?.response_note ?? "");

    const result = denyAccessRequest({
      patientUserId: patient.user_id,
      patientId,
      requestId,
      responseNote,
    });

    if (!result.success) {
      if (result.statusCode === 403) {
        return res.status(403).render("forbidden", {
          user: patient,
          csrf_token: createCsrfToken(req),
          message:
            result.error ??
            "Access denied: you can only respond to your own access requests.",
        });
      }

      const ctx = buildPatientReviewContext(patientId, requestId);
      res.locals.pending_requests_count = countPatientPendingRequests(patientId);

      return res.status(result.statusCode).render("patient_request_review", {
        user: patient,
        csrf_token: createCsrfToken(req),
        message: null,
        error: result.error ?? "Unable to deny access request.",
        request_view: !ctx.notFound && !ctx.forbidden ? ctx.request_view : null,
        records: !ctx.notFound && !ctx.forbidden ? ctx.records : [],
        groups: !ctx.notFound && !ctx.forbidden ? ctx.groups : [],
        hospitals: !ctx.notFound && !ctx.forbidden ? ctx.hospitals : [],
        record_types: ALLOWED_DOCUMENT_TYPES,
        selected_record_ids: [],
        chosen_permission:
          !ctx.notFound && !ctx.forbidden
            ? ctx.request_view.requested_permission
            : "view",
        chosen_valid_until:
          !ctx.notFound && !ctx.forbidden ? ctx.default_valid_until : "",
        max_valid_until:
          !ctx.notFound && !ctx.forbidden ? ctx.max_valid_until : "",
        min_valid_until:
          !ctx.notFound && !ctx.forbidden ? ctx.min_valid_until : "",
        response_note: responseNote,
        max_note_length: MAX_RESPONSE_NOTE_LENGTH,
      });
    }

    setFlashMessage(
      req,
      "Access request denied. No access was granted to your medical records."
    );
    return res.redirect(303, "/patient/requests");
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

    const actorName = actor ? actor.full_name : "Unknown User";
    const hospitalName = hospital ? hospital.hospital_name : "—";
    const recordTitle = record ? record.record_title : "—";

    return {
      actor_name: actorName,
      actor_role: actor ? actor.role : "unknown",
      actor_specialty:
        actor?.role === "doctor" ? actor.specialty || "General Practice" : null,
      hospital_name: hospitalName,
      record_title: recordTitle,
      action: entry.action,
      plain_english: describeAuditActionInPlainEnglish(
        entry.action,
        actorName,
        hospitalName,
        recordTitle,
        entry.access_result,
        entry.reason
      ),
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
