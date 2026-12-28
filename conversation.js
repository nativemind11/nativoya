// 10-hour English conversation pairs. Standalone: no site accounts, access is by code.
const express = require("express");
const crypto = require("crypto");
const ExcelJS = require("exceljs");
const { pool } = require("../db/pool");
const { cleanText, createLimiter } = require("../config/joinLinks");

const router = express.Router();
const badCode = createLimiter(10), signup = createLimiter(20);
const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
const newCode = () => crypto.randomBytes(5).toString("hex").toUpperCase();
// Short codes people can remember; no look-alike characters (0/O, 1/I/L).
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const shortCode = (n) => Array.from({ length: n }, () => ABC[crypto.randomInt(ABC.length)]).join("");
const fail = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json(await fn(req)); } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (err.code === "23505") return res.status(409).json({ error: "This email is already registered in the team|الإيميل ده متسجل قبل كده في الفريق" });
    console.error(err);
    res.status(500).json({ error: "Something went wrong, try again|حصل خطأ، حاول تاني" });
  }
};
// All writes for one team are serialised, so a pair can never get a third person.
async function inTeam(teamId, fn) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM conv_teams WHERE id = $1 FOR UPDATE", [teamId]);
    const out = await fn(db);
    await db.query("COMMIT");
    return out;
  } catch (e) { await db.query("ROLLBACK"); throw e; } finally { db.release(); }
}
const nextPair = async (db, team) =>
  (await db.query("SELECT COALESCE(MAX(pair_no),0)+1 AS n FROM conv_people WHERE team_id=$1", [team])).rows[0].n;

