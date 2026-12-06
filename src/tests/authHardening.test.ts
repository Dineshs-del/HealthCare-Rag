import assert from "node:assert/strict";
import path from "node:path";
import express from "express";
import { initializeStore, resetStore, store, utcNowIso } from "../store.js";
import {
  adminResetDoctor2fa,
  adminResetUserPassword,
  attemptUserLogin,
  beginTotpEnrolment,
  changeUserPassword,
  confirmTotpEnrolment,
  createInitialAccount,
  getProgressiveLockoutDurationMs,
  hashPassword,
  recordSuccessfulLoginEvent,
  resetLoginRateLimits,
  resetPasswordWithRecoveryCode,
  validatePasswordPolicy,
  verifyPassword,
  verifySecondFactorCode,
} from "../services/authService.js";
import {
  assertProductionAuthEncryptionKey,
  base32Decode,
  base32Encode,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpAtStep,
  generateTotpCode,
  verifyTotpCode,
} from "../services/totpService.js";
import {
  assertProductionSessionSecret,
  buildSessionCookieHeader,
  createUserSessionRecord,
  HOST_COOKIE_NAME,
  LEGACY_COOKIE_NAME,
  parseCoarseDevice,
  PATIENT_ABSOLUTE_LIFETIME_MS,
  PATIENT_IDLE_TIMEOUT_MS,
  sessionMiddleware,
  STAFF_ABSOLUTE_LIFETIME_MS,
  STAFF_IDLE_TIMEOUT_MS,
  truncateIpPrefix,
  validateAndTouchSession,
} from "../middleware/session.js";
import {
  createPatientLoginAccount,
  registerPatientInHospital,
} from "../services/staffService.js";
import { confirmAndSaveIntakeRecord } from "../services/recordIntakeService.js";
import {
  authRouter,
  enforceAuthGatesMiddleware,
} from "../routes/authRoutes.js";
import { adminRouter } from "../routes/adminRoutes.js";
import { doctorRouter } from "../routes/doctorRoutes.js";
import { patientRouter } from "../routes/patientRoutes.js";
import { staffRouter } from "../routes/staffRoutes.js";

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

