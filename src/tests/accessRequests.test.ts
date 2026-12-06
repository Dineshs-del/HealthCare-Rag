import assert from "node:assert/strict";
import { initializeStore, resetStore, store, utcNowIso } from "../store.js";
import {
  createInitialAccount,
  hashPassword,
} from "../services/authService.js";
import {
  createPatientLoginAccount,
  listHospitalPatientsForDoctor,
  registerPatientInHospital,
} from "../services/staffService.js";
import {
  buildIntakeExtractionPreview,
  confirmAndSaveIntakeRecord,
} from "../services/recordIntakeService.js";
import { getAuthorizedRecords } from "../services/recordService.js";
import { searchAuthorizedPatientRecords } from "../services/bm25Service.js";
import { buildPatientLongitudinalTimeline } from "../services/timelineService.js";
import { getDoctorPatientFlags } from "../services/contradictionService.js";
import { computeConsentStatus, revokeConsent } from "../services/consentService.js";
import {
  approveAccessRequest,
  cancelAccessRequest,
  createAccessRequest,
  denyAccessRequest,
  getEffectiveRequestStatus,
  listPatientAccessRequests,
} from "../services/accessRequestService.js";

let passedSuites = 0;

function runSuite(name: string, fn: () => void) {
  try {
    fn();
    passedSuites += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exit(1);
  }
}

