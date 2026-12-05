import assert from "node:assert/strict";
import { initializeStore, resetStore, store, utcNowIso } from "../store.js";
import { createInitialAccount, hashPassword } from "../services/authService.js";
import { revokeConsent } from "../services/consentService.js";
import {
  extractAllergiesFromText,
  extractAndStoreRecordFacts,
  extractDemographicsFromText,
  extractDiagnosesFromText,
  extractMedicationsFromText,
  processAllMedicalRecords,
} from "../services/documentProcessingService.js";
import {
  getDoctorPatientFlags,
  saveFlagReviewDecision,
} from "../services/contradictionService.js";

function findUserByEmail(email: string) {
  const user = store.users.find((u) => u.email === email.toLowerCase());
  assert.ok(user, `Expected user ${email}`);
  return user;
}

function findPatientIdForUserEmail(email: string): number {
  const user = findUserByEmail(email);
  const link = store.patientUserLinks.find((l) => l.user_id === user.user_id);
  assert.ok(link, `Expected patient link for ${email}`);
  return link.patient_id;
}

function setupCleanDoctorAndPatient() {
  resetStore();
  initializeStore();

  const hId = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: hId,
    hospital_name: "Clean Clinic",
    hospital_code: "CLN01",
    address: null,
    created_at: utcNowIso(),
  });

  const docId = store.nextIds.user++;
  store.users.push({
    user_id: docId,
    hospital_id: hId,
    full_name: "Dr. Clean Check",
    email: "doctor.clean@clinic.test",
    password_hash: hashPassword("CleanDocPassword123!"),
    role: "doctor",
    specialty: "Internal Medicine",
    is_active: 1,
    created_at: utcNowIso(),
  });

  const pId = store.nextIds.patient++;
  store.patients.push({
    patient_id: pId,
    full_name: "Alex Clean",
    date_of_birth: "1990-01-01",
    gender: "Female",
    created_at: utcNowIso(),
  });

  store.patientHospitals.push({
    patient_id: pId,
    hospital_id: hId,
    local_patient_id: "C-1",
    linked_at: utcNowIso(),
  });

  return { hospitalId: hId, doctorId: docId, patientId: pId };
}

function addRecord(params: {
  patientId: number;
  hospitalId: number;
  uploadedBy: number;
  title: string;
  recordDate: string;
  text: string;
}): number {
  const now = utcNowIso();
  const id = store.nextIds.record++;
  store.medicalRecords.push({
    record_id: id,
    patient_id: params.patientId,
    hospital_id: params.hospitalId,
    uploaded_by: params.uploadedBy,
    record_title: params.title,
    record_type: "lab_report",
    file_name: `rec_${id}.pdf`,
    file_path: `uploads/rec_${id}.pdf`,
    record_date: params.recordDate,
    uploaded_at: now,
    updated_at: now,
    extracted_text: params.text,
  });
  extractAndStoreRecordFacts(id);
  return id;
}

function seedDemoWorkspace() {
  resetStore();
  initializeStore();

  const setup = createInitialAccount({
    hospitalName: "Central City Hospital",
    hospitalCode: "CCH01",
    fullName: "System Admin",
    email: "admin@central.test",
    password: "AdminTestPassword123!",
    seedPatientDemo: true,
    patientFullName: "Jordan Taylor",
    patientEmail: "jordan.taylor@patient.test",
    patientPassword: "PatientTestPassword123!",
  });
  assert.equal(setup.success, true);

  // Add second primary-hospital doctor for per-doctor review isolation tests
  const primaryHospital = store.hospitals.find((h) => h.hospital_code === "CCH01")!;
  store.users.push({
    user_id: store.nextIds.user++,
    hospital_id: primaryHospital.hospital_id,
    full_name: "Dr. Sam Colleague",
    email: "doctor.colleague@demo.local",
    password_hash: hashPassword("ColleaguePass123!"),
    role: "doctor",
    specialty: "Internal Medicine",
    is_active: 1,
    created_at: utcNowIso(),
  });

  // Add third unrelated hospital + doctor with zero consents
  const extHospId = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: extHospId,
    hospital_name: "External Valley Clinic",
    hospital_code: "EVC99",
    address: null,
    created_at: utcNowIso(),
  });
  store.users.push({
    user_id: store.nextIds.user++,
    hospital_id: extHospId,
    full_name: "Dr. External Zero",
    email: "doctor.noconsent@external.test",
    password_hash: hashPassword("ExternalPass123!"),
    role: "doctor",
    specialty: "Family Medicine",
    is_active: 1,
    created_at: utcNowIso(),
  });
}

