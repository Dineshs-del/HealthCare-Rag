import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  DEFAULT_STORE_FILE_PATH,
  initializeStore,
  loadStoreFromDisk,
  resetStore,
  saveStoreSync,
  setPersistenceEnabled,
  store,
  utcNowIso,
} from "../store.js";
import {
  createInitialAccount,
  hashPassword,
  resetLoginRateLimits,
} from "../services/authService.js";
import {
  createPatientLoginAccount,
  registerPatientInHospital,
} from "../services/staffService.js";
import { confirmAndSaveIntakeRecord } from "../services/recordIntakeService.js";
import { getAuthorizedRecords } from "../services/recordService.js";
import { searchAuthorizedPatientRecords } from "../services/bm25Service.js";
import { buildPatientLongitudinalTimeline } from "../services/timelineService.js";
import { getDoctorPatientFlags } from "../services/contradictionService.js";
import { generatePatientAiSummary } from "../services/aiSummaryService.js";
import {
  grantRecordConsent,
  revokeConsent,
} from "../services/consentService.js";
import { createAccessRequest } from "../services/accessRequestService.js";
import {
  computeGroupGrantStatus,
  createGroupConsentGrant,
  createRecordGroup,
  deleteRecordGroup,
  filterPatientRecordsForBulk,
  getActiveGrantsWithPendingGroupAdditions,
  MAX_BULK_GRANT_RECORDS,
  MAX_GROUP_GRANTS_PER_HOUR,
  renameRecordGroup,
  revokeGroupGrant,
  updateGroupGrantRecords,
  updateRecordGroupMembers,
} from "../services/recordGroupService.js";
import {
  authRouter,
  enforceAuthGatesMiddleware,
} from "../routes/authRoutes.js";
import { adminRouter } from "../routes/adminRoutes.js";
import { doctorRouter } from "../routes/doctorRoutes.js";
import { patientRouter } from "../routes/patientRoutes.js";
import { staffRouter } from "../routes/staffRoutes.js";
import { sessionMiddleware } from "../middleware/session.js";

let passedSuites = 0;

async function runSuite(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passedSuites += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exit(1);
  }
}

function createTestExpressApp() {
  const app = express();
  app.set("view engine", "ejs");
  app.set("views", path.join(process.cwd(), "views"));
  app.use(express.urlencoded({ extended: false, limit: "2mb" }));
  app.use(sessionMiddleware);
  app.use(enforceAuthGatesMiddleware);
  app.use(authRouter);
  app.use(adminRouter);
  app.use(doctorRouter);
  app.use(patientRouter);
  app.use(staffRouter);
  return app;
}

async function startTestServer(app: express.Express): Promise<{
  server: ReturnType<express.Express["listen"]>;
  baseUrl: string;
}> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (err) => reject(err));
  });
  const addr = server.address() as { port: number };
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

class HttpCookieJar {
  cookies = new Map<string, string>();

  captureFromResponse(res: Response): void {
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie") as string]
          : [];
    for (const header of setCookies) {
      const firstPart = header.split(";")[0];
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx > 0) {
        const name = firstPart.slice(0, eqIdx).trim();
        const val = firstPart.slice(eqIdx + 1).trim();
        this.cookies.set(name, val);
      }
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function extractCsrfToken(html: string): string {
  const match = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  assert.ok(match, "Expected csrf_token hidden input in HTML");
  return match[1];
}

function setupFixture() {
  resetStore();
  resetLoginRateLimits();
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
  const admin = init.user;
  const hospital1Id = admin.hospital_id!;
  const nowIso = utcNowIso();

  // Second hospital for cross-hospital filter testing
  const hospital2Id = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: hospital2Id,
    hospital_name: "City Heart Clinic",
    hospital_code: "CHC02",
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
    totpEnabled: true,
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
    specialty: "Endocrinology",
    is_active: 1,
    must_change_password: false,
    totpEnabled: true,
    created_at: nowIso,
  });

  const pat1Reg = registerPatientInHospital({
    actor: admin,
    fullName: "Patient Alpha",
    dateOfBirth: "1982-04-12",
    sex: "female",
    bloodGroup: "O+",
    email: "alpha@example.local",
  });
  assert.ok(pat1Reg.success && pat1Reg.patient);
  const patient1Id = pat1Reg.patient.patient_id;

  const pat1Login = createPatientLoginAccount({
    admin,
    patientId: patient1Id,
    email: "alpha@example.local",
    temporaryPassword: "KiteRiver!9482Mango",
  });
  assert.ok(pat1Login.success && pat1Login.user_id, pat1Login.error);
  const patient1UserId = pat1Login.user_id;
  const p1User = store.users.find((u) => u.user_id === patient1UserId)!;
  p1User.must_change_password = false;