function person(body) {
  const name = cleanText(body.name, 60);
  const email = String(body.email || "").trim().toLowerCase() || null; // optional
  if (!/^[A-Za-z][A-Za-z .'-]{1,59}$/.test(name)) throw fail(400, "Write the name in English|اكتب الاسم بالإنجليزي");
  if (!["male", "female"].includes(body.gender)) throw fail(400, "Choose a gender|اختار النوع");
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw fail(400, "Email is not valid|الإيميل مش صحيح");
  return { name, email, gender: body.gender };
}
const insert = (db, team, p, pair) => db.query(
  "INSERT INTO conv_people (team_id,name,gender,email,pair_no) VALUES ($1,$2,$3,$4,$5) RETURNING id, token",
  [team, p.name, p.gender, p.email, pair]);

async function teamByJoin(code) {
  const r = await pool.query("SELECT id, leader_name FROM conv_teams WHERE join_code=$1", [String(code || "").toUpperCase()]);
  if (!r.rows.length) throw fail(404, "This registration link is not valid|لينك التسجيل مش صحيح");
  return r.rows[0];
}
router.get("/join/:code", wrap(async (req) => ({ leader: (await teamByJoin(req.params.code)).leader_name })));
router.post("/register", wrap(async (req) => {
  if (signup(ipOf(req))) throw fail(429, "Too many tries, wait a minute|محاولات كتير، استنى دقيقة");
  const b = req.body || {}, p = person(b), team = await teamByJoin(b.team);
  const invite = String(b.invite || "").trim().toUpperCase();
  return inTeam(team.id, async (db) => {
    const free = await db.query("SELECT 1 FROM conv_invites WHERE code=$1 AND team_id=$2 AND person_id IS NULL", [invite, team.id]);
    if (!free.rowCount) throw fail(400, "This code is wrong or already used. Ask your leader|الكود غلط أو اتستخدم قبل كده. اطلب كود من الليدر");
    // K471 and K472 are partners: the second one joins the first one's pair.
    const twin = invite.slice(0, -1) + (invite.endsWith("1") ? "2" : "1");
    const other = (await db.query(
      `SELECT p.id, p.pair_no, (SELECT COUNT(*) FROM conv_people x WHERE x.team_id=p.team_id AND x.pair_no=p.pair_no)::int AS size
       FROM conv_invites i JOIN conv_people p ON p.id=i.person_id WHERE i.code=$1 AND i.team_id=$2`, [twin, team.id])).rows[0];
    let pair = null;
    if (!other) pair = await nextPair(db, team.id);
    else if (!other.pair_no) {
      pair = await nextPair(db, team.id);
      await db.query("UPDATE conv_people SET pair_no=$1 WHERE id=$2", [pair, other.id]);
    } else if (other.size === 1) pair = other.pair_no;
    const { id, token } = (await insert(db, team.id, p, pair)).rows[0];
    await db.query("UPDATE conv_invites SET person_id=$1 WHERE code=$2", [id, invite]);
    return { id, token, pair };
  });
}));

// A person follows their own status with their private token. Partner: name and gender only.
router.get("/me/:token", wrap(async (req) => {
  const r = await pool.query(
    `SELECT p.id, p.team_id, p.name, p.pair_no AS pair, p.status, t.leader_name AS leader
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id WHERE p.token=$1`, [req.params.token]);
  if (!r.rows.length) throw fail(404, "Registration not found. Contact your leader|التسجيل ده مش موجود (ممكن يكون اتمسح). كلم الليدر");
  const { team_id, ...me } = r.rows[0];
  const partner = me.pair ? (await pool.query(
    "SELECT id, name, gender FROM conv_people WHERE team_id=$1 AND pair_no=$2 AND id<>$3", [team_id, me.pair, me.id])).rows[0] : null;
  return { ...me, partner: partner || null };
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
    `SELECT p.id, p.team_id AS "teamId", p.name, p.gender, p.email, p.pair_no AS pair, p.status, p.token
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id ${where[0]} ORDER BY p.team_id, p.pair_no NULLS LAST, p.id`, where[1])).rows;
  const invites = (await pool.query(
    `SELECT i.code, i.team_id AS "teamId" FROM conv_invites i JOIN conv_teams t ON t.id=i.team_id
     ${where[0] ? where[0] + " AND" : "WHERE"} i.person_id IS NULL ORDER BY i.created_at, i.code`, where[1])).rows;
  return { admin: req.who.admin, teams, people, invites };
}));
router.post("/teams", wrap(async (req) => {
  adminOnly(req);
  const name = cleanText(req.body.name, 60);
  if (name.length < 2) throw fail(400, "Enter the leader name|اكتب اسم الليدر");
  await pool.query("INSERT INTO conv_teams (leader_name,leader_code,join_code) VALUES ($1,$2,$3)", [name, shortCode(6), newCode()]);
  return { ok: true };
}));
router.delete("/teams/:id", wrap(async (req) => {
  adminOnly(req);
  await pool.query("DELETE FROM conv_teams WHERE id=$1", [Number(req.params.id) || 0]);
  return { ok: true };
}));
router.post("/people", wrap(async (req) => {
  const team = teamOf(req), p = person(req.body);
  await inTeam(team, (db) => insert(db, team, p, null));
  return { ok: true };
}));
router.post("/pair", wrap(async (req) => {
  const team = teamOf(req), ids = [...new Set((req.body.ids || []).map(Number))];
  if (ids.length !== 2 || !ids.every(Number.isInteger)) throw fail(400, "Select exactly two people|اختار شخصين بالظبط");
  return inTeam(team, async (db) => {
    const n = await nextPair(db, team);
    const r = await db.query("UPDATE conv_people SET pair_no=$1, status='new' WHERE team_id=$2 AND id=ANY($3) AND (pair_no IS NULL OR (SELECT COUNT(*) FROM conv_people x WHERE x.team_id=$2 AND x.pair_no=conv_people.pair_no)=1)", [n, team, ids]);
    if (r.rowCount !== 2) throw fail(400, "One of them already has a partner|حد منهم معاه شريك بالفعل");
    return { pair: n };
  });
}));
router.post("/unpair", wrap(async (req) => {
  await pool.query("UPDATE conv_people SET pair_no=NULL, status='new' WHERE team_id=$1 AND pair_no=$2", [teamOf(req), Number(req.body.pair) || 0]);
  return { ok: true };
}));
router.post("/status", wrap(async (req) => {
  if (!["new", "recording", "done"].includes(req.body.status)) throw fail(400, "Unknown status|حالة غير معروفة");
  await pool.query("UPDATE conv_people SET status=$1 WHERE team_id=$2 AND pair_no=$3", [req.body.status, teamOf(req), Number(req.body.pair) || 0]);
  return { ok: true };
}));
router.delete("/people/:id", wrap(async (req) => {
  await pool.query("DELETE FROM conv_people WHERE id=$1 AND ($2::int IS NULL OR team_id=$2)", [Number(req.params.id) || 0, req.who.admin ? null : req.who.team]);
  return { ok: true };
}));
// Admin and leader: generate or cancel one-time registration codes.
router.post("/invites", wrap(async (req) => {
  const team = teamOf(req), n = Number(req.body.count);
  if (!Number.isInteger(n) || n < 1 || n > 25) throw fail(400, "Choose 1 to 25|اختار من 1 لـ25");
  // n = pairs. Partners get twin codes: K7MP1 and K7MP2.
  const letters = ABC.replace(/[0-9]/g, "");
  for (let made = 0, tries = 0; made < n; tries++) {
    if (tries > 500) throw fail(500, "Could not generate codes|تعذر توليد الأكواد");
    const digits = tries < 100 ? crypto.randomInt(10, 100) : crypto.randomInt(100, 1000); // grows when short ones run out
    const base = letters[crypto.randomInt(letters.length)] + digits;
    const r = await pool.query(
      `INSERT INTO conv_invites (code, team_id) SELECT c, $3 FROM (VALUES ($1::text), ($2::text)) v(c)
       WHERE NOT EXISTS (SELECT 1 FROM conv_invites WHERE code IN ($1,$2)) ON CONFLICT DO NOTHING`, [base + "1", base + "2", team]);
    if (r.rowCount) made++;
  }
  return { ok: true };
}));
router.delete("/invites/:code", wrap(async (req) => {
  await pool.query("DELETE FROM conv_invites WHERE code=$1 AND person_id IS NULL AND ($2::int IS NULL OR team_id=$2)", [req.params.code, req.who.admin ? null : req.who.team]);
  return { ok: true };
}));

