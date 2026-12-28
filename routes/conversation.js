// English conversation task: every person registers and works on their own. Standalone: no site accounts, access is by code.
const express = require("express");
const crypto = require("crypto");
const ExcelJS = require("exceljs");
const { pool } = require("../db/pool");
const { cleanText, createLimiter } = require("../config/joinLinks");

const router = express.Router();
const badCode = createLimiter(10), signup = createLimiter(20);
const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
const joinCode = () => crypto.randomBytes(5).toString("hex").toUpperCase();
// Short codes people can remember; no look-alike characters (0/O, 1/I/L).
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const shortCode = (n) => Array.from({ length: n }, () => ABC[crypto.randomInt(ABC.length)]).join("");
// The code each person gets: one letter and three digits (K472).
const personCode = (digits) => ABC.replace(/\d/g, "")[crypto.randomInt(23)] + String(crypto.randomInt(10 ** digits)).padStart(digits, "0");
const fail = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json(await fn(req)); } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.code === "23505") return res.status(409).json({ error: "This ID is already registered in the team|الـ ID ده متسجل قبل كده في الفريق" });
    console.error(err);
    res.status(500).json({ error: "Something went wrong, try again|حصل خطأ، حاول تاني" });
  }
};

// Arabic and Persian digits typed on a phone keyboard are saved as 0-9.
const latinDigits = (v) => String(v ?? "").replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) & 15));
function person(body) {
  const name = cleanText(body.name, 60);
  const extId = cleanText(latinDigits(body.extId), 60);
  if (!/^[A-Za-z][A-Za-z .'-]{1,59}$/.test(name)) throw fail(400, "Write the name in English|اكتب الاسم بالإنجليزي");
  if (!["male", "female"].includes(body.gender)) throw fail(400, "Choose a gender|اختار النوع");
  if (!extId) throw fail(400, "Enter your ID|اكتب الـ ID");
  return { name, extId, gender: body.gender };
}
async function insert(team, p) {
  for (let i = 0; i < 40; i++) {
    const r = await pool.query(
      "INSERT INTO conv_people (team_id,name,gender,ext_id,code) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code) DO NOTHING RETURNING code, token",
      [team, p.name, p.gender, p.extId, personCode(i < 20 ? 3 : 4)]); // a longer code only if the short ones run out
    if (r.rows.length) return r.rows[0];
  }
  throw new Error("No free code");
}

async function teamByJoin(code) {
  const r = await pool.query("SELECT id, leader_name, join_code FROM conv_teams WHERE join_code=$1", [String(code || "").toUpperCase()]);
  if (!r.rows.length) throw fail(404, "This registration link is not valid|لينك التسجيل مش صحيح");
  return r.rows[0];
}
router.get("/join/:code", wrap(async (req) => ({ leader: (await teamByJoin(req.params.code)).leader_name })));
router.post("/register", wrap(async (req) => {
  if (signup(ipOf(req))) throw fail(429, "Too many tries, wait a minute|محاولات كتير، استنى دقيقة");
  const b = req.body || {}, p = person(b), team = await teamByJoin(b.team);
  return insert(team.id, p);
}));

// A person follows their own status with their private token.
router.get("/me/:token", wrap(async (req) => {
  const r = await pool.query(
    `SELECT p.name, p.gender, p.ext_id AS "extId", p.code, p.status, t.leader_name AS leader
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id WHERE p.token=$1`, [req.params.token]);
  if (!r.rows.length) throw fail(404, "Registration not found. Contact your leader|التسجيل ده مش موجود (ممكن يكون اتمسح). كلم الليدر");
  return r.rows[0];
}));

// ---- everything below needs an admin code or a leader code
router.use(async (req, res, next) => {
  try {
    const code = String(req.headers["x-code"] || "").trim();
    const admins = String(process.env.CONV_ADMIN_CODES || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (code && admins.includes(code)) { req.who = { admin: true }; return next(); }
    const r = await pool.query("SELECT id FROM conv_teams WHERE leader_code=$1", [code.toUpperCase()]);
    if (r.rows.length) { req.who = { admin: false, team: r.rows[0].id }; return next(); }
    if (badCode(ipOf(req))) return res.status(429).json({ error: "Too many tries, wait a minute|محاولات كتير، استنى دقيقة" });
    res.status(401).json({ error: "Wrong code|الكود غلط" });
  } catch (e) { console.error(e); res.status(500).json({ error: "Server error (check the SQL file was run)|حصل خطأ (اتأكد إن ملف SQL اتشغل)" }); }
});
const teamOf = (req) => {
  const t = req.who.admin ? Number(req.body.teamId) : req.who.team;
  if (!Number.isInteger(t)) throw fail(400, "Choose a leader|اختار الليدر");
  return t;
};
const adminOnly = (req) => { if (!req.who.admin) throw fail(403, "Admins only|للأدمن بس"); };

router.get("/data", wrap(async (req) => {
  const where = req.who.admin ? ["", []] : ["WHERE t.id=$1", [req.who.team]];
  const teams = (await pool.query(
    `SELECT t.id, t.leader_name AS leader, t.join_code AS "joinCode"${req.who.admin ? ', t.leader_code AS "leaderCode"' : ""}
     FROM conv_teams t ${where[0]} ORDER BY t.id`, where[1])).rows;
  const people = (await pool.query(
    `SELECT p.token AS id, p.team_id AS "teamId", p.name, p.gender, p.ext_id AS "extId", p.code, p.status, p.token
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id ${where[0]} ORDER BY p.team_id, p.id`, where[1])).rows;
  const hide = (teamId) => (req.who.admin ? teamId : 0);
  return {
    admin: req.who.admin,
    teams: teams.map((t) => ({ ...t, id: hide(t.id) })),
    people: people.map((p) => ({ ...p, teamId: hide(p.teamId) })),
  };
}));
router.post("/teams", wrap(async (req) => {
  adminOnly(req);
  const name = cleanText(req.body.name, 60);
  if (name.length < 2) throw fail(400, "Enter the leader name|اكتب اسم الليدر");
  await pool.query("INSERT INTO conv_teams (leader_name,leader_code,join_code) VALUES ($1,$2,$3)", [name, shortCode(6), joinCode()]);
  return { ok: true };
}));
router.delete("/teams/:id", wrap(async (req) => {
  adminOnly(req);
  await pool.query("DELETE FROM conv_teams WHERE id=$1", [Number(req.params.id) || 0]);
  return { ok: true };
}));
router.post("/people", wrap(async (req) => {
  await insert(teamOf(req), person(req.body));
  return { ok: true };
}));
router.post("/status", wrap(async (req) => {
  if (!["new", "recording", "done"].includes(req.body.status)) throw fail(400, "Unknown status|حالة غير معروفة");
  await pool.query("UPDATE conv_people SET status=$1 WHERE token=$2 AND team_id=$3", [req.body.status, String(req.body.id || ""), teamOf(req)]);
  return { ok: true };
}));
router.delete("/people/:id", wrap(async (req) => {
  await pool.query("DELETE FROM conv_people WHERE token=$1 AND ($2::int IS NULL OR team_id=$2)", [req.params.id, req.who.admin ? null : req.who.team]);
  return { ok: true };
}));
// Admin and leader: edit a person (a leader only inside their own team).
router.patch("/people/:id", wrap(async (req) => {
  const p = person(req.body);
  await pool.query("UPDATE conv_people SET name=$1, gender=$2, ext_id=$3 WHERE token=$4 AND ($5::int IS NULL OR team_id=$5)",
    [p.name, p.gender, p.extId, req.params.id, req.who.admin ? null : req.who.team]);
  return { ok: true };
}));
// Admin: rename a leader, or replace a leaked leader code.
router.patch("/teams/:id", wrap(async (req) => {
  adminOnly(req);
  const name = cleanText(req.body.name, 60), id = Number(req.params.id) || 0;
  if (req.body.newCode) await pool.query("UPDATE conv_teams SET leader_code=$1 WHERE id=$2", [shortCode(6), id]);
  else if (name.length >= 2) await pool.query("UPDATE conv_teams SET leader_name=$1 WHERE id=$2", [name, id]);
  else throw fail(400, "Enter the leader name|اكتب اسم الليدر");
  return { ok: true };
}));

// Formatted Excel file: a leader gets their team, an admin gets one tab per leader.
router.get("/export", async (req, res) => {
  try {
    const ar = req.query.lang === "ar", L = (en, a) => (ar ? a : en);
    const only = req.who.admin ? null : req.who.team;
    const teams = (await pool.query("SELECT id, leader_name FROM conv_teams WHERE ($1::int IS NULL OR id=$1) ORDER BY id", [only])).rows;
    const wb = new ExcelJS.Workbook();
    const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
    const line = { style: "thin", color: { argb: "FFD5D9EC" } };
    const G = { male: L("Male", "ذكر"), female: L("Female", "أنثى") };
    const S = { new: [L("Not started", "لسه"), "FFFFE8B0"], recording: [L("Recording", "بيسجل"), "FFBFD7FF"], done: [L("Done", "خلص"), "FFBDEBCB"] };
    for (const [i, t] of teams.entries()) {
      const rows = (await pool.query("SELECT name, gender, ext_id, code, status FROM conv_people WHERE team_id=$1 ORDER BY id", [t.id])).rows;
      const ws = wb.addWorksheet(`${i + 1} ${t.leader_name}`.replace(/[\\/*?:[\]]/g, " ").slice(0, 31), { views: [{ state: "frozen", ySplit: 2, rightToLeft: ar }] });
      ws.columns = [8, 12, 30, 12, 24, 18].map((width) => ({ width }));
      ws.addRow([L(`Team ${t.leader_name}: ${rows.length} people`, `فريق ${t.leader_name}: ${rows.length} شخص`)]);
      ws.mergeCells("A1:F1");
      ws.addRow(["#", L("Code", "الكود"), L("Name", "الاسم"), L("Gender", "النوع"), "ID", L("Status", "الحالة")]);
      rows.forEach((p, n) => {
        const row = ws.addRow([n + 1, p.code || "-", p.name, G[p.gender], p.ext_id || "-", S[p.status][0]]);
        row.eachCell((c, col) => { c.fill = fill(col === 6 ? S[p.status][1] : n % 2 ? "FFEEF0FB" : "FFFFFFFF"); });
      });
      ws.eachRow((row, n) => {
        row.height = n < 3 ? 28 : 22;
        row.eachCell((c) => {
          c.alignment = { vertical: "middle", horizontal: "center" };
          c.border = { top: line, bottom: line, left: line, right: line };
          if (n < 3) { c.fill = fill(n === 1 ? "FF232A5C" : "FF4C5BD4"); c.font = { bold: true, size: n === 1 ? 15 : 12, color: { argb: "FFFFFFFF" } }; }
        });
      });
    }
    if (!teams.length) wb.addWorksheet("Empty");
    const buf = await wb.xlsx.writeBuffer();
    res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Cache-Control": "no-store" });
    res.send(Buffer.from(buf));
  } catch (e) { console.error(e); res.status(500).json({ error: "Could not build the sheet|تعذر تجهيز الشيت" }); }
});

module.exports = router;