function setupCleanStore() {
  resetStore();
  resetLoginRateLimits();
  initializeStore();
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

  captureFromResponse(res: Response): string[] {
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
    return setCookies;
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

// ---------------------------------------------------------------------------
// 1. RFC 6238 TOTP Official Test Vectors, Base32 & AES-256-GCM Secret Storage
// ---------------------------------------------------------------------------
await runSuite("1. RFC 6238 official test vectors, Base32 & AES-256-GCM", () => {
  // Base32 round-trip (RFC 4648 test vectors)
  assert.equal(base32Encode(Buffer.from("foobar", "utf8")), "MZXW6YTBOI");
  assert.equal(base32Decode("MZXW6YTBOI").toString("utf8"), "foobar");
  assert.equal(base32Decode("mzxw 6ytb oi==").toString("utf8"), "foobar");

  // RFC 6238 Appendix B SHA-1 test vectors with ASCII seed "12345678901234567890"
  const rfcSeed = Buffer.from("12345678901234567890", "ascii");
  const rfcVectors: Array<{ timeSec: number; expected8: string }> = [
    { timeSec: 59, expected8: "94287082" },
    { timeSec: 1111111109, expected8: "07081804" },
    { timeSec: 1111111111, expected8: "14050471" },
    { timeSec: 1234567890, expected8: "89005924" },
    { timeSec: 2000000000, expected8: "69279037" },
    { timeSec: 20000000000, expected8: "65353130" },
  ];

  for (const vec of rfcVectors) {
    const step = Math.floor(vec.timeSec / 30);
    const code8 = generateTotpAtStep(rfcSeed, step, 8);
    assert.equal(code8, vec.expected8, `RFC 6238 SHA-1 vector at t=${vec.timeSec}`);
    const code6 = generateTotpAtStep(rfcSeed, step, 6);
    assert.equal(code6, vec.expected8.slice(-6));
  }

  // +/- 1 step acceptance and +/- 2 step rejection
  const rfcBase32 = base32Encode(rfcSeed);
  const tNowMs = 1234567890 * 1000;
  const codeAtCurrent = generateTotpCode(rfcBase32, tNowMs);
  const codeAtPrev = generateTotpCode(rfcBase32, tNowMs - 30_000);
  const codeAtNext = generateTotpCode(rfcBase32, tNowMs + 30_000);
  const codeAtTwoStepsBack = generateTotpCode(rfcBase32, tNowMs - 60_000);

  assert.equal(
    verifyTotpCode({ base32Secret: rfcBase32, submittedCode: codeAtCurrent, nowMs: tNowMs }).valid,
    true
  );
  assert.equal(
    verifyTotpCode({ base32Secret: rfcBase32, submittedCode: codeAtPrev, nowMs: tNowMs }).valid,
    true
  );
  assert.equal(
    verifyTotpCode({ base32Secret: rfcBase32, submittedCode: codeAtNext, nowMs: tNowMs }).valid,
    true
  );
  assert.equal(
    verifyTotpCode({ base32Secret: rfcBase32, submittedCode: codeAtTwoStepsBack, nowMs: tNowMs }).valid,
    false
  );

  // AES-256-GCM encryption at rest & tamper detection & production fail-fast
  const testEnv = {
    NODE_ENV: "production",
    AUTH_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef",
  } as unknown as NodeJS.ProcessEnv;

  const encrypted = encryptTotpSecret(rfcBase32, testEnv);
  assert.ok(encrypted.startsWith("v1:"));
  assert.equal(encrypted.includes(rfcBase32), false, "Ciphertext must never contain plaintext secret");
  assert.equal(decryptTotpSecret(encrypted, testEnv), rfcBase32);

  // Tampering with ciphertext or auth tag fails decryption
  const parts = encrypted.split(":");
  const lastByte = parts[3].slice(-2);
  const flippedByte = lastByte === "ff" ? "00" : "ff";
  const tamperedCipher = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}${flippedByte}`;
  assert.equal(decryptTotpSecret(tamperedCipher, testEnv), null);
  const tagLastByte = parts[2].slice(-2);
  const flippedTagByte = tagLastByte === "ff" ? "00" : "ff";
  const tamperedTag = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -2)}${flippedTagByte}:${parts[3]}`;
  assert.equal(decryptTotpSecret(tamperedTag, testEnv), null);

  // Production fail-fast when AUTH_ENCRYPTION_KEY or SESSION_SECRET is missing
  assert.throws(
    () => assertProductionAuthEncryptionKey({ NODE_ENV: "production" } as NodeJS.ProcessEnv),
    /AUTH_ENCRYPTION_KEY/
  );
  assert.throws(
    () => assertProductionSessionSecret({ NODE_ENV: "production" } as NodeJS.ProcessEnv),
    /SESSION_SECRET/
  );
});

// ---------------------------------------------------------------------------
// 2. Two-Step Login, Pending-2FA Isolation, Replay Rejection, Rate Limit & Recovery Codes
// ---------------------------------------------------------------------------
await runSuite("2. Two-step login, pending-2fa block, replay rejection, rate limit & recovery codes", async () => {
  setupCleanStore();
  const init = createInitialAccount({
    hospitalName: "Metro General",
    hospitalCode: "MGH",
    fullName: "System Admin",
    email: "admin@mgh.local",
    password: "StrongHospitalPassword99!",
    seedPatientDemo: false,
  });
  assert.ok(init.success && init.user);
  const adminUser = store.users.find((u) => u.user_id === init.user!.user_id)!;

  // Enrol TOTP via beginTotpEnrolment + confirmTotpEnrolment
  const enrolled = beginTotpEnrolment({ userId: adminUser.user_id });
  assert.ok(enrolled.success && enrolled.base32Secret);
  assert.ok(enrolled.otpauthUri!.startsWith("otpauth://totp/HealthcareRAG:"));

  // Before confirmation, secret is encrypted in totpPendingSecretEncrypted and totpEnabled is false
  assert.equal(adminUser.totpEnabled, false);
  assert.ok(adminUser.totpPendingSecretEncrypted);
  assert.equal(
    adminUser.totpPendingSecretEncrypted!.includes(enrolled.base32Secret!),
    false
  );

  const nowMs = 1_700_000_000_000;
  const setupCode = generateTotpCode(enrolled.base32Secret!, nowMs);
  const confirmRes = confirmTotpEnrolment({
    userId: adminUser.user_id,
    submittedCode: setupCode,
    nowMs,
  });
  assert.equal(confirmRes.success, true);
  assert.equal(confirmRes.recoveryCodes?.length, 10);
  assert.equal(adminUser.totpEnabled, true);
  assert.ok(adminUser.totpSecretEncrypted);
  assert.equal(adminUser.recoveryCodeHashes?.length, 10);
  assert.ok(adminUser.recoveryCodeHashes![0].startsWith("scrypt$"));

  // Replay of the same step used during enrolment/verification is rejected
  const replayCheck = verifySecondFactorCode({
    userId: adminUser.user_id,
    submittedCode: setupCode,
    nowMs,
  });
  assert.equal(replayCheck.success, false);
  assert.equal(replayCheck.replayed, true);
  assert.ok(
    replayCheck.error?.toLowerCase().includes("already been used"),
    `Expected already been used error, got: ${JSON.stringify(replayCheck)}`
  );
  assert.ok(store.auditLogs.some((a) => a.action === "totp_replay_rejected"));

  // Test HTTP two-step login & pending-2fa block
  const app = createTestExpressApp();
  const { server, baseUrl } = await startTestServer(app);
  try {
    const jar = new HttpCookieJar();

    const loginPageRes = await fetch(`${baseUrl}/login`);
    jar.captureFromResponse(loginPageRes);
    const loginHtml = await loginPageRes.text();
    const csrf1 = extractCsrfToken(loginHtml);

    // Step 1: Submit email & password
    const step1Res = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: jar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: csrf1,
        email: "admin@mgh.local",
        password: "StrongHospitalPassword99!",
      }),
      redirect: "manual",
    });
    jar.captureFromResponse(step1Res);
    assert.equal(step1Res.status, 303);
    assert.equal(step1Res.headers.get("location"), "/login/2fa");

    // While in pending-2fa state, attempting to reach /admin or /dashboard MUST redirect back to /login/2fa!
    const blockedAdmin = await fetch(`${baseUrl}/admin`, {
      headers: { Cookie: jar.toHeader() },
      redirect: "manual",
    });
    assert.equal(blockedAdmin.status, 303);
    assert.equal(blockedAdmin.headers.get("location"), "/login/2fa");

    const blockedDash = await fetch(`${baseUrl}/dashboard`, {
      headers: { Cookie: jar.toHeader() },
      redirect: "manual",
    });
    assert.equal(blockedDash.status, 303);
    assert.equal(blockedDash.headers.get("location"), "/login/2fa");

    // Step 2: GET /login/2fa, then submit valid current TOTP code
    const twoFaPageRes = await fetch(`${baseUrl}/login/2fa`, {
      headers: { Cookie: jar.toHeader() },
    });
    jar.captureFromResponse(twoFaPageRes);
    const twoFaHtml = await twoFaPageRes.text();
    const csrf2 = extractCsrfToken(twoFaHtml);

    const cookieBeforeRotation = jar.toHeader();
    const liveTotp = generateTotpCode(enrolled.base32Secret!, Date.now());
    const step2Res = await fetch(`${baseUrl}/login/2fa`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: jar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: csrf2,
        code: liveTotp,
      }),
      redirect: "manual",
    });
    jar.captureFromResponse(step2Res);
    assert.equal(step2Res.status, 303);
    assert.equal(step2Res.headers.get("location"), "/admin");
    assert.notEqual(jar.toHeader(), cookieBeforeRotation, "Session ID must rotate after 2FA");

    // Now /admin returns 200 OK
    const allowedAdmin = await fetch(`${baseUrl}/admin`, {
      headers: { Cookie: jar.toHeader() },
    });
    assert.equal(allowedAdmin.status, 200);
  } finally {
    server.close();
  }

  // Test 5 wrong TOTP attempts -> temporary lockout (15 min), and one-time recovery code single use
  resetLoginRateLimits();
  const recoveryNow = Date.now() + 120_000;
  for (let i = 0; i < 4; i += 1) {
    const bad = verifySecondFactorCode({
      userId: adminUser.user_id,
      submittedCode: "000000",
      nowMs: recoveryNow,
    });
    assert.equal(bad.success, false);
    assert.equal(Boolean(bad.locked), false);
  }
  const fifthBad = verifySecondFactorCode({
    userId: adminUser.user_id,
    submittedCode: "000000",
    nowMs: recoveryNow,
  });
  assert.equal(fifthBad.success, false);
  assert.equal(fifthBad.locked, true);

  // Even a valid code is blocked during 15-minute TOTP lockout
  const lockedValid = verifySecondFactorCode({
    userId: adminUser.user_id,
    submittedCode: generateTotpCode(enrolled.base32Secret!, recoveryNow),
    nowMs: recoveryNow + 1000,
  });
  assert.equal(lockedValid.success, false);
  assert.equal(lockedValid.locked, true);

  // After 15 minutes, a recovery code works ONCE and cannot be reused
  const firstRecoveryCode = confirmRes.recoveryCodes![0];
  const recoveryOk = verifySecondFactorCode({
    userId: adminUser.user_id,
    submittedCode: firstRecoveryCode,
    nowMs: recoveryNow + 16 * 60 * 1000,
  });
  assert.equal(recoveryOk.success, true);
  assert.equal(recoveryOk.method, "recovery_code");
  assert.equal(recoveryOk.remainingRecoveryCodes, 9);

  const recoveryReuse = verifySecondFactorCode({
    userId: adminUser.user_id,
    submittedCode: firstRecoveryCode,
    nowMs: recoveryNow + 16 * 60 * 1000 + 1000,
  });
  assert.equal(recoveryReuse.success, false);
});

