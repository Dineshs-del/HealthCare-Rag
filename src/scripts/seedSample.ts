import {
  DEFAULT_STORE_FILE_PATH,
  initializeStore,
  resetStore,
  saveStoreSync,
  store,
  utcNowIso,
} from "../store.js";
import { createInitialAccount } from "../services/authService.js";
import { extractAndStoreRecordFacts } from "../services/documentProcessingService.js";

/**
 * Developer-only CLI command (`npm run seed:sample`).
 * NEVER reachable from any HTTP route.
 * Populates data/store.json with clearly fictional teaching-hospital accounts,
 * patients, and longitudinal clinical reports including:
 *   - Rising 3-point HbA1c series (6.1% -> 6.6% -> 7.2%)
 *   - Same-date lab conflict (R1: Hemoglobin 11.2 g/dL vs 12.6 g/dL on 2026-09-12)
 *   - Penicillin allergy vs Amoxicillin active prescription (R4)
 *   - Active, scheduled, expired, and revoked consents
 */
function runSeedSample(): void {
  resetStore();
  initializeStore();

  const setup = createInitialAccount({
    hospitalName: "Fictional Teaching Hospital (Dev Fixture)",
    hospitalCode: "FTH001",
    fullName: "Dr. Clara Admin (Fictional Fixture)",
    email: "admin.fixture@fictional.local",
    password: "FixturePassword123!",
    seedPatientDemo: true,
    patientFullName: "Jordan Fictional-Patient",
    patientEmail: "patient.fixture@fictional.local",
    patientPassword: "FixturePassword123!",
  });

  if (!setup.success || !setup.user) {
    throw new Error(`Failed to initialize sample fixture: ${setup.error}`);
  }

  const primaryHospitalId = setup.user.hospital_id!;
  const primaryDoctor = store.users.find(
    (u) => u.email === "doctor.primary@demo.local"
  );
  const patientUser = store.users.find(
    (u) => u.email === "patient.fixture@fictional.local"
  );
  const patient = store.patients[0];

  if (primaryDoctor && patientUser && patient) {
    // Add a 3rd HbA1c point (7.2% on 2026-11-15) so HbA1c forms a 3-point rising series (6.1% -> 6.6% -> 7.2%)
    const now = utcNowIso();
    const hba1cRecordId = store.nextIds.record++;
    store.medicalRecords.push({
      record_id: hba1cRecordId,
      patient_id: patient.patient_id,
      hospital_id: primaryHospitalId,
      uploaded_by: primaryDoctor.user_id,
      record_title: "Fictional Follow-Up Metabolic & HbA1c Panel (Nov 2026)",
      record_type: "lab_report",
      file_name: "fictional_hba1c_nov_2026.txt",
      file_path: "",
      record_date: "2026-11-15",
      uploaded_at: now,
      updated_at: now,
      extracted_text: `FICTIONAL TEACHING HOSPITAL - METABOLIC FOLLOW-UP
Patient: Jordan Fictional-Patient
DOB: 1985-04-14
Sex: Female
Blood Group: O+
Record Date: 2026-11-15

LABORATORY OBSERVATIONS:
HbA1c: 7.2 % (4.0 - 5.6) H
Fasting Glucose: 108 mg/dL (70 - 99) H
Hemoglobin: 10.9 g/dL (12.0 - 16.0) L
Creatinine: 1.58 mg/dL (0.60 - 1.10) H

CURRENT MEDICATIONS:
- Lisinopril 10 mg once daily (continued)

CLINICAL NOTES:
Fictional development fixture report demonstrating rising HbA1c trend.`,
    });
    extractAndStoreRecordFacts(hba1cRecordId);

    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    store.patientConsents.push({
      consent_id: store.nextIds.consent++,
      patient_id: patient.patient_id,
      granted_to_hospital_id: null,
      granted_to_user_id: primaryDoctor.user_id,
      record_id: hba1cRecordId,
      record_type: null,
      permission: "view_and_analyze",
      status: "active",
      granted_by_user_id: patientUser.user_id,
      granted_at: now,
      valid_from: new Date(nowMs - 2 * dayMs).toISOString(),
      valid_until: new Date(nowMs + 90 * dayMs).toISOString(),
      revoked_at: null,
    });
  }

  saveStoreSync(DEFAULT_STORE_FILE_PATH);

  console.log("==============================================================");
  console.log("FICTIONAL SAMPLE FIXTURE SEEDED TO data/store.json");
  console.log("==============================================================");
  console.log("Hospital:       Fictional Teaching Hospital (FTH001)");
  console.log("Admin Login:    admin.fixture@fictional.local / FixturePassword123!");
  console.log("Primary Doctor: doctor.primary@demo.local     / FixturePassword123!");
  console.log("Partner Doctor: doctor.partner@demo.local     / FixturePassword123!");
  console.log("Patient Login:  patient.fixture@fictional.local / FixturePassword123!");
  console.log("Records Seeded:", store.medicalRecords.length);
  console.log("==============================================================");
}

runSeedSample();
