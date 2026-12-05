import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getStoreLoadState,
  initializeStore,
  loadStoreFromDisk,
  resetStore,
  saveStoreSync,
  store,
  utcNowIso,
} from "../store.js";
import {
  createInitialAccount,
  hashPassword,
} from "../services/authService.js";
import {
  createPatientLoginAccount,
  registerPatientInHospital,
} from "../services/staffService.js";
import {
  buildIntakeExtractionPreview,
  confirmAndSaveIntakeRecord,
  extractTextFromPdfBuffer,
  withdrawMedicalRecord,
} from "../services/recordIntakeService.js";
import {
  grantRecordConsent,
  revokeConsent,
} from "../services/consentService.js";
import {
  getAuthorizedRecords,
  getPatientOwnedRecord,
} from "../services/recordService.js";
import {
  clearBm25IndexCache,
  searchAuthorizedPatientRecords,
} from "../services/bm25Service.js";
import { buildPatientLongitudinalTimeline } from "../services/timelineService.js";
import {
  ContradictionFlag,
  getDoctorPatientFlags,
} from "../services/contradictionService.js";
import { extractAndStoreRecordFacts } from "../services/documentProcessingService.js";
import {
  clearAiSummaryCache,
  EvidencePackItem,
  generatePatientAiSummary,
  resetAiRateLimiter,
  setLLMProviderOverrideForTests,
} from "../services/aiSummaryService.js";

function buildValidPdfBuffer(withText: boolean): Buffer {
  const objects: string[] = [];
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

  if (withText) {
    const streamData =
      "BT /F1 12 Tf 72 720 Td (Hemoglobin: 11.4 g/dL (13.0 - 17.0) L) Tj ET";
    objects.push(
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n"
    );
    objects.push(
      `4 0 obj\n<< /Length ${Buffer.byteLength(streamData, "utf8")} >>\nstream\n${streamData}\nendstream\nendobj\n`
    );
    objects.push(
      "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
    );
  } else {
    objects.push(
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n"
    );
  }

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, "utf8");
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(body + xref + trailer, "utf8");
}

function setupCleanHospitalWorkspace() {
  resetStore();
  clearBm25IndexCache();
  clearAiSummaryCache();
  resetAiRateLimiter();
  setLLMProviderOverrideForTests(null);
  initializeStore();

  const init = createInitialAccount({
    hospitalName: "Metro General Hospital",
    hospitalCode: "MGH01",
    fullName: "Admin Alice",
    email: "admin@mgh.org",
    password: "AdminStrongPassword123!",
    seedPatientDemo: false,
  });
  assert.equal(init.success, true);

  const adminUser = store.users.find((u) => u.email === "admin@mgh.org")!;
  const hospitalId = adminUser.hospital_id!;
  const now = utcNowIso();

  const doctorId = store.nextIds.user++;
  store.users.push({
    user_id: doctorId,
    hospital_id: hospitalId,
    full_name: "Dr. Gregory House",
    email: "house@mgh.org",
    password_hash: hashPassword("DoctorStrongPassword123!"),
    role: "doctor",
    specialty: "Internal Medicine",
    is_active: 1,
    must_change_password: false,
    created_at: now,
  });

  const secondDoctorId = store.nextIds.user++;
  store.users.push({
    user_id: secondDoctorId,
    hospital_id: hospitalId,
    full_name: "Dr. Lisa Cuddy",
    email: "cuddy@mgh.org",
    password_hash: hashPassword("DoctorStrongPassword123!"),
    role: "doctor",
    specialty: "Endocrinology",
    is_active: 1,
    must_change_password: false,
    created_at: now,
  });

  const doctorUser = store.users.find((u) => u.email === "house@mgh.org")!;
  const secondDoctorUser = store.users.find((u) => u.email === "cuddy@mgh.org")!;

  const patReg = registerPatientInHospital({
    actor: {
      user_id: doctorUser.user_id,
      role: doctorUser.role,
      hospital_id: hospitalId,
    },
    fullName: "Elena Vance",
    dateOfBirth: "1984-06-15",
    sex: "Female",
    bloodGroup: "A+",
    phone: "555-0144",
    email: "elena.vance@example.org",
  });
  assert.equal(patReg.success, true);

  const patientId = patReg.patient!.patient_id;
  const loginReg = createPatientLoginAccount({
    admin: {
      user_id: adminUser.user_id,
      role: adminUser.role,
      hospital_id: hospitalId,
    },
    patientId,
    email: "elena.vance@example.org",
    temporaryPassword: "TempPatientPassword123!",
  });
  assert.equal(loginReg.success, true);

  const patientUser = store.users.find(
    (u) => u.email === "elena.vance@example.org"
  )!;

  return {
    hospitalId,
    adminUser,
    doctorUser,
    secondDoctorUser,
    patientId,
    patientUser,
  };
}