function setupFixture() {
  resetStore();
  initializeStore();

  const init = createInitialAccount({
    hospitalName: "Metro General Hospital",
    hospitalCode: "MGH01",
    fullName: "Admin Metro",
    email: "admin@mgh.local",
    password: "AdminPassword123!",
    seedPatientDemo: false,
  });
  assert.ok(init.success && init.user);
  const admin1 = init.user;
  const hospital1Id = admin1.hospital_id!;
  const nowIso = utcNowIso();

  // Second hospital
  const hospital2Id = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: hospital2Id,
    hospital_name: "External Partner Hospital",
    hospital_code: "EPH02",
    address: null,
    created_at: nowIso,
  });

  const doctor1Id = store.nextIds.user++;
  store.users.push({
    user_id: doctor1Id,
    hospital_id: hospital1Id,
    full_name: "Dr. Alice Carter",
    email: "alice.carter@mgh.local",
    password_hash: hashPassword("DoctorPassword123!"),
    role: "doctor",
    specialty: "Internal Medicine",
    is_active: 1,
    must_change_password: false,
    created_at: nowIso,
  });

  const doctor2Id = store.nextIds.user++;
  store.users.push({
    user_id: doctor2Id,
    hospital_id: hospital1Id,
    full_name: "Dr. Bob Miller",
    email: "bob.miller@mgh.local",
    password_hash: hashPassword("DoctorPassword123!"),
    role: "doctor",
    specialty: "Cardiology",
    is_active: 1,
    must_change_password: false,
    created_at: nowIso,
  });

  const externalDoctorId = store.nextIds.user++;
  store.users.push({
    user_id: externalDoctorId,
    hospital_id: hospital2Id,
    full_name: "Dr. External Clinician",
    email: "ext.doc@eph.local",
    password_hash: hashPassword("DoctorPassword123!"),
    role: "doctor",
    specialty: "Nephrology",
    is_active: 1,
    must_change_password: false,
    created_at: nowIso,
  });

  // Register Patient 1 in Hospital 1
  const pat1Reg = registerPatientInHospital({
    actor: admin1,
    fullName: "Patient One",
    dateOfBirth: "1985-05-10",
    sex: "female",
    bloodGroup: "O+",
    email: "patient1@example.local",
  });
  assert.ok(pat1Reg.success && pat1Reg.patient);
  const patient1Id = pat1Reg.patient.patient_id;

  const pat1Login = createPatientLoginAccount({
    admin: admin1,
    patientId: patient1Id,
    email: "patient1@example.local",
    temporaryPassword: "TempPassword123!",
  });
  assert.ok(pat1Login.success && pat1Login.user_id);
  const patient1UserId = pat1Login.user_id;

  // Register Patient 2 in Hospital 1
  const pat2Reg = registerPatientInHospital({
    actor: admin1,
    fullName: "Patient Two",
    dateOfBirth: "1990-08-22",
    sex: "male",
    bloodGroup: "A+",
    email: "patient2@example.local",
  });
  assert.ok(pat2Reg.success && pat2Reg.patient);
  const patient2Id = pat2Reg.patient.patient_id;

  const pat2Login = createPatientLoginAccount({
    admin: admin1,
    patientId: patient2Id,
    email: "patient2@example.local",
    temporaryPassword: "TempPassword123!",
  });
  assert.ok(pat2Login.success && pat2Login.user_id);
  const patient2UserId = pat2Login.user_id;

  // Create 3 medical records for Patient 1
  const doctor1Actor = {
    user_id: doctor1Id,
    role: "doctor" as const,
    hospital_id: hospital1Id,
  };

  const text1 = "HbA1c: 6.4 % (4.0 - 5.6)\nHemoglobin: 12.5 g/dL (12.0 - 16.0)";
  const prev1 = buildIntakeExtractionPreview({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Secret Lab Report Alpha",
    recordType: "lab_report",
    recordDate: "2026-10-01",
    content: text1,
  });
  const rec1 = confirmAndSaveIntakeRecord({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Secret Lab Report Alpha",
    recordType: "lab_report",
    recordDate: "2026-10-01",
    content: text1,
    observations: prev1.preview!.observations,
    medications: prev1.preview!.medications,
    allergies: prev1.preview!.allergies,
    demographics: prev1.preview!.demographics,
    diagnoses: prev1.preview!.diagnoses,
  });
  assert.ok(rec1.success && rec1.record);

  const text2 = "HbA1c: 7.1 % (4.0 - 5.6)\nPrescribed Metformin 500 mg BID";
  const prev2 = buildIntakeExtractionPreview({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Secret Discharge Summary Beta",
    recordType: "discharge_summary",
    recordDate: "2026-10-15",
    content: text2,
  });
  const rec2 = confirmAndSaveIntakeRecord({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Secret Discharge Summary Beta",
    recordType: "discharge_summary",
    recordDate: "2026-10-15",
    content: text2,
    observations: prev2.preview!.observations,
    medications: prev2.preview!.medications,
    allergies: prev2.preview!.allergies,
    demographics: prev2.preview!.demographics,
    diagnoses: prev2.preview!.diagnoses,
  });
  assert.ok(rec2.success && rec2.record);

  const text3 = "Confidential psychiatric and social history.";
  const prev3 = buildIntakeExtractionPreview({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Unshared Clinic Note Gamma",
    recordType: "clinic_note",
    recordDate: "2026-11-01",
    content: text3,
  });
  const rec3 = confirmAndSaveIntakeRecord({
    actor: doctor1Actor,
    patientId: patient1Id,
    recordTitle: "Unshared Clinic Note Gamma",
    recordType: "clinic_note",
    recordDate: "2026-11-01",
    content: text3,
    observations: prev3.preview!.observations,
    medications: prev3.preview!.medications,
    allergies: prev3.preview!.allergies,
    demographics: prev3.preview!.demographics,
    diagnoses: prev3.preview!.diagnoses,
  });
  assert.ok(rec3.success && rec3.record);

  return {
    admin1,
    hospital1Id,
    hospital2Id,
    doctor1Id,
    doctor2Id,
    externalDoctorId,
    patient1Id,
    patient1UserId,
    patient2Id,
    patient2UserId,
    record1Id: rec1.record.record_id,
    record2Id: rec2.record.record_id,
    record3Id: rec3.record.record_id,
  };
}

