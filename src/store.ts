export type UserRole = "admin" | "doctor" | "patient";
export type ConsentPermission = "view" | "view_and_analyze";
export type ConsentStatus = "active" | "revoked" | "expired";
export type AccessResult = "allowed" | "denied";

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
  is_active: number;
  created_at: string;
}

export interface Patient {
  patient_id: number;
  full_name: string;
  date_of_birth: string | null;
  gender: string | null;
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
  extracted_text: string;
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

export interface DataStore {
  hospitals: Hospital[];
  users: User[];
  patients: Patient[];
  patientHospitals: PatientHospital[];
  patientUserLinks: PatientUserLink[];
  medicalRecords: MedicalRecord[];
  patientConsents: PatientConsent[];
  auditLogs: AuditLog[];
  nextIds: {
    hospital: number;
    user: number;
    patient: number;
    record: number;
    consent: number;
    audit: number;
  };
  initialized: boolean;
}

export const store: DataStore = {
  hospitals: [],
  users: [],
  patients: [],
  patientHospitals: [],
  patientUserLinks: [],
  medicalRecords: [],
  patientConsents: [],
  auditLogs: [],
  nextIds: {
    hospital: 1,
    user: 1,
    patient: 1,
    record: 1,
    consent: 1,
    audit: 1,
  },
  initialized: false,
};

export function initializeStore(): void {
  store.initialized = true;
}
