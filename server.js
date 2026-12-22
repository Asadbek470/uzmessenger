const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const { createClient } = require("@libsql/client");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
let webpush = null;
try {
  webpush = require("web-push");
} catch {
  console.warn(
    "[PUSH] The 'web-push' package isn't installed yet — run `npm install` " +
    "after pulling this update (it's now in package.json). Real push " +
    "notifications will be disabled until then; everything else still works."
  );
}

const app = express();
// За прокси (Render и т.п.) req.ip — это адрес прокси, общий для всех.
// Без этого все пользователи делят один лимит запросов и получают 429.
app.set("trust proxy", 1);
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;

// Юзернеймы ботов из конструктора (заполняется при старте и при создании бота)
const BOT_USERNAMES = new Set();
// Дополнительные юзернеймы: алиас → основной юзернейм аккаунта (кэш из таблицы user_aliases)
const ALIAS_MAP = new Map();
function resolveAlias(name) { return ALIAS_MAP.get(name) || name; }
// Все юзернеймы одного аккаунта: основной первым, затем дополнительные
function allUsernames(primary) {
  const out = [primary];
  for (const [a, o] of ALIAS_MAP) if (o === primary) out.push(a);
  return out;
}
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@example.com";

// Часовой пояс для дней рождения (в минутах от UTC). По умолчанию Ташкент (UTC+5).
const TZ_OFFSET_MINUTES = Number(process.env.TZ_OFFSET_MINUTES || 300);

let EFFECTIVE_JWT_SECRET = process.env.JWT_SECRET || "";
let VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
let VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";

async function sendPushToUser(username, payload) {
  if (!webpush) return;
  const subs = await dbAll(`SELECT * FROM push_subscriptions WHERE username=?`, [username]);
  for (const row of subs) {
    let sub;
    try { sub = JSON.parse(row.subscriptionJson); } catch { continue; }
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload));
    } catch (err) {
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        db.run(`DELETE FROM push_subscriptions WHERE endpoint=?`, [row.endpoint]);
      }
    }
  }
}
const APP_NAME = "Zumo";

// ---------------- GIFTS ----------------
const GIFT_SECRET_CODES = String(process.env.GIFT_SECRET_CODES || "777,666")
  .split(",").map(s => s.trim()).filter(Boolean);
const GIFT_EMOJIS = ["🎁", "🌟", "💎", "🔥", "❤️", "🏆", "👑", "✨", "🎉", "🌹"];

function isGiftDay() {
  return new Date().getDay() === 5; // Friday
}

// ---------------- ADMIN CREDENTIALS ----------------
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin2026";
if (!process.env.ADMIN_LOGIN || !process.env.ADMIN_PASSWORD) {
  console.warn(
    "[SECURITY WARNING] ADMIN_LOGIN/ADMIN_PASSWORD are not set — using the " +
    "built-in defaults (admin / admin2026). Set both in your environment " +
    "before deploying anywhere public."
  );
}

// Отдельный, очень длинный код для разблокировки чтения чужих переписок
// в админке. Даже вошедший в панель админ не может открыть чей-то чат,
// пока не введёт этот код — он не то же самое, что пароль от админки.
const ADMIN_MSG_UNLOCK_CODE = process.env.ADMIN_MSG_UNLOCK_CODE || "67411555361557";
if (!process.env.ADMIN_MSG_UNLOCK_CODE) {
  console.warn(
    "[SECURITY WARNING] ADMIN_MSG_UNLOCK_CODE is not set — using the " +
    "built-in default code for unlocking private message reading in the " +
    "admin panel. Set it in your environment before deploying anywhere public."
  );
}

function timingSafeStrEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// сжатие ответов: приложение загружается в разы быстрее
app.use(require("compression")());
app.use(express.json({ limit: "2mb" }));

// ================================================================
// ЛОГОТИП «OM» — рисуется прямо здесь, в коде.
// ================================================================
const zlib = require("zlib");

function pngCrc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = c ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const rowLen = size * 4 + 1;
  const raw = Buffer.alloc(rowLen * size);
  for (let y = 0; y < size; y++) {
    raw[y * rowLen] = 0;
    rgba.copy(raw, y * rowLen + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function isLetterPixel(x, y, S) {
  // Буква «Z»: верхняя перекладина, диагональ, нижняя перекладина
  const cy = 0.5 * S, hh = 0.19 * S, w = 0.045 * S;
  const x0 = 0.33 * S, x1 = 0.67 * S;
  const top = cy - hh, bot = cy + hh;
  if (segDist(x, y, x0, top, x1, top) <= w) return true;
  if (segDist(x, y, x1, top, x0, bot) <= w) return true;
  if (segDist(x, y, x0, bot, x1, bot) <= w) return true;
  return false;
}

function isInsideRoundedSquare(x, y, S, r) {
  const cx = Math.min(Math.max(x, r), S - r);
  const cy = Math.min(Math.max(y, r), S - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

const iconCache = new Map();

function buildIcon(S) {
  if (iconCache.has(S)) return iconCache.get(S);

  const px = Buffer.alloc(S * S * 4);
  const radius = S * 0.23;
  const AA = 3;
  const c1 = [78, 150, 255];   // синий, как у Telegram: чуть светлее сверху
  const c2 = [44, 116, 240];   // и чуть глубже снизу

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let inside = 0, letter = 0;
      for (let sy = 0; sy < AA; sy++) {
        for (let sx = 0; sx < AA; sx++) {
          const fx = x + (sx + 0.5) / AA, fy = y + (sy + 0.5) / AA;
          if (isInsideRoundedSquare(fx, fy, S, radius)) {
            inside++;
            if (isLetterPixel(fx, fy, S)) letter++;
          }
        }
      }
      const n = AA * AA;
      const alpha = inside / n;
      const white = letter / n / Math.max(alpha, 0.0001);
      const grad = (x + y) / (2 * (S - 1));
      const i = (y * S + x) * 4;
      for (let k = 0; k < 3; k++) {
        const bg = c1[k] * (1 - grad) + c2[k] * grad;
        px[i + k] = Math.round(bg * (1 - white) + 255 * white);
      }
      px[i + 3] = Math.round(alpha * 255);
    }
  }

  const out = encodePng(S, px);
  iconCache.set(S, out);
  return out;
}

function serveIcon(size) {
  return (req, res) => {
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=604800");
    res.send(buildIcon(size));
  };
}

// ---- для поисковых систем ----
// Индексируется только главная страница; сам мессенджер и админка закрыты от поиска.
function siteOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0];
  return `${proto}://${req.headers.host}`;
}
// ---- Android-приложение Zumo (собрано через PWABuilder) ----
// Этот файл подтверждает, что приложение com.onrender.uzmessenger.twa принадлежит этому сайту.
// Без него приложение показывает сверху адресную строку браузера. Отпечаток ключа — не секрет.
// Если приложение пересобрано с другим ключом — отпечаток можно задать в ANDROID_APP_FINGERPRINTS (через запятую).
const ANDROID_APP_PACKAGE = process.env.ANDROID_APP_PACKAGE || "com.onrender.uzmessenger.twa";
const ANDROID_APP_FINGERPRINTS = (process.env.ANDROID_APP_FINGERPRINTS ||
  "EE:C2:72:ED:E8:D3:F2:A1:F7:9B:D4:F5:5E:67:C4:15:D8:2B:D8:94:D7:DF:6D:9D:D3:6F:E5:A4:00:0C:18:72")
  .split(",").map((x) => x.trim()).filter(Boolean);
app.get("/.well-known/assetlinks.json", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json([{
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: ANDROID_APP_PACKAGE, sha256_cert_fingerprints: ANDROID_APP_FINGERPRINTS }
  }]);
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin.html\nDisallow: /chat.html\n\nSitemap: ${siteOrigin(req)}/sitemap.xml\n`
  );
});
app.get("/sitemap.xml", (req, res) => {
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `  <url><loc>${siteOrigin(req)}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>\n`
  );
});

app.get("/icon-192.png", serveIcon(192));
app.get("/icon-512.png", serveIcon(512));
app.get("/favicon.ico", serveIcon(64));

app.get("/manifest.json", (req, res) => {
  res.json({
    name: APP_NAME,
    short_name: "Zumo",
    start_url: "/chat.html",
    display: "standalone",
    background_color: "#0b132b",
    theme_color: "#0b132b",
    icons: [
      { src: "/icon-192.png?v=5", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png?v=5", sizes: "512x512", type: "image/png", purpose: "any" }
    ]
  });
});

app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, filePath) => {
    // HTML и JS — часто меняются, браузер не должен кэшировать их надолго,
    // иначе после деплоя люди продолжают видеть старую версию (старые
    // переводы, старый код) пока сами не сделают hard-refresh.
    if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "no-cache");
    }
  }
}));

// ---------------- CUSTOMIZATION HELPERS ----------------
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const WALLPAPER_PRESETS = ["default", "night", "ocean", "sunset", "forest", "aurora", "rose", "graphite", "lavender", "mint"];
function isValidWallpaper(v) {
  return typeof v === "string" && (WALLPAPER_PRESETS.includes(v) || /^\/media\/[a-z]+-[0-9a-f]{32}$/.test(v));
}
function cleanEmojiStatus(v) {
  const s = String(v || "").replace(/[<>&"'`\\]/g, "").trim();
  return Array.from(s).slice(0, 8).join("");
}

function pad2(n) { return String(n).padStart(2, "0"); }
function localToday() {
  const d = new Date(Date.now() + TZ_OFFSET_MINUTES * 60000);
  return { yyyy: d.getUTCFullYear(), mm: pad2(d.getUTCMonth() + 1), dd: pad2(d.getUTCDate()) };
}
function isBirthdayToday(bd) {
  if (!bd || !/^\d{4}-\d{2}-\d{2}$/.test(bd)) return false;
  const t = localToday();
  return bd.slice(5) === `${t.mm}-${t.dd}`;
}

// ---------------- UPLOAD SAFETY ----------------
const MIME_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac"
};

function normMime(m) {
  return String(m || "").toLowerCase().split(";")[0].trim();
}

function fileFilter(req, file, cb) {
  cb(null, true);
}

function decodeFileName(name) {
  let n = String(name || "");
  try { n = Buffer.from(n, "latin1").toString("utf8"); } catch {}
  n = n.replace(/[\\/\u0000-\u001f<>:"|?*]/g, "_").trim().slice(0, 150);
  return n || "file";
}

const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: { fileSize: 20 * 1024 * 1024, files: 1 }
});

async function saveUploadedFile(buffer, mimetype, keyPrefix, fileName = "") {
  const id = `${keyPrefix}-${crypto.randomBytes(16).toString("hex")}`;
  await dbRun(
    `INSERT INTO media_blobs (id, mimetype, data, createdAt, fileName) VALUES (?,?,?,?,?)`,
    [id, normMime(mimetype) || "application/octet-stream", buffer, now(), fileName]
  );
  return `/media/${id}`;
}

app.get("/media/:id", async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-z]+-[0-9a-f]{32}$/.test(id)) return res.status(404).end();

  try {
    const row = await dbGet(`SELECT mimetype, data, fileName FROM media_blobs WHERE id=?`, [id]);
    if (!row) return res.status(404).end();

    const mime = normMime(row.mimetype);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    if (MIME_EXT[mime]) {
      res.setHeader("Content-Type", mime);
    } else {
      const fname = row.fileName || "file";
      const asciiName = fname.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
      res.setHeader("Content-Security-Policy", "sandbox");
    }
    res.send(Buffer.from(row.data));
  } catch {
    res.status(500).end();
  }
});

// ================================================================
// DATABASE — Turso (libSQL)
// ================================================================
const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL || "";
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || "";

if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN) {
  console.error(
    "[FATAL] TURSO_DATABASE_URL and/or TURSO_AUTH_TOKEN are not set. " +
    "Create a free database at https://turso.tech and set both in Render " +
    "-> Environment. Without them, nothing can be saved anywhere."
  );
}

const turso = createClient({ url: TURSO_DATABASE_URL, authToken: TURSO_AUTH_TOKEN });

function toArgs(params) {
  return Array.isArray(params) ? params : [];
}

const db = {
  run(sql, params, callback) {
    if (typeof params === "function") { callback = params; params = []; }
    turso.execute({ sql, args: toArgs(params) })
      .then((result) => {
        if (callback) {
          const ctx = { lastID: Number(result.lastInsertRowid || 0), changes: result.rowsAffected || 0 };
          callback.call(ctx, null);
        }
      })
      .catch((err) => { if (callback) callback(err); else console.error("[DB] run error:", err.message); });
  },
  get(sql, params, callback) {
    if (typeof params === "function") { callback = params; params = []; }
    turso.execute({ sql, args: toArgs(params) })
      .then((result) => callback(null, result.rows[0]))
      .catch((err) => callback(err));
  },
  all(sql, params, callback) {
    if (typeof params === "function") { callback = params; params = []; }
    turso.execute({ sql, args: toArgs(params) })
      .then((result) => callback(null, result.rows))
      .catch((err) => callback(err));
  },
  serialize(fn) { fn(); }
};

const now = () => Date.now();
const dbAll = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, r) => e ? rej(e) : res(r || [])));
const dbGet = (sql, params = []) => new Promise((res, rej) => db.get(sql, params, (e, r) => e ? rej(e) : res(r || null)));
const dbRun = function (sql, params = []) {
  return new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res(this); }));
};