// ---------- Positive & Negative Tests for EVERY Rule R1–R10 ----------

function testRuleR1SameDateObservationConflict() {
  // Positive
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Morning Lab",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 11.0 g/dL (13.0 - 17.0)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Afternoon Lab",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 12.8 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.ok(res.all_flags.some((f) => f.rule_id === "R1"), "R1 positive should trigger");
  }
  // Negative (within 5% / min tolerance)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Morning Lab",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 13.5 g/dL (13.0 - 17.0)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Afternoon Lab",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 13.7 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(
      res.all_flags.some((f) => f.rule_id === "R1"),
      false,
      "R1 negative should not trigger within tolerance"
    );
  }
  console.log("PASS: R1 positive & negative");
}

function testRuleR2ImplausibleChange() {
  // Positive: 4.5 g/dL hemoglobin jump in 2 days
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Day 1 Lab",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 14.5 g/dL (13.0 - 17.0)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Day 3 Lab",
      recordDate: "2026-08-03",
      text: "Hemoglobin: 10.0 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.ok(res.all_flags.some((f) => f.rule_id === "R2"), "R2 positive should trigger");
  }
  // Negative: normal gradual decline across 4 months (must NOT trigger R2)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Jan Lab",
      recordDate: "2026-01-10",
      text: "Hemoglobin: 14.2 g/dL (13.0 - 17.0)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "May Lab",
      recordDate: "2026-05-10",
      text: "Hemoglobin: 11.0 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(
      res.all_flags.some((f) => f.rule_id === "R2"),
      false,
      "R2 negative must not flag gradual trend across months"
    );
  }
  console.log("PASS: R2 positive & negative");
}

function testRuleR3UnitMismatch() {
  // Positive (both exact documented conversion and non-converted incompatible units)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Lab A",
      recordDate: "2026-07-01",
      text: "Hemoglobin: 13.5 g/dL (13.0 - 17.0)\nVitamin D: 32 ng/mL (30 - 100)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Lab B",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 135 g/L (130 - 170)\nVitamin D: 80 nmol/L (75 - 250)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r3Flags = res.all_flags.filter((f) => f.rule_id === "R3");
    assert.equal(r3Flags.length, 2, "Expected R3 flags for both Hemoglobin and Vitamin D");
    const hbFlag = r3Flags.find((f) => f.title.toLowerCase().includes("hemoglobin"))!;
    const vitDFlag = r3Flags.find((f) => f.title.toLowerCase().includes("vitamin d"))!;
    assert.ok(
      hbFlag.neutral_description.includes("Converted using documented"),
      "Exact conversion should disclose when converted"
    );
    assert.ok(
      vitDFlag.neutral_description.includes("No automatic unit conversion was applied"),
      "Incompatible units without exact conversion should state no auto-conversion"
    );
  }
  // Negative (consistent units)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Lab A",
      recordDate: "2026-07-01",
      text: "Hemoglobin: 13.5 g/dL (13.0 - 17.0)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Lab B",
      recordDate: "2026-08-01",
      text: "Hemoglobin: 13.1 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R3"), false);
  }
  console.log("PASS: R3 positive & negative");
}

function testRuleR4AllergyVsMedication() {
  // Positive: Penicillin allergy + later active Amoxicillin (drug class map) -> High severity
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Intake Note",
      recordDate: "2026-05-01",
      text: "Allergy: Penicillin (hives)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic Visit",
      recordDate: "2026-06-01",
      text: "Medication: Amoxicillin 500 mg three times daily (started)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r4 = res.all_flags.find((f) => f.rule_id === "R4");
    assert.ok(r4, "R4 positive should trigger on penicillin class match");
    assert.equal(r4.severity, "high");
  }
  // Negative: stopped medication or unrelated drug must NOT trigger R4
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Intake Note",
      recordDate: "2026-05-01",
      text: "Allergy: Penicillin (hives)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic Visit",
      recordDate: "2026-06-01",
      text: "Medication: Metformin 500 mg twice daily (active)\nMedication: Amoxicillin 500 mg three times daily (discontinued)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R4"), false);
  }
  console.log("PASS: R4 positive & negative");
}