runSuite("1. Pending request gives the doctor zero access and zero record leakage", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view_and_analyze",
    requestedDurationDays: 30,
    purpose: "Reviewing longitudinal metabolic labs ahead of scheduled clinic visit.",
  });
  assert.ok(reqRes.success && reqRes.request);
  assert.equal(reqRes.request.status, "pending");

  // Doctor still gets ZERO authorized records, zero search hits, zero timeline items, zero flags
  const authorized = getAuthorizedRecords(fx.doctor1Id, fx.patient1Id, "view");
  assert.equal(authorized.length, 0);

  const search = searchAuthorizedPatientRecords(
    fx.doctor1Id,
    fx.patient1Id,
    "HbA1c Secret",
    10,
    "view"
  );
  assert.equal(search.results.length, 0);

  const timeline = buildPatientLongitudinalTimeline(fx.doctor1Id, fx.patient1Id);
  assert.equal(timeline.authorized_records.length, 0);

  const flags = getDoctorPatientFlags(fx.doctor1Id, fx.patient1Id);
  assert.equal(flags.authorized_records_count, 0);
  assert.equal(flags.open_count, 0);

  // Doctor patient list shows "No consent" and has_pending_request=true without leaking record counts
  const dir = listHospitalPatientsForDoctor({ doctorUserId: fx.doctor1Id });
  const item = dir.find((p) => p.patient_id === fx.patient1Id);
  assert.ok(item);
  assert.equal(item.consent_status, "No consent");
  assert.equal(item.has_pending_request, true);
  assert.ok(!("record_count" in item));
});

runSuite("2. Approval with selected records creates consents; doctor sees only selected records", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view_and_analyze",
    requestedDurationDays: 30,
    purpose: "Reviewing HbA1c trend across recent admissions.",
  });
  assert.ok(reqRes.success && reqRes.request);

  // Approval without selecting any record is rejected
  const emptyApprove = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [],
    grantedPermission: "view_and_analyze",
    grantedDurationDays: 30,
  });
  assert.equal(emptyApprove.success, false);
  assert.equal(emptyApprove.statusCode, 400);

  // Patient selects ONLY record 1 and record 2 (leaving record 3 unshared)
  const approveRes = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id, fx.record2Id],
    grantedPermission: "view_and_analyze",
    grantedDurationDays: 14,
    responseNote: "Sharing October lab and discharge records for 14 days.",
  });
  assert.equal(approveRes.success, true);
  assert.equal(approveRes.consentIds?.length, 2);
  assert.equal(reqRes.request.status, "approved");
  assert.deepEqual(reqRes.request.resultingConsentIds, approveRes.consentIds);

  // Doctor now sees exactly records 1 & 2, and never record 3
  const authorized = getAuthorizedRecords(fx.doctor1Id, fx.patient1Id, "view");
  const authorizedIds = authorized.map((r) => r.record_id).sort((a, b) => a - b);
  assert.deepEqual(
    authorizedIds,
    [fx.record1Id, fx.record2Id].sort((a, b) => a - b)
  );
  assert.ok(!authorizedIds.includes(fx.record3Id));
});

runSuite("3. Approval cannot raise permission or extend duration beyond the request", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 7,
    purpose: "Requesting read-only view access for 7 days.",
  });
  assert.ok(reqRes.success && reqRes.request);

  // Attempt to raise permission from 'view' to 'view_and_analyze' -> blocked
  const raisePerm = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view_and_analyze",
    grantedDurationDays: 7,
  });
  assert.equal(raisePerm.success, false);
  assert.equal(raisePerm.statusCode, 400);

  // Attempt to extend duration from 7 days to 30 days -> blocked
  const extendDur = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
  });
  assert.equal(extendDur.success, false);
  assert.equal(extendDur.statusCode, 400);

  // Attempt to pass an explicit validUntil 10 days in the future (> 7 days) -> blocked
  const tooLateIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  const extendDate = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedValidUntil: tooLateIso,
  });
  assert.equal(extendDate.success, false);
  assert.equal(extendDate.statusCode, 400);

  // Lowering permission (on a view_and_analyze request) and shortening duration (3 days <= 7 days) succeeds
  const validApprove = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 3,
  });
  assert.equal(validApprove.success, true);
});

