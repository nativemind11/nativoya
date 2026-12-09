const express = require("express");
const { pool } = require("../db/pool");
const { requireAuth, requireRole } = require("../config/auth");
const { normalizeWhatsappUrl, cleanText, createLimiter } = require("../config/joinLinks");

const router = express.Router();
const limited = createLimiter(30);
const NEED_MIGRATION = "الصفحة محتاجة تشغيل db/migration_join_links.sql الأول";
const isMissingTable = (err) => err && err.code === "42P01";

// ---------------------------------------------------------------- PUBLIC (no login) ----------------------------
// Visitors only ever get the language names, and then the ONE group matching their language — never the full list.

// GET /api/join/languages — the language names to choose from (no links).
router.get("/languages", async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT language FROM join_links WHERE is_active
       GROUP BY language ORDER BY MIN(sort_order), MIN(created_at)`);
    res.set("Cache-Control", "no-store");
    res.json(r.rows.map((x) => x.language));
  } catch (err) {
    if (isMissingTable(err)) return res.json([]);
    console.error(err);
    res.status(500).json({ error: "تعذر تحميل اللغات" });
  }
});

// POST /api/join/pick { name, gender, language } — returns the single matching group card.
router.post("/pick", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  if (limited(ip)) return res.status(429).json({ error: "محاولات كتير، استنى دقيقة وجرّب تاني" });

  const name = cleanText(req.body && req.body.name, 60);
  const language = cleanText(req.body && req.body.language, 60);
  const gender = req.body && req.body.gender;
  if (name.length < 2) return res.status(400).json({ error: "اكتب اسمك الأول (حرفين على الأقل)" });
  if (gender !== "male" && gender !== "female") return res.status(400).json({ error: "اختار النوع (ذكر / أنثى)" });
  if (!language) return res.status(400).json({ error: "اختار اللغة" });

  try {
    const r = await pool.query(
      `SELECT id, language, group_name, url FROM join_links
       WHERE is_active AND language = $1 ORDER BY sort_order, created_at LIMIT 1`, [language]);
    if (!r.rows.length) return res.status(404).json({ error: "مفيش جروب متاح للغة دي حاليًا" });
    const link = r.rows[0];
    await pool.query(
      `INSERT INTO join_visits (link_id, visitor_name, gender, language) VALUES ($1, $2, $3, $4)`,
      [link.id, name, gender, link.language]).catch((e) => console.error("[join visit]", e.message));
    res.set("Cache-Control", "no-store");
    res.json({ language: link.language, groupName: link.group_name, url: link.url });
  } catch (err) {
    if (isMissingTable(err)) return res.status(503).json({ error: NEED_MIGRATION });
    console.error(err);
    res.status(500).json({ error: "حصل خطأ، حاول تاني" });
  }
});

// ---------------------------------------------------------------- HEAD LEADER ONLY ------------------------------
router.use(requireAuth, requireRole("head_leader"));

function readBody(body, { partial }) {
  const out = {};
  if (!partial || body.language !== undefined) {
    out.language = cleanText(body.language, 60);
    if (!out.language) return { error: "اسم اللغة مطلوب" };
  }
  if (!partial || body.groupName !== undefined) {
    out.group_name = cleanText(body.groupName, 100);
    if (!out.group_name) return { error: "اسم الجروب مطلوب" };
  }
  if (!partial || body.url !== undefined) {
    out.url = normalizeWhatsappUrl(body.url);
    if (!out.url) return { error: "اللينك لازم يكون لينك واتساب صحيح (https://chat.whatsapp.com/...)" };
  }
  if (body.isActive !== undefined) out.is_active = !!body.isActive;
  if (body.sortOrder !== undefined) {
    const n = Number(body.sortOrder);
    if (!Number.isInteger(n) || n < 0 || n > 9999) return { error: "الترتيب لازم يكون رقم صحيح" };
    out.sort_order = n;
  }
  return { value: out };
}

// GET /api/join/links — everything, with how many people each group received.
router.get("/links", async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT l.id, l.language, l.group_name AS "groupName", l.url, l.is_active AS "isActive",
             l.sort_order AS "sortOrder", l.created_at AS "createdAt",
             (SELECT COUNT(*) FROM join_visits v WHERE v.link_id = l.id)::int AS visits
      FROM join_links l ORDER BY l.sort_order, l.created_at`);
    res.json(r.rows);
  } catch (err) {
    if (isMissingTable(err)) return res.status(503).json({ error: NEED_MIGRATION });
    console.error(err);
    res.status(500).json({ error: "تعذر تحميل اللينكات" });
  }
});

// POST /api/join/links — add a group.
router.post("/links", async (req, res) => {
  const p = readBody(req.body || {}, { partial: false });
  if (p.error) return res.status(400).json({ error: p.error });
  const v = p.value;
  try {
    const r = await pool.query(
      `INSERT INTO join_links (language, group_name, url, is_active, sort_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, language, group_name AS "groupName", url, is_active AS "isActive", sort_order AS "sortOrder"`,
      [v.language, v.group_name, v.url, v.is_active !== false, v.sort_order || 0, req.user.id]);
    res.status(201).json({ ...r.rows[0], visits: 0 });
  } catch (err) {
    if (isMissingTable(err)) return res.status(503).json({ error: NEED_MIGRATION });
    console.error(err);
    res.status(500).json({ error: "تعذر إضافة الجروب" });
  }
});

// PATCH /api/join/links/:id — change language / name / link / order, or switch it on/off.
router.patch("/links/:id", async (req, res) => {
  const p = readBody(req.body || {}, { partial: true });
  if (p.error) return res.status(400).json({ error: p.error });
  const keys = Object.keys(p.value);
  if (!keys.length) return res.status(400).json({ error: "مفيش حاجة تتعدّل" });
  const sets = keys.map((k, i) => `${k} = $${i + 1}`);
  const vals = keys.map((k) => p.value[k]);
  vals.push(req.params.id);
  try {
    const r = await pool.query(
      `UPDATE join_links SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}
       RETURNING id, language, group_name AS "groupName", url, is_active AS "isActive", sort_order AS "sortOrder"`, vals);
    if (!r.rows.length) return res.status(404).json({ error: "الجروب مش موجود" });
    res.json(r.rows[0]);
  } catch (err) {
    if (err.code === "22P02") return res.status(404).json({ error: "الجروب مش موجود" });
    if (isMissingTable(err)) return res.status(503).json({ error: NEED_MIGRATION });
    console.error(err);
    res.status(500).json({ error: "تعذر تعديل الجروب" });
  }
});

// DELETE /api/join/links/:id — remove a group (its past visits stay, just unlinked).
router.delete("/links/:id", async (req, res) => {
  try {
    const r = await pool.query(`DELETE FROM join_links WHERE id = $1 RETURNING id`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: "الجروب مش موجود" });
    res.json({ ok: true });
  } catch (err) {
    if (err.code === "22P02") return res.status(404).json({ error: "الجروب مش موجود" });
    console.error(err);
    res.status(500).json({ error: "تعذر حذف الجروب" });
  }
});

module.exports = router;
