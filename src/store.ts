import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASE_DIR = path.resolve(__dirname, "..");
export const DEFAULT_STORE_FILE_PATH = path.resolve(
  BASE_DIR,
  "data",
  "store.json"
);

export type UserRole = "admin" | "doctor" | "patient";
export type ConsentPermission = "view" | "view_and_analyze";
export type ConsentStatus = "active" | "revoked" | "expired";
export type ComputedConsentStatus =
  | "Active"
  | "Scheduled"
  | "Expired"
  | "Revoked";
export type AccessResult = "allowed" | "denied";
export type MedicationStatus = "active" | "stopped" | "unknown";
export type DemographicField = "dob" | "sex" | "blood_group";
export type DiagnosisPolarity = "present" | "absent";
export type FlagReviewStatus = "acknowledged" | "verified_ok" | "dismissed";
export type AiFeedbackReason = "citation_wrong" | "not_helpful";
export type AccessRequestStatus =
  | "pending"
  | "approved"
  | "denied"
  | "cancelled"
  | "expired";

export type GroupGrantDerivedStatus =
  | "Active"
  | "Scheduled"
  | "Expired"
  | "Revoked"
  | "Partially revoked";

export interface RecordGroup {
  id: number;
  patientId: number;
  name: string;
  description: string | null;
  recordIds: number[];
  createdAt: string;
  updatedAt: string;
}

export interface GroupGrant {
  id: number;
  patientId: number;
  doctorId: number;
  groupId: number | null;
  selectionLabel: string;
  recordIdsSnapshot: number[];
  permission: ConsentPermission;
  validFrom: string;
  validUntil: string;
  consentIds: number[];
  createdAt: string;
  revokedAt: string | null;
}

export interface AccessRequest {
  id: number;
  doctorId: number;
  patientId: number;
  hospitalId: number;
  requestedPermission: ConsentPermission;
  requestedDurationDays: number;
  purpose: string;
  status: AccessRequestStatus;
  createdAt: string;
  expiresAt: string;
  respondedAt: string | null;
  responseNote: string | null;
  resultingConsentIds: number[];
  expiredLogged?: boolean;
}

export interface Hospital {
  hospital_id: number;
  hospital_name: string;
  hospital_code: string;
  address: string | null;
  created_at: string;
}

export interface User {
  user_id: number;
  hospital_id: number | null;
  full_name: string;
  email: string;
  password_hash: string;
  role: UserRole;
  specialty: string | null;
  is_active: number;
  must_change_password?: boolean;
  totpSecretEncrypted?: string | null;
  totpPendingSecretEncrypted?: string | null;
  totpEnabled?: boolean;
  totpEnrolledAt?: string | null;
  recoveryCodeHashes?: string[];
  lastTotpStep?: number | null;
  passwordHistoryHashes?: string[];
  created_at: string;
}