async function initSchema() {
  const addColumn = async (table, col, def) => { try { await dbRun(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); } catch {} };

  await dbRun(`
    CREATE TABLE IF NOT EXISTS app_secrets (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS media_blobs (
      id TEXT PRIMARY KEY,
      mimetype TEXT NOT NULL,
      data BLOB NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await addColumn("media_blobs", "fileName", "TEXT NOT NULL DEFAULT ''");

  await dbRun(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      passwordHash TEXT,
      displayName TEXT DEFAULT '',
      bio TEXT DEFAULT '',
      avatarUrl TEXT DEFAULT '',
      birthDate TEXT DEFAULT '',
      banned INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL DEFAULT 0
    )
  `);

  await addColumn("users", "banned", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "muted", "INTEGER NOT NULL DEFAULT 0");
  // мут и бан на срок: 0 — без срока (пока администратор сам не снимет)
  await addColumn("users", "bannedUntil", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "mutedUntil", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "banReason", "TEXT NOT NULL DEFAULT ''");
  await addColumn("users", "muteReason", "TEXT NOT NULL DEFAULT ''");

  // жалобы пользователей — их разбирает администрация
  await dbRun(`
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter TEXT NOT NULL,
      targetType TEXT NOT NULL,
      targetId TEXT NOT NULL,
      targetOwner TEXT NOT NULL DEFAULT '',
      parentId INTEGER NOT NULL DEFAULT 0,
      snapshot TEXT NOT NULL DEFAULT '',
      mediaUrl TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      createdAt INTEGER NOT NULL,
      resolvedAt INTEGER NOT NULL DEFAULT 0
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, createdAt)`);

  // рейтинг людей: каждый может поставить другому «плюс» или «минус»
  await dbRun(`
    CREATE TABLE IF NOT EXISTS user_ratings (
      rater TEXT NOT NULL,
      target TEXT NOT NULL,
      value INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (rater, target)
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_user_ratings_target ON user_ratings(target)`);

  // посты: картинка и текст под ней
  await dbRun(`
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      mediaUrl TEXT NOT NULL DEFAULT '',
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_posts_owner ON posts(owner, createdAt)`);
  await addColumn("posts", "repostOfId", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("posts", "repostOfOwner", "TEXT NOT NULL DEFAULT ''");
  await dbRun(`
    CREATE TABLE IF NOT EXISTS post_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      postId INTEGER NOT NULL,
      username TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_post_comments_post ON post_comments(postId)`);
  // реакции на посты: один человек — одна реакция (эмодзи)
  await dbRun(`
    CREATE TABLE IF NOT EXISTS post_reactions (
      postId INTEGER NOT NULL,
      username TEXT NOT NULL,
      emoji TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (postId, username)
    )
  `);
  await dbRun(`
    CREATE TABLE IF NOT EXISTS post_likes (
      postId INTEGER NOT NULL,
      username TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (postId, username)
    )
  `);
  // старые «лайки» постов становятся реакцией ❤️
  await dbRun(`INSERT OR IGNORE INTO post_reactions (postId, username, emoji, createdAt) SELECT postId, username, '❤️', createdAt FROM post_likes`);
  await dbRun(`DELETE FROM post_likes`);
  await addColumn("users", "verified", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "level", "INTEGER NOT NULL DEFAULT 0");
  await spam.init();
  await dbRun(`CREATE TABLE IF NOT EXISTS user_aliases (alias TEXT PRIMARY KEY, owner TEXT NOT NULL, createdAt INTEGER NOT NULL)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_aliases_owner ON user_aliases(owner)`);
  await dbRun(`CREATE TABLE IF NOT EXISTS alias_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, alias TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', createdAt INTEGER NOT NULL, decidedAt INTEGER NOT NULL DEFAULT 0)`);
  await dbRun(`UPDATE users SET level=1 WHERE verified=1 AND level=0`); // старые галочки → уровень 1
  await addColumn("users", "totpSecret", "TEXT NOT NULL DEFAULT ''");
  await addColumn("users", "totpEnabled", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "settings", "TEXT NOT NULL DEFAULT '{}'");
  await addColumn("users", "lastSeen", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "googleSub", "TEXT NOT NULL DEFAULT ''");
  await addColumn("users", "googleEmail", "TEXT NOT NULL DEFAULT ''");
  await addColumn("users", "tosAcceptedAt", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("users", "lastTosReminderAt", "INTEGER NOT NULL DEFAULT 0");

  // ---- Сквозное шифрование личных чатов ----
  // На сервере лежат только ОТКРЫТЫЕ ключи и (по желанию пользователя) резервная копия
  // закрытого ключа, зашифрованная паролем, которого сервер не знает.
  await addColumn("users", "e2eKeyId", "TEXT NOT NULL DEFAULT ''");
  await addColumn("users", "e2eBackup", "TEXT NOT NULL DEFAULT ''");
  await dbRun(`
    CREATE TABLE IF NOT EXISTS e2e_keys (
      username TEXT NOT NULL,
      keyId TEXT NOT NULL,
      publicKey TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (username, keyId)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chatType TEXT NOT NULL,
      sender TEXT NOT NULL,
      receiver TEXT NOT NULL,
      text TEXT DEFAULT '',
      mediaType TEXT DEFAULT 'text',
      mediaUrl TEXT DEFAULT '',
      createdAt INTEGER NOT NULL
    )
  `);
  await addColumn("messages", "fileName", "TEXT NOT NULL DEFAULT ''");
  await addColumn("messages", "fileSize", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("messages", "forwardedFrom", "TEXT NOT NULL DEFAULT ''");
  await addColumn("messages", "replyTo", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("messages", "edited", "INTEGER NOT NULL DEFAULT 0");
  // длительность голосового / кружочка в секундах (считает устройство при записи)
  await addColumn("messages", "duration", "INTEGER NOT NULL DEFAULT 0");
  // кружочек «на один просмотр»: после просмотра получателем файл удаляется с сервера
  await addColumn("messages", "viewOnce", "INTEGER NOT NULL DEFAULT 0");
  await addColumn("messages", "viewOnceOpened", "INTEGER NOT NULL DEFAULT 0");

  await dbRun(`
    CREATE TABLE IF NOT EXISTS message_reads (
      messageId INTEGER NOT NULL,
      reader TEXT NOT NULL,
      readAt INTEGER NOT NULL,
      PRIMARY KEY (messageId, reader)
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_reads_msg ON message_reads(messageId)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_reads_reader ON message_reads(reader)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS stories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      text TEXT DEFAULT '',
      mediaType TEXT DEFAULT 'text',
      mediaUrl TEXT DEFAULT '',
      createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL
    )
  `);
  // Репост чужой истории к себе — храним, у кого она была изначально
  await addColumn("stories", "repostOfId", "INTEGER");
  await addColumn("stories", "repostOfOwner", "TEXT DEFAULT ''");

  // Просмотры историй + реакции на них
  await dbRun(`
    CREATE TABLE IF NOT EXISTS story_views (
      storyId INTEGER NOT NULL,
      viewer TEXT NOT NULL,
      viewedAt INTEGER NOT NULL,
      reaction TEXT NOT NULL DEFAULT '',
      reactedAt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (storyId, viewer)
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_views_story ON story_views(storyId)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_views_viewer ON story_views(viewer)`);

  // Комментарии к историям
  await dbRun(`
    CREATE TABLE IF NOT EXISTS story_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      storyId INTEGER NOT NULL,
      username TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_comments_story ON story_comments(storyId)`);

  // Лайки / дизлайки историй (value: 1 — лайк, -1 — дизлайк)
  await dbRun(`
    CREATE TABLE IF NOT EXISTS story_likes (
      storyId INTEGER NOT NULL,
      username TEXT NOT NULL,
      value INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (storyId, username)
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_likes_story ON story_likes(storyId)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_stories_repost ON stories(repostOfId)`);

  // Сколько времени зритель смотрел историю — основа для подборки рекомендаций
  await addColumn("story_views", "watchMs", "INTEGER NOT NULL DEFAULT 0");

  // Продвижение истории в ленту рекомендаций по секретному коду
  await dbRun(`
    CREATE TABLE IF NOT EXISTS story_promos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      storyId INTEGER NOT NULL,
      owner TEXT NOT NULL,
      tier INTEGER NOT NULL DEFAULT 1,
      createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_promos_owner ON story_promos(owner, createdAt)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_story_promos_story ON story_promos(storyId)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      avatarUrl TEXT DEFAULT '',
      isChannel INTEGER NOT NULL DEFAULT 0,
      discoverable INTEGER NOT NULL DEFAULT 0,
      owner TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await addColumn("groups", "discoverable", "INTEGER NOT NULL DEFAULT 0");

  // Ссылки-приглашения в группы и каналы (у одной группы их может быть несколько)
  await dbRun(`
    CREATE TABLE IF NOT EXISTS group_invites (
      code TEXT PRIMARY KEY,
      groupId INTEGER NOT NULL,
      createdBy TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      maxUses INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0,
      expiresAt INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_group_invites_group ON group_invites(groupId)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS group_members (
      groupId INTEGER NOT NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joinedAt INTEGER NOT NULL,
      PRIMARY KEY (groupId, username)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS group_bans (
      groupId INTEGER NOT NULL,
      username TEXT NOT NULL,
      bannedBy TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (groupId, username)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      emoji TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_gifts_recipient ON gifts(recipient, createdAt)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS friends (
      owner TEXT NOT NULL,
      friend TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (owner, friend)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS blocked_users (
      owner TEXT NOT NULL,
      blocked TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (owner, blocked)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      jti TEXT,
      ip TEXT DEFAULT '',
      userAgent TEXT DEFAULT '',
      revoked INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL
    )
  `);
  await addColumn("sessions", "jti", "TEXT");
  await addColumn("sessions", "revoked", "INTEGER NOT NULL DEFAULT 0");
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions(username, createdAt)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_sessions_jti ON sessions(jti)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      subscriptionJson TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_push_username ON push_subscriptions(username)`);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS verification_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      orgName TEXT NOT NULL,
      role TEXT NOT NULL,
      proofUrl TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      createdAt INTEGER NOT NULL,
      decidedAt INTEGER
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS dm_exceptions (
      owner TEXT NOT NULL,
      allowed TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (owner, allowed)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS contact_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fromUser TEXT NOT NULL,
      toUser TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      createdAt INTEGER NOT NULL,
      decidedAt INTEGER
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS chat_wallpapers (
      owner TEXT NOT NULL,
      chat TEXT NOT NULL,
      value TEXT NOT NULL,
      setBy TEXT NOT NULL DEFAULT '',
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (owner, chat)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS birthday_log (
      username TEXT NOT NULL,
      year INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (username, year)
    )
  `);

  // Личные контакты — как в телефонной книге: свой ярлык (имя) на чужой
  // юзернейм, видимый только владельцу.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS contacts (
      owner TEXT NOT NULL,
      username TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (owner, username)
    )
  `);

  // Архив удалённых аккаунтов: при удалении (самим человеком или админом) все данные
  // сохраняются сюда, чтобы администрация могла восстановить аккаунт в любой момент.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS deleted_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      displayName TEXT NOT NULL DEFAULT '',
      googleEmail TEXT NOT NULL DEFAULT '',
      deletedAt INTEGER NOT NULL,
      deletedBy TEXT NOT NULL DEFAULT 'user',
      complete INTEGER NOT NULL DEFAULT 0,
      restoredAt INTEGER NOT NULL DEFAULT 0
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_deleted_accounts_username ON deleted_accounts(username)`);
  await dbRun(`
    CREATE TABLE IF NOT EXISTS deleted_account_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      archiveId INTEGER NOT NULL,
      tbl TEXT NOT NULL,
      chunk TEXT NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_deleted_account_data_archive ON deleted_account_data(archiveId)`);

  await dbRun(`CREATE INDEX IF NOT EXISTS idx_msg ON messages(chatType, sender, receiver, createdAt)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_st_exp ON stories(expiresAt)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_gm_user ON group_members(username)`);

  // ---- Быстрый контакт: приглашения людей «рядом» ----
  await dbRun(`
    CREATE TABLE IF NOT EXISTS quick_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fromUser TEXT NOT NULL,
      toUser TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      createdAt INTEGER NOT NULL,
      answeredAt INTEGER NOT NULL DEFAULT 0
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_qi_to ON quick_invites(toUser, status)`);

  // ---- Конструктор чат-ботов ----
  await dbRun(`
    CREATE TABLE IF NOT EXISTS bots (
      username TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      configJson TEXT NOT NULL DEFAULT '{}',
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    )
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner)`);
  await addColumn("bots", "tokenHash", "TEXT NOT NULL DEFAULT ''");
  await addColumn("bots", "mode", "TEXT NOT NULL DEFAULT 'builder'");
  // очередь входящих сообщений для HTTP API бота (getUpdates)
  await dbRun(`CREATE TABLE IF NOT EXISTS bot_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, payload TEXT NOT NULL, createdAt INTEGER NOT NULL)`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_bot_updates_bot ON bot_updates(bot, id)`);
  // системный аккаунт BotFather: обычный пользователь без DM-gate, писать ему можно сразу
  await dbRun(`INSERT OR IGNORE INTO users (username, passwordHash, displayName, bio, createdAt, verified, level) VALUES ('botfather','!bot-account-no-login','BotFather','Создание и управление ботами',?,0,0)`, [now()]);
  await dbRun(`
    CREATE TABLE IF NOT EXISTS bot_sessions (
      bot TEXT NOT NULL,
      user TEXT NOT NULL,
      ruleId TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0,
      answersJson TEXT NOT NULL DEFAULT '[]',
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (bot, user)
    )
  `);
  // кнопки быстрых ответов под сообщением бота (JSON-список)
  await addColumn("messages", "botButtons", "TEXT NOT NULL DEFAULT ''");
  try {
    const botRows = await dbAll(`SELECT username FROM bots`);
    botRows.forEach(b => BOT_USERNAMES.add(b.username));
    BOT_USERNAMES.add("botfather");
    const aliasRows = await dbAll(`SELECT alias, owner FROM user_aliases`);
    aliasRows.forEach(a => ALIAS_MAP.set(a.alias, a.owner));
  } catch {}
}

const schemaReady = initSchema()
  .then(() => console.log("[DB] Turso schema ready"))
  .catch((e) => console.error("[DB] Schema initialization failed:", e.message));

async function getOrCreateSecret(key, generator) {
  const row = await dbGet(`SELECT value FROM app_secrets WHERE key=?`, [key]);
  if (row && row.value) return row.value;

  const value = generator();
  await dbRun(`INSERT INTO app_secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`, [key, value]);
  const confirmed = await dbGet(`SELECT value FROM app_secrets WHERE key=?`, [key]);
  return confirmed ? confirmed.value : value;
}

const secretsReady = schemaReady.then(async () => {
  if (!EFFECTIVE_JWT_SECRET) {
    EFFECTIVE_JWT_SECRET = await getOrCreateSecret("jwt_secret", () => crypto.randomBytes(48).toString("hex"));
  }

  if (webpush && (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY)) {
    const stored = await getOrCreateSecret("vapid_keys", () => JSON.stringify(webpush.generateVAPIDKeys()));
    try {
      const parsed = JSON.parse(stored);
      VAPID_PUBLIC_KEY = parsed.publicKey;
      VAPID_PRIVATE_KEY = parsed.privateKey;
    } catch (e) {
      console.warn("[PUSH] Could not parse stored VAPID keys, push disabled:", e.message);
    }
  }
  if (webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  }
}).catch((e) => console.error("[SECRETS] Failed to load/create secrets:", e.message));


function parseSettings(u) {
  try { return JSON.parse((u && u.settings) || "{}"); } catch { return {}; }
}

function safeUser(u) {
  return {
    username: u.username,
    displayName: u.displayName || u.username,
    bio: u.bio || "",
    avatarUrl: u.avatarUrl || "",
    birthDate: u.birthDate || "",
    verified: userLevel(u) >= 1,
    level: userLevel(u),
    levelName: LEVELS[userLevel(u)].name,
    ...activityOf(u.username),
    usernames: allUsernames(u.username),
    totpEnabled: !!u.totpEnabled,
    googleLinked: !!u.googleSub,
    tosAcceptedAt: u.tosAcceptedAt || 0,
    muted: !!u.muted,
    mutedUntil: u.muted ? (u.mutedUntil || 0) : 0,
    muteReason: u.muted ? (u.muteReason || "") : "",
    settings: parseSettings(u)
  };
}

// ---------------- МУТ И БАН ----------------
// Мут: человек всё видит, но ничего не может писать и делать (кроме обращения в поддержку).
// Бан: аккаунт не работает совсем. И то и другое — на срок или без срока (until = 0).
function applySanctionExpiry(user) {
  if (!user) return user;
  const t = now();
  if (user.banned && user.bannedUntil > 0 && user.bannedUntil <= t) {
    user.banned = 0; user.bannedUntil = 0;
    db.run(`UPDATE users SET banned=0, bannedUntil=0, banReason='' WHERE username=?`, [user.username]);
  }
  if (user.muted && user.mutedUntil > 0 && user.mutedUntil <= t) {
    user.muted = 0; user.mutedUntil = 0;
    db.run(`UPDATE users SET muted=0, mutedUntil=0, muteReason='' WHERE username=?`, [user.username]);
  }
  return user;
}
function untilText(ts) {
  if (!ts) return "бессрочно";
  const d = new Date(ts + TZ_OFFSET_MS_FOR_TEXT);
  const p = (n) => String(n).padStart(2, "0");
  return `до ${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
const TZ_OFFSET_MS_FOR_TEXT = (Number(process.env.TZ_OFFSET_MINUTES) || 300) * 60 * 1000;
function banMessage(user) {
  return `Аккаунт заблокирован ${untilText(user.bannedUntil)}` + (user.banReason ? `. Причина: ${user.banReason}` : "");
}
function muteMessage(user) {
  return `Аккаунт в режиме «только чтение» ${untilText(user.mutedUntil)}` + (user.muteReason ? `. Причина: ${user.muteReason}` : "") + ". Можно написать в поддержку.";
}
// что замьюченному всё-таки можно: выйти, отметить просмотр, получить ключи для чтения, уведомления
const MUTE_ALLOWED = [
  /^\/api\/auth\//, /^\/api\/2fa\//, /^\/api\/push\//, /^\/api\/e2e\//, /^\/api\/me\/accept-terms$/, /^\/api\/me\/sessions\//,
  /^\/api\/stories\/\d+\/(view|watch)$/, /^\/api\/messages\/\d+\/view-once$/
];
// снятие истёкших мутов и банов — раз в минуту, чтобы люди снова появлялись в поиске
setInterval(() => {
  const t = now();
  db.run(`UPDATE users SET banned=0, bannedUntil=0, banReason='' WHERE banned=1 AND bannedUntil>0 AND bannedUntil<=?`, [t], () => {});
  db.run(`UPDATE users SET muted=0, mutedUntil=0, muteReason='' WHERE muted=1 AND mutedUntil>0 AND mutedUntil<=?`, [t], () => {});
}, 60 * 1000);

const SUPPORT_CARD = {
  username: "support",
  displayName: "Поддержка Zumo",
  avatarUrl: "/icon-192.png?v=5",
  verified: true,
  level: 4,
  emojiStatus: "",
  birthdayToday: false
};

function userCardFromRow(u) {
  const s = parseSettings(u);
  return {
    username: u.username,
    displayName: u.displayName || u.username,
    avatarUrl: u.avatarUrl || "",
    verified: userLevel(u) >= 1,
    level: userLevel(u),
    levelName: LEVELS[userLevel(u)].name,
    ...activityOf(u.username),
    usernames: allUsernames(u.username),
    isBot: BOT_USERNAMES.has(u.username),
    emojiStatus: cleanEmojiStatus(s.emojiStatus || ""),
    birthdayToday: isBirthdayToday(u.birthDate),
    headerTop: HEX_COLOR.test(s.headerTop || "") ? s.headerTop : "",
    headerBottom: HEX_COLOR.test(s.headerBottom || "") ? s.headerBottom : "",
    headerPattern: cleanEmojiStatus(s.headerPattern || "")
  };
}

async function getUserCards(usernames) {
  const uniq = [...new Set((usernames || []).filter(Boolean))];
  const out = {};
  if (uniq.includes("support")) out.support = SUPPORT_CARD;
  const rest = uniq.filter(u => u !== "support");
  if (rest.length) {
    const rows = await dbAll(
      `SELECT username, displayName, avatarUrl, verified, level, settings, birthDate FROM users WHERE username IN (${rest.map(() => "?").join(",")})`,
      rest
    );
    rows.forEach(r => { out[r.username] = userCardFromRow(r); });
  }
  return out;
}

async function getUserCard(username) {
  const map = await getUserCards([username]);
  return map[username] || { username, displayName: username, avatarUrl: "", verified: false, emojiStatus: "", birthdayToday: false };
}

// Зашифрованный текст (сквозное шифрование) — сервер не может его прочитать
function isE2EText(text) { return typeof text === "string" && text.startsWith("e2e:1:"); }
// Обычный текст — до 2000 символов; шифртекст длиннее исходного, ему даём запас
function cleanMsgText(raw) {
  const text = String(raw || "").trim();
  return isE2EText(text) ? text.slice(0, 12000) : text.slice(0, 2000);
}

function previewText(m) {
  if (m.mediaType === "gift") return "🎁 Подарок";
  if (m.mediaType === "round") return "⭕ Видеосообщение";
  if (m.mediaType === "list") return "📋 Список";
  if (m.mediaType === "location") return "📍 Геолокация";
  if (m.mediaType === "file") return "📎 " + (m.fileName || "Файл");
  if (m.mediaType === "image") return "🖼 Фото";
  if (m.mediaType === "video") return "🎬 Видео";
  if (m.mediaType === "audio") return "🎤 Голосовое";
  if (isE2EText(m.text)) return "🔒 Новое сообщение";
  return m.text || "";
}

function signToken(username, extra = {}) {
  return jwt.sign({ username, ...extra }, EFFECTIVE_JWT_SECRET, { expiresIn: "365d" });
}

function verifyAuth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return res.status(401).json({ ok: false, error: "Нет токена" });

  try {
    const decoded = jwt.verify(token, EFFECTIVE_JWT_SECRET);
    if (decoded.purpose) return res.status(401).json({ ok: false, error: "Неверный токен" });

    const proceed = (user) => {
      if (!user) return res.status(401).json({ ok: false, error: "Пользователь не найден" });
      applySanctionExpiry(user);
      if (user.banned) return res.status(403).json({ ok: false, banned: true, until: user.bannedUntil || 0, reason: user.banReason || "", error: banMessage(user) });
      if (user.muted && req.method !== "GET") {
        const p = (req.baseUrl || "") + (req.path || "");
        if (!MUTE_ALLOWED.some((re) => re.test(p))) {
          return res.status(403).json({ ok: false, muted: true, until: user.mutedUntil || 0, reason: user.muteReason || "", error: muteMessage(user) });
        }
      }
      req.user = user;
      req.sessionJti = decoded.jti || null;
      next();
    };

    if (decoded.jti) {
      db.get(`SELECT revoked FROM sessions WHERE jti=?`, [decoded.jti], (e1, sessRow) => {
        if (sessRow && sessRow.revoked) return res.status(401).json({ ok: false, error: "Эта сессия была завершена, войди заново" });
        db.get(`SELECT * FROM users WHERE username=?`, [decoded.username], (e2, user) => proceed(user));
      });
    } else {
      db.get(`SELECT * FROM users WHERE username=?`, [decoded.username], (e2, user) => proceed(user));
    }
  } catch {
    return res.status(401).json({ ok: false, error: "Неверный токен" });
  }
}

function verifySuperAdmin(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return res.status(401).json({ ok: false, error: "Нет токена админа" });

  try {
    const decoded = jwt.verify(token, EFFECTIVE_JWT_SECRET);
    if (decoded.role !== "superadmin") return res.status(403).json({ ok: false, error: "Доступ только для админов" });
    req.admin = decoded;
    next();
  } catch {
    return res.status(401).json({ ok: false, error: "Сессия админа истекла, войди заново" });
  }
}

// Доп. защита: чтение реального текста переписок (личка/группа/общий чат)
// требует, чтобы токен админа был ещё и «разблокирован» отдельным длинным
// кодом через /api/admin/unlock-messages. Обычного входа в админку мало.
function requireMsgUnlock(req, res, next) {
  if (!req.admin || req.admin.msgUnlock !== true) {
    return res.status(403).json({
      ok: false,
      error: "Нужен код разблокировки переписок",
      needUnlock: true
    });
  }
  next();
}

function resolveChatType(receiver) {
  if (receiver.startsWith("group:")) return "group";
  if (receiver === "global") return "global";
  if (receiver === "support") return "support";
  return "private";
}

function guessMediaType(mime) {
  const m = normMime(mime);
  if (!MIME_EXT[m]) return "file";
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  return "file";
}

function cleanupStories() {
  db.run(`DELETE FROM stories WHERE expiresAt <= ?`, [now()]);
  // подчищаем просмотры/реакции/комментарии историй, которых уже нет (истекли/удалены)
  db.run(`DELETE FROM story_views WHERE storyId NOT IN (SELECT id FROM stories)`);
  db.run(`DELETE FROM story_comments WHERE storyId NOT IN (SELECT id FROM stories)`);
  db.run(`DELETE FROM story_likes WHERE storyId NOT IN (SELECT id FROM stories)`);
}

// ---- Продвижение историй по секретному коду ----
// Обычные коды (777 / 666) — 2 продвижения в неделю, VIP-код (999) — 5 в неделю.
const STORY_PROMO_CODES = String(process.env.STORY_PROMO_CODES || "777,666").split(",").map(x => x.trim()).filter(Boolean);
const STORY_PROMO_VIP_CODES = String(process.env.STORY_PROMO_VIP_CODES || "999").split(",").map(x => x.trim()).filter(Boolean);
const STORY_PROMO_LIMIT = 2;
const STORY_PROMO_VIP_LIMIT = 5;
const STORY_PROMO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STORY_PROMO_DURATION_MS = 3 * 24 * 60 * 60 * 1000; // история держится в рекомендациях 3 дня

async function storyPromoUsed(username) {
  const row = await dbGet(`SELECT COUNT(*) AS c FROM story_promos WHERE owner=? AND createdAt > ?`, [username, now() - STORY_PROMO_WINDOW_MS]);
  return Number((row && row.c) || 0);
}

// Истории, которые viewer вправе видеть (с учётом приватности авторов)
async function fetchVisibleStories(me) {
  const rows = await dbAll(
    `
    SELECT s.*, u.displayName, u.avatarUrl, u.verified, u.level, u.settings AS ownerSettings,
           COALESCE(sv.reaction, '') AS myReaction,
           COALESCE((SELECT value FROM story_likes ml WHERE ml.storyId=s.id AND ml.username=?), 0) AS myLike,
           ${STORY_COUNTS_SQL}
    FROM stories s
    LEFT JOIN users u ON u.username=s.owner
    LEFT JOIN story_views sv ON sv.storyId=s.id AND sv.viewer=?
    WHERE s.expiresAt > ? AND u.banned=0
    ORDER BY s.createdAt DESC
    LIMIT 200
    `,
    [me, me, now()]
  );

  const visible = [];
  const allowedCache = new Map();
  for (const row of rows) {
    if (!allowedCache.has(row.owner)) {
      const ownerLike = { username: row.owner, settings: row.ownerSettings };
      allowedCache.set(row.owner, await isAllowedByPrivacy(ownerLike, me, "storyPrivacy"));
    }
    if (allowedCache.get(row.owner)) {
      delete row.ownerSettings;
      visible.push(row);
    }
  }
  return visible;
}

// Счётчики истории — одинаковые для ленты, профиля и «моих историй»
const STORY_COUNTS_SQL = `
           (SELECT COUNT(*) FROM story_views v WHERE v.storyId=s.id) AS viewCount,
           (SELECT COUNT(*) FROM story_views v WHERE v.storyId=s.id AND v.reaction<>'') AS reactionCount,
           (SELECT COUNT(*) FROM story_likes l WHERE l.storyId=s.id AND l.value=1) AS likeCount,
           (SELECT COUNT(*) FROM story_likes l WHERE l.storyId=s.id AND l.value=-1) AS dislikeCount,
           (SELECT COUNT(*) FROM story_comments sc WHERE sc.storyId=s.id) AS commentCount,
           (SELECT COUNT(*) FROM stories r WHERE r.repostOfId=s.id) AS repostCount`;
setInterval(cleanupStories, 60 * 1000);

// ---------------- SIMPLE RATE LIMITER ----------------
const rateBuckets = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    // Считаем по пользователю, если он вошёл, иначе по IP — чтобы один человек не ломал всем остальным
    const who = req.user && req.user.username ? "u:" + req.user.username : "ip:" + req.ip;
    const key = who + ":" + req.path;
    const bucket = rateBuckets.get(key) || { count: 0, resetAt: now() + windowMs };
    if (now() > bucket.resetAt) {
      bucket.count = 0;
      bucket.resetAt = now() + windowMs;
    }
    bucket.count++;
    rateBuckets.set(key, bucket);
    if (bucket.count > max) {
      return res.status(429).json({ ok: false, error: "Слишком много попыток, попробуй позже" });
    }
    next();
  };
}
setInterval(() => {
  const t = now();
  for (const [k, v] of rateBuckets) if (t > v.resetAt) rateBuckets.delete(k);
}, 5 * 60 * 1000);

// ================================================================
// TOTP (RFC 6238)
// ================================================================
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = "";
  for (const byte of buf) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i + 5 <= bits.length || i < bits.length; i += 5) {
    const chunk = bits.substr(i, 5).padEnd(5, "0");
    out += BASE32_ALPHABET[parseInt(chunk, 2)];
  }
  return out;
}

function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.substr(i, 8), 2));
  return Buffer.from(bytes);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function totpAt(secretBase32, timeStepCounter) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(timeStepCounter));
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(code % 1_000_000).padStart(6, "0");
}

function verifyTotp(secretBase32, code, window = 1) {
  const cleanCode = String(code || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const counter = Math.floor(now() / 1000 / 30);
  for (let w = -window; w <= window; w++) {
    if (totpAt(secretBase32, counter + w) === cleanCode) return true;
  }
  return false;
}

function otpauthUrl(username, secret) {
  const label = encodeURIComponent(`${APP_NAME}:${username}`);
  const issuer = encodeURIComponent(APP_NAME);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&digits=6&period=30`;
}

// ---------------- AUTH ----------------
const RESERVED_USERNAMES = ["global", "support", "admin", "one", "onemessenger", "uz", "uzmessenger", "zumo", "zumomessenger", "botfather"];

app.post("/api/auth/register", rateLimit(10, 60 * 1000), async (req, res) => {
  const usernameRaw = String(req.body.username || "").trim().replace(/^@+/, "").toLowerCase();
  const password = String(req.body.password || "").trim();

  if (!/^[a-z0-9_]{4,20}$/.test(usernameRaw)) {
    return res.status(400).json({ ok: false, error: "Юзернейм 4-20: a-z 0-9 _" });
  }
  if (RESERVED_USERNAMES.includes(usernameRaw)) {
    return res.status(400).json({ ok: false, error: "Этот юзернейм зарезервирован системой" });
  }
  if (usernameRaw.endsWith("_bot")) {
    return res.status(400).json({ ok: false, error: "Юзернеймы на _bot — только для ботов из конструктора" });
  }
  if (password.length < 4) return res.status(400).json({ ok: false, error: "Пароль минимум 4 символа" });
  if (req.body.acceptedTerms !== true) {
    return res.status(400).json({ ok: false, error: "Нужно принять Условия использования и Политику конфиденциальности" });
  }

  if (await isUsernameReserved(usernameRaw)) {
    return res.status(400).json({ ok: false, error: "Юзернейм занят" });
  }

  const hash = await bcrypt.hash(password, 10);
  const acceptedAt = now();

  db.run(
    `INSERT INTO users (username, passwordHash, displayName, createdAt, tosAcceptedAt) VALUES (?,?,?,?,?)`,
    [usernameRaw, hash, usernameRaw, now(), acceptedAt],
    function (err) {
      if (err) return res.status(400).json({ ok: false, error: "Юзернейм занят" });

      db.get(`SELECT * FROM users WHERE username=?`, [usernameRaw], async (e2, user) => {
        const jti = await recordSession(req, usernameRaw);
        res.json({ ok: true, token: signToken(usernameRaw, { jti }), user: safeUser(user) });
      });
    }
  );
});

async function recordSession(req, username) {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  const userAgent = String(req.headers["user-agent"] || "").slice(0, 300);
  const jti = crypto.randomUUID();
  await dbRun(`INSERT INTO sessions (username, jti, ip, userAgent, createdAt) VALUES (?,?,?,?,?)`, [username, jti, ip, userAgent, now()]).catch(() => {});
  return jti;
}

app.post("/api/auth/login", rateLimit(10, 60 * 1000), (req, res) => {
  const usernameRaw = resolveAlias(String(req.body.identifier || req.body.username || "").trim().replace(/^@+/, "").toLowerCase());
  const password = String(req.body.password || "").trim();

  db.get(`SELECT * FROM users WHERE username=?`, [usernameRaw], async (err, user) => {
    if (!user) {
      if (await isUsernameReserved(usernameRaw)) {
        return res.status(403).json({ ok: false, error: "Этот аккаунт удалён. Чтобы восстановить его, обратись в администрацию." });
      }
      return res.status(400).json({ ok: false, error: "Пользователь не найден" });
    }
    applySanctionExpiry(user);
    if (user.banned) return res.status(403).json({ ok: false, error: banMessage(user) });

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) return res.status(400).json({ ok: false, error: "Неверный пароль" });

    if (user.totpEnabled) {
      const pendingToken = signToken(usernameRaw, { purpose: "2fa" });
      return res.json({ ok: true, need2FA: true, pendingToken });
    }

    const jti = await recordSession(req, usernameRaw);
    res.json({ ok: true, token: signToken(usernameRaw, { jti }), user: safeUser(user) });
  });
});

app.post("/api/auth/2fa-verify", rateLimit(15, 60 * 1000), (req, res) => {
  const pendingToken = String(req.body.pendingToken || "");
  const code = String(req.body.code || "");

  let decoded;
  try {
    decoded = jwt.verify(pendingToken, EFFECTIVE_JWT_SECRET);
  } catch {
    return res.status(401).json({ ok: false, error: "Сессия истекла, войди заново" });
  }
  if (decoded.purpose !== "2fa") return res.status(401).json({ ok: false, error: "Неверный токен" });

  db.get(`SELECT * FROM users WHERE username=?`, [decoded.username], async (err, user) => {
    if (!user || !user.totpEnabled) return res.status(400).json({ ok: false, error: "2FA не включена" });
    if (!verifyTotp(user.totpSecret, code)) return res.status(400).json({ ok: false, error: "Неверный код" });

    const jti = await recordSession(req, user.username);
    res.json({ ok: true, token: signToken(user.username, { jti }), user: safeUser(user) });
  });
});

// ---------------- 2FA MANAGEMENT ----------------
app.post("/api/2fa/setup", verifyAuth, (req, res) => {
  const secret = generateTotpSecret();
  db.run(`UPDATE users SET totpSecret=? WHERE username=?`, [secret, req.user.username], (err) => {
    if (err) return res.status(500).json({ ok: false, error: "Ошибка" });
    res.json({ ok: true, secret, otpauthUrl: otpauthUrl(req.user.username, secret) });
  });
});

app.post("/api/2fa/confirm", verifyAuth, (req, res) => {
  const code = String(req.body.code || "");
  if (!req.user.totpSecret) return res.status(400).json({ ok: false, error: "Сначала вызови /api/2fa/setup" });
  if (!verifyTotp(req.user.totpSecret, code)) return res.status(400).json({ ok: false, error: "Неверный код" });

  db.run(`UPDATE users SET totpEnabled=1 WHERE username=?`, [req.user.username], (err) => {
    if (err) return res.status(500).json({ ok: false, error: "Ошибка" });
    res.json({ ok: true });
  });
});

app.post("/api/2fa/disable", verifyAuth, async (req, res) => {
  // Google-аккаунтам пароль не нужен. Обычные аккаунты по-прежнему
  // должны подтвердить действие своим паролем.
  if (!req.user.googleSub) {
    const password = String(req.body.password || "");
    const ok = await bcrypt.compare(password, req.user.passwordHash);
    if (!ok) return res.status(400).json({ ok: false, error: "Неверный пароль" });
  }

  db.run(`UPDATE users SET totpEnabled=0, totpSecret='' WHERE username=?`, [req.user.username], (err) => {
    if (err) return res.status(500).json({ ok: false, error: "Ошибка" });
    res.json({ ok: true });
  });
});

// ---------------- PROFILE ----------------
app.get("/api/me", verifyAuth, (req, res) => res.json({ ok: true, profile: safeUser(req.user) }));

async function wipeUserData(u) {
  try { await bots.deleteBotsOf(u); } catch (e) { console.error("[BOTS] cleanup", e.message); }
  await dbRun(`DELETE FROM messages WHERE sender=? OR receiver=?`, [u, u]);
  await dbRun(`DELETE FROM story_views WHERE storyId IN (SELECT id FROM stories WHERE owner=?)`, [u]);
  await dbRun(`DELETE FROM story_views WHERE viewer=?`, [u]);
  await dbRun(`DELETE FROM story_comments WHERE storyId IN (SELECT id FROM stories WHERE owner=?)`, [u]);
  await dbRun(`DELETE FROM story_comments WHERE username=?`, [u]);
  await dbRun(`DELETE FROM story_likes WHERE storyId IN (SELECT id FROM stories WHERE owner=?)`, [u]);
  await dbRun(`DELETE FROM story_likes WHERE username=?`, [u]);
  await dbRun(`DELETE FROM story_promos WHERE owner=?`, [u]);
  await dbRun(`DELETE FROM post_reactions WHERE username=? OR postId IN (SELECT id FROM posts WHERE owner=?)`, [u, u]);
  await dbRun(`DELETE FROM post_comments WHERE username=? OR postId IN (SELECT id FROM posts WHERE owner=?)`, [u, u]);
  await dbRun(`DELETE FROM posts WHERE owner=?`, [u]);
  await dbRun(`DELETE FROM user_ratings WHERE rater=? OR target=?`, [u, u]);
  await dbRun(`DELETE FROM e2e_keys WHERE username=?`, [u]);
  await dbRun(`DELETE FROM stories WHERE owner=?`, [u]);
  await dbRun(`DELETE FROM group_members WHERE username=?`, [u]);
  await dbRun(`DELETE FROM friends WHERE owner=? OR friend=?`, [u, u]);
  await dbRun(`DELETE FROM dm_exceptions WHERE owner=? OR allowed=?`, [u, u]);
  await dbRun(`DELETE FROM contact_requests WHERE fromUser=? OR toUser=?`, [u, u]);
  await dbRun(`DELETE FROM chat_wallpapers WHERE owner=? OR chat=?`, [u, u]);
  await dbRun(`DELETE FROM message_reads WHERE reader=?`, [u]);
  await dbRun(`DELETE FROM blocked_users WHERE owner=? OR blocked=?`, [u, u]);
  await dbRun(`DELETE FROM contacts WHERE owner=? OR username=?`, [u, u]);
  await dbRun(`DELETE FROM users WHERE username=?`, [u]);
}

// ---------------- АРХИВ УДАЛЁННЫХ АККАУНТОВ (восстановление админом, без срока) ----------------
// Какие данные пользователя сохраняем перед удалением (то же, что стирает wipeUserData).
const ARCHIVE_SPECS = [
  ["users", "username=?"],
  ["messages", "sender=? OR receiver=?"],
  ["stories", "owner=?"],
  ["story_views", "storyId IN (SELECT id FROM stories WHERE owner=?) OR viewer=?"],
  ["story_comments", "storyId IN (SELECT id FROM stories WHERE owner=?) OR username=?"],
  ["story_likes", "storyId IN (SELECT id FROM stories WHERE owner=?) OR username=?"],
  ["story_promos", "owner=?"],
  ["posts", "owner=?"],
  ["post_reactions", "username=? OR postId IN (SELECT id FROM posts WHERE owner=?)"],
  ["post_comments", "username=? OR postId IN (SELECT id FROM posts WHERE owner=?)"],
  ["user_ratings", "rater=? OR target=?"],
  ["e2e_keys", "username=?"],
  ["group_members", "username=?"],
  ["friends", "owner=? OR friend=?"],
  ["dm_exceptions", "owner=? OR allowed=?"],
  ["contact_requests", "fromUser=? OR toUser=?"],
  ["chat_wallpapers", "owner=? OR chat=?"],
  ["message_reads", "reader=?"],
  ["blocked_users", "owner=? OR blocked=?"],
  ["contacts", "owner=? OR username=?"]
];

function plainRow(row) {
  const o = {};
  for (const k of Object.keys(row)) {
    if (/^\d+$/.test(k)) continue;
    const v = row[k];
    o[k] = typeof v === "bigint" ? Number(v) : v;
  }
  return o;
}

// Юзернейм удалённого (ещё не восстановленного) аккаунта занят навсегда —
// чтобы его не перехватил кто-то другой и аккаунт можно было вернуть.
// Имя занято, если это основной юзернейм, дополнительный, зарезервированный или удалённый аккаунт
async function isNameTaken(name) {
  if (RESERVED_USERNAMES.includes(name)) return true;
  if (await dbGet(`SELECT username FROM users WHERE username=?`, [name])) return true;
  if (ALIAS_MAP.has(name)) return true;
  return await isUsernameReserved(name);
}

async function isUsernameReserved(name) {
  const r = await dbGet(`SELECT id FROM deleted_accounts WHERE username=? AND complete=1 AND restoredAt=0 LIMIT 1`, [name]);
  return !!r;
}

async function archiveUserData(u, deletedBy) {
  const user = await dbGet(`SELECT * FROM users WHERE username=?`, [u]);
  if (!user) return null;
  const ins = await dbRun(
    `INSERT INTO deleted_accounts (username, displayName, googleEmail, deletedAt, deletedBy, complete, restoredAt) VALUES (?,?,?,?,?,0,0)`,
    [u, user.displayName || "", user.googleEmail || "", now(), deletedBy]
  );
  const archiveId = ins.lastID;
  try {
    for (const [tbl, where] of ARCHIVE_SPECS) {
      const n = (where.match(/\?/g) || []).length;
      const rows = (await dbAll(`SELECT * FROM ${tbl} WHERE ${where}`, Array(n).fill(u))).map(plainRow);
      let part = [], size = 0;
      const flush = async () => {
        if (!part.length) return;
        await dbRun(`INSERT INTO deleted_account_data (archiveId, tbl, chunk) VALUES (?,?,?)`, [archiveId, tbl, JSON.stringify(part)]);
        part = []; size = 0;
      };
      for (const r of rows) {
        const len = JSON.stringify(r).length;
        if (part.length && (size + len > 800000 || part.length >= 300)) await flush();
        part.push(r); size += len;
      }
      await flush();
    }
    await dbRun(`UPDATE deleted_accounts SET complete=1 WHERE id=?`, [archiveId]);
  } catch (e) {
    await dbRun(`DELETE FROM deleted_account_data WHERE archiveId=?`, [archiveId]).catch(() => {});
    await dbRun(`DELETE FROM deleted_accounts WHERE id=?`, [archiveId]).catch(() => {});
    throw e;
  }
  return archiveId;
}

// Сначала полностью сохраняем данные в архив, и только потом стираем.
// Если архив не записался — аккаунт НЕ удаляется.
async function deleteAccountWithArchive(u, deletedBy) {
  await archiveUserData(u, deletedBy);
  await wipeUserData(u);
}

// Возвращает данные из архива. opts: { newPassword, resetTwoFactor }
async function restoreDeletedAccount(archive, opts = {}) {
  const chunks = await dbAll(`SELECT tbl, chunk FROM deleted_account_data WHERE archiveId=? ORDER BY id ASC`, [archive.id]);
  const byTable = {};
  for (const c of chunks) (byTable[c.tbl] = byTable[c.tbl] || []).push(...JSON.parse(c.chunk));

  const userRow = (byTable.users || [])[0];
  if (!userRow) throw new Error("В архиве нет данных этого аккаунта");

  const warnings = [];
  const existing = await dbGet(`SELECT id FROM users WHERE username=?`, [archive.username]);
  if (existing && Number(existing.id) !== Number(userRow.id)) {
    throw new Error("Этот юзернейм уже занят другим аккаунтом, восстановить нельзя");
  }

  // Если с тех пор кто-то зарегистрировался через тот же Google — не создаём дубль входа
  if (userRow.googleSub) {
    const other = await dbGet(`SELECT username FROM users WHERE googleSub=? AND username!=?`, [userRow.googleSub, archive.username]);
    if (other) {
      userRow.googleSub = "";
      warnings.push(`Google уже привязан к @${other.username}, поэтому у восстановленного аккаунта вход через Google отвязан (вход по паролю работает)`);
    }
  }

  const colCache = {};
  const insertRows = async (tbl, rows) => {
    if (!colCache[tbl]) colCache[tbl] = (await dbAll(`PRAGMA table_info(${tbl})`)).map(c => c.name);
    const cols = colCache[tbl];
    for (const r of rows) {
      const keys = Object.keys(r).filter(k => cols.includes(k));
      if (!keys.length) continue;
      await dbRun(
        `INSERT OR IGNORE INTO ${tbl} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
        keys.map(k => r[k])
      );
    }
  };

  await insertRows("users", [userRow]);
  for (const [tbl] of ARCHIVE_SPECS) {
    if (tbl === "users") continue;
    if (byTable[tbl]) await insertRows(tbl, byTable[tbl]);
  }

  const u = archive.username;
  if (opts.newPassword) {
    const hash = await bcrypt.hash(opts.newPassword, 10);
    await dbRun(`UPDATE users SET passwordHash=? WHERE username=?`, [hash, u]);
  }
  if (opts.resetTwoFactor) {
    await dbRun(`UPDATE users SET totpEnabled=0, totpSecret='' WHERE username=?`, [u]);
  }
  // старые входы на устройствах закрываем — человек войдёт заново
  await dbRun(`UPDATE sessions SET revoked=1 WHERE username=?`, [u]).catch(() => {});

  await dbRun(`UPDATE deleted_accounts SET restoredAt=? WHERE id=?`, [now(), archive.id]);
  await dbRun(`DELETE FROM deleted_account_data WHERE archiveId=?`, [archive.id]);
  return warnings;
}

app.delete("/api/me", verifyAuth, async (req, res) => {
  // Для Google-аккаунта дополнительный пароль не требуется.
  // Для обычного аккаунта пароль остаётся обязательным.
  if (!req.user.googleSub) {
    const password = String(req.body.password || "");
    const ok = await bcrypt.compare(password, req.user.passwordHash);
    if (!ok) return res.status(400).json({ ok: false, error: "Неверный пароль" });
  }

  const u = req.user.username;
  try {
    await deleteAccountWithArchive(u, "user");
  } catch (e) {
    console.error("[DELETE ACCOUNT]", e.message);
    return res.status(500).json({ ok: false, error: "Не удалось удалить аккаунт, попробуй ещё раз" });
  }

  closeAllConnections(u);
  res.json({ ok: true });
});

app.put("/api/me", verifyAuth, (req, res) => {
  const displayName = String(req.body.displayName || "").trim().slice(0, 40);
  const bio = String(req.body.bio || "").trim().slice(0, 200);
  const birthDate = String(req.body.birthDate || "").trim().slice(0, 10);
  const avatarUrl = String(req.body.avatarUrl || "").trim().slice(0, 300);

  if (birthDate && !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
    return res.status(400).json({ ok: false, error: "Дата рождения в формате ГГГГ-ММ-ДД" });
  }

  db.run(
    `UPDATE users SET displayName=?, bio=?, birthDate=?, avatarUrl=? WHERE username=?`,
    [displayName, bio, birthDate, avatarUrl, req.user.username],
    (err) => {
      if (err) return res.status(500).json({ ok: false, error: "Ошибка обновления" });
      db.get(`SELECT * FROM users WHERE username=?`, [req.user.username], (e2, user) => {
        res.json({ ok: true, profile: safeUser(user) });
      });
    }
  );
});

// ---------------- СМЕНА ЮЗЕРНЕЙМА ----------------
app.post("/api/me/username", verifyAuth, rateLimit(3, 60 * 60 * 1000), async (req, res) => {
  const newUsername = String(req.body.username || "").trim().replace(/^@+/, "").toLowerCase();
  const password = String(req.body.password || "");

  if (!/^[a-z0-9_]{4,20}$/.test(newUsername)) {
    return res.status(400).json({ ok: false, error: "Юзернейм: 4-20 символов, латиница/цифры/подчёркивание" });
  }
  if (RESERVED_USERNAMES.includes(newUsername)) {
    return res.status(400).json({ ok: false, error: "Этот юзернейм зарезервирован" });
  }
  if (newUsername.endsWith("_bot")) {
    return res.status(400).json({ ok: false, error: "Юзернеймы на _bot — только для ботов из конструктора" });
  }
  // Google-аккаунт уже подтверждён через Google, поэтому пароль аккаунта не требуется.
  // Для обычных аккаунтов старая проверка пароля остаётся без изменений.
  if (!req.user.googleSub) {
    const passOk = await bcrypt.compare(password, req.user.passwordHash);
    if (!passOk) return res.status(400).json({ ok: false, error: "Неверный пароль" });
  }

  const old = req.user.username;
  if (newUsername === old) return res.json({ ok: true, username: old });

  const taken = (await isNameTaken(newUsername)) ? { username: newUsername } : null;
  if (taken) return res.status(409).json({ ok: false, error: "Этот юзернейм уже занят" });

  try {
    await dbRun(`UPDATE users SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE messages SET sender=? WHERE sender=?`, [newUsername, old]);
    await dbRun(`UPDATE messages SET receiver=? WHERE receiver=?`, [newUsername, old]);
    await dbRun(`UPDATE messages SET forwardedFrom=? WHERE forwardedFrom=?`, [newUsername, old]);
    await dbRun(`UPDATE stories SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE story_views SET viewer=? WHERE viewer=?`, [newUsername, old]);
    await dbRun(`UPDATE story_comments SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE story_likes SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE story_promos SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE user_aliases SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE alias_requests SET username=? WHERE username=?`, [newUsername, old]);
    for (const [a, o] of ALIAS_MAP) if (o === old) ALIAS_MAP.set(a, newUsername);
    await dbRun(`UPDATE posts SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE posts SET repostOfOwner=? WHERE repostOfOwner=?`, [newUsername, old]);
    await dbRun(`UPDATE post_reactions SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE post_comments SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE user_ratings SET rater=? WHERE rater=?`, [newUsername, old]);
    await dbRun(`UPDATE user_ratings SET target=? WHERE target=?`, [newUsername, old]);
    await dbRun(`UPDATE reports SET targetOwner=? WHERE targetOwner=?`, [newUsername, old]);
    await dbRun(`UPDATE reports SET reporter=? WHERE reporter=?`, [newUsername, old]);
    await dbRun(`UPDATE stories SET repostOfOwner=? WHERE repostOfOwner=?`, [newUsername, old]);
    await dbRun(`UPDATE groups SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE group_members SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE group_bans SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE group_bans SET bannedBy=? WHERE bannedBy=?`, [newUsername, old]);
    await dbRun(`UPDATE gifts SET sender=? WHERE sender=?`, [newUsername, old]);
    await dbRun(`UPDATE gifts SET recipient=? WHERE recipient=?`, [newUsername, old]);
    await dbRun(`UPDATE friends SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE friends SET friend=? WHERE friend=?`, [newUsername, old]);
    await dbRun(`UPDATE blocked_users SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE blocked_users SET blocked=? WHERE blocked=?`, [newUsername, old]);
    await dbRun(`UPDATE sessions SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE push_subscriptions SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE verification_requests SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE dm_exceptions SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE dm_exceptions SET allowed=? WHERE allowed=?`, [newUsername, old]);
    await dbRun(`UPDATE contact_requests SET fromUser=? WHERE fromUser=?`, [newUsername, old]);
    await dbRun(`UPDATE contact_requests SET toUser=? WHERE toUser=?`, [newUsername, old]);
    await dbRun(`UPDATE chat_wallpapers SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE chat_wallpapers SET chat=? WHERE chat=?`, [newUsername, old]);
    await dbRun(`UPDATE birthday_log SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE message_reads SET reader=? WHERE reader=?`, [newUsername, old]);
    await dbRun(`UPDATE e2e_keys SET username=? WHERE username=?`, [newUsername, old]);
    await dbRun(`UPDATE contacts SET owner=? WHERE owner=?`, [newUsername, old]);
    await dbRun(`UPDATE contacts SET username=? WHERE username=?`, [newUsername, old]);
  } catch (e) {
    console.error("[USERNAME CHANGE]", e.message);
    return res.status(500).json({ ok: false, error: "Ошибка смены юзернейма" });
  }

  closeAllConnections(old);
  const user = await dbGet(`SELECT * FROM users WHERE username=?`, [newUsername]);
  const jti = await recordSession(req, newUsername);
  res.json({ ok: true, username: newUsername, token: signToken(newUsername, { jti }), profile: safeUser(user) });
});

// ---------------- GOOGLE OAUTH ----------------
app.get("/api/oauth/google-client-id", (req, res) => {
  res.json({ ok: true, clientId: process.env.GOOGLE_CLIENT_ID || "" });
});

// Проверяет id_token от Google и возвращает { sub, email, name, picture } или бросает ошибку с понятным текстом
async function verifyGoogleCredential(credential) {
  if (!credential) throw new Error("Нет токена Google");
  if (!process.env.GOOGLE_CLIENT_ID) throw new Error("Google-вход не настроен на сервере");

  let payload;
  try {
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    if (!r.ok) throw new Error("bad token");
    payload = await r.json();
  } catch {
    throw new Error("Не удалось проверить токен Google");
  }

  if (payload.aud !== process.env.GOOGLE_CLIENT_ID) throw new Error("Неверный клиент Google");
  if (payload.email_verified !== "true" && payload.email_verified !== true) {
    throw new Error("Email в Google не подтверждён");
  }

  const sub = String(payload.sub || "");
  const email = String(payload.email || "").toLowerCase();
  if (!sub || !email) throw new Error("Неполные данные Google");

  return { sub, email, name: String(payload.name || ""), picture: String(payload.picture || "") };
}

// ---------------- УСЛОВИЯ ИСПОЛЬЗОВАНИЯ / ПОЛИТИКА КОНФИДЕНЦИАЛЬНОСТИ ----------------
app.post("/api/me/accept-terms", verifyAuth, async (req, res) => {
  await dbRun(`UPDATE users SET tosAcceptedAt=?, lastTosReminderAt=0 WHERE username=?`, [now(), req.user.username]);
  res.json({ ok: true, tosAcceptedAt: now() });
});

// ---------------- ПРИВЯЗКА / ОТВЯЗКА GOOGLE К УЖЕ СУЩЕСТВУЮЩЕМУ АККАУНТУ ----------------
app.get("/api/me/google", verifyAuth, (req, res) => {
  res.json({ ok: true, linked: !!req.user.googleSub, email: req.user.googleEmail || "" });
});

app.post("/api/me/google", verifyAuth, rateLimit(15, 60 * 1000), async (req, res) => {
  let g;
  try {
    g = await verifyGoogleCredential(String(req.body.credential || ""));
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }

  const other = await dbGet(`SELECT username FROM users WHERE googleSub=? AND username!=?`, [g.sub, req.user.username]);
  if (other) return res.status(409).json({ ok: false, error: `Этот Google-аккаунт уже привязан к @${other.username}` });

  await dbRun(`UPDATE users SET googleSub=?, googleEmail=? WHERE username=?`, [g.sub, g.email, req.user.username]);
  res.json({ ok: true, email: g.email });
});

app.delete("/api/me/google", verifyAuth, async (req, res) => {
  await dbRun(`UPDATE users SET googleSub='', googleEmail='' WHERE username=?`, [req.user.username]);
  res.json({ ok: true });
});

app.post("/api/auth/google", rateLimit(15, 60 * 1000), async (req, res) => {
  let g;
  try {
    g = await verifyGoogleCredential(String(req.body.credential || ""));
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  const { sub, email } = g;
  const payload = { name: g.name, picture: g.picture };

  let user = await dbGet(`SELECT * FROM users WHERE googleSub=?`, [sub]);

  if (!user) {
    user = await dbGet(`SELECT * FROM users WHERE googleEmail=? AND googleSub=''`, [email]);
    if (user) await dbRun(`UPDATE users SET googleSub=? WHERE username=?`, [sub, user.username]);
  }

  if (!user) {
    if (req.body.acceptedTerms !== true) {
      return res.status(400).json({ ok: false, error: "Нужно принять Условия использования и Политику конфиденциальности" });
    }

    let base = email.split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 16) || "user";
    if (base.length < 4) base = (base + "user").slice(0, 16);
    let candidate = base, i = 0;
    while (
      RESERVED_USERNAMES.includes(candidate) ||
      (await isUsernameReserved(candidate)) ||
      (await dbGet(`SELECT username FROM users WHERE username=?`, [candidate]))
    ) {
      i++; candidate = (base.slice(0, 16 - String(i).length) + i);
    }
    const randomPass = crypto.randomBytes(24).toString("hex");
    const hash = await bcrypt.hash(randomPass, 10);
    const displayName = String(payload.name || candidate).trim().slice(0, 40);
    const avatarUrl = String(payload.picture || "").slice(0, 300);
    await dbRun(
      `INSERT INTO users (username, passwordHash, displayName, avatarUrl, googleSub, googleEmail, createdAt, tosAcceptedAt) VALUES (?,?,?,?,?,?,?,?)`,
      [candidate, hash, displayName, avatarUrl, sub, email, now(), now()]
    );
    user = await dbGet(`SELECT * FROM users WHERE username=?`, [candidate]);
  }

  applySanctionExpiry(user);
  if (user.banned) return res.status(403).json({ ok: false, error: banMessage(user) });

  const jti = await recordSession(req, user.username);
  res.json({ ok: true, token: signToken(user.username, { jti }), user: safeUser(user) });
});

app.put("/api/me/settings", verifyAuth, (req, res) => {
  const current = parseSettings(req.user);
  const incoming = req.body && typeof req.body === "object" ? req.body : {};
  const merged = { ...current };

  if (typeof incoming.theme === "string" && incoming.theme.length <= 40) merged.theme = incoming.theme;
  if (isValidWallpaper(incoming.wallpaper)) merged.wallpaper = incoming.wallpaper;
  if (typeof incoming.accent === "string" && HEX_COLOR.test(incoming.accent)) merged.accent = incoming.accent;
  if (["ru", "en", "uz"].includes(incoming.language)) merged.language = incoming.language;

  // шапка профиля — цвет градиента (верх/низ) и фоновый узор (эмодзи), видны всем, кто смотрит профиль
  if (typeof incoming.headerTop === "string") {
    if (incoming.headerTop === "") delete merged.headerTop;
    else if (HEX_COLOR.test(incoming.headerTop)) merged.headerTop = incoming.headerTop;
  }
  if (typeof incoming.headerBottom === "string") {
    if (incoming.headerBottom === "") delete merged.headerBottom;
    else if (HEX_COLOR.test(incoming.headerBottom)) merged.headerBottom = incoming.headerBottom;
  }
  if (typeof incoming.headerPattern === "string") {
    const hp = cleanEmojiStatus(incoming.headerPattern);
    if (hp) merged.headerPattern = hp; else delete merged.headerPattern;
  }

  delete merged.nameColor;
  delete merged.profileColor;

  if (typeof incoming.emojiStatus === "string") {
    const s = cleanEmojiStatus(incoming.emojiStatus);
    if (s) merged.emojiStatus = s; else delete merged.emojiStatus;
  }

  if (typeof incoming.dmGate === "boolean") merged.dmGate = incoming.dmGate;

  const privacyEnum = ["everyone", "friends", "nobody"];
  for (const k of [
    "storyPrivacy", "bioPrivacy", "lastSeenPrivacy",
    "birthdayPrivacy", "photoPrivacy", "forwardPrivacy", "callsPrivacy", "giftsPrivacy"
  ]) {
    if (privacyEnum.includes(incoming[k])) merged[k] = incoming[k];
  }

  db.run(`UPDATE users SET settings=? WHERE username=?`, [JSON.stringify(merged), req.user.username], (err) => {
    if (err) return res.status(500).json({ ok: false, error: "Ошибка сохранения настроек" });
    res.json({ ok: true, settings: merged });
  });
});

// ---------------- FRIENDS ----------------
app.get("/api/friends", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT u.username, u.displayName, u.avatarUrl, u.verified, u.level, u.settings, u.birthDate
     FROM friends f JOIN users u ON u.username=f.friend
     WHERE f.owner=? ORDER BY u.username ASC`,
    [req.user.username]
  );
  res.json({ ok: true, friends: rows.map(userCardFromRow) });
});

app.post("/api/friends", verifyAuth, async (req, res) => {
  const friend = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());
  if (friend === req.user.username) return res.status(400).json({ ok: false, error: "Нельзя добавить самого себя" });

  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [friend]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

  await dbRun(`INSERT OR IGNORE INTO friends (owner, friend, createdAt) VALUES (?,?,?)`, [req.user.username, friend, now()]);
  res.json({ ok: true });
});

app.delete("/api/friends/:username", verifyAuth, async (req, res) => {
  const friend = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  await dbRun(`DELETE FROM friends WHERE owner=? AND friend=?`, [req.user.username, friend]);
  res.json({ ok: true });
});

// ---------------- ЛИЧНЫЕ КОНТАКТЫ (свой ярлык на чужой юзернейм) ----------------
app.get("/api/contacts", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT c.username, c.name, c.note, c.createdAt, u.displayName, u.avatarUrl, u.verified, u.level, u.settings, u.birthDate
     FROM contacts c JOIN users u ON u.username=c.username
     WHERE c.owner=? ORDER BY c.name COLLATE NOCASE ASC, u.username ASC`,
    [req.user.username]
  );
  res.json({
    ok: true,
    contacts: rows.map(r => ({
      ...userCardFromRow(r),
      contactName: r.name || r.displayName || r.username,
      note: r.note || "",
      savedAt: r.createdAt
    }))
  });
});

app.post("/api/contacts", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());
  const name = String(req.body.name || "").trim().slice(0, 40);
  const note = String(req.body.note || "").trim().slice(0, 120);
  if (!u || u === req.user.username) return res.status(400).json({ ok: false, error: "Неверный юзернейм" });

  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

  await dbRun(
    `INSERT INTO contacts (owner, username, name, note, createdAt) VALUES (?,?,?,?,?)
     ON CONFLICT(owner, username) DO UPDATE SET name=excluded.name, note=excluded.note`,
    [req.user.username, u, name, note, now()]
  );
  res.json({ ok: true });
});

app.delete("/api/contacts/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  await dbRun(`DELETE FROM contacts WHERE owner=? AND username=?`, [req.user.username, u]);
  res.json({ ok: true });
});

// ---------------- ЧЁРНЫЙ СПИСОК ----------------
app.get("/api/me/blocked", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT u.username, u.displayName, u.avatarUrl, u.verified, u.level, u.settings, u.birthDate
     FROM blocked_users b JOIN users u ON u.username=b.blocked
     WHERE b.owner=? ORDER BY u.username ASC`,
    [req.user.username]
  );
  res.json({ ok: true, blocked: rows.map(userCardFromRow) });
});

app.post("/api/me/blocked", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());
  if (!u || u === req.user.username) return res.status(400).json({ ok: false, error: "Неверный юзернейм" });
  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  await dbRun(`INSERT OR IGNORE INTO blocked_users (owner, blocked, createdAt) VALUES (?,?,?)`, [req.user.username, u, now()]);
  await dbRun(`DELETE FROM friends WHERE owner=? AND friend=?`, [req.user.username, u]);
  await dbRun(`DELETE FROM friends WHERE owner=? AND friend=?`, [u, req.user.username]);
  res.json({ ok: true });
});

app.delete("/api/me/blocked/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  await dbRun(`DELETE FROM blocked_users WHERE owner=? AND blocked=?`, [req.user.username, u]);
  res.json({ ok: true });
});

