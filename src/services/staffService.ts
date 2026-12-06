import {
  ComputedConsentStatus,
  Patient,
  store,
  utcNowIso,
} from "../store.js";
import {
  AuthenticatedUser,
  hashPassword,
  validatePasswordPolicy,
} from "./authService.js";
import { computeConsentStatus, writeAuditLog } from "./consentService.js";
import { getDoctorPendingRequestForPatient } from "./accessRequestService.js";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PHONE_PATTERN = /^[0-9+\-() .\s]{3,30}$/;

export const ALLOWED_SEX_VALUES = ["female", "male", "other"] as const;
export const ALLOWED_BLOOD_GROUPS = [
  "A+",
  "A-",
  "B+",
  "B-",
  "AB+",
  "AB-",
  "O+",
  "O-",
] as const;

export type DoctorPatientConsentSummary =
  | "No consent"
  | ComputedConsentStatus;

export interface DoctorHospitalPatientListItem {
  patient_id: number;
  full_name: string;
  date_of_birth: string | null;
  gender: string | null;
  blood_group: string | null;
  local_patient_id: string;
  linked_at: string;
  has_portal_login: boolean;
  consent_status: DoctorPatientConsentSummary;
  has_pending_request: boolean;
  pending_request_created_at: string | null;
}

export function isValidPastOrTodayIsoDate(dateStr: string): boolean {
  if (!ISO_DATE_PATTERN.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return false;
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  return dateStr <= todayIso && y >= 1900;
}

/**
 * Part A #1: Staff (doctors and hospital admins) can register a patient in THEIR OWN hospital.
 * Never allows cross-hospital creation or access.
 */
export function registerPatientInHospital(params: {
  actor: Pick<
    AuthenticatedUser,
    "user_id" | "role" | "hospital_id"
  >;
  targetHospitalId?: number;
  fullName: string;
  dateOfBirth: string;
  sex: string;
  bloodGroup?: string | null;
  phone?: string | null;
  email?: string | null;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  patient?: Patient;
  local_patient_id?: string;
} {
  const { actor } = params;
  if (
    !actor ||
    (actor.role !== "admin" && actor.role !== "doctor") ||
    !actor.hospital_id
  ) {
    return {
      success: false,
      statusCode: 403,
      error: "Only hospital staff (doctors or admins) may register patients.",
    };
  }

  if (
    params.targetHospitalId !== undefined &&
    params.targetHospitalId !== actor.hospital_id
  ) {
    writeAuditLog({
      actorUserId: actor.user_id,
      actorHospitalId: actor.hospital_id,
      patientId: null,
      recordId: null,
      action: "patient_registration_denied",
      accessResult: "denied",
      reason: `Cross-hospital patient registration blocked (attempted hospital_id=${params.targetHospitalId}).`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Access denied: staff cannot register patients in another hospital.",
    };
  }

  const hospital = store.hospitals.find(
    (h) => h.hospital_id === actor.hospital_id
  );
  if (!hospital) {
    return {
      success: false,
      statusCode: 400,
      error: "Staff hospital not found.",
    };
  }

  const fullName = (params.fullName ?? "").trim();
  const dateOfBirth = (params.dateOfBirth ?? "").trim();
  const sex = (params.sex ?? "").trim().toLowerCase();
  const bloodGroupRaw = (params.bloodGroup ?? "").trim().toUpperCase();
  const phoneRaw = (params.phone ?? "").trim();
  const emailRaw = (params.email ?? "").trim().toLowerCase();

  if (!fullName || fullName.length < 2 || fullName.length > 120) {
    return {
      success: false,
      statusCode: 400,
      error: "Patient full name is required (2 to 120 characters).",
    };
  }

  if (!isValidPastOrTodayIsoDate(dateOfBirth)) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Valid date of birth (YYYY-MM-DD, not in the future) is required.",
    };
  }

  if (
    !ALLOWED_SEX_VALUES.includes(
      sex as (typeof ALLOWED_SEX_VALUES)[number]
    )
  ) {
    return {
      success: false,
      statusCode: 400,
      error: "Sex must be one of: female, male, other.",
    };
  }

  if (
    bloodGroupRaw &&
    !ALLOWED_BLOOD_GROUPS.includes(
      bloodGroupRaw as (typeof ALLOWED_BLOOD_GROUPS)[number]
    )
  ) {
    return {
      success: false,
      statusCode: 400,
      error:
        "Blood group must be one of A+, A-, B+, B-, AB+, AB-, O+, O-, or left blank.",
    };
  }

  if (phoneRaw && (phoneRaw.length > 30 || !PHONE_PATTERN.test(phoneRaw))) {
    return {
      success: false,
      statusCode: 400,
      error: "Phone number must be 3 to 30 valid telephone characters.",
    };
  }

  if (emailRaw && (emailRaw.length > 254 || !EMAIL_PATTERN.test(emailRaw))) {
    return {
      success: false,
      statusCode: 400,
      error: "Please provide a valid email address or leave it blank.",
    };
  }

  const now = utcNowIso();
  const patientId = store.nextIds.patient++;
  const localPatientId = `${hospital.hospital_code}-PT-${String(
    patientId
  ).padStart(4, "0")}`;

  const patient: Patient = {
    patient_id: patientId,
    full_name: fullName,
    date_of_birth: dateOfBirth,
    gender: sex,
    blood_group: bloodGroupRaw || null,
    phone: phoneRaw || null,
    email: emailRaw || null,
    created_at: now,
  };

  store.patients.push(patient);
  store.patientHospitals.push({
    patient_id: patientId,
    hospital_id: hospital.hospital_id,
    local_patient_id: localPatientId,
    linked_at: now,
  });

  writeAuditLog({
    actorUserId: actor.user_id,
    actorHospitalId: actor.hospital_id,
    patientId,
    recordId: null,
    action: "patient_registered",
    accessResult: "allowed",
    reason: `Registered patient ${localPatientId} in hospital ${hospital.hospital_code}.`,
  });

  return {
    success: true,
    statusCode: 201,
    patient,
    local_patient_id: localPatientId,
  };
}

/**
 * Part A #2: Hospital admin creates a patient login linked to a patient record in their hospital
 * with a temporary password. Patient is forced to change the password on first login.
 */
export function createPatientLoginAccount(params: {
  admin: Pick<AuthenticatedUser, "user_id" | "role" | "hospital_id">;
  patientId: number;
  email: string;
  temporaryPassword: string;
}): {
  success: boolean;
  statusCode: number;
  error?: string;
  user_id?: number;
} {
  const { admin } = params;
  if (!admin || admin.role !== "admin" || !admin.hospital_id) {
    return {
      success: false,
      statusCode: 403,
      error: "Only a hospital administrator can provision patient portal logins.",
    };
  }

  const inHospital = store.patientHospitals.some(
    (ph) =>
      ph.patient_id === params.patientId &&
      ph.hospital_id === admin.hospital_id
  );
  const patient = store.patients.find(
    (p) => p.patient_id === params.patientId
  );

  if (!patient || !inHospital) {
    writeAuditLog({
      actorUserId: admin.user_id,
      actorHospitalId: admin.hospital_id,
      patientId: null,
      recordId: null,
      action: "patient_login_creation_denied",
      accessResult: "denied",
      reason: `Attempted to create login for patient_id=${params.patientId} outside admin hospital.`,
    });
    return {
      success: false,
      statusCode: 403,
      error: "Patient does not belong to your hospital.",
    };
  }

  const existingLink = store.patientUserLinks.find(
    (l) => l.patient_id === params.patientId
  );
  if (existingLink) {
    return {
      success: false,
      statusCode: 400,
      error: "This patient already has a linked portal login account.",
    };
  }

  const email = (params.email ?? "").trim().toLowerCase();
  const tempPassword = (params.temporaryPassword ?? "").trim();

  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return {
      success: false,
      statusCode: 400,
      error: "Please provide a valid email address for the patient login.",
    };
  }

  if (store.users.some((u) => u.email === email)) {
    return {
      success: false,
      statusCode: 400,
      error: "An account with that email address already exists.",
    };
  }

  const policy = validatePasswordPolicy({
    password: tempPassword,
    fullName: patient.full_name,
    email,
  });
  if (!policy.valid) {
    return {
      success: false,
      statusCode: 400,
      error:
        policy.error ??
        "Temporary password must contain at least 12 non-whitespace characters.",
    };
  }

  const now = utcNowIso();
  const newUserId = store.nextIds.user++;
  const passwordHash = hashPassword(tempPassword);

  store.users.push({
    user_id: newUserId,
    hospital_id: null,
    full_name: patient.full_name,
    email,
    password_hash: passwordHash,
    passwordHistoryHashes: [passwordHash],
    role: "patient",
    specialty: null,
    is_active: 1,
    must_change_password: true,
    totpSecretEncrypted: null,
    totpPendingSecretEncrypted: null,
    totpEnabled: false,
    totpEnrolledAt: null,
    recoveryCodeHashes: [],
    lastTotpStep: null,
    created_at: now,
  });

  store.patientUserLinks.push({
    patient_id: patient.patient_id,
    user_id: newUserId,
    linked_at: now,
  });

  if (!patient.email) {
    patient.email = email;
  }

  writeAuditLog({
    actorUserId: admin.user_id,
    actorHospitalId: admin.hospital_id,
    patientId: patient.patient_id,
    recordId: null,
    action: "patient_login_created",
    accessResult: "allowed",
    reason: `Provisioned patient portal login user_id=${newUserId} (temporary password requires change on first login).`,
  });

  return {
    success: true,
    statusCode: 201,
    user_id: newUserId,
  };
}