export interface UserSessionRecord {
  session_id: string;
  public_id: string;
  user_id: number;
  role: UserRole;
  created_at: string;
  created_at_ms: number;
  last_seen_at: string;
  last_seen_at_ms: number;
  idle_expires_at_ms: number;
  absolute_expires_at_ms: number;
  coarse_device: string;
  ip_prefix: string;
  step_up_verified_at_ms: number | null;
  revoked: boolean;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export interface LoginEventRecord {
  id: number;
  user_id: number;
  patient_id: number | null;
  outcome: "success" | "failed" | "locked";
  is_new_device: boolean;
  coarse_device: string;
  ip_prefix: string;
  occurred_at: string;
}

export interface Patient {
  patient_id: number;
  full_name: string;
  date_of_birth: string | null;
  gender: string | null;
  blood_group?: string | null;
  phone?: string | null;
  email?: string | null;
  created_at: string;
}

export interface PatientHospital {
  patient_id: number;
  hospital_id: number;
  local_patient_id: string;
  linked_at: string;
}

export interface PatientUserLink {
  patient_id: number;
  user_id: number;
  linked_at: string;
}

export interface MedicalRecord {
  record_id: number;
  patient_id: number;
  hospital_id: number;
  uploaded_by: number;
  record_title: string;
  record_type: string;
  file_name: string;
  file_path: string;
  record_date: string | null;
  uploaded_at: string;
  updated_at: string;
  extracted_text: string;
  staff_confirmed?: boolean;
  requires_explicit_consent?: boolean;
  is_withdrawn?: boolean;
  withdrawn_at?: string | null;
  withdrawn_by?: number | null;
  withdrawn_reason?: string | null;
}

export interface Observation {
  observation_id: number;
  record_id: number;
  patient_id: number;
  name: string;
  value: number;
  unit: string | null;
  reference_low: number | null;
  reference_high: number | null;
  observed_date: string | null;
  source_page: number | null;
  source_snippet: string;
  extracted_at: string;
  staff_confirmed?: boolean;
}

export interface Medication {
  medication_id: number;
  record_id: number;
  patient_id: number;
  drug_name: string;
  dose_value: number | null;
  dose_unit: string | null;
  frequency: string | null;
  status: MedicationStatus;
  document_date: string | null;
  source_page: number | null;
  source_snippet: string;
  extracted_at: string;
  staff_confirmed?: boolean;
}

export interface Allergy {
  allergy_id: number;
  record_id: number;
  patient_id: number;
  substance: string;
  is_nkda: boolean;
  reaction: string | null;
  document_date: string | null;
  source_page: number | null;
  source_snippet: string;
  extracted_at: string;
  staff_confirmed?: boolean;
}

export interface DemographicFact {
  demographic_id: number;
  record_id: number;
  patient_id: number;
  field: DemographicField;
  value: string;
  document_date: string | null;
  source_page: number | null;
  source_snippet: string;
  extracted_at: string;
  staff_confirmed?: boolean;
}

export interface DiagnosisFact {
  diagnosis_id: number;
  record_id: number;
  patient_id: number;
  condition: string;
  polarity: DiagnosisPolarity;
  document_date: string | null;
  source_page: number | null;
  source_snippet: string;
  extracted_at: string;
  staff_confirmed?: boolean;
}

/**
 * Stores ONLY per-doctor review decisions on contradiction flags.
 * Detected flags themselves are NEVER stored per patient; they are always
 * computed on demand from getAuthorizedRecords().
 */
export interface FlagReviewDecision {
  review_id: number;
  doctor_id: number;
  patient_id: number;
  flag_fingerprint: string;
  status: FlagReviewStatus;
  reason: string | null;
  decided_at: string;
}

/**
 * Stores per-statement doctor feedback on AI summary statements.
 * No patient content or raw statement text is stored — only the SHA-256 hash
 * of the statement text, doctor_id, patient_id, reason, and UTC timestamp.
 */
export interface AiStatementFeedback {
  feedback_id: number;
  statement_hash: string;
  doctor_id: number;
  patient_id: number;
  reason: AiFeedbackReason;
  created_at: string;
}

export interface PatientConsent {
  consent_id: number;
  patient_id: number;
  granted_to_hospital_id: number | null;
  granted_to_user_id: number | null;
  record_id: number | null;
  record_type: string | null;
  permission: ConsentPermission;
  status: ConsentStatus;
  granted_by_user_id: number;
  granted_at: string;
  valid_from: string;
  valid_until: string | null;
  revoked_at: string | null;
  groupGrantId?: number | null;
}

export interface AuditLog {
  audit_id: number;
  actor_user_id: number;
  actor_hospital_id: number | null;
  patient_id: number | null;
  record_id: number | null;
  action: string;
  access_result: AccessResult;
  reason: string | null;
  accessed_at: string;
}

export function utcNowIso(): string {
  return new Date().toISOString();
}

export interface NextIds {
  hospital: number;
  user: number;
  patient: number;
  record: number;
  observation: number;
  medication: number;
  allergy: number;
  demographic: number;
  diagnosis: number;
  flagReview: number;
  aiFeedback: number;
  consent: number;
  recordGroup: number;
  groupGrant: number;
  accessRequest: number;
  loginEvent: number;
  audit: number;
}

export interface DataStore {
  hospitals: Hospital[];
  users: User[];
  userSessions: UserSessionRecord[];
  loginEvents: LoginEventRecord[];
  patients: Patient[];
  patientHospitals: PatientHospital[];
  patientUserLinks: PatientUserLink[];
  medicalRecords: MedicalRecord[];
  observations: Observation[];
  medications: Medication[];
  allergies: Allergy[];
  demographics: DemographicFact[];
  diagnoses: DiagnosisFact[];
  flagReviews: FlagReviewDecision[];
  aiFeedback: AiStatementFeedback[];
  patientConsents: PatientConsent[];
  recordGroups: RecordGroup[];
  groupGrants: GroupGrant[];
  accessRequests: AccessRequest[];
  auditLogs: AuditLog[];
  nextIds: NextIds;
  initialized: boolean;
}

export type StoreLoadStatus =
  | "not_loaded"
  | "empty_new"
  | "loaded"
  | "recovered_from_corrupt";

export interface StoreLoadState {
  status: StoreLoadStatus;
  loaded_at: string | null;
  last_saved_at: string | null;
  backup_file: string | null;
  persistence_enabled: boolean;
}

const rawStore: DataStore = {
  hospitals: [],
  users: [],
  userSessions: [],
  loginEvents: [],
  patients: [],
  patientHospitals: [],
  patientUserLinks: [],
  medicalRecords: [],
  observations: [],
  medications: [],
  allergies: [],
  demographics: [],
  diagnoses: [],
  flagReviews: [],
  aiFeedback: [],
  patientConsents: [],
  recordGroups: [],
  groupGrants: [],
  accessRequests: [],
  auditLogs: [],
  nextIds: {
    hospital: 1,
    user: 1,
    patient: 1,
    record: 1,
    observation: 1,
    medication: 1,
    allergy: 1,
    demographic: 1,
    diagnosis: 1,
    flagReview: 1,
    aiFeedback: 1,
    consent: 1,
    recordGroup: 1,
    groupGrant: 1,
    accessRequest: 1,
    loginEvent: 1,
    audit: 1,
  },
  initialized: false,
};

let persistenceEnabled = false;
let configuredStorePath = DEFAULT_STORE_FILE_PATH;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let suppressAutoSave = false;

const storeLoadState: StoreLoadState = {
  status: "not_loaded",
  loaded_at: null,
  last_saved_at: null,
  backup_file: null,
  persistence_enabled: false,
};

function wrapMutable<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (value && typeof value === "object") {
        return wrapMutable(value as object);
      }
      return value;
    },
    set(obj, prop, value, receiver) {
      const result = Reflect.set(obj, prop, value, receiver);
      if (persistenceEnabled && !suppressAutoSave) {
        scheduleSaveStore();
      }
      return result;
    },
    deleteProperty(obj, prop) {
      const result = Reflect.deleteProperty(obj, prop);
      if (persistenceEnabled && !suppressAutoSave) {
        scheduleSaveStore();
      }
      return result;
    },
  });
}