async function isFriendOf(ownerUsername, viewerUsername) {
  if (ownerUsername === viewerUsername) return true;
  const row = await dbGet(`SELECT 1 FROM friends WHERE owner=? AND friend=?`, [ownerUsername, viewerUsername]);
  return !!row;
}

async function isAllowedByPrivacy(ownerUser, viewerUsername, settingKey) {
  if (ownerUser.username === viewerUsername) return true;
  const setting = parseSettings(ownerUser)[settingKey] || "everyone";
  if (setting === "everyone") return true;
  if (setting === "nobody") return false;
  return isFriendOf(ownerUser.username, viewerUsername);
}

async function visibleLastSeen(row, viewer) {
  if (!(await isAllowedByPrivacy(row, viewer, "lastSeenPrivacy"))) return { lastSeen: null, lastSeenHidden: true };
  return { lastSeen: Number(row.lastSeen || 0) || null, lastSeenHidden: false };
}

// ---------------- ЧЁРНЫЙ СПИСОК ----------------
async function isBlocked(a, b) {
  const row = await dbGet(
    `SELECT 1 FROM blocked_users WHERE (owner=? AND blocked=?) OR (owner=? AND blocked=?)`,
    [a, b, b, a]
  );
  return !!row;
}

async function canCallUser(ownerUsername, callerUsername) {
  if (ownerUsername === callerUsername) return true;
  if (await isBlocked(ownerUsername, callerUsername)) return false;
  const owner = await dbGet(`SELECT username, settings FROM users WHERE username=?`, [ownerUsername]);
  if (!owner) return false;
  return isAllowedByPrivacy(owner, callerUsername, "callsPrivacy");
}

// ---------------- УРОВНИ АККАУНТОВ ----------------
// Чем выше уровень, тем официальнее аккаунт и тем больше у него возможностей.
// Названия и лимиты — настраиваемые. Уровень 0 — обычный аккаунт.
const LEVELS = {
  0: { name: "Обычный",        maxUsernames: 1, maxBots: 5,   badge: "" },
  1: { name: "Подтверждённый", maxUsernames: 1, maxBots: 10,  badge: "verified" },
  2: { name: "Официальный",    maxUsernames: 2, maxBots: 25,  badge: "verified" },
  3: { name: "Партнёр",        maxUsernames: 3, maxBots: 50,  badge: "gold" },
  4: { name: "Главный",        maxUsernames: 5, maxBots: 100, badge: "gold" }
};
const MAX_LEVEL = 4;

// Уровень пользователя. Старые записи без level читаются по флагу verified.
function userLevel(u) {
  if (!u) return 0;
  const l = Number(u.level);
  if (Number.isFinite(l) && l > 0) return Math.min(MAX_LEVEL, Math.trunc(l));
  return u.verified ? 1 : 0;
}
function levelPerks(u) {
  return LEVELS[userLevel(u)];
}

// ---------- УРОВЕНЬ АКТИВНОСТИ: выдаётся автоматически по числу отправленных сообщений ----------
// Не зависит от «официального» уровня (галочка, боты, юзернеймы) — тот по-прежнему выдаёт администрация.
const ACT_LEVELS = [
  { min: 0,    name: "Новичок" },
  { min: 50,   name: "Активный" },
  { min: 300,  name: "Общительный" },
  { min: 1500, name: "Бывалый" },
  { min: 6000, name: "Легенда" }
];
const actCache = new Map(); // username -> { level, count }
function actLevelFromCount(n) {
  let lvl = 0;
  for (let i = 0; i < ACT_LEVELS.length; i++) if (n >= ACT_LEVELS[i].min) lvl = i;
  return lvl;
}
function activityOf(username) {
  const c = actCache.get(username);
  const level = c ? c.level : 0;
  return { actLevel: level, actName: ACT_LEVELS[level].name, actCount: c ? c.count : 0 };
}
async function refreshActivity() {
  try {
    const rows = await dbAll(`SELECT sender, COUNT(*) AS c FROM messages WHERE chatType IN ('private','group','global') GROUP BY sender`);
    for (const r of rows) actCache.set(r.sender, { level: actLevelFromCount(r.c), count: r.c });
  } catch (e) { console.error("[ACTIVITY]", e.message); }
}
setTimeout(refreshActivity, 8000);
setInterval(refreshActivity, 5 * 60 * 1000);

// ---------------- OFFICIAL ACCOUNT DM GATE ----------------
function dmGateOn(u) {
  return userLevel(u) >= 1 && parseSettings(u).dmGate !== false;
}

async function dmAllowed(target, sender) {
  if (!target || target.username === sender) return true;
  if (await isBlocked(target.username, sender)) return false;
  if (!dmGateOn(target)) return true;
  if (await dbGet(`SELECT 1 FROM dm_exceptions WHERE owner=? AND allowed=?`, [target.username, sender])) return true;
  const wrote = await dbGet(`SELECT 1 FROM messages WHERE chatType='private' AND sender=? AND receiver=? LIMIT 1`, [target.username, sender]);
  return !!wrote;
}