  const pat2Reg = registerPatientInHospital({
    actor: admin,
    fullName: "Patient Beta",
    dateOfBirth: "1991-09-03",
    sex: "male",
    bloodGroup: "A+",
    email: "beta@example.local",
  });
  assert.ok(pat2Reg.success && pat2Reg.patient);
  const patient2Id = pat2Reg.patient.patient_id;

  const pat2Login = createPatientLoginAccount({
    admin,
    patientId: patient2Id,
    email: "beta@example.local",
    temporaryPassword: "SilverPine!7361Cedar",
  });
  assert.ok(pat2Login.success && pat2Login.user_id, pat2Login.error);
  const patient2UserId = pat2Login.user_id;
  const p2User = store.users.find((u) => u.user_id === patient2UserId)!;
  p2User.must_change_password = false;

  const docActor1 = {
    user_id: doctor1Id,
    role: "doctor" as const,
    hospital_id: hospital1Id,
  };
  const docActor2 = {
    user_id: doctor1Id,
    role: "doctor" as const,
    hospital_id: hospital2Id,
  };

  store.patientHospitals.push({
    patient_id: patient1Id,
    hospital_id: hospital2Id,
    local_patient_id: "CHC-1001",
    linked_at: nowIso,
  });

  // Create 4 records for Patient 1 across two hospitals, types, and dates
  const rec1 = confirmAndSaveIntakeRecord({
    actor: docActor1,
    patientId: patient1Id,
    recordTitle: "Comprehensive HbA1c Lab Panel",
    recordType: "lab_report",
    recordDate: "2026-02-10",
    content:
      "Patient Alpha. HbA1c: 7.4 %. Glucose: 148 mg/dL. Diagnosed with Type 2 Diabetes. Medication: Metformin 500 mg daily.",
    observations: [
      {
        name: "hba1c",
        value: 7.4,
        unit: "%",
        observed_date: "2026-02-10",
        reference_low: 4.0,
        reference_high: 5.6,
        source_snippet: "HbA1c: 7.4 %",
      },
    ],
    medications: [
      {
        drug_name: "metformin",
        dose_value: 500,
        dose_unit: "mg",
        frequency: "daily",
        status: "active",
        source_snippet: "Medication: Metformin 500 mg daily.",
      },
    ],
    allergies: [],
    demographics: [],
    diagnoses: [
      {
        condition: "type 2 diabetes",
        polarity: "present",
        source_snippet: "Diagnosed with Type 2 Diabetes.",
      },
    ],
  });
  assert.ok(rec1.success && rec1.record);

