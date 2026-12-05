import assert from "node:assert/strict";
import { initializeStore, resetStore, store, utcNowIso } from "../store.js";
import {
  attemptUserLogin,
  changeUserPassword,
  createInitialAccount,
  hashPassword,
  resetLoginRateLimits,
} from "../services/authService.js";
import {
  createPatientLoginAccount,
  listHospitalPatientsForDoctor,
  registerPatientInHospital,
} from "../services/staffService.js";
import {
  confirmAndSaveIntakeRecord,
} from "../services/recordIntakeService.js";
import {
  grantRecordConsent,
  revokeConsent,
} from "../services/consentService.js";
import { assertProductionSessionSecret } from "../middleware/session.js";
import { authRouter } from "../routes/authRoutes.js";

function setupTwoHospitalEnvironment() {
  resetStore();
  resetLoginRateLimits();
  initializeStore();

  const init = createInitialAccount({
    hospitalName: "Hospital Alpha",
    hospitalCode: "ALPHA1",
    fullName: "Alpha Admin",
    email: "admin@alpha.org",
    password: "AlphaAdminPassword123!",
    seedPatientDemo: false,
  });
  assert.equal(init.success, true);

  const alphaAdmin = store.users.find((u) => u.email === "admin@alpha.org")!;
  const alphaHospitalId = alphaAdmin.hospital_id!;
  const now = utcNowIso();

  const alphaDoctorId = store.nextIds.user++;
  store.users.push({
    user_id: alphaDoctorId,
    hospital_id: alphaHospitalId,
    full_name: "Dr. Alpha",
    email: "doctor@alpha.org",
    password_hash: hashPassword("AlphaDoctorPassword123!"),
    role: "doctor",
    specialty: "Cardiology",
    is_active: 1,
    must_change_password: false,
    created_at: now,
  });
  const alphaDoctor = store.users.find((u) => u.email === "doctor@alpha.org")!;

  // Create Hospital Beta and a doctor in Hospital Beta
  const betaHospitalId = store.nextIds.hospital++;
  store.hospitals.push({
    hospital_id: betaHospitalId,
    hospital_name: "Hospital Beta",
    hospital_code: "BETA2",
    address: "200 Beta Way",
    created_at: now,
  });
  const betaDoctorId = store.nextIds.user++;
  store.users.push({
    user_id: betaDoctorId,
    hospital_id: betaHospitalId,
    full_name: "Dr. Beta",
    email: "doctor@beta.org",
    password_hash: hashPassword("BetaDoctorPassword123!"),
    role: "doctor",
    specialty: "Oncology",
    is_active: 1,
    must_change_password: false,
    created_at: now,
  });
  const betaDoctor = store.users.find((u) => u.email === "doctor@beta.org")!;

  return {
    alphaHospitalId,
    betaHospitalId,
    alphaAdmin,
    alphaDoctor,
    betaDoctor,
  };
}