function testRuleR5AllergyStatementConflict() {
  // Positive: NKDA in one record, specific allergy in another
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 1",
      recordDate: "2026-05-01",
      text: "Allergy: Sulfa (rash)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 2",
      recordDate: "2026-06-01",
      text: "Allergies: No known drug allergies",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r5 = res.all_flags.find((f) => f.rule_id === "R5");
    assert.ok(r5 && r5.severity === "high");
  }
  // Negative: both records agree on NKDA
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 1",
      recordDate: "2026-05-01",
      text: "Allergies: NKDA",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 2",
      recordDate: "2026-06-01",
      text: "No known drug allergies",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R5"), false);
  }
  console.log("PASS: R5 positive & negative");
}

function testRuleR6MedicationStatusConflict() {
  // Positive: stopped earlier -> active later
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Visit 1",
      recordDate: "2026-05-01",
      text: "Medication: Lisinopril 10 mg once daily (stopped)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Visit 2",
      recordDate: "2026-06-01",
      text: "Medication: Lisinopril 10 mg once daily (active)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.ok(res.all_flags.some((f) => f.rule_id === "R6"));
  }
  // Negative: active earlier -> stopped later is normal chronological discontinuation
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Visit 1",
      recordDate: "2026-05-01",
      text: "Medication: Lisinopril 10 mg once daily (active)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Visit 2",
      recordDate: "2026-06-01",
      text: "Medication: Lisinopril 10 mg once daily (discontinued)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R6"), false);
  }
  console.log("PASS: R6 positive & negative");
}

function testRuleR7DoseConflict() {
  // Positive: different dose within 30 days with no dose-change wording
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic A",
      recordDate: "2026-06-01",
      text: "Medication: Metformin 500 mg twice daily (active)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic B",
      recordDate: "2026-06-15",
      text: "Medication: Metformin 1000 mg twice daily (active)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.ok(res.all_flags.some((f) => f.rule_id === "R7"));
  }
  // Negative: explicit "dose increased" wording suppresses R7
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic A",
      recordDate: "2026-06-01",
      text: "Medication: Metformin 500 mg twice daily (active)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Clinic B",
      recordDate: "2026-06-15",
      text: "Medication: Metformin 1000 mg twice daily (active) - dose increased due to glucose trend.",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R7"), false);
  }
  console.log("PASS: R7 positive & negative");
}

function testRuleR8DemographicConflict() {
  // Positive: Blood Group O+ vs A+ -> High severity
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Record A",
      recordDate: "2026-05-01",
      text: "DOB: 1994-06-15\nSex: Female\nBlood Group: O+",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Record B",
      recordDate: "2026-06-01",
      text: "DOB: 1994-06-15\nSex: Female\nBlood Group: A+",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r8 = res.all_flags.find((f) => f.rule_id === "R8");
    assert.ok(r8 && r8.severity === "high");
  }
  // Negative: matching demographics
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Record A",
      recordDate: "2026-05-01",
      text: "DOB: 1994-06-15\nSex: F\nBlood Type: O positive",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Record B",
      recordDate: "2026-06-01",
      text: "Date of Birth: 15/06/1994\nGender: Female\nBlood Group: O+",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R8"), false);
  }
  console.log("PASS: R8 positive & negative");
}

function testRuleR9DiagnosisPolarityConflict() {
  // Positive (both date directions)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Earlier Note",
      recordDate: "2026-01-10",
      text: "Diagnosis: No history of diabetes. History of asthma.",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Later Note",
      recordDate: "2026-06-10",
      text: "Diagnosis: Known case of diabetes. Denies asthma.",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r9Flags = res.all_flags.filter((f) => f.rule_id === "R9");
    assert.equal(r9Flags.length, 2);
    const dmFlag = r9Flags.find((f) => f.title.toLowerCase().includes("diabetes"))!;
    const asthmaFlag = r9Flags.find((f) => f.title.toLowerCase().includes("asthma"))!;
    assert.ok(
      dmFlag.title.toLowerCase().includes("possibly outdated or newly diagnosed"),
      "Later present after earlier absent must use softer wording"
    );
    assert.ok(
      asthmaFlag.title.toLowerCase().includes("conflicting"),
      "Later absent after earlier present must flag as conflicting"
    );
  }
  // Negative (consistent polarity)
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 1",
      recordDate: "2026-01-10",
      text: "Known case of hypertension.",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Note 2",
      recordDate: "2026-06-10",
      text: "History of hypertension.",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R9"), false);
  }
  console.log("PASS: R9 positive & negative");
}