function testIntakeRecordInvisibleWithoutConsentThenAppearsOnGrantAndVanishesOnRevoke() {
  const { hospitalId, doctorUser, patientId, patientUser } =
    setupCleanHospitalWorkspace();

  const doctorActor = {
    user_id: doctorUser.user_id,
    role: doctorUser.role,
    hospital_id: hospitalId,
  };

  const rawText1 = `OUTPATIENT LAB & CLINIC NOTE
Patient: Elena Vance
Date: 2026-01-10
Blood Group: A+
Allergy: Penicillin (reaction: hives)
Medication: Lisinopril 10 mg daily
Diagnosis: Hypertension
Hemoglobin: 13.8 g/dL (12.0 - 16.0)
Creatinine: 0.92 mg/dL (0.60 - 1.20)`;

  const preview1 = buildIntakeExtractionPreview({
    actor: doctorActor,
    patientId,
    recordTitle: "January Baseline Lab Panel",
    recordType: "lab_report",
    recordDate: "2026-01-10",
    content: rawText1,
  });
  assert.equal(preview1.success, true);
  assert.ok(preview1.preview);

  const saved1 = confirmAndSaveIntakeRecord({
    actor: doctorActor,
    patientId,
    recordTitle: "January Baseline Lab Panel",
    recordType: "lab_report",
    recordDate: "2026-01-10",
    content: rawText1,
    observations: preview1.preview!.observations,
    medications: preview1.preview!.medications,
    allergies: preview1.preview!.allergies,
    demographics: preview1.preview!.demographics,
    diagnoses: preview1.preview!.diagnoses,
  });
  assert.equal(saved1.success, true);
  const record1Id = saved1.record!.record_id;

  // Add a second record with elevated creatinine + conflicting Penicillin allergy/Amoxicillin prescription
  const rawText2 = `FOLLOW-UP LAB & PRESCRIPTION
Patient: Elena Vance
Date: 2026-03-15
Current Medication: Amoxicillin 500 mg TID (active)
Hemoglobin: 10.9 g/dL (12.0 - 16.0) L
Creatinine: 1.55 mg/dL (0.60 - 1.20) H`;

  const preview2 = buildIntakeExtractionPreview({
    actor: doctorActor,
    patientId,
    recordTitle: "March Follow-Up Labs & Rx",
    recordType: "prescription",
    recordDate: "2026-03-15",
    content: rawText2,
  });
  assert.equal(preview2.success, true);

  const saved2 = confirmAndSaveIntakeRecord({
    actor: doctorActor,
    patientId,
    recordTitle: "March Follow-Up Labs & Rx",
    recordType: "prescription",
    recordDate: "2026-03-15",
    content: rawText2,
    observations: preview2.preview!.observations,
    medications: preview2.preview!.medications,
    allergies: preview2.preview!.allergies,
    demographics: preview2.preview!.demographics,
    diagnoses: preview2.preview!.diagnoses,
  });
  assert.equal(saved2.success, true);
  const record2Id = saved2.record!.record_id;

  // Verify audit log recorded record_intake_created with content_sha256 and NEVER raw clinical text
  const intakeLogs = store.auditLogs.filter(
    (l) => l.action === "record_intake_created"
  );
  assert.equal(intakeLogs.length, 2);
  assert.ok(intakeLogs[0].reason?.includes("content_sha256="));
  assert.equal(intakeLogs[0].reason?.includes("Lisinopril"), false);

  // 1. Before consent: EVEN the uploading same-hospital doctor must see 0 records
  assert.equal(
    getAuthorizedRecords(doctorUser.user_id, patientId, "view").length,
    0,
    "Newly confirmed intake records must be invisible to doctors before patient grants consent"
  );
  assert.equal(
    searchAuthorizedPatientRecords(
      doctorUser.user_id,
      patientId,
      "Hemoglobin Lisinopril",
      10
    ).results.length,
    0
  );
  assert.equal(
    buildPatientLongitudinalTimeline(doctorUser.user_id, patientId)
      .authorized_records.length,
    0
  );
  assert.equal(
    getDoctorPatientFlags(doctorUser.user_id, patientId, { filter: "all" })
      .authorized_records_count,
    0
  );

  // 2. Patient grants consent on both records
  const validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const c1 = grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: record1Id,
    doctorUserId: doctorUser.user_id,
    permission: "view_and_analyze",
    validUntil,
  });
  const c2 = grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: record2Id,
    doctorUserId: doctorUser.user_id,
    permission: "view_and_analyze",
    validUntil,
  });
  assert.equal(c1.success, true);
  assert.equal(c2.success, true);
  if (!c2.success) {
    throw new Error("Expected c2 consent grant to succeed");
  }

  // Now doctor sees both records in BM25 search, timeline, and contradiction flags
  const authRecords = getAuthorizedRecords(doctorUser.user_id, patientId, "view");
  assert.equal(authRecords.length, 2);

  const searchAfterGrant = searchAuthorizedPatientRecords(
    doctorUser.user_id,
    patientId,
    "Lisinopril Hemoglobin",
    10
  );
  assert.ok(searchAfterGrant.results.length >= 1);

  const timelineAfterGrant = buildPatientLongitudinalTimeline(
    doctorUser.user_id,
    patientId
  );
  assert.equal(timelineAfterGrant.authorized_records.length, 2);
  assert.ok(
    timelineAfterGrant.series.some(
      (s) => s.name === "hemoglobin" && s.point_count === 2
    )
  );

  const flagsAfterGrant = getDoctorPatientFlags(
    doctorUser.user_id,
    patientId,
    { filter: "all" }
  );
  assert.equal(flagsAfterGrant.authorized_records_count, 2);
  assert.ok(
    flagsAfterGrant.all_flags.some((f: ContradictionFlag) => f.rule_id === "R4"),
    "Expected R4 Penicillin allergy vs Amoxicillin flag across the two consented intake records"
  );

  // 3. Patient revokes consent on Record 2 -> immediately disappears from search, timeline, and flags
  const revokeRes = revokeConsent({
    patientUserId: patientUser.user_id,
    patientId,
    consentId: c2.consent_id,
  });
  assert.equal(revokeRes.success, true);

  assert.equal(
    getAuthorizedRecords(doctorUser.user_id, patientId, "view").length,
    1
  );
  const searchAfterRevoke = searchAuthorizedPatientRecords(
    doctorUser.user_id,
    patientId,
    "Amoxicillin",
    10
  );
  assert.equal(searchAfterRevoke.results.length, 0);

  const flagsAfterRevoke = getDoctorPatientFlags(
    doctorUser.user_id,
    patientId,
    { filter: "all" }
  );
  assert.equal(
    flagsAfterRevoke.all_flags.some((f: ContradictionFlag) => f.rule_id === "R4"),
    false,
    "Cross-record R4 flag must disappear immediately when Record 2 consent is revoked"
  );

  console.log(
    "PASS: intake record is invisible before consent, appears in search/timeline/flags after consent, and disappears on revocation"
  );
}

