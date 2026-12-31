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
    if (err.code === "23505") return res.status(409).json({ error: "This email or WhatsApp number is already registered in the team|الإيميل أو رقم الواتساب ده متسجل قبل كده في الفريق" });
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

// Every pair has a random code (shared by the two partners), so a code says nothing about how many people registered.
async function syncCodes(db, team) {
  const rows = (await db.query("SELECT id, pair_no, pair_code FROM conv_people WHERE team_id=$1 AND pair_no IS NOT NULL ORDER BY id", [team])).rows;
  const codes = new Map();
  for (const r of rows) if (r.pair_code && !codes.has(r.pair_no)) codes.set(r.pair_no, r.pair_code);
  for (const r of rows) {
    let code = codes.get(r.pair_no);
    while (!code) {
      const c = shortCode(4);
      // conv_codes keeps every code ever given (primary key): a code is never issued twice, even after a delete.
      if ((await db.query("INSERT INTO conv_codes (code) VALUES ($1) ON CONFLICT DO NOTHING", [c])).rowCount) codes.set(r.pair_no, (code = c));
    }
    if (r.pair_code !== code) await db.query("UPDATE conv_people SET pair_code=$1 WHERE id=$2", [code, r.id]);
  }
}
// Running number of each full pair, in registration order: across everyone for the admin, inside one team for a leader.
const pairNumbers = async (team) => new Map((await pool.query(
  `SELECT team_id, pair_no, row_number() OVER (ORDER BY MIN(id))::int AS num FROM conv_people
   WHERE pair_no IS NOT NULL AND ($1::int IS NULL OR team_id=$1) GROUP BY team_id, pair_no HAVING COUNT(*)=2`, [team])).rows
  .map((r) => [r.team_id + ":" + r.pair_no, r.num]));

const SEAT = `(CASE WHEN EXISTS (SELECT 1 FROM conv_people x WHERE x.team_id=p.team_id AND x.pair_no=p.pair_no AND x.id<p.id) THEN 2 ELSE 1 END) AS seat`;