  const rec2 = confirmAndSaveIntakeRecord({
    actor: docActor1,
    patientId: patient1Id,
    recordTitle: "Lipid & Metabolic Lab Follow-up",
    recordType: "lab_report",
    recordDate: "2026-05-15",
    content:
      "Patient Alpha. HbA1c: 6.9 %. Allergy: Penicillin (rash). Medication: Atorvastatin 20 mg nightly.",
    observations: [
      {
        name: "hba1c",
        value: 6.9,
        unit: "%",
        observed_date: "2026-05-15",
        reference_low: 4.0,
        reference_high: 5.6,
        source_snippet: "HbA1c: 6.9 %",
      },
    ],
    medications: [
      {
        drug_name: "atorvastatin",
        dose_value: 20,
        dose_unit: "mg",
        frequency: "nightly",
        status: "active",
        source_snippet: "Medication: Atorvastatin 20 mg nightly.",
      },
    ],
    allergies: [
      {
        substance: "penicillin",
        is_nkda: false,
        reaction: "rash",
        source_snippet: "Allergy: Penicillin (rash).",
      },
    ],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(rec2.success && rec2.record);

  const rec3 = confirmAndSaveIntakeRecord({
    actor: docActor2,
    patientId: patient1Id,
    recordTitle: "Cardiology Outpatient Clinic Note",
    recordType: "clinic_note",
    recordDate: "2026-08-01",
    content:
      "Cardiology consultation. Prescribed Amoxicillin 500 mg TID for dental prophylaxis despite penicillin allergy.",
    observations: [],
    medications: [
      {
        drug_name: "amoxicillin",
        dose_value: 500,
        dose_unit: "mg",
        frequency: "TID",
        status: "active",
        source_snippet: "Prescribed Amoxicillin 500 mg TID",
      },
    ],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(rec3.success && rec3.record);

  const rec4 = confirmAndSaveIntakeRecord({
    actor: docActor1,
    patientId: patient1Id,
    recordTitle: "Discharge Summary 2025",
    recordType: "discharge_summary",
    recordDate: "2025-11-20",
    content: "Discharged in stable condition.",
    observations: [],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(rec4.success && rec4.record);

  // Patient 2 record (for IDOR checks)
  const pat2Rec = confirmAndSaveIntakeRecord({
    actor: docActor1,
    patientId: patient2Id,
    recordTitle: "Beta Private Genetic Panel",
    recordType: "lab_report",
    recordDate: "2026-03-01",
    content: "Confidential Beta lab results.",
    observations: [],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(pat2Rec.success && pat2Rec.record);

  return {
    admin,
    hospital1Id,
    hospital2Id,
    doctor1Id,
    doctor2Id,
    patient1Id,
    patient1UserId,
    patient2Id,
    patient2UserId,
    rec1Id: rec1.record.record_id,
    rec2Id: rec2.record.record_id,
    rec3Id: rec3.record.record_id,
    rec4Id: rec4.record.record_id,
    pat2RecId: pat2Rec.record.record_id,
  };
}

// ---------------------------------------------------------------------------
// 1. Group CRUD: create, rename, edit members, uniqueness, non-revoking delete
// ---------------------------------------------------------------------------
await runSuite("1. Record Group CRUD, validation, uniqueness & non-revoking deletion", () => {
  const f = setupFixture();

  const created = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "Diabetes care",
    description: "HbA1c and endocrine labs",
    recordIds: [f.rec1Id, f.rec2Id],
  });
  assert.equal(created.success, true);
  assert.ok(created.group);
  assert.equal(created.group.recordIds.length, 2);

  // Case-insensitive duplicate name per patient rejected
  const dup = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "diabetes CARE",
    recordIds: [f.rec1Id],
  });
  assert.equal(dup.success, false);
  assert.equal(dup.statusCode, 409);

  // Patient 2 CAN use the same group name independently
  const pat2SameName = createRecordGroup({
    patientUserId: f.patient2UserId,
    patientId: f.patient2Id,
    name: "Diabetes care",
    recordIds: [f.pat2RecId],
  });
  assert.equal(pat2SameName.success, true);

  // Empty or overly long name rejected
  const emptyName = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "   ",
  });
  assert.equal(emptyName.success, false);
  assert.equal(emptyName.statusCode, 400);

  const tooLongName = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "A".repeat(61),
  });
  assert.equal(tooLongName.success, false);
  assert.equal(tooLongName.statusCode, 400);

  // Rename & update membership
  const renamed = renameRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    groupId: created.group.id,
    name: "Endocrine & Labs",
    description: "Updated note",
  });
  assert.equal(renamed.success, true);
  assert.equal(renamed.group?.name, "Endocrine & Labs");

  const updatedMembers = updateRecordGroupMembers({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    groupId: created.group.id,
    recordIds: [f.rec1Id, f.rec2Id, f.rec3Id],
  });
  assert.equal(updatedMembers.success, true);
  assert.deepEqual(updatedMembers.group?.recordIds, [
    f.rec1Id,
    f.rec2Id,
    f.rec3Id,
  ]);

  // Grant consent from this group, then DELETE the group -> consents MUST remain Active
  const now = new Date();
  const validFrom = now.toISOString();
  const validUntil = new Date(now.getTime() + 14 * 86400_000).toISOString();
  const granted = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: created.group.recordIds,
    permission: "view_and_analyze",
    validFrom,
    validUntil,
    groupId: created.group.id,
    selectionLabel: `Group: ${created.group.name}`,
    selectionMode: "group",
    now,
  });
  assert.equal(granted.success, true);
  assert.equal(granted.createdConsentIds.length, 3);

  const deleted = deleteRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    groupId: created.group.id,
  });
  assert.equal(deleted.success, true);

  const docAuth = getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view");
  assert.equal(
    docAuth.length,
    3,
    "Deleting a group must NEVER revoke existing consents"
  );
  assert.equal(
    computeGroupGrantStatus(granted.groupGrant!),
    "Active"
  );
});

