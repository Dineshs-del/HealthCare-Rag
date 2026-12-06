# Healthcare RAG Platform

A permission-aware, multi-tenant clinical documentation and decision-assistance web application built with **Node 22**, **Express**, **TypeScript**, and server-rendered **EJS** templates with a self-hosted design system (`/static/css/app.css`, `/static/js/app.js`).

## Core Capabilities

1. **Dynamic Patient Consent & Access Logging**
   - Patients control per-record, per-doctor access (`view` or `view_and_analyze`) with UTC validity windows (`valid_from` to `valid_until`, up to 365 days).
   - Every record access decision (allowed or denied) is enforced by `checkRecordAccess` via a single retrieval gate (`getAuthorizedRecords`) and written to the patient-visible audit log.
   - Records uploaded through clinical intake remain invisible to all doctors—including the uploading doctor—until the patient grants active consent.

2. **Clinical Record Intake & Staff Verification (`/staff/patients/:patientId/records/new`)**
   - Doctors and hospital administrators can register patients in their own hospital and upload clinical documents (`lab_report`, `discharge_summary`, `prescription`, `clinic_note`, `other`).
   - Supports three input methods:
     1. Direct clinical text paste.
     2. Client-side `.txt` file reading into the text editor.
     3. Server-side text extraction from text-based `.pdf` uploads (up to 5 MB, `%PDF` magic-byte verified, parsed in memory via `pdf-parse@2.4.5` and immediately discarded). Scanned/image-only PDFs with no text layer return a clear message explaining that OCR is not supported yet.
   - Before saving, staff review extracted **observations**, **medications**, **allergies**, **demographics**, and **diagnoses** alongside verbatim source lines. Every row can be edited or removed, and missing lab observations can be added manually.
   - Only after clicking **Confirm and save** is the record stored (`staff_confirmed: true`) and audit-logged with a SHA-256 content hash (never raw text).
   - Staff who uploaded a record in error can withdraw it with a required audit reason (`POST /staff/records/:recordId/withdraw`), immediately excluding it from all doctor queries while showing its withdrawn status to the patient.

3. **Longitudinal Patient Intelligence (`/doctor/patients/:patientId/timeline`)**
   - Consent-gated BM25 keyword search with highlighted snippets and cache keys scoped to the doctor's exact authorised record set.
   - Chronological lab observation timelines with descriptive trend assessments (`increasing`, `decreasing`, `stable`, `mixed_units`), server-rendered SVG charts, reference bands, and out-of-range markers.

4. **Medical Contradiction Detection (`/doctor/patients/:patientId/flags`)**
   - On-demand, consent-gated evaluation of rules **R1–R10** (same-date conflicting labs, implausible rate-of-change, unit mismatches, allergy–medication conflicts, duplicate same-class prescriptions, demographic mismatches, and outdated "no known allergies" / "no medications" statements).
   - Per-doctor review statuses (`acknowledged`, `verified_ok`, `dismissed` with required reason).

5. **Evidence-Based AI Summaries (`/doctor/patients/:patientId/ai`)**
   - Strictly gated by active `view_and_analyze` patient consent.
   - Rule-based de-identification strips known patient/doctor/hospital names, dates of birth, phone numbers, emails, and IDs before constructing the prompt.
   - Displays an honest model status pill (`Model: Groq llama-3.3-70b-versatile` when `GROQ_API_KEY` is configured, or `Model: not configured, using rule-based citation-grounded summaries`).
   - Server-side verifier drops any statement lacking a valid evidence ID and verbatim substring quote or containing diagnostic/prescriptive phrasing.

---

## Setup & Commands

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment variables** (optional for local development; copy `.env.example` to `.env`):
   ```bash
   cp .env.example .env
   ```
   - `SESSION_SECRET`: Required (at least 32 characters) when `NODE_ENV=production` (the server refuses to start in production without a strong secret).
   - `AUTH_ENCRYPTION_KEY`: Required (at least 32 characters) when `NODE_ENV=production` to derive the AES-256-GCM key used to encrypt TOTP secrets at rest.
   - `SESSION_SAMESITE`: Optional (`Strict` by default; may be set to `Lax` if cross-origin top-level navigation is required).
   - `GROQ_API_KEY`: Optional. When set (with `AI_PROVIDER=groq`), enables live `llama-3.3-70b-versatile` calls on `/doctor/patients/:patientId/ai`.
   - `PORT`: Defaults to `3000`.

3. **Start the application**:
   ```bash
   npm run dev
   ```
   Then open `http://localhost:3000`.

4. **Run the automated test suite**:
   ```bash
   npm test
   ```