app.get("/api/me/dm-exceptions", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT u.username, u.displayName, u.avatarUrl, u.verified, u.level, u.settings, u.birthDate
     FROM dm_exceptions e JOIN users u ON u.username=e.allowed
     WHERE e.owner=? ORDER BY e.createdAt DESC`,
    [req.user.username]
  );
  res.json({ ok: true, users: rows.map(userCardFromRow) });
});

app.post("/api/me/dm-exceptions", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());
  if (!u || u === req.user.username) return res.status(400).json({ ok: false, error: "Неверный юзернейм" });
  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  await dbRun(`INSERT OR IGNORE INTO dm_exceptions (owner, allowed, createdAt) VALUES (?,?,?)`, [req.user.username, u, now()]);
  res.json({ ok: true });
});

app.delete("/api/me/dm-exceptions/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  await dbRun(`DELETE FROM dm_exceptions WHERE owner=? AND allowed=?`, [req.user.username, u]);
  res.json({ ok: true });
});

app.post("/api/contact-requests", verifyAuth, rateLimit(10, 60 * 60 * 1000), async (req, res) => {
  const to = resolveAlias(String(req.body.to || "").replace(/^@+/, "").toLowerCase());
  const text = String(req.body.text || "").trim().slice(0, 1000);
  if (!text) return res.status(400).json({ ok: false, error: "Напиши, по какому вопросу обращаешься" });
  if (req.user.muted) return res.status(403).json({ ok: false, error: "Тебе временно запрещено отправлять сообщения" });

  const target = await dbGet(`SELECT username, verified, level, settings FROM users WHERE username=? AND banned=0`, [to]);
  if (!target) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  if (await dmAllowed(target, req.user.username)) return res.status(400).json({ ok: false, error: "Этому человеку можно писать напрямую" });

  const pending = await dbGet(`SELECT id FROM contact_requests WHERE fromUser=? AND toUser=? AND status IN ('pending','forwarded')`, [req.user.username, to]);
  if (pending) return res.status(400).json({ ok: false, error: "Заявка уже отправлена, дождись ответа" });

  // Заявка сразу уходит адресату (без ожидания администрации): ему приходит уведомление
  // «кто-то хочет с вами пообщаться» с кнопками «Принять» / «Отклонить».
  await dbRun(
    `INSERT INTO contact_requests (fromUser, toUser, text, status, createdAt) VALUES (?,?,?,'forwarded',?)`,
    [req.user.username, to, text, now()]
  );
  try {
    const fromCard = await getUserCard(req.user.username);
    await sendSupportMessage(
      to,
      `📨 ${fromCard.displayName} (@${req.user.username}) хочет с вами пообщаться. Откройте список чатов — там кнопки «Принять» и «Отклонить».`
    );
    wsSendToUser(to, { type: "contactRequest", from: req.user.username });
  } catch (e) { console.error("[CONTACT-REQ notify]", e.message); }
  res.json({ ok: true });
});

app.get("/api/contact-requests/mine", verifyAuth, async (req, res) => {
  const rows = await dbAll(`SELECT * FROM contact_requests WHERE fromUser=? ORDER BY createdAt DESC LIMIT 20`, [req.user.username]);
  res.json({ ok: true, requests: rows });
});

// ---------------- WEB PUSH SUBSCRIPTIONS ----------------
app.get("/api/push/public-key", verifyAuth, (req, res) => {
  if (!webpush || !VAPID_PUBLIC_KEY) return res.json({ ok: true, publicKey: null });
  res.json({ ok: true, publicKey: VAPID_PUBLIC_KEY });
});

app.post("/api/push/subscribe", verifyAuth, async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ ok: false, error: "Некорректная подписка" });

  await dbRun(
    `INSERT INTO push_subscriptions (endpoint, username, subscriptionJson, createdAt) VALUES (?,?,?,?)
     ON CONFLICT(endpoint) DO UPDATE SET username=excluded.username, subscriptionJson=excluded.subscriptionJson`,
    [sub.endpoint, req.user.username, JSON.stringify(sub), now()]
  );
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", verifyAuth, async (req, res) => {
  const endpoint = String(req.body.endpoint || "");
  if (endpoint) await dbRun(`DELETE FROM push_subscriptions WHERE endpoint=?`, [endpoint]);
  res.json({ ok: true });
});

function singleUpload(field) {
  return (req, res, next) => {
    upload.single(field)(req, res, (err) => {
      if (err) {
        const msg = err.code === "LIMIT_FILE_SIZE" ? "Файл больше 20 МБ" : (err.message || "Ошибка загрузки");
        return res.status(400).json({ ok: false, error: msg });
      }
      next();
    });
  };
}

app.post("/api/me/avatar", verifyAuth, singleUpload("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "Нет файла" });
  if (guessMediaType(req.file.mimetype) !== "image") {
    return res.status(400).json({ ok: false, error: "Аватар должен быть изображением" });
  }

  const avatarUrl = await saveUploadedFile(req.file.buffer, req.file.mimetype, "avatar");

  db.run(`UPDATE users SET avatarUrl=? WHERE username=?`, [avatarUrl, req.user.username], (err) => {
    if (err) return res.status(500).json({ ok: false, error: "Ошибка сохранения" });
    res.json({ ok: true, avatarUrl });
  });
});

app.post("/api/upload-image", verifyAuth, singleUpload("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "Нет файла" });
  if (guessMediaType(req.file.mimetype) !== "image") {
    return res.status(400).json({ ok: false, error: "Нужна картинка (jpg, png, webp, gif)" });
  }
  const url = await saveUploadedFile(req.file.buffer, req.file.mimetype, "wp");
  res.json({ ok: true, url });
});

// ---------------- CHAT WALLPAPERS ----------------
function normChatKey(chat) {
  const c = String(chat || "").replace(/^@+/, "").toLowerCase();
  if (c === "global" || c === "support" || /^group:\d+$/.test(c) || /^[a-z0-9_]{1,20}$/.test(c)) return c;
  return "";
}

app.get("/api/wallpaper", verifyAuth, async (req, res) => {
  const chat = normChatKey(req.query.chat);
  if (!chat) return res.json({ ok: true, value: "" });
  const row = await dbGet(`SELECT value, setBy FROM chat_wallpapers WHERE owner=? AND chat=?`, [req.user.username, chat]);
  res.json({ ok: true, value: row ? row.value : "", setBy: row ? row.setBy : "" });
});

app.put("/api/wallpaper", verifyAuth, async (req, res) => {
  const chat = normChatKey(req.body.chat);
  const value = String(req.body.value || "");
  const forBoth = !!req.body.forBoth;
  if (!chat) return res.status(400).json({ ok: false, error: "Неверный чат" });
  if (value && !isValidWallpaper(value)) return res.status(400).json({ ok: false, error: "Неверные обои" });

  const me = req.user.username;
  const setFor = async (owner, chatKey) => {
    if (!value) await dbRun(`DELETE FROM chat_wallpapers WHERE owner=? AND chat=?`, [owner, chatKey]);
    else await dbRun(
      `INSERT INTO chat_wallpapers (owner, chat, value, setBy, updatedAt) VALUES (?,?,?,?,?)
       ON CONFLICT(owner, chat) DO UPDATE SET value=excluded.value, setBy=excluded.setBy, updatedAt=excluded.updatedAt`,
      [owner, chatKey, value, me, now()]
    );
  };

  await setFor(me, chat);

  const isPrivate = resolveChatType(chat) === "private" && chat !== me;
  if (forBoth && isPrivate) {
    const other = await dbGet(`SELECT username FROM users WHERE username=?`, [chat]);
    if (other) {
      await setFor(chat, me);
      wsSendToUser(chat, { type: "wallpaperChanged", chat: me, value, by: me });
    }
  }
  res.json({ ok: true });
});

app.get("/api/users/search", verifyAuth, async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/^@+/, "").toLowerCase();
  if (!q) return res.json({ ok: true, users: [] });

  const rows = await dbAll(
    `SELECT username, displayName, bio, avatarUrl, verified, level, settings, birthDate
     FROM users
     WHERE (username LIKE ? OR username IN (SELECT owner FROM user_aliases WHERE alias LIKE ?)) AND username != ? AND banned=0
     ORDER BY username ASC LIMIT 20`,
    [`%${q}%`, `%${q}%`, req.user.username]
  );
  res.json({ ok: true, users: rows.map(userCardFromRow) });
});

// ---------------- ОБЩИЙ ПОИСК: люди, группы, каналы, истории ----------------
// Ищет по части слова, без «@». Люди — по юзернейму, имени и по тому, как они записаны в моих контактах.
app.get("/api/search", verifyAuth, async (req, res) => {
  const me = req.user.username;
  const q = String(req.query.q || "").trim().replace(/^@+/, "").toLowerCase().slice(0, 60);
  if (!q) return res.json({ ok: true, users: [], groups: [], stories: [] });
  const like = `%${q.replace(/[%_]/g, "")}%`;

  // SQLite не умеет LOWER() для кириллицы, поэтому имена сравниваем уже в коде
  const has = (v) => String(v || "").toLowerCase().includes(q);

  const [userRows, contactRows, groupRows] = await Promise.all([
    dbAll(
      `SELECT username, displayName, bio, avatarUrl, verified, level, settings, birthDate
       FROM users WHERE banned=0 AND username != ? ORDER BY username ASC LIMIT 3000`,
      [me]
    ),
    dbAll(`SELECT username, name FROM contacts WHERE owner=?`, [me]),
    dbAll(
      `SELECT g.id, g.name, g.description, g.avatarUrl, g.isChannel, g.discoverable,
              (SELECT COUNT(*) FROM group_members gm2 WHERE gm2.groupId=g.id) AS memberCount,
              (SELECT role FROM group_members gm3 WHERE gm3.groupId=g.id AND gm3.username=?) AS myRole
       FROM groups g
       WHERE g.discoverable=1 OR g.id IN (SELECT groupId FROM group_members WHERE username=?)
       LIMIT 3000`,
      [me, me]
    )
  ]);

  const contactName = new Map(contactRows.map(c => [c.username, c.name]));
  const users = userRows
    .filter(u => u.username.includes(q) || has(u.displayName) || has(contactName.get(u.username)))
    .sort((a, b) => (b.username.startsWith(q) ? 1 : 0) - (a.username.startsWith(q) ? 1 : 0))
    .slice(0, 20)
    .map(userCardFromRow);

  const groups = groupRows
    .filter(g => has(g.name) || has(g.description))
    .sort((a, b) => (b.myRole ? 1 : 0) - (a.myRole ? 1 : 0) || b.memberCount - a.memberCount)
    .slice(0, 20)
    .map(g => ({ ...g, isMember: !!g.myRole }));

  const stories = (await fetchVisibleStories(me))
    .filter(s => has(s.text) || s.owner.includes(q) || has(s.displayName))
    .slice(0, 12);

  res.json({ ok: true, users, groups, stories });
});

app.get("/api/users/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  if (u === "support") return res.json({ ok: true, user: { ...SUPPORT_CARD, bio: "Официальная поддержка Zumo", online: true, canMessage: true, dmGated: false } });

  const row = await dbGet(
    `SELECT username, displayName, bio, avatarUrl, verified, level, settings, birthDate, lastSeen FROM users WHERE username=? AND banned=0`,
    [u]
  );
  if (!row) return res.status(404).json({ ok: false, error: "Не найден" });

  const viewer = req.user.username;
  const bioAllowed = await isAllowedByPrivacy(row, viewer, "bioPrivacy");
  const photoAllowed = await isAllowedByPrivacy(row, viewer, "photoPrivacy");
  const birthdayAllowed = await isAllowedByPrivacy(row, viewer, "birthdayPrivacy");
  const s = parseSettings(row);
  const ls = await visibleLastSeen(row, viewer);
  const blocked = await isBlocked(row.username, viewer);

  res.json({
    ok: true,
    user: {
      ...userCardFromRow(row),
      avatarUrl: photoAllowed ? (row.avatarUrl || "") : "",
      birthdayToday: birthdayAllowed ? isBirthdayToday(row.birthDate) : false,
      bio: bioAllowed ? row.bio : "",
      online: isOnline(row.username) || BOT_USERNAMES.has(row.username),
      ...ls,
      dmGated: dmGateOn(row) && row.username !== viewer,
      canMessage: blocked ? false : await dmAllowed(row, viewer),
      blocked,
      iBlockedThem: !!(await dbGet(`SELECT 1 FROM blocked_users WHERE owner=? AND blocked=?`, [viewer, row.username])),
      rating: await ratingOf(row.username, viewer),
      postCount: ((await dbGet(`SELECT COUNT(*) AS c FROM posts WHERE owner=?`, [row.username])) || {}).c || 0
    }
  });
});

// ---------------- РЕЙТИНГ ЛЮДЕЙ ----------------
async function ratingOf(target, viewer) {
  const r = await dbGet(
    `SELECT COALESCE(SUM(CASE WHEN value=1 THEN 1 ELSE 0 END),0) AS up,
            COALESCE(SUM(CASE WHEN value=-1 THEN 1 ELSE 0 END),0) AS down
     FROM user_ratings WHERE target=?`, [target]);
  const mine = viewer ? await dbGet(`SELECT value FROM user_ratings WHERE rater=? AND target=?`, [viewer, target]) : null;
  return { up: r.up || 0, down: r.down || 0, mine: mine ? mine.value : 0 };
}
app.post("/api/users/:username/rate", verifyAuth, rateLimit(40, 60 * 1000), async (req, res) => {
  const target = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const me = req.user.username;
  if (target === me) return res.status(400).json({ ok: false, error: "Себе рейтинг поставить нельзя" });
  const exists = await dbGet(`SELECT username FROM users WHERE username=? AND banned=0`, [target]);
  if (!exists) return res.status(404).json({ ok: false, error: "Не найден" });
  const value = Number(req.body.value);
  if (value === 1 || value === -1) {
    await dbRun(
      `INSERT INTO user_ratings (rater, target, value, createdAt) VALUES (?,?,?,?)
       ON CONFLICT(rater, target) DO UPDATE SET value=excluded.value, createdAt=excluded.createdAt`,
      [me, target, value, now()]);
  } else {
    await dbRun(`DELETE FROM user_ratings WHERE rater=? AND target=?`, [me, target]);
  }
  res.json({ ok: true, rating: await ratingOf(target, me) });
});
app.get("/api/me/rating", verifyAuth, async (req, res) => {
  res.json({ ok: true, rating: await ratingOf(req.user.username, null),
    postCount: ((await dbGet(`SELECT COUNT(*) AS c FROM posts WHERE owner=?`, [req.user.username])) || {}).c || 0 });
});

// ---------------- ЖАЛОБЫ ----------------
const REPORT_TYPES = ["story", "comment", "post", "postcomment", "user"];
app.post("/api/report", verifyAuth, rateLimit(15, 10 * 60 * 1000), async (req, res) => {
  const me = req.user.username;
  const type = String(req.body.targetType || "");
  const id = String(req.body.targetId || "").slice(0, 40);
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!REPORT_TYPES.includes(type) || !id) return res.status(400).json({ ok: false, error: "Неверная жалоба" });

  let owner = "", snapshot = "", mediaUrl = "", parentId = 0;
  if (type === "story") {
    const st = await dbGet(`SELECT * FROM stories WHERE id=?`, [Number(id)]);
    if (!st) return res.status(404).json({ ok: false, error: "История не найдена" });
    owner = st.owner; snapshot = st.text || ""; mediaUrl = st.mediaUrl || "";
  } else if (type === "comment") {
    const c = await dbGet(`SELECT * FROM story_comments WHERE id=?`, [Number(id)]);
    if (!c) return res.status(404).json({ ok: false, error: "Комментарий не найден" });
    owner = c.username; snapshot = c.text || ""; parentId = c.storyId;
  } else if (type === "post") {
    const p = await dbGet(`SELECT * FROM posts WHERE id=?`, [Number(id)]);
    if (!p) return res.status(404).json({ ok: false, error: "Пост не найден" });
    owner = p.owner; snapshot = p.text || ""; mediaUrl = p.mediaUrl || "";
  } else if (type === "postcomment") {
    const c = await dbGet(`SELECT * FROM post_comments WHERE id=?`, [Number(id)]);
    if (!c) return res.status(404).json({ ok: false, error: "Комментарий не найден" });
    owner = c.username; snapshot = c.text || ""; parentId = c.postId;
  } else {
    const u = await dbGet(`SELECT username, displayName, bio FROM users WHERE username=?`, [id.replace(/^@+/, "").toLowerCase()]);
    if (!u) return res.status(404).json({ ok: false, error: "Не найден" });
    owner = u.username; snapshot = [u.displayName, u.bio].filter(Boolean).join(" — ");
  }
  if (owner === me) return res.status(400).json({ ok: false, error: "На себя пожаловаться нельзя" });

  const dup = await dbGet(`SELECT id FROM reports WHERE reporter=? AND targetType=? AND targetId=? AND status='open'`, [me, type, id]);
  if (!dup) {
    await dbRun(
      `INSERT INTO reports (reporter, targetType, targetId, targetOwner, parentId, snapshot, mediaUrl, reason, status, createdAt)
       VALUES (?,?,?,?,?,?,?,?, 'open', ?)`,
      [me, type, id, owner, parentId, snapshot.slice(0, 1000), mediaUrl, reason, now()]);
  }
  res.json({ ok: true });
});

// Жалоба на одно или несколько сообщений в переписке (личка/группа/общий чат).
// Сервер не может прочитать текст E2E-сообщений — их расшифровывает только
// клиент получателя. Поэтому расшифрованный текст присылает сам клиент: это
// осознанное раскрытие пользователем своей же переписки администрации, а не
// взлом шифрования и не бэкдор — сервер по-прежнему не видит переписку, пока
// её участник сам не пожалуется.
app.post("/api/report/messages", verifyAuth, rateLimit(10, 10 * 60 * 1000), async (req, res) => {
  const me = req.user.username;
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 20) : [];
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!items.length) return res.status(400).json({ ok: false, error: "Нечего отправлять" });

  const lines = [];
  const ids = [];
  let owner = "";
  let mediaUrl = "";

  for (const it of items) {
    const id = Number(it && it.id);
    if (!id) continue;
    const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
    if (!row || !(await canReadMessage(row, me))) continue; // не твоё сообщение — молча пропускаем

    if (row.sender !== me) owner = row.sender; // жалуемся на автора чужого сообщения
    if (!mediaUrl && row.mediaUrl) mediaUrl = row.mediaUrl;

    const text = String((it && it.text) || "").trim().slice(0, 500) || (row.mediaType !== "text" ? `[${row.mediaType}]` : "");
    lines.push(`@${row.sender} (${new Date(row.createdAt).toLocaleString("ru-RU")}): ${text}`);
    ids.push(id);
  }

  if (!ids.length) return res.status(404).json({ ok: false, error: "Сообщения не найдены" });
  if (!owner) return res.status(400).json({ ok: false, error: "Нельзя пожаловаться только на свои сообщения" });

  await dbRun(
    `INSERT INTO reports (reporter, targetType, targetId, targetOwner, parentId, snapshot, mediaUrl, reason, status, createdAt)
     VALUES (?, 'message', ?, ?, 0, ?, ?, ?, 'open', ?)`,
    [me, ids.join(","), owner, lines.join("\n").slice(0, 1000), mediaUrl, reason, now()]
  );
  res.json({ ok: true });
});

// ---------------- ПОСТЫ (картинка и текст под ней) ----------------
// У поста есть реакции (эмодзи), комментарии, репосты и отправка в чат.
const POST_EMOJIS = ["❤️", "👍", "😂", "😮", "😢", "👎"];
const POST_SELECT = `
  SELECT p.id, p.owner, p.text, p.mediaUrl, p.createdAt, p.repostOfId, p.repostOfOwner, u.displayName, u.avatarUrl, u.verified, u.level,
         (SELECT COUNT(*) FROM post_comments c WHERE c.postId=p.id) AS commentCount,
         (SELECT COUNT(*) FROM posts r WHERE r.repostOfId=(CASE WHEN p.repostOfId>0 THEN p.repostOfId ELSE p.id END)) AS repostCount
  FROM posts p JOIN users u ON u.username=p.owner`;
// дописывает к постам реакции: { "❤️": 3, "👍": 1 } и мою реакцию
async function decoratePosts(rows, me) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const counts = await dbAll(`SELECT postId, emoji, COUNT(*) AS c FROM post_reactions WHERE postId IN (${marks}) GROUP BY postId, emoji`, ids);
  const mine = await dbAll(`SELECT postId, emoji FROM post_reactions WHERE username=? AND postId IN (${marks})`, [me, ...ids]);
  const byPost = new Map(), myBy = new Map(mine.map((m) => [m.postId, m.emoji]));
  for (const c of counts) { if (!byPost.has(c.postId)) byPost.set(c.postId, {}); byPost.get(c.postId)[c.emoji] = c.c; }
  return rows.map((r) => {
    const reactions = byPost.get(r.id) || {};
    return { ...r, verified: !!r.verified, reactions, myReaction: myBy.get(r.id) || "",
             likeCount: reactions["❤️"] || 0, liked: myBy.get(r.id) === "❤️" };
  });
}
async function postForViewer(id, me) {
  const row = await dbGet(`${POST_SELECT} WHERE p.id=?`, [id]);
  return row ? (await decoratePosts([row], me))[0] : null;
}
app.get("/api/posts", verifyAuth, async (req, res) => {
  const me = req.user.username;
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const user = String(req.query.user || "").replace(/^@+/, "").toLowerCase();
  const params = [before, me, me];
  let where = `WHERE p.id < ? AND u.banned=0
    AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE (b.owner=? AND b.blocked=p.owner) OR (b.owner=p.owner AND b.blocked=?))`;
  if (user) { where += ` AND p.owner=?`; params.push(user); }
  const rows = await dbAll(`${POST_SELECT} ${where} ORDER BY p.id DESC LIMIT 30`, params);
  res.json({ ok: true, posts: await decoratePosts(rows, me) });
});
app.post("/api/posts", verifyAuth, rateLimit(20, 60 * 60 * 1000), singleUpload("file"), async (req, res) => {
  const text = String(req.body.text || "").trim().slice(0, 1000);
  let mediaUrl = "";
  if (req.file) {
    if (guessMediaType(req.file.mimetype) !== "image") return res.status(400).json({ ok: false, error: "К посту можно прикрепить только картинку" });
    mediaUrl = await saveUploadedFile(req.file.buffer, req.file.mimetype, "post");
  }
  if (!text && !mediaUrl) return res.status(400).json({ ok: false, error: "Добавь текст или картинку" });
  const r = await dbRun(`INSERT INTO posts (owner, text, mediaUrl, createdAt) VALUES (?,?,?,?)`, [req.user.username, text, mediaUrl, now()]);
  res.json({ ok: true, post: await postForViewer(r.lastID, req.user.username) });
});
// Удаление поста. Оригинал удаляется вместе со своими репостами; картинка стирается, если её не переслали в чат.
async function deletePostById(id) {
  const p = await dbGet(`SELECT * FROM posts WHERE id=?`, [id]);
  if (!p) return false;
  const ids = [id];
  if (!p.repostOfId) (await dbAll(`SELECT id FROM posts WHERE repostOfId=?`, [id])).forEach((r) => ids.push(r.id));
  for (const pid of ids) {
    await dbRun(`DELETE FROM posts WHERE id=?`, [pid]);
    await dbRun(`DELETE FROM post_reactions WHERE postId=?`, [pid]);
    await dbRun(`DELETE FROM post_comments WHERE postId=?`, [pid]);
  }
  if (!p.repostOfId && p.mediaUrl) {
    const used = await dbGet(`SELECT 1 FROM messages WHERE mediaUrl=? LIMIT 1`, [p.mediaUrl]);
    const m = /^\/media\/([\w-]+)/.exec(p.mediaUrl);
    if (!used && m) await dbRun(`DELETE FROM media_blobs WHERE id=?`, [m[1]]).catch(() => {});
  }
  return true;
}
app.delete("/api/posts/:id", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const p = await dbGet(`SELECT owner FROM posts WHERE id=?`, [id]);
  if (!p) return res.status(404).json({ ok: false, error: "Пост не найден" });
  if (p.owner !== req.user.username) return res.status(403).json({ ok: false, error: "Удалить можно только свой пост" });
  await deletePostById(id);
  res.json({ ok: true });
});

// реакция на пост: { emoji } — поставить или заменить, пустая — убрать
app.post("/api/posts/:id/react", verifyAuth, rateLimit(120, 60 * 1000), async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  if (!(await dbGet(`SELECT id FROM posts WHERE id=?`, [id]))) return res.status(404).json({ ok: false, error: "Пост не найден" });
  const emoji = String(req.body.emoji || "");
  if (emoji && !POST_EMOJIS.includes(emoji)) return res.status(400).json({ ok: false, error: "Такой реакции нет" });
  if (emoji) {
    await dbRun(
      `INSERT INTO post_reactions (postId, username, emoji, createdAt) VALUES (?,?,?,?)
       ON CONFLICT(postId, username) DO UPDATE SET emoji=excluded.emoji, createdAt=excluded.createdAt`, [id, me, emoji, now()]);
  } else {
    await dbRun(`DELETE FROM post_reactions WHERE postId=? AND username=?`, [id, me]);
  }
  res.json({ ok: true, post: await postForViewer(id, me) });
});
// старый адрес «лайка» — то же, что реакция ❤️
app.post("/api/posts/:id/like", verifyAuth, rateLimit(120, 60 * 1000), async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  if (!(await dbGet(`SELECT id FROM posts WHERE id=?`, [id]))) return res.status(404).json({ ok: false, error: "Пост не найден" });
  if (req.body.value) await dbRun(`INSERT OR REPLACE INTO post_reactions (postId, username, emoji, createdAt) VALUES (?,?,?,?)`, [id, me, "❤️", now()]);
  else await dbRun(`DELETE FROM post_reactions WHERE postId=? AND username=?`, [id, me]);
  const p = await postForViewer(id, me);
  res.json({ ok: true, likeCount: p.likeCount, liked: p.liked });
});

// комментарии к посту
app.get("/api/posts/:id/comments", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const post = await dbGet(`SELECT id, owner FROM posts WHERE id=?`, [id]);
  if (!post) return res.status(404).json({ ok: false, error: "Пост не найден" });
  const rows = await dbAll(
    `SELECT c.id, c.username, c.text, c.createdAt, u.displayName, u.avatarUrl, u.verified
     FROM post_comments c LEFT JOIN users u ON u.username=c.username
     WHERE c.postId=? ORDER BY c.createdAt ASC LIMIT 300`, [id]);
  res.json({ ok: true, owner: post.owner, comments: rows });
});
app.post("/api/posts/:id/comments", verifyAuth, rateLimit(40, 60 * 1000), async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const text = String(req.body.text || "").trim().slice(0, 300);
  if (!text) return res.status(400).json({ ok: false, error: "Пустой комментарий" });
  const post = await dbGet(`SELECT id, owner FROM posts WHERE id=?`, [id]);
  if (!post) return res.status(404).json({ ok: false, error: "Пост не найден" });
  if (await isBlocked(post.owner, me)) return res.status(403).json({ ok: false, error: "Комментировать этот пост нельзя" });
  await dbRun(`INSERT INTO post_comments (postId, username, text, createdAt) VALUES (?,?,?,?)`, [id, me, text, now()]);
  if (post.owner !== me) {
    sendPushToUser(post.owner, { title: "Комментарий к посту", body: `@${me}: ${text}`, tag: `post-comment-${id}` }).catch(() => {});
  }
  res.json({ ok: true });
});
// удалить комментарий может автор поста (любой под ним) или тот, кто его написал
app.delete("/api/posts/:id/comments/:commentId", verifyAuth, async (req, res) => {
  const postId = Number(req.params.id), cid = Number(req.params.commentId);
  const me = req.user.username;
  const c = await dbGet(`SELECT c.id, c.username, p.owner FROM post_comments c LEFT JOIN posts p ON p.id=c.postId WHERE c.id=? AND c.postId=?`, [cid, postId]);
  if (!c) return res.status(404).json({ ok: false, error: "Комментарий не найден" });
  if (c.username !== me && c.owner !== me) return res.status(403).json({ ok: false, error: "Удалять комментарии может только автор поста" });
  await dbRun(`DELETE FROM post_comments WHERE id=?`, [cid]);
  res.json({ ok: true });
});

// репост: чужой пост появляется в ленте от моего имени с пометкой «репост от @автор»
app.post("/api/posts/:id/repost", verifyAuth, rateLimit(20, 60 * 60 * 1000), async (req, res) => {
  const me = req.user.username;
  let src = await dbGet(`SELECT * FROM posts WHERE id=?`, [Number(req.params.id)]);
  if (src && src.repostOfId) src = await dbGet(`SELECT * FROM posts WHERE id=?`, [src.repostOfId]); // всегда репостим оригинал
  if (!src) return res.status(404).json({ ok: false, error: "Пост не найден" });
  if (src.owner === me) return res.status(400).json({ ok: false, error: "Свой пост репостить не нужно" });
  if (await isBlocked(src.owner, me)) return res.status(403).json({ ok: false, error: "Этот пост репостить нельзя" });
  if (await dbGet(`SELECT id FROM posts WHERE owner=? AND repostOfId=?`, [me, src.id])) {
    return res.status(400).json({ ok: false, error: "Ты уже сделал(а) репост этого поста" });
  }
  const r = await dbRun(
    `INSERT INTO posts (owner, text, mediaUrl, createdAt, repostOfId, repostOfOwner) VALUES (?,?,?,?,?,?)`,
    [me, src.text, src.mediaUrl, now(), src.id, src.owner]);
  sendPushToUser(src.owner, { title: "Репост", body: `@${me} сделал(а) репост твоего поста`, tag: `post-repost-${src.id}` }).catch(() => {});
  res.json({ ok: true, post: await postForViewer(r.lastID, me) });
});

// отправить пост в чат — как обычное сообщение с картинкой и подписью
app.post("/api/posts/:id/share", verifyAuth, rateLimit(30, 60 * 1000), async (req, res) => {
  const me = req.user.username;
  const to = resolveAlias(String(req.body.to || "").replace(/^@+/, "").toLowerCase());
  const denied = await spam.check(req.user.username, to, "");
  if (denied) return res.status(429).json({ ok: false, error: denied });
  if (!to) return res.status(400).json({ ok: false, error: "Не указан чат" });
  const post = await dbGet(`SELECT * FROM posts WHERE id=?`, [Number(req.params.id)]);
  if (!post) return res.status(404).json({ ok: false, error: "Пост не найден" });

  const chatType = resolveChatType(to);
  const perm = await canPostTo(chatType, to, me);
  if (!perm.canPost) return res.status(403).json({ ok: false, gated: !!perm.gated, error: perm.error || "Нет доступа" });

  const author = post.repostOfOwner || post.owner;
  let text = `📰 Пост @${author}` + (post.text ? `\n${post.text}` : "");
  // текстовый пост в личный чат клиент присылает уже зашифрованным
  if (!post.mediaUrl && req.body.text != null) text = cleanMsgText(req.body.text);
  const mediaType = post.mediaUrl ? "image" : "text";
  const createdAt = now();
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, forwardedFrom, duration)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [chatType, me, to, text.slice(0, 12000), mediaType, post.mediaUrl || "", createdAt, "", 0, "", 0]);
  await broadcastMessage({
    duration: 0, id: result.lastID, chatType, sender: me, receiver: to, text, mediaType, mediaUrl: post.mediaUrl || "",
    createdAt, fileName: "", fileSize: 0, forwardedFrom: "", replyTo: 0
  });
  res.json({ ok: true });
});

// ---------------- ДОПОЛНИТЕЛЬНЫЕ ЮЗЕРНЕЙМЫ ----------------
// Основной юзернейм остаётся ключом аккаунта. Дополнительный (алиас) ведёт в тот же аккаунт.
// Выдаёт администрация по заявке. Количество зависит от уровня: LEVELS[..].maxUsernames включает основной.
function aliasLimitFor(u) {
  return Math.max(0, levelPerks(u).maxUsernames - 1);
}

app.get("/api/me/usernames", verifyAuth, async (req, res) => {
  const aliases = await dbAll(`SELECT alias, createdAt FROM user_aliases WHERE owner=? ORDER BY createdAt ASC`, [req.user.username]);
  const requests = await dbAll(`SELECT id, alias, status, createdAt FROM alias_requests WHERE username=? ORDER BY createdAt DESC LIMIT 10`, [req.user.username]);
  res.json({ ok: true, primary: req.user.username, aliases, requests, limit: aliasLimitFor(req.user) });
});

app.post("/api/me/usernames/request", verifyAuth, rateLimit(5, 24 * 3600 * 1000), async (req, res) => {
  const alias = String(req.body.username || "").trim().replace(/^@+/, "").toLowerCase();
  if (!/^[a-z0-9_]{4,20}$/.test(alias)) {
    return res.status(400).json({ ok: false, error: "Юзернейм: 4-20 символов, латиница/цифры/подчёркивание" });
  }
  if (alias.endsWith("_bot")) return res.status(400).json({ ok: false, error: "Юзернеймы на _bot — только для ботов" });
  if (await isNameTaken(alias)) return res.status(409).json({ ok: false, error: "Этот юзернейм уже занят" });

  const limit = aliasLimitFor(req.user);
  if (limit === 0) return res.status(400).json({ ok: false, error: "На твоём уровне доступен только основной юзернейм. Повысить уровень можно через администрацию" });
  const used = await dbGet(`SELECT COUNT(*) AS c FROM user_aliases WHERE owner=?`, [req.user.username]);
  const pending = await dbGet(`SELECT COUNT(*) AS c FROM alias_requests WHERE username=? AND status='pending'`, [req.user.username]);
  if ((used.c || 0) + (pending.c || 0) >= limit) {
    return res.status(400).json({ ok: false, error: `Лимит дополнительных юзернеймов на твоём уровне: ${limit}` });
  }
  const dup = await dbGet(`SELECT id FROM alias_requests WHERE username=? AND alias=? AND status='pending'`, [req.user.username, alias]);
  if (dup) return res.status(400).json({ ok: false, error: "Заявка на этот юзернейм уже отправлена" });

  await dbRun(`INSERT INTO alias_requests (username, alias, status, createdAt) VALUES (?,?,'pending',?)`, [req.user.username, alias, now()]);
  res.json({ ok: true });
});

app.delete("/api/me/usernames/:alias", verifyAuth, async (req, res) => {
  const alias = String(req.params.alias || "").replace(/^@+/, "").toLowerCase();
  const row = await dbGet(`SELECT alias FROM user_aliases WHERE alias=? AND owner=?`, [alias, req.user.username]);
  if (!row) return res.status(404).json({ ok: false, error: "Такого юзернейма нет" });
  await dbRun(`DELETE FROM user_aliases WHERE alias=? AND owner=?`, [alias, req.user.username]);
  ALIAS_MAP.delete(alias);
  res.json({ ok: true });
});

app.get("/api/admin/alias-requests", verifySuperAdmin, async (req, res) => {
  const rows = await dbAll(`SELECT r.id, r.username, r.alias, r.createdAt, u.level FROM alias_requests r LEFT JOIN users u ON u.username=r.username WHERE r.status='pending' ORDER BY r.createdAt ASC LIMIT 100`);
  res.json({ ok: true, requests: rows });
});

app.post("/api/admin/alias-requests/:id/approve", verifySuperAdmin, async (req, res) => {
  const r = await dbGet(`SELECT * FROM alias_requests WHERE id=? AND status='pending'`, [Number(req.params.id)]);
  if (!r) return res.status(404).json({ ok: false, error: "Заявка не найдена" });
  if (await isNameTaken(r.alias)) return res.status(409).json({ ok: false, error: "Юзернейм уже занят" });
  const owner = await dbGet(`SELECT username, level, verified FROM users WHERE username=?`, [r.username]);
  if (!owner) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  const used = await dbGet(`SELECT COUNT(*) AS c FROM user_aliases WHERE owner=?`, [r.username]);
  if ((used.c || 0) >= aliasLimitFor(owner)) return res.status(400).json({ ok: false, error: "У пользователя уже лимит по уровню" });

  await dbRun(`INSERT INTO user_aliases (alias, owner, createdAt) VALUES (?,?,?)`, [r.alias, r.username, now()]);
  await dbRun(`UPDATE alias_requests SET status='approved', decidedAt=? WHERE id=?`, [now(), r.id]);
  ALIAS_MAP.set(r.alias, r.username);
  res.json({ ok: true });
});

app.post("/api/admin/alias-requests/:id/reject", verifySuperAdmin, async (req, res) => {
  await dbRun(`UPDATE alias_requests SET status='rejected', decidedAt=? WHERE id=? AND status='pending'`, [now(), Number(req.params.id)]);
  res.json({ ok: true });
});

// ---------------- VERIFICATION (official badge) ----------------
app.post("/api/verification/request", verifyAuth, rateLimit(5, 60 * 60 * 1000), (req, res) => {
  const orgName = String(req.body.orgName || "").trim().slice(0, 120);
  const role = String(req.body.role || "").trim().slice(0, 80);
  const proofUrl = String(req.body.proofUrl || "").trim().slice(0, 300);

  if (!orgName || !role || !proofUrl) {
    return res.status(400).json({ ok: false, error: "Заполни организацию, должность и ссылку-подтверждение" });
  }
  if (!/^https?:\/\//i.test(proofUrl)) {
    return res.status(400).json({ ok: false, error: "Ссылка должна начинаться с http(s)://" });
  }

  db.run(
    `INSERT INTO verification_requests (username, orgName, role, proofUrl, status, createdAt) VALUES (?,?,?,?, 'pending', ?)`,
    [req.user.username, orgName, role, proofUrl, now()],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: "Ошибка отправки заявки" });
      res.json({ ok: true, id: this.lastID });
    }
  );
});

app.get("/api/verification/mine", verifyAuth, (req, res) => {
  db.all(
    `SELECT * FROM verification_requests WHERE username=? ORDER BY createdAt DESC LIMIT 10`,
    [req.user.username],
    (err, rows) => res.json({ ok: true, requests: rows || [] })
  );
});

app.get("/api/admin/verification-requests", verifySuperAdmin, (req, res) => {
  db.all(
    `SELECT * FROM verification_requests WHERE status='pending' ORDER BY createdAt ASC LIMIT 100`,
    (err, rows) => res.json({ ok: true, requests: rows || [] })
  );
});

app.post("/api/admin/verification-requests/:id/approve", verifySuperAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.get(`SELECT * FROM verification_requests WHERE id=?`, [id], (err, reqRow) => {
    if (!reqRow || reqRow.status !== "pending") return res.status(404).json({ ok: false, error: "Заявка не найдена" });

    db.run(`UPDATE verification_requests SET status='approved', decidedAt=? WHERE id=?`, [now(), id]);
    db.run(`UPDATE users SET verified=1, level=CASE WHEN level<1 THEN 1 ELSE level END WHERE username=?`, [reqRow.username], (e2) => {
      if (e2) return res.status(500).json({ ok: false, error: "Ошибка" });
      res.json({ ok: true });
    });
  });
});

app.post("/api/admin/verification-requests/:id/reject", verifySuperAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.run(`UPDATE verification_requests SET status='rejected', decidedAt=? WHERE id=? AND status='pending'`, [now(), id], function (err) {
    if (err || this.changes === 0) return res.status(404).json({ ok: false, error: "Заявка не найдена" });
    res.json({ ok: true });
  });
});

// Админ задаёт уровень аккаунта (0…MAX_LEVEL). verified синхронизируется: уровень ≥ 1 = галочка.
app.post("/api/admin/users/:username/level", verifySuperAdmin, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const level = Math.trunc(Number(req.body.level));
  if (!Number.isFinite(level) || level < 0 || level > MAX_LEVEL) {
    return res.status(400).json({ ok: false, error: `Уровень должен быть от 0 до ${MAX_LEVEL}` });
  }
  const row = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!row) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  await dbRun(`UPDATE users SET level=?, verified=? WHERE username=?`, [level, level >= 1 ? 1 : 0, u]);
  res.json({ ok: true, level });
});

// ================================================================
// СКВОЗНОЕ ШИФРОВАНИЕ (E2E) ЛИЧНЫХ ЧАТОВ
// Сервер хранит только открытые ключи и зашифрованную паролем резервную копию.
// Закрытые ключи и сам текст сообщений сервер не видит.
// ================================================================
const E2E_KEYID_RE = /^[a-f0-9]{16,64}$/;

function validE2EPublicKey(raw) {
  try {
    const j = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!j || j.kty !== "EC" || j.crv !== "P-256" || !j.x || !j.y || j.d) return null; // d — закрытая часть, её не принимаем
    return JSON.stringify({ kty: "EC", crv: "P-256", x: String(j.x), y: String(j.y) });
  } catch { return null; }
}
function validE2EBackup(raw) {
  if (raw == null || raw === "") return "";
  try {
    const j = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!j || j.v !== 1 || !j.salt || !j.iv || !j.ct) return null;
    const out = JSON.stringify({
      v: 1, salt: String(j.salt), iv: String(j.iv), ct: String(j.ct), iter: Number(j.iter) || 0, keyId: String(j.keyId || ""),
      auto: !!j.auto, autoSalt: String(j.autoSalt || "") // auto — копия закрыта паролем аккаунта (выводится на устройстве)
    });
    return out.length <= 4000 ? out : null;
  } catch { return null; }
}

// Проверка пароля аккаунта (нужна, чтобы закрыть им резервную копию ключа шифрования).
// Сам пароль нигде не сохраняется — только сверяется с хэшем.
app.post("/api/auth/check-password", verifyAuth, rateLimit(8, 60 * 1000), async (req, res) => {
  // Для Google-аккаунта отдельного пароля аккаунта нет: сама Google-сессия
  // уже является подтверждением личности.
  if (req.user.googleSub) {
    return res.json({ ok: true, google: true });
  }

  const password = String(req.body.password || "").trim();
  const ok = !!password && (await bcrypt.compare(password, req.user.passwordHash || ""));
  res.json({ ok, google: false, error: ok ? undefined : "Неверный пароль" });
});

app.get("/api/e2e/me", verifyAuth, async (req, res) => {
  const u = await dbGet(`SELECT e2eKeyId, e2eBackup FROM users WHERE username=?`, [req.user.username]);
  const key = u && u.e2eKeyId
    ? await dbGet(`SELECT publicKey FROM e2e_keys WHERE username=? AND keyId=?`, [req.user.username, u.e2eKeyId])
    : null;
  res.json({
    ok: true, keyId: (u && u.e2eKeyId) || "", publicKey: key ? key.publicKey : "", backup: (u && u.e2eBackup) || "",
    google: !!req.user.googleSub // вход через Google — пароля аккаунта у человека может не быть
  });
});

// Устройство создало (или восстановило) ключ — сохраняем открытую часть как текущую
app.put("/api/e2e/key", verifyAuth, rateLimit(20, 60 * 1000), async (req, res) => {
  const me = req.user.username;
  const keyId = String(req.body.keyId || "");
  const publicKey = validE2EPublicKey(req.body.publicKey);
  if (!E2E_KEYID_RE.test(keyId) || !publicKey) return res.status(400).json({ ok: false, error: "Неверный ключ" });

  await dbRun(
    `INSERT INTO e2e_keys (username, keyId, publicKey, createdAt) VALUES (?,?,?,?)
     ON CONFLICT(username, keyId) DO NOTHING`,
    [me, keyId, publicKey, now()]
  );

  // новый ключ → старая резервная копия к нему не подходит; сбрасываем, если не прислали новую
  const prev = await dbGet(`SELECT e2eKeyId FROM users WHERE username=?`, [me]);
  const backup = validE2EBackup(req.body.backup);
  if (backup === null) return res.status(400).json({ ok: false, error: "Неверная резервная копия" });
  if (prev && prev.e2eKeyId === keyId && !backup) {
    await dbRun(`UPDATE users SET e2eKeyId=? WHERE username=?`, [keyId, me]);
  } else {
    await dbRun(`UPDATE users SET e2eKeyId=?, e2eBackup=? WHERE username=?`, [keyId, backup, me]);
  }
  res.json({ ok: true });
});

// Резервная копия закрытого ключа, зашифрованная паролем на устройстве ("" — удалить копию)
app.put("/api/e2e/backup", verifyAuth, rateLimit(20, 60 * 1000), async (req, res) => {
  const backup = validE2EBackup(req.body.backup);
  if (backup === null) return res.status(400).json({ ok: false, error: "Неверная резервная копия" });
  await dbRun(`UPDATE users SET e2eBackup=? WHERE username=?`, [backup, req.user.username]);
  res.json({ ok: true });
});

// Открытый ключ собеседника: текущий, либо конкретный по keyId (для старых сообщений)
app.get("/api/e2e/key/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  let keyId = String(req.query.keyId || "");
  if (!keyId) {
    const user = await dbGet(`SELECT e2eKeyId FROM users WHERE username=?`, [u]);
    keyId = (user && user.e2eKeyId) || "";
  }
  if (!keyId) return res.json({ ok: true, keyId: "", publicKey: "" });
  const key = await dbGet(`SELECT publicKey FROM e2e_keys WHERE username=? AND keyId=?`, [u, keyId]);
  res.json({ ok: true, keyId: key ? keyId : "", publicKey: key ? key.publicKey : "" });
});

// ================================================================
// GROUPS & CHANNELS
// ================================================================
async function isMember(groupId, username) {
  const row = await dbGet(`SELECT role FROM group_members WHERE groupId=? AND username=?`, [groupId, username]);
  return row ? row.role : null;
}

app.get("/api/groups", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT g.*, gm.role AS myRole,
       (SELECT MAX(createdAt) FROM messages m WHERE m.chatType='group' AND m.receiver='group:'||g.id) AS lastAt,
       (SELECT COUNT(*) FROM messages m WHERE m.chatType='group' AND m.receiver='group:'||g.id AND m.sender!=gm.username
          AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.messageId=m.id AND r.reader=gm.username)) AS unread
     FROM groups g JOIN group_members gm ON gm.groupId=g.id
     WHERE gm.username=?
     ORDER BY g.createdAt DESC`,
    [req.user.username]
  );
  res.json({ ok: true, groups: rows });
});

