import assert from "node:assert/strict";
import { initializeStore, resetStore, store, utcNowIso } from "../store.js";
import { createInitialAccount, hashPassword } from "../services/authService.js";
import {
  checkRecordAccess,
  grantRecordConsent,
  revokeConsent,
} from "../services/consentService.js";
import { getAuthorizedRecords } from "../services/recordService.js";
import {
  extractAndStoreRecordObservations,
  extractObservationsFromText,
  processAllMedicalRecords,
} from "../services/documentProcessingService.js";
import {
  clearBm25IndexCache,
  searchAuthorizedPatientRecords,
} from "../services/bm25Service.js";
import {
  buildPatientLongitudinalTimeline,
  computeTrendAssessment,
} from "../services/timelineService.js";

function findUserByEmail(email: string) {
  const user = store.users.find((u) => u.email === email.toLowerCase());
  assert.ok(user, `Expected user with email ${email} to exist`);
  return user;
}

function findPatientIdForUserEmail(email: string): number {
  const user = findUserByEmail(email);
  const link = store.patientUserLinks.find((l) => l.user_id === user.user_id);
  assert.ok(link, `Expected patient link for ${email}`);
  return link.patient_id;
}

function seedFreshWorkspace() {
  resetStore();
  clearBm25IndexCache();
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

  assert.equal(setup.success, true, `Setup failed: ${setup.error}`);

  // Add an external third hospital and doctor with ZERO consents for leak testing
  const externalHospitalId = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: externalHospitalId,
    hospital_name: "Unrelated Valley Clinic",
    hospital_code: "UVC99",
    address: "Valley Road",
    created_at: utcNowIso(),
  });

  const externalDoctorId = store.nextIds.user++;
  store.users.push({
    user_id: externalDoctorId,
    hospital_id: externalHospitalId,
    full_name: "Dr. Nora External",
    email: "doctor.noconsent@external.test",
    password_hash: hashPassword("ExternalDocPass123!"),
    role: "doctor",
    specialty: "Neurology",
    is_active: 1,
    created_at: utcNowIso(),
  });
}

function testDoctorWithNoConsentGetsNothingAndNoLeaks() {
  seedFreshWorkspace();
  const externalDoc = findUserByEmail("doctor.noconsent@external.test");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  const allTitles = store.medicalRecords.map((r) => r.record_title);
  assert.ok(allTitles.length >= 4, "Seeded patient should have at least 4 records");

  const records = getAuthorizedRecords(externalDoc.user_id, patientId, "view");
  assert.equal(records.length, 0, "Doctor with no consent must get 0 records");

  const search = searchAuthorizedPatientRecords(
    externalDoc.user_id,
    patientId,
    "hemoglobin creatinine glucose",
    10
  );
  assert.equal(search.results.length, 0, "No-consent search must return 0 hits");
  assert.equal(search.total_authorized_records, 0);

  const timeline = buildPatientLongitudinalTimeline(
    externalDoc.user_id,
    patientId
  );
  assert.equal(timeline.authorized_records.length, 0);
  assert.equal(timeline.series.length, 0);
  assert.equal(
    timeline.patient_name,
    null,
    "Patient name must not leak to doctor with 0 authorized records"
  );

  const serialized = JSON.stringify({ search, timeline });
  for (const title of allTitles) {
    assert.equal(
      serialized.includes(title),
      false,
      `Unauthorized record title leaked: ${title}`
    );
  }
  console.log("PASS: doctor with no consent gets nothing and no titles leak");
}