export const store: DataStore = wrapMutable(rawStore);

function defaultNextIds(): NextIds {
  return {
    hospital: 1,
    user: 1,
    patient: 1,
    record: 1,
    observation: 1,
    medication: 1,
    allergy: 1,
    demographic: 1,
    diagnosis: 1,
    flagReview: 1,
    aiFeedback: 1,
    consent: 1,
    recordGroup: 1,
    groupGrant: 1,
    accessRequest: 1,
    loginEvent: 1,
    audit: 1,
  };
}

function clearRawStoreInPlace(): void {
  rawStore.hospitals = [];
  rawStore.users = [];
  rawStore.userSessions = [];
  rawStore.loginEvents = [];
  rawStore.patients = [];
  rawStore.patientHospitals = [];
  rawStore.patientUserLinks = [];
  rawStore.medicalRecords = [];
  rawStore.observations = [];
  rawStore.medications = [];
  rawStore.allergies = [];
  rawStore.demographics = [];
  rawStore.diagnoses = [];
  rawStore.flagReviews = [];
  rawStore.aiFeedback = [];
  rawStore.patientConsents = [];
  rawStore.recordGroups = [];
  rawStore.groupGrants = [];
  rawStore.accessRequests = [];
  rawStore.auditLogs = [];
  rawStore.nextIds = defaultNextIds();
  rawStore.initialized = true;
}