// Admin and leader: edit a person (a leader only inside their own team).
router.patch("/people/:id", wrap(async (req) => {
  const p = person(req.body);
  await pool.query("UPDATE conv_people SET name=$1, gender=$2, email=$3 WHERE id=$4 AND ($5::int IS NULL OR team_id=$5)",
    [p.name, p.gender, p.email, Number(req.params.id) || 0, req.who.admin ? null : req.who.team]);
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
    const S = { new: [L("Not started", "لسه"), "FFFFE8B0"], recording: [L("Recording", "بيسجلوا"), "FFBFD7FF"], done: [L("Done", "خلصوا"), "FFBDEBCB"] };
    for (const [i, t] of teams.entries()) {
      const rows = (await pool.query("SELECT id,name,gender,email,pair_no,status FROM conv_people WHERE team_id=$1 ORDER BY pair_no NULLS LAST, id", [t.id])).rows;
      const ws = wb.addWorksheet(`${i + 1} ${t.leader_name}`.replace(/[\\/*?:[\]]/g, " ").slice(0, 31), { views: [{ state: "frozen", ySplit: 2, rightToLeft: ar }] });
      ws.columns = [12, 12, 30, 12, 34, 18].map((width) => ({ width }));
      ws.addRow([L(`Team ${t.leader_name}: ${rows.length} people`, `فريق ${t.leader_name}: ${rows.length} شخص`)]);
      ws.mergeCells("A1:F1");
      ws.addRow([L("Pair", "الثنائي"), L("Code", "الكود"), L("Name", "الاسم"), L("Gender", "النوع"), L("Email", "الإيميل"), L("Status", "الحالة")]);
      let band = 0, last;
      for (const p of rows) {
        if (p.pair_no !== last) band++;
        last = p.pair_no;
        const row = ws.addRow([p.pair_no || "-", "P-" + String(p.id).padStart(4, "0"), p.name, G[p.gender], p.email || "-", p.pair_no ? S[p.status][0] : L("No partner", "من غير شريك")]);
        row.eachCell((c, n) => { c.fill = fill(n === 6 ? (p.pair_no ? S[p.status][1] : "FFFFD0C7") : band % 2 ? "FFFFFFFF" : "FFEEF0FB"); });
      }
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