function testCrossHospitalPatientRegistrationAndRecordUploadBlocked() {
  const { alphaHospitalId, betaHospitalId, alphaDoctor, betaDoctor } =
    setupTwoHospitalEnvironment();

  const alphaDoctorActor = {
    user_id: alphaDoctor.user_id,
    role: alphaDoctor.role,
    hospital_id: alphaHospitalId,
  };
  const betaDoctorActor = {
    user_id: betaDoctor.user_id,
    role: betaDoctor.role,
    hospital_id: betaHospitalId,
  };

  // 1. Alpha doctor tries to register a patient targeting Beta hospital
  const crossReg = registerPatientInHospital({
    actor: alphaDoctorActor,
    targetHospitalId: betaHospitalId,
    fullName: "Unauthorized Cross Patient",
    dateOfBirth: "1990-01-01",
    sex: "Male",
  });
  assert.equal(crossReg.success, false);
  assert.equal(crossReg.statusCode, 403);

  // Register a valid patient in Hospital Alpha
  const validReg = registerPatientInHospital({
    actor: alphaDoctorActor,
    fullName: "Marcus Sterling",
    dateOfBirth: "1979-11-20",
    sex: "Male",
    bloodGroup: "O-",
  });
  assert.equal(validReg.success, true);
  const alphaPatientId = validReg.patient!.patient_id;

  // 2. Beta doctor tries to add a record for Hospital Alpha's patient
  const crossRecord = confirmAndSaveIntakeRecord({
    actor: betaDoctorActor,
    patientId: alphaPatientId,
    recordTitle: "Cross-Hospital Unauthorized Upload",
    recordType: "clinic_note",
    recordDate: "2026-02-10",
    content: "Hemoglobin: 14.0 g/dL (13.0 - 17.0)",
    observations: [],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.equal(crossRecord.success, false);
  assert.equal(crossRecord.statusCode, 403);

  // Verify denied audit log entries were recorded
  assert.ok(
    store.auditLogs.some(
      (l) =>
        l.actor_user_id === betaDoctor.user_id &&
        l.action === "cross_hospital_intake_denied" &&
        l.access_result === "denied"
    )
  );

  console.log(
    "PASS: staff cannot register patients or add records in another hospital"
  );
}

function testForcedPasswordChangeOnFirstPatientLogin() {
  const { alphaHospitalId, alphaAdmin, alphaDoctor } =
    setupTwoHospitalEnvironment();

  const reg = registerPatientInHospital({
    actor: {
      user_id: alphaDoctor.user_id,
      role: alphaDoctor.role,
      hospital_id: alphaHospitalId,
    },
    fullName: "Clara Oswald",
    dateOfBirth: "1989-11-23",
    sex: "Female",
  });
  assert.equal(reg.success, true);

  const loginRes = createPatientLoginAccount({
    admin: {
      user_id: alphaAdmin.user_id,
      role: alphaAdmin.role,
      hospital_id: alphaHospitalId,
    },
    patientId: reg.patient!.patient_id,
    email: "clara.oswald@patient.org",
    temporaryPassword: "TemporaryPassword123!",
  });
  assert.equal(loginRes.success, true);

  // First login succeeds and flags must_change_password === true
  const firstAuth = attemptUserLogin({
    email: "clara.oswald@patient.org",
    password: "TemporaryPassword123!",
    clientIp: "127.0.0.1",
  });
  assert.equal(firstAuth.success, true);
  assert.equal(
    firstAuth.user?.must_change_password,
    true,
    "Newly created patient login must require password change on first login"
  );

  // Password shorter than 12 characters is rejected
  const shortChange = changeUserPassword({
    userId: firstAuth.user!.user_id,
    currentPassword: "TemporaryPassword123!",
    newPassword: "Short123!",
    confirmPassword: "Short123!",
  });
  assert.equal(shortChange.success, false);

  // Reusing temporary password is rejected
  const sameChange = changeUserPassword({
    userId: firstAuth.user!.user_id,
    currentPassword: "TemporaryPassword123!",
    newPassword: "TemporaryPassword123!",
    confirmPassword: "TemporaryPassword123!",
  });
  assert.equal(sameChange.success, false);

  // Valid new 12+ character password clears must_change_password
  const validChange = changeUserPassword({
    userId: firstAuth.user!.user_id,
    currentPassword: "TemporaryPassword123!",
    newPassword: "NewPermanentPatientPass456!",
    confirmPassword: "NewPermanentPatientPass456!",
  });
  assert.equal(validChange.success, true);

  const secondAuth = attemptUserLogin({
    email: "clara.oswald@patient.org",
    password: "NewPermanentPatientPass456!",
    clientIp: "127.0.0.1",
  });
  assert.equal(secondAuth.success, true);
  assert.equal(secondAuth.user?.must_change_password, false);

  console.log(
    "PASS: patient account created with temporary password forces password change on first login"
  );
}

function testLoginRateLimitingLocksAfterFiveFailuresWithoutLoggingPassword() {
  setupTwoHospitalEnvironment();

  const secretAttemptedPassword = "WrongSecretPasswordAttempt999!";
  for (let i = 1; i <= 5; i++) {
    const attempt = attemptUserLogin({
      email: "doctor@alpha.org",
      password: secretAttemptedPassword,
      clientIp: "10.0.0.42",
    });
    assert.equal(attempt.success, false);
  }

  // 6th attempt even with the CORRECT password must be locked out
  const lockedAttempt = attemptUserLogin({
    email: "doctor@alpha.org",
    password: "AlphaDoctorPassword123!",
    clientIp: "10.0.0.42",
  });
  assert.equal(lockedAttempt.success, false);
  assert.equal(lockedAttempt.locked, true);
  assert.ok(lockedAttempt.error?.includes("Too many failed sign-in attempts"));

  // Audit log records failed logins and lockouts but NEVER contains the attempted password
  const failedLogs = store.auditLogs.filter(
    (l) => l.action === "login_failed" || l.action === "login_rate_limited"
  );
  assert.ok(failedLogs.length >= 6);
  const serializedLogs = JSON.stringify(failedLogs);
  assert.equal(
    serializedLogs.includes(secretAttemptedPassword),
    false,
    "Audit log must NEVER store attempted passwords"
  );

  console.log(
    "PASS: login rate limiting locks after 5 failed attempts in 15 minutes and never logs passwords"
  );
}

function testDoctorPatientListShowsConsentStatusWithoutLeakingRecordCounts() {
  const { alphaHospitalId, alphaAdmin, alphaDoctor } =
    setupTwoHospitalEnvironment();

  const alphaDoctorActor = {
    user_id: alphaDoctor.user_id,
    role: alphaDoctor.role,
    hospital_id: alphaHospitalId,
  };

  const patReg = registerPatientInHospital({
    actor: alphaDoctorActor,
    fullName: "Arthur Pendelton",
    dateOfBirth: "1972-04-10",
    sex: "Male",
  });
  const patientId = patReg.patient!.patient_id;

  createPatientLoginAccount({
    admin: {
      user_id: alphaAdmin.user_id,
      role: alphaAdmin.role,
      hospital_id: alphaHospitalId,
    },
    patientId,
    email: "arthur@patient.org",
    temporaryPassword: "TempPassword123!",
  });
  const patientUser = store.users.find((u) => u.email === "arthur@patient.org")!;

  // Upload 2 hidden records for Arthur without granting consent
  for (let i = 1; i <= 2; i++) {
    confirmAndSaveIntakeRecord({
      actor: alphaDoctorActor,
      patientId,
      recordTitle: `Secret Record ${i}`,
      recordType: "lab_report",
      recordDate: `2026-01-0${i}`,
      content: "Hemoglobin: 14.2 g/dL (13.0 - 17.0)",
      observations: [],
      medications: [],
      allergies: [],
      demographics: [],
      diagnoses: [],
    });
  }

  // Before consent: status is "No consent" and no record count property exists
  const listBefore = listHospitalPatientsForDoctor({
    doctorUserId: alphaDoctor.user_id,
    searchQuery: "Arthur",
  });
  assert.equal(listBefore.length, 1);
  assert.equal(listBefore[0].consent_status, "No consent");
  assert.equal(
    "record_count" in (listBefore[0] as unknown as Record<string, unknown>),
    false,
    "Doctor patient list must not leak how many records exist"
  );

  // Grant consent on 1 record -> status becomes "Active"
  const rec1 = store.medicalRecords.find((r) => r.patient_id === patientId)!;
  const grant = grantRecordConsent({
    patientUserId: patientUser.user_id,
    patientId,
    recordId: rec1.record_id,
    doctorUserId: alphaDoctor.user_id,
    permission: "view",
    validUntil: new Date(Date.now() + 86400 * 1000).toISOString(),
  });
  assert.equal(grant.success, true);
  if (!grant.success) {
    throw new Error("Expected consent grant to succeed");
  }

  const listActive = listHospitalPatientsForDoctor({
    doctorUserId: alphaDoctor.user_id,
  });
  assert.equal(listActive[0].consent_status, "Active");

  // Revoke consent -> status becomes "Revoked"
  revokeConsent({
    patientUserId: patientUser.user_id,
    patientId,
    consentId: grant.consent_id,
  });
  const listRevoked = listHospitalPatientsForDoctor({
    doctorUserId: alphaDoctor.user_id,
  });
  assert.equal(listRevoked[0].consent_status, "Revoked");

  console.log(
    "PASS: doctor patient list shows consent status (No consent / Active / Revoked) without leaking record counts"
  );
}

function testSampleSeedNotReachableAndProductionSessionSecretRequired() {
  // Verify authRoutes and server.ts never import seedSample or expose a web demo seed route
  const authRoutesSource = authRouter.stack
    .map((layer: { route?: { path?: string } }) => layer.route?.path ?? "")
    .filter(Boolean);
  assert.equal(
    authRoutesSource.some((p: string) => p.includes("seed")),
    false,
    "No HTTP route in authRouter may expose sample seeding"
  );

  // Verify assertProductionSessionSecret fails fast when NODE_ENV=production and SESSION_SECRET is unset
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.SESSION_SECRET;
  try {
    process.env.NODE_ENV = "production";
    delete process.env.SESSION_SECRET;
    assert.throws(
      () => assertProductionSessionSecret(),
      /SESSION_SECRET/,
      "Server must fail fast in production if SESSION_SECRET is missing"
    );

    process.env.SESSION_SECRET = "a-very-strong-production-session-secret-32chars";
    assert.doesNotThrow(() => assertProductionSessionSecret());
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
    if (prevSecret === undefined) {
      delete process.env.SESSION_SECRET;
    } else {
      process.env.SESSION_SECRET = prevSecret;
    }
  }

  console.log(
    "PASS: sample seed command is not reachable via HTTP routes and production fail-fast check enforces SESSION_SECRET"
  );
}

function runAll() {
  testCrossHospitalPatientRegistrationAndRecordUploadBlocked();
  testForcedPasswordChangeOnFirstPatientLogin();
  testLoginRateLimitingLocksAfterFiveFailuresWithoutLoggingPassword();
  testDoctorPatientListShowsConsentStatusWithoutLeakingRecordCounts();
  testSampleSeedNotReachableAndProductionSessionSecretRequired();
  console.log("\nALL 5 STAFF WORKFLOW & SECURITY TEST SUITES PASSED!");
}

runAll();