// ---------------------------------------------------------------------------
// 3. Mandatory 2FA Enrolment Gate for Doctors & Admins + Admin Reset of Doctor 2FA
// ---------------------------------------------------------------------------
await runSuite("3. Mandatory 2FA enrolment gate for staff & admin 2FA reset", async () => {
  setupCleanStore();
  const init = createInitialAccount({
    hospitalName: "Civic Hospital",
    hospitalCode: "CIVIC",
    fullName: "Civic Admin",
    email: "admin@civic.local",
    password: "HarborVaultPhrase99!",
    seedPatientDemo: false,
  });
  assert.ok(init.success && init.user);
  const adminUser = store.users.find((u) => u.user_id === init.user!.user_id)!;

  // Enrol admin 2FA at T-30s step so subsequent HTTP login at current step T is not a replay
  const adminEnroll = beginTotpEnrolment({ userId: adminUser.user_id });
  confirmTotpEnrolment({
    userId: adminUser.user_id,
    submittedCode: generateTotpCode(adminEnroll.base32Secret!, Date.now() - 30_000),
    nowMs: Date.now() - 30_000,
  });

  // Add an unenrolled doctor
  const nowIso = utcNowIso();
  const doctorId = store.nextIds.user++;
  store.users.push({
    user_id: doctorId,
    hospital_id: adminUser.hospital_id,
    full_name: "Dr. Nora Wells",
    email: "nora.wells@civic.local",
    password_hash: hashPassword("CardiologyVaultPhrase99!"),
    passwordHistoryHashes: [],
    role: "doctor",
    specialty: "Cardiology",
    is_active: 1,
    must_change_password: false,
    totpSecretEncrypted: null,
    totpPendingSecretEncrypted: null,
    totpEnabled: false,
    totpEnrolledAt: null,
    recoveryCodeHashes: [],
    lastTotpStep: null,
    created_at: nowIso,
  });

  const app = createTestExpressApp();
  const { server, baseUrl } = await startTestServer(app);
  try {
    const docJar = new HttpCookieJar();

    const loginPage = await fetch(`${baseUrl}/login`);
    docJar.captureFromResponse(loginPage);
    const csrf = extractCsrfToken(await loginPage.text());

    // Doctor signs in without 2FA -> forced to /account/security/2fa
    const docLogin = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: docJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: csrf,
        email: "nora.wells@civic.local",
        password: "CardiologyVaultPhrase99!",
      }),
      redirect: "manual",
    });
    docJar.captureFromResponse(docLogin);
    assert.equal(docLogin.status, 303);
    assert.equal(docLogin.headers.get("location"), "/account/security/2fa");

    // Attempting to visit /doctor/patients before enabling 2FA is blocked by forced enrolment gate
    const blockedDoc = await fetch(`${baseUrl}/doctor/patients`, {
      headers: { Cookie: docJar.toHeader() },
      redirect: "manual",
    });
    assert.equal(blockedDoc.status, 303);
    assert.equal(blockedDoc.headers.get("location"), "/account/security/2fa");

    // Doctor visits /account/security/2fa, obtains secret, enables 2FA
    const setupPage = await fetch(`${baseUrl}/account/security/2fa`, {
      headers: { Cookie: docJar.toHeader() },
    });
    docJar.captureFromResponse(setupPage);
    const setupHtml = await setupPage.text();
    const csrfEnroll = extractCsrfToken(setupHtml);
    const docRecord = store.users.find((u) => u.user_id === doctorId)!;
    const plainPendingSecret = decryptTotpSecret(docRecord.totpPendingSecretEncrypted)!;
    const code = generateTotpCode(plainPendingSecret, Date.now());

    const enableRes = await fetch(`${baseUrl}/account/security/2fa/enable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: docJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: csrfEnroll,
        code,
      }),
      redirect: "manual",
    });
    docJar.captureFromResponse(enableRes);
    assert.equal(enableRes.status, 303);
    assert.equal(docRecord.totpEnabled, true);

    // Doctor can now access /doctor/patients
    const allowedDoc = await fetch(`${baseUrl}/doctor/patients`, {
      headers: { Cookie: docJar.toHeader() },
    });
    assert.equal(allowedDoc.status, 200);

    // Admin signs in with 2FA and resets doctor's 2FA -> doctor's sessions revoked & forced re-enrolment on next login
    const adminJar = new HttpCookieJar();
    const aLoginPage = await fetch(`${baseUrl}/login`);
    adminJar.captureFromResponse(aLoginPage);
    const aCsrf = extractCsrfToken(await aLoginPage.text());
    await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: adminJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: aCsrf,
        email: "admin@civic.local",
        password: "HarborVaultPhrase99!",
      }),
      redirect: "manual",
    }).then((r) => adminJar.captureFromResponse(r));

    const a2faPage = await fetch(`${baseUrl}/login/2fa`, {
      headers: { Cookie: adminJar.toHeader() },
    });
    adminJar.captureFromResponse(a2faPage);
    const a2faCsrf = extractCsrfToken(await a2faPage.text());
    await fetch(`${baseUrl}/login/2fa`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: adminJar.toHeader(),
      },
      body: new URLSearchParams({
        csrf_token: a2faCsrf,
        code: generateTotpCode(adminEnroll.base32Secret!, Date.now()),
      }),
      redirect: "manual",
    }).then((r) => adminJar.captureFromResponse(r));

    const adminDashPage = await fetch(`${baseUrl}/admin`, {
      headers: { Cookie: adminJar.toHeader() },
    });
    const adminDashHtml = await adminDashPage.text();
    const adminDashCsrf = extractCsrfToken(adminDashHtml);
    assert.equal(adminDashHtml.includes(plainPendingSecret), false, "Admin UI must never expose doctor TOTP secrets");

    const resetRes = await fetch(`${baseUrl}/admin/doctors/${doctorId}/reset-2fa`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: adminJar.toHeader(),
      },
      body: new URLSearchParams({ csrf_token: adminDashCsrf }),
      redirect: "manual",
    });
    assert.equal(resetRes.status, 303);
    assert.equal(docRecord.totpEnabled, false);
    assert.equal(docRecord.totpSecretEncrypted, null);
    assert.equal(docRecord.recoveryCodeHashes?.length, 0);

    // Doctor's existing session cookie was immediately revoked!
    const docAfterReset = await fetch(`${baseUrl}/doctor/patients`, {
      headers: { Cookie: docJar.toHeader() },
      redirect: "manual",
    });
    assert.equal(docAfterReset.status, 303);
    assert.equal(docAfterReset.headers.get("location"), "/login");

    // Verify direct service reset enforces same-hospital isolation
    const directResetRes = adminResetDoctor2fa({
      adminUserId: adminUser.user_id,
      doctorUserId: 999999,
    });
    assert.equal(directResetRes.success, false);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Step-Up Verification (requireRecentAuth) on Sensitive Actions
// ---------------------------------------------------------------------------
await runSuite("4. Step-up verification blocks expired re-auth and allows after /account/reverify", async () => {
  setupCleanStore();
  const init = createInitialAccount({
    hospitalName: "Oakridge Health",
    hospitalCode: "OAK",
    fullName: "Oak Admin",
    email: "admin@oak.local",
    password: "RedwoodVaultPhrase99!",
    seedPatientDemo: false,
  });
  const admin = init.user!;
  const patReg = registerPatientInHospital({
    actor: admin,
    fullName: "Maya Lin",
    dateOfBirth: "1992-04-12",
    sex: "female",
  });
  assert.ok(patReg.success && patReg.patient);
  const loginRes = createPatientLoginAccount({
    admin,
    patientId: patReg.patient.patient_id,
    email: "maya.lin@example.local",
    temporaryPassword: "TempAccessPhrase99!",
  });
  assert.ok(loginRes.success && loginRes.user_id);

  const patUser = store.users.find((u) => u.user_id === loginRes.user_id)!;
  patUser.must_change_password = false;
  patUser.password_hash = hashPassword("PatientVaultPhrase99!");
  const enroll = beginTotpEnrolment({ userId: patUser.user_id });
  confirmTotpEnrolment({
    userId: patUser.user_id,
    submittedCode: generateTotpCode(enroll.base32Secret!, Date.now() - 30_000),
    nowMs: Date.now() - 30_000,
  });

  const docId = store.nextIds.user++;
  store.users.push({
    user_id: docId,
    hospital_id: admin.hospital_id,
    full_name: "Dr. Sam Oak",
    email: "sam@oak.local",
    password_hash: hashPassword("ClinicalVaultPhrase99!"),
    role: "doctor",
    specialty: "Internal Medicine",
    is_active: 1,
    must_change_password: false,
    totpEnabled: true,
    created_at: utcNowIso(),
  });
  const recSave = confirmAndSaveIntakeRecord({
    actor: { user_id: docId, role: "doctor", hospital_id: admin.hospital_id },
    patientId: patReg.patient.patient_id,
    recordTitle: "Lipid Panel",
    recordType: "lab_report",
    recordDate: "2026-01-10",
    content: "LDL: 110 mg/dL",
    observations: [{ name: "LDL", value: 110, unit: "mg/dL", observed_date: "2026-01-10" }],
    medications: [],
    allergies: [],
    demographics: [],
    diagnoses: [],
  });
  assert.ok(recSave.success && recSave.record);

  const app = createTestExpressApp();
  const { server, baseUrl } = await startTestServer(app);
  try {
    const jar = new HttpCookieJar();

    const pLogin = await fetch(`${baseUrl}/login`);
    jar.captureFromResponse(pLogin);
    const csrf1 = extractCsrfToken(await pLogin.text());
    await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({
        csrf_token: csrf1,
        email: "maya.lin@example.local",
        password: "PatientVaultPhrase99!",
      }),
      redirect: "manual",
    }).then((r) => jar.captureFromResponse(r));

    const p2fa = await fetch(`${baseUrl}/login/2fa`, { headers: { Cookie: jar.toHeader() } });
    jar.captureFromResponse(p2fa);
    const csrf2 = extractCsrfToken(await p2fa.text());
    await fetch(`${baseUrl}/login/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({
        csrf_token: csrf2,
        code: generateTotpCode(enroll.base32Secret!, Date.now()),
      }),
      redirect: "manual",
    }).then((r) => jar.captureFromResponse(r));

    // Expire step-up timestamp artificially (> 5 minutes ago) on stored session record
    const patSessionRec = store.userSessions.find((s) => s.user_id === patUser.user_id && !s.revoked)!;
    patSessionRec.step_up_verified_at_ms = Date.now() - 400 * 1000;

    const newConsentPage = await fetch(`${baseUrl}/patient/consents/new`, {
      headers: { Cookie: jar.toHeader() },
    });
    const consentCsrf = extractCsrfToken(await newConsentPage.text());

    const now = new Date();
    const validFrom = now.toISOString().slice(0, 16);
    const validUntil = new Date(now.getTime() + 7 * 86400_000).toISOString().slice(0, 16);

    const blockedConsentPost = await fetch(`${baseUrl}/patient/consents/new`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({
        csrf_token: consentCsrf,
        record_id: String(recSave.record.record_id),
        doctor_user_id: String(docId),
        permission: "view",
        valid_from: validFrom,
        valid_until: validUntil,
      }),
      redirect: "manual",
    });
    assert.equal(blockedConsentPost.status, 303);
    assert.equal(
      blockedConsentPost.headers.get("location"),
      "/account/reverify?returnTo=%2Fpatient%2Fconsents%2Fnew"
    );
    assert.equal(store.patientConsents.length, 0, "Consent must NOT be created when step-up expired");

    // Re-verify at /account/reverify with password + next step TOTP (+30s step so it doesn't collide with login step)
    const reverifyPage = await fetch(`${baseUrl}/account/reverify?returnTo=%2Fpatient%2Fconsents%2Fnew`, {
      headers: { Cookie: jar.toHeader() },
    });
    const reverifyCsrf = extractCsrfToken(await reverifyPage.text());
    const reverifyCode = generateTotpCode(enroll.base32Secret!, Date.now() + 30_000);
    const reverifyPost = await fetch(`${baseUrl}/account/reverify`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({
        csrf_token: reverifyCsrf,
        return_to: "/patient/consents/new",
        password: "PatientVaultPhrase99!",
        code: reverifyCode,
      }),
      redirect: "manual",
    });
    assert.equal(reverifyPost.status, 303);
    assert.equal(reverifyPost.headers.get("location"), "/patient/consents/new");

    // Now POST /patient/consents/new succeeds
    const allowedConsentPost = await fetch(`${baseUrl}/patient/consents/new`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({
        csrf_token: reverifyCsrf,
        record_id: String(recSave.record.record_id),
        doctor_user_id: String(docId),
        permission: "view",
        valid_from: validFrom,
        valid_until: validUntil,
      }),
      redirect: "manual",
    });
    assert.equal(allowedConsentPost.status, 303);
    assert.equal(allowedConsentPost.headers.get("location"), "/patient/consents");
    assert.equal(store.patientConsents.length, 1);

    // Bulk revoke consent succeeds while step-up is fresh
    const bulkRevoke = await fetch(`${baseUrl}/patient/consents/revoke-all`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.toHeader() },
      body: new URLSearchParams({ csrf_token: reverifyCsrf }),
      redirect: "manual",
    });
    assert.equal(bulkRevoke.status, 303);
    assert.ok(store.patientConsents[0].revoked_at !== null);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Password Policy, 5-Password History, Recovery Reset & Session Invalidation