function testRuleR10PotentiallyOutdatedInfo() {
  // Positive: medication & allergy > 180 days older than latest record
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Old Intake",
      recordDate: "2025-01-01",
      text: "Allergy: Latex (rash)\nMedication: Omeprazole 20 mg once daily (active)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Recent Lab",
      recordDate: "2026-01-15",
      text: "Hemoglobin: 14.0 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    const r10Flags = res.all_flags.filter((f) => f.rule_id === "R10");
    assert.equal(r10Flags.length, 2, "Expected R10 for both outdated med list and allergy statement");
    for (const flag of r10Flags) {
      assert.ok(
        flag.title.toLowerCase().includes("may be outdated"),
        "R10 must be labelled 'may be outdated'"
      );
      assert.equal(flag.neutral_description.toLowerCase().includes("wrong"), false);
    }
  }
  // Negative: medication & allergy updated within 180 days
  {
    const { hospitalId, doctorId, patientId } = setupCleanDoctorAndPatient();
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Intake",
      recordDate: "2026-04-01",
      text: "Allergies: NKDA\nMedication: Omeprazole 20 mg once daily (active)",
    });
    addRecord({
      patientId,
      hospitalId,
      uploadedBy: doctorId,
      title: "Recent Lab",
      recordDate: "2026-06-01",
      text: "Hemoglobin: 14.0 g/dL (13.0 - 17.0)",
    });
    const res = getDoctorPatientFlags(doctorId, patientId);
    assert.equal(res.all_flags.some((f) => f.rule_id === "R10"), false);
  }
  console.log("PASS: R10 positive & negative");
}

// ---------- Security, Consent, Revocation, Reviews, Audit, Extraction ----------

function testNonConsentedEvidenceNeverReturnedOrCountedAndRevocationImmediate() {
  seedDemoWorkspace();
  const primaryDoc = findUserByEmail("doctor.primary@demo.local");
  const partnerDoc = findUserByEmail("doctor.partner@demo.local");
  const externalDoc = findUserByEmail("doctor.noconsent@external.test");
  const patientUser = findUserByEmail("jordan.taylor@patient.test");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  // 1. External doctor with 0 consents sees 0 flags, 0 count, null patient_name
  const extFlags = getDoctorPatientFlags(externalDoc.user_id, patientId);
  assert.equal(extFlags.total_count, 0);
  assert.equal(extFlags.open_count, 0);
  assert.equal(extFlags.patient_name, null);

  // 2. Primary doctor sees R1, R3, R4, R5, R6, R8, R9 (Report 3 belongs to primary hospital)
  const primaryFlags = getDoctorPatientFlags(primaryDoc.user_id, patientId);
  const primaryRules = new Set(primaryFlags.all_flags.map((f) => f.rule_id));
  for (const rule of ["R1", "R3", "R4", "R5", "R6", "R8", "R9"] as const) {
    assert.ok(primaryRules.has(rule), `Primary doctor should see planted rule ${rule}`);
  }

  // 3. Partner doctor has NO active consent on Report 3 (Scheduled) -> MUST NOT see R5 or R8!
  const partnerBefore = getDoctorPatientFlags(partnerDoc.user_id, patientId);
  const partnerRulesBefore = new Set(partnerBefore.all_flags.map((f) => f.rule_id));
  assert.ok(partnerRulesBefore.has("R1"), "Partner doctor should see R1 (Reports 4 & 6)");
  assert.ok(partnerRulesBefore.has("R4"), "Partner doctor should see R4 (Reports 1 & 4)");
  assert.ok(partnerRulesBefore.has("R6"), "Partner doctor should see R6 (Reports 2 & 4)");
  assert.equal(
    partnerRulesBefore.has("R5"),
    false,
    "Partner doctor MUST NOT see R5 depending on scheduled Report 3"
  );
  assert.equal(
    partnerRulesBefore.has("R8"),
    false,
    "Partner doctor MUST NOT see R8 depending on scheduled Report 3"
  );
  assert.equal(
    JSON.stringify(partnerBefore).includes("Spring Hematology"),
    false,
    "Unauthorised scheduled Report 3 must never leak into partner flags payload"
  );

  // 4. Revoke consent on Report 1 -> R4 (Penicillin vs Amoxicillin) & R9 (diabetes) vanish IMMEDIATELY for Partner Doctor!
  const report1 = store.medicalRecords.find((r) =>
    r.record_title.includes("Baseline Comprehensive Lab Panel")
  )!;
  const consent1 = store.patientConsents.find(
    (c) =>
      c.patient_id === patientId &&
      c.record_id === report1.record_id &&
      c.granted_to_user_id === partnerDoc.user_id &&
      c.status === "active"
  )!;
  revokeConsent({
    patientUserId: patientUser.user_id,
    patientId,
    consentId: consent1.consent_id,
  });

  const partnerAfter = getDoctorPatientFlags(partnerDoc.user_id, patientId);
  const partnerRulesAfter = new Set(partnerAfter.all_flags.map((f) => f.rule_id));
  assert.equal(
    partnerRulesAfter.has("R4"),
    false,
    "Revoking Report 1 must immediately remove R4 for Partner Doctor"
  );
  assert.equal(
    partnerRulesAfter.has("R9"),
    false,
    "Revoking Report 1 must immediately remove R9 (diabetes) for Partner Doctor"
  );
  assert.ok(
    partnerAfter.open_count < partnerBefore.open_count,
    "Open flag count must immediately decrease after consent revocation"
  );

  console.log(
    "PASS: non-consented records never leak into flags/counts and revocation removes dependent flags immediately"
  );
}