5. **Optional developer-only sample data CLI**:
   ```bash
   npm run seed:sample
   ```
   Populates `data/store.json` with a two-hospital sample dataset for local testing. This command is a CLI-only script (`src/scripts/seedSample.ts`) and cannot be triggered from any web route.

---

## End-to-End Real User Workflow

1. **Initialize Hospital & Admin Account**: On first run, visit `/login` and complete the **First-Run Workspace Setup** to create your hospital and administrator account, then complete mandatory **Two-Factor Authentication (2FA)** enrolment (`/account/security/2fa`) and save your 10 one-time recovery codes.
2. **Register a Doctor**: Sign in as the administrator on `/admin` and register a doctor in your hospital (doctors must also enrol 2FA on first sign-in before accessing clinical workspaces).
3. **Register a Patient & Create Portal Login**: On `/admin` (or as a doctor on `/doctor/patients`), register a patient in your hospital. Then on `/admin`, click **Create Portal Login** to issue a temporary password for the patient.
4. **Upload & Confirm Clinical Records**: From `/admin` or `/doctor/patients`, click **+ Add Record** (`/staff/patients/:patientId/records/new`), paste clinical text or upload a `.txt` / text-based `.pdf` file, review/edit the extracted items, and click **Confirm and save**.
5. **Patient First Login & Consent Grant (Single, Group/Bulk, or Doctor Access Request Approval)**:
   - **Patient-Initiated Grant (`/patient/consents/new`)**: Sign in as the patient using the temporary password, complete the forced password change (`/account/change-password`), optionally enable 2FA from the Patient Dashboard banner or `/account/security/2fa`, and open `/patient/consents/new`. Patients can share a **single record**, a saved **Record Group** (`/patient/groups`), **Quick Filter** matches (by document type, hospital, and date range), or **All My Active Records** (requiring explicit confirmation that future uploads are never included). Step-up verification (`/account/reverify`) is required for consent creation and revocation.
   - **Record Groups & Snapshot Guarantees (`/patient/groups`, `/patient/consents`)**:
     - Groups are patient-owned labels (`1–60` chars, unique per patient) that never leak to doctors. Deleting a group never revokes existing consents.
     - Group and bulk grants create ordinary per-record `patientConsents` entries tagged with a `groupGrantId` and routed through the single authorization gate `getAuthorizedRecords()`.
     - **Strict Snapshot Semantics**: Adding records to a group (or uploading new records) after granting never grants access automatically. If new records are added to a linked group, `/patient/groups/:groupId` and `/patient/consents` display an alert allowing the patient to review and update shared records (`/patient/consents/groups/:grantId/edit`) while keeping the original permission and end date locked.
     - **Limits & Integrity**: Bulk grants are capped at **500 records per grant** and **30 group grants per hour**, validate ownership and non-withdrawn status atomically (all-or-nothing), skip duplicate records already shared with equal or higher active permission, and support **Revoke one** (`Partially revoked`) or **Revoke all** (`Revoked`).
   - **Doctor Access Request & Patient Approval Workflow**:
     1. **Doctor Requests Access**: When a doctor has no active or scheduled consent for a patient in their own hospital, they click **Request access** (`/doctor/patients/:patientId/request-access`), select a permission level (`view` = read the records; `view_and_analyze` = also allow AI analysis), choose a duration (`7`, `30`, `90`, `180`, or `365` days), and enter a plain-text clinical purpose (`10–500` characters). A request alone grants **zero** access and leaks zero record counts or titles.
     2. **Request Rules & Limits**: Maximum 1 pending request per doctor–patient pair; 24-hour cooldown after a denial before the same doctor can re-request for the same patient; maximum 10 requests per doctor per day across all patients; requests automatically expire after 7 days (`getEffectiveRequestStatus` computes expiry lazily on read). Doctors can view and cancel their pending requests at `/doctor/requests`.
     3. **Patient Reviews & Approves or Denies**: The patient sees an in-app badge on **Requests** (`/patient/requests`) and a dashboard notice. On `/patient/requests/:requestId/review`, the patient selects which specific records to share (manually, via a saved Record Group, or via Quick Filter—none preselected by default), may lower the permission level or shorten the end date (never raise permission or extend duration beyond what was requested), optionally adds a response note (up to 300 characters), and clicks **Approve** or **Deny** (step-up protected).
     4. **Consent Creation & Immediate Revocation**: Approval calls the existing `grantRecordConsent` service for each selected record and stores the resulting consent IDs on the request. Denial creates no consent. Patients can revoke any approved consent, revoke an entire group grant, or bulk-revoke all active consents at `/patient/consents`, which immediately cuts off doctor access while preserving the historical request status as `Approved`.
6. **Doctor Clinical Review**: Sign in as the doctor and open `/doctor/patients/:patientId` to view the approved consent window and permission, search authorised records, inspect the longitudinal timeline, review contradiction flags, and generate citation-verified summaries.