// digits only, with the country code; a local Egyptian mobile (01xxxxxxxxx) gets 20 in front
function normPhone(value) {
  let n = String(value || "").replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660).replace(/\D/g, "").replace(/^00/, "");
  if (/^01\d{9}$/.test(n)) n = "2" + n;
  return /^[1-9]\d{7,14}$/.test(n) ? n : null;
}
// ISO country code, e.g. EG. Intl gives the code back unchanged when it is not a real country.
const regions = new Intl.DisplayNames(["en"], { type: "region" }), regionsAr = new Intl.DisplayNames(["ar"], { type: "region" });
function needCountry(p) { if (!p.country) throw fail(400, "Choose your country|اختار دولتك"); }
function needPhone(p) { if (!p.phone) throw fail(400, "Enter your WhatsApp number|اكتب رقم الواتساب"); }
function person(body) {
  const name = cleanText(body.name, 60);
  const email = String(body.email || "").trim().toLowerCase()
  const extId = cleanText(body.extId, 60);
  // the name field holds the username from the main platform: digits and symbols are fine
  if (!/^[^<>]{2,60}$/.test(name)) throw fail(400, "Write your username|اكتب اليوزر نيم");
  if (!["male", "female"].includes(body.gender)) throw fail(400, "Choose a gender|اختار النوع");
  if (!email) throw fail(400, "Enter your email|اكتب الإيميل");
  if ((email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw fail(400, "Email is not valid|الإيميل مش صحيح");
  if (!extId) throw fail(400, "Enter the ID (not ID user)|اكتب الـ ID (ليس ID user)");
  const phone = normPhone(body.phone);
  if (String(body.phone || "").trim() && !phone) throw fail(400, "WhatsApp number is not valid|رقم الواتساب مش صحيح");
  const country = String(body.country || "").trim().toUpperCase() || null;
  if (country && !(/^[A-Z]{2}$/.test(country) && regions.of(country) !== country)) throw fail(400, "Choose your country|اختار دولتك");
  return { name, email, gender: body.gender, extId, phone, country };
}
// participants must give an ID of at least 24 letters or digits
function longId(extId) {
  if (extId.replace(/[^A-Za-z0-9]/g, "").length < 24) throw fail(400, "The ID must be at least 24 letters or digits|الـ ID لازم يكون 24 حرف أو رقم على الأقل");
}
const insert = (db, team, p, pair) => db.query(
  "INSERT INTO conv_people (team_id,name,gender,email,pair_no,ext_id,phone,country) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, token",
  [team, p.name, p.gender, p.email, pair, p.extId, p.phone, p.country]);

async function teamByJoin(code) {
  const r = await pool.query("SELECT id, leader_name, join_code FROM conv_teams WHERE join_code=$1", [String(code || "").toUpperCase()]);
  if (!r.rows.length) throw fail(404, "This registration link is not valid|لينك التسجيل مش صحيح");
  return r.rows[0];
}
router.get("/join/:code", wrap(async (req) => ({ leader: (await teamByJoin(req.params.code)).leader_name })));
router.post("/register", wrap(async (req) => {
  if (signup(ipOf(req))) throw fail(429, "Too many tries, wait a minute|محاولات كتير، استنى دقيقة");
  const b = req.body || {}, p = person(b);
  longId(p.extId);
  needCountry(p);
  needPhone(p);
  const team = await teamByJoin(b.team);
  const ref = String(b.with || "").slice(0, 8);
  return inTeam(team.id, async (db) => {
    const other = ref.length === 8 ? (await db.query(
      `SELECT p.id, p.pair_no, (SELECT COUNT(*) FROM conv_people x WHERE x.team_id=p.team_id AND x.pair_no=p.pair_no)::int AS size
       FROM conv_people p WHERE p.team_id=$1 AND left(p.token,8)=$2 AND p.inactive_at IS NULL`, [team.id, ref])).rows[0] : null;
    let pair = other && other.size === 1 ? other.pair_no : null;
    if (other && !other.pair_no) {
      pair = await nextPair(db, team.id);
      await db.query("UPDATE conv_people SET pair_no=$1 WHERE id=$2", [pair, other.id]);
    }
    const joined = !!pair;
    if (!joined) pair = await nextPair(db, team.id);
    const { id, token } = (await insert(db, team.id, p, pair)).rows[0];
    await syncCodes(db, team.id);
    const pairCode = (await db.query("SELECT pair_code FROM conv_people WHERE id=$1", [id])).rows[0].pair_code;
    return { token, pairCode, seat: joined ? 2 : 1, joined, joinCode: team.join_code };
  });
}));

// A person follows their own status with their private token. Partner: name and gender only.
router.get("/me/:token", wrap(async (req) => {
  const r = await pool.query(
    `SELECT p.id, p.team_id, p.name, p.gender, p.email, p.phone, p.country, p.ext_id AS "extId", p.pair_no, p.pair_code AS "pairCode", p.status, p.inactive_at IS NOT NULL AS inactive, t.leader_name AS leader, t.join_code AS "joinCode", left(p.token,8) AS ref, ${SEAT}
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id WHERE p.token=$1`, [req.params.token]);
  if (!r.rows.length) throw fail(404, "Registration not found. Contact your leader|التسجيل ده مش موجود (ممكن يكون اتمسح). كلم الليدر");
  const { id, team_id, pair_no, ...me } = r.rows[0];
  const partner = pair_no ? (await pool.query(
    `SELECT p.name, p.gender, p.pair_code AS "pairCode", ${SEAT} FROM conv_people p WHERE p.team_id=$1 AND p.pair_no=$2 AND p.id<>$3`, [team_id, pair_no, id])).rows[0] : null;
  return { ...me, partner: partner || null };
}));

// a participant edits their own details
router.patch("/me/:token", wrap(async (req) => {
  const p = person(req.body);
  const cur = (await pool.query("SELECT ext_id FROM conv_people WHERE token=$1", [req.params.token])).rows[0];
  if (cur && p.extId !== cur.ext_id) longId(p.extId); // an older short ID may stay until it is changed
  needCountry(p);
  needPhone(p);
  const r = await pool.query("UPDATE conv_people SET name=$1, gender=$2, email=$3, ext_id=$4, phone=$6, country=$7 WHERE token=$5", [p.name, p.gender, p.email, p.extId, req.params.token, p.phone, p.country]);
  if (!r.rowCount) throw fail(404, "Account not found|الحساب مش موجود");
  return { ok: true };
}));

// ---- account login and chat between the two partners
const badLogin = createLimiter(8), sending = createLimiter(40);
router.post("/login", wrap(async (req) => {
  const typed = String(req.body.login || "").trim().toLowerCase(), phone = normPhone(typed);
  // sign in with the email; the WhatsApp number works only for old accounts that have no email
  const [where, value] = typed.includes("@") ? ["lower(email)=$1", typed] : ["COALESCE(email,'')='' AND phone=$1", phone];
  const hit = value ? (await pool.query(`SELECT token FROM conv_people WHERE ${where} ORDER BY id DESC LIMIT 1`, [value])).rows[0] : null;
  if (hit) return { token: hit.token };
  if (badLogin(ipOf(req))) throw fail(429, "Too many tries, wait a minute|محاولات كتير، استنى دقيقة");
  throw fail(401, "This email is not registered|الإيميل ده مش متسجل");
}));
async function chatters(token) {
  const me = (await pool.query("SELECT id, team_id, pair_no FROM conv_people WHERE token=$1", [token])).rows[0];
  if (!me) throw fail(404, "Account not found|الحساب مش موجود");
  const other = me.pair_no ? (await pool.query("SELECT id, phone FROM conv_people WHERE team_id=$1 AND pair_no=$2 AND id<>$3", [me.team_id, me.pair_no, me.id])).rows[0] : null;
  return { me: me.id, other: other ? other.id : null, otherPhone: other ? other.phone : null };
}
router.get("/chat/:token", wrap(async (req) => {
  const { me, other, otherPhone } = await chatters(req.params.token);
  if (!other) return { messages: [], readUpTo: 0 };
  await pool.query("UPDATE conv_messages SET read_at=now() WHERE sender=$1 AND receiver=$2 AND read_at IS NULL", [other, me]);
  const after = Number(req.query.after) || 0;
  const rows = (await pool.query(
    `SELECT * FROM (SELECT id::int AS id, sender=$1 AS mine, body, created_at AS at FROM conv_messages
     WHERE ((sender=$1 AND receiver=$2) OR (sender=$2 AND receiver=$1)) AND id>$3 ORDER BY id ${after ? "ASC" : "DESC"} LIMIT 200) m ORDER BY id`, [me, other, after])).rows;
  const read = (await pool.query("SELECT COALESCE(MAX(id),0)::int AS n FROM conv_messages WHERE sender=$1 AND receiver=$2 AND read_at IS NOT NULL", [me, other])).rows[0].n;
  // partnerPhone is shown by the chat page as the fixed first message (not stored in conv_messages)
  return { messages: rows, readUpTo: read, partnerPhone: otherPhone || null };
}));
router.post("/chat/:token", wrap(async (req) => {
  const body = String(req.body.text || "").trim().slice(0, 1000);
  if (!body) throw fail(400, "Write a message|اكتب رسالة");
  if (sending(req.params.token)) throw fail(429, "Slow down a little|استنى شوية");
  const { me, other } = await chatters(req.params.token);
  if (!other) throw fail(400, "You have no partner yet|لسه مالكش شريك");
  await pool.query("INSERT INTO conv_messages (sender,receiver,body) VALUES ($1,$2,$3)", [me, other, body]);
  return { ok: true };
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
    `SELECT p.token AS id, p.team_id AS "teamId", p.name, p.gender, p.email, p.phone, p.country, p.ext_id AS "extId", p.pair_no AS pair, p.pair_code AS "pairCode", p.status, p.token, p.inactive_at IS NOT NULL AS inactive, ${SEAT},
       to_char(p.created_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS day, to_char(p.exported_at AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS exported
     FROM conv_people p JOIN conv_teams t ON t.id=p.team_id ${where[0]} ORDER BY p.team_id, p.pair_no NULLS LAST, p.id`, where[1])).rows;
  const nums = await pairNumbers(req.who.admin ? null : req.who.team);
  const hide = (teamId) => (req.who.admin ? teamId : 0);
  return {
    admin: req.who.admin,
    teams: teams.map((t) => ({ ...t, id: hide(t.id) })),
    people: people.map((p) => ({ ...p, num: nums.get(p.teamId + ":" + p.pair), teamId: hide(p.teamId) })),
  };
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
  await inTeam(team, async (db) => {
    await insert(db, team, p, await nextPair(db, team));
    await syncCodes(db, team);
  });
  return { ok: true };
}));
router.post("/pair", wrap(async (req) => {
  const team = teamOf(req), ids = [...new Set((req.body.ids || []).map(String))];
  if (ids.length !== 2) throw fail(400, "Select exactly two people|اختار شخصين بالظبط");
  return inTeam(team, async (db) => {
    const r = await db.query(
      `SELECT p.id, p.pair_no, (SELECT COUNT(*) FROM conv_people x WHERE x.team_id=p.team_id AND x.pair_no=p.pair_no)::int AS size
       FROM conv_people p WHERE p.team_id=$1 AND p.token=ANY($2) AND p.inactive_at IS NULL ORDER BY p.pair_no NULLS LAST, p.id`, [team, ids]);
    if (r.rowCount !== 2 || r.rows.some((x) => x.size > 1)) throw fail(400, "One of them already has a partner|حد منهم معاه شريك بالفعل");
    const n = r.rows[0].pair_no || (await nextPair(db, team));
    await db.query("UPDATE conv_people SET pair_no=$1, status='new', exported_at=NULL WHERE team_id=$2 AND token=ANY($3)", [n, team, ids]);
    await syncCodes(db, team);
    return { ok: true };
  });
}));
router.post("/unpair", wrap(async (req) => {
  const team = teamOf(req);
  return inTeam(team, async (db) => {
    const r = await db.query("SELECT id FROM conv_people WHERE team_id=$1 AND pair_no=$2 ORDER BY id", [team, Number(req.body.pair) || 0]);
    if (r.rowCount === 2) await db.query("UPDATE conv_people SET pair_no=$1, pair_code=NULL, status='new', exported_at=NULL WHERE id=$2", [await nextPair(db, team), r.rows[1].id]);
    await db.query("UPDATE conv_people SET status='new', exported_at=NULL WHERE team_id=$1 AND pair_no=$2", [team, Number(req.body.pair) || 0]);
    await syncCodes(db, team);
    return { ok: true };
  });
}));
// Move one person to the "not working" list (on: true) or bring them back. Their partner, if any, goes back to Without a partner.
router.post("/inactive", wrap(async (req) => {
  const team = teamOf(req), token = String(req.body.id || ""), on = req.body.on !== false;
  return inTeam(team, async (db) => {
    const p = (await db.query("SELECT id, pair_no, inactive_at FROM conv_people WHERE team_id=$1 AND token=$2", [team, token])).rows[0];
    if (!p) throw fail(404, "Account not found|الحساب مش موجود");
    if (!!p.inactive_at === on) return { ok: true };
    if (on) {
      // the partner stays alone on this pair number, with a new code, and counts as not downloaded again
      if (p.pair_no !== null) await db.query("UPDATE conv_people SET pair_code=NULL, status='new', exported_at=NULL WHERE team_id=$1 AND pair_no=$2 AND id<>$3", [team, p.pair_no, p.id]);
      await db.query("UPDATE conv_people SET pair_no=NULL, pair_code=NULL, status='new', exported_at=NULL, inactive_at=now() WHERE id=$1", [p.id]);
    } else await db.query("UPDATE conv_people SET pair_no=$1, inactive_at=NULL WHERE id=$2", [await nextPair(db, team), p.id]);
    await syncCodes(db, team);
    return { ok: true };
  });
}));
router.post("/status", wrap(async (req) => {
  if (!["new", "recording", "done"].includes(req.body.status)) throw fail(400, "Unknown status|حالة غير معروفة");
  await pool.query("UPDATE conv_people SET status=$1 WHERE team_id=$2 AND pair_no=$3", [req.body.status, teamOf(req), Number(req.body.pair) || 0]);
  return { ok: true };
}));
router.delete("/people/:id", wrap(async (req) => {
  await pool.query("DELETE FROM conv_people WHERE token=$1 AND ($2::int IS NULL OR team_id=$2)", [req.params.id, req.who.admin ? null : req.who.team]);
  return { ok: true };
}));
// Admin and leader: edit a person (a leader only inside their own team).
router.patch("/people/:id", wrap(async (req) => {
  const p = person(req.body);
  await pool.query("UPDATE conv_people SET name=$1, gender=$2, email=$3, ext_id=$6, phone=COALESCE($7, phone), country=COALESCE($8, country) WHERE token=$4 AND ($5::int IS NULL OR team_id=$5)",
    [p.name, p.gender, p.email, req.params.id, req.who.admin ? null : req.who.team, p.extId, p.phone, p.country]);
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

// Excel of full pairs (scope=new|old|all, optional day), or of the people who are not working (scope=inactive). A leader download marks pairs as exported.
router.get("/export", async (req, res) => {
  try {
    const ar = req.query.lang === "ar", L = (en, a) => (ar ? a : en);
    const only = req.who.admin ? null : req.who.team;
    const scope = String(req.query.scope || "all"), day = String(req.query.day || ""), sent = [];
    const teams = (await pool.query("SELECT id, leader_name FROM conv_teams WHERE ($1::int IS NULL OR id=$1) ORDER BY id", [only])).rows;
    const wb = new ExcelJS.Workbook();
    const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
    const line = { style: "thin", color: { argb: "FFD5D9EC" } };
    const G = { male: L("Male", "ذكر"), female: L("Female", "أنثى") };
    const S = { new: [L("Not started", "لسه مبدأوش"), "FFFFE8B0"], recording: [L("Recording", "بيسجلوا"), "FFBFD7FF"], done: [L("Done", "خلصوا"), "FFBDEBCB"] };
    const nums = await pairNumbers(only);
    for (const [i, t] of teams.entries()) {
      const found = (await pool.query(`SELECT p.id, bool_and(p.exported_at IS NOT NULL) OVER (PARTITION BY p.pair_no) AS old, to_char(MAX(p.exported_at) OVER (PARTITION BY p.pair_no) AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD') AS xday, p.name, p.gender, p.email, p.phone, p.country, p.ext_id, p.pair_no, p.pair_code, p.status, p.inactive_at IS NOT NULL AS inactive, ${SEAT}, COUNT(*) OVER (PARTITION BY p.pair_no)::int AS size FROM conv_people p WHERE p.team_id=$1 ORDER BY p.pair_no, p.id`, [t.id])).rows;
      const off = scope === "inactive";
      const rows = found.filter((p) => off ? p.inactive : p.size === 2 && p.pair_no !== null && (scope !== "new" || !p.old) && (scope !== "old" || p.old) && (!day || (p.old && p.xday === day)));
      if (!off) sent.push(...rows.map((p) => p.id));
      const numOf = (p) => nums.get(t.id + ":" + p.pair_no);
      rows.sort((a, b) => numOf(a) - numOf(b) || a.seat - b.seat);
      const ws = wb.addWorksheet(`${i + 1} ${t.leader_name}`.replace(/[\\/*?:[\]]/g, " ").slice(0, 31), { views: [{ state: "frozen", ySplit: 2, rightToLeft: ar }] });
      ws.columns = [12, 12, 30, 24, 12, 34, 18, 20, 22].map((width) => ({ width }));
      ws.addRow([off ? L(`Team ${t.leader_name}: ${rows.length} not working`, `فريق ${t.leader_name}: ${rows.length} مش شغالين`) : L(`Team ${t.leader_name}: ${rows.length / 2} pairs`, `فريق ${t.leader_name}: ${rows.length / 2} ثنائي`)]);
      ws.mergeCells("A1:I1");
      ws.addRow([L("Pair", "الثنائي"), L("Code", "الكود"), L("Username", "اليوزر نيم"), L("ID (not ID user)", "ID (ليس ID user)"), L("Gender", "النوع"), L("Email", "الإيميل"), L("Status", "الحالة"), L("WhatsApp", "رقم الواتساب"), L("Country", "الدولة")]);
      let band = 0, last;
      for (const p of rows) {
        if (p.pair_no !== last) band++;
        last = p.pair_no;
        const row = ws.addRow([numOf(p) || "-", p.pair_code ? `${p.pair_code}-${p.seat}` : "-", p.name, p.ext_id || "-", G[p.gender], p.email || "-", off ? L("Not working", "مش شغال") : p.size === 2 ? S[p.status][0] : L("No partner", "من غير شريك"), p.phone || "-", p.country ? (ar ? regionsAr : regions).of(p.country) : "-"]);
        row.eachCell((c, n) => { c.fill = fill(n === 7 ? (p.size === 2 ? S[p.status][1] : "FFFFD0C7") : band % 2 ? "FFFFFFFF" : "FFEEF0FB"); });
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
    if (!req.who.admin && sent.length) await pool.query("UPDATE conv_people SET exported_at=now() WHERE id=ANY($1) AND exported_at IS NULL", [sent]);
    res.send(Buffer.from(buf));
  } catch (e) { console.error(e); res.status(500).json({ error: "Could not build the sheet|تعذر تجهيز الشيت" }); }
});

module.exports = router;