function testPerDoctorReviewsDismissReasonAndFingerprintInvalidation() {
  seedDemoWorkspace();
  const doc1 = findUserByEmail("doctor.primary@demo.local");
  const doc2 = findUserByEmail("doctor.colleague@demo.local");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  const doc1Flags = getDoctorPatientFlags(doc1.user_id, patientId);
  const targetFlag = doc1Flags.all_flags.find((f) => f.rule_id === "R8")!;
  assert.ok(targetFlag, "Expected R8 flag");

  // Dismiss without reason -> MUST be rejected
  const emptyDismiss = saveFlagReviewDecision({
    doctorUserId: doc1.user_id,
    patientId,
    flagFingerprint: targetFlag.fingerprint,
    status: "dismissed",
    reason: "   ",
  });
  assert.equal(emptyDismiss.success, false, "Dismiss without reason must fail");

  // Dismiss WITH reason -> succeeds for doc1 ONLY
  const okDismiss = saveFlagReviewDecision({
    doctorUserId: doc1.user_id,
    patientId,
    flagFingerprint: targetFlag.fingerprint,
    status: "dismissed",
    reason: "Verified O+ with blood bank lab slip.",
  });
  assert.equal(okDismiss.success, true);

  // Verify doc1 sees it as reviewed/dismissed, while doc2 STILL sees it as open!
  const doc1After = getDoctorPatientFlags(doc1.user_id, patientId);
  const doc1Target = doc1After.all_flags.find(
    (f) => f.fingerprint === targetFlag.fingerprint
  )!;
  assert.equal(doc1Target.review?.status, "dismissed");
  assert.equal(doc1Target.review?.reason, "Verified O+ with blood bank lab slip.");

  const doc2After = getDoctorPatientFlags(doc2.user_id, patientId);
  const doc2Target = doc2After.all_flags.find(
    (f) => f.fingerprint === targetFlag.fingerprint
  )!;
  assert.equal(
    doc2Target.review,
    null,
    "Doctor 1 review decision must NOT affect Doctor 2"
  );

  // Modify underlying record (change Blood Group A+ to B+ in Report 3 and re-process) -> fingerprint changes -> reappears as open for doc1!
  const report3 = store.medicalRecords.find((r) =>
    r.record_title.includes("Spring Hematology")
  )!;
  report3.extracted_text = report3.extracted_text.replace(
    "Blood Group: A+",
    "Blood Group: B+"
  );
  extractAndStoreRecordFacts(report3.record_id);

  const doc1AfterChange = getDoctorPatientFlags(doc1.user_id, patientId);
  const newR8 = doc1AfterChange.all_flags.find((f) => f.rule_id === "R8")!;
  assert.ok(newR8, "Expected updated R8 flag");
  assert.notEqual(
    newR8.fingerprint,
    targetFlag.fingerprint,
    "Changing underlying evidence must change fingerprint"
  );
  assert.equal(
    newR8.review,
    null,
    "Changed flag with new fingerprint must reappear as open/unreviewed"
  );

  // Verify audit logs recorded flag views and review actions (both denied & allowed)
  assert.ok(
    store.auditLogs.some(
      (a) => a.actor_user_id === doc1.user_id && a.action === "flags_viewed"
    ),
    "Expected flags_viewed audit log"
  );
  assert.ok(
    store.auditLogs.some(
      (a) =>
        a.actor_user_id === doc1.user_id &&
        a.action === "flag_review_saved" &&
        a.access_result === "denied"
    ),
    "Expected denied audit log for empty-reason dismissal"
  );
  assert.ok(
    store.auditLogs.some(
      (a) =>
        a.actor_user_id === doc1.user_id &&
        a.action === "flag_review_saved" &&
        a.access_result === "allowed"
    ),
    "Expected allowed audit log for valid dismissal"
  );

  console.log(
    "PASS: per-doctor reviews, required dismiss reason, fingerprint invalidation, and audit logs"
  );
}