async function testEditedRemovedAndManualReviewRowsAreSavedAndUsedEverywhere() {
  const { hospitalId, doctorUser, patientId, patientUser } =
    setupCleanHospitalWorkspace();

  const doctorActor = {
    user_id: doctorUser.user_id,
    role: doctorUser.role,
    hospital_id: hospitalId,
  };

  const rawText = `CLINICAL LAB REPORT
Date: 2026-02-01
Hemoglobin: 19.9 g/dL (12.0 - 16.0)
Fasting Glucose: 88 mg/dL (70 - 99)
Medication: Metformin 500 mg BID`;

  const previewRes = buildIntakeExtractionPreview({
    actor: doctorActor,
    patientId,
    recordTitle: "February Lab Report",
    recordType: "lab_report",
    recordDate: "2026-02-01",
    content: rawText,
  });
  assert.equal(previewRes.success, true);

  // Staff edits Hemoglobin from 19.9 -> 13.4, removes Fasting Glucose, and manually adds Potassium 4.2 mmol/L
  const editedObservations = previewRes
    .preview!.observations.filter((o) => o.name !== "fasting glucose")
    .map((o) =>
      o.name === "hemoglobin"
        ? {
            ...o,
            value: 13.4,
            source_snippet: "Hemoglobin: 13.4 g/dL (staff verified)",
          }
        : o
    );

  editedObservations.push({
    name: "potassium",
    value: 4.2,
    unit: "mmol/L",
    reference_low: 3.5,
    reference_high: 5.1,
    observed_date: "2026-02-01",
    source_page: 1,
    source_snippet: "Potassium: 4.2 mmol/L (3.5 - 5.1)",
  });

  const saved1 = confirmAndSaveIntakeRecord({
    actor: doctorActor,
    patientId,
    recordTitle: "February Lab Report",
    recordType: "lab_report",
    recordDate: "2026-02-01",
    content: rawText,
    observations: editedObservations,
    medications: [], // staff removed Metformin row
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.equal(saved1.success, true);
  const record1Id = saved1.record!.record_id;

  // Re-running extractAndStoreRecordFacts without forceReextract must NOT overwrite staff-confirmed edits
  extractAndStoreRecordFacts(record1Id);

  const storedObs = store.observations.filter((o) => o.record_id === record1Id);
  assert.equal(storedObs.length, 2);
  assert.equal(
    storedObs.find((o) => o.name === "hemoglobin")?.value,
    13.4,
    "Edited Hemoglobin value (13.4) must be preserved"
  );
  assert.equal(
    storedObs.some((o) => o.name === "fasting glucose"),
    false,
    "Removed Fasting Glucose row must not be saved"
  );
  assert.equal(
    storedObs.find((o) => o.name === "potassium")?.value,
    4.2,
    "Manually added Potassium observation must be saved"
  );
  assert.equal(
    store.medications.filter((m) => m.record_id === record1Id).length,
    0,
    "Removed medication row must not be saved"
  );

  // Add a second record on 2026-04-01 with Potassium 4.9 mmol/L so timeline plots Potassium
  const saved2 = confirmAndSaveIntakeRecord({
    actor: doctorActor,
    patientId,
    recordTitle: "April Follow-Up Panel",
    recordType: "lab_report",
    recordDate: "2026-04-01",
    content: "Potassium: 4.9 mmol/L (3.5 - 5.1)\nHemoglobin: 13.5 g/dL (12.0 - 16.0)",
    observations: [
      {
        name: "potassium",
        value: 4.9,
        unit: "mmol/L",
        reference_low: 3.5,
        reference_high: 5.1,
        observed_date: "2026-04-01",
        source_page: 1,
        source_snippet: "Potassium: 4.9 mmol/L (3.5 - 5.1)",
      },
      {
        name: "hemoglobin",
        value: 13.5,
        unit: "g/dL",
        reference_low: 12.0,
        reference_high: 16.0,
        observed_date: "2026-04-01",
        source_page: 1,
        source_snippet: "Hemoglobin: 13.5 g/dL (12.0 - 16.0)",
      },
    ],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.equal(saved2.success, true);
  const record2Id = saved2.record!.record_id;

  const validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: record1Id,
    doctorUserId: doctorUser.user_id,
    permission: "view_and_analyze",
    validUntil,
  });
  grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: record2Id,
    doctorUserId: doctorUser.user_id,
    permission: "view_and_analyze",
    validUntil,
  });

  const timeline = buildPatientLongitudinalTimeline(
    doctorUser.user_id,
    patientId
  );
  const kSeries = timeline.series.find((s) => s.name === "potassium");
  assert.ok(kSeries, "Manually added Potassium must appear in timeline series");
  assert.equal(kSeries.points[0].value, 4.2);

  const hbSeries = timeline.series.find((s) => s.name === "hemoglobin");
  assert.ok(hbSeries);
  assert.equal(hbSeries.points[0].value, 13.4);

  // Verify AI summary evidence pack uses the staff-confirmed values
  const prevProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = "fake";
  try {
    const aiRes = await generatePatientAiSummary({
      doctorUserId: doctorUser.user_id,
      patientId,
      question: "Summarise this patient's history",
    });
    assert.equal(aiRes.status, "ok");
    const allSnippets = aiRes.evidence_pack
      .map((e: EvidencePackItem) => e.raw_snippet)
      .join(" | ");
    assert.ok(
      allSnippets.includes("4.2"),
      "AI evidence pack must include manually added Potassium reading"
    );
  } finally {
    if (prevProvider === undefined) {
      delete process.env.AI_PROVIDER;
    } else {
      process.env.AI_PROVIDER = prevProvider;
    }
  }

  console.log(
    "PASS: edited, removed, and manually added review rows are saved and used by timeline, flags, and AI summaries"
  );
}

