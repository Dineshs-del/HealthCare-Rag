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
   - `SESSION_SECRET`: Required when `NODE_ENV=production` (the server refuses to start in production without a strong secret).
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

1. **Initialize Hospital & Admin Account**: On first run, visit `/login` and complete the **First-Run Workspace Setup** to create your hospital and administrator account.
2. **Register a Doctor**: Sign in as the administrator on `/admin` and register a doctor in your hospital.
3. **Register a Patient & Create Portal Login**: On `/admin` (or as a doctor on `/doctor/patients`), register a patient in your hospital. Then on `/admin`, click **Create Portal Login** to issue a temporary password for the patient.
4. **Upload & Confirm Clinical Records**: From `/admin` or `/doctor/patients`, click **+ Add Record** (`/staff/patients/:patientId/records/new`), paste clinical text or upload a `.txt` / text-based `.pdf` file, review/edit the extracted items, and click **Confirm and save**.
5. **Patient First Login & Consent Grant**: Sign in as the patient using the temporary password, complete the forced password change (`/account/change-password`), open `/patient/records`, and grant `view` or `view_and_analyze` consent to the doctor.
6. **Doctor Clinical Review**: Sign in as the doctor and open `/doctor/patients/:patientId` to search authorised records, inspect the longitudinal timeline, review contradiction flags, and generate citation-verified summaries.

---

## Persistence & Session Architecture

- **Application Data (`data/store.json`)**: All hospitals, users, patients, medical records, extracted clinical items, consents, flag reviews, and audit logs are persisted to `data/store.json` using debounced atomic writes (writing to a temporary file in `data/` and renaming over `data/store.json`). If `data/store.json` is missing on startup, the store starts empty. If `data/store.json` is corrupt, the server copies it to a timestamped `.corrupt.<timestamp>.bak` backup file, logs a warning, and starts with an empty store.
- **Health Check (`GET /healthz`)**: Returns JSON with service status and store persistence load status without exposing any patient data.
- **In-Memory Sessions**: HTTP session tokens are signed with HMAC-SHA256 cookies and stored in an in-memory map (`src/middleware/session.ts`). Restarting the server preserves all application data in `data/store.json` while requiring signed-in users to log in again.