function testExtractionParsersGarbageSkippingAndIdempotency() {
  const sample = `
    Patient: Demo Test
    DOB: 1988-03-22
    Sex: Male
    Blood Group: AB-
    Allergy: Penicillin (anaphylaxis)
    Allergies: No known drug allergies
    Medication: Glucophage 500 mg twice daily (continue)
    Medication: Lipitor 20 mg nightly (discontinued)
    Diagnosis: Known case of type 2 diabetes. Denies asthma.
    Garbage line ### 12345 random text without clinical structure
  `;

  const meds = extractMedicationsFromText(sample);
  assert.equal(meds.length, 2, "Should extract Metformin and Atorvastatin and NOT Penicillin allergy");
  assert.equal(meds[0].drug_name, "metformin");
  assert.equal(meds[0].dose_value, 500);
  assert.equal(meds[0].dose_unit, "mg");
  assert.equal(meds[0].frequency, "twice daily");
  assert.equal(meds[0].status, "active");
  assert.equal(meds[1].drug_name, "atorvastatin");
  assert.equal(meds[1].status, "stopped");

  const allergies = extractAllergiesFromText(sample);
  assert.equal(allergies.length, 2);
  assert.equal(allergies[0].substance, "penicillin");
  assert.equal(allergies[0].reaction, "anaphylaxis");
  assert.equal(allergies[1].is_nkda, true);

  const demos = extractDemographicsFromText(sample);
  assert.equal(demos.length, 3);
  assert.ok(demos.some((d) => d.field === "dob" && d.value === "1988-03-22"));
  assert.ok(demos.some((d) => d.field === "sex" && d.value === "male"));
  assert.ok(demos.some((d) => d.field === "blood_group" && d.value === "AB-"));

  const dxs = extractDiagnosesFromText(sample);
  assert.equal(dxs.length, 2);
  assert.ok(dxs.some((d) => d.condition === "diabetes" && d.polarity === "present"));
  assert.ok(dxs.some((d) => d.condition === "asthma" && d.polarity === "absent"));

  // Re-processing idempotency check
  seedDemoWorkspace();
  const run1 = processAllMedicalRecords();
  const counts1 = {
    obs: store.observations.length,
    meds: store.medications.length,
    allergies: store.allergies.length,
    demos: store.demographics.length,
    dxs: store.diagnoses.length,
  };
  const run2 = processAllMedicalRecords();
  const counts2 = {
    obs: store.observations.length,
    meds: store.medications.length,
    allergies: store.allergies.length,
    demos: store.demographics.length,
    dxs: store.diagnoses.length,
  };
  assert.deepEqual(counts1, counts2, "Re-processing must never duplicate any extracted table");
  assert.deepEqual(run1, run2);

  console.log("PASS: structured extractors skip garbage and re-processing is idempotent");
}

function runAll() {
  testRuleR1SameDateObservationConflict();
  testRuleR2ImplausibleChange();
  testRuleR3UnitMismatch();
  testRuleR4AllergyVsMedication();
  testRuleR5AllergyStatementConflict();
  testRuleR6MedicationStatusConflict();
  testRuleR7DoseConflict();
  testRuleR8DemographicConflict();
  testRuleR9DiagnosisPolarityConflict();
  testRuleR10PotentiallyOutdatedInfo();
  testNonConsentedEvidenceNeverReturnedOrCountedAndRevocationImmediate();
  testPerDoctorReviewsDismissReasonAndFingerprintInvalidation();
  testExtractionParsersGarbageSkippingAndIdempotency();
  console.log("\nALL 13 CONTRADICTION DETECTION TEST SUITES PASSED!");
}

runAll();
