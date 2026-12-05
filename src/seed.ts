import {
  ConsentPermission,
  ConsentStatus,
  store,
  utcNowIso,
} from "./store.js";
import { hashPassword } from "./services/authService.js";
import { extractAndStoreRecordFacts } from "./services/documentProcessingService.js";

export interface SeedDemoOptions {
  primaryHospitalId: number;
  primaryHospitalName: string;
  primaryHospitalCode: string;
  patientFullName: string;
  patientEmail: string;
  patientPassword: string;
  staffPassword: string;
}

function getOrCreateHospital(
  hospitalName: string,
  hospitalCode: string,
  address: string | null
): number {
  const existing = store.hospitals.find(
    (h) => h.hospital_code === hospitalCode
  );
  if (existing) {
    return existing.hospital_id;
  }
  const id = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: id,
    hospital_name: hospitalName,
    hospital_code: hospitalCode,
    address,
    created_at: utcNowIso(),
  });
  return id;
}

function getOrCreateUser(params: {
  hospitalId: number | null;
  fullName: string;
  email: string;
  password: string;
  role: "admin" | "doctor" | "patient";
  specialty: string | null;
}): number {
  const normalizedEmail = params.email.trim().toLowerCase();
  const existing = store.users.find((u) => u.email === normalizedEmail);
  if (existing) {
    return existing.user_id;
  }
  const id = store.nextIds.user++;
  store.users.push({
    user_id: id,
    hospital_id: params.hospitalId,
    full_name: params.fullName,
    email: normalizedEmail,
    password_hash: hashPassword(params.password),
    role: params.role,
    specialty: params.specialty,
    is_active: 1,
    created_at: utcNowIso(),
  });
  return id;
}

function getOrCreatePatient(
  fullName: string,
  dateOfBirth: string,
  gender: string
): number {
  const existing = store.patients.find(
    (p) => p.full_name === fullName && p.date_of_birth === dateOfBirth
  );
  if (existing) {
    return existing.patient_id;
  }
  const id = store.nextIds.patient++;
  store.patients.push({
    patient_id: id,
    full_name: fullName,
    date_of_birth: dateOfBirth,
    gender,
    created_at: utcNowIso(),
  });
  return id;
}

function ensurePatientHospitalLink(
  patientId: number,
  hospitalId: number,
  localPatientId: string
): void {
  const exists = store.patientHospitals.some(
    (ph) => ph.patient_id === patientId && ph.hospital_id === hospitalId
  );
  if (!exists) {
    store.patientHospitals.push({
      patient_id: patientId,
      hospital_id: hospitalId,
      local_patient_id: localPatientId,
      linked_at: utcNowIso(),
    });
  }
}

function ensurePatientUserLink(patientId: number, userId: number): void {
  const exists = store.patientUserLinks.some(
    (l) => l.patient_id === patientId || l.user_id === userId
  );
  if (!exists) {
    store.patientUserLinks.push({
      patient_id: patientId,
      user_id: userId,
      linked_at: utcNowIso(),
    });
  }
}

function getOrCreateMedicalRecord(params: {
  patientId: number;
  hospitalId: number;
  uploadedBy: number;
  title: string;
  recordType: string;
  fileName: string;
  filePath: string;
  recordDate: string;
  extractedText: string;
}): number {
  const existing = store.medicalRecords.find(
    (r) =>
      r.patient_id === params.patientId &&
      r.hospital_id === params.hospitalId &&
      r.record_title === params.title
  );
  if (existing) {
    extractAndStoreRecordFacts(existing.record_id);
    return existing.record_id;
  }
  const now = utcNowIso();
  const id = store.nextIds.record++;
  store.medicalRecords.push({
    record_id: id,
    patient_id: params.patientId,
    hospital_id: params.hospitalId,
    uploaded_by: params.uploadedBy,
    record_title: params.title,
    record_type: params.recordType,
    file_name: params.fileName,
    file_path: params.filePath,
    record_date: params.recordDate,
    uploaded_at: now,
    updated_at: now,
    extracted_text: params.extractedText,
  });
  extractAndStoreRecordFacts(id);
  return id;
}