/**
 * Compute a doctor's current consent summary for a patient WITHOUT revealing
 * how many records exist or any record titles.
 */
export function computeDoctorPatientConsentSummary(
  doctorUserId: number,
  patientId: number,
  now: Date = new Date()
): DoctorPatientConsentSummary {
  const consents = store.patientConsents.filter((c) => {
    if (
      c.patient_id !== patientId ||
      c.granted_to_user_id !== doctorUserId
    ) {
      return false;
    }
    if (c.record_id !== null) {
      const rec = store.medicalRecords.find(
        (r) => r.record_id === c.record_id
      );
      if (!rec || rec.is_withdrawn) {
        return false;
      }
    }
    return true;
  });

  if (consents.length === 0) {
    return "No consent";
  }

  let hasActive = false;
  let hasScheduled = false;
  let hasExpired = false;
  let hasRevoked = false;

  for (const consent of consents) {
    const status = computeConsentStatus(consent, now);
    if (status === "Active") hasActive = true;
    else if (status === "Scheduled") hasScheduled = true;
    else if (status === "Expired") hasExpired = true;
    else if (status === "Revoked") hasRevoked = true;
  }

  if (hasActive) return "Active";
  if (hasScheduled) return "Scheduled";
  if (hasExpired) return "Expired";
  if (hasRevoked) return "Revoked";
  return "No consent";
}