function testWithdrawnRecordsDisappearForDoctorsAndShowWithdrawnToPatient() {
  const {
    hospitalId,
    doctorUser,
    secondDoctorUser,
    patientId,
    patientUser,
  } = setupCleanHospitalWorkspace();

  const doctorActor = {
    user_id: doctorUser.user_id,
    role: doctorUser.role,
    hospital_id: hospitalId,
  };
  const secondDoctorActor = {
    user_id: secondDoctorUser.user_id,
    role: secondDoctorUser.role,
    hospital_id: hospitalId,
  };

  const saved = confirmAndSaveIntakeRecord({
    actor: doctorActor,
    patientId,
    recordTitle: "Draft Clinic Note Uploaded in Error",
    recordType: "clinic_note",
    recordDate: "2026-02-15",
    content: "Hemoglobin: 12.6 g/dL (12.0 - 16.0)",
    observations: [
      {
        name: "hemoglobin",
        value: 12.6,
        unit: "g/dL",
        reference_low: 12.0,
        reference_high: 16.0,
        observed_date: "2026-02-15",
        source_page: 1,
        source_snippet: "Hemoglobin: 12.6 g/dL (12.0 - 16.0)",
      },
    ],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.equal(saved.success, true);
  const recordId = saved.record!.record_id;

  const validUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId,
    doctorUserId: doctorUser.user_id,
    permission: "view_and_analyze",
    validUntil,
  });

  assert.equal(
    getAuthorizedRecords(doctorUser.user_id, patientId, "view").length,
    1
  );

  // Another staff member who did NOT upload the record cannot withdraw it
  const wrongUserWithdraw = withdrawMedicalRecord({
    actor: secondDoctorActor,
    recordId,
    reason: "Try withdrawing someone else's upload",
  });
  assert.equal(wrongUserWithdraw.success, false);
  assert.equal(wrongUserWithdraw.statusCode, 403);

  // Empty reason is rejected
  const emptyReasonWithdraw = withdrawMedicalRecord({
    actor: doctorActor,
    recordId,
    reason: "   ",
  });
  assert.equal(emptyReasonWithdraw.success, false);

  // Uploading staff member withdraws with valid reason
  const withdrawRes = withdrawMedicalRecord({
    actor: doctorActor,
    recordId,
    reason: "Uploaded wrong patient attachment",
  });
  assert.equal(withdrawRes.success, true);

  // Immediately excluded from getAuthorizedRecords for doctors
  assert.equal(
    getAuthorizedRecords(doctorUser.user_id, patientId, "view").length,
    0,
    "Withdrawn record must disappear immediately for doctors"
  );

  // Still visible to the patient as withdrawn with reason
  const patientView = getPatientOwnedRecord(patientId, recordId);
  assert.ok(patientView, "Expected patient to still view their withdrawn record");
  assert.equal(patientView.is_withdrawn, true);
  assert.equal(
    patientView.withdrawn_reason,
    "Uploaded wrong patient attachment"
  );

  // Audit log entry exists
  assert.ok(
    store.auditLogs.some(
      (l) =>
        l.record_id === recordId &&
        l.action === "record_withdrawn" &&
        l.actor_user_id === doctorUser.user_id
    )
  );

  console.log(
    "PASS: withdrawn records disappear for doctors immediately and show as withdrawn to the patient"
  );
}