function ensureSeedConsent(params: {
  patientId: number;
  doctorUserId: number;
  recordId: number;
  permission: ConsentPermission;
  status: ConsentStatus;
  grantedByUserId: number;
  grantedAt: string;
  validFrom: string;
  validUntil: string | null;
  revokedAt: string | null;
}): number {
  const existing = store.patientConsents.find(
    (c) =>
      c.patient_id === params.patientId &&
      c.granted_to_user_id === params.doctorUserId &&
      c.record_id === params.recordId &&
      c.permission === params.permission &&
      c.status === params.status
  );
  if (existing) {
    return existing.consent_id;
  }
  const id = store.nextIds.consent++;
  store.patientConsents.push({
    consent_id: id,
    patient_id: params.patientId,
    granted_to_hospital_id: null,
    granted_to_user_id: params.doctorUserId,
    record_id: params.recordId,
    record_type: null,
    permission: params.permission,
    status: params.status,
    granted_by_user_id: params.grantedByUserId,
    granted_at: params.grantedAt,
    valid_from: params.validFrom,
    valid_until: params.validUntil,
    revoked_at: params.revokedAt,
  });
  return id;
}

function ensureSeedAuditLog(params: {
  actorUserId: number;
  actorHospitalId: number | null;
  patientId: number;
  recordId: number;
  action: string;
  accessResult: "allowed" | "denied";
  reason: string;
  accessedAt: string;
}): void {
  const exists = store.auditLogs.some(
    (a) =>
      a.actor_user_id === params.actorUserId &&
      a.patient_id === params.patientId &&
      a.record_id === params.recordId &&
      a.action === params.action &&
      a.reason === params.reason
  );
  if (!exists) {
    store.auditLogs.push({
      audit_id: store.nextIds.audit++,
      actor_user_id: params.actorUserId,
      actor_hospital_id: params.actorHospitalId,
      patient_id: params.patientId,
      record_id: params.recordId,
      action: params.action,
      access_result: params.accessResult,
      reason: params.reason,
      accessed_at: params.accessedAt,
    });
  }
}

/**
 * Idempotently seeds multi-hospital sample doctors, 6 dated patient reports
 * spanning 16 months with:
 *   - Longitudinal trends (falling Hemoglobin, rising Creatinine, stable Fasting Glucose, 2-point HbA1c)
 *   - Planted, realistic contradictions triggering R1, R3, R4, R5, R6, R8, and R9:
 *       * R1 (same-date conflict): Report 4 (2026-09-12, Hb 11.2 g/dL) vs Report 6 (2026-09-12, Hb 12.6 g/dL)
 *       * R3 (unit mismatch): Report 4 (Potassium 4.1 mmol/L) vs Report 6 (Potassium 4.2 mEq/L)
 *         and Report 1 (Vitamin D 32 ng/mL) vs Report 6 (Vitamin D 78 nmol/L)
 *       * R4 (allergy vs active med, HIGH): Report 1 (Allergy: Penicillin) vs Report 4 (Amoxicillin started)
 *       * R5 (NKDA vs allergy, HIGH): Report 1 (Allergy: Penicillin) vs Report 3 (No known drug allergies)
 *         [Report 3 is Scheduled for Partner Doctor, so Partner Doctor must NOT see R5!]
 *       * R6 (med status conflict): Report 2 (Lisinopril stopped) vs Report 4 (Lisinopril active)
 *       * R8 (demographic conflict, HIGH): Report 1 (Blood Group: O+) vs Report 3 (Blood Group: A+)
 *         [Report 3 is Scheduled for Partner Doctor, so Partner Doctor must NOT see R8!]
 *       * R9 (diagnosis polarity): Report 1 (No history of diabetes) vs Report 2 (Known case of diabetes)
 *         [softer wording], and Report 1 (History of anaemia) vs Report 3 (Denies anaemia) [Primary Doctor only]
 */