runSuite("4. Denial creates no consent and enforces a 24-hour cooldown before re-requesting", () => {
  const fx = setupFixture();
  const t0 = new Date("2026-12-05T10:00:00.000Z");

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Initial clinical review request before consultation.",
    now: t0,
  });
  assert.ok(reqRes.success && reqRes.request);

  const tDeny = new Date("2026-12-05T11:00:00.000Z");
  const denyRes = denyAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    now: tDeny,
  });
  assert.equal(denyRes.success, true);
  assert.equal(reqRes.request.status, "denied");
  assert.equal(store.patientConsents.length, 0);
  assert.equal(getAuthorizedRecords(fx.doctor1Id, fx.patient1Id, "view").length, 0);

  // Immediate re-request 2 hours later -> blocked by 24h cooldown
  const tRetryEarly = new Date("2026-12-05T13:00:00.000Z");
  const earlyRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Attempting to re-request during 24h cooldown window.",
    now: tRetryEarly,
  });
  assert.equal(earlyRes.success, false);
  assert.equal(earlyRes.statusCode, 429);

  // Re-request after 24 hours + 1 minute -> allowed
  const tRetryAfterCooldown = new Date("2026-12-06T11:01:00.000Z");
  const afterRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Re-requesting access after 24-hour cooldown elapsed.",
    now: tRetryAfterCooldown,
  });
  assert.equal(afterRes.success, true);
});

runSuite("5. Max 1 pending request per doctor-patient pair, active consent block, and daily 10-request limit", () => {
  const fx = setupFixture();
  const now = new Date("2026-12-05T12:00:00.000Z");

  const first = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "First pending request for Patient One.",
    now,
  });
  assert.equal(first.success, true);

  // Second pending request for same doctor and patient -> blocked (409)
  const duplicate = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view_and_analyze",
    requestedDurationDays: 30,
    purpose: "Second pending request while first is still pending.",
    now,
  });
  assert.equal(duplicate.success, false);
  assert.equal(duplicate.statusCode, 409);

  // Cancel first request, then create and cancel 9 more requests across patients to hit 10/day
  cancelAccessRequest({
    doctorUserId: fx.doctor1Id,
    requestId: first.request!.id,
    now,
  });

  for (let i = 2; i <= 10; i++) {
    const r = createAccessRequest({
      doctorUserId: fx.doctor1Id,
      patientId: fx.patient2Id,
      requestedPermission: "view",
      requestedDurationDays: 7,
      purpose: `Daily request quota test iteration #${i} for patient.`,
      now,
    });
    assert.equal(r.success, true, `Request #${i} should succeed`);
    cancelAccessRequest({
      doctorUserId: fx.doctor1Id,
      requestId: r.request!.id,
      now,
    });
  }

  // 11th request on the same day -> blocked by daily limit (429)
  const eleventh = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 7,
    purpose: "Eleventh request within 24 hours should hit daily limit.",
    now,
  });
  assert.equal(eleventh.success, false);
  assert.equal(eleventh.statusCode, 429);
});