---

## Authentication & Security Controls

- **Two-Factor Authentication (RFC 6238 TOTP)**:
  - Built using Node's native `node:crypto` (HMAC-SHA1, 30-second steps, 6 digits, +/- 1 step clock-skew tolerance, replay rejection via `lastTotpStep`, and 5-attempts-per-15-minutes rate limit).
  - Secrets are encrypted at rest with **AES-256-GCM** using a key derived from `AUTH_ENCRYPTION_KEY`.
  - Mandatory enrolment gate in `enforceAuthGatesMiddleware` blocks doctors and hospital admins from reaching any workspace until 2FA is enabled. Patients may enable/disable 2FA voluntarily.
  - Enrolment generates 10 one-time recovery codes (shown once, stored only as scrypt hashes).
  - Two-step login issues a 5-minute `pending-2fa` session state with zero access to data until step 2 succeeds and rotates the session ID.
- **Step-Up Verification (`requireRecentAuth`)**:
  - Requires fresh password (+ TOTP/recovery code if enabled) verification within the last 5 minutes via `/account/reverify` before granting or bulk-revoking consent, approving or denying access requests, registering/deactivating doctors, creating patient portal logins, resetting 2FA or passwords, changing own password, or disabling own 2FA.
- **Password Policy & Recovery**:
  - Passwords require at least 12 non-whitespace characters, reject 230+ common/breached passwords (`src/data/commonPasswords.ts`), reject substrings from the user's full name or email username, and reject reuse of the user's last 5 passwords.
  - Password changes and resets revoke existing active sessions (`changeUserPassword` keeps only the current session; admin/recovery resets revoke all sessions).
- **Session Hardening & Login Visibility**:
  - Role-based idle timeouts (**15 minutes** for doctors/admins, **30 minutes** for patients) and absolute lifetimes (**8 hours** for doctors/admins, **12 hours** for patients).
  - Cookies set `HttpOnly`, `SameSite=Strict` (configurable via `SESSION_SAMESITE`), `Path=/`, and `__Host-healthcare_session` + `Secure` over HTTPS / `NODE_ENV=production` (falling back to `healthcare_session` on plain HTTP localhost).
  - Active-user checks reject deactivated accounts on every request, and doctor deactivation immediately revokes all active sessions.
  - Users can view/revoke individual sessions or click **Sign out everywhere** at `/account/security/sessions`, and inspect coarse device + truncated IP prefix history ("Recent sign-ins") at `/account/security` and `/patient/access-log`.
- **Brute Force & Anti-Enumeration**:
  - Progressive lockout (`5 -> 1 min`, `6 -> 5 min`, `7 -> 15 min`, `8+ -> 60 min`) per account and per IP, identical generic login error responses, and dummy scrypt hashing on unknown emails to equalize response timing.

---

## Security Limitations & Notifications

- **No Outbound Email or SMS Sending**: Access request notifications and account resets do not send email or SMS. Requests appear in-app, and password resets are handled either by an admin issuing a temporary password (forcing change at next login) or by a patient using a saved one-time 2FA recovery code at `/reset-password/recovery`.
- **Manual TOTP Setup URI Only (No QR Code Image)**: Because external QR code services/CDNs and extra QR packages are disallowed, `/account/security/2fa` displays the `otpauth://` provisioning URI and Base32 manual secret text instead of a rendered QR code graphic.
- **No Passkeys / WebAuthn Yet**: Only password + RFC 6238 TOTP + scrypt-hashed recovery codes are implemented.
- **Local Store & Session Storage**: Active session metadata is stored in memory alongside `data/store.json` (debounced atomic file writes) rather than a dedicated external session store or database (such as Redis/PostgreSQL).
- **Compliance Disclaimer**: Although this platform implements defense-in-depth authentication and consent controls, it is an educational/demonstration clinical prototype and is **not** certified or audited for regulatory compliance (such as HIPAA, HITECH, or GDPR).

---

## Persistence & Health Check

- **Application Data (`data/store.json`)**: All hospitals, users, patients, medical records, extracted clinical items, consents, access requests (`accessRequests`), flag reviews, user sessions (`userSessions`), login events (`loginEvents`), and audit logs are persisted to `data/store.json` using debounced atomic writes (writing to a temporary file in `data/` and renaming over `data/store.json`). If `data/store.json` is missing on startup, the store starts empty. If `data/store.json` is corrupt, the server copies it to a timestamped `.corrupt.<timestamp>.bak` backup file, logs a warning, and starts with an empty store.
- **Health Check (`GET /healthz`)**: Returns JSON with service status and store persistence load status without exposing any patient data.