async function testPdfExtractionValidScanNonPdfAndOversize() {
  // 1. Valid text PDF extracts text
  const validPdf = buildValidPdfBuffer(true);
  const resValid = await extractTextFromPdfBuffer(validPdf);
  assert.equal(
    resValid.success,
    true,
    `Expected valid PDF to extract, got: ${resValid.error}`
  );
  assert.ok(
    resValid.text?.includes("Hemoglobin: 11.4 g/dL"),
    `Expected extracted text to contain Hemoglobin reading, got: ${resValid.text}`
  );

  // 2. PDF with no text returns clear scan/OCR message
  const blankPdf = buildValidPdfBuffer(false);
  const resBlank = await extractTextFromPdfBuffer(blankPdf);
  assert.equal(resBlank.success, false);
  assert.equal(resBlank.isScanOrEmpty, true);
  assert.equal(
    resBlank.error,
    "This PDF appears to be a scan. OCR is not supported yet. Please paste the text instead."
  );

  // 3. Non-PDF renamed to .pdf (missing %PDF magic bytes) is rejected
  const fakePdf = Buffer.from(
    "Hello world, this is a plain text file renamed to .pdf",
    "utf8"
  );
  const resFake = await extractTextFromPdfBuffer(fakePdf);
  assert.equal(resFake.success, false);
  assert.ok(resFake.error?.includes("%PDF"));

  // 4. Oversized file (> 5 MB) is rejected
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 10, 0x41);
  oversized.write("%PDF-1.4\n", 0, "utf8");
  const resOversized = await extractTextFromPdfBuffer(oversized);
  assert.equal(resOversized.success, false);
  assert.ok(resOversized.error?.includes("5 MB"));

  console.log(
    "PASS: PDF extraction handles valid text PDFs, scan/empty PDFs, non-PDF magic bytes, and oversized files"
  );
}