function testRevokingConsentImmediatelyRemovesFromSearchAndTimelineAndCache() {
  seedFreshWorkspace();
  const partnerDoc = findUserByEmail("doctor.partner@demo.local");
  const patientUser = findUserByEmail("jordan.taylor@patient.test");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  // Report 1 ("Baseline Comprehensive Lab Panel (Jul 2025)") contains "baseline"
  // and is actively consented to partnerDoc.
  const searchBefore1 = searchAuthorizedPatientRecords(
    partnerDoc.user_id,
    patientId,
    "baseline hematology",
    10
  );
  assert.equal(searchBefore1.cache_hit, false, "First search should build BM25 index");
  assert.ok(
    searchBefore1.results.some((r) =>
      r.metadata.record_title.includes("Baseline Comprehensive Lab Panel")
    ),
    "Consented Report 1 must appear in search before revocation"
  );

  // Repeat identical search to verify BM25 index cache is actually active.
  const searchBefore2 = searchAuthorizedPatientRecords(
    partnerDoc.user_id,
    patientId,
    "baseline hematology",
    10
  );
  assert.equal(
    searchBefore2.cache_hit,
    true,
    "Second search with unchanged authorized record set should hit cache"
  );

  const timelineBefore = buildPatientLongitudinalTimeline(
    partnerDoc.user_id,
    patientId
  );
  const report1 = store.medicalRecords.find((r) =>
    r.record_title.includes("Baseline Comprehensive Lab Panel")
  );
  assert.ok(report1, "Expected Baseline report in store");
  assert.ok(
    timelineBefore.authorized_records.some((r) => r.record_id === report1.record_id),
    "Report 1 must be included in timeline before revocation"
  );

  // Locate the active consent for Report 1 -> partnerDoc and revoke it.
  const consent = store.patientConsents.find(
    (c) =>
      c.patient_id === patientId &&
      c.record_id === report1.record_id &&
      c.granted_to_user_id === partnerDoc.user_id &&
      c.status === "active"
  );
  assert.ok(consent, "Expected active consent for Report 1");

  revokeConsent({
    patientUserId: patientUser.user_id,
    patientId,
    consentId: consent.consent_id,
  });

  // Immediately search again (WITHOUT clearing cache manually!) -> Report 1 must vanish.
  const searchAfter = searchAuthorizedPatientRecords(
    partnerDoc.user_id,
    patientId,
    "baseline hematology",
    10
  );
  assert.equal(
    searchAfter.cache_hit,
    false,
    "Revoking consent must produce a new cache key and never serve stale index"
  );
  assert.equal(
    searchAfter.results.some((r) => r.metadata.record_id === report1.record_id),
    false,
    "Revoked Report 1 must immediately disappear from search results"
  );

  // Immediately rebuild timeline -> Report 1 must disappear from authorized records and points.
  const timelineAfter = buildPatientLongitudinalTimeline(
    partnerDoc.user_id,
    patientId
  );
  assert.equal(
    timelineAfter.authorized_records.some((r) => r.record_id === report1.record_id),
    false,
    "Revoked Report 1 must immediately disappear from timeline authorized records"
  );
  for (const s of timelineAfter.series) {
    assert.equal(
      s.points.some((p) => p.record_id === report1.record_id),
      false,
      `Revoked Report 1 leaked into timeline series ${s.name}`
    );
  }

  console.log(
    "PASS: revoking consent immediately removes record from search, cache, and timeline"
  );
}

function testExpiredAndScheduledConsentsExcluded() {
  seedFreshWorkspace();
  const primaryDoc = findUserByEmail("doctor.primary@demo.local");
  const partnerDoc = findUserByEmail("doctor.partner@demo.local");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  // Report 5 (Partner hospital) has an EXPIRED consent for primaryDoc.
  const report5 = store.medicalRecords.find((r) =>
    r.record_title.includes("Specialist Renal & Cardiac Review")
  );
  assert.ok(report5, "Expected Report 5");

  const primarySearch = searchAuthorizedPatientRecords(
    primaryDoc.user_id,
    patientId,
    "specialist cardiac verification",
    10
  );
  assert.equal(
    primarySearch.results.some((r) => r.metadata.record_id === report5.record_id),
    false,
    "Expired consent record must be excluded from search"
  );

  const primaryTimeline = buildPatientLongitudinalTimeline(
    primaryDoc.user_id,
    patientId
  );
  assert.equal(
    primaryTimeline.authorized_records.some((r) => r.record_id === report5.record_id),
    false,
    "Expired consent record must be excluded from timeline"
  );

  // Report 3 (Primary hospital) has a SCHEDULED future consent for partnerDoc.
  const report3 = store.medicalRecords.find((r) =>
    r.record_title.includes("Spring Hematology")
  );
  assert.ok(report3, "Expected Report 3");

  const partnerRecords = getAuthorizedRecords(
    partnerDoc.user_id,
    patientId,
    "view"
  );
  assert.equal(
    partnerRecords.some((r) => r.record_id === report3.record_id),
    false,
    "Scheduled (not-yet-active) consent record must be excluded"
  );

  console.log("PASS: expired and scheduled consent records are excluded");
}

