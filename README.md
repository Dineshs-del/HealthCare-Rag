# Healthcare RAG Platform

Permission-aware multi-tenant healthcare records platform running on Node.js, Express, TypeScript, and EJS templates.

## Setup and Run

### 1. Install dependencies

```bash
npm install
```

### 2. Run the server

```bash
npm run dev
```

The server listens on `http://0.0.0.0:3000`.

### 3. First-Run Account Setup

The project starts with a clean, empty store (no pre-seeded hospitals, users, patients, or medical records).

1. Open `/login` in your browser.
2. Complete the **Initial Account Setup** form with your hospital name, hospital code, and administrator credentials (12+ character password).
3. You will be signed in to `/admin`, where you can create and manage doctor accounts for your hospital.