// ---------------------------------------------------------------------------
// 2. Snapshot invariant: adding a record later does NOT auto-share; pending alert & update
// ---------------------------------------------------------------------------
await runSuite("2. Snapshot invariant, pending group addition alert & locked-window update", () => {
  const f = setupFixture();

  const grp = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "Labs 2026",
    recordIds: [f.rec1Id, f.rec2Id],
  });
  assert.ok(grp.group);

  const now = new Date();
  const validFrom = now.toISOString();
  const validUntil = new Date(now.getTime() + 30 * 86400_000).toISOString();

  const grantRes = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: grp.group.recordIds,
    permission: "view",
    validFrom,
    validUntil,
    groupId: grp.group.id,
    now,
  });
  assert.equal(grantRes.success, true);
  assert.ok(grantRes.groupGrant);
  assert.equal(getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view").length, 2);

  // Add rec3 to the group AFTER granting -> doctor MUST still see only 2 records
  const editRes = updateRecordGroupMembers({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    groupId: grp.group.id,
    recordIds: [f.rec1Id, f.rec2Id, f.rec3Id],
  });
  assert.equal(editRes.success, true);

  const authorizedAfterEdit = getAuthorizedRecords(
    f.doctor1Id,
    f.patient1Id,
    "view"
  );
  assert.deepEqual(
    authorizedAfterEdit.map((r) => r.record_id).sort((a, b) => a - b),
    [f.rec1Id, f.rec2Id]
  );

  // Alert helper detects 1 pending record added since snapshot
  const alerts = getActiveGrantsWithPendingGroupAdditions(
    f.patient1Id,
    grp.group.id
  );
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].added_count, 1);
  assert.deepEqual(alerts[0].added_record_ids, [f.rec3Id]);

  // Update shared records via updateGroupGrantRecords -> adds rec3 and removes rec1 while keeping permission & validUntil unchanged
  const updRes = updateGroupGrantRecords({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    groupGrantId: grantRes.groupGrant.id,
    targetRecordIds: [f.rec2Id, f.rec3Id],
  });
  assert.equal(updRes.success, true);
  assert.equal(updRes.addedCount, 1);
  assert.equal(updRes.removedCount, 1);
  assert.equal(grantRes.groupGrant.permission, "view");
  assert.equal(grantRes.groupGrant.validUntil, validUntil);

  const authorizedAfterUpdate = getAuthorizedRecords(
    f.doctor1Id,
    f.patient1Id,
    "view"
  );
  assert.deepEqual(
    authorizedAfterUpdate.map((r) => r.record_id).sort((a, b) => a - b),
    [f.rec2Id, f.rec3Id]
  );
});