app.post("/api/groups", verifyAuth, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60);
  const description = String(req.body.description || "").trim().slice(0, 300);
  const isChannel = req.body.isChannel ? 1 : 0;
  const discoverable = req.body.discoverable ? 1 : 0;
  const members = Array.isArray(req.body.members) ? req.body.members : [];

  if (!name) return res.status(400).json({ ok: false, error: "Название обязательно" });

  const createdAt = now();
  const result = await dbRun(
    `INSERT INTO groups (name, description, isChannel, discoverable, owner, createdAt) VALUES (?,?,?,?,?,?)`,
    [name, description, isChannel, discoverable, req.user.username, createdAt]
  );
  const groupId = result.lastID;

  await dbRun(`INSERT INTO group_members (groupId, username, role, joinedAt) VALUES (?,?,'owner',?)`, [groupId, req.user.username, createdAt]);

  const cleanMembers = [...new Set(members.map(m => String(m || "").replace(/^@+/, "").toLowerCase()))].filter(m => m && m !== req.user.username);
  for (const m of cleanMembers) {
    const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [m]);
    if (exists) await dbRun(`INSERT OR IGNORE INTO group_members (groupId, username, role, joinedAt) VALUES (?,?,'member',?)`, [groupId, m, createdAt]);
  }

  res.json({ ok: true, id: groupId });
});

app.get("/api/groups/discover", verifyAuth, async (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const rows = await dbAll(
    `
    SELECT g.id, g.name, g.description, g.avatarUrl, g.isChannel,
           (SELECT COUNT(*) FROM group_members gm2 WHERE gm2.groupId=g.id) AS memberCount
    FROM groups g
    WHERE g.discoverable=1
      AND g.id NOT IN (SELECT groupId FROM group_members WHERE username=?)
      AND (? = '' OR LOWER(g.name) LIKE '%' || ? || '%')
    ORDER BY memberCount DESC
    LIMIT 50
    `,
    [req.user.username, q, q]
  );
  res.json({ ok: true, groups: rows });
});

async function isBanned(groupId, username) {
  const row = await dbGet(`SELECT 1 FROM group_bans WHERE groupId=? AND username=?`, [groupId, username]);
  return !!row;
}

app.post("/api/groups/:id/join", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const group = await dbGet(`SELECT * FROM groups WHERE id=?`, [groupId]);
  if (!group) return res.status(404).json({ ok: false, error: "Не найдено" });
  if (!group.discoverable) return res.status(403).json({ ok: false, error: "Эта группа закрытая — нужно приглашение" });
  if (await isBanned(groupId, req.user.username)) return res.status(403).json({ ok: false, error: "Ты забанен(а) в этой группе" });

  await dbRun(`INSERT OR IGNORE INTO group_members (groupId, username, role, joinedAt) VALUES (?,?,'member',?)`, [groupId, req.user.username, now()]);
  res.json({ ok: true });
});

app.get("/api/groups/:id", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (!role) return res.status(403).json({ ok: false, error: "Ты не участник" });

  const group = await dbGet(`SELECT * FROM groups WHERE id=?`, [groupId]);
  if (!group) return res.status(404).json({ ok: false, error: "Не найдено" });

  const members = await dbAll(
    `SELECT gm.username, gm.role, u.displayName, u.avatarUrl, u.verified, u.level, u.settings, u.birthDate
     FROM group_members gm JOIN users u ON u.username=gm.username
     WHERE gm.groupId=? ORDER BY (gm.role='owner') DESC, (gm.role='admin') DESC, gm.username ASC`,
    [groupId]
  );

  let bans = [];
  if (role === "owner" || role === "admin") {
    bans = await dbAll(
      `SELECT gb.username, gb.bannedBy, gb.createdAt, u.displayName, u.avatarUrl
       FROM group_bans gb LEFT JOIN users u ON u.username=gb.username
       WHERE gb.groupId=? ORDER BY gb.createdAt DESC`,
      [groupId]
    );
  }

  res.json({
    ok: true,
    group,
    members: members.map(m => ({ ...userCardFromRow(m), role: m.role })),
    bans,
    myRole: role
  });
});

app.post("/api/groups/:id/members", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  const username = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());
  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [username]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });
  if (await isBanned(groupId, username)) return res.status(403).json({ ok: false, error: "Этот пользователь забанен — сначала разбань его" });

  await dbRun(`INSERT OR IGNORE INTO group_members (groupId, username, role, joinedAt) VALUES (?,?,'member',?)`, [groupId, username, now()]);
  res.json({ ok: true });
});

app.delete("/api/groups/:id/members/:username", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const target = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const role = await isMember(groupId, req.user.username);

  const selfLeave = target === req.user.username;
  if (!selfLeave && role !== "owner" && role !== "admin") {
    return res.status(403).json({ ok: false, error: "Недостаточно прав" });
  }
  const targetRole = await isMember(groupId, target);
  if (targetRole === "owner" && !selfLeave) {
    return res.status(400).json({ ok: false, error: "Нельзя удалить владельца группы" });
  }
  if (!selfLeave && role === "admin" && targetRole === "admin") {
    return res.status(403).json({ ok: false, error: "Админ не может убрать другого админа — только владелец" });
  }

  // Владелец не может просто уйти и оставить группу без хозяина
  if (selfLeave && role === "owner") {
    const others = await dbGet(`SELECT COUNT(*) AS c FROM group_members WHERE groupId=? AND username<>?`, [groupId, target]);
    if (others && Number(others.c) > 0) {
      return res.status(400).json({ ok: false, error: "Ты владелец. Сначала передай права другому участнику или удали группу" });
    }
    await deleteGroupData(groupId); // был один — группа удаляется целиком
    return res.json({ ok: true, deleted: true });
  }

  await dbRun(`DELETE FROM group_members WHERE groupId=? AND username=?`, [groupId, target]);
  res.json({ ok: true });
});

app.post("/api/groups/:id/members/:username/ban", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const target = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });
  if (target === req.user.username) return res.status(400).json({ ok: false, error: "Нельзя забанить самого себя" });

  const targetRole = await isMember(groupId, target);
  if (targetRole === "owner") return res.status(400).json({ ok: false, error: "Нельзя забанить владельца группы" });
  if (role === "admin" && targetRole === "admin") return res.status(403).json({ ok: false, error: "Админ не может забанить другого админа" });

  await dbRun(`DELETE FROM group_members WHERE groupId=? AND username=?`, [groupId, target]);
  await dbRun(
    `INSERT INTO group_bans (groupId, username, bannedBy, createdAt) VALUES (?,?,?,?)
     ON CONFLICT(groupId, username) DO UPDATE SET bannedBy=excluded.bannedBy, createdAt=excluded.createdAt`,
    [groupId, target, req.user.username, now()]
  );
  res.json({ ok: true });
});

app.post("/api/groups/:id/members/:username/unban", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const target = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  await dbRun(`DELETE FROM group_bans WHERE groupId=? AND username=?`, [groupId, target]);
  res.json({ ok: true });
});

app.delete("/api/groups/:id", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner") return res.status(403).json({ ok: false, error: "Удалить может только владелец" });

  await deleteGroupData(groupId);
  res.json({ ok: true });
});

async function deleteGroupData(groupId) {
  await dbRun(`DELETE FROM messages WHERE chatType='group' AND receiver=?`, [`group:${groupId}`]);
  await dbRun(`DELETE FROM group_members WHERE groupId=?`, [groupId]);
  await dbRun(`DELETE FROM group_bans WHERE groupId=?`, [groupId]);
  await dbRun(`DELETE FROM group_invites WHERE groupId=?`, [groupId]);
  await dbRun(`DELETE FROM groups WHERE id=?`, [groupId]);
}

// ---------------- РЕДАКТИРОВАНИЕ ГРУППЫ / КАНАЛА ----------------
// Название, описание и тип (публичная — видна в «Популярном», приватная — только по ссылке)
app.put("/api/groups/:id", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  const group = await dbGet(`SELECT * FROM groups WHERE id=?`, [groupId]);
  if (!group) return res.status(404).json({ ok: false, error: "Не найдено" });

  const name = req.body.name != null ? String(req.body.name).trim().slice(0, 60) : group.name;
  const description = req.body.description != null ? String(req.body.description).trim().slice(0, 300) : group.description;
  if (!name) return res.status(400).json({ ok: false, error: "Название обязательно" });

  // менять публичность может только владелец
  let discoverable = group.discoverable;
  if (req.body.discoverable != null && role === "owner") discoverable = req.body.discoverable ? 1 : 0;

  await dbRun(`UPDATE groups SET name=?, description=?, discoverable=? WHERE id=?`, [name, description, discoverable, groupId]);
  res.json({ ok: true, group: { ...group, name, description, discoverable } });
});

app.post("/api/groups/:id/avatar", verifyAuth, singleUpload("file"), async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });
  if (!req.file) return res.status(400).json({ ok: false, error: "Нет файла" });
  if (guessMediaType(req.file.mimetype) !== "image") {
    return res.status(400).json({ ok: false, error: "Аватар должен быть изображением" });
  }
  const avatarUrl = await saveUploadedFile(req.file.buffer, req.file.mimetype, "avatar");
  await dbRun(`UPDATE groups SET avatarUrl=? WHERE id=?`, [avatarUrl, groupId]);
  res.json({ ok: true, avatarUrl });
});

// Передать владение другому участнику (прежний владелец становится админом)
app.post("/api/groups/:id/transfer", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const me = req.user.username;
  const target = resolveAlias(String(req.body.username || "").replace(/^@+/, "").toLowerCase());

  if ((await isMember(groupId, me)) !== "owner") return res.status(403).json({ ok: false, error: "Передать права может только владелец" });
  if (!target || target === me) return res.status(400).json({ ok: false, error: "Выбери другого участника" });
  if (!(await isMember(groupId, target))) return res.status(404).json({ ok: false, error: "Этот пользователь не участник группы" });

  await dbRun(`UPDATE group_members SET role='owner' WHERE groupId=? AND username=?`, [groupId, target]);
  await dbRun(`UPDATE group_members SET role='admin' WHERE groupId=? AND username=?`, [groupId, me]);
  await dbRun(`UPDATE groups SET owner=? WHERE id=?`, [target, groupId]);

  const group = await dbGet(`SELECT name FROM groups WHERE id=?`, [groupId]);
  wsSendToUser(target, { type: "groupOwner", groupId, groupName: group ? group.name : "", from: me });
  res.json({ ok: true });
});

// ---------------- ССЫЛКИ-ПРИГЛАШЕНИЯ ----------------
function inviteIsValid(inv) {
  if (!inv || inv.revoked) return false;
  if (inv.expiresAt && inv.expiresAt <= now()) return false;
  if (inv.maxUses && inv.uses >= inv.maxUses) return false;
  return true;
}

app.get("/api/groups/:id/invites", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  const rows = await dbAll(`SELECT * FROM group_invites WHERE groupId=? AND revoked=0 ORDER BY createdAt DESC`, [groupId]);
  res.json({ ok: true, invites: rows.map(i => ({ ...i, valid: inviteIsValid(i) })) });
});

app.post("/api/groups/:id/invites", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  const active = await dbGet(`SELECT COUNT(*) AS c FROM group_invites WHERE groupId=? AND revoked=0`, [groupId]);
  if (active && Number(active.c) >= 20) return res.status(400).json({ ok: false, error: "Слишком много ссылок — отзови ненужные" });

  const name = String(req.body.name || "").trim().slice(0, 40);
  const maxUses = Math.max(0, Math.min(100000, Math.floor(Number(req.body.maxUses) || 0)));
  const hours = Math.max(0, Math.min(24 * 365, Number(req.body.expiresInHours) || 0));
  const createdAt = now();
  const code = crypto.randomBytes(9).toString("base64url");

  await dbRun(
    `INSERT INTO group_invites (code, groupId, createdBy, name, maxUses, uses, expiresAt, revoked, createdAt)
     VALUES (?,?,?,?,?,0,?,0,?)`,
    [code, groupId, req.user.username, name, maxUses, hours ? createdAt + hours * 3600 * 1000 : 0, createdAt]
  );
  res.json({ ok: true, code });
});

app.delete("/api/groups/:id/invites/:code", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const role = await isMember(groupId, req.user.username);
  if (role !== "owner" && role !== "admin") return res.status(403).json({ ok: false, error: "Недостаточно прав" });

  await dbRun(`UPDATE group_invites SET revoked=1 WHERE groupId=? AND code=?`, [groupId, String(req.params.code)]);
  res.json({ ok: true });
});