function testPersistenceRoundTripAndCorruptFileRecovery() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-rag-persist-"));
  const testStoreFile = path.join(tmpDir, "store.json");

  try {
    const { patientId } = setupCleanHospitalWorkspace();
    const expectedUsersCount = store.users.length;
    const expectedPatientName = store.patients.find(
      (p) => p.patient_id === patientId
    )?.full_name;

    // Save atomically to disk
    saveStoreSync(testStoreFile);
    assert.equal(fs.existsSync(testStoreFile), true);

    // Reset in-memory store to empty and reload from disk
    resetStore();
    assert.equal(store.users.length, 0);

    const loadRes = loadStoreFromDisk(testStoreFile);
    assert.equal(loadRes.status, "loaded");
    assert.equal(store.users.length, expectedUsersCount);
    assert.equal(
      store.patients.find((p) => p.patient_id === patientId)?.full_name,
      expectedPatientName
    );

    // Corrupt the JSON file -> loadStoreFromDisk must back it up and start empty
    fs.writeFileSync(testStoreFile, "{broken json: [unclosed", "utf8");
    const corruptRes = loadStoreFromDisk(testStoreFile);
    assert.equal(corruptRes.status, "recovered_from_corrupt");
    assert.ok(
      corruptRes.backup_file &&
        fs.existsSync(path.join(tmpDir, corruptRes.backup_file))
    );
    assert.equal(store.users.length, 0);
    assert.equal(getStoreLoadState().status, "recovered_from_corrupt");

    console.log(
      "PASS: persistence round-trip restores identical state and corrupt store.json is backed up safely"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runAll() {
  testIntakeRecordInvisibleWithoutConsentThenAppearsOnGrantAndVanishesOnRevoke();
  await testEditedRemovedAndManualReviewRowsAreSavedAndUsedEverywhere();
  testWithdrawnRecordsDisappearForDoctorsAndShowWithdrawnToPatient();
  await testPdfExtractionValidScanNonPdfAndOversize();
  testPersistenceRoundTripAndCorruptFileRecovery();
  console.log("\nALL 5 INTAKE & PERSISTENCE TEST SUITES PASSED!");
}

runAll();