// ---------------------------------------------------------------------------
await runSuite("5. Password policy, 5-password history, recovery reset & session invalidation", () => {
  setupCleanStore();
  assert.equal(validatePasswordPolicy({ password: "Short1!" }).valid, false);
  assert.equal(validatePasswordPolicy({ password: "password123456" }).valid, false);
  assert.equal(validatePasswordPolicy({ password: "letmein123456" }).valid, false);
  assert.equal(
    validatePasswordPolicy({
      password: "DrClaraVanceSecret99!",
      fullName: "Dr. Clara Vance",
      email: "clara.vance@clinic.org",
    }).valid,
    false
  );
  assert.equal(
    validatePasswordPolicy({
      password: "MyvancepassPhrase99!",
      fullName: "Sarah Connor",
      email: "myvance@clinic.org",
    }).valid,
    false
  );

  const h1 = hashPassword("UniqueAlphaPass11!");
  const h2 = hashPassword("UniqueBravoPass22!");
  const h3 = hashPassword("UniqueCharliePass33!");
  const h4 = hashPassword("UniqueDeltaPass44!");
  const h5 = hashPassword("UniqueEchoPass55!");
  assert.equal(
    validatePasswordPolicy({
      password: "UniqueAlphaPass11!",
      passwordHistoryHashes: [h1, h2, h3, h4, h5],
    }).valid,
    false
  );

  const init = createInitialAccount({
    hospitalName: "Pine Hospital",
    hospitalCode: "PINE",
    fullName: "Pine Admin",
    email: "admin@pine.local",
    password: "TimberVaultPhrase99!",
    seedPatientDemo: false,
  });
  const admin = init.user!;
  const patReg = registerPatientInHospital({
    actor: admin,
    fullName: "Jordan Patel",
    dateOfBirth: "1988-09-15",
    sex: "male",
  });
  const loginRes = createPatientLoginAccount({
    admin,
    patientId: patReg.patient!.patient_id,
    email: "jordan.patel@example.local",
    temporaryPassword: "TempAccessPhrase99!",
  });
  const patUserId = loginRes.user_id!;
  const enroll = beginTotpEnrolment({ userId: patUserId });
  const confirm = confirmTotpEnrolment({
    userId: patUserId,
    submittedCode: generateTotpCode(enroll.base32Secret!, Date.now()),
  });

  // Create two active sessions for patient
  createUserSessionRecord({
    sessionId: "sess_pat_a",
    userId: patUserId,
    role: "patient",
    userAgent: "Chrome/120.0 Windows NT 10.0",
    clientIp: "127.0.0.1",
    stepUpVerified: true,
  });
  createUserSessionRecord({
    sessionId: "sess_pat_b",
    userId: patUserId,
    role: "patient",
    userAgent: "Safari/17.0 Macintosh",
    clientIp: "127.0.0.1",
    stepUpVerified: true,
  });

  // changeUserPassword revokes other sessions while keeping current session
  const chRes = changeUserPassword({
    userId: patUserId,
    currentPassword: "TempAccessPhrase99!",
    newPassword: "BrandNewPhrase88!",
    confirmPassword: "BrandNewPhrase88!",
    currentSessionId: "sess_pat_a",
  });
  assert.equal(chRes.success, true);
  assert.equal(store.userSessions.find((s) => s.session_id === "sess_pat_a")!.revoked, false);
  assert.equal(store.userSessions.find((s) => s.session_id === "sess_pat_b")!.revoked, true);

  // Recovery code password reset revokes ALL sessions and consumes recovery code
  const recCode = confirm.recoveryCodes![0];
  const recReset = resetPasswordWithRecoveryCode({
    email: "jordan.patel@example.local",
    recoveryCode: recCode,
    newPassword: "RecoveredPhrase77!",
    confirmPassword: "RecoveredPhrase77!",
  });
  assert.equal(recReset.success, true);
  assert.equal(store.userSessions.find((s) => s.session_id === "sess_pat_a")!.revoked, true);
  assert.equal(
    verifyPassword(
      "RecoveredPhrase77!",
      store.users.find((u) => u.user_id === patUserId)!.password_hash
    ),
    true
  );

  // Admin temp password reset forces must_change_password=true and revokes sessions
  createUserSessionRecord({
    sessionId: "sess_pat_c",
    userId: patUserId,
    role: "patient",
    userAgent: "Chrome/120.0 Macintosh",
    clientIp: "127.0.0.1",
    stepUpVerified: true,
  });
  const admReset = adminResetUserPassword({
    adminUserId: admin.user_id,
    targetUserId: patUserId,
    temporaryPassword: "AdminIssuedPhrase66!",
  });
  assert.equal(admReset.success, true);
  assert.equal(store.users.find((u) => u.user_id === patUserId)!.must_change_password, true);
  assert.equal(store.userSessions.find((s) => s.session_id === "sess_pat_c")!.revoked, true);
});