// Что за группа скрывается за ссылкой (показываем перед вступлением)
app.get("/api/invite/:code", verifyAuth, async (req, res) => {
  const inv = await dbGet(`SELECT * FROM group_invites WHERE code=?`, [String(req.params.code)]);
  if (!inviteIsValid(inv)) return res.status(404).json({ ok: false, error: "Ссылка недействительна или истекла" });

  const group = await dbGet(
    `SELECT g.id, g.name, g.description, g.avatarUrl, g.isChannel,
            (SELECT COUNT(*) FROM group_members gm WHERE gm.groupId=g.id) AS memberCount
     FROM groups g WHERE g.id=?`,
    [inv.groupId]
  );
  if (!group) return res.status(404).json({ ok: false, error: "Группа больше не существует" });

  res.json({ ok: true, group, alreadyMember: !!(await isMember(group.id, req.user.username)) });
});

app.post("/api/invite/:code/join", verifyAuth, rateLimit(30, 60 * 1000), async (req, res) => {
  const me = req.user.username;
  const inv = await dbGet(`SELECT * FROM group_invites WHERE code=?`, [String(req.params.code)]);
  if (!inviteIsValid(inv)) return res.status(404).json({ ok: false, error: "Ссылка недействительна или истекла" });

  const group = await dbGet(`SELECT id, name FROM groups WHERE id=?`, [inv.groupId]);
  if (!group) return res.status(404).json({ ok: false, error: "Группа больше не существует" });
  if (await isBanned(group.id, me)) return res.status(403).json({ ok: false, error: "Ты забанен(а) в этой группе" });

  if (!(await isMember(group.id, me))) {
    await dbRun(`INSERT OR IGNORE INTO group_members (groupId, username, role, joinedAt) VALUES (?,?,'member',?)`, [group.id, me, now()]);
    await dbRun(`UPDATE group_invites SET uses = uses + 1 WHERE code=?`, [inv.code]);
  }
  res.json({ ok: true, groupId: group.id });
});

app.post("/api/groups/:id/members/:username/role", verifyAuth, async (req, res) => {
  const groupId = Number(req.params.id);
  const target = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const newRole = String(req.body.role || "");

  if (!["admin", "member"].includes(newRole)) return res.status(400).json({ ok: false, error: "Недопустимая роль" });

  const myRole = await isMember(groupId, req.user.username);
  if (myRole !== "owner") return res.status(403).json({ ok: false, error: "Менять роли может только владелец" });

  const targetRole = await isMember(groupId, target);
  if (!targetRole) return res.status(404).json({ ok: false, error: "Не участник группы" });
  if (targetRole === "owner") return res.status(400).json({ ok: false, error: "Нельзя менять роль владельца" });

  await dbRun(`UPDATE group_members SET role=? WHERE groupId=? AND username=?`, [newRole, groupId, target]);
  res.json({ ok: true });
});

// ---------------- CHATS (private list) ----------------
const spam = require("./antispam")({ app, dbRun, dbGet, dbAll, verifyAuth, verifySuperAdmin, rateLimit });

app.get("/api/chats", verifyAuth, async (req, res) => {
  const me = req.user.username;

  const rows = await dbAll(
    `
    SELECT other, MAX(createdAt) AS lastAt
    FROM (
      SELECT CASE WHEN sender=? THEN receiver ELSE sender END AS other, createdAt
      FROM messages
      WHERE chatType='private' AND (sender=? OR receiver=?)
    )
    GROUP BY other
    ORDER BY lastAt DESC
    LIMIT 50
    `,
    [me, me, me]
  );

  const others = rows.map(r => r.other).filter(Boolean);
  if (others.length === 0) return res.json({ ok: true, chats: [] });

  const placeholders = others.map(() => "?").join(",");
  const users = await dbAll(
    `SELECT username, displayName, avatarUrl, verified, level, settings, birthDate, lastSeen FROM users WHERE username IN (${placeholders})`,
    others
  );
  const map = new Map(users.map(u => [u.username, u]));

  const msgs = await dbAll(
    `
    SELECT id, sender, receiver, text, mediaType, fileName, createdAt
    FROM messages
    WHERE chatType='private' AND (sender=? OR receiver=?)
    ORDER BY createdAt DESC
    LIMIT 400
    `,
    [me, me]
  );
  // непрочитанные: входящие, которые я ещё не открыл
  const unreadRows = await dbAll(
    `SELECT m.sender AS other, COUNT(*) AS c FROM messages m
     WHERE m.chatType='private' AND m.receiver=? AND m.sender!=?
       AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.messageId=m.id AND r.reader=?)
     GROUP BY m.sender`,
    [me, me, me]
  );
  const unread = new Map(unreadRows.map(r => [r.other, r.c]));
  const lastInfo = new Map(); // время, моё ли последнее сообщение, прочитал ли его собеседник
  const readIds = new Set((await dbAll(
    `SELECT r.messageId AS id FROM message_reads r JOIN messages m ON m.id=r.messageId WHERE m.sender=? AND m.chatType='private'`, [me]
  )).map(r => r.id));
  const preview = new Map();
  const previewEnc = new Map(); // зашифрованное последнее сообщение — расшифрует сам клиент
  msgs.forEach(m => {
    const other = m.sender === me ? m.receiver : m.sender;
    if (!preview.has(other)) {
      lastInfo.set(other, { lastAt: m.createdAt, lastMine: m.sender === me, lastRead: m.sender === me && readIds.has(m.id) });
      preview.set(other, previewText(m));
      if (m.mediaType === "text" && isE2EText(m.text)) previewEnc.set(other, { text: m.text, sender: m.sender, receiver: m.receiver });
    }
  });

  const out = [];
  for (const o of others) {
    const u = map.get(o);
    if (!u) {
      out.push({ username: o, displayName: o, avatarUrl: "", verified: false, level: 0, usernames: [o], emojiStatus: "", preview: preview.get(o) || "", unread: unread.get(o) || 0, ...(lastInfo.get(o) || {}) });
      continue;
    }
    out.push({ ...userCardFromRow(u), ...(await visibleLastSeen(u, me)), preview: preview.get(o) || "", previewEnc: previewEnc.get(o) || null, unread: unread.get(o) || 0, ...(lastInfo.get(o) || {}) });
  }

  res.json({ ok: true, chats: out });
});

// ---------------- MESSAGES ----------------
async function attachReadAndReply(rows, me) {
  const myIds = rows.filter(r => r.sender === me).length ? rows.filter(r => r.sender === me).map(r => r.id) : [];
  let readMap = {}; // messageId -> count of OTHER readers
  if (myIds.length) {
    const placeholders = myIds.map(() => "?").join(",");
    const readRows = await dbAll(
      `SELECT messageId, COUNT(DISTINCT reader) c FROM message_reads WHERE messageId IN (${placeholders}) AND reader!=? GROUP BY messageId`,
      [...myIds, me]
    );
    readRows.forEach(r => { readMap[r.messageId] = r.c; });
  }

  const replyIds = [...new Set(rows.map(r => Number(r.replyTo) || 0).filter(Boolean))];
  let replyMap = {};
  if (replyIds.length) {
    const placeholders = replyIds.map(() => "?").join(",");
    const replyRows = await dbAll(`SELECT id, sender, text, mediaType FROM messages WHERE id IN (${placeholders})`, replyIds);
    replyRows.forEach(r => { replyMap[r.id] = r; });
  }

  return rows.map(r => ({
    ...r,
    readCount: r.sender === me ? (readMap[r.id] || 0) : undefined,
    replyPreview: r.replyTo ? (replyMap[r.replyTo] || null) : null
  }));
}

async function sendMessagesWithUsers(res, rows, me) {
  const users = await getUserCards(rows.map(r => r.sender));
  const withExtra = me ? await attachReadAndReply(rows, me) : rows;
  res.json({ ok: true, messages: withExtra, users });
}

// Кто и когда прочитал конкретное сообщение (для долгого нажатия на сообщение)
app.get("/api/messages/:id/reads", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row || !(await canReadMessage(row, req.user.username))) return res.status(404).json({ ok: false, error: "Не найдено" });

  const rows = await dbAll(
    `SELECT r.reader, r.readAt, u.displayName, u.avatarUrl FROM message_reads r JOIN users u ON u.username=r.reader WHERE r.messageId=? ORDER BY r.readAt ASC`,
    [id]
  );
  res.json({ ok: true, reads: rows });
});

// Получатель открыл кружочек «на один просмотр»: файл удаляется, второй раз его не посмотреть
app.post("/api/messages/:id/view-once", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row || !row.viewOnce || row.chatType !== "private" || row.receiver !== me) {
    return res.status(404).json({ ok: false, error: "Сообщение не найдено" });
  }
  if (row.viewOnceOpened) return res.json({ ok: true });

  await dbRun(`UPDATE messages SET viewOnceOpened=1, mediaUrl='' WHERE id=?`, [id]);
  const m = /^\/media\/(.+)$/.exec(row.mediaUrl || "");
  if (m) await dbRun(`DELETE FROM media_blobs WHERE id=?`, [m[1]]);

  wsSendToUser(row.sender, { type: "viewOnceOpened", id });
  wsSendToUser(me, { type: "viewOnceOpened", id });
  res.json({ ok: true });
});

// Редактирование своего текстового сообщения
app.put("/api/messages/:id", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const text = cleanMsgText(req.body.text);
  if (!text) return res.status(400).json({ ok: false, error: "Пустой текст" });

  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row) return res.status(404).json({ ok: false, error: "Не найдено" });
  if (row.sender !== me) return res.status(403).json({ ok: false, error: "Можно редактировать только своё" });
  if (row.mediaType !== "text") return res.status(400).json({ ok: false, error: "Можно редактировать только текстовые сообщения" });

  await dbRun(`UPDATE messages SET text=?, edited=1 WHERE id=?`, [text, id]);
  await broadcastToChat(row.chatType, row.receiver, row.sender, { type: "messageEdited", id, text, edited: true });
  res.json({ ok: true });
});

// Переслать сообщение в любой чат (личка/группа/канал/избранное)
app.post("/api/messages/:id/forward", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const to = resolveAlias(String(req.body.to || "").replace(/^@+/, "").toLowerCase());
  const denied = await spam.check(req.user.username, to, req.body.text || req.body.caption);
  if (denied) return res.status(429).json({ ok: false, error: denied });
  if (!to) return res.status(400).json({ ok: false, error: "Не указан чат" });

  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row || !(await canReadMessage(row, me))) return res.status(404).json({ ok: false, error: "Сообщение не найдено" });

  if (row.sender !== me && row.sender !== "support") {
    const senderUser = await dbGet(`SELECT username, settings FROM users WHERE username=?`, [row.sender]);
    if (senderUser && !(await isAllowedByPrivacy(senderUser, me, "forwardPrivacy"))) {
      return res.status(403).json({ ok: false, error: "Автор запретил пересылку своих сообщений" });
    }
  }

  const chatType = resolveChatType(to);
  const perm = await canPostTo(chatType, to, me);
  if (!perm.canPost) return res.status(403).json({ ok: false, error: perm.error || "Нет доступа" });

  if (row.viewOnce) return res.status(400).json({ ok: false, error: "Сообщение на один просмотр нельзя пересылать" });

  // При сквозном шифровании сервер не может сам «переложить» текст в другой чат:
  // клиент расшифровывает его у себя и присылает заново зашифрованным для нового чата.
  if (req.body.text != null && (row.mediaType || "text") === "text") row.text = cleanMsgText(req.body.text);
  else if (isE2EText(row.text)) return res.status(400).json({ ok: false, error: "Обнови страницу, чтобы пересылать зашифрованные сообщения" });

  const createdAt = now();
  const forwardedFrom = row.sender === me ? "" : row.sender;
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, forwardedFrom, duration)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [chatType, me, to, row.text || "", row.mediaType || "text", row.mediaUrl || "", createdAt, row.fileName || "", Number(row.fileSize || 0), forwardedFrom, Number(row.duration || 0)]
  );
  const msg = {
    duration: Number(row.duration || 0),
    id: result.lastID, chatType, sender: me, receiver: to, text: row.text || "",
    mediaType: row.mediaType || "text", mediaUrl: row.mediaUrl || "", createdAt,
    fileName: row.fileName || "", fileSize: Number(row.fileSize || 0), forwardedFrom, replyTo: 0
  };
  await broadcastMessage(msg);
  res.json({ ok: true });
});

app.get("/api/messages", verifyAuth, async (req, res) => {
  const chat = String(req.query.chat || "global").replace(/^@+/, "").toLowerCase();
  const me = req.user.username;

  if (chat === "global") {
    const rows = await dbAll(`SELECT * FROM messages WHERE chatType='global' ORDER BY createdAt ASC LIMIT 500`);
    return sendMessagesWithUsers(res, rows, me);
  }

  if (chat.startsWith("group:")) {
    const groupId = Number(chat.slice(6));
    const role = await isMember(groupId, me);
    if (!role) return res.status(403).json({ ok: false, error: "Ты не участник этой группы" });

    const rows = await dbAll(
      `SELECT * FROM messages WHERE chatType='group' AND receiver=? ORDER BY createdAt ASC LIMIT 800`,
      [chat]
    );
    return sendMessagesWithUsers(res, rows, me);
  }

  if (chat === "support") {
    const rows = await dbAll(
      `SELECT * FROM messages WHERE chatType='support' AND ((sender=? AND receiver='support') OR (sender='support' AND receiver=?)) ORDER BY createdAt ASC LIMIT 500`,
      [me, me]
    );
    return sendMessagesWithUsers(res, rows, me);
  }

  const other = chat;
  const rows = await dbAll(
    `
    SELECT * FROM messages
    WHERE chatType='private'
      AND ((sender=? AND receiver=?) OR (sender=? AND receiver=?))
    ORDER BY createdAt ASC
    LIMIT 800
    `,
    [me, other, other, me]
  );
  sendMessagesWithUsers(res, rows, me);
});

async function canReadMessage(row, username) {
  if (!row) return false;
  if (row.chatType === "global") return true;
  if (row.chatType === "private" || row.chatType === "support") return row.sender === username || row.receiver === username;
  if (row.chatType === "group") return !!(await isMember(Number(String(row.receiver).slice(6)), username));
  return false;
}

app.delete("/api/messages/:id", verifyAuth, (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;

  db.get(`SELECT * FROM messages WHERE id=?`, [id], (err, row) => {
    if (!row) return res.status(404).json({ ok: false, error: "Не найдено" });
    if (row.sender !== me) return res.status(403).json({ ok: false, error: "Можно удалить только своё" });

    db.run(`DELETE FROM messages WHERE id=?`, [id], async (e2) => {
      if (e2) return res.status(500).json({ ok: false, error: "Ошибка удаления" });

      dbRun(`DELETE FROM message_reads WHERE messageId=?`, [id]).catch(() => {});
      await broadcastDelete(row, id);
      res.json({ ok: true });
    });
  });
});

app.post("/api/messages/:id/save", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row || !(await canReadMessage(row, me))) return res.status(404).json({ ok: false, error: "Сообщение не найдено" });

  if (row.sender !== me && row.sender !== "support") {
    const senderUser = await dbGet(`SELECT username, settings FROM users WHERE username=?`, [row.sender]);
    if (senderUser && !(await isAllowedByPrivacy(senderUser, me, "forwardPrivacy"))) {
      return res.status(403).json({ ok: false, error: "Автор запретил пересылку своих сообщений" });
    }
  }

  if (row.viewOnce) return res.status(400).json({ ok: false, error: "Сообщение на один просмотр нельзя сохранять" });
  if (req.body.text != null && (row.mediaType || "text") === "text") row.text = cleanMsgText(req.body.text);
  else if (isE2EText(row.text)) return res.status(400).json({ ok: false, error: "Обнови страницу, чтобы сохранять зашифрованные сообщения" });

  const createdAt = now();
  const forwardedFrom = row.sender === me ? "" : row.sender;
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, forwardedFrom, duration)
     VALUES ('private',?,?,?,?,?,?,?,?,?,?)`,
    [me, me, row.text || "", row.mediaType || "text", row.mediaUrl || "", createdAt, row.fileName || "", Number(row.fileSize || 0), forwardedFrom, Number(row.duration || 0)]
  );
  const msg = {
    duration: Number(row.duration || 0),
    id: result.lastID, chatType: "private", sender: me, receiver: me, text: row.text || "",
    mediaType: row.mediaType || "text", mediaUrl: row.mediaUrl || "", createdAt,
    fileName: row.fileName || "", fileSize: Number(row.fileSize || 0), forwardedFrom
  };
  await broadcastMessage(msg);
  res.json({ ok: true });
});

app.post("/api/messages/:id/list-toggle", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const itemIndex = Number(req.body.itemIndex);
  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row || row.mediaType !== "list") return res.status(404).json({ ok: false, error: "Список не найден" });

  if (!(await canReadMessage(row, req.user.username))) return res.status(403).json({ ok: false, error: "Нет доступа" });

  let list;
  try { list = JSON.parse(row.text); } catch { return res.status(500).json({ ok: false, error: "Повреждённые данные" }); }
  if (!list.items || !list.items[itemIndex]) return res.status(400).json({ ok: false, error: "Неверный пункт" });

  list.items[itemIndex].checked = !list.items[itemIndex].checked;
  await dbRun(`UPDATE messages SET text=? WHERE id=?`, [JSON.stringify(list), id]);

  await broadcastToChat(row.chatType, row.receiver, row.sender, { type: "listUpdated", id, list });
  res.json({ ok: true, list });
});

// ---------------- UPLOAD (фото, видео, голосовые, ЛЮБЫЕ файлы) ----------------
app.post("/api/upload", verifyAuth, singleUpload("file"), async (req, res) => {
  const me = req.user.username;

  if (req.user.muted) return res.status(403).json({ ok: false, error: "Тебе временно запрещено отправлять сообщения" });

  const receiver = resolveAlias(String(req.body.receiver || "global").replace(/^@+/, "").toLowerCase());
  const denied = await spam.check(req.user.username, receiver, req.body.text || req.body.caption);
  if (denied) return res.status(429).json({ ok: false, error: denied });
  const chatType = resolveChatType(receiver);
  const text = String(req.body.text || "").trim().slice(0, 2000);

  if (!req.file) return res.status(400).json({ ok: false, error: "Нет файла" });

  const perm = await canPostTo(chatType, receiver, me);
  if (!perm.canPost) return res.status(403).json({ ok: false, error: perm.error || "Нет доступа", gated: !!perm.gated });

  let mediaType = guessMediaType(req.file.mimetype);
  // кружочек (видео-сообщение как в Telegram) — тот же /api/upload, но с пометкой kind=round
  if (String(req.body.kind || "") === "round" && mediaType === "video") mediaType = "round";

  const fileName = decodeFileName(req.file.originalname);
  const fileSize = req.file.size || req.file.buffer.length;
  const mediaUrl = await saveUploadedFile(req.file.buffer, req.file.mimetype, "msg", fileName);

  // длительность записи (сек) — её знает только устройство: в файле webm её часто нет
  const duration = Math.max(0, Math.min(3600, Math.round(Number(req.body.duration) || 0)));
  // «один просмотр» — только кружочки в личном чате с другим человеком
  const viewOnce = String(req.body.viewOnce || "") === "1" && mediaType === "round" && chatType === "private" && receiver !== me ? 1 : 0;

  const createdAt = now();
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, duration, viewOnce)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [chatType, me, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, duration, viewOnce]
  );

  const msg = { id: result.lastID, chatType, sender: me, receiver, text, mediaType, mediaUrl, createdAt, fileName, fileSize, forwardedFrom: "", duration, viewOnce, viewOnceOpened: 0 };
  await broadcastMessage(msg);
  res.json({ ok: true, message: msg });
});

// ---------------- STORIES ----------------
app.get("/api/stories", verifyAuth, async (req, res) => {
  cleanupStories();
  res.json({ ok: true, stories: await fetchVisibleStories(req.user.username) });
});

// ---------------- ЛЕНТА РЕКОМЕНДАЦИЙ (вкладка «Сторис») ----------------
// Подборка под конкретного зрителя. Смотрим, как он вёл себя раньше:
//   • досмотрел / смотрел долго / лайкнул  → автор «зацепил», его истории поднимаются;
//   • пролистал за секунду / дизлайкнул    → автор опускается, показываем другое.
// Плюс общая популярность истории, свежесть и продвижение по секретному коду.
const WATCH_ENGAGED_MS = 5000;  // смотрел 5+ секунд — история зацепила
const WATCH_SKIPPED_MS = 1500;  // пролистал быстрее 1.5 секунды — не зашло

app.get("/api/stories/feed", verifyAuth, async (req, res) => {
  cleanupStories();
  const me = req.user.username;
  const t = now();
  const stories = await fetchVisibleStories(me);

  const [history, myLikes, promos, watchAvg] = await Promise.all([
    dbAll(
      `SELECT sv.storyId, sv.watchMs, s.owner
       FROM story_views sv JOIN stories s ON s.id=sv.storyId
       WHERE sv.viewer=? ORDER BY sv.viewedAt DESC LIMIT 500`,
      [me]
    ),
    dbAll(
      `SELECT l.value, s.owner FROM story_likes l JOIN stories s ON s.id=l.storyId WHERE l.username=?`,
      [me]
    ),
    dbAll(`SELECT storyId, MAX(tier) AS tier FROM story_promos WHERE expiresAt > ? GROUP BY storyId`, [t]),
    dbAll(`SELECT storyId, AVG(watchMs) AS avgMs FROM story_views WHERE watchMs > 0 GROUP BY storyId`)
  ]);

  // Отношение зрителя к каждому автору
  const affinity = new Map();
  const bump = (owner, v) => {
    const a = affinity.get(owner) || { sum: 0, n: 0 };
    a.sum += v; a.n += 1;
    affinity.set(owner, a);
  };
  const seen = new Set();
  for (const h of history) {
    seen.add(h.storyId);
    const ms = Number(h.watchMs || 0);
    if (ms >= WATCH_ENGAGED_MS) bump(h.owner, 1);
    else if (ms > 0 && ms < WATCH_SKIPPED_MS) bump(h.owner, -1);
    else if (ms > 0) bump(h.owner, 0.2);
  }
  for (const l of myLikes) bump(l.owner, l.value === 1 ? 2 : -2);

  const promoTier = new Map(promos.map(p => [p.storyId, Number(p.tier)]));
  const avgWatch = new Map(watchAvg.map(w => [w.storyId, Number(w.avgMs || 0)]));

  for (const s of stories) {
    const a = affinity.get(s.owner);
    const aff = a ? a.sum / Math.sqrt(a.n + 1) : 0;                 // примерно −3…+3
    const ageDays = Math.max(0, (t - s.createdAt) / 86400000);
    const tier = promoTier.get(s.id) || 0;
    const isSeen = seen.has(s.id);

    let score = 0;
    score += aff * 12;                                               // личная подборка
    score += Math.min((avgWatch.get(s.id) || 0) / 1000, 10);         // насколько история удерживает людей
    score += Math.log1p(Number(s.viewCount)) * 2;
    score += Number(s.likeCount) * 1.5 - Number(s.dislikeCount) * 1.5;
    score += Number(s.commentCount) + Number(s.repostCount) * 2;
    score += Math.max(0, 10 - ageDays * 2);                          // свежее — выше
    if (isSeen) score -= 40;                                         // уже видел — в конец
    if (tier && !isSeen && s.owner !== me) score += 1000 * tier;     // продвижение по коду

    s.promoted = tier > 0;
    s._score = score;
  }

  stories.sort((x, y) => y._score - x._score || y.createdAt - x.createdAt);
  stories.forEach(s => { delete s._score; });
  res.json({ ok: true, stories });
});

// Сколько миллисекунд зритель смотрел историю (шлёт клиент, когда листает дальше)
app.post("/api/stories/:id/watch", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const ms = Math.max(0, Math.min(120000, Math.round(Number(req.body.ms) || 0)));
  if (!ms) return res.json({ ok: true });

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=?`, [id]);
  if (!story) return res.status(404).json({ ok: false, error: "Не найдена" });
  if (story.owner === me) return res.json({ ok: true });

  await dbRun(
    `INSERT INTO story_views (storyId, viewer, viewedAt, reaction, reactedAt, watchMs) VALUES (?,?,?,'',0,?)
     ON CONFLICT(storyId, viewer) DO UPDATE SET watchMs = MIN(600000, watchMs + excluded.watchMs)`,
    [id, me, now(), ms]
  );
  res.json({ ok: true });
});

// Сколько продвижений осталось на этой неделе
app.get("/api/stories/promo/quota", verifyAuth, async (req, res) => {
  const used = await storyPromoUsed(req.user.username);
  res.json({ ok: true, used, limit: STORY_PROMO_LIMIT, vipLimit: STORY_PROMO_VIP_LIMIT });
});

// Продвинуть свою историю в рекомендации по секретному коду
app.post("/api/stories/:id/promote", verifyAuth, rateLimit(10, 60 * 1000), async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const code = String(req.body.code || "").trim();

  const vip = STORY_PROMO_VIP_CODES.includes(code);
  if (!vip && !STORY_PROMO_CODES.includes(code)) {
    return res.status(400).json({ ok: false, error: "Неверный секретный код" });
  }

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=? AND expiresAt > ?`, [id, now()]);
  if (!story) return res.status(404).json({ ok: false, error: "История не найдена" });
  if (story.owner !== me) return res.status(403).json({ ok: false, error: "Продвигать можно только свою историю" });

  const active = await dbGet(`SELECT id FROM story_promos WHERE storyId=? AND expiresAt > ?`, [id, now()]);
  if (active) return res.status(400).json({ ok: false, error: "Эта история уже в рекомендациях" });

  const limit = vip ? STORY_PROMO_VIP_LIMIT : STORY_PROMO_LIMIT;
  const used = await storyPromoUsed(me);
  if (used >= limit) {
    return res.status(429).json({
      ok: false,
      error: vip
        ? `Лимит исчерпан: ${STORY_PROMO_VIP_LIMIT} продвижений в неделю`
        : `Лимит исчерпан: с этим кодом можно ${STORY_PROMO_LIMIT} раза в неделю`
    });
  }

  const t = now();
  await dbRun(
    `INSERT INTO story_promos (storyId, owner, tier, createdAt, expiresAt) VALUES (?,?,?,?,?)`,
    [id, me, vip ? 2 : 1, t, t + STORY_PROMO_DURATION_MS]
  );
  res.json({ ok: true, used: used + 1, limit, left: limit - used - 1, until: t + STORY_PROMO_DURATION_MS });
});

app.get("/api/stories/user/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const me = req.user.username;
  const owner = await dbGet(`SELECT username, settings FROM users WHERE username=? AND banned=0`, [u]);
  if (!owner) return res.status(404).json({ ok: false, error: "Не найден" });

  if (!(await isAllowedByPrivacy(owner, me, "storyPrivacy"))) {
    return res.json({ ok: true, stories: [] });
  }

  const rows = await dbAll(
    `
    SELECT s.*, COALESCE(sv.reaction, '') AS myReaction,
           COALESCE((SELECT value FROM story_likes ml WHERE ml.storyId=s.id AND ml.username=?), 0) AS myLike,
           ${STORY_COUNTS_SQL}
    FROM stories s
    LEFT JOIN story_views sv ON sv.storyId=s.id AND sv.viewer=?
    WHERE s.owner=? AND s.expiresAt > ?
    ORDER BY s.createdAt DESC LIMIT 50
    `,
    [me, me, u, now()]
  );
  res.json({ ok: true, stories: rows });
});

app.get("/api/stories/mine", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `
    SELECT s.*, 0 AS myLike,
           ${STORY_COUNTS_SQL}
    FROM stories s
    WHERE s.owner=? ORDER BY s.createdAt DESC LIMIT 500
    `,
    [req.user.username]
  );
  const withStatus = rows.map(s => ({ ...s, active: s.expiresAt > now() }));
  res.json({ ok: true, stories: withStatus });
});

// Общая аналитика по всем моим историям (вкладка «Профиль»)
app.get("/api/stories/mine/stats", verifyAuth, async (req, res) => {
  const me = req.user.username;
  const mine = `(SELECT id FROM stories WHERE owner=?)`;
  const one = async (sql, params) => Number(((await dbGet(sql, params)) || {}).c || 0);

  const [storiesCount, views, uniqueViewers, likes, dislikes, comments, reposts, reactions] = await Promise.all([
    one(`SELECT COUNT(*) AS c FROM stories WHERE owner=?`, [me]),
    one(`SELECT COUNT(*) AS c FROM story_views WHERE storyId IN ${mine}`, [me]),
    one(`SELECT COUNT(DISTINCT viewer) AS c FROM story_views WHERE storyId IN ${mine}`, [me]),
    one(`SELECT COUNT(*) AS c FROM story_likes WHERE value=1 AND storyId IN ${mine}`, [me]),
    one(`SELECT COUNT(*) AS c FROM story_likes WHERE value=-1 AND storyId IN ${mine}`, [me]),
    one(`SELECT COUNT(*) AS c FROM story_comments WHERE storyId IN ${mine}`, [me]),
    one(`SELECT COUNT(*) AS c FROM stories WHERE repostOfId IN ${mine}`, [me]),
    one(`SELECT COUNT(*) AS c FROM story_views WHERE reaction<>'' AND storyId IN ${mine}`, [me])
  ]);

  const top = await dbGet(
    `SELECT s.id, s.text, s.mediaType, s.mediaUrl, s.createdAt,
            (SELECT COUNT(*) FROM story_views v WHERE v.storyId=s.id) AS viewCount
     FROM stories s WHERE s.owner=? ORDER BY viewCount DESC, s.createdAt DESC LIMIT 1`,
    [me]
  );

  res.json({
    ok: true,
    stats: { storiesCount, views, uniqueViewers, likes, dislikes, comments, reposts, reactions },
    top: top && top.viewCount > 0 ? top : null
  });
});

app.delete("/api/stories/:id", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const row = await dbGet(`SELECT * FROM stories WHERE id=?`, [id]);
  if (!row) return res.status(404).json({ ok: false, error: "Не найдена" });
  if (row.owner !== req.user.username) return res.status(403).json({ ok: false, error: "Можно удалить только свою историю" });

  await dbRun(`DELETE FROM stories WHERE id=?`, [id]);
  await dbRun(`DELETE FROM story_views WHERE storyId=?`, [id]);
  await dbRun(`DELETE FROM story_comments WHERE storyId=?`, [id]);
  await dbRun(`DELETE FROM story_likes WHERE storyId=?`, [id]);
  await dbRun(`UPDATE story_promos SET expiresAt=0 WHERE storyId=?`, [id]);
  res.json({ ok: true });
});

// ---------------- ПРОСМОТРЫ И РЕАКЦИИ НА ИСТОРИИ ----------------

// Отмечаем историю как просмотренную (вызывается при открытии чужой сторис)
app.post("/api/stories/:id/view", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=?`, [id]);
  if (!story) return res.status(404).json({ ok: false, error: "Не найдена" });
  if (story.owner === me) return res.json({ ok: true }); // свою сторис не считаем просмотром

  const existing = await dbGet(`SELECT storyId FROM story_views WHERE storyId=? AND viewer=?`, [id, me]);
  if (!existing) {
    await dbRun(
      `INSERT INTO story_views (storyId, viewer, viewedAt, reaction, reactedAt) VALUES (?,?,?,'',0)`,
      [id, me, now()]
    );
  }
  res.json({ ok: true });
});