runSuite("6. Expired request cannot be approved and double approval is idempotent", () => {
  const fx = setupFixture();
  const tCreated = new Date("2026-12-01T08:00:00.000Z");

  const req1 = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Request that will sit unanswered for more than 7 days.",
    now: tCreated,
  });
  assert.ok(req1.success && req1.request);

  // 8 days later (> 7-day expiry)
  const tExpired = new Date("2026-12-09T09:00:00.000Z");
  assert.equal(getEffectiveRequestStatus(req1.request, tExpired), "expired");

  const expiredApprove = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: req1.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
    now: tExpired,
  });
  assert.equal(expiredApprove.success, false);
  assert.equal(expiredApprove.statusCode, 400);
  assert.equal(req1.request.status, "expired");

  // Create a fresh request and approve it once, then test double approval
  const req2 = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Fresh request to verify idempotent double-approval protection.",
    now: tExpired,
  });
  assert.ok(req2.success && req2.request);

  const firstApprove = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: req2.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
    now: tExpired,
  });
  assert.equal(firstApprove.success, true);

  const consentCountAfterFirst = store.patientConsents.length;

  // Second approval replay -> rejected cleanly without creating duplicate consents
  const secondApprove = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: req2.request.id,
    selectedRecordIds: [fx.record1Id, fx.record2Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
    now: tExpired,
  });
  assert.equal(secondApprove.success, false);
  assert.equal(secondApprove.statusCode, 400);
  assert.equal(store.patientConsents.length, consentCountAfterFirst);

  // If doctor already has active consent covering 'view', a new 'view' request is blocked
  const alreadyCovered = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Requesting view when active view consent already exists.",
    now: tExpired,
  });
  assert.equal(alreadyCovered.success, false);
  assert.equal(alreadyCovered.statusCode, 400);
});

runSuite("7. Cross-hospital request is rejected without revealing whether the patient exists", () => {
  const fx = setupFixture();

  // External doctor (Hospital 2) requests access for Patient 1 (registered in Hospital 1)
  const crossHospitalRes = createAccessRequest({
    doctorUserId: fx.externalDoctorId,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "External hospital doctor attempting cross-hospital request.",
  });

  // External doctor requests access for a non-existent patient ID (999999)
  const nonExistentRes = createAccessRequest({
    doctorUserId: fx.externalDoctorId,
    patientId: 999999,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "External hospital doctor requesting non-existent patient ID.",
  });

  assert.equal(crossHospitalRes.success, false);
  assert.equal(nonExistentRes.success, false);
  assert.equal(crossHospitalRes.statusCode, 404);
  assert.equal(nonExistentRes.statusCode, 404);
  // Identical status code and error message so patient existence never leaks across hospitals
  assert.equal(crossHospitalRes.error, nonExistentRes.error);
});

runSuite("8. Patient cannot view, approve, or deny another patient's request (IDOR protection)", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Request addressed exclusively to Patient One.",
  });
  assert.ok(reqRes.success && reqRes.request);

  // Patient 2 list never includes Patient 1's requests
  const pat2List = listPatientAccessRequests(fx.patient2Id);
  assert.equal(pat2List.pending.length, 0);
  assert.equal(pat2List.history.length, 0);

  // Patient 2 attempts to approve Patient 1's request -> 403 Forbidden
  const idorApprove = approveAccessRequest({
    patientUserId: fx.patient2UserId,
    patientId: fx.patient2Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
  });
  assert.equal(idorApprove.success, false);
  assert.equal(idorApprove.statusCode, 403);

  // Patient 2 attempts to deny Patient 1's request -> 403 Forbidden
  const idorDeny = denyAccessRequest({
    patientUserId: fx.patient2UserId,
    patientId: fx.patient2Id,
    requestId: reqRes.request.id,
  });
  assert.equal(idorDeny.success, false);
  assert.equal(idorDeny.statusCode, 403);

  // Request remains pending for Patient 1
  assert.equal(reqRes.request.status, "pending");
});

runSuite("9. Patient revocation after approval removes doctor access immediately while keeping request history approved", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view_and_analyze",
    requestedDurationDays: 30,
    purpose: "Requesting access to review records before consultation.",
  });
  assert.ok(reqRes.success && reqRes.request);

  const approveRes = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view_and_analyze",
    grantedDurationDays: 30,
  });
  assert.equal(approveRes.success, true);
  const consentId = approveRes.consentIds![0];

  assert.equal(getAuthorizedRecords(fx.doctor1Id, fx.patient1Id, "view").length, 1);

  // Patient revokes the resulting consent via existing revokeConsent()
  const rev = revokeConsent({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    consentId,
  });
  assert.equal(rev.success, true);

  // Doctor access is removed immediately
  assert.equal(getAuthorizedRecords(fx.doctor1Id, fx.patient1Id, "view").length, 0);

  // Consent status is Revoked, while the historical request status stays "approved"
  const consentObj = store.patientConsents.find((c) => c.consent_id === consentId)!;
  assert.equal(computeConsentStatus(consentObj), "Revoked");
  assert.equal(reqRes.request.status, "approved");
});

