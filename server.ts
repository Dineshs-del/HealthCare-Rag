import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  enableDiskPersistence,
  getStoreLoadState,
  initializeStore,
} from "./src/store.js";
import {
  assertProductionSessionSecret,
  createCsrfToken,
  sessionMiddleware,
} from "./src/middleware/session.js";
import { assertProductionAuthEncryptionKey } from "./src/services/totpService.js";
import {
  authRouter,
  enforceAuthGatesMiddleware,
  getCurrentUser,
} from "./src/routes/authRoutes.js";
import { adminRouter } from "./src/routes/adminRoutes.js";
import { doctorRouter } from "./src/routes/doctorRoutes.js";
import { patientRouter } from "./src/routes/patientRoutes.js";
import { staffRouter } from "./src/routes/staffRoutes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

assertProductionSessionSecret();
assertProductionAuthEncryptionKey();
initializeStore();
enableDiskPersistence();

const app = express();
app.set("trust proxy", 1);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});

app.use(express.urlencoded({ extended: false, limit: "2mb" }));
app.use(sessionMiddleware);
app.use("/static", express.static(path.join(__dirname, "public")));
app.use(enforceAuthGatesMiddleware);

app.get("/", (_req, res) => {
  res.render("index");
});

app.get("/health", (_req, res) => {
  res.json({
    status: "running",
    project: "Healthcare RAG System",
  });
});

app.get("/healthz", (_req, res) => {
  res.json({
    status: "ok",
    store: getStoreLoadState(),
  });
});

app.use(authRouter);
app.use(adminRouter);
app.use(doctorRouter);
app.use(patientRouter);
app.use(staffRouter);

app.use((req, res) => {
  res.status(404).render("error_404", {
    user: getCurrentUser(req),
    csrf_token: createCsrfToken(req),
    message: "The requested page could not be found.",
  });
});

app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    console.error("Unhandled request error:", err);
    res.status(500).render("error_500", {
      user: getCurrentUser(req),
      csrf_token: createCsrfToken(req),
    });
  }
);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`Healthcare RAG Platform listening on http://${HOST}:${PORT}`);
});