export function initializeStore(): void {
  suppressAutoSave = true;
  try {
    if (!Array.isArray(rawStore.hospitals)) rawStore.hospitals = [];
    if (!Array.isArray(rawStore.users)) rawStore.users = [];
    if (!Array.isArray(rawStore.userSessions)) rawStore.userSessions = [];
    if (!Array.isArray(rawStore.loginEvents)) rawStore.loginEvents = [];
    if (!Array.isArray(rawStore.patients)) rawStore.patients = [];
    if (!Array.isArray(rawStore.patientHospitals)) rawStore.patientHospitals = [];
    if (!Array.isArray(rawStore.patientUserLinks)) rawStore.patientUserLinks = [];
    if (!Array.isArray(rawStore.medicalRecords)) rawStore.medicalRecords = [];
    if (!Array.isArray(rawStore.observations)) rawStore.observations = [];
    if (!Array.isArray(rawStore.medications)) rawStore.medications = [];
    if (!Array.isArray(rawStore.allergies)) rawStore.allergies = [];
    if (!Array.isArray(rawStore.demographics)) rawStore.demographics = [];
    if (!Array.isArray(rawStore.diagnoses)) rawStore.diagnoses = [];
    if (!Array.isArray(rawStore.flagReviews)) rawStore.flagReviews = [];
    if (!Array.isArray(rawStore.aiFeedback)) rawStore.aiFeedback = [];
    if (!Array.isArray(rawStore.patientConsents)) rawStore.patientConsents = [];
    if (!Array.isArray(rawStore.recordGroups)) rawStore.recordGroups = [];
    if (!Array.isArray(rawStore.groupGrants)) rawStore.groupGrants = [];
    if (!Array.isArray(rawStore.accessRequests)) rawStore.accessRequests = [];
    if (!Array.isArray(rawStore.auditLogs)) rawStore.auditLogs = [];
    const defIds = defaultNextIds();
    rawStore.nextIds = {
      ...defIds,
      ...(rawStore.nextIds || {}),
    };
    rawStore.initialized = true;
  } finally {
    suppressAutoSave = false;
  }
}

export function resetStore(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  suppressAutoSave = true;
  try {
    clearRawStoreInPlace();
  } finally {
    suppressAutoSave = false;
  }
}

export function getStoreLoadState(): StoreLoadState {
  return {
    ...storeLoadState,
    persistence_enabled: persistenceEnabled,
  };
}

const REQUIRED_ARRAY_KEYS: (keyof Omit<DataStore, "nextIds" | "initialized">)[] =
  [
    "hospitals",
    "users",
    "userSessions",
    "loginEvents",
    "patients",
    "patientHospitals",
    "patientUserLinks",
    "medicalRecords",
    "observations",
    "medications",
    "allergies",
    "demographics",
    "diagnoses",
    "flagReviews",
    "aiFeedback",
    "patientConsents",
    "recordGroups",
    "groupGrants",
    "accessRequests",
    "auditLogs",
  ];