runSuite("10. Audit log entries never contain raw purpose text or patient response note text", () => {
  const fx = setupFixture();
  const secretPurpose = "UNIQUE_PURPOSE_MARKER_987654321_CLINICAL_REASON";
  const secretNote = "UNIQUE_PATIENT_NOTE_MARKER_123456789_PRIVATE_NOTE";

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: secretPurpose,
  });
  assert.ok(reqRes.success && reqRes.request);

  const approveRes = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: reqRes.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
    responseNote: secretNote,
  });
  assert.equal(approveRes.success, true);

  for (const log of store.auditLogs) {
    const serialized = JSON.stringify(log);
    assert.ok(
      !serialized.includes(secretPurpose),
      "Audit log must never store the raw purpose text"
    );
    assert.ok(
      !serialized.includes(secretNote),
      "Audit log must never store the raw patient response note"
    );
  }
});

runSuite("11. Doctor cancel works only for the owner, and deactivated doctor requests are blocked/cancelled", () => {
  const fx = setupFixture();

  const reqRes = createAccessRequest({
    doctorUserId: fx.doctor1Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Request owned by Doctor 1.",
  });
  assert.ok(reqRes.success && reqRes.request);

  // Doctor 2 cannot cancel Doctor 1's request (403)
  const wrongOwnerCancel = cancelAccessRequest({
    doctorUserId: fx.doctor2Id,
    requestId: reqRes.request.id,
  });
  assert.equal(wrongOwnerCancel.success, false);
  assert.equal(wrongOwnerCancel.statusCode, 403);
  assert.equal(reqRes.request.status, "pending");

  // Doctor 1 cancels their own request (200)
  const ownerCancel = cancelAccessRequest({
    doctorUserId: fx.doctor1Id,
    requestId: reqRes.request.id,
  });
  assert.equal(ownerCancel.success, true);
  assert.equal(reqRes.request.status, "cancelled");

  // Doctor 2 creates a pending request, then gets deactivated by admin
  const req2 = createAccessRequest({
    doctorUserId: fx.doctor2Id,
    patientId: fx.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Request from Doctor 2 before deactivation.",
  });
  assert.ok(req2.success && req2.request);

  const doc2User = store.users.find((u) => u.user_id === fx.doctor2Id)!;
  doc2User.is_active = 0;

  // Deactivated doctor cannot create new requests
  const deactivatedCreate = createAccessRequest({
    doctorUserId: fx.doctor2Id,
    patientId: fx.patient2Id,
    requestedPermission: "view",
    requestedDurationDays: 30,
    purpose: "Attempt by deactivated doctor to create a request.",
  });
  assert.equal(deactivatedCreate.success, false);
  assert.equal(deactivatedCreate.statusCode, 403);

  // When patient answers a deactivated doctor's pending request, it is treated as cancelled
  const answerDeactivated = approveAccessRequest({
    patientUserId: fx.patient1UserId,
    patientId: fx.patient1Id,
    requestId: req2.request.id,
    selectedRecordIds: [fx.record1Id],
    grantedPermission: "view",
    grantedDurationDays: 30,
  });
  assert.equal(answerDeactivated.success, false);
  assert.equal(req2.request.status, "cancelled");
  assert.equal(store.patientConsents.length, 0);
});

console.log(`\nALL ${passedSuites} ACCESS REQUEST WORKFLOW TEST SUITES PASSED!`);