// ---------------------------------------------------------------------------
// 6. Session Hardening: Idle/Absolute Timeouts, Cookie Flags, Deactivated User
// ---------------------------------------------------------------------------
await runSuite("6. Session idle/absolute timeouts, cookie flags & deactivated user rejection", () => {
  setupCleanStore();
  const init = createInitialAccount({
    hospitalName: "Summit Care",
    hospitalCode: "SUM",
    fullName: "Summit Admin",
    email: "admin@summit.local",
    password: "AlpineVaultPhrase99!",
    seedPatientDemo: false,
  });
  const admin = init.user!;
  const baseMs = 1_700_000_000_000;

  createUserSessionRecord({
    sessionId: "sess_staff_timeout",
    userId: admin.user_id,
    role: "admin",
    userAgent: "Firefox/121.0 Linux",
    clientIp: "10.0.0.5",
    nowMs: baseMs,
    stepUpVerified: true,
  });

  // Valid at +14m
  assert.equal(
    validateAndTouchSession("sess_staff_timeout", baseMs + 14 * 60 * 1000).valid,
    true
  );
  // Idle timeout after > 15m since lastSeenAt
  assert.equal(
    validateAndTouchSession(
      "sess_staff_timeout",
      baseMs + 14 * 60 * 1000 + STAFF_IDLE_TIMEOUT_MS + 1000
    ).valid,
    false
  );

  // Absolute timeout at 8h+
  const absRec = createUserSessionRecord({
    sessionId: "sess_staff_abs",
    userId: admin.user_id,
    role: "admin",
    userAgent: "Chrome/120.0 Macintosh",
    clientIp: "10.0.0.5",
    nowMs: baseMs,
    stepUpVerified: true,
  });
  absRec.last_seen_at_ms = baseMs + STAFF_ABSOLUTE_LIFETIME_MS - 1000;
  assert.equal(
    validateAndTouchSession("sess_staff_abs", baseMs + STAFF_ABSOLUTE_LIFETIME_MS + 1).valid,
    false
  );

  // Patient timeouts: 30m idle, 12h absolute
  assert.equal(PATIENT_IDLE_TIMEOUT_MS, 30 * 60 * 1000);
  assert.equal(PATIENT_ABSOLUTE_LIFETIME_MS, 12 * 60 * 60 * 1000);

  // Deactivating a user rejects existing session immediately
  const doctorId = store.nextIds.user++;
  store.users.push({
    user_id: doctorId,
    hospital_id: admin.hospital_id,
    full_name: "Dr. Active",
    email: "active@summit.local",
    password_hash: hashPassword("ClinicalPhrase99!"),
    role: "doctor",
    specialty: "Neurology",
    is_active: 1,
    must_change_password: false,
    totpEnabled: true,
    created_at: utcNowIso(),
  });
  createUserSessionRecord({
    sessionId: "sess_doc_deact",
    userId: doctorId,
    role: "doctor",
    userAgent: "Edg/120.0 Windows NT 10.0",
    clientIp: "192.168.1.44",
    nowMs: baseMs,
    stepUpVerified: true,
  });
  assert.equal(validateAndTouchSession("sess_doc_deact", baseMs + 5000).valid, true);
  store.users.find((u) => u.user_id === doctorId)!.is_active = 0;
  assert.equal(validateAndTouchSession("sess_doc_deact", baseMs + 6000).valid, false);

  // Cookie header formatting in production/HTTPS vs localhost HTTP
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const prodCookie = buildSessionCookieHeader(undefined, "a".repeat(64));
    assert.ok(prodCookie.startsWith(`${HOST_COOKIE_NAME}=`));
    assert.ok(prodCookie.includes("HttpOnly"));
    assert.ok(prodCookie.includes("SameSite=Strict"));
    assert.ok(prodCookie.includes("Secure"));
    assert.ok(prodCookie.includes("Path=/"));

    process.env.NODE_ENV = "development";
    const devCookie = buildSessionCookieHeader(undefined, "b".repeat(64));
    assert.ok(devCookie.startsWith(`${LEGACY_COOKIE_NAME}=`));
    assert.ok(devCookie.includes("HttpOnly"));
    assert.ok(devCookie.includes("SameSite=Strict"));
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

// ---------------------------------------------------------------------------
// 7. Progressive Lockout, Enumeration Protection, Coarse Device/IP & Zero Secret Logging
// ---------------------------------------------------------------------------
await runSuite("7. Progressive lockout, anti-enumeration, login visibility & zero secret logs", () => {
  setupCleanStore();
  assert.equal(getProgressiveLockoutDurationMs(4), 0);
  assert.equal(getProgressiveLockoutDurationMs(5), 1 * 60 * 1000);
  assert.equal(getProgressiveLockoutDurationMs(6), 5 * 60 * 1000);
  assert.equal(getProgressiveLockoutDurationMs(7), 15 * 60 * 1000);
  assert.equal(getProgressiveLockoutDurationMs(8), 60 * 60 * 1000);

  const init = createInitialAccount({
    hospitalName: "Valley Medical",
    hospitalCode: "VAL",
    fullName: "Valley Admin",
    email: "admin@valley.local",
    password: "CanyonVaultPhrase99!",
    seedPatientDemo: false,
  });
  const admin = init.user!;
  const enroll = beginTotpEnrolment({ userId: admin.user_id });
  const totpCode = generateTotpCode(enroll.base32Secret!, Date.now());
  const confirm = confirmTotpEnrolment({ userId: admin.user_id, submittedCode: totpCode });

  // Identical error for unknown email vs wrong password
  const wrongPwRes = attemptUserLogin({
    email: "admin@valley.local",
    password: "WrongPasswordAttempt!",
    clientIp: "198.51.100.42",
  });
  const unknownRes = attemptUserLogin({
    email: "nonexistent@valley.local",
    password: "WrongPasswordAttempt!",
    clientIp: "198.51.100.43",
  });
  assert.equal(wrongPwRes.error, unknownRes.error);

  // Trigger 5 failures -> locked on 5th attempt
  resetLoginRateLimits();
  let fifthAttempt: ReturnType<typeof attemptUserLogin> | null = null;
  for (let i = 0; i < 5; i += 1) {
    fifthAttempt = attemptUserLogin({
      email: "admin@valley.local",
      password: "WrongPasswordAttempt!",
      clientIp: "203.0.113.10",
    });
  }
  assert.equal(fifthAttempt?.locked, true);

  // Truncated IP & coarse device parsing
  assert.equal(truncateIpPrefix("203.0.113.99"), "203.0.113.0/24");
  assert.equal(truncateIpPrefix("2001:db8:85a3::8a2e:370:7334"), "2001:db8:85a3::/48");
  assert.equal(
    parseCoarseDevice(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36"
    ),
    "Chrome on macOS"
  );

  // New-device detection on patient login events
  const patReg = registerPatientInHospital({
    actor: admin,
    fullName: "Elena Cruz",
    dateOfBirth: "1991-02-20",
    sex: "female",
  });
  const patLogin = createPatientLoginAccount({
    admin,
    patientId: patReg.patient!.patient_id,
    email: "elena.cruz@example.local",
    temporaryPassword: "PatientIntakePhrase99!",
  });

  recordSuccessfulLoginEvent({
    userId: patLogin.user_id!,
    clientIp: "198.51.100.77",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/121.0",
  });
  recordSuccessfulLoginEvent({
    userId: patLogin.user_id!,
    clientIp: "203.0.113.88",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1",
  });

  const patEvents = store.loginEvents.filter((e) => e.user_id === patLogin.user_id!);
  assert.equal(patEvents.length, 2);
  assert.equal(patEvents[0].coarse_device, "Firefox on Windows");
  assert.equal(patEvents[0].ip_prefix, "198.51.100.0/24");
  assert.equal(patEvents[1].is_new_device, true);
  assert.ok(
    store.auditLogs.some(
      (a) => a.patient_id === patReg.patient!.patient_id && a.action === "login_new_device"
    )
  );

  // Verify NO secrets, passwords, TOTP codes, or recovery codes appear anywhere in auditLogs
  const serializedLogs = JSON.stringify(store.auditLogs);
  assert.equal(serializedLogs.includes("CanyonVaultPhrase99!"), false);
  assert.equal(serializedLogs.includes("PatientIntakePhrase99!"), false);
  assert.equal(serializedLogs.includes(enroll.base32Secret!), false);
  assert.equal(serializedLogs.includes(totpCode), false);
  for (const rc of confirm.recoveryCodes!) {
    assert.equal(serializedLogs.includes(rc), false);
  }
  assert.equal(
    serializedLogs.includes("198.51.100.77"),
    false,
    "Full client IP must never be stored in audit logs"
  );
});

console.log(`\nAll ${passedSuites} auth hardening test suites passed.`);
