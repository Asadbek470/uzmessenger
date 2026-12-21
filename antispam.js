// Антиспам Zumo. Тексты сообщений не сохраняются: в памяти только короткие хэши.
const crypto = require("crypto");
const DEF = { enabled: 1, detect: 1, autoReport: 1, restrict: 1,
  windowSec: 60, maxMessages: 30, maxRecipients: 15, maxSameText: 6 };
module.exports = function ({ app, dbRun, dbGet, dbAll, verifyAuth, verifySuperAdmin, rateLimit }) {
  let cfg = { ...DEF };
  const activity = new Map();
  const log = (admin, action, target) => dbRun(`INSERT INTO spam_log (admin, action, target, createdAt) VALUES (?,?,?,?)`, [admin, action, target, Date.now()]);
  const state = (u) => dbGet(`SELECT * FROM spam_state WHERE username=?`, [u]);

  async function init() {
    await dbRun(`CREATE TABLE IF NOT EXISTS spam_config (id INTEGER PRIMARY KEY, data TEXT)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS spam_state (username TEXT PRIMARY KEY, strikes INTEGER DEFAULT 0, until INTEGER DEFAULT 0, reason TEXT DEFAULT '', lastStrike INTEGER DEFAULT 0)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS spam_cases (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, createdAt INTEGER, stats TEXT, status TEXT DEFAULT 'open', appeal TEXT DEFAULT '')`);
    await dbRun(`CREATE TABLE IF NOT EXISTS spam_log (id INTEGER PRIMARY KEY AUTOINCREMENT, admin TEXT, action TEXT, target TEXT, createdAt INTEGER)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS spam_prefs (username TEXT PRIMARY KEY, blockSuspicious INTEGER DEFAULT 0)`);
    const row = await dbGet(`SELECT data FROM spam_config WHERE id=1`);
    if (row) cfg = { ...DEF, ...JSON.parse(row.data) };
  }

  // Возвращает текст отказа или "" если отправлять можно
  async function check(from, to, text, factor = 1) {
    if (!cfg.enabled || !to || to === from || to === "support") return "";
    const t = Date.now(), s = await state(from);
    if (cfg.restrict && s && s.until > t) return `Отправка ограничена ещё на ${Math.ceil((s.until - t) / 60000)} мин. Причина: ${s.reason}. Обжаловать: Настройки → Защита и антиспам.`;
    if (!to.startsWith("group:") && to !== "global") {
      const p = await dbGet(`SELECT blockSuspicious FROM spam_prefs WHERE username=?`, [to]);
      if (p && p.blockSuspicious && s && s.strikes > 0 && !(await dbGet(`SELECT 1 AS x FROM messages WHERE chatType='private' AND sender=? AND receiver=? LIMIT 1`, [to, from]))) return "Получатель не принимает сообщения от аккаунтов под проверкой.";
    }
    if (!cfg.detect) return "";
    const list = (activity.get(from) || []).filter((m) => t - m.t < cfg.windowSec * 1000);
    const plain = String(text || "").trim().toLowerCase().replace(/[\d\s\p{P}]+/gu, " ");
    // зашифрованный текст (E2E) каждый раз разный — для него работают только лимиты скорости и получателей
    const hash = plain.length > 12 ? crypto.createHash("sha1").update(plain).digest("hex") : "";
    list.push({ t, to, hash });
    activity.set(from, list);
    const stats = { messages: list.length, recipients: new Set(list.map((m) => m.to)).size,
      sameText: hash ? new Set(list.filter((m) => m.hash === hash).map((m) => m.to)).size : 0 };
    const reason = stats.recipients > cfg.maxRecipients * factor ? "слишком много разных получателей"
      : stats.sameText > cfg.maxSameText ? "одинаковый текст в разные чаты"
      : stats.messages > cfg.maxMessages * factor ? "слишком частая отправка" : "";
    if (!reason) return "";
    activity.delete(from);
    const strikes = (s && t - s.lastStrike < 86400000 ? s.strikes : 0) + 1;
    const minutes = [1, 10, 60][Math.min(strikes, 3) - 1];
    await dbRun(`INSERT OR REPLACE INTO spam_state (username, strikes, until, reason, lastStrike) VALUES (?,?,?,?,?)`, [from, strikes, cfg.restrict ? t + minutes * 60000 : 0, reason, t]);
    // обращение — при массовости или повторе, и только одно открытое на аккаунт
    if (cfg.autoReport && (strikes > 1 || reason !== "слишком частая отправка") && !(await dbGet(`SELECT id FROM spam_cases WHERE username=? AND status='open'`, [from])))
      await dbRun(`INSERT INTO spam_cases (username, createdAt, stats) VALUES (?,?,?)`, [from, t, JSON.stringify({ ...stats, reason, strikes })]);
    return cfg.restrict ? `Отправка ограничена на ${minutes} мин: ${reason}. Обжаловать: Настройки → Защита и антиспам.` : "";
  }

  app.get("/api/antispam/me", verifyAuth, async (req, res) => {
    const u = req.user.username, s = await state(u), p = await dbGet(`SELECT blockSuspicious FROM spam_prefs WHERE username=?`, [u]);
    res.json({ ok: true, until: s ? s.until : 0, reason: s ? s.reason : "", blockSuspicious: !!(p && p.blockSuspicious) });
  });
  app.put("/api/antispam/me", verifyAuth, rateLimit(20, 60000), async (req, res) => {
    await dbRun(`INSERT OR REPLACE INTO spam_prefs (username, blockSuspicious) VALUES (?,?)`, [req.user.username, req.body.blockSuspicious ? 1 : 0]);
    res.json({ ok: true });
  });
  // не под /api/support, чтобы работало и при ограничении
  app.post("/api/antispam/appeal", verifyAuth, rateLimit(3, 3600000), async (req, res) => {
    const u = req.user.username, text = String(req.body.text || "").trim().slice(0, 500);
    if (!text || !(await state(u))) return res.status(400).json({ ok: false, error: "Нечего обжаловать" });
    const open = await dbGet(`SELECT id FROM spam_cases WHERE username=? AND status='open'`, [u]);
    if (open) await dbRun(`UPDATE spam_cases SET appeal=? WHERE id=?`, [text, open.id]);
    else await dbRun(`INSERT INTO spam_cases (username, createdAt, stats, appeal) VALUES (?,?,?,?)`, [u, Date.now(), "{}", text]);
    res.json({ ok: true });
  });
  app.get("/api/admin/antispam", verifySuperAdmin, async (req, res) => {
    res.json({ ok: true, config: cfg,
      cases: await dbAll(`SELECT * FROM spam_cases ORDER BY status='open' DESC, createdAt DESC LIMIT 100`),
      log: await dbAll(`SELECT * FROM spam_log ORDER BY id DESC LIMIT 50`) });
  });
  app.put("/api/admin/antispam/config", verifySuperAdmin, async (req, res) => {
    for (const k of Object.keys(DEF)) {
      const v = Number(req.body[k]);
      if (req.body[k] !== undefined && Number.isInteger(v)) cfg[k] = k.startsWith("max") || k === "windowSec" ? Math.min(3600, Math.max(3, v)) : v ? 1 : 0;
    }
    await dbRun(`INSERT OR REPLACE INTO spam_config (id, data) VALUES (1,?)`, [JSON.stringify(cfg)]);
    await log(req.admin.username || "admin", "config", JSON.stringify(cfg));
    res.json({ ok: true });
  });
  app.post("/api/admin/antispam/:id/:decision", verifySuperAdmin, async (req, res) => {
    const c = await dbGet(`SELECT * FROM spam_cases WHERE id=? AND status='open'`, [Number(req.params.id)]);
    const d = req.params.decision;
    if (!c || !["confirm", "reject"].includes(d)) return res.status(404).json({ ok: false });
    if (d === "reject") await dbRun(`DELETE FROM spam_state WHERE username=?`, [c.username]);
    else await dbRun(`INSERT OR REPLACE INTO spam_state (username, strikes, until, reason, lastStrike) VALUES (?,3,?,?,?)`, [c.username, Date.now() + 86400000, "нарушение подтверждено модератором", Date.now()]);
    await dbRun(`UPDATE spam_cases SET status=? WHERE id=?`, [d === "confirm" ? "confirmed" : "rejected", c.id]);
    await log(req.admin.username || "admin", d, c.username);
    res.json({ ok: true });
  });
  return { init, check };
};