// ---------------------------------------------------------------------------
// 3. Quick Filter & "All Existing Records" snapshot semantics
// ---------------------------------------------------------------------------
await runSuite("3. Quick filter matching and 'All records' explicit confirmation + snapshot", () => {
  const f = setupFixture();

  const lab2026Filter = filterPatientRecordsForBulk({
    patientId: f.patient1Id,
    recordType: "lab_report",
    hospitalId: f.hospital1Id,
    dateFrom: "2026-01-01",
    dateTo: "2026-12-31",
  });
  assert.deepEqual(
    lab2026Filter.recordIds.sort((a, b) => a - b),
    [f.rec1Id, f.rec2Id]
  );

  const now = new Date();
  const validFrom = now.toISOString();
  const validUntil = new Date(now.getTime() + 10 * 86400_000).toISOString();

  // "All existing records" requires explicit confirmAllRecords when requireExplicitAllConfirm is true
  const rejectedAll = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: [f.rec1Id, f.rec2Id, f.rec3Id, f.rec4Id],
    permission: "view",
    validFrom,
    validUntil,
    selectionMode: "all",
    requireExplicitAllConfirm: true,
    confirmAllRecords: false,
    now,
  });
  assert.equal(rejectedAll.success, false);
  assert.equal(rejectedAll.statusCode, 400);

  const grantedAll = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: [f.rec1Id, f.rec2Id, f.rec3Id, f.rec4Id],
    permission: "view",
    validFrom,
    validUntil,
    selectionMode: "all",
    requireExplicitAllConfirm: true,
    confirmAllRecords: true,
    now,
  });
  assert.equal(grantedAll.success, true);
  assert.equal(getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view").length, 4);

  // Upload a NEW record AFTER granting "All existing records" -> doctor MUST NOT see it
  const futureRec = confirmAndSaveIntakeRecord({
    actor: {
      user_id: f.doctor1Id,
      role: "doctor",
      hospital_id: f.hospital1Id,
    },
    patientId: f.patient1Id,
    recordTitle: "New Post-Grant Upload",
    recordType: "clinic_note",
    recordDate: "2026-09-01",
    content: "Private post-grant note.",
    observations: [],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(futureRec.success && futureRec.record);

  const stillVisible = getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view");
  assert.equal(stillVisible.length, 4);
  assert.equal(
    stillVisible.some((r) => r.record_id === futureRec.record!.record_id),
    false
  );
});

// ---------------------------------------------------------------------------
// 4. Partial revocation, Revoke All & downstream RAG/Timeline/Flags/AI cache cutoff
// ---------------------------------------------------------------------------
await runSuite("4. Partial revocation and Revoke All propagate immediately across search, timeline, flags & AI", async () => {
  const f = setupFixture();
  const prevAiProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = "fake";

  try {
    const now = new Date();
    const validFrom = now.toISOString();
    const validUntil = new Date(now.getTime() + 15 * 86400_000).toISOString();

    const grantRes = createGroupConsentGrant({
      patientUserId: f.patient1UserId,
      patientId: f.patient1Id,
      doctorUserId: f.doctor1Id,
      recordIds: [f.rec1Id, f.rec2Id, f.rec3Id],
      permission: "view_and_analyze",
      validFrom,
      validUntil,
      selectionLabel: "Diabetes & Cardiology Bundle",
      now,
    });
    assert.equal(grantRes.success, true);
    assert.ok(grantRes.groupGrant);

    // Verify doctor sees all 3 across search, timeline, flags, and AI summary
    const searchBefore = searchAuthorizedPatientRecords(
      f.doctor1Id,
      f.patient1Id,
      "hba1c"
    );
    assert.equal(searchBefore.total_authorized_records, 3);
    assert.equal(searchBefore.results.length >= 2, true);

    const timelineBefore = buildPatientLongitudinalTimeline(
      f.doctor1Id,
      f.patient1Id
    );
    assert.ok(timelineBefore.series.length >= 1);

    const flagsBefore = getDoctorPatientFlags(f.doctor1Id, f.patient1Id);
    assert.ok(flagsBefore.all_flags.length >= 1); // Penicillin allergy vs Amoxicillin contradiction!

    const aiBefore = await generatePatientAiSummary({
      doctorUserId: f.doctor1Id,
      patientId: f.patient1Id,
      question: "Summarize allergies and medications",
    });
    assert.equal(aiBefore.status !== "no_analyze_permission", true);

    // Revoke single record consent (rec3 - Amoxicillin) -> status becomes "Partially revoked"
    const consentForRec3 = store.patientConsents.find(
      (c) =>
        c.groupGrantId === grantRes.groupGrant!.id && c.record_id === f.rec3Id
    )!;
    revokeConsent({
      patientUserId: f.patient1UserId,
      patientId: f.patient1Id,
      consentId: consentForRec3.consent_id,
    });

    assert.equal(
      computeGroupGrantStatus(grantRes.groupGrant),
      "Partially revoked"
    );
    const afterPartial = getAuthorizedRecords(
      f.doctor1Id,
      f.patient1Id,
      "view"
    );
    assert.deepEqual(
      afterPartial.map((r) => r.record_id).sort((a, b) => a - b),
      [f.rec1Id, f.rec2Id]
    );

    // Revoke remaining consents in the group grant via revokeGroupGrant
    const revokeAllRes = revokeGroupGrant({
      patientUserId: f.patient1UserId,
      patientId: f.patient1Id,
      groupGrantId: grantRes.groupGrant.id,
    });
    assert.equal(revokeAllRes.success, true);
    assert.equal(revokeAllRes.revokedCount, 2);
    assert.equal(computeGroupGrantStatus(grantRes.groupGrant), "Revoked");

    assert.equal(
      getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view").length,
      0
    );
    assert.equal(
      searchAuthorizedPatientRecords(f.doctor1Id, f.patient1Id, "hba1c")
        .results.length,
      0
    );
    assert.equal(
      buildPatientLongitudinalTimeline(f.doctor1Id, f.patient1Id).series
        .length,
      0
    );
    assert.equal(
      getDoctorPatientFlags(f.doctor1Id, f.patient1Id).all_flags.length,
      0
    );
    const aiAfter = await generatePatientAiSummary({
      doctorUserId: f.doctor1Id,
      patientId: f.patient1Id,
      question: "Summarize allergies",
    });
    assert.equal(aiAfter.success, false);
    assert.equal(aiAfter.status, "no_analyze_permission");
  } finally {
    if (prevAiProvider === undefined) {
      delete process.env.AI_PROVIDER;
    } else {
      process.env.AI_PROVIDER = prevAiProvider;
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Duplicate skipping, permission upgrade, atomic rollback, limits & IDOR
// ---------------------------------------------------------------------------
await runSuite("5. Duplicate skipping, atomic failure rollback, limits, and strict IDOR blocks", () => {
  const f = setupFixture();
  const now = new Date();
  const validFrom = now.toISOString();
  const validUntil = new Date(now.getTime() + 10 * 86400_000).toISOString();

  // Existing active consent for rec1 with view_and_analyze, and rec2 with view
  const c1 = grantRecordConsent({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    recordId: f.rec1Id,
    doctorUserId: f.doctor1Id,
    permission: "view_and_analyze",
    validFrom,
    validUntil,
  });
  const c2 = grantRecordConsent({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    recordId: f.rec2Id,
    doctorUserId: f.doctor1Id,
    permission: "view",
    validFrom,
    validUntil,
  });

  // Bulk grant [rec1, rec2, rec3] at 'view': rec1 and rec2 already have >= 'view' -> skipped! Only rec3 created!
  const dupViewGrant = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: [f.rec1Id, f.rec2Id, f.rec3Id],
    permission: "view",
    validFrom,
    validUntil,
    now,
  });
  assert.equal(dupViewGrant.success, true);
  assert.deepEqual(
    dupViewGrant.skippedRecordIds.sort((a, b) => a - b),
    [f.rec1Id, f.rec2Id]
  );
  assert.equal(dupViewGrant.createdConsentIds.length, 1);

  const storedC1 = store.patientConsents.find(
    (c) => c.consent_id === c1.consent_id
  )!;
  const storedC2 = store.patientConsents.find(
    (c) => c.consent_id === c2.consent_id
  )!;
  assert.equal(storedC1.permission, "view_and_analyze");
  assert.equal(storedC2.permission, "view");

  // Atomic failure: mixing Patient 1 record with Patient 2 record -> 403 and ZERO new consents created
  const consentsBefore = store.patientConsents.length;
  const grantsBefore = store.groupGrants.length;
  const idorGrant = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: [f.rec4Id, f.pat2RecId],
    permission: "view",
    validFrom,
    validUntil,
    now,
  });
  assert.equal(idorGrant.success, false);
  assert.equal(idorGrant.statusCode, 403);
  assert.equal(store.patientConsents.length, consentsBefore);
  assert.equal(store.groupGrants.length, grantsBefore);

  // Atomic failure: withdrawn record -> 400 and ZERO new consents created
  const rec4Obj = store.medicalRecords.find((r) => r.record_id === f.rec4Id)!;
  rec4Obj.is_withdrawn = true;
  const withdrawnGrant = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: [f.rec3Id, f.rec4Id],
    permission: "view_and_analyze",
    validFrom,
    validUntil,
    now,
  });
  assert.equal(withdrawnGrant.success, false);
  assert.equal(withdrawnGrant.statusCode, 400);
  assert.equal(store.patientConsents.length, consentsBefore);
  assert.equal(store.groupGrants.length, grantsBefore);
  rec4Obj.is_withdrawn = false;

  // Patient 2 cannot create a group with Patient 1 records or edit/delete Patient 1's group
  const pat1Group = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: "Alpha Private",
    recordIds: [f.rec1Id],
  }).group!;

  assert.equal(
    renameRecordGroup({
      patientUserId: f.patient2UserId,
      patientId: f.patient2Id,
      groupId: pat1Group.id,
      name: "Hijacked",
    }).statusCode,
    403
  );
  assert.equal(
    deleteRecordGroup({
      patientUserId: f.patient2UserId,
      patientId: f.patient2Id,
      groupId: pat1Group.id,
    }).statusCode,
    403
  );
  assert.equal(
    createGroupConsentGrant({
      patientUserId: f.patient2UserId,
      patientId: f.patient2Id,
      doctorUserId: f.doctor1Id,
      recordIds: [f.pat2RecId],
      permission: "view",
      validFrom,
      validUntil,
      groupId: pat1Group.id,
      now,
    }).statusCode,
    403
  );

  // Max 500 records per grant cap check
  const overLimitIds = Array.from(
    { length: MAX_BULK_GRANT_RECORDS + 1 },
    (_, idx) => idx + 1
  );
  const overLimitRes = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: overLimitIds,
    permission: "view",
    validFrom,
    validUntil,
    now,
  });
  assert.equal(overLimitRes.success, false);
  assert.equal(overLimitRes.statusCode, 400);

  // Rate limit constant check
  assert.equal(MAX_GROUP_GRANTS_PER_HOUR, 30);
});