/**
 * Part A #3: Doctor patient list in the doctor's own hospital, searchable by name,
 * showing the doctor's current consent status for that patient WITHOUT revealing
 * how many records exist.
 */
export function listHospitalPatientsForDoctor(params: {
  doctorUserId: number;
  searchQuery?: string;
}): DoctorHospitalPatientListItem[] {
  const doctor = store.users.find(
    (u) =>
      u.user_id === params.doctorUserId &&
      u.role === "doctor" &&
      u.is_active === 1
  );
  if (!doctor || !doctor.hospital_id) {
    return [];
  }

  const q = (params.searchQuery ?? "").trim().toLowerCase();
  const now = new Date();

  const items: DoctorHospitalPatientListItem[] = [];

  for (const ph of store.patientHospitals) {
    if (ph.hospital_id !== doctor.hospital_id) {
      continue;
    }
    const patient = store.patients.find(
      (p) => p.patient_id === ph.patient_id
    );
    if (!patient) {
      continue;
    }

    if (
      q &&
      !patient.full_name.toLowerCase().includes(q) &&
      !ph.local_patient_id.toLowerCase().includes(q)
    ) {
      continue;
    }

    const hasPortalLogin = store.patientUserLinks.some(
      (l) => l.patient_id === patient.patient_id
    );
    const pendingReq = getDoctorPendingRequestForPatient(
      doctor.user_id,
      patient.patient_id,
      now
    );

    items.push({
      patient_id: patient.patient_id,
      full_name: patient.full_name,
      date_of_birth: patient.date_of_birth ?? null,
      gender: patient.gender ?? null,
      blood_group: patient.blood_group ?? null,
      local_patient_id: ph.local_patient_id,
      linked_at: ph.linked_at,
      has_portal_login: hasPortalLogin,
      consent_status: computeDoctorPatientConsentSummary(
        doctor.user_id,
        patient.patient_id,
        now
      ),
      has_pending_request: Boolean(pendingReq),
      pending_request_created_at: pendingReq ? pendingReq.createdAt : null,
    });
  }

  items.sort((a, b) => a.full_name.localeCompare(b.full_name));
  return items;
}
