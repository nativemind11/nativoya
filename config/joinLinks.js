// Helpers for the public "join a WhatsApp group" page. Pure functions (no DB) so they are easy to test.

// Only real WhatsApp invite hosts are accepted. This is what stops a "javascript:" / phishing link from ever
// being stored and then shown as a button to hundreds of strangers.
const ALLOWED_HOSTS = new Set(["chat.whatsapp.com", "whatsapp.com", "www.whatsapp.com", "wa.me"]);

/** Returns the clean https URL, or null if it is not a WhatsApp link. */
function normalizeWhatsappUrl(input) {
  const raw = String(input || "").trim();
  if (!raw || raw.length > 300) return null;
  let u;
  try { u = new URL(raw); } catch (_) { return null; }
  if (u.protocol !== "https:") return null;
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return null;
  if (u.pathname.length < 2) return null;
  return u.toString();
}

/** Trims, collapses spaces, caps the length. Returns "" when empty. */
function cleanText(s, max) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max);
}

/** Tiny in-memory limiter (per server instance) — a soft brake against someone hammering the public endpoint. */
function createLimiter(maxPerMinute) {
  const hits = new Map();
  return function limited(key) {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < 60000);
    arr.push(now);
    hits.set(key, arr);
    if (hits.size > 5000) hits.clear();
    return arr.length > maxPerMinute;
  };
}

module.exports = { normalizeWhatsappUrl, cleanText, createLimiter, ALLOWED_HOSTS };
