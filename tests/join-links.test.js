// Join page: link validation + public/head-leader HTTP flow with a fake DB (no database needed).
const test = require("node:test");
const assert = require("node:assert");
const { normalizeWhatsappUrl, cleanText } = require("../config/joinLinks");

test("only real WhatsApp https links are accepted", () => {
  assert.ok(normalizeWhatsappUrl("https://chat.whatsapp.com/AbCdEf123"));
  assert.ok(normalizeWhatsappUrl("  https://whatsapp.com/channel/0029Va  "));
  assert.ok(normalizeWhatsappUrl("https://wa.me/201000000000"));
  assert.strictEqual(normalizeWhatsappUrl("javascript:alert(1)"), null);
  assert.strictEqual(normalizeWhatsappUrl("http://chat.whatsapp.com/AbC"), null);
  assert.strictEqual(normalizeWhatsappUrl("https://evil.com/chat.whatsapp.com/x"), null);
  assert.strictEqual(normalizeWhatsappUrl("https://chat.whatsapp.com.evil.com/x"), null);
  assert.strictEqual(normalizeWhatsappUrl("https://chat.whatsapp.com/"), null);
  assert.strictEqual(normalizeWhatsappUrl(""), null);
});

test("cleanText trims, collapses and caps", () => {
  assert.strictEqual(cleanText("  a   b \n c ", 10), "a b c");
  assert.strictEqual(cleanText("abcdef", 3), "abc");
  assert.strictEqual(cleanText(null, 5), "");
});