function testCrossHospitalDoctorSeesOnlyConsentedRecords() {
  seedFreshWorkspace();
  const externalDoc = findUserByEmail("doctor.noconsent@external.test");
  const patientUser = findUserByEmail("jordan.taylor@patient.test");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  const report1 = store.medicalRecords.find((r) =>
    r.record_title.includes("Baseline Comprehensive Lab Panel")
  )!;
  const report4 = store.medicalRecords.find((r) =>
    r.record_title.includes("Autumn Comprehensive Blood Panel")
  )!;

  // Grant external doctor view consent ONLY on Report 1 and Report 4
  const futureUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: report1.record_id,
    doctorUserId: externalDoc.user_id,
    permission: "view",
    validUntil: futureUntil,
  });
  grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: report4.record_id,
    doctorUserId: externalDoc.user_id,
    permission: "view",
    validUntil: futureUntil,
  });

  const authorized = getAuthorizedRecords(externalDoc.user_id, patientId, "view");
  const ids = authorized.map((r) => r.record_id).sort((a, b) => a - b);
  const expected = [report1.record_id, report4.record_id].sort((a, b) => a - b);
  assert.deepEqual(
    ids,
    expected,
    "Cross-hospital doctor must see ONLY the two actively consented records"
  );

  const timeline = buildPatientLongitudinalTimeline(
    externalDoc.user_id,
    patientId
  );
  assert.equal(timeline.authorized_records.length, 2);
  const hbSeries = timeline.series.find((s) => s.name === "hemoglobin");
  assert.ok(hbSeries, "Expected hemoglobin series across the 2 consented records");
  assert.equal(hbSeries.point_count, 2);
  assert.equal(
    hbSeries.is_limited_data,
    true,
    "2-point series must be marked limited data"
  );

  console.log("PASS: cross-hospital doctor sees only consented records");
}

function testExtractionParsingNormalizationAndIdempotency() {
  seedFreshWorkspace();

  const sampleText = `
    CLINICAL LABORATORY REPORT
    Patient: Jordan Taylor
    Date: 2026-05-01
    Blood Pressure: 120/78 mmHg
    Hemoglobin 11.2 g/dL (13.0 - 17.0) L
    Hb: 12.8 g/dL [13.0-17.0]
    Haemoglobin - 14.1 g/dL Ref: 13.0 - 17.0
    Serum Creatinine: 1.48 mg/dL (0.70 - 1.30) H
    eGFR: 64 mL/min/1.73m2 (> 60)
    LDL Cholesterol: 112 mg/dL (< 100) H
    Random narrative sentence mentioning 42 pills taken daily.
    Garbage line ### 99999 !!!
  `;

  const parsed = extractObservationsFromText(sampleText);
  assert.equal(
    parsed.length,
    6,
    `Expected 6 parsed lab lines and all garbage skipped, got ${parsed.length}`
  );

  const hbEntries = parsed.filter((p) => p.name === "hemoglobin");
  assert.equal(
    hbEntries.length,
    3,
    "Hemoglobin, Hb, and Haemoglobin must all normalize to 'hemoglobin'"
  );
  assert.equal(hbEntries[0].value, 11.2);
  assert.equal(hbEntries[0].unit, "g/dL");
  assert.equal(hbEntries[0].reference_low, 13.0);
  assert.equal(hbEntries[0].reference_high, 17.0);
  assert.equal(
    hbEntries[0].source_snippet,
    "Hemoglobin 11.2 g/dL (13.0 - 17.0) L"
  );

  const cr = parsed.find((p) => p.name === "creatinine");
  assert.ok(cr, "Serum Creatinine must normalize to 'creatinine'");
  assert.equal(cr.value, 1.48);

  const egfr = parsed.find((p) => p.name === "egfr");
  assert.ok(egfr && egfr.reference_low === 60 && egfr.reference_high === null);

  const ldl = parsed.find((p) => p.name === "ldl cholesterol");
  assert.ok(ldl && ldl.reference_low === null && ldl.reference_high === 100);

  // Verify idempotent re-processing never duplicates observations
  const firstRun = processAllMedicalRecords();
  const countAfterFirst = store.observations.length;
  const secondRun = processAllMedicalRecords();
  const countAfterSecond = store.observations.length;
  assert.equal(
    countAfterFirst,
    countAfterSecond,
    "Re-processing all records must not duplicate observations"
  );
  assert.equal(firstRun.observationsStored, secondRun.observationsStored);

  console.log(
    "PASS: extraction parses variants, skips garbage, and re-processing is idempotent"
  );
}