// ---------------------------------------------------------------------------
// 6. Privacy-preserving Audit Logs & Disk Persistence Round-Trip
// ---------------------------------------------------------------------------
await runSuite("6. Zero-leak audit logs (no titles/group names) and persistence round-trip", () => {
  const f = setupFixture();
  const secretGroupName = "Secret Oncology Care Group XYZ";

  const grp = createRecordGroup({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    name: secretGroupName,
    recordIds: [f.rec1Id, f.rec2Id],
  }).group!;

  const now = new Date();
  const grantRes = createGroupConsentGrant({
    patientUserId: f.patient1UserId,
    patientId: f.patient1Id,
    doctorUserId: f.doctor1Id,
    recordIds: grp.recordIds,
    permission: "view_and_analyze",
    validFrom: now.toISOString(),
    validUntil: new Date(now.getTime() + 7 * 86400_000).toISOString(),
    groupId: grp.id,
    now,
  });
  assert.equal(grantRes.success, true);

  for (const log of store.auditLogs) {
    const reasonText = log.reason ?? "";
    assert.equal(
      reasonText.includes(secretGroupName),
      false,
      "Audit log must never contain group name"
    );
    assert.equal(
      reasonText.includes("Comprehensive HbA1c"),
      false,
      "Audit log must never contain record title"
    );
  }

  // Persistence round-trip to temp store file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hrag-group-test-"));
  const tmpFile = path.join(tmpDir, "store.json");
  saveStoreSync(tmpFile);

  resetStore();
  assert.equal(store.recordGroups.length, 0);
  assert.equal(store.groupGrants.length, 0);

  const loadStatus = loadStoreFromDisk(tmpFile);
  assert.equal(loadStatus.status, "loaded");
  assert.equal(store.recordGroups.length, 1);
  assert.equal(store.recordGroups[0].name, secretGroupName);
  assert.equal(store.groupGrants.length, 1);
  assert.equal(store.groupGrants[0].consentIds.length, 2);
  assert.ok(
    store.patientConsents.some(
      (c) => c.groupGrantId === store.groupGrants[0].id
    )
  );

  // Restore default persistence disabled state for test isolation
  setPersistenceEnabled(false, DEFAULT_STORE_FILE_PATH);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 7. End-to-End HTTP Tests: Group UI, Bulk Wizard, Step-up, Revoke, Doctor Zero-Leak, Request Group Approval
// ---------------------------------------------------------------------------
await runSuite("7. End-to-end HTTP flows (groups, bulk consent wizard, revoke all, request approval, doctor zero-leak)", async () => {
  const f = setupFixture();

  // Create a pending access request from Doctor 2 for Patient 1
  const reqRes = createAccessRequest({
    doctorUserId: f.doctor2Id,
    patientId: f.patient1Id,
    requestedPermission: "view",
    requestedDurationDays: 14,
    purpose: "Endocrinology consultation for diabetes follow-up labs.",
  });
  assert.equal(reqRes.success, true);
  assert.ok(reqRes.request);

  const app = createTestExpressApp();
  const { server, baseUrl } = await startTestServer(app);

  try {
    const patJar = new HttpCookieJar();

    // Sign in as Patient 1 (sets recentAuthAt within 5 min step-up window)
    const loginPageRes = await fetch(`${baseUrl}/login`);
    patJar.captureFromResponse(loginPageRes);
    const loginCsrf = extractCsrfToken(await loginPageRes.text());

    const loginRes = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: patJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: loginCsrf,
        email: "alpha@example.local",
        password: "KiteRiver!9482Mango",
      }).toString(),
      redirect: "manual",
    });
    patJar.captureFromResponse(loginRes);
    assert.equal(loginRes.status, 303);

    // 7a. Create a Record Group via POST /patient/groups
    const groupsPageRes = await fetch(`${baseUrl}/patient/groups`, {
      headers: { Cookie: patJar.toHeader() },
    });
    assert.equal(groupsPageRes.status, 200);
    const groupsHtml = await groupsPageRes.text();
    const grpCsrf = extractCsrfToken(groupsHtml);

    const createGrpBody = new URLSearchParams({
      csrf_token: grpCsrf,
      name: "Private Endocrine Bundle",
      description: "My diabetes labs",
    });
    createGrpBody.append("record_ids", String(f.rec1Id));
    createGrpBody.append("record_ids", String(f.rec2Id));

    const createGrpRes = await fetch(`${baseUrl}/patient/groups`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: patJar.toHeader(),
      },
      body: createGrpBody.toString(),
      redirect: "manual",
    });
    assert.equal(createGrpRes.status, 303);
    const createdGroup = store.recordGroups.find(
      (g) => g.name === "Private Endocrine Bundle"
    );
    assert.ok(createdGroup);

    // 7b. Grant Consent Wizard via POST /patient/consents/new with mode=group
    const wizardGet = await fetch(
      `${baseUrl}/patient/consents/new?mode=group&group_id=${createdGroup.id}`,
      { headers: { Cookie: patJar.toHeader() } }
    );
    assert.equal(wizardGet.status, 200);
    const wizardHtml = await wizardGet.text();
    assert.ok(wizardHtml.includes("Private Endocrine Bundle"));
    const wizardCsrf = extractCsrfToken(wizardHtml);

    const now = new Date();
    const validFromStr = now.toISOString().slice(0, 16);
    const validUntilStr = new Date(now.getTime() + 10 * 86400_000)
      .toISOString()
      .slice(0, 16);

    const wizardParams = new URLSearchParams({
      csrf_token: wizardCsrf,
      wizard_submit: "1",
      confirm_review: "1",
      doctor_user_id: String(f.doctor1Id),
      selection_mode: "group",
      group_id: String(createdGroup.id),
      permission: "view_and_analyze",
      valid_from: validFromStr,
      valid_until: validUntilStr,
    });
    wizardParams.append("selected_record_ids", String(f.rec1Id));
    wizardParams.append("selected_record_ids", String(f.rec2Id));

    const wizardPost = await fetch(`${baseUrl}/patient/consents/new`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: patJar.toHeader(),
      },
      body: wizardParams.toString(),
      redirect: "manual",
    });
    assert.equal(wizardPost.status, 303);
    assert.equal(wizardPost.headers.get("location"), "/patient/consents");
    assert.equal(
      getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view").length,
      2
    );

    // Verify /patient/consents renders the Group Grant row and expandable records
    const consentsGet = await fetch(`${baseUrl}/patient/consents`, {
      headers: { Cookie: patJar.toHeader() },
    });
    assert.equal(consentsGet.status, 200);
    const consentsHtml = await consentsGet.text();
    assert.ok(consentsHtml.includes("Group: Private Endocrine Bundle"));
    assert.ok(consentsHtml.includes("Update shared records"));

    // 7c. Approve Doctor 2's access request using selection_mode=group
    const reqReviewGet = await fetch(
      `${baseUrl}/patient/requests/${reqRes.request!.id}/review`,
      { headers: { Cookie: patJar.toHeader() } }
    );
    assert.equal(reqReviewGet.status, 200);
    const reqReviewHtml = await reqReviewGet.text();
    const reqCsrf = extractCsrfToken(reqReviewHtml);

    const approveBody = new URLSearchParams({
      csrf_token: reqCsrf,
      selection_mode: "group",
      group_id: String(createdGroup.id),
      permission: "view",
      valid_until: validUntilStr,
    });
    approveBody.append("record_ids", String(f.rec1Id));
    approveBody.append("record_ids", String(f.rec2Id));

    const approvePost = await fetch(
      `${baseUrl}/patient/requests/${reqRes.request!.id}/approve`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: patJar.toHeader(),
        },
        body: approveBody.toString(),
        redirect: "manual",
      }
    );
    assert.equal(approvePost.status, 303);
    assert.equal(
      getAuthorizedRecords(f.doctor2Id, f.patient1Id, "view").length,
      2
    );

    // 7d. Doctor Zero-Leak HTTP check: Doctor 1 signs in & views /doctor/patients/:id
    const doc1User = store.users.find((u) => u.user_id === f.doctor1Id)!;
    doc1User.totpEnabled = false;
    const docJar = new HttpCookieJar();
    const docLoginGet = await fetch(`${baseUrl}/login`);
    docJar.captureFromResponse(docLoginGet);
    const docLoginCsrf = extractCsrfToken(await docLoginGet.text());

    const docLoginPost = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: docJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: docLoginCsrf,
        email: "alice.carter@mgh.local",
        password: "DoctorPassword123!",
      }).toString(),
      redirect: "manual",
    });
    docJar.captureFromResponse(docLoginPost);
    doc1User.totpEnabled = true;

    const docPatRes = await fetch(
      `${baseUrl}/doctor/patients/${f.patient1Id}`,
      { headers: { Cookie: docJar.toHeader() } }
    );
    assert.equal(docPatRes.status, 200);
    const docPatHtml = await docPatRes.text();
    assert.equal(
      docPatHtml.includes("Private Endocrine Bundle"),
      false,
      "Doctor view must NEVER leak patient group names"
    );
    assert.equal(
      docPatHtml.includes("Discharge Summary 2025"),
      false,
      "Doctor view must NEVER leak unshared record titles"
    );

    // 7e. Patient revokes entire Group Grant via POST /patient/consents/groups/:grantId/revoke
    const targetGrant = store.groupGrants.find(
      (g) => g.doctorId === f.doctor1Id && g.patientId === f.patient1Id
    )!;
    const revokeAllRes = await fetch(
      `${baseUrl}/patient/consents/groups/${targetGrant.id}/revoke`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: patJar.toHeader(),
        },
        body: new URLSearchParams({
          csrf_token: extractCsrfToken(consentsHtml),
        }).toString(),
        redirect: "manual",
      }
    );
    assert.equal(revokeAllRes.status, 303);
    assert.equal(
      getAuthorizedRecords(f.doctor1Id, f.patient1Id, "view").length,
      0
    );
  } finally {
    server.close();
  }
});

console.log(
  `\nAll ${passedSuites} group consent and bulk sharing test suites passed.`
);