test("public endpoints never leak links; only a head_leader can manage them", async () => {
  process.env.JWT_SECRET = "test-secret";
  const jwt = require("jsonwebtoken");
  const poolPath = require.resolve("../db/pool");
  const links = [
    { id: "1", language: "English", group_name: "EN Team", url: "https://chat.whatsapp.com/EN", spots_left: null },
    { id: "2", language: "Arabic", group_name: "AR Team", url: "https://chat.whatsapp.com/AR", spots_left: 12 },
  ];
  let settings = { show_workers: true, workers_count: 1500, show_languages: false, show_paid: false, show_spots: true, show_free: true };
  const visits = [];
  const users = { hl: { id: "hl", email: "h@x.com", role: "head_leader" }, mem: { id: "mem", email: "m@x.com", role: "member" } };
  const fake = { query: async (sql, p) => {
    if (/FROM users WHERE id/.test(sql)) return { rows: users[p[0]] ? [users[p[0]]] : [] };
    const open = () => links.filter((r) => r.spots_left == null || r.spots_left > 0);   // mirrors the SQL: full groups (0) are skipped
    if (/FROM join_links WHERE is_active AND \(spots_left[^)]*\)\s+GROUP BY/.test(sql)) return { rows: [...new Set(open().map((r) => r.language))].map((language) => ({ language })) };
    if (/FROM join_links\s+WHERE is_active AND \(spots_left[^)]*\) AND language/.test(sql)) return { rows: open().filter((r) => r.language === p[0]).slice(0, 1) };
    if (/FROM join_settings/.test(sql)) return { rows: [settings] };
    if (/INSERT INTO join_settings/.test(sql)) { settings = { show_workers: p[0], workers_count: p[1], show_languages: p[2], languages_count: p[3], show_paid: p[4], paid_text: p[5], show_spots: p[6], show_free: p[7] }; return { rows: [] }; }
    if (/FROM join_visits/.test(sql)) return { rows: [{ total: 3, male: 2, female: 1 }] };
    if (/INSERT INTO join_visits/.test(sql)) { visits.push(p); return { rows: [] }; }
    if (/INSERT INTO join_links/.test(sql)) return { rows: [{ id: "3", language: p[0], groupName: p[1], url: p[2], isActive: true, sortOrder: 0 }] };
    if (/FROM join_links l/.test(sql)) return { rows: [] };
    return { rows: [] };
  } };
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { pool: fake } };
  const express = require("express");
  const app = express(); app.use(express.json()); app.use("/api/join", require("../routes/join"));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/join`;
  const send = (method, path, body, tok) => fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(tok ? { Authorization: "Bearer " + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const hlTok = jwt.sign({ id: "hl" }, "test-secret"), memTok = jwt.sign({ id: "mem" }, "test-secret");
  try {
    assert.deepStrictEqual(await (await fetch(base + "/languages")).json(), ["English", "Arabic"]);

    const ok = await send("POST", "/pick", { name: "Ahmed", gender: "male", language: "Arabic" });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(await ok.json(), { language: "Arabic", groupName: "AR Team", url: "https://chat.whatsapp.com/AR", spotsLeft: 12 });
    assert.strictEqual(visits[0][1], "Ahmed");
    assert.strictEqual((await send("POST", "/pick", { name: "A", gender: "male", language: "Arabic" })).status, 400);
    assert.strictEqual((await send("POST", "/pick", { name: "Ahmed", gender: "male" })).status, 400);        // no language
    assert.strictEqual((await send("POST", "/pick", { name: "Ahmed", language: "Arabic" })).status, 400);     // no gender
    assert.strictEqual((await send("POST", "/pick", { name: "Ahmed", gender: "other", language: "Arabic" })).status, 400);
    assert.strictEqual(visits[0][2], "male");
    assert.strictEqual((await send("POST", "/pick", { name: "Ahmed", gender: "female", language: "French" })).status, 404);

    // management: no token -> 401, ordinary member -> 403, head_leader -> ok
    assert.strictEqual((await send("GET", "/links")).status, 401);
    assert.strictEqual((await send("GET", "/links", null, memTok)).status, 403);
    assert.strictEqual((await send("POST", "/links", { language: "French", groupName: "FR", url: "https://chat.whatsapp.com/FR" }, memTok)).status, 403);
    assert.strictEqual((await send("GET", "/links", null, hlTok)).status, 200);
    const created = await send("POST", "/links", { language: "French", groupName: "FR Team", url: "https://chat.whatsapp.com/FR" }, hlTok);
    assert.strictEqual(created.status, 201);
    assert.strictEqual((await send("POST", "/links", { language: "French", groupName: "FR", url: "https://evil.com/x" }, hlTok)).status, 400);

    // optional extras: only what is switched ON is public
    let info = await (await fetch(base + "/info")).json();
    assert.deepStrictEqual(info, { members: 1500, languages: null, paid: null, free: true });
    assert.strictEqual((await send("GET", "/settings")).status, 401);
    assert.strictEqual((await send("PUT", "/settings", { showMembers: true }, hlTok)).status, 400);
    assert.strictEqual((await (await send("GET", "/settings", null, hlTok)).json()).visits.total, 3);
    const next = { showMembers: false, showLanguages: true, languagesCount: 2, showPaid: true, paidText: "$300", showSpots: false, showFree: false };
    assert.strictEqual((await send("PUT", "/settings", next, memTok)).status, 403);
    assert.strictEqual((await send("PUT", "/settings", next, hlTok)).status, 200);
    info = await (await fetch(base + "/info")).json();
    assert.deepStrictEqual(info, { members: null, languages: 2, paid: "$300", free: false });
    const hidden = await (await send("POST", "/pick", { name: "Ahmed", gender: "male", language: "Arabic" })).json();
    assert.strictEqual(hidden.spotsLeft, null);

    // a full group (spots_left = 0) stops being offered
    links[1].spots_left = 0;
    assert.deepStrictEqual(await (await fetch(base + "/languages")).json(), ["English"]);
    assert.strictEqual((await send("POST", "/pick", { name: "Ahmed", gender: "male", language: "Arabic" })).status, 404);
    assert.strictEqual((await send("POST", "/links", { language: "German", groupName: "DE", url: "https://chat.whatsapp.com/DE", spotsLeft: "abc" }, hlTok)).status, 400);
  } finally { server.close(); }
});