export function seedPatientPortalDemo(options: SeedDemoOptions): {
  patientUserId: number;
  patientId: number;
  partnerHospitalId: number;
  primaryDoctorId: number;
  partnerDoctorId: number;
  recordIds: number[];
} {
  const partnerCode =
    options.primaryHospitalCode === "HOSP002" ? "HOSP003" : "HOSP002";
  const partnerHospitalId = getOrCreateHospital(
    "Partner Regional Medical Center",
    partnerCode,
    "Regional Health District"
  );

  const primaryDoctorId = getOrCreateUser({
    hospitalId: options.primaryHospitalId,
    fullName: "Dr. Elena Vance",
    email: "doctor.primary@demo.local",
    password: options.staffPassword,
    role: "doctor",
    specialty: "Internal Medicine",
  });

  const partnerDoctorId = getOrCreateUser({
    hospitalId: partnerHospitalId,
    fullName: "Dr. Marcus Patel",
    email: "doctor.partner@demo.local",
    password: options.staffPassword,
    role: "doctor",
    specialty: "Cardiology",
  });

  const patientUserId = getOrCreateUser({
    hospitalId: null,
    fullName: options.patientFullName,
    email: options.patientEmail,
    password: options.patientPassword,
    role: "patient",
    specialty: null,
  });

  const patientId = getOrCreatePatient(
    options.patientFullName,
    "1994-06-15",
    "Female"
  );

  ensurePatientHospitalLink(patientId, options.primaryHospitalId, "P-1001");
  ensurePatientHospitalLink(patientId, partnerHospitalId, "PR-2001");
  ensurePatientUserLink(patientId, patientUserId);

  // Report 1: Jul 2025 (Primary Hospital) — Actively consented to Partner Doctor
  const record1Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: options.primaryHospitalId,
    uploadedBy: primaryDoctorId,
    title: "Baseline Comprehensive Lab Panel (Jul 2025)",
    recordType: "lab_report",
    fileName: "baseline_lab_2025_07.pdf",
    filePath: "uploads/baseline_lab_2025_07.pdf",
    recordDate: "2025-07-10",
    extractedText: `BASELINE COMPREHENSIVE LAB PANEL
Patient: ${options.patientFullName}
DOB: 1994-06-15
Sex: Female
Blood Group: O+
Hospital: ${options.primaryHospitalName}
Date: 2025-07-10

Allergy: Penicillin (hives and rash)
Diagnosis: History of anaemia. No history of diabetes.
Medication: Metformin 500 mg twice daily (active)
Medication: Lisinopril 10 mg once daily (active)

Hemoglobin: 14.2 g/dL (13.0 - 17.0)
Serum Creatinine: 0.92 mg/dL (0.70 - 1.30)
Fasting Glucose: 92 mg/dL (70 - 99)
Platelet Count: 242 K/uL (150 - 450)
White Blood Cell Count: 6.8 K/uL (4.5 - 11.0)
Vitamin D: 32 ng/mL (30 - 100)

Notes: Routine baseline hematology and renal panel. Patient reports good energy.`,
  });

  // Report 2: Nov 2025 (Partner Hospital) — Actively consented to Primary Doctor
  const record2Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: partnerHospitalId,
    uploadedBy: partnerDoctorId,
    title: "Cardiology & Renal Follow-Up (Nov 2025)",
    recordType: "consultation",
    fileName: "cardiology_renal_2025_11.pdf",
    filePath: "uploads/cardiology_renal_2025_11.pdf",
    recordDate: "2025-11-18",
    extractedText: `CARDIOLOGY & RENAL FOLLOW-UP
Patient: ${options.patientFullName}
DOB: 1994-06-15
Sex: Female
Blood Group: O+
Hospital: Partner Regional Medical Center
Date: 2025-11-18

Diagnosis: Known case of diabetes.
Medication: Lisinopril 10 mg once daily (stopped)

Blood Pressure: 122/78 mmHg
Hb: 13.4 g/dL (13.0 - 17.0)
Creatinine: 1.08 mg/dL (0.70 - 1.30)
Fasting Glucose: 94 mg/dL (70 - 99)
HbA1c: 5.4 % (4.0 - 5.6)

Notes: Normal sinus rhythm on ECG. Mild upward shift in creatinine noted for monitoring.`,
  });

  // Report 3: Apr 2026 (Primary Hospital) — Scheduled (future) consent for Partner Doctor (Primary Doctor ONLY!)
  const record3Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: options.primaryHospitalId,
    uploadedBy: primaryDoctorId,
    title: "Spring Hematology & Metabolic Panel (Apr 2026)",
    recordType: "lab_report",
    fileName: "spring_panel_2026_04.pdf",
    filePath: "uploads/spring_panel_2026_04.pdf",
    recordDate: "2026-04-06",
    extractedText: `SPRING HEMATOLOGY & METABOLIC PANEL
Patient: ${options.patientFullName}
DOB: 1994-06-15
Sex: Female
Blood Group: A+
Hospital: ${options.primaryHospitalName}
Date: 2026-04-06

Allergies: No known drug allergies
Diagnosis: Denies anaemia.

Haemoglobin: 12.1 g/dL (13.0 - 17.0) L
Serum Creatinine: 1.28 mg/dL (0.70 - 1.30)
Fasting Glucose: 93 mg/dL (70 - 99)
HbA1c: 5.5 % (4.0 - 5.6)

Notes: Mild fatigue reported during spring clinic visit; repeat blood count scheduled.`,
  });

  // Report 4: Sep 2026 (Primary Hospital) — Actively consented to Partner Doctor
  const record4Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: options.primaryHospitalId,
    uploadedBy: primaryDoctorId,
    title: "Autumn Comprehensive Blood Panel (Sep 2026)",
    recordType: "lab_report",
    fileName: "autumn_blood_panel_2026_09.pdf",
    filePath: "uploads/autumn_blood_panel_2026_09.pdf",
    recordDate: "2026-09-12",
    extractedText: `AUTUMN COMPREHENSIVE BLOOD PANEL
Patient: ${options.patientFullName}
Hospital: ${options.primaryHospitalName}
Date: 2026-09-12

Medication: Amoxicillin 500 mg three times daily (started)
Medication: Lisinopril 10 mg once daily (active)

Hemoglobin 11.2 g/dL (13.0 - 17.0) L
Creatinine: 1.48 mg/dL (0.70 - 1.30) H
Fasting Glucose: 95 mg/dL (70 - 99)
Platelet Count: 248 K/uL (150 - 450)
Potassium: 4.1 mmol/L (3.5 - 5.1)

Notes: Follow-up panel shows hemoglobin below reference interval and elevated serum creatinine.`,
  });

  // Report 5: Nov 2026 (Partner Hospital) — Expired consent for Primary Doctor
  const record5Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: partnerHospitalId,
    uploadedBy: partnerDoctorId,
    title: "Specialist Renal & Cardiac Review (Nov 2026)",
    recordType: "discharge_summary",
    fileName: "specialist_review_2026_11.pdf",
    filePath: "uploads/specialist_review_2026_11.pdf",
    recordDate: "2026-11-18",
    extractedText: `SPECIALIST RENAL & CARDIAC REVIEW
Patient: ${options.patientFullName}
Hospital: Partner Regional Medical Center
Date: 2026-11-18

Hemoglobin: 10.8 g/dL (13.0 - 17.0) L
Serum Creatinine: 1.56 mg/dL (0.70 - 1.30) H
Fasting Glucose: 94 mg/dL (70 - 99)

Notes: Specialist review document from partner center for longitudinal verification.`,
  });

  // Report 6: Sep 12, 2026 (Partner Hospital) — Same-date check actively consented to Primary Doctor (R1 + R3)
  const record6Id = getOrCreateMedicalRecord({
    patientId,
    hospitalId: partnerHospitalId,
    uploadedBy: partnerDoctorId,
    title: "Same-Day Urgent Care Lab Check (Sep 2026)",
    recordType: "lab_report",
    fileName: "urgent_care_check_2026_09.pdf",
    filePath: "uploads/urgent_care_check_2026_09.pdf",
    recordDate: "2026-09-12",
    extractedText: `SAME-DAY URGENT CARE LAB CHECK
Patient: ${options.patientFullName}
Hospital: Partner Regional Medical Center
Date: 2026-09-12

Hemoglobin: 12.6 g/dL (13.0 - 17.0) L
Potassium: 4.2 mEq/L (3.5 - 5.1)
Vitamin D: 78 nmol/L (75 - 250)

Notes: Point-of-care hematology and electrolyte panel drawn at partner urgent care.`,
  });

  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  // 1. Active view_and_analyze consent: Partner doctor -> Primary Report 1
  ensureSeedConsent({
    patientId,
    doctorUserId: partnerDoctorId,
    recordId: record1Id,
    permission: "view_and_analyze",
    status: "active",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 5 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 5 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 90 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 2. Active view consent: Partner doctor -> Primary Report 4
  ensureSeedConsent({
    patientId,
    doctorUserId: partnerDoctorId,
    recordId: record4Id,
    permission: "view",
    status: "active",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 4 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 4 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 60 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 3. Active view consent: Primary doctor -> Partner Report 2
  ensureSeedConsent({
    patientId,
    doctorUserId: primaryDoctorId,
    recordId: record2Id,
    permission: "view",
    status: "active",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 3 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 3 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 60 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 4. Active view consent: Primary doctor -> Partner Report 6 (enables R1 & R3 demo for Primary Doctor)
  ensureSeedConsent({
    patientId,
    doctorUserId: primaryDoctorId,
    recordId: record6Id,
    permission: "view",
    status: "active",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 3 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 3 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 60 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 5. Scheduled consent: Partner doctor -> Primary Report 3 starts in 2 days (excluded right now!)
  ensureSeedConsent({
    patientId,
    doctorUserId: partnerDoctorId,
    recordId: record3Id,
    permission: "view",
    status: "active",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 1 * dayMs).toISOString(),
    validFrom: new Date(nowMs + 2 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 32 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 6. Expired consent: Primary doctor -> Partner Report 5 expired 10 days ago
  ensureSeedConsent({
    patientId,
    doctorUserId: primaryDoctorId,
    recordId: record5Id,
    permission: "view",
    status: "expired",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 40 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 40 * dayMs).toISOString(),
    validUntil: new Date(nowMs - 10 * dayMs).toISOString(),
    revokedAt: null,
  });

  // 7. Revoked consent: Primary doctor -> Partner Report 5 previously revoked
  ensureSeedConsent({
    patientId,
    doctorUserId: primaryDoctorId,
    recordId: record5Id,
    permission: "view_and_analyze",
    status: "revoked",
    grantedByUserId: patientUserId,
    grantedAt: new Date(nowMs - 20 * dayMs).toISOString(),
    validFrom: new Date(nowMs - 20 * dayMs).toISOString(),
    validUntil: new Date(nowMs + 30 * dayMs).toISOString(),
    revokedAt: new Date(nowMs - 2 * dayMs).toISOString(),
  });

  // 8–10. Active view_and_analyze consents for Primary Doctor on Primary Reports 1, 3, and 4
  // (Partner Reports 2 & 6 deliberately remain view-only so they never enter AI analysis!)
  for (const analyzeRecordId of [record1Id, record3Id, record4Id]) {
    ensureSeedConsent({
      patientId,
      doctorUserId: primaryDoctorId,
      recordId: analyzeRecordId,
      permission: "view_and_analyze",
      status: "active",
      grantedByUserId: patientUserId,
      grantedAt: new Date(nowMs - 5 * dayMs).toISOString(),
      validFrom: new Date(nowMs - 5 * dayMs).toISOString(),
      validUntil: new Date(nowMs + 90 * dayMs).toISOString(),
      revokedAt: null,
    });
  }

  // Sample access log entries so /patient/access-log shows both allowed and denied events
  ensureSeedAuditLog({
    actorUserId: partnerDoctorId,
    actorHospitalId: partnerHospitalId,
    patientId,
    recordId: record1Id,
    action: "record_access",
    accessResult: "allowed",
    reason: "Valid patient consent found.",
    accessedAt: new Date(nowMs - 2 * dayMs).toISOString(),
  });

  ensureSeedAuditLog({
    actorUserId: primaryDoctorId,
    actorHospitalId: options.primaryHospitalId,
    patientId,
    recordId: record5Id,
    action: "record_access",
    accessResult: "denied",
    reason: "Patient consent has expired.",
    accessedAt: new Date(nowMs - 1 * dayMs).toISOString(),
  });

  return {
    patientUserId,
    patientId,
    partnerHospitalId,
    primaryDoctorId,
    partnerDoctorId,
    recordIds: [record1Id, record2Id, record3Id, record4Id, record5Id, record6Id],
  };
}