function testTrendRuleLimitedDataMixedUnitsAndDuplicateDates() {
  seedFreshWorkspace();
  const primaryDoc = findUserByEmail("doctor.primary@demo.local");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  // Primary doctor has access to Primary Reports 1, 3, 4 + consented Partner Report 2
  const timeline = buildPatientLongitudinalTimeline(
    primaryDoc.user_id,
    patientId
  );

  const hb = timeline.series.find((s) => s.name === "hemoglobin");
  assert.ok(hb, "Expected hemoglobin series");
  assert.equal(hb.trend_label, "decreasing");
  assert.ok(hb.point_count >= 4, "Expected at least 4 authorized hemoglobin readings");
  assert.equal(hb.is_limited_data, false);
  assert.ok(hb.chart !== null, "Consistent units should generate SVG chart data");

  const cr = timeline.series.find((s) => s.name === "creatinine");
  assert.ok(cr, "Expected creatinine series");
  assert.equal(cr.trend_label, "increasing");
  assert.equal(cr.point_count, 4);
  assert.equal(cr.has_out_of_range, true);

  const glucose = timeline.series.find((s) => s.name === "fasting glucose");
  assert.ok(glucose, "Expected fasting glucose series");
  assert.equal(glucose.trend_label, "stable");

  const hba1c = timeline.series.find((s) => s.name === "hba1c");
  assert.ok(hba1c, "Expected 2-point HbA1c series");
  assert.equal(hba1c.point_count, 2);
  assert.equal(hba1c.is_limited_data, true);
  assert.ok(
    hba1c.trend_badge_text.toLowerCase().includes("limited data"),
    "2-point series badge must indicate limited data"
  );

  // Unit-test mixed units protection directly and via timeline
  const mixedAssessment = computeTrendAssessment({
    points: [
      { value: 14.0, unit: "g/dL", observed_date: "2026-01-01" },
      { value: 112.0, unit: "g/L", observed_date: "2026-06-01" },
    ],
    hasMixedUnits: true,
    distinctUnits: ["g/dL", "g/L"],
  });
  assert.equal(mixedAssessment.trend_label, "mixed_units");
  assert.equal(mixedAssessment.percent_change, null);

  // Add a record with a duplicate date and a mixed-unit Potassium reading to test both edge cases
  const now = utcNowIso();
  const dupRecordId = store.nextIds.record++;
  store.medicalRecords.push({
    record_id: dupRecordId,
    patient_id: patientId,
    hospital_id: primaryDoc.hospital_id!,
    uploaded_by: primaryDoc.user_id,
    record_title: "Same-Day Repeat Potassium & Glucose",
    record_type: "lab_report",
    file_name: "repeat_same_day.pdf",
    file_path: "uploads/repeat_same_day.pdf",
    record_date: "2026-09-12", // Duplicate date with Report 4
    uploaded_at: now,
    updated_at: now,
    extracted_text: `REPEAT LABS
Fasting Glucose: 96 mg/dL (70 - 99)
Potassium: 4.1 mmol/L (3.5 - 5.1)`,
  });
  extractAndStoreRecordObservations(dupRecordId);

  const mixedUnitRecordId = store.nextIds.record++;
  store.medicalRecords.push({
    record_id: mixedUnitRecordId,
    patient_id: patientId,
    hospital_id: primaryDoc.hospital_id!,
    uploaded_by: primaryDoc.user_id,
    record_title: "Alternate Unit Potassium Check",
    record_type: "lab_report",
    file_name: "alt_unit_k.pdf",
    file_path: "uploads/alt_unit_k.pdf",
    record_date: "2026-10-01",
    uploaded_at: now,
    updated_at: now,
    extracted_text: `ALTERNATE UNIT PANEL
Potassium: 4.3 mEq/L (3.5 - 5.1)`,
  });
  extractAndStoreRecordObservations(mixedUnitRecordId);

  const updatedTimeline = buildPatientLongitudinalTimeline(
    primaryDoc.user_id,
    patientId
  );
  const dupGlucose = updatedTimeline.series.find(
    (s) => s.name === "fasting glucose"
  );
  assert.ok(dupGlucose && dupGlucose.has_duplicate_dates === true);

  const mixedK = updatedTimeline.series.find((s) => s.name === "potassium");
  assert.ok(mixedK, "Expected potassium series");
  assert.equal(mixedK.has_mixed_units, true);
  assert.equal(mixedK.trend_label, "mixed_units");
  assert.equal(
    mixedK.chart,
    null,
    "Mixed-unit series must not plot a misleading combined chart"
  );

  console.log(
    "PASS: trend rule outputs increasing/decreasing/stable, limited data, mixed units, and duplicate dates"
  );
}