// Поставить/поменять реакцию (любой эмодзи) на чужую историю
app.post("/api/stories/:id/react", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const reaction = cleanEmojiStatus(req.body.reaction);
  if (!reaction) return res.status(400).json({ ok: false, error: "Пустая реакция" });

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=? AND expiresAt > ?`, [id, now()]);
  if (!story) return res.status(404).json({ ok: false, error: "История не найдена или уже истекла" });
  if (story.owner === me) return res.status(400).json({ ok: false, error: "Нельзя ставить реакцию на свою историю" });

  const t = now();
  await dbRun(
    `INSERT INTO story_views (storyId, viewer, viewedAt, reaction, reactedAt) VALUES (?,?,?,?,?)
     ON CONFLICT(storyId, viewer) DO UPDATE SET
       reaction=excluded.reaction,
       reactedAt=excluded.reactedAt`,
    [id, me, t, reaction, t]
  );

  const viewer = await dbGet(`SELECT displayName FROM users WHERE username=?`, [me]);
  wsSendToUser(story.owner, {
    type: "storyReaction",
    storyId: id,
    from: me,
    fromDisplayName: (viewer && viewer.displayName) || me,
    reaction
  });
  sendPushToUser(story.owner, {
    title: "Реакция на историю",
    body: `${reaction} @${me} отреагировал(а) на твою историю`,
    url: "/chat.html"
  }).catch(() => {});

  res.json({ ok: true, reaction });
});

// Убрать свою реакцию с истории
app.delete("/api/stories/:id/react", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  await dbRun(`UPDATE story_views SET reaction='', reactedAt=0 WHERE storyId=? AND viewer=?`, [id, me]);
  res.json({ ok: true });
});

// Список тех, кто посмотрел историю (и их реакции) — видит только автор
app.get("/api/stories/:id/viewers", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=?`, [id]);
  if (!story) return res.status(404).json({ ok: false, error: "Не найдена" });
  if (story.owner !== me) return res.status(403).json({ ok: false, error: "Список просмотров видит только автор истории" });

  const rows = await dbAll(
    `
    SELECT sv.viewer AS username, sv.viewedAt, sv.reaction, sv.reactedAt,
           u.displayName, u.avatarUrl, u.verified
    FROM story_views sv
    LEFT JOIN users u ON u.username = sv.viewer
    WHERE sv.storyId=?
    ORDER BY (sv.reaction <> '') DESC, sv.reactedAt DESC, sv.viewedAt DESC
    `,
    [id]
  );
  res.json({ ok: true, viewers: rows, count: rows.length });
});

// ---------------- ЛАЙКИ / ДИЗЛАЙКИ ИСТОРИЙ ----------------
// value: 1 — лайк, -1 — дизлайк. Повторное нажатие на то же самое — снять оценку.
app.post("/api/stories/:id/like", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  const value = Number(req.body.value) === -1 ? -1 : 1;

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=? AND expiresAt > ?`, [id, now()]);
  if (!story) return res.status(404).json({ ok: false, error: "История не найдена или уже истекла" });

  const existing = await dbGet(`SELECT value FROM story_likes WHERE storyId=? AND username=?`, [id, me]);
  let myLike = value;
  if (existing && existing.value === value) {
    await dbRun(`DELETE FROM story_likes WHERE storyId=? AND username=?`, [id, me]);
    myLike = 0;
  } else {
    await dbRun(
      `INSERT INTO story_likes (storyId, username, value, createdAt) VALUES (?,?,?,?)
       ON CONFLICT(storyId, username) DO UPDATE SET value=excluded.value, createdAt=excluded.createdAt`,
      [id, me, value, now()]
    );
  }

  const counts = await dbGet(
    `SELECT COALESCE(SUM(CASE WHEN value=1 THEN 1 ELSE 0 END),0) AS likeCount,
            COALESCE(SUM(CASE WHEN value=-1 THEN 1 ELSE 0 END),0) AS dislikeCount
     FROM story_likes WHERE storyId=?`,
    [id]
  );

  if (myLike !== 0 && story.owner !== me) {
    wsSendToUser(story.owner, { type: "storyLike", storyId: id, from: me, value: myLike });
    if (myLike === 1) {
      sendPushToUser(story.owner, {
        title: "Лайк на историю",
        body: `👍 @${me} оценил(а) твою историю`,
        url: "/chat.html"
      }).catch(() => {});
    }
  }

  res.json({ ok: true, myLike, likeCount: Number(counts.likeCount), dislikeCount: Number(counts.dislikeCount) });
});

// Полная статистика истории — видит только автор:
// кто посмотрел, кто лайкнул / дизлайкнул, кто прокомментировал, кто репостнул.
app.get("/api/stories/:id/stats", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=?`, [id]);
  if (!story) return res.status(404).json({ ok: false, error: "Не найдена" });
  if (story.owner !== me) return res.status(403).json({ ok: false, error: "Статистику видит только автор истории" });

  const [viewers, likes, comments, reposts] = await Promise.all([
    dbAll(
      `SELECT sv.viewer AS username, sv.viewedAt, sv.reaction, u.displayName, u.avatarUrl, u.verified
       FROM story_views sv LEFT JOIN users u ON u.username=sv.viewer
       WHERE sv.storyId=? ORDER BY (sv.reaction <> '') DESC, sv.viewedAt DESC`,
      [id]
    ),
    dbAll(
      `SELECT l.username, l.value, l.createdAt, u.displayName, u.avatarUrl, u.verified
       FROM story_likes l LEFT JOIN users u ON u.username=l.username
       WHERE l.storyId=? ORDER BY l.createdAt DESC`,
      [id]
    ),
    dbAll(
      `SELECT sc.id, sc.username, sc.text, sc.createdAt, u.displayName, u.avatarUrl, u.verified
       FROM story_comments sc LEFT JOIN users u ON u.username=sc.username
       WHERE sc.storyId=? ORDER BY sc.createdAt DESC LIMIT 300`,
      [id]
    ),
    dbAll(
      `SELECT r.owner AS username, r.createdAt, u.displayName, u.avatarUrl, u.verified
       FROM stories r LEFT JOIN users u ON u.username=r.owner
       WHERE r.repostOfId=? ORDER BY r.createdAt DESC`,
      [id]
    )
  ]);

  res.json({
    ok: true,
    viewers,
    likes: likes.filter(l => l.value === 1),
    dislikes: likes.filter(l => l.value === -1),
    comments,
    reposts
  });
});

// ---------------- КОММЕНТАРИИ К ИСТОРИЯМ ----------------
app.get("/api/stories/:id/comments", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const story = await dbGet(`SELECT id FROM stories WHERE id=?`, [id]);
  if (!story) return res.status(404).json({ ok: false, error: "Не найдена" });

  const rows = await dbAll(
    `
    SELECT sc.id, sc.username, sc.text, sc.createdAt, u.displayName, u.avatarUrl, u.verified
    FROM story_comments sc
    LEFT JOIN users u ON u.username = sc.username
    WHERE sc.storyId=?
    ORDER BY sc.createdAt ASC LIMIT 300
    `,
    [id]
  );
  res.json({ ok: true, comments: rows });
});

// Удалить комментарий может автор истории (любой комментарий под ней) или тот, кто его написал
app.delete("/api/stories/:id/comments/:commentId", verifyAuth, async (req, res) => {
  const storyId = Number(req.params.id), cid = Number(req.params.commentId);
  const me = req.user.username;
  const c = await dbGet(`SELECT sc.id, sc.username, s.owner FROM story_comments sc LEFT JOIN stories s ON s.id=sc.storyId WHERE sc.id=? AND sc.storyId=?`, [cid, storyId]);
  if (!c) return res.status(404).json({ ok: false, error: "Комментарий не найден" });
  if (c.username !== me && c.owner !== me) return res.status(403).json({ ok: false, error: "Удалять комментарии может только автор истории" });
  await dbRun(`DELETE FROM story_comments WHERE id=?`, [cid]);
  res.json({ ok: true });
});

app.post("/api/stories/:id/comments", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  if (req.user.muted) return res.status(403).json({ ok: false, error: "Тебе временно запрещено писать комментарии" });
  const text = String(req.body.text || "").trim().slice(0, 300);
  if (!text) return res.status(400).json({ ok: false, error: "Пустой комментарий" });

  const story = await dbGet(`SELECT id, owner FROM stories WHERE id=? AND expiresAt > ?`, [id, now()]);
  if (!story) return res.status(404).json({ ok: false, error: "История не найдена или уже истекла" });

  const createdAt = now();
  const result = await dbRun(
    `INSERT INTO story_comments (storyId, username, text, createdAt) VALUES (?,?,?,?)`,
    [id, me, text, createdAt]
  );
  const comment = { id: result.lastID, storyId: id, username: me, text, createdAt };

  if (story.owner !== me) {
    const commenter = await dbGet(`SELECT displayName FROM users WHERE username=?`, [me]);
    wsSendToUser(story.owner, {
      type: "storyComment",
      storyId: id,
      from: me,
      fromDisplayName: (commenter && commenter.displayName) || me,
      text
    });
    sendPushToUser(story.owner, {
      title: "Комментарий к истории",
      body: `@${me}: ${text}`,
      url: "/chat.html"
    }).catch(() => {});
  }

  res.json({ ok: true, comment });
});

// ---------------- РЕПОСТ ИСТОРИИ ----------------
app.post("/api/stories/:id/repost", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const me = req.user.username;
  if (req.user.muted) return res.status(403).json({ ok: false, error: "Тебе временно запрещено публиковать сторис" });

  const story = await dbGet(`SELECT * FROM stories WHERE id=? AND expiresAt > ?`, [id, now()]);
  if (!story) return res.status(404).json({ ok: false, error: "История не найдена или уже истекла" });
  if (story.owner === me) return res.status(400).json({ ok: false, error: "Нельзя репостить свою же историю" });

  const owner = await dbGet(`SELECT username, settings FROM users WHERE username=? AND banned=0`, [story.owner]);
  if (!owner || !(await isAllowedByPrivacy(owner, me, "storyPrivacy"))) {
    return res.status(403).json({ ok: false, error: "Нет доступа к этой истории" });
  }

  const createdAt = now();
  const expiresAt = createdAt + 100 * 365 * 24 * 60 * 60 * 1000;
  const originOwner = story.repostOfOwner || story.owner;
  const originId = story.repostOfId || story.id;

  const result = await dbRun(
    `INSERT INTO stories (owner,text,mediaType,mediaUrl,createdAt,expiresAt,repostOfId,repostOfOwner)
     VALUES (?,?,?,?,?,?,?,?)`,
    [me, story.text, story.mediaType, story.mediaUrl, createdAt, expiresAt, originId, originOwner]
  );

  if (originOwner !== me) {
    const reposter = await dbGet(`SELECT displayName FROM users WHERE username=?`, [me]);
    wsSendToUser(originOwner, {
      type: "storyRepost",
      storyId: originId,
      from: me,
      fromDisplayName: (reposter && reposter.displayName) || me
    });
    sendPushToUser(originOwner, {
      title: "Репост истории",
      body: `@${me} репостнул(а) твою историю`,
      url: "/chat.html"
    }).catch(() => {});
  }

  res.json({ ok: true, id: result.lastID });
});

app.post("/api/stories", verifyAuth, singleUpload("story"), async (req, res) => {
  const me = req.user.username;
  if (req.user.muted) return res.status(403).json({ ok: false, error: "Тебе временно запрещено публиковать сторис" });

  const text = String(req.body.text || "").trim().slice(0, 120);

  const createdAt = now();
  const expiresAt = createdAt + 100 * 365 * 24 * 60 * 60 * 1000; // сторис больше не удаляется сама — «вечная» (100 лет)

  let mediaType = "text";
  let mediaUrl = "";

  if (req.file) {
    mediaType = guessMediaType(req.file.mimetype);
    if (mediaType !== "image" && mediaType !== "video") {
      return res.status(400).json({ ok: false, error: "В сторис можно только фото или видео" });
    }
    mediaUrl = await saveUploadedFile(req.file.buffer, req.file.mimetype, "story");
  }

  if (!text && !mediaUrl) return res.status(400).json({ ok: false, error: "Сторис пустая" });

  db.run(
    `INSERT INTO stories (owner,text,mediaType,mediaUrl,createdAt,expiresAt) VALUES (?,?,?,?,?,?)`,
    [me, text, mediaType, mediaUrl, createdAt, expiresAt],
    function (err) {
      if (err) return res.status(500).json({ ok: false, error: "Ошибка сторис" });
      res.json({ ok: true, id: this.lastID });
    }
  );
});

// ---------------- GIFTS ----------------
app.get("/api/gifts/:username", verifyAuth, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const rows = await dbAll(
    `SELECT sender, emoji, createdAt FROM gifts WHERE recipient=? ORDER BY createdAt DESC LIMIT 100`,
    [u]
  );
  res.json({ ok: true, gifts: rows });
});

app.post("/api/gifts/send", verifyAuth, rateLimit(30, 60 * 1000), async (req, res) => {
  const recipient = String(req.body.recipient || "").replace(/^@+/, "").toLowerCase();
  const emoji = String(req.body.emoji || "");
  const code = String(req.body.code || "").trim();

  if (!GIFT_EMOJIS.includes(emoji)) return res.status(400).json({ ok: false, error: "Недопустимый подарок" });
  if (recipient === req.user.username) return res.status(400).json({ ok: false, error: "Нельзя подарить самому себе" });
  const denied = await spam.check(req.user.username, recipient, "");
  if (denied) return res.status(429).json({ ok: false, error: denied });

  const target = await dbGet(`SELECT username, settings FROM users WHERE username=? AND banned=0`, [recipient]);
  if (!target) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

  if (await isBlocked(recipient, req.user.username)) {
    return res.status(403).json({ ok: false, error: "Недоступно" });
  }
  if (!(await isAllowedByPrivacy(target, req.user.username, "giftsPrivacy"))) {
    return res.status(403).json({ ok: false, error: "Этот пользователь ограничил получение подарков" });
  }

  const codeOk = code && GIFT_SECRET_CODES.includes(code);
  if (!isGiftDay() && !codeOk) {
    return res.status(403).json({ ok: false, error: "Подарки бесплатно — только по пятницам, либо по секретному коду" });
  }

  const createdAt = now();
  await dbRun(
    `INSERT INTO gifts (sender, recipient, emoji, createdAt) VALUES (?,?,?,?)`,
    [req.user.username, recipient, emoji, createdAt]
  );

  // Подарок также приходит обычным сообщением в чат — красивая рамка на клиенте (mediaType 'gift')
  const giftText = JSON.stringify({ emoji });
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt) VALUES ('private',?,?,?,?,?,?)`,
    [req.user.username, recipient, giftText, "gift", "", createdAt]
  );
  const msg = {
    id: result.lastID, chatType: "private", sender: req.user.username, receiver: recipient,
    text: giftText, mediaType: "gift", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: ""
  };
  await broadcastMessage(msg);
  wsSendToUser(recipient, { type: "giftReceived", from: req.user.username, emoji });
  res.json({ ok: true });
});

// ---------------- BIRTHDAYS ----------------
app.get("/api/birthdays/today", verifyAuth, (req, res) => {
  const t = localToday();

  db.all(
    `SELECT username, displayName, avatarUrl
     FROM users
     WHERE substr(birthDate,6,2)=? AND substr(birthDate,9,2)=? AND banned=0`,
    [t.mm, t.dd],
    (err, rows) => res.json({ ok: true, list: rows || [], today: `${t.mm}-${t.dd}` })
  );
});

async function birthdayContacts(username) {
  const rows = await dbAll(
    `
    SELECT DISTINCT other FROM (
      SELECT CASE WHEN sender=? THEN receiver ELSE sender END AS other
      FROM messages WHERE chatType='private' AND (sender=? OR receiver=?)
      UNION SELECT owner AS other FROM friends WHERE friend=?
      UNION SELECT friend AS other FROM friends WHERE owner=?
    ) WHERE other != ?
    LIMIT 500
    `,
    [username, username, username, username, username, username]
  );
  return rows.map(r => r.other).filter(Boolean);
}

async function runBirthdayJob() {
  try {
    const t = localToday();
    const rows = await dbAll(
      `SELECT username, displayName FROM users WHERE substr(birthDate,6,2)=? AND substr(birthDate,9,2)=? AND banned=0`,
      [t.mm, t.dd]
    );
    for (const u of rows) {
      const done = await dbGet(`SELECT 1 FROM birthday_log WHERE username=? AND year=?`, [u.username, t.yyyy]);
      if (done) continue;
      await dbRun(`INSERT OR IGNORE INTO birthday_log (username, year, createdAt) VALUES (?,?,?)`, [u.username, t.yyyy, now()]);

      const name = u.displayName || u.username;
      await sendSupportMessage(
        u.username,
        `🎉 С днём рождения, ${name}! Команда Zumo желает тебе счастья, здоровья и исполнения всех желаний! 🎂🎈`
      );

      const contacts = await birthdayContacts(u.username);
      for (const c of contacts) {
        wsSendToUser(c, { type: "birthday", username: u.username, displayName: name });
        if (!isOnline(c)) {
          sendPushToUser(c, { title: "🎂 День рождения", body: `Сегодня день рождения у ${name} — поздравь!`, url: "/chat.html" }).catch(() => {});
        }
      }
    }
  } catch (e) {
    console.error("[BIRTHDAY] job failed:", e.message);
  }
}

const TOS_REMINDER_INTERVAL_MS = 2 * 24 * 60 * 60 * 1000; // раз в 2 дня
const TOS_REMINDER_TEXT =
  "📋 Пожалуйста, согласитесь с нашей Политикой условий (Условия использования и Политика конфиденциальности), " +
  "чтобы продолжать пользоваться Zumo без ограничений. Это можно сделать в Настройки → Аккаунт → " +
  "Политика использования → «Принять».";

async function runTosReminderJob() {
  try {
    const cutoff = now() - TOS_REMINDER_INTERVAL_MS;
    const rows = await dbAll(
      `SELECT username FROM users WHERE banned=0 AND (tosAcceptedAt IS NULL OR tosAcceptedAt=0)
       AND (lastTosReminderAt IS NULL OR lastTosReminderAt=0 OR lastTosReminderAt<?)`,
      [cutoff]
    );
    for (const u of rows) {
      await sendSupportMessage(u.username, TOS_REMINDER_TEXT);
      await dbRun(`UPDATE users SET lastTosReminderAt=? WHERE username=?`, [now(), u.username]);
    }
  } catch (e) {
    console.error("[TOS REMINDER] job failed:", e.message);
  }
}

// ================================================================
// ADMIN
// ================================================================
app.post("/api/admin/login", rateLimit(10, 5 * 60 * 1000), (req, res) => {
  const login = String(req.body.login || "");
  const password = String(req.body.password || "");

  const loginOk = timingSafeStrEqual(login, ADMIN_LOGIN);
  const passOk = timingSafeStrEqual(password, ADMIN_PASSWORD);

  if (!loginOk || !passOk) {
    return res.status(401).json({ ok: false, error: "Неверный логин или пароль" });
  }

  const token = jwt.sign({ role: "superadmin" }, EFFECTIVE_JWT_SECRET, { expiresIn: "12h" });
  res.json({ ok: true, token });
});

// Запретная зона: отдельный длинный код, который открывает чтение
// чужих переписок. Пока он не введён верно, /api/admin/messages/* отдают 403.
app.post("/api/admin/unlock-messages", verifySuperAdmin, rateLimit(8, 15 * 60 * 1000), (req, res) => {
  const code = String((req.body && req.body.code) || "");
  if (!timingSafeStrEqual(code, ADMIN_MSG_UNLOCK_CODE)) {
    return res.status(401).json({ ok: false, error: "Неверный код разблокировки" });
  }
  const token = jwt.sign({ role: "superadmin", msgUnlock: true }, EFFECTIVE_JWT_SECRET, { expiresIn: "30m" });
  res.json({ ok: true, token });
});

app.get("/api/admin/users", verifySuperAdmin, (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const where = q ? `WHERE username LIKE ?` : "";
  const params = q ? [`%${q}%`] : [];

  db.all(
    `SELECT username, displayName, avatarUrl, banned, muted, bannedUntil, mutedUntil, verified, level, createdAt FROM users ${where} ORDER BY createdAt DESC LIMIT 200`,
    params,
    (err, rows) => res.json({ ok: true, users: rows || [] })
  );
});

// Базовая карточка профиля (для бана/мута) — открывается сразу, без пин-кода.
// Личные данные (переписки/сессии/контакты/удаление аккаунта) — через отдельные,
// закрытые кодом эндпоинты ниже.
app.get("/api/admin/user/:username", verifySuperAdmin, (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  db.get(
    `SELECT username, displayName, bio, avatarUrl, birthDate, banned, muted, bannedUntil, mutedUntil, banReason, muteReason, verified, level, createdAt, lastSeen FROM users WHERE username=?`,
    [u],
    async (err, row) => {
      if (!row) return res.status(404).json({ ok: false, error: "Не найден" });
      applySanctionExpiry(row);
      const openReports = await dbGet(`SELECT COUNT(*) AS c FROM reports WHERE targetOwner=? AND status='open'`, [row.username]);
      res.json({ ok: true, user: { ...row, online: isOnline(row.username), rating: await ratingOf(row.username, null), openReports: openReports.c } });
    }
  );
});

app.get("/api/admin/user/:username/overview", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());

  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Не найден" });

  const partners = await dbAll(
    `
    SELECT other AS username, MAX(createdAt) AS lastAt, COUNT(*) AS total
    FROM (
      SELECT CASE WHEN sender=? THEN receiver ELSE sender END AS other, createdAt
      FROM messages WHERE chatType='private' AND (sender=? OR receiver=?)
    )
    GROUP BY other
    ORDER BY lastAt DESC
    `,
    [u, u, u]
  );

  const groups = await dbAll(
    `SELECT g.id, g.name, g.isChannel, gm.role
     FROM groups g JOIN group_members gm ON gm.groupId=g.id
     WHERE gm.username=?
     ORDER BY g.createdAt DESC`,
    [u]
  );

  const globalCount = await dbGet(`SELECT COUNT(*) AS c FROM messages WHERE chatType='global' AND sender=?`, [u]);

  // Личная адресная книга пользователя (кого он сохранил и как подписал) —
  // тоже личные данные, отдаём только вместе с остальным «разблокированным» обзором.
  const contacts = await dbAll(
    `SELECT username, name, note, createdAt FROM contacts WHERE owner=? ORDER BY createdAt DESC`,
    [u]
  );

  res.json({ ok: true, partners, groups, globalMessageCount: globalCount.c, contacts });
});

// Просмотр и управление сессиями — тоже личные данные пользователя
// (IP, устройство, история входов), поэтому закрыто тем же кодом
// разблокировки, что и переписки/профили.
app.get("/api/admin/sessions", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase();
  const rows = await dbAll(
    q
      ? `SELECT * FROM sessions WHERE username LIKE ? ORDER BY createdAt DESC LIMIT 200`
      : `SELECT * FROM sessions ORDER BY createdAt DESC LIMIT 200`,
    q ? [`%${q}%`] : []
  );
  const withOnline = rows.map(r => ({ ...r, online: isOnline(r.username) }));
  res.json({ ok: true, sessions: withOnline });
});

app.post("/api/admin/sessions/:id/revoke", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const id = Number(req.params.id);
  await dbRun(`UPDATE sessions SET revoked=1 WHERE id=?`, [id]);
  res.json({ ok: true });
});

app.get("/api/me/sessions", verifyAuth, async (req, res) => {
  const rows = await dbAll(`SELECT * FROM sessions WHERE username=? AND revoked=0 ORDER BY createdAt DESC LIMIT 50`, [req.user.username]);
  const withCurrent = rows.map(s => ({ ...s, current: !!req.sessionJti && s.jti === req.sessionJti }));
  res.json({ ok: true, sessions: withCurrent });
});

app.delete("/api/me/sessions/:id", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const session = await dbGet(`SELECT * FROM sessions WHERE id=?`, [id]);
  if (!session || session.username !== req.user.username) return res.status(404).json({ ok: false, error: "Сессия не найдена" });
  if (req.sessionJti && session.jti === req.sessionJti) {
    return res.status(400).json({ ok: false, error: "Это твоя текущая сессия — используй «Выйти», а не это" });
  }

  await dbRun(`UPDATE sessions SET revoked=1 WHERE id=?`, [id]);
  res.json({ ok: true });
});

// ---------------- SUPPORT ----------------
async function sendSupportMessage(username, text) {
  const createdAt = now();
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt) VALUES ('support','support',?,?,'text','',?)`,
    [username, text, createdAt]
  );
  const msg = { id: result.lastID, chatType: "support", sender: "support", receiver: username, text, mediaType: "text", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: "" };
  await broadcastMessage(msg);
  return msg;
}

app.get("/api/admin/support/conversations", verifySuperAdmin, async (req, res) => {
  const rows = await dbAll(
    `
    SELECT other AS username, MAX(createdAt) AS lastAt, COUNT(*) AS total,
           SUM(CASE WHEN sender != 'support' THEN 1 ELSE 0 END) AS fromUser
    FROM (
      SELECT CASE WHEN sender='support' THEN receiver ELSE sender END AS other, sender, createdAt
      FROM messages WHERE chatType='support'
    )
    GROUP BY other
    ORDER BY lastAt DESC
    LIMIT 100
    `
  );
  res.json({ ok: true, conversations: rows });
});

app.get("/api/admin/support/:username", verifySuperAdmin, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const rows = await dbAll(
    `SELECT * FROM messages WHERE chatType='support' AND ((sender=? AND receiver='support') OR (sender='support' AND receiver=?)) ORDER BY createdAt ASC LIMIT 500`,
    [u, u]
  );
  res.json({ ok: true, messages: rows });
});