function isValidPersistedPayload(parsed: unknown): parsed is Partial<DataStore> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  // At least hospitals, users, patients, medicalRecords must be arrays
  for (const key of ["hospitals", "users", "patients", "medicalRecords"]) {
    if (!Array.isArray(obj[key])) {
      return false;
    }
  }
  for (const key of REQUIRED_ARRAY_KEYS) {
    if (obj[key] !== undefined && !Array.isArray(obj[key])) {
      return false;
    }
  }
  if (
    obj.nextIds !== undefined &&
    (typeof obj.nextIds !== "object" ||
      obj.nextIds === null ||
      Array.isArray(obj.nextIds))
  ) {
    return false;
  }
  return true;
}

/**
 * Atomically persist the current store to disk:
 * writes to a sibling temporary file first, then renames over the target path.
 */
export function saveStoreSync(filePath: string = configuredStorePath): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  const resolvedTarget = path.resolve(filePath);
  const dir = path.dirname(resolvedTarget);
  fs.mkdirSync(dir, { recursive: true });

  const tmpFile = `${resolvedTarget}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;

  const snapshot: DataStore = {
    hospitals: rawStore.hospitals,
    users: rawStore.users,
    userSessions: rawStore.userSessions,
    loginEvents: rawStore.loginEvents,
    patients: rawStore.patients,
    patientHospitals: rawStore.patientHospitals,
    patientUserLinks: rawStore.patientUserLinks,
    medicalRecords: rawStore.medicalRecords,
    observations: rawStore.observations,
    medications: rawStore.medications,
    allergies: rawStore.allergies,
    demographics: rawStore.demographics,
    diagnoses: rawStore.diagnoses,
    flagReviews: rawStore.flagReviews,
    aiFeedback: rawStore.aiFeedback,
    patientConsents: rawStore.patientConsents,
    recordGroups: rawStore.recordGroups,
    groupGrants: rawStore.groupGrants,
    accessRequests: rawStore.accessRequests,
    auditLogs: rawStore.auditLogs,
    nextIds: { ...rawStore.nextIds },
    initialized: true,
  };

  fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), "utf8");
  fs.renameSync(tmpFile, resolvedTarget);
  storeLoadState.last_saved_at = utcNowIso();
}

/**
 * Debounced atomic save to configuredStorePath.
 */
export function scheduleSaveStore(delayMs = 40): void {
  if (!persistenceEnabled) {
    return;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    try {
      saveStoreSync(configuredStorePath);
    } catch (err) {
      console.error("Failed to save store to disk:", err);
    }
  }, delayMs);
  if (typeof debounceTimer.unref === "function") {
    debounceTimer.unref();
  }
}

export function flushPendingStoreSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    saveStoreSync(configuredStorePath);
  }
}

/**
 * Load store from disk (`data/store.json` by default).
 * - If missing: starts empty (`status = "empty_new"`).
 * - If corrupt: copies to a timestamped backup file in the same directory,
 *   logs a clear warning, and starts empty (`status = "recovered_from_corrupt"`).
 * - If valid: populates all store collections (`status = "loaded"`).
 */
export function loadStoreFromDisk(
  filePath: string = configuredStorePath
): StoreLoadState {
  const resolvedTarget = path.resolve(filePath);
  configuredStorePath = resolvedTarget;

  suppressAutoSave = true;
  try {
    if (!fs.existsSync(resolvedTarget)) {
      clearRawStoreInPlace();
      storeLoadState.status = "empty_new";
      storeLoadState.loaded_at = utcNowIso();
      storeLoadState.backup_file = null;
      return getStoreLoadState();
    }

    let rawJson = "";
    let parsed: unknown = null;
    try {
      rawJson = fs.readFileSync(resolvedTarget, "utf8");
      parsed = JSON.parse(rawJson);
      if (!isValidPersistedPayload(parsed)) {
        throw new Error("Persisted store JSON failed schema validation.");
      }
    } catch (err) {
      const timestamp = utcNowIso().replace(/[:.]/g, "-");
      const backupPath = `${resolvedTarget}.corrupt.${timestamp}.bak`;
      try {
        fs.copyFileSync(resolvedTarget, backupPath);
      } catch (copyErr) {
        console.warn("Unable to write corrupt store backup:", copyErr);
      }
      console.warn(
        `[STORE WARNING] Corrupt store file detected at ${resolvedTarget} (${
          err instanceof Error ? err.message : String(err)
        }). Backed up to ${path.basename(backupPath)} and starting with an empty store.`
      );
      clearRawStoreInPlace();
      storeLoadState.status = "recovered_from_corrupt";
      storeLoadState.loaded_at = utcNowIso();
      storeLoadState.backup_file = path.basename(backupPath);
      return getStoreLoadState();
    }

    const valid = parsed as Partial<DataStore>;
    rawStore.hospitals = Array.isArray(valid.hospitals) ? valid.hospitals : [];
    rawStore.users = Array.isArray(valid.users) ? valid.users : [];
    rawStore.userSessions = Array.isArray(valid.userSessions)
      ? valid.userSessions
      : [];
    rawStore.loginEvents = Array.isArray(valid.loginEvents)
      ? valid.loginEvents
      : [];
    rawStore.patients = Array.isArray(valid.patients) ? valid.patients : [];
    rawStore.patientHospitals = Array.isArray(valid.patientHospitals)
      ? valid.patientHospitals
      : [];
    rawStore.patientUserLinks = Array.isArray(valid.patientUserLinks)
      ? valid.patientUserLinks
      : [];
    rawStore.medicalRecords = Array.isArray(valid.medicalRecords)
      ? valid.medicalRecords
      : [];
    rawStore.observations = Array.isArray(valid.observations)
      ? valid.observations
      : [];
    rawStore.medications = Array.isArray(valid.medications)
      ? valid.medications
      : [];
    rawStore.allergies = Array.isArray(valid.allergies) ? valid.allergies : [];
    rawStore.demographics = Array.isArray(valid.demographics)
      ? valid.demographics
      : [];
    rawStore.diagnoses = Array.isArray(valid.diagnoses) ? valid.diagnoses : [];
    rawStore.flagReviews = Array.isArray(valid.flagReviews)
      ? valid.flagReviews
      : [];
    rawStore.aiFeedback = Array.isArray(valid.aiFeedback)
      ? valid.aiFeedback
      : [];
    rawStore.patientConsents = Array.isArray(valid.patientConsents)
      ? valid.patientConsents
      : [];
    rawStore.recordGroups = Array.isArray(valid.recordGroups)
      ? valid.recordGroups
      : [];
    rawStore.groupGrants = Array.isArray(valid.groupGrants)
      ? valid.groupGrants
      : [];
    rawStore.accessRequests = Array.isArray(valid.accessRequests)
      ? valid.accessRequests
      : [];
    rawStore.auditLogs = Array.isArray(valid.auditLogs) ? valid.auditLogs : [];
    rawStore.nextIds = {
      ...defaultNextIds(),
      ...(valid.nextIds || {}),
    };
    rawStore.initialized = true;

    storeLoadState.status = "loaded";
    storeLoadState.loaded_at = utcNowIso();
    storeLoadState.backup_file = null;
    return getStoreLoadState();
  } finally {
    suppressAutoSave = false;
  }
}

export function enableDiskPersistence(
  filePath: string = DEFAULT_STORE_FILE_PATH
): StoreLoadState {
  configuredStorePath = path.resolve(filePath);
  const state = loadStoreFromDisk(configuredStorePath);
  persistenceEnabled = true;
  storeLoadState.persistence_enabled = true;
  return {
    ...state,
    persistence_enabled: true,
  };
}

export function setPersistenceEnabled(
  enabled: boolean,
  filePath?: string
): void {
  if (filePath) {
    configuredStorePath = path.resolve(filePath);
  }
  persistenceEnabled = enabled;
  storeLoadState.persistence_enabled = enabled;
}