function testAuditLogsForAllowedAndDeniedAccess() {
  seedFreshWorkspace();
  const externalDoc = findUserByEmail("doctor.noconsent@external.test");
  const primaryDoc = findUserByEmail("doctor.primary@demo.local");
  const patientId = findPatientIdForUserEmail("jordan.taylor@patient.test");

  const startAuditCount = store.auditLogs.length;

  // Trigger allowed & denied logs via primary doctor (allowed on primary/consented, denied on expired Report 5)
  getAuthorizedRecords(primaryDoc.user_id, patientId, "view", "timeline_retrieval");
  // Trigger denied logs via external doctor (denied on all records)
  getAuthorizedRecords(externalDoc.user_id, patientId, "view", "search_retrieval");
  // Trigger nonexistent record check -> must log denied with record_id = null
  const missingResult = checkRecordAccess(
    primaryDoc.user_id,
    999999,
    "view",
    "record_view"
  );
  assert.equal(missingResult.allowed, false);
  assert.equal(missingResult.notFound, true);

  const newLogs = store.auditLogs.slice(startAuditCount);
  assert.ok(
    newLogs.some(
      (l) =>
        l.actor_user_id === primaryDoc.user_id &&
        l.access_result === "allowed" &&
        l.action === "timeline_retrieval" &&
        /^\d{4}-\d{2}-\d{2}T/.test(l.accessed_at)
    ),
    "Expected allowed audit log entry with UTC ISO timestamp"
  );
  assert.ok(
    newLogs.some(
      (l) =>
        l.actor_user_id === externalDoc.user_id &&
        l.access_result === "denied" &&
        l.action === "search_retrieval"
    ),
    "Expected denied audit log entry for unauthorized doctor"
  );
  assert.ok(
    newLogs.some(
      (l) =>
        l.actor_user_id === primaryDoc.user_id &&
        l.record_id === null &&
        l.access_result === "denied" &&
        (l.reason ?? "").includes("999999")
    ),
    "Expected denied audit log with record_id = null for nonexistent record"
  );

  console.log("PASS: audit log entries exist for allowed, denied, and missing records");
}

function runAll() {
  testDoctorWithNoConsentGetsNothingAndNoLeaks();
  testRevokingConsentImmediatelyRemovesFromSearchAndTimelineAndCache();
  testExpiredAndScheduledConsentsExcluded();
  testCrossHospitalDoctorSeesOnlyConsentedRecords();
  testExtractionParsingNormalizationAndIdempotency();
  testTrendRuleLimitedDataMixedUnitsAndDuplicateDates();
  testAuditLogsForAllowedAndDeniedAccess();
  console.log("\nALL 7 RETRIEVAL & TIMELINE TEST SUITES PASSED!");
}

runAll();