app.post("/api/admin/support/:username/reply", verifySuperAdmin, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const text = String(req.body.text || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ ok: false, error: "Пустое сообщение" });

  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

  const msg = await sendSupportMessage(u, text);
  res.json({ ok: true, message: msg });
});

// ---------------- CONTACT REQUESTS (официальные аккаунты) ----------------
app.get("/api/admin/contact-requests", verifySuperAdmin, async (req, res) => {
  const rows = await dbAll(`SELECT * FROM contact_requests WHERE status='pending' ORDER BY createdAt ASC LIMIT 200`);
  res.json({ ok: true, requests: rows });
});

app.post("/api/admin/contact-requests/:id/approve", verifySuperAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const r = await dbGet(`SELECT * FROM contact_requests WHERE id=?`, [id]);
  if (!r || r.status !== "pending") return res.status(404).json({ ok: false, error: "Заявка не найдена" });

  await dbRun(`UPDATE contact_requests SET status='forwarded', decidedAt=? WHERE id=?`, [now(), id]);

  const fromCard = await getUserCard(r.fromUser);
  await sendSupportMessage(
    r.toUser,
    `📨 ${fromCard.displayName} (@${r.fromUser}) хочет тебе написать. Администрация проверила заявку и передала её тебе. Открой список чатов — там кнопки «Принять» и «Отклонить».`
  );
  wsSendToUser(r.toUser, { type: "contactRequest", from: r.fromUser });
  await sendSupportMessage(r.fromUser, `✅ Администрация одобрила твою заявку. Теперь решение за @${r.toUser} — ответ придёт сюда.`);
  res.json({ ok: true });
});

app.post("/api/admin/contact-requests/:id/reject", verifySuperAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const r = await dbGet(`SELECT * FROM contact_requests WHERE id=?`, [id]);
  if (!r || r.status !== "pending") return res.status(404).json({ ok: false, error: "Заявка не найдена" });

  await dbRun(`UPDATE contact_requests SET status='rejected', decidedAt=? WHERE id=?`, [now(), id]);
  await sendSupportMessage(r.fromUser, `❌ Администрация отклонила заявку на связь с @${r.toUser}.`);
  res.json({ ok: true });
});

app.get("/api/me/contact-requests", verifyAuth, async (req, res) => {
  const rows = await dbAll(
    `SELECT * FROM contact_requests WHERE toUser=? AND status='forwarded' ORDER BY createdAt ASC LIMIT 50`,
    [req.user.username]
  );
  const cards = await getUserCards(rows.map(r => r.fromUser));
  res.json({
    ok: true,
    requests: rows.map(r => ({ ...r, from: cards[r.fromUser] || { username: r.fromUser, displayName: r.fromUser } }))
  });
});

app.post("/api/me/contact-requests/:id/accept", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const r = await dbGet(`SELECT * FROM contact_requests WHERE id=?`, [id]);
  if (!r || r.toUser !== req.user.username || r.status !== "forwarded") {
    return res.status(404).json({ ok: false, error: "Заявка не найдена" });
  }

  await dbRun(`UPDATE contact_requests SET status='approved', decidedAt=? WHERE id=?`, [now(), id]);
  await dbRun(`INSERT OR IGNORE INTO dm_exceptions (owner, allowed, createdAt) VALUES (?,?,?)`, [r.toUser, r.fromUser, now()]);

  const createdAt = now();
  const text = `✉️ Через администрацию:\n${r.text}`;
  const result = await dbRun(
    `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt) VALUES ('private',?,?,?,'text','',?)`,
    [r.fromUser, r.toUser, text, createdAt]
  );
  await broadcastMessage({ id: result.lastID, chatType: "private", sender: r.fromUser, receiver: r.toUser, text, mediaType: "text", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: "" });

  await sendSupportMessage(r.fromUser, `🎉 @${r.toUser} принял(а) твою заявку. Теперь можно писать напрямую!`);
  res.json({ ok: true, from: r.fromUser });
});

app.post("/api/me/contact-requests/:id/reject", verifyAuth, async (req, res) => {
  const id = Number(req.params.id);
  const r = await dbGet(`SELECT * FROM contact_requests WHERE id=?`, [id]);
  if (!r || r.toUser !== req.user.username || r.status !== "forwarded") {
    return res.status(404).json({ ok: false, error: "Заявка не найдена" });
  }

  await dbRun(`UPDATE contact_requests SET status='rejected', decidedAt=? WHERE id=?`, [now(), id]);
  await sendSupportMessage(r.fromUser, `❌ @${r.toUser} не готов(а) сейчас переписываться.`);
  res.json({ ok: true });
});

app.get("/api/admin/messages/private/:userA/:userB", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const a = String(req.params.userA || "").replace(/^@+/, "").toLowerCase();
  const b = String(req.params.userB || "").replace(/^@+/, "").toLowerCase();

  const rows = await dbAll(
    `SELECT * FROM messages WHERE chatType='private' AND ((sender=? AND receiver=?) OR (sender=? AND receiver=?)) ORDER BY createdAt ASC LIMIT 2000`,
    [a, b, b, a]
  );
  res.json({ ok: true, messages: rows });
});

app.get("/api/admin/messages/group/:id", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const groupId = Number(req.params.id);
  const rows = await dbAll(
    `SELECT * FROM messages WHERE chatType='group' AND receiver=? ORDER BY createdAt ASC LIMIT 2000`,
    [`group:${groupId}`]
  );
  res.json({ ok: true, messages: rows });
});

app.get("/api/admin/messages/global", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const rows = await dbAll(`SELECT * FROM messages WHERE chatType='global' ORDER BY createdAt DESC LIMIT 500`);
  res.json({ ok: true, messages: rows });
});

app.delete("/api/admin/messages/:id", verifySuperAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
  if (!row) return res.status(404).json({ ok: false, error: "Не найдено" });

  await dbRun(`DELETE FROM messages WHERE id=?`, [id]);
  await broadcastDelete(row, id);
  res.json({ ok: true });
});

// Мут или бан. Тело запроса: { hours } — на сколько часов (0 или пусто — без срока, пока не снимут), { reason } — причина.
function adminSanction(kind, on) {
  const flag = kind === "ban" ? "banned" : "muted";
  const untilCol = kind === "ban" ? "bannedUntil" : "mutedUntil";
  const reasonCol = kind === "ban" ? "banReason" : "muteReason";
  return async (req, res) => {
    const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
    const body = req.body || {};
    let hours = Number(body.hours) || 0;
    if (hours < 0) hours = 0;
    if (hours > 24 * 366 * 10) hours = 0; // слишком большой срок = без срока
    const until = on && hours > 0 ? now() + Math.round(hours * 3600 * 1000) : 0;
    const reason = on ? String(body.reason || "").trim().slice(0, 200) : "";

    const r = await dbRun(`UPDATE users SET ${flag}=?, ${untilCol}=?, ${reasonCol}=? WHERE username=?`, [on ? 1 : 0, until, reason, u]);
    if (!r.changes) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

    wsSendToUser(u, { type: "sanction", kind, on: !!on, until, reason });
    if (kind === "ban" && on) setTimeout(() => closeAllConnections(u), 300);
    res.json({ ok: true, until });
  };
}

app.post("/api/admin/ban/:username", verifySuperAdmin, adminSanction("ban", true));
app.post("/api/admin/unban/:username", verifySuperAdmin, adminSanction("ban", false));
app.post("/api/admin/mute/:username", verifySuperAdmin, adminSanction("mute", true));
app.post("/api/admin/unmute/:username", verifySuperAdmin, adminSanction("mute", false));

// ---- жалобы ----
app.get("/api/admin/reports", verifySuperAdmin, async (req, res) => {
  const status = req.query.status === "closed" ? "closed" : "open";
  const rows = await dbAll(
    `SELECT r.*, u.displayName AS ownerName, u.banned AS ownerBanned, u.muted AS ownerMuted
     FROM reports r LEFT JOIN users u ON u.username=r.targetOwner
     WHERE r.status=? ORDER BY r.createdAt DESC LIMIT 300`, [status]);
  const open = await dbGet(`SELECT COUNT(*) AS c FROM reports WHERE status='open'`);
  res.json({ ok: true, reports: rows, openCount: open.c });
});
app.post("/api/admin/reports/:id/close", verifySuperAdmin, async (req, res) => {
  await dbRun(`UPDATE reports SET status='closed', resolvedAt=? WHERE id=?`, [now(), Number(req.params.id)]);
  res.json({ ok: true });
});
// удалить то, на что пожаловались (историю, комментарий или пост), и закрыть все жалобы на это
app.post("/api/admin/reports/:id/delete-content", verifySuperAdmin, async (req, res) => {
  const r = await dbGet(`SELECT * FROM reports WHERE id=?`, [Number(req.params.id)]);
  if (!r) return res.status(404).json({ ok: false, error: "Жалоба не найдена" });
  const id = Number(r.targetId);
  if (r.targetType === "story") {
    await dbRun(`DELETE FROM stories WHERE id=?`, [id]);
    await dbRun(`DELETE FROM story_views WHERE storyId=?`, [id]);
    await dbRun(`DELETE FROM story_comments WHERE storyId=?`, [id]);
    await dbRun(`DELETE FROM story_likes WHERE storyId=?`, [id]);
    await dbRun(`UPDATE story_promos SET expiresAt=0 WHERE storyId=?`, [id]);
  } else if (r.targetType === "comment") {
    await dbRun(`DELETE FROM story_comments WHERE id=?`, [id]);
  } else if (r.targetType === "post") {
    await deletePostById(id);
  } else if (r.targetType === "postcomment") {
    await dbRun(`DELETE FROM post_comments WHERE id=?`, [id]);
  } else {
    return res.status(400).json({ ok: false, error: "У этой жалобы нечего удалять — используй мут или бан" });
  }
  await dbRun(`UPDATE reports SET status='closed', resolvedAt=? WHERE targetType=? AND targetId=? AND status='open'`, [now(), r.targetType, r.targetId]);
  res.json({ ok: true });
});

// Удаление аккаунта — необратимо и затрагивает все личные данные, поэтому
// тоже закрыто кодом разблокировки (в отличие от бана/мута — это не
// повседневный инструмент модерации).
app.delete("/api/admin/delete/:username", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const exists = await dbGet(`SELECT username FROM users WHERE username=?`, [u]);
  if (!exists) return res.status(404).json({ ok: false, error: "Пользователь не найден" });

  try {
    await deleteAccountWithArchive(u, "admin");
  } catch (e) {
    console.error("[ADMIN DELETE]", e.message);
    return res.status(500).json({ ok: false, error: "Не удалось сохранить архив, аккаунт не удалён" });
  }
  closeAllConnections(u);
  res.json({ ok: true });
});

// Список удалённых аккаунтов (ещё не восстановленных) — для кнопки «Восстановить»
app.get("/api/admin/deleted-accounts", verifySuperAdmin, async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/^@+/, "").toLowerCase();
  const like = `%${q}%`;
  const rows = q
    ? await dbAll(
        `SELECT id, username, displayName, googleEmail, deletedAt, deletedBy FROM deleted_accounts
         WHERE complete=1 AND restoredAt=0 AND (username LIKE ? OR LOWER(displayName) LIKE ? OR LOWER(googleEmail) LIKE ?)
         ORDER BY deletedAt DESC LIMIT 200`, [like, like, like])
    : await dbAll(
        `SELECT id, username, displayName, googleEmail, deletedAt, deletedBy FROM deleted_accounts
         WHERE complete=1 AND restoredAt=0 ORDER BY deletedAt DESC LIMIT 200`);
  res.json({ ok: true, accounts: rows });
});

// Восстановление удалённого аккаунта — без ограничения по времени.
// Тело (необязательно): { newPassword, resetTwoFactor }
app.post("/api/admin/restore/:username", verifySuperAdmin, requireMsgUnlock, async (req, res) => {
  const u = resolveAlias(String(req.params.username || "").replace(/^@+/, "").toLowerCase());
  const archive = await dbGet(
    `SELECT * FROM deleted_accounts WHERE username=? AND complete=1 AND restoredAt=0 ORDER BY deletedAt DESC LIMIT 1`, [u]);
  if (!archive) return res.status(404).json({ ok: false, error: "Удалённый аккаунт не найден" });

  const newPassword = String(req.body.newPassword || "").trim();
  if (newPassword && newPassword.length < 6) {
    return res.status(400).json({ ok: false, error: "Пароль минимум 6 символов" });
  }

  try {
    const warnings = await restoreDeletedAccount(archive, { newPassword, resetTwoFactor: req.body.resetTwoFactor === true });
    sendSupportMessage(u, "✅ Администрация восстановила твой аккаунт. С возвращением!").catch(() => {});
    res.json({ ok: true, username: u, warnings });
  } catch (e) {
    console.error("[RESTORE]", e.message);
    res.status(400).json({ ok: false, error: e.message || "Не удалось восстановить" });
  }
});

// ================================================================
// WEBSOCKET
// ================================================================
const online = new Map();

function addOnline(username, ws) {
  if (!online.has(username)) online.set(username, new Set());
  online.get(username).add(ws);
}
function removeOnline(username, ws) {
  const set = online.get(username);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) online.delete(username);
}
function isOnline(username) {
  const set = online.get(username);
  return !!set && set.size > 0;
}
function wsSendToUser(username, payload) {
  const set = online.get(username);
  if (!set) return;
  for (const ws of set) wsSend(ws, payload);
}
function closeAllConnections(username) {
  const set = online.get(username);
  if (!set) return;
  for (const ws of [...set]) { try { ws.close(); } catch {} }
}

function wsSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function broadcastAll(payload) {
  for (const set of online.values()) for (const ws of set) wsSend(ws, payload);
}

function broadcastPresence() {
  const list = Array.from(online.keys());
  broadcastAll({ type: "presence", online: list });
}

async function canPostTo(chatType, receiver, username) {
  if (chatType === "global") return { canPost: true, canRead: true };
  if (chatType === "support") return { canPost: true, canRead: true };
  if (chatType === "private") {
    if (receiver === username) return { canPost: true, canRead: true };
    const target = await dbGet(`SELECT username, verified, level, settings FROM users WHERE username=?`, [receiver]);
    if (!target) return { canPost: false, canRead: false, error: "Пользователь не найден" };
    if (!(await dmAllowed(target, username))) {
      return {
        canPost: false, canRead: true, gated: true,
        error: "Этот аккаунт официально подтверждён ✅. Чтобы написать, отправь заявку через администрацию."
      };
    }
    return { canPost: true, canRead: true };
  }
  if (chatType === "group") {
    const groupId = Number(String(receiver).slice(6));
    const group = await dbGet(`SELECT * FROM groups WHERE id=?`, [groupId]);
    if (!group) return { canPost: false, canRead: false, error: "Группа не найдена" };
    const role = await isMember(groupId, username);
    if (!role) return { canPost: false, canRead: false, error: "Ты не участник этой группы" };
    if (group.isChannel && role === "member") return { canPost: false, canRead: true, error: "В этом канале писать могут только администраторы" };
    return { canPost: true, canRead: true };
  }
  return { canPost: false, canRead: false };
}

async function recipientsFor(chatType, receiver, sender) {
  if (chatType === "global") return Array.from(online.keys());
  if (chatType === "private" || chatType === "support") return [...new Set([sender, receiver])];
  if (chatType === "group") {
    const groupId = Number(String(receiver).slice(6));
    const rows = await dbAll(`SELECT username FROM group_members WHERE groupId=?`, [groupId]);
    return rows.map(r => r.username);
  }
  return [];
}

async function broadcastToChat(chatType, receiver, sender, payload) {
  const usernames = await recipientsFor(chatType, receiver, sender);
  for (const u of usernames) wsSendToUser(u, payload);
}

async function broadcastMessage(msg) {
  try { msg.senderInfo = await getUserCard(msg.sender); } catch {}
  await broadcastToChat(msg.chatType, msg.receiver, msg.sender, { type: "message", message: msg });
  pushNotifyMessage(msg);
}

async function pushNotifyMessage(msg) {
  if (!webpush || msg.chatType === "global") return;

  const recipients = (await recipientsFor(msg.chatType, msg.receiver, msg.sender))
    .filter(u => u !== msg.sender && !isOnline(u));
  if (recipients.length === 0) return;

  const body = previewText(msg);
  const title = msg.chatType === "group" ? `Группа · @${msg.sender}` : (msg.sender === "support" ? "Zumo" : `@${msg.sender}`);

  for (const u of recipients) {
    sendPushToUser(u, { title, body, url: "/chat.html" }).catch(() => {});
  }
}

async function broadcastDelete(row, id) {
  await broadcastToChat(row.chatType, row.receiver, row.sender, { type: "messageDeleted", id });
}

// ================================================================
// ЗВОНКИ (аудио/видео, push на заблокированный телефон, TURN, группы)
// Логика вынесена в отдельный файл calls-server.js (лежит рядом с server.js)
// ================================================================
const calls = require("./calls-server")({
  app, verifyAuth, rateLimit, dbGet, dbAll, dbRun,
  isOnline, wsSend, wsSendToUser, getUserCard, isMember,
  getWebpush: () => webpush,
  canCall: canCallUser
});

// «Быстрый контакт» — люди рядом (quick-contact-server.js)
const quickContact = require("./quick-contact-server")({
  app, verifyAuth, rateLimit, dbGet, dbAll, dbRun, wsSendToUser,
  getUserCards, isBlocked, now
});

// Конструктор чат-ботов внутри приложения (bots-server.js)
const bots = require("./bots-server")({
  app, verifyAuth, rateLimit, dbGet, dbAll, dbRun, now,
  broadcastMessage, wsSendToUser, isUsernameReserved, spamCheck: (from, to) => spam.check(from, to, "", 10),
  BOT_USERNAMES, RESERVED_USERNAMES, levelPerks, isNameTaken
});

wss.on("connection", (ws, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get("token") || "";
    const decoded = jwt.verify(token, EFFECTIVE_JWT_SECRET);
    if (decoded.purpose) return ws.close();
    const username = String(decoded.username || "");

    const proceedConnection = (user) => {
      applySanctionExpiry(user);
      if (!user || user.banned) return ws.close();

      ws.username = username;
      addOnline(username, ws);

      wsSend(ws, { type: "ws-ready", username });
      calls.onConnect(ws, username);
      broadcastPresence();

      ws.on("message", async (raw) => {
        let data;
        try { data = JSON.parse(raw.toString()); } catch { return; }
        if (!data || !data.type) return;

        const from = ws.username;

        if (data.receiver !== undefined && !String(data.type).startsWith("call")) {
          const to = resolveAlias(String(data.receiver || "global").replace(/^@+/, "").toLowerCase());
          const denied = await spam.check(from, to, data.text);
          if (denied) return wsSend(ws, { type: "post-error", to, message: denied });
        }

        if (data.type === "typing") {
          const to = resolveAlias(String(data.to || "").replace(/^@+/, "").toLowerCase());
          if (to === from) return;
          if (to.startsWith("group:")) {
            const groupId = Number(to.slice(6));
            const members = await dbAll(`SELECT username FROM group_members WHERE groupId=?`, [groupId]);
            for (const m of members) if (m.username !== from) wsSendToUser(m.username, { type: "typing", from, to, isTyping: !!data.isTyping });
          } else {
            wsSendToUser(to, { type: "typing", from, isTyping: !!data.isTyping });
          }
          return;
        }

        if (calls.handleSignal(ws, data, from)) return;

        if (data.type === "text-message") {
          const user = applySanctionExpiry(await dbGet(`SELECT username, muted, banned, mutedUntil, bannedUntil, muteReason FROM users WHERE username=?`, [from]));
          if (!user || user.banned) return;

          const receiver = resolveAlias(String(data.receiver || "global").replace(/^@+/, "").toLowerCase());
          const chatType = resolveChatType(receiver);
          // в муте писать можно только в поддержку
          if (user.muted && chatType !== "support") return wsSend(ws, { type: "post-error", to: receiver, muted: true, message: muteMessage(user) });
          const text = cleanMsgText(data.text);
          if (!text) return;

          const perm = await canPostTo(chatType, receiver, from);
          if (!perm.canPost) return wsSend(ws, { type: "post-error", gated: !!perm.gated, to: receiver, message: perm.error || "Нет доступа" });

          let replyTo = Number(data.replyTo) || 0;
          let replyPreview = null;
          if (replyTo) {
            const replied = await dbGet(`SELECT id, sender, text, mediaType FROM messages WHERE id=?`, [replyTo]);
            if (replied && (await canReadMessage(replied, from))) replyPreview = replied;
            else replyTo = 0;
          }

          const createdAt = now();
          const result = await dbRun(
            `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt, replyTo) VALUES (?,?,?,?,?,?,?,?)`,
            [chatType, from, receiver, text, "text", "", createdAt, replyTo]
          );
          const msg = { id: result.lastID, chatType, sender: from, receiver, text, mediaType: "text", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: "", replyTo, replyPreview };
          await broadcastMessage(msg);
          // если написали боту из конструктора — он отвечает
          if (chatType === "private" && BOT_USERNAMES.has(receiver)) {
            bots.onUserMessage(msg).catch((e) => console.error("[BOTS]", e.message));
          }
          return;
        }

        if (data.type === "edit-message") {
          const id = Number(data.id);
          const text = cleanMsgText(data.text);
          if (!id || !text) return;
          const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
          if (!row || row.sender !== from || row.mediaType !== "text") return;
          await dbRun(`UPDATE messages SET text=?, edited=1 WHERE id=?`, [text, id]);
          await broadcastToChat(row.chatType, row.receiver, row.sender, { type: "messageEdited", id, text, edited: true });
          return;
        }

        if (data.type === "mark-read") {
          const to = resolveAlias(String(data.to || "").replace(/^@+/, "").toLowerCase());
          const upToId = Number(data.upToId) || 0;
          if (!to || !upToId || to === from) return;
          const chatType = resolveChatType(to);
          if (chatType === "support") return;

          let rows;
          if (chatType === "private") {
            // сообщения, которые "to" отправил(а) мне (from) — их я сейчас прочитал(а)
            rows = await dbAll(
              `SELECT id FROM messages WHERE chatType='private' AND sender=? AND receiver=? AND id<=?`,
              [to, from, upToId]
            );
          } else if (chatType === "group") {
            if (!(await isMember(Number(String(to).slice(6)), from))) return;
            rows = await dbAll(
              `SELECT id FROM messages WHERE chatType='group' AND receiver=? AND sender!=? AND id<=?`,
              [to, from, upToId]
            );
          } else if (chatType === "global") {
            rows = await dbAll(`SELECT id FROM messages WHERE chatType='global' AND sender!=? AND id<=?`, [from, upToId]);
          } else {
            return;
          }
          if (!rows.length) return;

          const readAt = now();
          for (const r of rows) {
            await dbRun(`INSERT OR IGNORE INTO message_reads (messageId, reader, readAt) VALUES (?,?,?)`, [r.id, from, readAt]);
          }

          if (chatType === "private") {
            // отправителю (to) шлём событие с ключом чата = мой username (from), т.к. это его "переписка со мной"
            wsSendToUser(to, { type: "read", by: from, chatKey: from, upToId, readAt });
          } else {
            await broadcastToChat(chatType, to, from, { type: "read", by: from, chatKey: to, upToId, readAt });
          }
          return;
        }

        if (data.type === "list-message") {
          const user = applySanctionExpiry(await dbGet(`SELECT username, muted, banned, mutedUntil, bannedUntil, muteReason FROM users WHERE username=?`, [from]));
          if (!user || user.banned) return;
          if (user.muted) return wsSend(ws, { type: "post-error", muted: true, message: muteMessage(user) });

          const receiver = resolveAlias(String(data.receiver || "global").replace(/^@+/, "").toLowerCase());
          const chatType = resolveChatType(receiver);
          const title = String(data.title || "Список").trim().slice(0, 80);
          const items = (Array.isArray(data.items) ? data.items : [])
            .map(t => String(t || "").trim().slice(0, 200))
            .filter(Boolean)
            .slice(0, 50)
            .map(text => ({ text, checked: false }));
          if (items.length === 0) return;

          const perm = await canPostTo(chatType, receiver, from);
          if (!perm.canPost) return wsSend(ws, { type: "post-error", gated: !!perm.gated, to: receiver, message: perm.error || "Нет доступа" });

          const list = { title, items };
          const createdAt = now();
          const result = await dbRun(
            `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt) VALUES (?,?,?,?,?,?,?)`,
            [chatType, from, receiver, JSON.stringify(list), "list", "", createdAt]
          );
          const msg = { id: result.lastID, chatType, sender: from, receiver, text: JSON.stringify(list), mediaType: "list", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: "" };
          await broadcastMessage(msg);
          return;
        }

        if (data.type === "location-message") {
          const user = applySanctionExpiry(await dbGet(`SELECT username, muted, banned, mutedUntil, bannedUntil, muteReason FROM users WHERE username=?`, [from]));
          if (!user || user.banned) return;
          if (user.muted) return wsSend(ws, { type: "post-error", muted: true, message: muteMessage(user) });

          const receiver = resolveAlias(String(data.receiver || "global").replace(/^@+/, "").toLowerCase());
          const chatType = resolveChatType(receiver);
          const lat = Number(data.lat), lng = Number(data.lng);
          const acc = Math.max(0, Math.min(100000, Math.round(Number(data.accuracy) || 0)));
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;

          const perm = await canPostTo(chatType, receiver, from);
          if (!perm.canPost) return wsSend(ws, { type: "post-error", gated: !!perm.gated, to: receiver, message: perm.error || "Нет доступа" });

          const text = JSON.stringify({ lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)), acc });
          const createdAt = now();
          const result = await dbRun(
            `INSERT INTO messages (chatType, sender, receiver, text, mediaType, mediaUrl, createdAt) VALUES (?,?,?,?,?,?,?)`,
            [chatType, from, receiver, text, "location", "", createdAt]
          );
          const msg = { id: result.lastID, chatType, sender: from, receiver, text, mediaType: "location", mediaUrl: "", createdAt, fileName: "", fileSize: 0, forwardedFrom: "" };
          await broadcastMessage(msg);
          return;
        }

        if (data.type === "list-toggle") {
          const id = Number(data.id);
          const itemIndex = Number(data.itemIndex);
          const row = await dbGet(`SELECT * FROM messages WHERE id=?`, [id]);
          if (!row || row.mediaType !== "list") return;
          if (!(await canReadMessage(row, from))) return;

          let list;
          try { list = JSON.parse(row.text); } catch { return; }
          if (!list.items || !list.items[itemIndex]) return;

          list.items[itemIndex].checked = !list.items[itemIndex].checked;
          await dbRun(`UPDATE messages SET text=? WHERE id=?`, [JSON.stringify(list), id]);
          await broadcastToChat(row.chatType, row.receiver, row.sender, { type: "listUpdated", id, list });
          return;
        }
      });

      ws.on("close", async () => {
        const u = ws.username;
        if (u) {
          removeOnline(u, ws);
          if (!isOnline(u)) {
            quickContact.onUserGone(u);
            const at = now();
            try {
              await dbRun(`UPDATE users SET lastSeen=? WHERE username=?`, [at, u]);
              const row = await dbGet(`SELECT settings FROM users WHERE username=?`, [u]);
              const privacy = parseSettings(row).lastSeenPrivacy || "everyone";
              if (privacy === "everyone") broadcastAll({ type: "lastSeen", username: u, at });
            } catch {}
          }
        }
        broadcastPresence();
      });
    };

    const startConnection = () => {
      db.get(`SELECT * FROM users WHERE username=?`, [username], (err, user) => proceedConnection(user));
    };

    if (decoded.jti) {
      db.get(`SELECT revoked FROM sessions WHERE jti=?`, [decoded.jti], (e1, sessRow) => {
        if (sessRow && sessRow.revoked) return ws.close();
        startConnection();
      });
    } else {
      startConnection();
    }
  } catch {
    ws.close();
  }
});

secretsReady.finally(() => {
  server.listen(PORT, () => console.log("Server running on", PORT));
  setTimeout(runBirthdayJob, 10 * 1000);
  setInterval(runBirthdayJob, 15 * 60 * 1000);
  setTimeout(runTosReminderJob, 20 * 1000);
  setInterval(runTosReminderJob, 60 * 60 * 1000);
});
