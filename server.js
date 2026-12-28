require("dotenv").config();
const express = require("express");
const cors = require("cors");

const authRoutes = require("./routes/auth");
const groupsRoutes = require("./routes/groups");
const tasksRoutes = require("./routes/tasks");
const paymentsRoutes = require("./routes/payments");
const recordingRoutes = require("./routes/recording");
const qaRoutes = require("./routes/qa");
const joinRoutes = require("./routes/join");
const conversationRoutes = require("./routes/conversation");
const studioAuthRoutes = require("./routes/studio/auth");
const studioHeadLeaderRoutes = require("./routes/studio/headleader");
const studioTalentRoutes = require("./routes/studio/talent");
const studioQaRoutes = require("./routes/studio/qa");
const studioDeliveryRoutes = require("./routes/studio/delivery");
const studioFeedbackRoutes = require("./routes/studio/feedback");
const studioAcceptanceRoutes = require("./routes/studio/acceptance");
const studioLeaderRoutes = require("./routes/studio/leader");

const app = express();

// Two front-ends talk to this one API: the main site and the Studio (own domain).
// Extra origins can be added without a code change via ALLOWED_ORIGINS (comma-separated).
const DEFAULT_ORIGINS = [
  "https://nativoya.click", "https://www.nativoya.click",
  "https://gigversestudio.click", "https://www.gigversestudio.click",
];
function buildAllowedOrigins() {
  const extra = [process.env.FRONTEND_URL, process.env.STUDIO_URL, ...(process.env.ALLOWED_ORIGINS || "").split(",")]
    .map((s) => (s || "").trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return { all: extra.includes("*"), set: new Set([...DEFAULT_ORIGINS, ...extra]) };
}
const allowed = buildAllowedOrigins();
const LOCAL_DEV = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  origin(origin, cb) {
    // No Origin header = not a browser page (curl, server-to-server) — allow.
    if (!origin || allowed.all || allowed.set.has(origin)) return cb(null, true);
    if (process.env.NODE_ENV !== "production" && LOCAL_DEV.test(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
app.use(express.json());

app.get("/", (req, res) => res.json({ status: "ok", service: "Nativoya API" }));
app.get("/health", (req, res) => res.json({ status: "healthy", time: new Date().toISOString() }));

app.use("/api/auth", authRoutes);
app.use("/api/groups", groupsRoutes);
app.use("/api/tasks", tasksRoutes);
app.use("/api/payments", paymentsRoutes);
app.use("/api/recording", recordingRoutes);
app.use("/api/qa", qaRoutes);
app.use("/api/join", joinRoutes);
app.use("/api/conv", conversationRoutes);
app.use("/api/studio/auth", studioAuthRoutes);
app.use("/api/studio/headleader", studioHeadLeaderRoutes);
app.use("/api/studio/talent", studioTalentRoutes);
app.use("/api/studio/qa", studioQaRoutes);
app.use("/api/studio/delivery", studioDeliveryRoutes);
app.use("/api/studio/feedback", studioFeedbackRoutes);
app.use("/api/studio/acceptance", studioAcceptanceRoutes);
app.use("/api/studio/leader", studioLeaderRoutes);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

if (require.main === module) {
  const PORT = process.env.PORT || 4000;
  app.listen(PORT, () => console.log(`Nativoya API listening on port ${PORT}`));
}

module.exports = app;
