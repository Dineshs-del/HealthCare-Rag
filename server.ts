import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { initializeStore } from "./src/store.js";
import { sessionMiddleware } from "./src/middleware/session.js";
import { authRouter } from "./src/routes/authRoutes.js";
import { adminRouter } from "./src/routes/adminRoutes.js";
import { doctorRouter } from "./src/routes/doctorRoutes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

initializeStore();

const app = express();
app.set("trust proxy", 1);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});

app.use(express.urlencoded({ extended: false }));
app.use(sessionMiddleware);
app.use("/static", express.static(path.join(__dirname, "public")));

app.get("/", (_req, res) => {
  res.render("index");
});

app.get("/health", (_req, res) => {
  res.json({
    status: "running",
    project: "Healthcare RAG System",
  });
});

app.use(authRouter);
app.use(adminRouter);
app.use(doctorRouter);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`Healthcare RAG Platform listening on http://${HOST}:${PORT}`);
});
