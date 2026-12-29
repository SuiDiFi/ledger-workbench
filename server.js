/**
 * 车间台账工作台 · 云端版服务器（Node 22 原生 SQLite，零外部 npm 依赖）
 * - 多账号分级权限（admin / editor / viewer）+ HttpOnly 签名会话 Cookie
 * - AI 数据导入：导入令牌 + 按行合并（先预览再写入、按批次撤销），命令行工具见 tools/ledger-import.js；
 *   接口文档 /api-docs、它的纯文本版 /api-docs.md、导入工具本身 /api-docs/ledger-import.js 都免登录提供（AI 助手不需要拿到仓库）
 * - 代码与数据彻底分离：页面仅读磁盘文件（停用旧 PAGE_SYNC 覆写），数据存独立 DB_PATH
 * - 支持蓝绿双端口无感在线更新（通过 GitHub 拉取）+ SQLite 热备 + 操作审计
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const zlib = require("zlib");
const { execFile, execFileSync, spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");
// 板块登记表（全站只有这一份，assets/modules.js）：每个板块的简称 / 全称 / 代码名 / 地址。
// 两个工作台的侧栏、导入令牌的可导入板块、意见反馈的「板块」、接口文档都从它取名字，别处不写死。
const LEDGER_MODULES = require("./assets/modules.js");
// 提示文字里提到某个板块时用它（= 左侧栏显示的简称，别处不再手写板块名）
const modName = (id) => LEDGER_MODULES.byId(id).name;
// 考勤扫描件识别（上传照片 → 认手写考勤表 → 走导入通道写入）：接口、任务、识别接口的适配都在 lib/ocr.js，下面只挂路由和启动
const createOcr = require("./lib/ocr");

/* ================= 环境变量配置 ================= */
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3777);
const TRUST_PROXY = process.env.TRUST_PROXY !== "0";
const DEFAULT_DATA_DIR = path.join(__dirname, "data");
const DB_PATH = process.env.DB_PATH || path.join(DEFAULT_DATA_DIR, "ledger_local.db");
const DATA_DIR = path.dirname(DB_PATH);
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, "backups");
const RELEASES_DIR = process.env.RELEASES_DIR || "";
const DEPLOY_SCRIPT = process.env.DEPLOY_SCRIPT || "/opt/ledger/bin/deploy.sh";
const ROLLBACK_SCRIPT = process.env.ROLLBACK_SCRIPT || "/opt/ledger/bin/rollback.sh";
const DEPLOY_LOG = process.env.DEPLOY_LOG || "/opt/ledger/logs/deploy.log";
const DEPLOY_LOCK = process.env.DEPLOY_LOCK || "/opt/ledger/deploy.lock";
const ALLOW_DB_RESTORE = process.env.ALLOW_DB_RESTORE === "1";

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

/* ================= SQLite 数据库初始化 ================= */
const db = new DatabaseSync(DB_PATH);
try { db.exec("PRAGMA journal_mode=WAL"); } catch (e) {}
try { db.exec("PRAGMA busy_timeout=5000"); } catch (e) {}
try { db.exec("PRAGMA synchronous=NORMAL"); } catch (e) {}

const START_TS = Date.now();
const VERSION_INFO = (() => {
  const vf = path.join(__dirname, "version.json");
  if (fs.existsSync(vf)) {
    try { return JSON.parse(fs.readFileSync(vf, "utf8")); } catch (e) {}
  }
  return { commit: "local-dev", branch: "main", deployedAt: new Date(START_TS).toISOString(), message: "local" };
})();

/* ================= 版本号 =================
 * 规则：v年.月.日-时分，取发布目录名里的发布时间（20261203_191247_b91d549 → v2026.12.03-1912），
 * 由发布流程自动产生、无需人工维护；提交哈希作为“构建号”附带展示。本地开发没有发布目录，显示“开发版”。 */
function versionLabel(v) {
  const info = v || VERSION_INFO;
  let m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(String(info.release || ""));
  if (!m && info.commit !== "local-dev" && info.deployedAt) {
    const d = new Date(info.deployedAt);
    const p = (n) => String(n).padStart(2, "0");
    m = ["", String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()), p(d.getHours()), p(d.getMinutes())];
  }
  return m ? `v${m[1]}.${m[2]}.${m[3]}-${m[4]}${m[5]}` : "开发版";
}
const VERSION_LABEL = versionLabel();
function versionInfo() {
  const c = String(VERSION_INFO.commit || "");
  const note = versionNote(c, VERSION_INFO.message);
  return {
    commit: c,
    short: c === "local-dev" ? "" : c.slice(0, 7),
    label: versionLabel(),
    branch: VERSION_INFO.branch,
    message: note.message,
    pr: note.pr,
    release: VERSION_INFO.release || "",
    deployedAt: VERSION_INFO.deployedAt,
  };
}

// 表白名单：列 + 主键
const TABLES = {
  prod_records:   { pk: ["id"], cols: ["id", "d", "sh", "m", "p", "q", "note"] },
  weigh_records:  { pk: ["id"], cols: ["id", "m", "s", "d", "k", "qty", "doc", "party", "sh", "rm", "ts"] },
  weigh_entries:  { pk: ["id"], cols: ["id", "t", "d", "sh", "m", "v", "rm", "ts"] },
  shoujin_entries:{ pk: ["id"], cols: ["id", "t", "d", "sh", "jin", "cz", "sn", "skg", "mn", "mkg", "avg", "ts"] },
  huisi_entries:  { pk: ["id"], cols: ["id", "d", "sh", "name", "price", "kg", "money", "ts"] },
  badge_records:  { pk: ["id"], cols: ["id", "o", "s", "r", "d", "a1", "a2", "a3"] },
  scrap_days:     { pk: ["d", "cat"], cols: ["d", "cat", "zh", "ns", "a", "note"] },
  prod_machines:  { pk: ["id"], cols: ["id", "name", "grp", "cat", "unit", "plan"] },
  prod_people:    { pk: ["id"], cols: ["id", "name", "post", "grp", "on_duty"] },
  scrap_targets:  { pk: ["cat"], cols: ["cat", "value"] },
};

const qs = (v) => (v === null || v === undefined || v === "" ? "NULL" : "'" + String(v).replace(/'/g, "''") + "'");
const qn = (v) => {
  if (v === null || v === undefined || v === "" || Number.isNaN(Number(v))) return "NULL";
  return String(Number(v));
};
const qb = (v) => (v === true || v === "true" ? "TRUE" : v === false || v === "false" ? "FALSE" : "NULL");

function exec(sql) {
  return Promise.resolve().then(() => {
    const s = String(sql)
      .replace(/\bnow\(\)/gi, "strftime('%s','now')")
      .replace(/::jsonb/gi, "")
      .replace(/::text/gi, "");
    const head = s.trim().split(/\s+/)[0].toUpperCase();
    try {
      const stmt = db.prepare(s);
      if (head === "SELECT" || head === "WITH" || head === "PRAGMA") return stmt.all();
      stmt.run();
      return [];
    } catch (e) {
      console.error("[SQLite错误]", (e.message || e).slice(0, 200), "|", s.slice(0, 200));
      throw e;
    }
  });
}

/* 大 JSON 响应压缩：浏览器声明支持 gzip 且正文够大时，压缩后再发。
 * Nginx 只对 text/html 开了 gzip，反代过来的 JSON 是原样透传的；/api/ls/get 一个称重包就有 1.6MB，
 * 而服务器出口带宽只有 3Mbps（还和同机的其它站点共用），不压缩时页面同步层拉一次要 7~16 秒。
 * cacheKey（可选）：同一份内容按「键 + 云端更新时间」记住压缩结果，各页面每 30 秒的轮询不必每次重新压。 */
const GZIP_MIN_BYTES = 4096;
const gzipCache = new Map();
function gzipIfAccepted(res, body, cacheKey) {
  try {
    if (body.length < GZIP_MIN_BYTES) return null;
    if (!/\bgzip\b/.test(String((res.req && res.req.headers["accept-encoding"]) || ""))) return null;
    if (cacheKey && gzipCache.has(cacheKey)) return gzipCache.get(cacheKey);
    const gz = zlib.gzipSync(Buffer.from(body, "utf8"), { level: 6 });
    if (cacheKey) {
      if (gzipCache.size >= 32) gzipCache.clear();
      gzipCache.set(cacheKey, gz);
    }
    return gz;
  } catch (e) {
    return null;
  }
}

function json(res, code, obj, extraHeaders, cacheKey) {
  const body = JSON.stringify(obj);
  const headers = Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }, extraHeaders || {});
  const gz = gzipIfAccepted(res, body, cacheKey);
  if (gz) {
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
    headers["Content-Length"] = gz.length;
    res.writeHead(code, headers);
    res.end(gz);
    return;
  }
  res.writeHead(code, headers);
  res.end(body);
}

function sendErr(res, e) {
  console.error("[API错误]", e && e.message ? e.message : e);
  json(res, 500, { ok: false, error: String((e && e.message) || e) });
}

async function readBody(req, maxBytes = 20e6) {
  /* 超限时把剩下的请求体读完再报错（最多再读 60MB，更大的 nginx 那头就挡了）：一边回应、客户端还在发的话，
     对方只会看到连接被重置（fetch failed），看不到「文件太大、该怎么办」的提示 */
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (c) => {
      size += c.length;
      if (over) { if (size > maxBytes + 60e6) { over = false; req.destroy(); reject(new Error("body too large")); } return; }
      if (size > maxBytes) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (over) { reject(new Error("body too large")); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function getClientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) return String(xff).split(",")[0].trim();
    const xri = req.headers["x-real-ip"];
    if (xri) return String(xri).trim();
  }
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function isHttpsReq(req) {
  if (TRUST_PROXY && String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https") return true;
  return Boolean(req.socket && req.socket.encrypted);
}

/* ================= DDL 与初始化 ================= */
const LS_DDL = [
  `CREATE TABLE IF NOT EXISTS ls_store (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at BIGINT
  )`,
  `CREATE TABLE IF NOT EXISTS synclog (sync_time TIMESTAMPTZ, direction TEXT, local_count INT, cloud_count INT, pushed_add INT, pushed_update INT, pulled_to_local INT)`,
  `CREATE TABLE IF NOT EXISTS kaoqin_people (
    month TEXT, grp TEXT, name TEXT, bh TEXT, banzu TEXT, gongcheng TEXT, gangwei TEXT,
    PRIMARY KEY (month, grp, name)
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_days (
    month TEXT, grp TEXT, name TEXT, d INT, code TEXT,
    PRIMARY KEY (month, grp, name, d)
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_enroll (
    month TEXT, name TEXT, state TEXT, grp TEXT, banzu TEXT, gongcheng TEXT, gangwei TEXT,
    first_seen TEXT, last_seen TEXT, n INTEGER, note TEXT, updated_at BIGINT,
    PRIMARY KEY (month, name)
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_review (
    month TEXT, grp TEXT, name TEXT, d INT, kind TEXT, src TEXT,
    suggest TEXT, note TEXT, crop TEXT, box TEXT, page TEXT,
    state TEXT, batch_id INT, created_at BIGINT,
    PRIMARY KEY (month, grp, name, d)
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_cal_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT, kind TEXT, grp TEXT, name TEXT, d INT,
    raw TEXT, suggest TEXT, result TEXT, how TEXT, by TEXT, at BIGINT
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_leave (
    month TEXT NOT NULL, grp TEXT NOT NULL, name TEXT NOT NULL,
    bh TEXT, banzu TEXT, gongcheng TEXT, gangwei TEXT,
    leave_date TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '离职',
    note TEXT NOT NULL DEFAULT '', by_user TEXT NOT NULL DEFAULT '', at BIGINT NOT NULL,
    PRIMARY KEY (month, grp, name)
  )`,
  `CREATE TABLE IF NOT EXISTS kaoqin_rollover (
    month TEXT PRIMARY KEY,
    from_month TEXT NOT NULL,
    state TEXT NOT NULL,
    n_people INTEGER NOT NULL,
    n_skipped INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    by_user TEXT NOT NULL,
    at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS weigh_records (id TEXT PRIMARY KEY, m TEXT, s TEXT, d TEXT, k TEXT, qty REAL, doc TEXT, party TEXT, sh TEXT, rm TEXT, ts REAL)`,
  `CREATE TABLE IF NOT EXISTS weigh_entries (id TEXT PRIMARY KEY, t TEXT, d TEXT, sh TEXT, m TEXT, v REAL, rm TEXT, ts REAL)`,
  `CREATE TABLE IF NOT EXISTS shoujin_entries (id TEXT PRIMARY KEY, t TEXT, d TEXT, sh TEXT, jin REAL, cz TEXT, sn REAL, skg REAL, mn REAL, mkg REAL, avg REAL, ts REAL)`,
  `CREATE TABLE IF NOT EXISTS raw_weigh (id TEXT PRIMARY KEY, t TEXT, rm TEXT, ts REAL, d TEXT, spec TEXT, prod TEXT, lot TEXT, gross REAL, label REAL, net REAL, tare REAL)`,
  `CREATE TABLE IF NOT EXISTS out_weigh (id TEXT PRIMARY KEY, t TEXT, rm TEXT, ts REAL, d TEXT, variety TEXT, spec TEXT, meters REAL, weight REAL, tare REAL)`,
  `CREATE TABLE IF NOT EXISTS huisi_entries (id TEXT PRIMARY KEY, d TEXT, sh TEXT, name TEXT, price REAL, kg REAL, money REAL, ts REAL)`,
  `CREATE TABLE IF NOT EXISTS prod_machines (id TEXT PRIMARY KEY, name TEXT, grp TEXT, cat TEXT, unit TEXT, plan REAL)`,
  `CREATE TABLE IF NOT EXISTS prod_people (id TEXT PRIMARY KEY, name TEXT, post TEXT, grp TEXT, on_duty TEXT)`,
  `CREATE TABLE IF NOT EXISTS prod_records (id TEXT PRIMARY KEY, d TEXT, sh TEXT, m TEXT, p TEXT, q REAL, note TEXT)`,
  `CREATE TABLE IF NOT EXISTS scrap_days (d TEXT, cat TEXT, zh REAL, ns REAL, a REAL, note TEXT, PRIMARY KEY (d, cat))`,
  `CREATE TABLE IF NOT EXISTS scrap_targets (cat TEXT PRIMARY KEY, value REAL)`,
  `CREATE TABLE IF NOT EXISTS badge_records (id TEXT PRIMARY KEY, o TEXT, s REAL, r TEXT, d REAL, a1 TEXT, a2 TEXT, a3 TEXT)`,
  `CREATE TABLE IF NOT EXISTS weigh_meta (key TEXT PRIMARY KEY, value TEXT, updated_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS sys_meta (key TEXT PRIMARY KEY, value TEXT, updated_at BIGINT)`,
  /* ===== 新增：多账号权限与操作审计 ===== */
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','editor','viewer')),
    pass_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT,
    updated_at BIGINT,
    last_login_at BIGINT
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts BIGINT NOT NULL,
    username TEXT,
    role TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT
  )`,
  /* ===== 新增：AI 数据导入（导入令牌 + 按批次撤销） ===== */
  `CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    prefix TEXT NOT NULL,
    scopes TEXT NOT NULL,
    created_by TEXT,
    created_at BIGINT NOT NULL,
    expires_at BIGINT,
    last_used_at BIGINT,
    revoked_at BIGINT
  )`,
  `CREATE TABLE IF NOT EXISTS import_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module TEXT NOT NULL,
    note TEXT,
    batch_key TEXT,
    created_at BIGINT NOT NULL,
    by_user TEXT,
    by_token_id INTEGER,
    summary TEXT,
    changes TEXT,
    base_after TEXT,
    undone_at BIGINT,
    undone_by TEXT,
    ip TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_import_batches_module ON import_batches(module, id)`,
  /* ===== 新增：意见反馈（意见 / 留言与记录 / 截图；规则见「意见反馈」一节） ===== */
  `CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    module TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    hope TEXT NOT NULL,
    status TEXT NOT NULL,
    spec TEXT NOT NULL DEFAULT '',
    ver TEXT NOT NULL DEFAULT '',
    live_ver TEXT NOT NULL DEFAULT '',
    live_note TEXT NOT NULL DEFAULT '',
    by_user TEXT NOT NULL,
    by_name TEXT NOT NULL,
    for_user TEXT NOT NULL DEFAULT '',
    for_name TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status, id)`,
  `CREATE TABLE IF NOT EXISTS feedback_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fid INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    by_user TEXT NOT NULL,
    by_name TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_notes_fid ON feedback_notes(fid, id)`,
  `CREATE TABLE IF NOT EXISTS feedback_atts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fid INTEGER NOT NULL,
    note_id INTEGER,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    thumb BLOB NOT NULL,
    data BLOB NOT NULL,
    by_user TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_atts_fid ON feedback_atts(fid, id)`,
];

for (const ddl of LS_DDL) {
  db.exec(ddl);
}

/* ================= 认证与多账号角色模块 ================= */
const VALID_ROLES = new Set(["admin", "editor", "viewer"]);
const COOKIE_NAME = "ledger_sid";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith("scrypt$")) return false;
  const parts = stored.split("$");
  if (parts.length !== 3) return false;
  const salt = parts[1];
  const expected = Buffer.from(parts[2], "hex");
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function getOrCreateAuthSecret() {
  if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.length >= 16) {
    return process.env.AUTH_SECRET;
  }
  const row = db.prepare("SELECT value FROM sys_meta WHERE key = 'auth_secret_v1'").get();
  if (row && row.value) {
    try {
      const parsed = JSON.parse(row.value);
      if (typeof parsed === "string" && parsed.length >= 16) return parsed;
    } catch (e) {
      if (row.value.length >= 16) return row.value;
    }
  }
  const secret = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sys_meta (key, value, updated_at) VALUES ('auth_secret_v1', ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at")
    .run(JSON.stringify(secret), Date.now());
  return secret;
}

const AUTH_SECRET = getOrCreateAuthSecret();

function ensureInitialAdmin() {
  const cnt = db.prepare("SELECT count(*) AS n FROM users").get().n;
  if (cnt > 0) return;
  const username = (process.env.INIT_ADMIN_USER || "admin").trim();
  const rawPass = (process.env.INIT_ADMIN_PASS || "").trim() || ("Tz@" + crypto.randomBytes(6).toString("base64url"));
  const now = Date.now();
  db.prepare("INSERT INTO users (username, display_name, role, pass_hash, enabled, created_at, updated_at) VALUES (?, ?, 'admin', ?, 1, ?, ?)")
    .run(username, "系统管理员", hashPassword(rawPass), now, now);
  if (!process.env.INIT_ADMIN_PASS) {
    const f = path.join(DATA_DIR, "initial_admin.txt");
    try {
      fs.writeFileSync(f, `username=${username}\npassword=${rawPass}\ncreated_at=${new Date(now).toISOString()}\n`, { mode: 0o600 });
      console.log(`[认证初始化] 已创建默认管理员账号 ${username}，初始密码已写入 ${f}（登录后请尽快修改并删除该文件）`);
    } catch (e) {
      console.log(`[认证初始化] 已创建默认管理员账号 ${username}`);
    }
  } else {
    console.log(`[认证初始化] 已根据环境变量创建管理员账号 ${username}`);
  }
}

ensureInitialAdmin();

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", AUTH_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const idx = token.lastIndexOf(".");
  if (idx <= 0) return null;
  const data = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac("sha256", AUTH_SECRET).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (!obj || !obj.uid || !obj.exp || Date.now() > obj.exp) return null;
    return obj;
  } catch (e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function makeSessionCookie(user, remember, isHttps) {
  const ttlSec = remember ? 30 * 86400 : 12 * 3600;
  const token = signToken({
    uid: user.id,
    u: user.username,
    r: user.role,
    pv: String(user.pass_hash || "").slice(-16),
    exp: Date.now() + ttlSec * 1000,
  });
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (remember) attrs.push(`Max-Age=${ttlSec}`);
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

function clearSessionCookie(isHttps) {
  const attrs = [`${COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

function getAuthUser(req) {
  const cookies = parseCookies(req);
  const payload = verifyToken(cookies[COOKIE_NAME]);
  if (!payload) return null;
  const user = db.prepare("SELECT id, username, display_name, role, pass_hash, enabled FROM users WHERE id = ?").get(payload.uid);
  if (!user || !user.enabled) return null;
  if (String(user.pass_hash || "").slice(-16) !== payload.pv) return null;
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    role: user.role,
  };
}

function writeAudit(user, action, detail, ip) {
  try {
    db.prepare("INSERT INTO audit_logs (ts, username, role, action, detail, ip) VALUES (?, ?, ?, ?, ?, ?)")
      .run(Date.now(), user ? user.username : "anonymous", user ? user.role : "", String(action), String(detail || "").slice(0, 500), String(ip || ""));
  } catch (e) {}
}

/* ================= 导入令牌：给 AI 导入工具用的长期凭据 =================
   与登录会话相互独立：不是账号、没有密码、不能浏览页面，只能调用 /api/import/*。
   库里只存 SHA-256，明文只在生成那一刻返回一次；可随时吊销。请求头：Authorization: Bearer ldg_… */
const TOKEN_PREFIX = "ldg_";

function sha256hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function getTokenPrincipal(req) {
  const m = new RegExp("^Bearer\\s+(" + TOKEN_PREFIX + "[A-Za-z0-9_-]{16,128})$").exec(String(req.headers.authorization || ""));
  if (!m) return null;
  const row = db.prepare("SELECT id, name, scopes, expires_at, revoked_at, last_used_at FROM api_tokens WHERE token_hash = ?").get(sha256hex(m[1]));
  if (!row || row.revoked_at) return null;
  const now = Date.now();
  if (row.expires_at && Number(row.expires_at) < now) return null;
  let scopes = [];
  try { scopes = JSON.parse(row.scopes) || []; } catch (e) {}
  // last_used_at 至多每分钟记一次，避免每个请求都写库
  if (!row.last_used_at || now - Number(row.last_used_at) > 60000) {
    try { db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id); } catch (e) {}
  }
  return { token: true, tokenId: row.id, tokenName: row.name, scopes, username: "AI令牌·" + row.name, display_name: "导入令牌「" + row.name + "」", role: "token" };
}

// 登录防爆破限频：单 IP 15 分钟内连续失败 10 次锁定 15 分钟
const loginFailMap = new Map();
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const rec = loginFailMap.get(ip);
  if (!rec) return { ok: true };
  if (rec.lockUntil && now < rec.lockUntil) {
    const mins = Math.ceil((rec.lockUntil - now) / 60000);
    return { ok: false, error: `登录失败次数过多，请 ${mins} 分钟后再试` };
  }
  if (now - rec.firstTs > 15 * 60 * 1000) {
    loginFailMap.delete(ip);
    return { ok: true };
  }
  return { ok: true };
}
function recordLoginFail(ip) {
  const now = Date.now();
  const rec = loginFailMap.get(ip) || { count: 0, firstTs: now, lockUntil: 0 };
  if (now - rec.firstTs > 15 * 60 * 1000) {
    rec.count = 0;
    rec.firstTs = now;
    rec.lockUntil = 0;
  }
  rec.count++;
  if (rec.count >= 10) rec.lockUntil = now + 15 * 60 * 1000;
  loginFailMap.set(ip, rec);
}
function clearLoginFail(ip) {
  loginFailMap.delete(ip);
}

/* ================= 数值映射 & 镜像同步 ================= */
const NUMCOLS = new Set(["q", "qty", "v", "zh", "ns", "a", "value", "s_e", "d_e", "jin", "cz", "sn", "skg", "mn", "mkg", "avg", "plan", "ts"]);
const NUM_BY_TABLE = {
  badge_records: new Set(["s", "d"]),
};

function buildValue(table, col, val) {
  if (col === "on_duty") return qb(val);
  if (col === "ts") return qn(val || Date.now());
  if (col === "id" && (val === undefined || val === null || val === "")) {
    return qs("tb" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  }
  const numset = NUM_BY_TABLE[table] || NUMCOLS;
  if (numset.has(col)) return qn(val);
  return qs(val);
}

/* 镜像表只是给 /api/rows、/api/month 这类汇总接口用的派生数据，页面本身不读它。
   原料称重与物料收发存由同一套程序分出、整包结构相同，却镜像进同一组表：mirrorTable 会删掉「本次没传」的行，
   所以每个键只镜像自己负责的数组（owns）——否则后推送的一方会拿旧副本替换甚至清空先推送一方的行
   （物料收发存一推送，胶料收进 / 回丝 / 称重明细就变成它那份很旧的副本）。 */
const WEIGH_ARRAY_TABLES = [
  ["records", "weigh_records"], ["weighEntries", "weigh_entries"], ["shoujinEntries", "shoujin_entries"],
  ["rawWeigh", "raw_weigh"], ["outWeigh", "out_weigh"], ["huisiEntries", "huisi_entries"],
];

const M = {
  "weigh_sys_v1": { tables: "weigh", meta: "weigh_meta", arrays: ["records", "weighEntries", "shoujinEntries", "rawWeigh", "outWeigh", "huisiEntries"], owns: ["weighEntries", "shoujinEntries", "rawWeigh", "outWeigh", "huisiEntries"] },
  "wms_inout_v3": { tables: "weigh", meta: null, arrays: ["records", "weighEntries", "shoujinEntries", "rawWeigh", "outWeigh", "huisiEntries"], owns: ["records"] },
  "prod_stat_v1": { tables: "prod",  meta: "sys_meta",  arrays: [] },
  "scrapDB_v2":   { tables: "scrap", meta: "sys_meta",  arrays: [] },
  "badge_v3":     { tables: "badge", meta: "sys_meta",  arrays: ["recs_dict"] },
};

const VALS = {
  weigh_records: (r) => [qs(r.id), qs(r.m), qs(r.s), qs(r.d), qs(r.k), qn(r.qty), qs(r.doc), qs(r.party), qs(r.sh), qs(r.rm), qn(r.ts)],
  weigh_entries: (r) => [qs(r.id), qs(r.t), qs(r.d), qs(r.sh), qs(r.m), qn(r.v), qs(r.rm), qn(r.ts)],
  shoujin_entries: (r) => [qs(r.id), qs(r.t), qs(r.d), qs(r.sh), qn(r.jin), qn(r.cz), qn(r.sn), qn(r.skg), qn(r.mn), qn(r.mkg), qn(r.avg), qn(r.ts)],
  raw_weigh: (r) => [qs(r.id), qs(r.t), qs(r.rm), qn(r.ts), qs(r.d), qs(r.spec), qs(r.prod), qs(r.lot), qn(r.gross), qn(r.label), qn(r.net), qn(r.tare)],
  out_weigh: (r) => [qs(r.id), qs(r.t), qs(r.rm), qn(r.ts), qs(r.d), qs(r.variety), qs(r.spec), qn(r.meters), qn(r.weight), qn(r.tare)],
  huisi_entries: (r) => [qs(r.id), qs(r.d), qs(r.sh), qs(r.name), qn(r.price), qn(r.kg), qn(r.money), qn(r.ts)],
  prod_machines: (r) => [qs(r.id), qs(r.name), qs(r.grp), qs(r.cat), qs(r.unit), qn(r.plan)],
  prod_people: (r) => [qs(r.id), qs(r.name), qs(r.post), qs(r.grp), qb(r.on)],
  prod_records: (r) => [qs(r.id), qs(r.d), qs(r.sh), qs(r.m), qs(r.p), qn(r.q), qs(r.note)],
  scrap_days: (r) => [qs(r.d), qs(r.cat), qn(r.zh), qn(r.ns), qn(r.a), qs(r.note)],
  scrap_targets: (r) => [qs(r.cat), qn(r.value)],
  badge_records: (r) => [qs(r.id), qs(r.o), qn(r.s), qs(r.r), qn(r.d), qs(r.a1), qs(r.a2), qs(r.a3)],
};

const COLS = {
  weigh_records: "(id,m,s,d,k,qty,doc,party,sh,rm,ts)",
  weigh_entries: "(id,t,d,sh,m,v,rm,ts)",
  shoujin_entries: "(id,t,d,sh,jin,cz,sn,skg,mn,mkg,avg,ts)",
  raw_weigh: "(id,t,rm,ts,d,spec,prod,lot,gross,label,net,tare)",
  out_weigh: "(id,t,rm,ts,d,variety,spec,meters,weight,tare)",
  huisi_entries: "(id,d,sh,name,price,kg,money,ts)",
  prod_machines: "(id,name,grp,cat,unit,plan)",
  prod_people: "(id,name,post,grp,on_duty)",
  prod_records: "(id,d,sh,m,p,q,note)",
  scrap_days: "(d,cat,zh,ns,a,note)",
  scrap_targets: "(cat,value)",
  badge_records: "(id,o,s,r,d,a1,a2,a3)",
};

async function mirrorTable(table, rows, pkCols) {
  if (!rows) rows = [];
  const colList = COLS[table];
  const map = VALS[table];
  const nonPk = colList.slice(1, -1).split(",").filter((c) => !pkCols.includes(c));
  const conflict = `(${pkCols.join(",")})`;
  const setClause = nonPk.map((c) => `${c} = EXCLUDED.${c}`).join(", ") || pkCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ");
  const SIZE = 80;
  for (let i = 0; i < rows.length; i += SIZE) {
    const chunk = rows.slice(i, i + SIZE);
    const sql = `INSERT INTO ${table} ${colList} VALUES ${chunk.map((r) => "(" + map(r).join(",") + ")").join(", ")} ON CONFLICT ${conflict} DO UPDATE SET ${setClause}`;
    await exec(sql);
  }
  const exist = await exec(`SELECT ${pkCols.join(",")} FROM ${table}`);
  const inSet = new Set(rows.map((r) => pkCols.map((c) => String(r[c] ?? "")).join("\u0001")));
  const del = exist.filter((e) => !inSet.has(pkCols.map((c) => String(e[c] ?? "")).join("\u0001")));
  for (let i = 0; i < del.length; i += 80) {
    const chunk = del.slice(i, i + 80);
    const cond = chunk.map((e) => "(" + pkCols.map((c) => `${c} = ${qs(e[c])}`).join(" AND ") + ")").join(" OR ");
    await exec(`DELETE FROM ${table} WHERE ${cond}`);
  }
  return rows.length - del.length;
}

async function upsertMeta(metaTable, pairs) {
  for (const [k, v] of pairs) {
    const val = "'" + JSON.stringify(v === undefined ? null : v).replace(/'/g, "''") + "'::jsonb";
    await exec(`INSERT INTO ${metaTable} (key, value, updated_at) VALUES (${qs(k)}, ${val}, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
  }
}

async function mirrorKey(k, raw) {
  const cfg = M[k];
  if (!cfg) return;
  let j;
  try { j = JSON.parse(raw); } catch (e) { return; }
  if (cfg.tables === "weigh") {
    for (const [arr, table] of WEIGH_ARRAY_TABLES) {
      if (cfg.owns && !cfg.owns.includes(arr)) continue;
      await mirrorTable(table, j[arr] || [], ["id"]);
    }
    const metaPairs = Object.entries(j).filter(([mk]) => !cfg.arrays.includes(mk)).map(([mk, mv]) => [mk, mv]);
    if (cfg.meta) await upsertMeta(cfg.meta, metaPairs);
  } else if (cfg.tables === "prod") {
    await mirrorTable("prod_machines", j.machines || [], ["id"]);
    await mirrorTable("prod_people", j.people || [], ["id"]);
    await mirrorTable("prod_records", j.recs || [], ["id"]);
    await upsertMeta("sys_meta", [["prod_meta", j.meta ?? {}], ["prod_v", j.v ?? 1]]);
  } else if (cfg.tables === "scrap") {
    const rows = [];
    for (const [d, cats] of Object.entries(j.days || {})) {
      for (const [cat, v] of Object.entries(cats)) rows.push({ d, cat, ...v });
    }
    await mirrorTable("scrap_days", rows, ["d", "cat"]);
    const trows = Object.entries(j.targets || {}).map(([cat, value]) => ({ cat, value }));
    await mirrorTable("scrap_targets", trows, ["cat"]);
  } else if (cfg.tables === "badge") {
    const rows = Object.entries(j.recs || {}).map(([id, r]) => ({ id, ...r }));
    await mirrorTable("badge_records", rows, ["id"]);
    await upsertMeta("sys_meta", [
      ["badge_month", j.month ?? ""], ["badge_params", j.params ?? {}],
      ["badge_people", j.people ?? []], ["badge_reasons", j.reasons ?? []], ["badge_tpl", j.tpl ?? []],
    ]);
  }
}

/* ================= 运维辅助：独立触发部署/回滚 & 热备 ================= */
function createHotBackup(tag = "manual") {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const now = new Date();
  // 文件名时间与 deploy/backup.sh 保持一致：YYYYMMDD_HHMMSS，服务器本地时间
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const safeTag = String(tag || "manual").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  const filename = `ledger_${stamp}_${safeTag}.db`;
  const dest = path.join(BACKUP_DIR, filename);
  const escaped = dest.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  const stat = fs.statSync(dest);
  return { filename, path: dest, size: stat.size, createdAt: now.toISOString() };
}

/* 历史发布版本：读取各发布目录里的 version.json，补出版本号与提交说明（合并提交读成 PR 标题，见 versionNote） */
function releaseList() {
  const cur = String(VERSION_INFO.release || "");
  return listFilesSorted(RELEASES_DIR, (f) => !f.startsWith(".")).slice(0, 10).map((f) => {
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(RELEASES_DIR, f.name, "version.json"), "utf8")); } catch (e) {}
    const note = versionNote(meta.commit, meta.message);
    return {
      name: f.name, mtime: f.mtime, current: f.name === cur,
      commit: meta.commit || "", short: String(meta.commit || "").slice(0, 7), message: note.message, pr: note.pr,
      label: versionLabel(Object.assign({}, meta, { release: f.name })),
    };
  });
}

/* ================= 在线更新检查：比较远端仓库（GitHub / Gitee 双线路）与当前线上提交 ================= */
const GIT_REPO_DIR = process.env.GIT_REPO_DIR || "/opt/ledger/repo";
const GIT_SSH_CONFIG = process.env.GIT_SSH_CONFIG || "/opt/ledger/ssh/config";
const UPDATE_CHECK_TTL = 5 * 60 * 1000;   // 检查结果缓存时长，避免每次打开页面都去连远端仓库
const REMOTE_LABEL = { origin: "GitHub", gitee: "Gitee" };   // 其余远端按原名显示
const REMOTE_ORDER = ["origin", "gitee"];                    // 两路提交相同时的优先级（与 deploy.sh 一致）
let updateCheckCache = { at: 0, result: null };
let updateCheckRunning = null;

/* ================= 版本说明：一个版本 = 一个合并进主线的 PR =================
 * 合并提交的标题是「Merge pull request #51 from SuiDiFi/feat/…」，看不出改了什么。GitHub 合并 PR 时会把 PR 标题
 * 写在合并提交的正文第一行，版本说明就取这一行 —— 和 PR 列表里看到的那条标题是同一句话。
 * 所以开 PR 时标题要写成一句看得懂的更新说明（规范见 README「版本说明」）；直接推主线的提交照旧用提交标题。
 * version.json 里存的仍是提交标题（原始数据），这里是读的时候换：以前发布的老版本也一起变过来。
 * body 已读到时直接传进来，省一次 git；pr = PR 号（不是合并提交时为 0）。 */
const MERGE_PR_RE = /^Merge pull request #(\d+) from \S+/;
const prTitleCache = new Map();
function firstLine(s) {
  return String(s || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
}
function prTitleOf(commit) {
  const c = String(commit || "");
  if (!/^[0-9a-f]{7,40}$/.test(c)) return "";
  if (prTitleCache.has(c)) return prTitleCache.get(c);
  let title = "";
  try {
    // 只读本地仓库里的一个提交，不走网络；没有代码仓库（本地开发 / CI）或读不到时退回原标题
    const body = execFileSync("git", ["-C", GIT_REPO_DIR, "log", "-1", "--format=%b", c],
      { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: "0" }) });
    title = firstLine(body);
  } catch (e) {}
  prTitleCache.set(c, title);
  return title;
}
function versionNote(commit, message, body) {
  const msg = String(message || "");
  const m = MERGE_PR_RE.exec(msg);
  if (!m) return { message: msg, pr: 0 };
  return { message: (body === undefined ? "" : firstLine(body)) || prTitleOf(commit) || msg, pr: Number(m[1]) };
}

function runGit(args, timeoutMs) {
  return new Promise((resolve) => {
    // 与 deploy.sh 使用同一套 SSH 配置（只读部署密钥）；BatchMode 保证不会卡在交互提示上
    const env = Object.assign({}, process.env, {
      GIT_SSH_COMMAND: `ssh -F ${GIT_SSH_CONFIG} -o BatchMode=yes -o ConnectTimeout=8`,
      GIT_TERMINAL_PROMPT: "0",
    });
    execFile("git", args, { timeout: timeoutMs || 20000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", env }, (err, so, se) => {
      resolve({ ok: !err, out: String(so || "").trim(), timedOut: Boolean(err && err.killed), err: err ? (String(se || "").trim() || err.message) : "" });
    });
  });
}

// 从 git 的报错里挑出最能说明原因的一行（连接超时 / 被拒绝 / 认证失败等），截短后给页面显示
function gitErrorSummary(r) {
  if (r.timedOut) return "连接超时";
  const lines = String(r.err || "").split("\n").map((s) => s.trim()).filter(Boolean);
  const pick = lines.find((l) => /ssh:|unable to access|could not resolve|timed out|refused|Authentication failed|could not read|verification failed|not found|does not exist/i.test(l)) || lines[0] || "";
  return pick.replace(/^((fatal|error|warning):\s*)+/i, "").slice(0, 120);
}

// 拉取一路远端：成功时带回该远端分支的最新提交及其提交时间
async function fetchRemoteLine(remote, branch) {
  const line = { name: remote, label: REMOTE_LABEL[remote] || remote, ok: false, ms: 0, commit: "", short: "", time: 0, error: "" };
  const t0 = Date.now();
  // --no-write-fetch-head：多路并行拉取时互不写 FETCH_HEAD，避免锁冲突
  const f = await runGit(["-C", GIT_REPO_DIR, "fetch", "--quiet", "--no-write-fetch-head", remote, branch]);
  line.ms = Date.now() - t0;
  if (!f.ok) { line.error = gitErrorSummary(f); return line; }
  const ref = `refs/remotes/${remote}/${branch}`;
  const head = await runGit(["-C", GIT_REPO_DIR, "rev-parse", "--verify", "--quiet", ref]);
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) { line.error = `读取远端 ${branch} 分支失败`; return line; }
  line.commit = head.out;
  line.short = head.out.slice(0, 7);
  line.ok = true;
  const ct = await runGit(["-C", GIT_REPO_DIR, "log", "-1", "--format=%ct", head.out]);
  line.time = ct.ok && /^\d+$/.test(ct.out) ? Number(ct.out) * 1000 : 0;
  return line;
}

async function checkRemoteUpdate(force) {
  if (!force && updateCheckCache.result && Date.now() - updateCheckCache.at < UPDATE_CHECK_TTL) return updateCheckCache.result;
  if (updateCheckRunning) return updateCheckRunning;
  updateCheckRunning = (async () => {
    const result = { supported: true, hasUpdate: false, ahead: 0, commits: [], checkedAt: Date.now(), current: versionInfo(), lines: [], source: "", sourceLabel: "" };
    if (!fs.existsSync(path.join(GIT_REPO_DIR, ".git"))) {
      return Object.assign(result, { supported: false, error: "当前环境没有代码仓库，无法在线检查更新（仅云端服务器支持）" });
    }
    // 更新脚本运行期间不动仓库（它会 reset 到远端分支），等它结束再检查
    if (fs.existsSync(DEPLOY_LOCK)) return Object.assign(result, { deploying: true, error: "更新任务正在执行，请稍后再检查" });
    const branch = String(VERSION_INFO.branch || "main");
    const cur = String(VERSION_INFO.commit || "");
    const listed = await runGit(["-C", GIT_REPO_DIR, "remote"]);
    if (!listed.ok || !listed.out) return Object.assign(result, { supported: false, error: "代码仓库没有配置远端仓库，无法在线检查更新" });
    const rank = (r) => { const i = REMOTE_ORDER.indexOf(r); return i < 0 ? REMOTE_ORDER.length : i; };
    const remotes = listed.out.split("\n").map((s) => s.trim()).filter(Boolean)
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    // 各线路并行拉取、互不等待；某一路失败不影响其他线路
    result.lines = await Promise.all(remotes.map((r) => fetchRemoteLine(r, branch)));
    const usable = result.lines.filter((l) => l.ok);
    if (!usable.length) {
      return Object.assign(result, { error: "所有更新线路均无法连接：" + result.lines.map((l) => `${l.label} ${l.error || "失败"}`).join("；") });
    }
    // 取提交最新的一路（镜像同步有延迟时以提交更新的那路为准）；提交时间相同保留排在前面的
    const best = usable.reduce((a, b) => (b.time > a.time ? b : a));
    result.source = best.name;
    result.sourceLabel = best.label;
    result.remote = { commit: best.commit, short: best.short };
    if (cur && cur !== "local-dev" && best.commit !== cur) {
      // 只数主线上的提交（--first-parent）：一次更新 = 一个合并进主线的 PR，不把它里面的功能提交再算一遍
      const cnt = await runGit(["-C", GIT_REPO_DIR, "rev-list", "--count", "--first-parent", `${cur}..${best.commit}`]);
      if (cnt.ok && /^\d+$/.test(cnt.out)) {
        result.ahead = Number(cnt.out);
        result.hasUpdate = result.ahead > 0;
      }
      if (result.hasUpdate) {
        // 一条 = 一次更新；带上正文，合并提交从正文里读出 PR 标题（versionNote）
        const lg = await runGit(["-C", GIT_REPO_DIR, "log", "--first-parent", "--format=%h%x1f%s%x1f%ci%x1f%b%x1e", "-n", "20", `${cur}..${best.commit}`]);
        if (lg.ok) {
          result.commits = lg.out.split("\x1e").map((l) => l.trim()).filter(Boolean).map((l) => {
            const [hash, subject, date, body] = l.split("\x1f");
            const note = versionNote(hash, subject, body);
            return { hash, subject: note.message, pr: note.pr, date };
          });
        }
      }
    }
    return result;
  })();
  try {
    const r = await updateCheckRunning;
    // 更新进行中 / 连接失败属于临时状态，不进缓存，下次请求会重新检查
    if (!r.deploying && !r.error) updateCheckCache = { at: Date.now(), result: r };
    return r;
  } finally {
    updateCheckRunning = null;
  }
}

function triggerDetachedScript(scriptPath, args = []) {
  if (!scriptPath || !fs.existsSync(scriptPath)) {
    throw new Error(`未找到部署脚本: ${scriptPath}（仅在云端服务器环境可用）`);
  }
  // 优先用 systemd-run 在独立瞬时 unit 中运行，确保蓝绿切换停止旧服务时绝不误杀更新脚本
  const unitName = `ledger-op-${Date.now()}`;
  const hasSystemdRun = process.platform === "linux" && fs.existsSync("/usr/bin/systemd-run");
  if (hasSystemdRun) {
    const child = spawn("/usr/bin/systemd-run", ["--unit=" + unitName, "--no-block", "--collect", "/bin/bash", scriptPath, ...args], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { mode: "systemd-run", unit: unitName };
  }
  const child = spawn("/bin/bash", [scriptPath, ...args], { detached: true, stdio: "ignore" });
  child.unref();
  return { mode: "spawn-detached", pid: child.pid };
}

function listFilesSorted(dir, filterFn) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => !filterFn || filterFn(f))
    .map((f) => {
      const fp = path.join(dir, f);
      try {
        const st = fs.statSync(fp);
        return { name: f, size: st.size, mtime: st.mtime.toISOString(), isDir: st.isDirectory() };
      } catch (e) { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
}

function resolvePythonExe() {
  const candidates = [
    process.env.KQ_PYTHON,
    process.platform === "linux" ? "/usr/bin/python3" : null,
    "python3",
    "D:\\VibeTrading\\Python\\python.exe",
    "python",
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.includes("/") || c.includes("\\")) {
      try { fs.accessSync(c); return c; } catch (e) {}
    } else {
      return c;
    }
  }
  return "python3";
}

/* ================= 页面路由表（仅从磁盘读取，已停用旧 PAGE_SYNC 覆写） ================= */
// 工作台外壳本体（下面这三条地址）下发时不注入桥接脚本；其余页面都注入（见下面「业务页面路由」）
const SHELL_PATHS = new Set(["/", "/console-v2", "/console-v1"]);
const PAGE = {
  // 2026-12-17 起默认入口是新版工作台：登录后、打开站点根地址、旧链接 /#/模块 都落在这一页（地址格式与旧版相同，旧书签不用改）。
  // /console-v2 是它原来的地址，保留为同一页的别名：旧书签、各处写死的链接照常能开，页面打开后地址会自己变回 /。
  "/": ["console-v2.html", "text/html; charset=utf-8"],
  "/console-v2": ["console-v2.html", "text/html; charset=utf-8"],
  // 旧版操控台（多标签那一套界面）：2026-12-17 起从 / 挪到这里，冻结保留作应急备用——不加功能、不改外观，各处菜单里没有它的入口。
  "/console-v1": ["console.html", "text/html; charset=utf-8"],
  "/panel": ["index.html", "text/html; charset=utf-8"],
  "/weigh": ["sys/原料称重管理系统.html", "text/html; charset=utf-8"],
  "/wms": ["sys/物料收发存系统.html", "text/html; charset=utf-8"],
  // 新版外观的收发存页面（样板）：第三项是「引擎文件」。返回时把它的全部脚本与样式原样拼进 wms-v2.html，
  // 见下方 composeV2Page —— 计算、存储、导入导出、云同步只有原页面里的一份。
  "/wms-v2": ["wms-v2.html", "text/html; charset=utf-8", "sys/物料收发存系统.html"],
  "/prod": ["sys/产量统计系统.html", "text/html; charset=utf-8"],
  "/prodembed": ["sys/产量统计系统.html", "text/html; charset=utf-8"],
  // 压出产量工作台：2026-12-12 误按备份恢复成独立板块（真正的领导需求是隔离膜台账，已由 /glm 承接），
  // 当天并入「产量统计 › 产量明细」的「压出产量工作台」只读视图（数据同 prod_stat_v1），独立板块撤掉，
  // 旧地址 /yywb 由下方跳转段 302 到 /prod?view=detail。
  "/badge": ["sys/半制品报废与脱节系统.html", "text/html; charset=utf-8"],
  "/gangxiao": ["sys/半制品岗效报表.html", "text/html; charset=utf-8"],
  "/huisi": ["sys/回丝率分析看板.html", "text/html; charset=utf-8"],
  // 隔离膜台账：2026-12-12 起换成领导做的「薄膜领用库存台账系统」（录入工作台 + 数据看板 + 导出长图，数据键 filmLedger_v1）。
  // 旧页面 sys/隔离膜台账看板.html 与其 gelimo_ledger_v1 数据保留备查（回退时把这里改回去即可）。
  "/glm": ["glm.html", "text/html; charset=utf-8"],
  "/kaoqin": ["kaoqin.html", "text/html; charset=utf-8"],
  // 返回胶汇总：2026-12-25 换成领导做的「回丝与返回胶管理系统」（五段数据看板 + 三张录入表 + 预警与数据设置），
  // 套 V2 主题、数据走云同步（键 huisi_fhj_fg_v1）；旧版「回丝与返回胶库存汇总」huisi_fhj_v1 的月份数据首次打开自动迁入，旧键原值另存备份。
  "/huisi-fhj": ["huisi-fhj.html", "text/html; charset=utf-8"],
  // 意见 #35：物料收发存加「返回胶收进」「发出回丝」两模块，领导版布局 + V2 主题 + 云同步（数据键 fanhuijiao_shoujin_v1 / fhj_songhuisi_v1 / fhj_banhuisi_v1）
  "/fhj-shoujin": ["fhj-shoujin.html", "text/html; charset=utf-8"],
  "/fhj-songhui": ["fhj-songhui.html", "text/html; charset=utf-8"],
  // 胶料收进明细：把「收进返回胶」「发出回丝」两个界面合成一页（顶部页签切换，iframe 懒加载，记住上次选择）
  "/jiaoliao-detail": ["jiaoliao-detail.html", "text/html; charset=utf-8"],
  // 收进原料：按日录入重量（对应 Excel「原料领料明细」版式）+ 看板（当日 / 总收进量 KPI 与日 / 周 / 月柱形对比）
  "/yuanliao": ["yuanliao.html", "text/html; charset=utf-8"],
  // 二合一页面：考勤统计 + 岗效报表（combo.html，按路径选择组合）
  "/kaoqin-gangxiao": ["combo.html", "text/html; charset=utf-8"],
  // 工时核对 · 加班管控：原「加班预警看板」「工序班次KPI汇总」合并成的统一页面（旧地址 /kaoqin-warn、/kpi 在下方 302 到这里）
  "/kaoqin-warn-kpi": ["workhour.html", "text/html; charset=utf-8"],
  // 意见反馈：提想法、报问题（新版外观的独立页面，数据走 /api/feedback/*，见「意见反馈」一节）
  "/feedback": ["feedback.html", "text/html; charset=utf-8"],
  // 智能助手：考勤扫描件识别的任务面板（上传照片、看进度和结果、认不出月份 / 队伍的在这里选），数据走 /api/ocr/*，见 lib/ocr.js
  "/assistant": ["assistant.html", "text/html; charset=utf-8"],
};

// 板块登记表自检：简称的规则（见 assets/modules.js 文件头）+ 业务板块登记的地址都要在上面这张表里。
// 改错了启动就报，冒烟测试先拦住，不会带上线。
for (const p of LEDGER_MODULES.check()) throw new Error("板块登记表（assets/modules.js）：" + p);
for (const m of LEDGER_MODULES.MODULES) {
  if (!m.biz) continue;
  for (const p of [m.path, m.v2path]) if (p && !(p in PAGE)) throw new Error("板块登记表：「" + m.name + "」的地址 " + p + " 不在 PAGE 里");
}

// 统一操控台桥接：所有子页在响应时注入 shell-bridge.js（不改动任何业务 HTML 源文件）
// 注意：不能用 toLowerCase() 后的下标切原串（内嵌 JS 库含会改变串长的特殊字符，会造成错位），
// 这里始终在原文上用正则定位，并要求目标标签处于所有 <script> 块之外。
// 注入点优先选 </head> 前：桥接脚本在 head 阶段同步执行，可赶在首帧绘制前隐藏
// 操控台内页面自身的导航（如 /badge 的顶部视图条 #nav），避免“先绘制再隐藏”的闪烁。
function injectShellBridge(html) {
  const tag = '\n<script src="/assets/shell-bridge.js"></script>\n';
  const outsideScripts = (idx) => {
    const before = html.slice(0, idx);
    const opens = (before.match(/<script\b/gi) || []).length;
    const closes = (before.match(/<\/script\s*>/gi) || []).length;
    return opens === closes;
  };
  const reHead = /<\/head\s*>/gi;
  let idx = -1;
  for (let m = reHead.exec(html); m; m = reHead.exec(html)) {
    if (outsideScripts(m.index)) idx = m.index;
  }
  if (idx < 0) {
    const reBody = /<\/body\s*>/gi;
    for (let m = reBody.exec(html); m; m = reBody.exec(html)) {
      if (outsideScripts(m.index)) idx = m.index;
    }
  }
  if (idx >= 0) return html.slice(0, idx) + tag + html.slice(idx);
  return html + tag;
}

/* ================= 新版外观页面：界面层模板 + 原页面的引擎（样板，目前只有 /wms-v2） =================
   PAGE 表里带第三项（引擎文件）的路由按这种方式返回。模板里有两个占位注释，各只能出现一次：
     - <!--v2:legacy-style-->（在 <style> 里）：放进引擎文件 <style> 的全部内容，改写选择器后隔离（旧视图、旧弹窗照旧用）；
     - <!--v2:engine-->（在 body 末尾）：放进引擎文件全部 <script> 块，一个字符不改（含数据块与云同步）；
       开头标签上带 data-no-compose 的除外 —— 那是引擎页面自己 <head> 里接 V2.0 主题用的两段（外观引导脚本、共用的外观脚本），
       模板页 <head> 里有同样的一份，拼过来会重复加载、多挂一套监听。
   逻辑因此只有一份：原页面改了计算或录数，新版页面自动跟着变。每次请求都重新读盘，与原页面一样改完刷新即生效。 */
function composeV2Page(viewFile, engineFile) {
  const view = fs.readFileSync(path.join(__dirname, viewFile), "utf8");
  const src = fs.readFileSync(path.join(__dirname, engineFile), "utf8");
  const css = [...src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const scripts = (src.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi) || []).filter((s) => !/^<script\b[^>]*\sdata-no-compose\b/.test(s));
  const parts = { "legacy-style": () => scopeLegacyCss(css), engine: () => scripts.join("\n") };
  // 占位在模板里必须恰好出现一次（注释里也不能提到，否则会被当成占位替换掉）
  for (const name of Object.keys(parts)) {
    const n = view.split("<!--v2:" + name + "-->").length - 1;
    if (n !== 1) throw new Error("composeV2Page：" + viewFile + " 里的占位 <!--v2:" + name + "--> 应出现 1 次，实际 " + n + " 次");
  }
  // 替换内容用函数返回：脚本与样式里的 $& $1 之类不能被当成替换模式
  return view.replace(/<!--v2:(legacy-style|engine)-->/g, (_, name) => parts[name]());
}

/* 旧样式隔离：旧页面把变量挂在 :root、排版挂在 body、并给所有元素写了规则，直接放进新页面会污染新界面。
   这里在返回时改写选择器（规则本身一条不动）：
     - :root { … }        → .wms-legacy { … }      变量挂到隔离区根节点，旧内容照常 var(--x)
     - body { … }         → .wms-legacy { … }      旧内容的字体、字号、行高、文字色与原来一致
     - html / body 的其余规则（页面级） → 丢弃，新页面自己负责
     - 其余规则           → 包进 @scope (.wms-legacy) { … }，只对隔离区里的元素生效，不外泄
   @keyframes / @font-face 这类不能放进 @scope 的，照旧留在最外层。 */
function scopeLegacyCss(css) {
  // 按花括号深度切出顶层块（跳过注释与字符串里的括号）；@media 这类整块算一个块，原样带走
  const blocks = [];
  let depth = 0, quote = "", comment = false, start = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i], n = css[i + 1];
    if (comment) { if (c === "*" && n === "/") { comment = false; i++; } continue; }
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === "/" && n === "*") { comment = true; i++; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "{") depth++;
    else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0) { blocks.push(css.slice(start, i + 1)); start = i + 1; }
    }
  }
  const head = [], scoped = [], loose = [];
  for (const raw of blocks) {
    const block = raw.trim();
    const brace = block.indexOf("{");
    if (brace < 0) continue;
    const sel = block.slice(0, brace).replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (sel === ":root" || sel === "body") head.push(".wms-legacy " + block.slice(brace));
    else if (/^@(?:keyframes|font-face|font-feature-values|property)\b/i.test(sel)) loose.push(block);
    else scoped.push(block);
  }
  return loose.join("\n") + "\n" + head.join("\n") + "\n@scope (.wms-legacy) {\n" + scoped.join("\n") + "\n}\n";
}

// 角色保护：只读账号（viewer）禁止调用的所有业务写入接口
const EDITOR_WRITE_PATHS = new Set([
  "/api/ls/put",
  "/api/save",
  "/api/del",
  "/api/kaoqin/cell",
  "/api/kaoqin/cells",
  "/api/kaoqin/person",
  "/api/kaoqin/import",
  "/api/kaoqin/review/keep",
  "/api/kaoqin/review/name",
  "/api/kaoqin/review/moves",
  "/api/kaoqin/team",
  "/api/kaoqin/people/delete",
  "/api/kaoqin/restore",
  "/api/kaoqin/leave",
  "/api/kaoqin/leave/delete",
  "/api/kaoqin/rollover",
  "/api/kaoqin/rollover/undo",
  "/api/kpi/quota",
  "/api/kpi/import",
  "/api/kaoqin-warn/import",
  "/api/workhour/settings",
  "/api/workhour/action",
  "/api/badge/fix-names",
  "/api/badge/roster-fill",
  "/api/workhour/enroll",
  "/api/workhour/alias",
  "/api/workhour/mgmt",
  "/api/workhour/roster-edit",
  "/api/simatt",
]);

/* ================= 工时核对 · 加班管控：统一的出勤人日模型 =================
   数据来源与 /api/kpi/data 相同（kpi_raw_v1 → kaoqinwarn_data_v1.detail，两份都有时取日期更新的一份），定员读 kpi_quota_v1；
   口径设置（workhour_settings_v1）与处理记录（workhour_actions_v1）也存在 ls_store。
   服务端只做「清洗 + 每人连续出勤天数 + 管控状态」，工时汇总、筛选和下钻都由页面在同一份模型上计算。 */
const WORKHOUR_DEFAULTS = { shiftHours: { "白班": 12, "夜班": 12 }, remindDay: 5, restDay: 6, placeholders: ["停机"] };

/* ---------- 每日出勤名单的「管理岗」（意见 #7，2026-12） ----------
   担当 / 值班长（白班、夜班；意见 #39 拆开）三种岗位，存 workhour_mgmt_v1（ls_store）：
     quotas  { 担当: 定员, 值班长·白班: 定员, 值班长·夜班: 定员 }
     people  { 日期: { 担当: [姓名…], 值班长·白班: [姓名…], 值班长·夜班: [姓名…] } }   某天在岗的管理岗名单（用户 2026-12-09：群里不报管理岗，名单由他本人在页面上录）
     pool    { 担当: [姓名…], 值班长·白班: [姓名…], 值班长·夜班: [姓名…] }            名单库：录过的名字留在这里，页面上点选
   旧数据的键「值班长」在读取时（whMgmtOf）内存迁移：people 按人数拆到白班 / 夜班，pool 并进两个新键，不写回存储。
     actual  { 日期: { 担当: 人数 } }                      早先按天手填的实到人数（兼容保留，页面已不再这样录）
     hours   { 日期: { 姓名: 8 } }                        这天按 8 小时计的管理岗（名单里没标的人都按 12 小时；用户 2026-12-10：管理岗有上 8 小时班的）
     def     { 姓名: 8 }                                  这个人上 8 小时班：录进哪一天的名单都默认按 8 小时，直到在卡片上改回
   给「每日出勤名单」的管理岗卡片和当日 KPI 汇报框用；工时核对页另外把它算成「标准工时核对」里的「管理岗 · 全天」一行（页面侧合成，见 workhour.html 的 mgAgg）；加班管控不算管理岗。
   某天某岗位的实到取数顺序（页面 mgmtInfo）：录了名单按名单人数 → 群名单里当天有这个岗位的记录按记录数 → 早先手填的实到。 */
const WH_MGMT_ROLES = ["担当", "值班长·白班", "值班长·夜班"];   // 意见 #39：值班长拆白班 / 夜班（各 1 人）
const WH_MGMT_DEFAULT = { quotas: { "担当": 2, "值班长·白班": 1, "值班长·夜班": 1 }, actual: {}, pool: { "担当": [], "值班长·白班": [], "值班长·夜班": [] }, people: {}, hours: {}, def: {} };
const WH_MGMT_LABEL = { "值班长·白班": "值班长（白班）", "值班长·夜班": "值班长（夜班）" };   // 给用户看的岗位名（存储键仍是 ·白班 / ·夜班）
const whMgmtLabel = (r) => WH_MGMT_LABEL[r] || r;
const WH_MGMT_SHORT = 8, WH_MGMT_DEFAULT_HOURS = 12;   // 管理岗里上 8 小时班的人按 8 小时计，其余按 12 小时（管理岗都是长白班，用户 2026-12-10）
/* 管理岗「8 小时」标记里的姓名键：1~20 个字，不带几个人的分隔符 */
function whMgmtShortName(nm) { return typeof nm === "string" && nm.length > 0 && nm.length <= 20 && !/[\u0000-\u001f\u007f、,，;；/|]/.test(nm); }
/* 一份姓名清单（写接口和读取共用）：数组里每个都是 1~20 个字的姓名（去掉空白、去重）。
   「张三、李四」这种几个人写在一起的不算一个姓名，页面上拆开以后才提交。合法返回姓名数组，不合法返回 null；max = 最多几个人 */
function whMgmtNames(list, max) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (let x of list) {
    if (typeof x !== "string") return null;
    x = x.replace(/\s+/g, "");
    if (!x || x.length > 20 || /[\u0000-\u001f\u007f、,，;；/|]/.test(x)) return null;
    if (!out.includes(x)) out.push(x);
  }
  if (out.length > max) return null;
  return out;
}
/* 读出存储的 mgmt 并兜底：读不到 / 存坏了 / 字段缺了，都回到默认值（页面拿到的结构永远完整） */
function whMgmtOf(raw) {
  const out = { quotas: Object.assign({}, WH_MGMT_DEFAULT.quotas), actual: {}, pool: {}, people: {}, hours: {}, def: {} };
  for (const r of WH_MGMT_ROLES) out.pool[r] = [];
  if (raw && typeof raw === "object") {
    for (const r of WH_MGMT_ROLES) {
      const v = Number(raw.quotas && raw.quotas[r]);
      if (Number.isFinite(v) && v >= 0 && v <= 50) out.quotas[r] = v;
    }
    if (raw.actual && typeof raw.actual === "object") out.actual = raw.actual;
    if (raw.pool && typeof raw.pool === "object" && !Array.isArray(raw.pool)) {
      for (const r of WH_MGMT_ROLES) { const a = whMgmtNames(raw.pool[r], 100); if (a) out.pool[r] = a; }
      // 旧键「值班长」的名单库并进白班、夜班两个新名单库（去重）；只在内存里迁移，不写回存储
      const oldPool = whMgmtNames(raw.pool["值班长"], 100);
      if (oldPool) for (const r of ["值班长·白班", "值班长·夜班"]) for (const nm of oldPool) if (!out.pool[r].includes(nm) && out.pool[r].length < 100) out.pool[r].push(nm);
    }
    if (raw.people && typeof raw.people === "object" && !Array.isArray(raw.people)) {
      for (const [dt, day] of Object.entries(raw.people)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || !day || typeof day !== "object" || Array.isArray(day)) continue;
        const o = {};
        for (const r of WH_MGMT_ROLES) { if (Array.isArray(day[r])) { const a = whMgmtNames(day[r], 50); if (a) o[r] = a; } }
        // 意见 #39：旧键「值班长」按人数拆到白班 / 夜班（2 人 → 白班第 1 人、夜班第 2 人；1 人 → 白班；>2 人 → 白班前一半向上取整）
        // 只在内存里迁移，不写回存储；那天已经有新键的岗位不动，只补缺的那个
        if (Array.isArray(day["值班长"])) {
          const old = whMgmtNames(day["值班长"], 50);
          if (old && old.length) {
            const half = Math.ceil(old.length / 2);
            if (!Array.isArray(o["值班长·白班"])) o["值班长·白班"] = old.slice(0, half);
            if (old.length > 1 && !Array.isArray(o["值班长·夜班"])) o["值班长·夜班"] = old.slice(half);
          }
        }
        if (Object.keys(o).length) out.people[dt] = o;
      }
    }
    if (raw.hours && typeof raw.hours === "object" && !Array.isArray(raw.hours)) {
      for (const [dt, day] of Object.entries(raw.hours)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || !day || typeof day !== "object" || Array.isArray(day)) continue;
        const o = {};
        for (const [nm, v] of Object.entries(day)) if (whMgmtShortName(nm) && v === WH_MGMT_SHORT) o[nm] = WH_MGMT_SHORT;
        if (Object.keys(o).length) out.hours[dt] = o;
      }
    }
    if (raw.def && typeof raw.def === "object" && !Array.isArray(raw.def)) {
      for (const [nm, v] of Object.entries(raw.def)) if (whMgmtShortName(nm) && v === WH_MGMT_SHORT) out.def[nm] = WH_MGMT_SHORT;
    }
  }
  return out;
}

/* ---------- 岗位明细的人工修改（用户 2026-12-10：「岗位明细表可编辑：改姓名、能加减人、换机台」「改了一直有效」「改过的格子要标出来」） ----------
   每日出勤名单是整包导入覆盖的（/api/kaoqin-warn/import），页面上改的东西必须另存一层。存 workhour_roster_edit_v1（ls_store）：
     edits  { 键: { n?: 新姓名, m?: 新机台, r?: 新岗位, at, by, note } }   改：名单里原来的一条
     dels   { 键: { at, by, note } }                                      删：名单里原来的一条
     adds   [ { d, s, p, m, r, n, at, by, note } ]                        加：名单里没有的人（以后改他 / 删他直接动这一条）
     log    [ { t, at, by, text } ]                                        最近 300 条
   键 = [日期, 班次, 工序, 机台, 岗位, 姓名].join("\u0001")，取名单里那条记录的值（校准后的姓名、归一化后的机台）。
   读取时在 buildWorkhourModel 里套用（whRosterApply）：人工修改优先于名单；对不上的（名单后来把那条改了 / 删了）记成待核实 ovlost，
   套用后同一天同一班次重名的记成 ovdup。只许管理员改（POST /api/workhour/roster-edit）。 */
const WH_RE_KEY = "workhour_roster_edit_v1";
const whReKey = (c) => [c.d, c.s, c.p, c.m, c.r, c.n].join("\u0001");
const whReUnkey = (k) => { const a = k.split("\u0001"); return { d: a[0], s: a[1], p: a[2], m: a[3], r: a[4], n: a[5] }; };
/* 工序 / 班次 / 机台 / 岗位：去掉首尾空白后不超过 20 个字，不带控制字符（allowEmpty = 允许空，如不挂机台的岗位） */
function whReStr(v, allowEmpty) {
  if (typeof v !== "string") return false;
  const t = v.trim();
  return (allowEmpty ? true : t.length > 0) && t.length <= 20 && !/[\u0000-\u001f\u007f]/.test(t);
}
/* 姓名：1~20 个字，不带控制字符，也不带「张三、李四」这种几个人的分隔符 */
function whReName(v) {
  if (typeof v !== "string") return false;
  const t = v.trim();
  return t.length > 0 && t.length <= 20 && !/[\u0000-\u001f\u007f、,，;；/|<>"]/.test(t);
}
/* 读出存储的人工修改并兜底：读不到 / 存坏了 / 字段缺了，都回到空的结构；不合法的条目丢掉 */
function whRosterEditOf(raw) {
  const out = { edits: {}, dels: {}, adds: [], log: [] };
  if (!raw || typeof raw !== "object") return out;
  const meta = (v) => { const o = { at: Number(v.at) || 0, by: String(v.by || "") }; if (typeof v.note === "string" && v.note) o.note = v.note.slice(0, 100); return o; };
  for (const [k, v] of Object.entries(raw.edits && typeof raw.edits === "object" ? raw.edits : {})) {
    if (!v || typeof v !== "object") continue;
    const e = meta(v);
    if (v.n !== undefined && whReName(v.n)) e.n = v.n.trim();
    if (v.m !== undefined && whReStr(v.m, true)) e.m = v.m.trim();
    if (v.r !== undefined && whReStr(v.r, true)) e.r = v.r.trim();
    if (e.n !== undefined || e.m !== undefined || e.r !== undefined) out.edits[k] = e;
  }
  for (const [k, v] of Object.entries(raw.dels && typeof raw.dels === "object" ? raw.dels : {})) if (v && typeof v === "object") out.dels[k] = meta(v);
  for (const a of Array.isArray(raw.adds) ? raw.adds : []) {
    if (!a || !/^\d{4}-\d{2}-\d{2}$/.test(String(a.d)) || !whReStr(a.s) || !whReStr(a.p) || !whReStr(a.m, true) || !whReStr(a.r, true) || !whReName(a.n)) continue;
    out.adds.push({ d: a.d, s: a.s.trim(), p: a.p.trim(), m: a.m.trim(), r: a.r.trim(), n: a.n.trim(), at: Number(a.at) || 0, by: String(a.by || ""), note: typeof a.note === "string" ? a.note.slice(0, 100) : "" });
  }
  if (Array.isArray(raw.log)) out.log = raw.log.filter((x) => x && typeof x === "object").slice(-300);
  return out;
}
/* 把人工修改套在清洗好的记录上：返回 { records（套用后的）, tombs（被删的）, issues（ovlost / ovdup） }
     改过的带 ov:"edit" + ovFrom（原值）；加的带 ov:"add"；加的人名单里现在有了（一模一样的一条）就不再加；
     同一人同一天同一班次只能有一条（人工改名 / 加人正好撞上已有的名字）：留先出现的，后出现的丢掉并记 ovdup */
function whRosterApply(records, ov) {
  const out = { records: [], tombs: [], issues: [] };
  const srcKeys = new Set(records.map(whReKey));
  const usedEdit = new Set(), usedDel = new Set();
  for (const r of records) {
    const k = whReKey(r);
    if (ov.dels[k]) {
      usedDel.add(k);
      const d = ov.dels[k];
      out.tombs.push(Object.assign({}, r, { ovAt: d.at, ovBy: d.by, ovNote: d.note || "" }));
      continue;
    }
    const e = ov.edits[k];
    if (e) {
      usedEdit.add(k);
      out.records.push(Object.assign({}, r, { n: e.n !== undefined ? e.n : r.n, m: e.m !== undefined ? e.m : r.m, r: e.r !== undefined ? e.r : r.r, ov: "edit", ovFrom: { n: r.n, m: r.m, r: r.r }, ovAt: e.at, ovBy: e.by, ovNote: e.note || "" }));
    } else out.records.push(r);
  }
  for (const k of Object.keys(ov.edits)) if (!usedEdit.has(k)) out.issues.push(Object.assign({ t: "ovlost", what: "edit", key: k, e: ov.edits[k] }, whReUnkey(k)));
  for (const k of Object.keys(ov.dels)) if (!usedDel.has(k)) out.issues.push(Object.assign({ t: "ovlost", what: "del", key: k, e: ov.dels[k] }, whReUnkey(k)));
  for (const a of ov.adds) {
    if (srcKeys.has(whReKey(a))) continue;   /* 名单里现在已经有这个人了（群里报上来了），这条加人不再需要 */
    out.records.push({ d: a.d, s: a.s, p: a.p, m: a.m, r: a.r, n: a.n, raw: a.n, nst: "", ov: "add", ovAt: a.at, ovBy: a.by, ovNote: a.note || "" });
  }
  const seen = new Set();
  out.records = out.records.filter((r) => {
    const k = r.n + "\u0001" + r.d + "\u0001" + r.s;
    if (!seen.has(k)) { seen.add(k); return true; }
    out.issues.push({ t: "ovdup", d: r.d, s: r.s, n: r.n, p: r.p });
    return false;
  });
  return out;
}

/* ---------- 模拟考勤（意见 #21，2026-12-15 定位：做在「考勤统计」里的当月草表） ----------
   把每日出勤名单排成正式考勤表的格子：这天名单里有白班的格子 = Y1、有夜班的 = Y3（两个班都有 = Y1+Y3，多为同一台机被报了两遍），
   当班没统计到的人留空。行 = 本月考勤名册（新月份没名单时考勤页会自动从上月顺延在职人员，所以和录入表同一批人；
   名单里有、名册还没有的人作 extras 由页面单独一组列出）。领导拿它先排一版考勤（给厂长过目）、每周对照纸质考勤改格子：
   手工改的另存一层（导入名单不会盖掉），每次修改都记进 log，「修改明细」能看全、能导出。存 workhour_simatt_v1（ls_store）：
     cells  { 键: { v, at, by } }                       手工改过的格子；键 = 日期 + "\u0001" + 姓名，v ∈ WH_SIM_VALUES（"" = 明确改成空）
     log    [ { t, d, n, from, to, at, by } ]           最近 2000 条修改；t = set 手工改 / reset 撤销手工修改（回到名单推导值）
   格子的推导值不存：GET /api/simatt/data 现算带回（whSimMonthCells），改格时服务端也算一遍（from / to 要用到）。
   只许管理员改（POST /api/simatt）；模拟考勤只是名单的另一种排法，不影响考勤统计 / 工时 / 人数 / 加班管控的任何数字。 */
const WH_SIM_KEY = "workhour_simatt_v1";
const WH_SIM_VALUES = ["Y1", "Y3", "休", "E", "+", "M", "A", "B", "0", ""];
/* 读出存储的模拟考勤修改并兜底：读不到 / 存坏了 / 字段不合法的条目丢掉（键里的姓名不查名册——名册是按月的，删了历史月份会误伤） */
function whSimOf(raw) {
  const out = { cells: {}, log: [] };
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw.cells && typeof raw.cells === "object" ? raw.cells : {})) {
    if (!v || typeof v !== "object" || !WH_SIM_VALUES.includes(v.v) || !/^\d{4}-\d{2}-\d{2}\u0001/.test(k)) continue;
    const n = k.slice(11);
    if (!whReName(n)) continue;
    out.cells[k] = { v: v.v, at: Number(v.at) || 0, by: String(v.by || "") };
  }
  if (Array.isArray(raw.log)) out.log = raw.log
    .filter((x) => x && typeof x === "object" && /^\d{4}-\d{2}-\d{2}$/.test(String(x.d)) && whReName(x.n) && WH_SIM_VALUES.includes(x.to) && WH_SIM_VALUES.includes(x.from === undefined ? "" : x.from))
    .slice(-2000)
    .map((x) => ({ t: x.t === "reset" ? "reset" : "set", d: String(x.d), n: String(x.n), from: x.from === undefined ? "" : x.from, to: x.to, at: Number(x.at) || 0, by: String(x.by || "") }));
  return out;
}
/* 某个月的真实考勤（kaoqin_days）按 日期\1基础姓名 归并：一格一个代码是铁律（11 月完整考勤 7819 格无一例外），
   同日双班用它仲裁。姓名带「(班组)」后缀的先去掉再对（与出勤名单校准后的基础姓名对上） */
function whSimRealMap(month) {
  const map = new Map();
  if (!/^\d{4}-\d{2}$/.test(month || "")) return map;
  const base = (n) => String(n).replace(/（[^）]*）$/, "").replace(/\([^)]*\)$/, "").trim();
  for (const r of db.prepare("SELECT name, d, code FROM kaoqin_days WHERE month = ?").all(month)) {
    const k = month + "-" + String(r.d).padStart(2, "0") + "\u0001" + base(r.name);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(String(r.code || "").trim());
  }
  return map;
}
/* 某人某天的格值：名单推导（白班 Y1 / 夜班 Y3，别的班次名照原样）。
   同日双班（Y1+Y3 这种，多为同一台机在两个班次都被报了名字）用真实考勤仲裁：
     真实考勤这天只有一个代码（或全是空格 = 休）→ 按它来（resolved = true）；
     真实考勤还没识别到 / 是存疑「？」→ v 为空 + double 标记（页面红框空格标出来，等识别或手工定）。
   返回 { v, double, resolved }：v = "" 表示这格没统计到或待定。 */
function whSimCell(records, realMap, d, n) {
  const shifts = [];
  for (const r of records) if (r.d === d && r.n === n && !shifts.includes(r.s)) shifts.push(r.s);
  const one = (s) => (/夜/.test(s) ? "Y3" : /中/.test(s) ? "Y2" : /白|早/.test(s) ? "Y1" : s);
  const derived = shifts.length ? shifts.map(one).join("+") : "";
  if (!derived.includes("+")) return { v: derived, double: false, resolved: false };
  const codes = realMap.get(d + "\u0001" + n);
  if (codes) {
    const uniq = [...new Set(codes.filter((c) => c && c !== "？"))];   // 空格 = 真实考勤这天没写（按休息）
    if (uniq.length === 1) return { v: uniq[0], double: true, resolved: true };
    if (uniq.length === 0 && !codes.some((c) => c === "？")) return { v: "", double: true, resolved: true };
  }
  return { v: "", double: true, resolved: false };
}
/* 某个月的推导格值：窗口里的记录落到这个月的 1~NDAY。
   返回 { cells（"日期\1姓名": 代码，不含空格和待定的双班）, doubles（双班还没定的：日期、姓名、两班记录）, resolved（已按真实考勤定的双班格数）} */
function whSimMonthCells(records, month) {
  const cells = {}, doubles = [];
  let resolved = 0;
  if (!/^\d{4}-\d{2}$/.test(month || "")) return { cells, doubles, resolved };
  const pre = month + "-", nd = whMonthDays(month);
  const realMap = whSimRealMap(month);
  const seen = new Set();
  for (const r of records) {
    if (!r.d || !r.n || !r.d.startsWith(pre) || Number(r.d.slice(8)) > nd) continue;
    const k = r.d + "\u0001" + r.n;
    if (seen.has(k)) continue;
    seen.add(k);
    const c = whSimCell(records, realMap, r.d, r.n);
    if (c.double && !c.resolved) {
      doubles.push({ d: r.d, n: r.n, recs: records.filter((x) => x.d === r.d && x.n === r.n).map((x) => x.s + " " + x.p + (x.m ? " " + x.m : "") + (x.r ? " " + x.r : "")).join("；") });
      continue;
    }
    if (c.double && c.resolved) resolved++;
    if (c.v) cells[k] = c.v;
  }
  return { cells, doubles, resolved };
}
/* 某个月这表上允许出现的人：本月考勤名册 ∪ 出勤名单里出现过的人（防打错字存进没用的格子） */
function whSimRowNames(month, records) {
  const names = new Set();
  if (/^\d{4}-\d{2}$/.test(month || "")) for (const p of db.prepare("SELECT name FROM kaoqin_people WHERE month = ?").all(month)) names.add(p.name);
  for (const r of records) if (r.n) names.add(r.n);
  return names;
}
/* 某个月的天数（2026-12 → 31；月份不合法返回 0） */
function whMonthDays(month) {
  const [y, m] = String(month).split("-").map(Number);
  return y && m ? new Date(y, m, 0).getDate() : 0;
}
/* 人名更正（raw → name）时把人工修改里的旧名字一起换掉：键的最后一段、改成的新名字、加的人。
   键换完和别的键重了就不换那一条。返回换了几处 */
function nfRosterRename(ov, raw, name) {
  let n = 0;
  const renameKeys = (obj) => {
    const next = {};
    for (const [k, v] of Object.entries(obj)) {
      const a = k.split("\u0001");
      if (a.length === 6 && nfSame(a[5], raw)) { n++; a[5] = name; const k2 = a.join("\u0001"); if (!next[k2]) next[k2] = v; } else next[k] = v;
    }
    for (const k of Object.keys(obj)) delete obj[k];
    Object.assign(obj, next);
  };
  renameKeys(ov.edits);
  renameKeys(ov.dels);
  for (const e of Object.values(ov.edits)) if (e.n !== undefined && nfSame(e.n, raw)) { e.n = name; n++; }
  for (const a of ov.adds) if (nfSame(a.n, raw)) { a.n = name; n++; }
  return n;
}

/* ---------- 出勤名单「类别」机台号归一化 ----------
   同一台机在不同班组的 Excel 里写法不统一（B201胎面/B201、403内衬/B403、101/101斜裁/C101、
   三复合201/D201、裸钢圈101/D101、卧贴205/D205、立贴210/D210、包布301/BH1、C105零度/C105），
   统一成与半制品报废与脱节页相同的字母开头机台号。用真实数据核对过（2026-11-28 ~ 12-02）：
   同一班次内同一台机的两种写法从不并存，归一化不会引起撞车。
   base 是纯写法归一（报废导入的机台名匹配也用它）；normKqMachine 在 base 之上再加
   出勤名单特有的业务别名（2026-12-06 与生产确认）：名单里的 C601 指 45度包布（报废页 A1）。
   2026-12-12（意见 #19）经领导确认：**B303 就是垫胶（303）本身，不再归到薄通**——出勤名单里那台
   多出来的「薄通 / B300」已删除（领导：「这个机台删除，没有这个机台」），12-01 / 12-02 夜班原有 4 条
   B300 记录（景小红、杨晨雨、武福宁、黄桥英）按领导选定的方案归到 B303（垫胶303）。
   这两条别名不适用于废料称重登记表——那里的 B303 本来就是垫胶本身。
   导入写入与模型读取两侧都调用，规则幂等，历史存量数据在读取时被就地纠正。 */
/* D506 的真实来源：2026-12-04/05 出勤 Excel 里彭凯（卧贴主手）的类别写的是「卧贴506」——
   卧贴206 的手误（数字键盘 2 在 5 正上方），经正则转换后变成不存在的 D506。
   证据：全系统不存在 D5xx 机台；彭凯 11 月台账 23 天全在 D205/D206/D207（D206 占 16 天）、
   12-02 出勤写的就是卧贴206，且那两天 D206 再无别的主手，故 D506→D206。
   注意：别名表在正则转换之后还要再查一遍（本函数末尾），否则「卧贴506」这类转换后才出现的
   别名键会漏掉。若领导另有说法，改 KQ_MID_CANON 里的这一条即可。 */
/* 机台名称对照（用户 2026-12-06 整理的「名称与编号」，顺序也是用户排的）：出勤名单「类别」列的各种写法都归到这里的机台号；
   每日出勤名单页按这个顺序排机台，不在表里的写法在「数据待核实」里列出来。
   另有几台不在用户那张表里、但系统里一直在用的：C105 零度、
   A1（用户表里叫 C601；出勤名单里写 C601 时归到报废页的 A1）。
   2026-12-12（意见 #19）起 B300「薄通」不再列出（领导确认没有这台机），B303 恢复为垫胶（303）本身。 */
const KQ_MACHINES = {
  "压出": [["B201", "胎面"], ["B202", "胎面"], ["B203", "胎面"], ["B301", "胎侧"], ["B302", "胎侧"], ["B401", "内衬"], ["B402", "内衬"], ["B403", "内衬（403）"], ["B303", "垫胶（303）"]],
  "带束": [["C101", ""], ["C102", ""], ["C103", ""], ["C104", ""], ["C105", "零度"]],
  "帘布": [["C201", ""], ["C202", ""], ["C203", ""], ["C204", ""], ["C205", ""], ["C401", ""], ["C402", ""], ["C501", ""], ["C502", ""], ["A1", "C601"]],
  "钢丝圈": [["D101", "裸钢圈101"], ["D102", "裸钢圈102"], ["D103", "裸钢圈103"], ["D210", "立贴210"], ["D211", "立贴211"], ["D212", "立贴212"],
    ["D205", "卧贴205"], ["D206", "卧贴206"], ["D207", "卧贴207"], ["D201", "三复合201"], ["D202", "三复合202"], ["D203", "三复合203"], ["D204", "三复合204"],
    ["BH1", "包布1#"], ["BH2", "包布2#"], ["BH3", "包布3#"], ["BH4", "包布4#"], ["BH5", "包布5#"], ["BH6", "包布6#"], ["BH7", "包布7#"]],
  "钢丝压延": [["B101", "钢丝压延"]],
  "纤维压延": [["B102", "纤维压延"]],
  "剥胶": [["剥胶", "剥胶"]],
};
const KQ_MID_NAME = {}, KQ_MID_RANK = {};   // 机台号 → 名称；工序 + 机台号 → 在表里的顺序
for (const [proc, list] of Object.entries(KQ_MACHINES)) list.forEach(([mid, name], i) => { KQ_MID_NAME[mid] = name; KQ_MID_RANK[proc + "\u0001" + mid] = i; });
const kqMachKnown = (proc, mid) => Object.prototype.hasOwnProperty.call(KQ_MID_RANK, proc + "\u0001" + mid);
/* 这台机同一班有多个主手不算异常：C402 是出勤名单里每天自带的一行（C401 一个主手 + C402 一到三个主手），
   用户 2026-12-06 确认车间只有 C401，保持现状，不提示 */
const KQ_MID_MULTI_OK = new Set(["C402"]);
/* 类别列先过一遍：全角转半角、去空格、转大写，去掉「号机台 / 号机 / 机台 / 号 / 机」这些尾巴；
   有数字的写法里打成的字母 O / I / l 当成 0 / 1（「21O机台」= 210） */
function kqMachTidy(m) {
  let s = String(m == null ? "" : m).trim().replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\s+/g, "").toUpperCase();
  s = s.replace(/(?:号机台|号机|机台|号|机)$/g, "");
  if (/\d/.test(s)) s = s.replace(/[O〇]/g, "0").replace(/[IL|]/g, "1");
  return s;
}
const KQ_MID_CANON = { "零度": "C105", "C105零度": "C105", "D506": "D206", "包布1#": "BH1", "包布2#": "BH2", "包布3#": "BH3", "包布4#": "BH4", "包布5#": "BH5", "包布6#": "BH6", "包布7#": "BH7" };
const KQ_MID_KQ_ONLY = { "C601": "A1" };   /* 2026-12-12（意见 #19）：B303→B300 别名已删——B303 就是垫胶（303）本身 */
/* 2026-12-06 起按用户整理的机台名称对照（KQ_MACHINES）认写法：名称 + 编号（胎面201 / 立贴210 / 三复合201 / 包布1#）、纯数字
   （钢丝圈 210 → D210、101 → D101、301 → BH1）、字母打错的编号（21O → 210）都归得到；全角 / 小写 / 带「机台」尾巴的也认 */
function normKqMachineBase(proc, m) {
  m = kqMachTidy(m);
  if (!m) return m;
  let x, out;
  if ((x = m.match(/^(.+?)斜裁$/))) m = x[1].trim();                 /* 斜裁是工艺后缀，归到本机台 */
  if (KQ_MID_CANON[m]) out = KQ_MID_CANON[m];
  else if ((x = m.match(/^(?:三复合|卧贴|立贴|裸钢圈)[\-－]?(\d{3})$/))) out = "D" + x[1];
  else if ((x = m.match(/^包布30([1-7])$/))) out = "BH" + x[1];
  else if ((x = m.match(/^包布[\-－]?(\d{1,2})[#号]?$/))) out = "BH" + x[1];   /* 包布1# / 包布1 → BH1 */
  else if ((x = m.match(/^(?:小冠带|大冠带)[\-－]?(\d{3})$/))) out = "C" + x[1];
  else if ((x = m.match(/^(?:胎面|胎侧|内衬|垫胶|薄通)[\-－]?(\d{3})$/))) out = "B" + x[1];   /* 胎面201 → B201 */
  else if ((x = m.match(/^B(\d{3})/))) out = "B" + x[1];                          /* B201胎面 / B402内衬 → B201 / B402 */
  else if ((x = m.match(/^(\d{3})(?:胎面|胎侧|内衬|垫胶)$/))) out = "B" + x[1]; /* 403内衬 → B403 */
  else if ((x = m.match(/^(?:带束|帘布)[\-－]?C?(\d{3})$/))) out = "C" + x[1];        /* 帘布203 / 帘布C203 → C203 */
  else if (proc === "带束" && (x = m.match(/^C?(1\d{2})$/))) out = "C" + x[1];   /* 101 / C101 → C101 */
  else if (proc === "帘布" && (x = m.match(/^(\d{3})$/))) out = "C" + x[1];      /* 帘布名单偶省 C 前缀：203 → C203（2026-12-05 线上实例） */
  else if (proc === "压出" && (x = m.match(/^(\d{3})$/))) out = "B" + x[1];      /* 压出同理：403 → B403 */
  else if (proc === "钢丝圈" && (x = m.match(/^(\d{3})$/))) out = x[1].charAt(0) === "3" ? "BH" + Number(x[1].slice(1)) : "D" + x[1];   /* 钢丝圈：210 → D210（立贴）、101 → D101（裸钢圈）、301 → BH1（包布） */
  else out = m;
  return KQ_MID_CANON[out] || out;   /* 转换结果再过一遍别名表：卧贴506 → D506 → D206（别名值都是不动点，不会循环） */
}
function normKqMachine(proc, m) {
  const b = normKqMachineBase(proc, m);
  return KQ_MID_KQ_ONLY[b] || b;
}
/* 出勤名单 detail 行（[日期,星期,班次,工序,机台,岗位,姓名]）就地归一化机台列 */
function normKqDetail(detail) {
  if (!Array.isArray(detail)) return detail;
  detail.forEach((r) => { if (Array.isArray(r) && r.length >= 7) r[4] = normKqMachine(String(r[3] || ""), r[4]); });
  return detail;
}

/* ---------- 出勤名单 → 半制品「今日填报」的人员对应 ----------
   规则只在这里有一份：页面的「从出勤名单调取」（/api/workhour/roster-plan）、AI 导入半制品数据时自动补人员、
   报废页打开时自动补人员（bdAutoRosterFill），用的都是它。
   规则（2026-12-06 与生产确认）：
   - 操作工 ← 该机台岗位「主手」（名单里有多个主手时取第一个）；组长行 ← 同工序岗位「组长」
   - 副手1/2/3 ← 按 供料 → 卷曲/卷取 → 副手 → 学徒 的顺序取前 3 人（同岗位保持名单原顺序）
   - 班次对应：白班→早班、夜班→夜班；压延 / 剥胶工序名单里不写机台号，按工序名对应到 B101 / B102 / 剥胶 行
   - 机台号先过出勤名单归一化（normKqMachine，与 /api/workhour/data 读取侧同一套）
   这里只算「谁对应哪一行」，不决定写不写：页面要先给人看预览，导入只填空格 */
const KQ_ASSIST_RANK = { "供料": 0, "卷曲": 1, "卷取": 1, "副手": 2, "学徒": 3 };
const KQ_PROC_MID = { "钢丝压延": "B101", "纤维压延": "B102", "剥胶": "剥胶" };
const kqNstOk = (nst) => !nst || nst === "alias" || nst === "fix";
function kqRosterPlan(M, date, sh, tpl, recs) {
  const kqShift = sh === "早" ? "白班" : "夜班";
  const list = ((M && M.records) || []).filter((r) => r.d === date && r.s === kqShift);
  /* 1) 出勤侧：机台归一化分组；组长（类别为空）按工序收。同机台多人时已确认在考勤名单的排前面（稳定排序），免得未确认的错写顶掉真正主手 */
  const mach = new Map(), leaders = {}, noMid = [], skipped = [];
  for (const r of list) {
    const role = String(r.r || "").trim(), name = String(r.n || "").trim(), proc = String(r.p || "").trim();
    if (!name) continue;
    const nst = String(r.nst || ""), ok = kqNstOk(nst), near = Array.isArray(r.near) ? r.near : [];
    const item = { name, ok, nst, near };
    if (role === "组长") { (leaders[proc] = leaders[proc] || []).push(item); continue; }
    const raw = String(r.m == null ? "" : r.m).trim();
    const mid = raw ? normKqMachine(proc, raw) : (KQ_PROC_MID[proc] || "");
    if (!mid) { noMid.push({ proc, role, name }); continue; }
    if (role !== "主手" && !(role in KQ_ASSIST_RANK)) { skipped.push({ proc, mid, role, name }); continue; }
    let g = mach.get(mid);
    if (!g) { g = { mid, raws: new Set(), main: [], assist: [] }; mach.set(mid, g); }
    g.raws.add(raw || mid);
    if (role === "主手") g.main.push(item);
    else g.assist.push({ name, ok, nst, near, rank: KQ_ASSIST_RANK[role] });
  }
  for (const proc of Object.keys(leaders)) {
    leaders[proc].sort((a, b) => (a.ok ? 0 : 1) - (b.ok ? 0 : 1));
  }
  for (const g of mach.values()) {
    g.main.sort((a, b) => (a.ok ? 0 : 1) - (b.ok ? 0 : 1));                               /* 稳定排序：已确认在考勤名单的在前，同级保持名单原顺序 */
    g.assist.sort((a, b) => ((a.ok ? 0 : 1) - (b.ok ? 0 : 1)) || (a.rank - b.rank));     /* 已确认优先，再按岗位优先级（供料→卷取→副手→学徒） */
    g.assistMore = Math.max(0, g.assist.length - 3);
    g.mainItems = g.main;
    g.assistItems = g.assist.slice(0, 3);
    g.main = g.mainItems.map((x) => x.name);
    g.assist = g.assistItems.map((x) => x.name);
  }
  /* 2) 报废页侧：模板行按机台号 / 组长工序匹配；cur 是这一行现在已填的姓名；warn 标出对不上考勤名单的格 */
  const rows = [], openMids = new Set(mach.keys()), leaderProcs = new Set(Object.keys(leaders));
  let warnCount = 0;
  const pickWarn = (slots) => {
    const w = {};
    let any = false;
    for (const [k, it] of slots) {
      if (it && !it.ok) { w[k] = { st: it.nst || "new", near: it.near || [] }; any = true; warnCount++; }
    }
    return any ? w : undefined;
  };
  tpl.forEach((t, i) => {
    if (t.sh !== sh || t.rt === "值班长") return;
    const cur = (recs && recs[date + "|" + i]) || {};
    if (t.rt === "组长") {
      if (!leaderProcs.has(t.pt)) return;
      const l = leaders[t.pt];
      const warn = pickWarn([["o", l[0]]]);
      rows.push({ i, kind: "leader", label: "组长 · " + t.pt, o: l[0].name, oExtra: l.slice(1).map((x) => x.name), a: [], raws: [t.pt], cur: { o: cur.o, a1: cur.a1, a2: cur.a2, a3: cur.a3 }, warn });
      return;
    }
    if (t.rt !== "机台") return;
    // 云端模板可能还是旧写法（包布1# / 零度：页面一打开才会就地改名并推上去），模板行也过一遍归一化，两边新旧写法都能对上
    const key = normKqMachineBase("", t.mid);
    const g = mach.get(key);
    if (!g) return;
    openMids.delete(key);
    const warn = pickWarn([["o", g.mainItems[0]], ["a1", g.assistItems[0]], ["a2", g.assistItems[1]], ["a3", g.assistItems[2]]]);
    rows.push({ i, kind: "machine", label: t.mid, sub: t.pt, o: g.main[0] || "", oExtra: g.main.slice(1), a: g.assist, assistMore: g.assistMore, raws: [...g.raws], cur: { o: cur.o, a1: cur.a1, a2: cur.a2, a3: cur.a3 }, warn });
  });
  const unmatchedMids = [...openMids].sort();
  const unmatchedLeaders = [...leaderProcs].filter((p) => !tpl.some((t) => t.sh === sh && t.rt === "组长" && t.pt === p));
  rows.sort((x, y) => x.i - y.i);
  const leaderNames = {};
  for (const [p, arr] of Object.entries(leaders)) leaderNames[p] = arr.map((x) => x.name);
  return { rows, warnCount, noMid, skipped, unmatchedMids, unmatchedLeaders, mach, leaders: leaderNames, window: (M && M.window) || null, nPeople: list.length, date, sh };
}
/* 与 /api/workhour/data 同一份出勤模型（已归一化）；读不到时返回 null，调用方按「没有出勤名单」处理 */
async function loadKqRosterModel() {
  try {
    const src = await loadWorkhourSource();
    if (!src) return null;
    const [settings, quotas, actions] = await Promise.all([whSettings(), lsJson("kpi_quota_v1", {}), lsJson("workhour_actions_v1", {})]);
    const model = buildWorkhourModel(src, settings, quotas || {}, actions || {});
    if (!model || !Array.isArray(model.records) || !Array.isArray(model.dates)) return null;
    model.window = { from: model.dates[0] || "", to: model.dates[model.dates.length - 1] || "", days: model.dates.length };   // 与 /api/workhour/data 的返回一致
    return model;
  } catch (e) { return null; }
}

async function lsJson(key, fallback) {
  const r = await exec(`SELECT value FROM ls_store WHERE key = ${qs(key)}`);
  if (!r.length || !r[0].value) return fallback;
  try { return JSON.parse(r[0].value); } catch (e) { return fallback; }
}

/* ---------- 每日出勤名单的姓名 → 考勤名单里的人 ----------
   出勤名单是 workbuddy 从钉钉群里抓的，班组长打字常有错别字（2026-12-06 线上 307 种写法里 56 种对不上考勤名单：
   廖云祥 / 廖云翔、齐双城 / 齐双成 …）。以考勤统计的名单为准，读取时就地校准，存着的那份原文不动 ——
   考勤名单更新后（新月份导入、对照表里指定了写法）下一次读取自动按新名单重算。
   规则只在这里一份：工时核对页、KPI 页、半制品的「从出勤名单调取」和导入自动补人员用的都是校准后的姓名。
   - 对照表（gangxiao_alias_v1，与岗效报表的「姓名对照表」同一份）里指定过的写法 → 指定的人
   - 与名单里某个人只差一个字（替换 / 多字 / 少字），且这个人唯一 → 改成名单写法
     三个字以上的写法有好几个候选时，依次用 同工程、写法是名单姓名的一部分（晟全 → 刘晟全）、岗位对得上 来缩小；
     缩小不了的不改，列为「疑似写错」。两个字的写法候选一多就不猜（王钢：王刚 / 王豹 / 王娟 …）
     同一天同一班次里已经有这个人另外一条记录的候选不算 —— 那是另一个人（同一台机上的 王钢 / 王杰）
   - 只写了名字后两个字：考勤名单里同工程恰好一个人以它结尾 → 那个人；名单里别的写法恰好一种以它结尾（且那种写法已校准）→ 跟着那个人
   - 不像姓名（带数字 / 字母、以「工」开头的三个字、含工序或岗位用词：离职张、号压出、钢丝压）→ 不改，列为待核实
   - 其余：考勤统计（所有月份）里都没有 → 新员工，由 kqEnrollRun 判断要不要自动录入 */
const KQ_NEW_TEAM = "新员";
const KQ_PROC_GC = { "压出": "压出", "钢丝圈": "钢丝圈", "带束": "钢裁", "帘布": "帘裁", "钢丝压延": "压延", "纤维压延": "压延", "剥胶": "钢裁" };
const BD_PT_GC = {
  "压出": "压出", "胎面": "压出", "胎侧": "压出", "内衬": "压出", "垫胶": "压出", "薄通": "压出",
  "带束": "钢裁", "剥胶": "钢裁", "钢裁": "钢裁",
  "帘布": "帘裁", "大冠带": "帘裁", "小冠带": "帘裁", "45度包布": "帘裁", "帘裁": "帘裁",
  "钢丝圈": "钢丝圈", "钢丝缠绕": "钢丝圈", "立贴": "钢丝圈", "卧贴": "钢丝圈", "三复合卧贴": "钢丝圈", "包布": "钢丝圈",
  "压延": "压延", "钢丝压延": "压延", "纤维压延": "压延",
  "半制品": "值班长", "值班长": "值班长",
};
const bdProcToGc = (proc, pj) => {
  const p = String(proc || "").trim(), j = String(pj || "").trim();
  return BD_PT_GC[p] || KQ_PROC_GC[p] || BD_PT_GC[j] || KQ_PROC_GC[j] || kqGcNorm(p || j);
};
const KQ_POST_GW = { "剥胶": "剥胶工", "学徒": "培训生", "徒弟": "培训生", "新员工": "培训生" };
const kqGcNorm = (g) => { const s = String(g || "").trim(); return s === "帘布" ? "帘裁" : s === "带束" ? "钢裁" : s; };
/* 新员工的岗位怎么记：出勤名单的岗位照记（剥胶 → 剥胶工、学徒 → 培训生）；压出带上机台名（胎面卷取、内衬供料），与考勤表里的写法一致 */
function kqGangweiOf(proc, post, mid) {
  const p = String(post || "").trim();
  if (KQ_POST_GW[p]) return KQ_POST_GW[p];
  const kind = proc === "压出" ? KQ_MID_NAME[mid] || "" : "";
  return kind && /^(?:主手|副手|供料|卷曲|卷取)$/.test(p) ? kind + (p === "卷曲" ? "卷取" : p) : p;
}

/* 更早月份里最近的那个有数据的月份，和它当时的队伍名单（人多的在前）。
   用户 2026-12-08：队伍基本是固定的（只是人数会变），队伍名以历史考勤为准——导入时用来提醒「这个队伍名以前没出现过」，
   考勤页也用它给新队伍打标记。没有更早的月份返回 null（不提醒） */
function kqTeamsBefore(month) {
  const m = db.prepare("SELECT MAX(month) AS m FROM kaoqin_people WHERE month < ?").get(month);
  if (!m || !m.m) return null;
  const teams = db.prepare("SELECT grp, count(*) AS n FROM kaoqin_people WHERE month = ? GROUP BY grp ORDER BY n DESC, grp").all(m.m);
  return { month: m.m, teams: teams.map((r) => r.grp) };
}

/* 考勤名单（所有月份）+ 对照表 + 自动录入记录 → 一个索引。一份考勤名单都没有时返回 null（不校准） */
async function kqNameIndex() {
  const [alias, rows] = await Promise.all([lsJson("gangxiao_alias_v1", {}), exec("SELECT month, grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people")]);
  if (!rows.length) return null;
  const byBase = new Map(), latest = new Map();
  for (const p of rows) {
    const b = kqSplitName(p.name).base;
    if (!b) continue;
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(p);
    if (!latest.has(b) || String(latest.get(b).month) <= String(p.month)) latest.set(b, p);
  }
  const enrolledOn = new Set(), off = new Set(), enroll = new Map();
  for (const e of kqEnrollRows()) {
    enroll.set(e.month + "\u0001" + e.name, e);
    if (e.state === "on") enrolledOn.add(e.month + "\u0001" + e.name);
    if (e.state === "off") off.add(e.name);
  }
  const idx = { alias: alias && typeof alias === "object" && !Array.isArray(alias) ? alias : {}, rows, byBase, latest, names: [...byBase.keys()], enroll, enrolledOn, off };
  idx.cal = kqCalMake(idx);
  return idx;
}

/* cal(原文, 工序, 岗位, 这一天这一班的键, 这一天这一班里已是名单姓名的人, 不像姓名的用词) → { raw, st, name, near, why }
   st：ok 名单里就有 / alias 对照表指定 / fix 改成了名单写法 / suspect 疑似写错（near = 候选）/ bad 不像姓名 / new 新员工 / empty 空 */
function kqCalMake(idx) {
  const memo = new Map();
  const half = (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
  return (raw, proc, post, dayKey, dayNames, badWords, postWords) => {
    const s = String(raw == null ? "" : raw).trim().replace(/[\uFF01-\uFF5E]/g, half).replace(/\s+/g, "");
    const key = [s, proc, post, dayKey].join("\u0001");
    if (memo.has(key)) return memo.get(key);
    const r = kqCalOne(idx, s, String(proc || ""), String(post || "").trim(), dayNames, badWords || [], postWords || []);
    memo.set(key, r);
    return r;
  };
}
/* 考勤状态用词：姓名格里写了这些 = 那台机的人没来 / 没报名字，不是人名（也不进新员工自动录入）。整词相等才算；
   夹在字里的（事假刘 / 晓林旷）见下面的 KQ_FRAG_WORDS */
const KQ_STATUS_WORDS = new Set(["旷工", "旷", "请假", "休息", "休班", "加班", "替班", "代班", "顶班", "事假", "病假", "停工", "停产", "放假", "调休", "出差", "培训", "待岗", "辞职", "缺勤", "未到", "离职", "旷离", "开除", "调走"]);
/* 称呼 / 岗位整词写在姓名格里（报数里「值班长：××」那一行抄进来，姓名格只剩「值班长」）：不是人，更不能当新员工自动录入。
   线上出勤名单 2026-12 有 2 行名字就是「值班长」，出现满两天就会被自动录进考勤名单。整词相等才算——「孙组长」这种姓 + 岗位的写法照旧留给人看 */
const KQ_TITLE_WORDS = new Set(["值班长", "值班主任", "大组长", "组长", "班长", "大班长", "助理", "主任", "主管", "工段长", "考勤员", "记录员", "负责人"]);
/* 状态词 / 不是姓名的词夹在字里的（事假刘 / 晓林旷 / 吴勇旷 / 务公司 / 回丝 / 联系不）：也不是姓名——用户 2026-12-18 定「这类写法也挡掉」。
   以前只挡整词（旷工 / 事假），夹在字里的当成新名字，满两天还会被自动录成新员工；「吴勇旷」这种「姓名 + 旷」更是被当成 吴勇 本人出勤。
   · 状态词只收 2 个字以上的按「包含」判；单字的「旷」只在写法满 3 个字、而且收尾是它时才算（「王旷」这种两个字的像人名，照旧留给人看）
   · 岗位 / 称呼词不在这张表里——「孙组长」「王主手」这种姓 + 岗位的写法留给人看，那是另一条规矩
   · 2026-12-18 拿线上 11、12 月出勤名单 336 种写法试过：命中的只有 事假刘、晓林旷、吴勇旷、魏斌旷、务公司、回丝、联系不 这 7 种（各 1 条），别的写法一条不沾 */
const KQ_FRAG_WORDS = [...new Set(["回丝", "公司", "联系", "剥胶", "带束", "帘布", "压出", "钢丝圈", "压延"].concat([...KQ_STATUS_WORDS].filter((w) => w.length >= 2)))];
function kqFragmentName(s) { return KQ_FRAG_WORDS.some((w) => s.includes(w)) || (s.length >= 3 && s.endsWith("旷")); }
function kqCalOne(idx, s, proc, post, dayNames, badWords, postWords) {
  const r = { raw: s, st: "empty", name: "", near: [], why: "" };
  if (!s) return r;
  const hit = idx.byBase.has(s);
  const al = hit ? "" : String(idx.alias[s] == null ? "" : idx.alias[s]).trim();
  if (al && idx.byBase.has(al)) { r.st = "alias"; r.name = al; return r; }
  if (hit) { r.st = "ok"; r.name = s; return r; }
  r.name = s;
  if (!/^[\u4e00-\u9fa5]{2,4}$/.test(s) || (s.length === 3 && s.charAt(0) === "工")) { r.st = "bad"; r.why = "不像完整的姓名"; return r; }
  /* 考勤状态用词（旷工 / 请假 / 休息这一类）出现在姓名格里 = 那台机的人没来或没报名字，不是新员工：
     12-15 线上实例：钢丝圈 D103 主手写了「旷工」，被当成新面孔差点自动录入（意见 #21 演示时用户指出）。 */
  if (KQ_STATUS_WORDS.has(s)) { r.st = "bad"; r.why = "是考勤状态用词，不是姓名"; return r; }
  if (KQ_TITLE_WORDS.has(s)) { r.st = "bad"; r.why = "是称呼 / 岗位用词，不是姓名"; return r; }
  /* 含工序 / 机台名 / 固定用词的，或者整个就是岗位名、岗位名 + 一个字（主手张）的：不是姓名。
     岗位词不按「包含」判 ——「王主手」这种姓 + 岗位的写法留给人看（会列为新员工） */
  if (badWords.some((w) => w.length >= 2 && (s.includes(w) || w.includes(s))) || (postWords || []).some((w) => w.length >= 2 && (s === w || (s.length === w.length + 1 && s.startsWith(w))))) { r.st = "bad"; r.why = "像是工序 / 岗位用词，不是姓名"; return r; }
  /* 状态词 / 半句话夹在字里（事假刘 / 晓林旷 / 吴勇旷 / 务公司）：不是姓名，也不算出勤。放在「像谁」那一步前面——
     「吴勇旷」要是先去找像的人，会被当成 吴勇 本人出勤，其实写的是他旷工 */
  if (kqFragmentName(s)) { r.st = "bad"; r.why = "是状态词 / 半句话夹在字里，不是姓名"; return r; }
  const gc = KQ_PROC_GC[proc] || "";
  const inGc = (n) => !!gc && idx.byBase.get(n).some((p) => kqGcNorm(p.gongcheng) === gc);
  const near = idx.names.filter((n) => n !== s && whEdit1(s, n));
  if (near.length) {
    const alone = near.filter((n) => !(dayNames && dayNames.has(n)) || n.includes(s));   // 写法是候选姓名的一部分（晟全 / 刘晟全）时不排除：同班里另有这个人，多半是同一个人写了两遍
    if (alone.length === 1) { r.st = "fix"; r.name = alone[0]; return r; }
    if (alone.length > 1) {
      let pick = s.length >= 3 ? alone.filter(inGc) : [];   // 两个字的写法候选一多，同工程这条不够硬，不拿来缩小
      if (pick.length !== 1) {
        const sub = alone.filter((n) => n.includes(s));
        pick = sub.length === 1 ? sub : (s.length >= 3 && post ? alone.filter((n) => idx.byBase.get(n).some((p) => String(p.gangwei || "").includes(post))) : []);
      }
      if (pick.length === 1) { r.st = "fix"; r.name = pick[0]; return r; }
    }
    r.st = "suspect"; r.near = alone.length ? alone : near;
    if (!alone.length) r.why = "像的人在这一天的名单里另有记录";
    return r;
  }
  if (s.length === 2) {
    const frag = idx.names.filter((n) => n.length >= 3 && n.endsWith(s) && inGc(n));
    if (frag.length === 1) { r.st = "fix"; r.name = frag[0]; return r; }
    if (frag.length > 1) { r.st = "suspect"; r.near = frag; return r; }
  }
  r.st = "new";
  return r;
}

/* 一份出勤名单（loadWorkhourSource 的候选）按考勤名单校准：entries 里的 name 换成校准后的姓名，
   原文留在 raw、结论留在 nst；cand.cal.list 汇总每种写法（给「数据待核实」和自动录入用） */
async function kqCalSource(cand) {
  let idx = null;
  try { idx = await kqNameIndex(); } catch (e) { console.error("[出勤名单姓名校准] 读考勤名单失败", e.message); }
  if (!idx) return;
  const badWords = new Set([
    "离职", "辞职", "旷离", "停机", "调岗", "请假", "休假", "调休", "公休", "休息", "待岗", "未到",
    "应到", "应刭", "实到", "缺勤", "出勤", "合计", "总计", "小计", "人数",
    "白班", "夜班", "早班", "晚班", "日期", "班次", "工序", "机台", "岗位", "姓名", "备注",
    "胎面", "胎侧", "内衬", "垫胶", "冠带", "包布", "立贴", "卧贴", "三复合", "裸钢圈", "零度", "薄通",
  ]);
  const postWords = new Set();
  const dayNames = new Map();
  for (const d of cand.days) {
    const dk = d.date + "\u0001" + d.shift;          // 这一天这一班（所有工序合在一起，d 是按工序分组的）
    let set = dayNames.get(dk);
    if (!set) { set = new Set(); dayNames.set(dk, set); }
    for (const e of d.entries) { const n = String(e.name || "").trim(); if (n && idx.byBase.has(n)) set.add(n); }
    badWords.add(String(d.process || "").trim());
    for (const e of d.entries) postWords.add(String(e.role || "").trim());
  }
  for (const w of [...badWords, ...postWords]) if (w.length < 2 || idx.byBase.has(w)) { badWords.delete(w); postWords.delete(w); }   // 岗位列里要是写成了人名，那个人不能因此被判成「不是姓名」
  const bw = [...badWords], pw = [...postWords];
  const tally = new Map();
  for (const d of cand.days) {
    const dk = d.date + "\u0001" + d.shift;
    for (const e of d.entries) {
      const role = String(e.role || "").trim();
      const r = idx.cal(e.name, d.process, role, dk, dayNames.get(dk), bw, pw);
      e.raw = r.raw; e.nst = r.st === "ok" ? "" : r.st;
      if (r.near.length) e.near = r.near;
      e.name = r.name;
      if (r.st === "ok" || r.st === "empty") continue;
      let t = tally.get(r.raw);
      if (!t) {
        t = { raw: r.raw, st: r.st, name: r.name, near: r.near, why: r.why, n: 0, days: new Set(), procs: new Set(), posts: new Set(), mids: new Set(), first: d.date, last: d.date };
        tally.set(r.raw, t);
      }
      if (t.st === "suspect" && r.st === "fix") { t.st = "fix"; t.name = r.name; t.near = []; t.why = ""; }
      t.n++;
      t.days.add(d.date);
      if (d.date < t.first) t.first = d.date;
      if (d.date > t.last) t.last = d.date;
      t.procs.add(String(d.process || ""));
      if (role) t.posts.add(role);
      if (e.machine) t.mids.add(normKqMachine(d.process, e.machine));
    }
  }
  /* 第二遍：只写了名字后两个字的（智领 → 艾智领 → 艾智玲、鹏云 → 陈鹏云 → 陈朋云）——
     同一工序里恰好有一种三个字以上的写法以它结尾，就跟着那个人读 */
  const long = new Map();          // 工序 + 写法 → 校准后的姓名
  for (const t of tally.values()) if (t.raw.length >= 3 && t.name && t.name !== t.raw) for (const p of t.procs) long.set(p + "\u0001" + t.raw, t.name);
  for (const t of tally.values()) {
    if (t.st !== "new" || t.raw.length !== 2) continue;
    const cands = new Set();
    for (const p of t.procs) for (const [k, name] of long) if (k.startsWith(p + "\u0001") && k.endsWith(t.raw)) cands.add(name);
    if (cands.size !== 1) continue;
    const name = [...cands][0];
    t.st = "fix"; t.name = name;
    for (const d of cand.days) for (const e of d.entries) if (e.raw === t.raw && e.nst === "new") { e.nst = "fix"; e.name = name; }
  }
  cand.cal = { idx, list: [...tally.values()] };
}

/* ---------- 新员工自动录入考勤统计 ----------
   每日出勤名单里出现了考勤统计（所有月份）都没有的人，就是全新员工。用户 2026-12-06 定：自动录入考勤统计，
   班组 / 工程 / 岗位按导入信息判断，队伍认不出来就先归到「新员」队伍。
   - 名字要像姓名，且在名单里出现满 2 个不同的日期（只出现一次的先不动，留在待核实里）；以前自动录入过的（别的月份）不受这条限制
   - 工程 = 出勤名单的工序（带束 → 钢裁、帘布 → 帘裁、钢丝压延 / 纤维压延 → 压延、剥胶 → 钢裁），岗位见 kqGangweiOf
   - 队伍 / 班组：这个人所在机台的同班同事（考勤统计里有名单的）队伍一致就跟着记；不一致队伍记「新员」、班组留空
   - 那个月的考勤统计还没有导入（月初常见）：先记成「等导入」，不单独造一个只有新员工的月份（报表、操控台都会把它当成最新月份）；
     这个月第一次有了考勤数据（导入 Excel、添加人员）时再自动录进去；导入被撤销、名单删光后只剩系统自动录入的人时同样不算，
     自动录入的撤掉、回到「等导入」
   - 以后每个月：上个月自动录入过的人，这个月还在出勤名单里、建了考勤表而表里没有他 → 接着带进去；表里有了他的、用户删过的不再带
   - 在考勤页删掉这个人的，以后不再自动录入；考勤表里有了的，自动录入的那条让位；改名的，原写法进「姓名对照表」
   记录在 kaoqin_enroll（month + name 为主键）：on 已录入 / wait 等这个月的考勤表 / off 不再自动录入 */
function kqEnrollRows() {
  try { return db.prepare("SELECT month, name, state, grp, banzu, gongcheng, gangwei, first_seen, last_seen, n, note FROM kaoqin_enroll").all(); } catch (e) { return []; }
}
function kqEnrollPut(r) {
  db.prepare(`INSERT INTO kaoqin_enroll (month, name, state, grp, banzu, gongcheng, gangwei, first_seen, last_seen, n, note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (month, name) DO UPDATE SET state = EXCLUDED.state, grp = EXCLUDED.grp, banzu = EXCLUDED.banzu, gongcheng = EXCLUDED.gongcheng,
      gangwei = EXCLUDED.gangwei, first_seen = EXCLUDED.first_seen, last_seen = EXCLUDED.last_seen, n = EXCLUDED.n, note = EXCLUDED.note, updated_at = EXCLUDED.updated_at`)
    .run(r.month, r.name, r.state, r.grp || "", r.banzu || "", r.gongcheng || "", r.gangwei || "", r.first_seen || "", r.last_seen || "", Number(r.n) || 0, String(r.note || "").slice(0, 200), Date.now());
}
/* ---------- 名单体检（考勤统计 › 名单体检，只读）----------
   用户 2026-12-17：「各板块互相校准」先做成一个页面，让领导看清名单对不一致是哪些原因造成的。
   把这个月的考勤名单（kaoqin_people）、每日出勤名单（kaoqinwarn_data_v1）、考勤表照片的识别结果（ocr_jobs）、上个月的名单放在一起对，
   一类一类列出对不上的地方，每类写明原因和建议。不改任何数据。
   判法（和识别流水线是同一套规则：kqCalOne / kqInferFields / lib/ocr.js 的 rosterFix）：
   - 姓名：出勤名单读出来的时候已经按考勤名单校准过一遍，nst 记着结论：ok / alias / fix（写错、已自动改正）/ suspect（疑似写错、没敢改）/
     bad（不像姓名）/ new（名单里没有）
   - 工程：出勤名单的工序列（带束 → 钢裁、帘布 → 帘裁 …，见 KQ_PROC_GC）和名单里登记的工程比；登记成 值班长 / 助理 的人跟着几个工程跑，
     单独列、不算错；只在别的工程来过一两天的算临时帮忙
   - 班组：出勤名单没有班组列（班次只写 白班 / 夜班），只能拿「这个月同机台同班、在考勤名单里、登记的班组一致」的同事来推；
     推得出的没几个人，推不出的单列一个数，不硬判
   这个月没有出勤名单时，要靠它才能对的几类（有没有出现、工程、班组、名单里没有的写法）不列，只留不靠它也能对的几类（考勤表照片、上月名单、只差一个字、同名）
   返回 { ok, month, roster, prev, sheetJobs, summary, groups:[{ id, title, count, cause, advice, items }] }
   （roster = 这个月出勤名单的概况，没有出勤名单时为 null；sheetJobs = 这个月认完的考勤表照片张数；
     count = 这一类实际有几处；items 条数多时只给前面一部分；groups 已按「要改的在前、正常情况在后」排好） */
async function kqCheckupBuild(month) {
  const S = (v) => String(v == null ? "" : v).trim();
  const baseOf = (n) => kqSplitName(n).base;
  const gcOf = (g) => kqGcNorm(S(g));
  const label = (g, b) => [g, b].filter(Boolean).join(" ");
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);
  const topGc = (m, n) => [...m.entries()].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1)).slice(0, n);   // 值是日期集合的：按几天排
  const rows = db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY rowid").all(month);
  const reg = new Map(), dup = [];
  for (const p of rows) {
    const b = baseOf(p.name);
    if (!b) continue;
    if (reg.has(b)) dup.push({ name: b, a: S(reg.get(b).grp), b: S(p.grp) });
    else reg.set(b, { name: b, grp: S(p.grp), banzu: S(p.banzu), gongcheng: S(p.gongcheng), gangwei: S(p.gangwei) });
  }
  const groups = [], add = (id, title, cause, advice, items, total) => groups.push({ id, title, count: total == null ? items.length : total, cause, advice, items });
  const summary = { people: reg.size, inRoster: 0, gone: 0, gcSame: 0, gcDiff: 0, gcTemp: 0, gcLead: 0, gcNo: 0, bzSame: 0, bzDiff: 0, bzNo: 0, blank: 0, odd: 0, newface: 0 };

  /* 1. 这个月的名单和上个月比：是不是原样带过来的、带过来以后改过谁、加了谁、少了谁 */
  const keyOf = (p) => p.grp + "\u0001" + p.name;
  const prevM = (db.prepare("SELECT MAX(month) AS m FROM kaoqin_people WHERE month < ?").get(month) || {}).m || "";
  const prevRows = prevM ? db.prepare("SELECT grp, name, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ?").all(prevM) : [];
  const prevMap = new Map(prevRows.map((p) => [keyOf(p), p])), curKeys = new Set(rows.map(keyOf));
  const prev = { month: prevM, count: prevRows.length, same: 0, changed: [], post: 0, added: [], gone: 0, untouched: false };
  for (const p of rows) {
    const q = prevMap.get(keyOf(p));
    if (!q) { prev.added.push(baseOf(p.name)); continue; }
    if (S(q.banzu) === S(p.banzu) && S(q.gongcheng) === S(p.gongcheng)) {
      prev.same++;
      if (S(q.gangwei) !== S(p.gangwei)) prev.post++;   // 只改了岗位的不算「名单没改」
    } else prev.changed.push({ name: baseOf(p.name), grp: S(p.grp), from: label(S(q.gongcheng), S(q.banzu)), to: label(S(p.gongcheng), S(p.banzu)) });
  }
  prev.gone = prevRows.filter((q) => !curKeys.has(keyOf(q))).length;
  prev.untouched = !!prevM && rows.length > 0 && !prev.changed.length;   // 工程 / 班组 一个都没改过

  /* 2. 每日出勤名单：这个月有几天、每个人来了几天在哪个工程；不像姓名的写法、写错已改正的、写法存疑的单列。
     这个月没有出勤名单时，要靠它才能对的几类（有没有出现、工程、班组、名单里没有的写法）不列，只留不靠它也能对的几类 */
  const src = await loadWorkhourSource().catch(() => null);
  let idx = src && src.cal ? src.cal.idx : null;
  if (!idx) { try { idx = await kqNameIndex(); } catch (e) { idx = null; } }
  const out = { ok: true, month, roster: null, prev, summary, groups };
  let days = [];
  if (!src || !idx) {
    add("noroster", "还没有每日出勤名单", "工时核对页还没有每日出勤名单，考勤名单没有别的地方可以对照，只能和上个月的名单、考勤表照片比。", "每日出勤名单导入以后再看这一页。", []);
  } else {
    days = src.days.filter((d) => S(d.date).startsWith(month + "-")).sort((a, b) => (a.date < b.date ? -1 : 1));
    const dates = [...new Set(days.map((d) => d.date))];
    out.roster = { from: dates[0] || "", to: dates[dates.length - 1] || "", days: dates.length, rows: 0, people: 0, where: src.source === "kpi_raw" ? "工时核对 › 数据录入" : "工时核对 › 每日出勤名单" };
    if (!days.length) add("nomonth", "这个月还没有出勤名单", "每日出勤名单里还没有 " + month + " 的记录，名单里的人有没有来、在哪个工程、哪个班组，这个月都没法从这里核对。", "名单到了再看这一页。", []);
  }
  const gone = [], gcDiff = [], leadDiff = [], bzDiff = [], blank = [], newface = [], suspect = [], odd = [];
  const bad = new Map(), fixed = new Map();
  if (days.length) {
    const per = new Map(), crew = new Map();
    for (const d of days) for (const e of d.entries || []) {
      const raw = S(e.raw != null ? e.raw : e.name), nm = S(e.name), st = S(e.nst) || (nm ? "ok" : "empty"), proc = S(d.process), gc = KQ_PROC_GC[proc] || proc;
      out.roster.rows++;
      if (!nm || st === "bad") { if (raw) bad.set(raw, (bad.get(raw) || 0) + 1); continue; }
      let o = per.get(nm);
      if (!o) per.set(nm, (o = { name: nm, days: new Set(), gc: new Map() }));
      o.days.add(d.date);
      if (gc) { if (!o.gc.has(gc)) o.gc.set(gc, new Set()); o.gc.get(gc).add(d.date); }
      if (st === "fix") { const k = raw + "\u0001" + nm; fixed.set(k, (fixed.get(k) || 0) + 1); }
      if (st === "suspect") { o.suspect = raw; if (e.near && e.near.length) o.near = e.near; }
      if (S(e.machine)) {   // 同机台同班的这一批人（校准后的姓名）：推班组用
        const k = [d.date, d.shift, proc, normKqMachine(proc, e.machine)].join("\u0001");
        if (!crew.has(k)) crew.set(k, []);
        crew.get(k).push(nm);
      }
    }
    out.roster.people = per.size;

    /* 3. 考勤名单里的每个人：出勤名单里有没有他、工序和登记的工程对不对、班组推不推得出 */
    const cellOf = new Map();
    for (const r of db.prepare("SELECT grp, name, COUNT(DISTINCT d) AS n, SUM(CASE WHEN code IS NOT NULL AND code NOT IN ('', '？') THEN 1 ELSE 0 END) AS filled FROM kaoqin_days WHERE month = ? GROUP BY grp, name").all(month)) cellOf.set(r.grp + "\u0001" + baseOf(r.name), { cells: r.n, filled: r.filled });
    const leaveKeys = new Set(kqLeavesOf(month).map((x) => x.grp + "\u0001" + baseOf(x.name)));
    // 这个月里和他同机台同班、在考勤名单里的同事，登记的班组各几个人。班组只从这里推：同事全都登记在同一个班组才算推得出
    // （和 kqInferFields 同一个思路，但只看这个月、只看这个月名单里的登记——页面上摆出来的依据和结论是同一批人）
    const matesOf = (nm) => {
      const dist = new Map();
      for (const d of days) for (const e of d.entries || []) {
        if (e.name !== nm || !S(e.machine)) continue;
        const proc = S(d.process);
        for (const m of crew.get([d.date, d.shift, proc, normKqMachine(proc, e.machine)].join("\u0001")) || []) {
          if (m === nm || !reg.has(m)) continue;
          const b = reg.get(m).banzu;
          if (!dist.has(b)) dist.set(b, []);
          if (!dist.get(b).includes(m)) dist.get(b).push(m);
        }
      }
      return [...dist.entries()].sort((a, b) => b[1].length - a[1].length).map(([b, a]) => ({ banzu: b, n: a.length, sample: a.slice(0, 4) }));
    };
    for (const p of reg.values()) {
      const kk = p.grp + "\u0001" + p.name, o = per.get(p.name), inf = kqInferFields(src, idx, p.name);
      if (!p.gongcheng || !p.banzu) {   // 没填 工程 / 班组 的：在不在出勤名单里都列出来
        summary.blank++;
        blank.push({ name: p.name, grp: p.grp, gongcheng: p.gongcheng, banzu: p.banzu, roster: o ? label(inf.gongcheng, inf.banzu) : "", days: o ? o.days.size : 0 });
      }
      if (!o) {
        summary.gone++;
        const c = cellOf.get(kk) || { cells: 0, filled: 0 };
        gone.push({ name: p.name, grp: p.grp, reg: label(p.gongcheng, p.banzu), gangwei: p.gangwei, cells: c.cells, filled: c.filled, leave: leaveKeys.has(kk) });
        continue;
      }
      summary.inRoster++;
      const g = gcOf(p.gongcheng), dn = o.days.size;
      const other = topGc(o.gc, 99).filter(([x]) => gcOf(x) !== g), otherDays = other.reduce((s, [x, ds]) => s + ds.size, 0);
      const item = { name: p.name, grp: p.grp, reg: label(p.gongcheng, p.banzu), gangwei: p.gangwei, roster: inf.gongcheng, days: dn, procs: topGc(o.gc, 4).map(([x, ds]) => ({ gc: x, n: ds.size })) };
      if (!inf.gongcheng) { summary.gcNo++; }
      else if (gcOf(inf.gongcheng) === g) summary.gcSame++;
      else if (g === "值班长" || g === "助理") { summary.gcLead++; leadDiff.push(item); }
      else { item.temp = otherDays <= 2; if (item.temp) summary.gcTemp++; else summary.gcDiff++; gcDiff.push(item); }
      if (p.banzu) {
        const mates = matesOf(p.name), one = mates.length === 1 ? mates[0] : null;   // 同事登记的班组不止一种 = 推不出
        if (one && one.banzu && one.banzu !== p.banzu) { summary.bzDiff++; bzDiff.push({ name: p.name, grp: p.grp, gongcheng: p.gongcheng, reg: p.banzu, roster: one.banzu, days: dn, mates, matesN: one.n }); }
        else if (one && one.banzu === p.banzu) summary.bzSame++;
        else summary.bzNo++;
      }
    }
    bzDiff.sort((a, b) => b.matesN - a.matesN || (a.name < b.name ? -1 : 1));   // 参照的同事多的排前面（证据硬）

    /* 4. 出勤名单里有、考勤名单里没有的写法：新进的人，还是写错的名字、像半句话的写法。
       状态词夹在字里的（事假刘 / 晓林旷 / 务公司…）2026-12-18 起校准就判「不是姓名」（kqCalOne 的 KQ_FRAG_WORDS），落在下面的 junk 里；
       这里的 oddRe 还多认岗位 / 称呼词（主手 / 组长 / 值班长…），那种「姓 + 岗位」的写法校准照旧留给人看，在这里只是按字面给个提示 */
    const enroll = new Map(kqEnrollRows().map((e) => [e.month + "\u0001" + e.name, e]));
    const oddRe = new RegExp([...KQ_STATUS_WORDS, "回丝", "公司", "联系", "值班长", "助理", "胎面", "胎侧", "内衬", "垫胶", "冠带", "包布", "立贴", "卧贴", "三复合", "裸钢圈", "零度", "薄通", "剥胶", "带束", "帘布", "压出", "钢丝圈", "压延", "主手", "副手", "组长", "供料", "卷取", "分条", "机台"].join("|"));
    for (const o of per.values()) {
      if (reg.has(o.name)) continue;
      const inf = kqInferFields(src, idx, o.name), e = enroll.get(month + "\u0001" + o.name) || (prevM && enroll.get(prevM + "\u0001" + o.name)) || null;
      const it = { name: o.name, days: o.days.size, reg: label(inf.gongcheng, inf.banzu), near: o.near || idx.names.filter((n) => whEdit1(o.name, n)).slice(0, 6), state: e ? e.state : "", stateMonth: e ? e.month : "", note: e ? e.note : "" };
      (o.suspect ? suspect : oddRe.test(o.name) ? odd : newface).push(Object.assign(it, o.suspect ? { raw: o.suspect } : {}));
    }
    const byDays = (a, b) => b.days - a.days || (a.name < b.name ? -1 : 1);
    newface.sort(byDays); suspect.sort(byDays);
    summary.odd = odd.length; summary.newface = newface.length + suspect.length + odd.length;
  }

  /* 5. 名单里只差一个字的姓名：认名字、校准名字的时候容易混。只列同一个 工程 / 班组 里的（同一张考勤表上，才会真的认混） */
  const names = [...reg.keys()].sort(), nearPair = [];
  let nearOther = 0;
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    if (!whEdit1(names[i], names[j])) continue;
    const a = reg.get(names[i]), b = reg.get(names[j]);
    if (gcOf(a.gongcheng) === gcOf(b.gongcheng) && a.banzu === b.banzu) nearPair.push({ a: a.name, b: b.name, grp: a.grp === b.grp ? a.grp : a.grp + " / " + b.grp });
    else nearOther++;
  }

  /* 6. 考勤表照片识别时记下的「名单待改」（这张表的分组 ≠ 名单登记）：对一下现在改了没有 */
  const sheet = [], ocr = OCR.rosterFixOf ? OCR.rosterFixOf(month) : { done: 0, jobs: [] };
  out.sheetJobs = ocr.done;
  for (const jb of ocr.jobs) for (const x of jb.items) {
    const now = reg.get(baseOf(x.name)), to = [S(x.to.gongcheng), S(x.to.banzu)], from = [S(x.from.gongcheng), S(x.from.banzu)];
    const state = !now ? "名单里已经没有这个人" : now.gongcheng === to[0] && now.banzu === to[1] ? "已和这张表一致" : now.gongcheng === from[0] && now.banzu === from[1] ? "还没改" : "名单现在登记的是 " + label(now.gongcheng, now.banzu);
    sheet.push({ job: jb.id, file: jb.file, grp: jb.grp, sheet: label(jb.gongcheng, jb.banzu), name: baseOf(x.name), row: x.row, from: label(from[0], from[1]), to: label(to[0], to[1]), roster: x.roster ? x.roster.days + " 天 · " + label(x.roster.gongcheng, x.roster.banzu) : "里没有", verdict: x.verdict, applied: !!jb.applied, by: jb.applied ? jb.applied.by : "", state, undone: jb.undone });
  }

  /* 7. 一类一类写清楚：原因 + 建议 */
  const CAP = 200;
  add("sheet", "考勤表上的分组 ≠ 名单登记", "纸质考勤表按实际的 工程 / 班组 分组。人在哪张表上，名单里登记的分组却不一样，说明人员调动以后名单没有跟着改（新月份的名单是从上个月带过来的）。", "在「智能助手」的识别任务里勾上这些人、点「按这张表改名单」；或者在考勤统计的名单里手工改。", sheet.slice(0, CAP), sheet.length);
  if (days.length) {
    const real = gcDiff.filter((x) => !x.temp), temp = gcDiff.filter((x) => x.temp);
    add("gongcheng", "出勤名单上的工序 ≠ 名单登记的工程", "每日出勤名单按工序登记，系统换算成工程（带束 → 钢裁、帘布 → 帘裁、钢丝压延 / 纤维压延 → 压延）。一个人这个月大部分时间在另一个工程，名单里却还是原来的工程 = 换了工程、名单没改。", "连续多天都在另一个工程的，把名单改成现在的工程。", real.slice(0, CAP));
    add("temp", "只在别的工程来过一两天的", "临时被排到别的工序帮忙，名单里登记的工程没有错。", "不用处理。", temp.slice(0, CAP));
    add("lead", "值班长 / 助理：跟着几个工程跑", "名单里登记成「值班长」「助理」的人本来就不固定在一个工程，出勤名单上的工序和登记的不一样是正常的。", "不用处理。", leadDiff.slice(0, CAP));
    add("banzu", "同机台同事的班组 ≠ 他登记的班组", "出勤名单没有班组列（班次只写 白班 / 夜班）。这里只列推得出来的：这个月和他同机台同班、在考勤名单里的同事，登记的班组全都一样，他却登记在别的班组。参照的同事只有 1 人的，其实是这两个人里有一个登记错了——是谁，要看考勤表。", "对一下纸质考勤表：他在哪个班组的那张表上，名单就改成哪个班组。", bzDiff.slice(0, CAP));
    add("bzNo", "班组没法核对的", "出勤名单没有班组列，也没有「同机台同班、登记的班组一致」的同事可以参照，系统推不出这些人属于哪个班组，只能拿考勤表照片对。", "要让班组也能自动核对，需要二选一：每日出勤名单里加一列「班组」（A / B / C），或者整理一份「机台 → 班组」对照表交给系统。", [], summary.bzNo);
    add("blank", "名单里没填 工程 / 班组的", "考勤名单里这些人的 工程 或 班组 是空的，识别考勤表时没法把他归到哪个分组。", "在考勤统计的名单里补上；「按出勤名单」那一列是系统从每日出勤名单看出来的。", blank.slice(0, CAP));
    add("gone", "考勤名单里有、这个月的出勤名单里一次都没出现", "多半是离职、调走、长期请假的人还留在名单里（新月份的名单是从上个月带过来的）；也可能是出勤名单漏报。", "离职、调走的在考勤页的「离职」里登记（下个月不再带过来）；长期请假的不用处理；漏报的找报数的人补。", gone.slice(0, CAP));
    add("newface", "出勤名单里有、考勤名单里没有的人", "新进的人还没进考勤名单；只出现一两天的，系统按规则先不自动录入。", "真是新员工：考勤页「添加人员」；出现满 2 天的，这个月的考勤表建好后系统会自动录入，不用管。", newface.slice(0, CAP));
    add("suspect", "出勤名单里写法存疑、系统没敢自动改的", "像名单里的人，但候选不止一个（或者同一天名单里另有这个人），系统不改，等人确认。", "在工时核对「数据待核实」里用对照表指定是哪一位。", suspect.slice(0, CAP));
    add("junk", "出勤名单里不像姓名的写法", "每日出勤名单里的名字是从每天的报数里抄进来的，会有抄错、识别错的时候，出现不是姓名的词。「系统已不当人」的，读取时已经跳过；「还当成新名字」的，现在还留在名单里等录入（都只出现一天，系统按规则先不录）。", "源头报数时写全名；「还当成新名字」的在工时核对「数据待核实」里删掉。", top(bad, CAP).map(([raw, n]) => ({ raw, n, st: "系统已不当人" })).concat(odd.slice().sort((a, b) => b.days - a.days || (a.name < b.name ? -1 : 1)).map((x) => ({ raw: x.name, n: x.days, st: "还当成新名字" }))));
    add("fixed", "出勤名单里写错、系统已经自动改正的写法", "写法只差一个字，名单里恰好只有一个人对得上，系统读取出勤名单时自动改正（原文不动，不影响工时）。", "不用处理，列出来供核对。", top(fixed, CAP).map(([k, n]) => ({ raw: k.split("\u0001")[0], name: k.split("\u0001")[1], n })), fixed.size);
  }
  add("near", "名单里只差一个字的姓名（同一个 工程 / 班组）", "手写考勤表、出勤名单里这两个名字在一张表上，容易认混。识别和校准都按「只差一个字」仔细对过，仍有认错的可能。", "核对时留意：出勤名单和考勤表对不上的人，先看是不是这里面的。", nearPair.slice(0, CAP));
  if (nearOther) groups[groups.length - 1].cause += " 另有 " + nearOther + " 对只差一个字的姓名不在同一个 工程 / 班组（不同的表），认混的可能小，没有列。";
  add("dup", "同一个名字在两个队伍里都有", "同名同姓的人，系统在名字后面加括号区分；照片识别和出勤名单遇到同名的，不下结论。", "核对时按队伍区分。", dup.slice(0, CAP));
  // 「原因汇总」的顺序：要改的在前，正常情况在后（页面按这个顺序排明细；noroster / nomonth 的提示排在最前）
  const order = ["sheet", "gongcheng", "banzu", "gone", "newface", "blank", "suspect", "junk", "bzNo", "temp", "lead", "fixed", "near", "dup"];
  groups.sort((a, b) => (a.id === "noroster" || a.id === "nomonth" ? -1 : b.id === "noroster" || b.id === "nomonth" ? 1 : order.indexOf(a.id) - order.indexOf(b.id)));
  return out;
}

/* 从这个人自己的出勤记录推断 工程 / 岗位 / 队伍 / 班组 */
function kqInferFields(src, idx, name) {
  const crew = new Map();          // 日期 班次 工序 机台 → 这一班的同机台人员
  for (const d of src.days) for (const e of d.entries) {
    if (!e.machine) continue;
    const k = [d.date, d.shift, d.process, normKqMachine(d.process, e.machine)].join("\u0001");
    if (!crew.has(k)) crew.set(k, []);
    crew.get(k).push(e);
  }
  const jobs = new Map(), mids = new Map(), grpVotes = new Set(), bzVotes = new Set();
  for (const d of src.days) for (const e of d.entries) {
    if (e.name !== name) continue;
    const role = String(e.role || "").trim();
    jobs.set(d.process + "|" + role, (jobs.get(d.process + "|" + role) || 0) + 1);
    if (!e.machine) continue;
    const mid = normKqMachine(d.process, e.machine);
    mids.set(mid, (mids.get(mid) || 0) + 1);
    (crew.get([d.date, d.shift, d.process, mid].join("\u0001")) || []).forEach((m) => {
      if (m.name === name || !idx.byBase.has(m.name)) return;
      const p = idx.latest.get(m.name);
      grpVotes.add(String(p.grp || ""));
      bzVotes.add(String(p.banzu || ""));
    });
  }
  const top = [...jobs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"))[0];
  const proc = top ? top[0].split("|")[0] : "";
  const mid = [...mids.entries()].sort((a, b) => b[1] - a[1])[0];
  const grp = grpVotes.size === 1 ? [...grpVotes][0] : "";
  return { gongcheng: KQ_PROC_GC[proc] || proc, gangwei: kqGangweiOf(proc, top ? top[0].split("|")[1] : "", mid ? mid[0] : ""), grp: grp || KQ_NEW_TEAM, banzu: bzVotes.size === 1 ? [...bzVotes][0] : "" };
}
/* 跑一遍：名单里的新员工录入考勤统计；已记录的核对一遍状态。出勤名单导入后、考勤月表写入后调用；重复调用没有副作用。
   返回 { on 刚录入的, wait 记成等导入的, back 补回的, off 让位的 }；没有变化时各项为空 */
async function kqEnrollRun(force) {
  const src = await loadWorkhourSource();
  if (!src || !src.cal) return null;
  const idx = src.cal.idx;
  const base = (n) => kqSplitName(n).base;
  const people = await exec("SELECT month, grp, name FROM kaoqin_people");
  const isAuto = (p) => idx.enrolledOn.has(p.month + "\u0001" + base(p.name));
  /* 有了考勤数据的月份：只剩系统自动录入的新员工的月份不算（考勤导入被撤销、或别的名单都删了），
     免得一个只有新员工的月份被报表、操控台当成最新月份 */
  const monthsWith = new Set(people.filter((p) => !isAuto(p)).map((p) => p.month));
  const normalNames = new Set(people.filter((p) => !isAuto(p)).map((p) => base(p.name)));
  const rowsOf = new Map();        // month → [{ grp, name }]（名字去掉同名后缀）
  people.forEach((p) => { if (!rowsOf.has(p.month)) rowsOf.set(p.month, []); rowsOf.get(p.month).push({ grp: p.grp, name: base(p.name) }); });
  const out = { on: [], wait: [], back: [], off: [] };
  const addPerson = (month, e) => {
    db.prepare("INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(month, e.grp, e.name, "", e.banzu || "", e.gongcheng || "", e.gangwei || "");
    rowsOf.get(month).push({ grp: e.grp, name: e.name });
  };
  const same = (a, b) => a && a.state === b.state && a.grp === (b.grp || "") && a.banzu === (b.banzu || "") && a.gongcheng === (b.gongcheng || "") && a.gangwei === (b.gangwei || "");
  /* 出勤名单里每个人出现在哪几个月；curMonth = 名单最后一天所在的月（新员工录进这个月，不回头改已经做完的月份） */
  const seen = new Map();
  let lastDay = "";
  for (const d of src.days) {
    if (d.date > lastDay) lastDay = d.date;
    for (const e of d.entries) { if (!seen.has(e.name)) seen.set(e.name, new Set()); seen.get(e.name).add(d.date.slice(0, 7)); }
  }
  const curMonth = lastDay.slice(0, 7);
  /* 1. 名单里考勤统计没有的人 */
  for (const t of src.cal.list) {
    if (t.st !== "new" || idx.off.has(t.name) || normalNames.has(t.name)) continue;
    const month = curMonth, key = month + "\u0001" + t.name;
    const before = [...idx.enroll.values()].some((e) => e.name === t.name && e.state !== "off");
    if (t.days.size < 2 && !before && !(force || []).includes(t.name)) continue;   // 页面「现在录入」（force）不看「满两天」这条
    const inf = kqInferFields(src, idx, t.name);
    if (!monthsWith.has(month)) {
      if (!same(idx.enroll.get(key), Object.assign({ state: "wait" }, inf))) {
        kqEnrollPut(Object.assign({ month, name: t.name, state: "wait", first_seen: t.first, last_seen: t.last, n: t.n, note: "等 " + month + " 的考勤表导入后自动录入" }, inf));
        out.wait.push(t.name);
      }
      continue;
    }
    if (!(rowsOf.get(month) || []).some((p) => p.name === t.name)) { addPerson(month, Object.assign({ name: t.name }, inf)); out.on.push(t.name); }
    if (!same(idx.enroll.get(key), Object.assign({ state: "on" }, inf)) || !idx.enrolledOn.has(key)) {
      kqEnrollPut(Object.assign({ month, name: t.name, state: "on", first_seen: t.first, last_seen: t.last, n: t.n, note: "" }, inf));
      idx.enrolledOn.add(key);
    }
  }
  /* 2. 已经记着的：等导入的这会儿有了考勤数据就录进去；被整组替换冲掉的补回「新员」；考勤表里有了的让位 */
  const dropAuto = (e, ownOnly) => {   // 撤掉这个月里系统给这个人录的那条（ownOnly：只撤 enroll 记录里那个队伍的，考勤表里别的队伍里同名的不动）
    const victim = (rowsOf.get(e.month) || []).filter((p) => p.name === e.name && (!ownOnly || p.grp === e.grp));
    for (const p of victim) {
      db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").run(e.month, p.grp, e.name);
      db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").run(e.month, p.grp, e.name);
    }
    rowsOf.set(e.month, (rowsOf.get(e.month) || []).filter((p) => !victim.includes(p)));
  };
  for (const e of [...idx.enroll.values()]) {
    if (e.state === "off") continue;
    const key = e.month + "\u0001" + e.name;
    if (!monthsWith.has(e.month)) {
      /* 这个月只剩下系统自动录入的人：不算有了考勤表，撤掉自动录入的，回到「等导入」 */
      if (e.state === "on") {
        dropAuto(e);
        kqEnrollPut(Object.assign({}, e, { state: "wait", note: "这个月的考勤表没有了（导入被撤销或名单删光了），等重新导入" }));
        idx.enrolledOn.delete(key);
        out.wait.push(e.name);
      }
      continue;
    }
    const mine = (rowsOf.get(e.month) || []).filter((p) => p.name === e.name);
    const own = mine.filter((p) => p.grp === e.grp);
    if (mine.length > own.length || (mine.length && e.state === "wait" && !own.length)) {
      /* 这个月里考勤表（或用户手动添加）已经有了这个人：自动录入的那条让位 */
      if (own.length) dropAuto(e, true);
      kqEnrollPut(Object.assign({}, e, { state: "off", note: "考勤表里已有这个人，自动录入的让位" }));
      idx.enrolledOn.delete(key);
      out.off.push(e.month + " " + e.name);
      continue;
    }
    if (own.length) {
      if (e.state === "wait") { kqEnrollPut(Object.assign({}, e, { state: "on", note: "" })); idx.enrolledOn.add(key); out.on.push(e.name); }
      continue;
    }
    if (normalNames.has(e.name)) {   // 考勤统计里本来就有这个人（别的月份）：不需要自动录入
      kqEnrollPut(Object.assign({}, e, { state: "off", note: "考勤统计里已有这个人，不再自动录入" }));
      out.off.push(e.month + " " + e.name);
      continue;
    }
    const wasWait = e.state === "wait";   // 等导入的这会儿录进去算「录入」；被整组替换冲掉的算「补回」
    addPerson(e.month, Object.assign({}, e, { grp: e.grp || KQ_NEW_TEAM }));
    kqEnrollPut(Object.assign({}, e, { state: "on", grp: e.grp || KQ_NEW_TEAM, note: wasWait ? "这个月的考勤表导入后已自动录入" : "导入考勤表时被整组替换冲掉，已补回" }));
    idx.enrolledOn.add(key);
    if (wasWait) out.on.push(e.name); else out.back.push(e.month + " " + e.name);
  }
  /* 3. 以前自动录入过的新员工：后面的月份有了考勤表、他这个月还在出勤名单里、表里却没有他 → 接着带进去（队伍 / 班组 / 工程 / 岗位照上个月）。
     表里已经有他（考勤表里补上了）就记一笔不用再录；用户在这个月删过他的，那个月留着「已删」的记录，不再带 */
  const carried = new Set();   // 这一轮里已经处理过的「月份 + 姓名」
  for (const e of kqEnrollRows()) {
    if (e.state !== "on") continue;
    for (const m2 of [...(seen.get(e.name) || [])].filter((x) => x > e.month && monthsWith.has(x)).sort()) {
      const key2 = m2 + "\u0001" + e.name;
      if (idx.enroll.has(key2) || carried.has(key2)) continue;
      carried.add(key2);
      if ((rowsOf.get(m2) || []).some((p) => p.name === e.name)) {
        kqEnrollPut(Object.assign({}, e, { month: m2, state: "off", note: "考勤表里已有这个人，不用自动录入" }));
        continue;
      }
      addPerson(m2, Object.assign({}, e, { month: m2 }));
      kqEnrollPut(Object.assign({}, e, { month: m2, state: "on", first_seen: "", last_seen: "", n: 0, note: "上个月是系统自动录入的，这个月建表时接着带过来" }));
      idx.enrolledOn.add(key2);
      out.on.push(e.name);
    }
  }
  out.on = [...new Set(out.on)];
  return out;
}
function kqEnrollAudit(user, ip, r, why) {
  if (!r || !(r.on.length + r.wait.length + r.back.length + r.off.length)) return;
  const txt = [r.on.length && "录入 " + r.on.join("、"), r.wait.length && "等导入 " + r.wait.join("、"), r.back.length && "补回 " + r.back.join("、"), r.off.length && "让位 " + r.off.join("、")].filter(Boolean).join("；");
  writeAudit(user, "kaoqin_auto_enroll", why + "：" + txt, ip);
}
/* ---------- 半制品台账的姓名格 → 考勤名单里的人 ----------
   规则只在这里有一份（2026-12-06 与生产确认），以考勤统计的名单为准：
   - 名字里多了符号、空格（「梁聚平-」「.张苗霞」「何北 峰」），去掉后是名单里的人 → 自动改成名单里的写法
   - 一头是名单姓名、另一头是多打的字（多打一个字，或者同一个名字打错了一遍：「何刘兴朝」「晨小宾陈小宾」），以及同一个名字写了两遍
     （「陈小宾陈小宾」）→ 自动改成名单姓名
   - 在报表「姓名对照表」里指定过的写法 → 改成对照到的名单姓名
   - 整格是 2～3 个名单姓名（两个人写在一格）：台账原文不动（一台机只有四个姓名格，人多了只能这样记），
     报表、每日公布、个人查询把它拆成两个人、各记一份
   - 整名与名单里某个人只差一个字（错别字 / 多字 / 少字）、且名单里没有第二个像的人 → 也自动改成名单姓名
     （2026-12 起，与出勤名单校准 kqCalOne 同一条思路：廖云祥 → 廖云翔、齐双城 → 齐双成 这类不再留在台账里）
   - 其余一律不动：像的人不止一个、整名写怪了对不上的，到报表的「姓名对照表」里指定是名单里的谁
   调用方：/api/ls/put 保存 badge_v3 时、AI 导入半制品数据时、页面打开时的 /api/badge/fix-names，
   以及页面拆分两人一格用的 /api/badge/name-map、「人名更正」做完后整包再过一遍（nfApply）。
   记录是哪个月的就用哪个月的考勤名单；那个月还没有名单时（月初）用所有月份的名单 */
const NM_PUNCT = /^[\s.,，。、;；:：'"“”‘’\-—_+·]+|[\s.,，。、;；:：'"“”‘’\-—_+·]+$/g;
const NM_SEP = /[\/、,，;；&＆|·]+/;
const NM_FIELDS = ["o", "a1", "a2", "a3"];
const nmClean = (s) => String(s == null ? "" : s).replace(/\s/g, "");
const nmNameKey = (s) => nmClean(s).replace(/[\-—－–·•.,，。、:_+]+$/g, "");
function nmMakeCtx(rows, alias) {
  const M = new Map();
  for (const p of rows || []) {
    const k = nmNameKey(p.name);
    if (!k) continue;
    if (!M.has(k)) M.set(k, []);
    M.get(k).push({ name: nmClean(p.name), grp: p.grp || "" });
  }
  return { M, alias: alias && typeof alias === "object" && !Array.isArray(alias) ? alias : {} };
}
function nmAliasOf(c, ctx) { // 对照表里有没有这个写法；有就返回对照到的考勤姓名
  const n = nmClean(c), k = nmNameKey(c);
  if (ctx.alias[n] != null) return nmClean(ctx.alias[n]);
  if (ctx.alias[k] != null) return nmClean(ctx.alias[k]);
  for (const [a, v] of Object.entries(ctx.alias)) if (nmNameKey(a) === k) return nmClean(v);
  return null;
}
function nmOne(c, ctx) { // 一个片段能不能对应名单里唯一的人；能就返回那个人
  const a = nmAliasOf(c, ctx) ?? nmNameKey(c), arr = ctx.M.get(a);
  return arr && arr.length === 1 ? arr[0] : null;
}
function nmSeg(s, i, cuts, ctx) { // 把 s 从 i 起切成几个名单姓名（每段 2～4 个字），返回切点；切不开返回 null
  if (i >= s.length) return cuts.length >= 2 ? cuts.slice() : null;
  for (let L = 2; L <= 4 && i + L <= s.length; L++) {
    if (!nmOne(s.slice(i, i + L), ctx)) continue;
    cuts.push(i + L);
    const r = nmSeg(s, i + L, cuts, ctx);
    if (r) return r;
    cuts.pop();
  }
  return null;
}
function nmNear(c, anyFirst, ctx) { // 与 c 只差一个字的名单姓名（只用来判断「同一个名字打错了一遍」和给出疑似，不自动认）
  const out = [];
  ctx.M.forEach((arr, k) => {
    if ((!anyFirst && k[0] !== c[0]) || Math.abs(k.length - c.length) > 1) return;
    let i = 0, j = 0, d = 0;
    while (i < k.length && j < c.length) {
      if (k[i] === c[j]) { i++; j++; continue; }
      if (++d > 1) return;
      if (k.length === c.length) { i++; j++; } else if (k.length > c.length) i++; else j++;
    }
    out.push(k);
  });
  return out;
}
/* 一个姓名格 → 考勤名单里的人。status：ok / alias（对照表）/ dirty（多了符号或空格）/ compound（两人或多人在同一格）/
   partial（一头是名单姓名、另一头是对不上的字）/ near（疑似错别字）/ unknown（名单里没有）/ ambiguous（同名歧义）。
   fix = 应当自动改成的名单姓名；不改就是 null。
   判定顺序与岗效报表页里的姓名解析（nmParse）一致，两边对全部线上写法逐个核对过 */
function nmParse(raw, ctx) {
  const text = String(raw == null ? "" : raw);
  const s = nmClean(text);
  const r = { raw: s, text: s, status: "ok", persons: [], left: "", near: [], note: "", fix: null };
  if (!s) { r.status = "unknown"; r.note = "姓名格是空的"; return r; }
  /* ①② 精确同名 / 对照表（对照表 = 用户在报表「姓名对照表」里确认过的写法） */
  const al = nmAliasOf(s, ctx), k0 = nmNameKey(s), c0 = al || k0;
  let arr = ctx.M.get(c0);
  if (arr) {
    if (arr.length > 1) { r.status = "ambiguous"; r.text = c0; r.near = [c0]; r.note = "考勤里有 " + arr.length + " 个「" + c0 + "」，分不清是哪一个"; return r; }
    r.status = al ? "alias" : (k0 !== s ? "dirty" : "ok"); r.persons = [arr[0]]; r.text = c0;
    if (r.status === "alias") r.note = "按姓名对照表读成「" + c0 + "」";
    if (r.status === "dirty") r.note = "名字末尾多了符号，已按「" + c0 + "」读取";
    r.fix = text.trim() !== c0 ? c0 : null; // 对照表指定的、首尾带符号的、中间带空格的 → 改成名单里的写法
    return r;
  }
  /* ③ 首尾多了符号或空格 */
  const core = s.replace(NM_PUNCT, "");
  if (core && core !== s) {
    const c1 = nmAliasOf(core, ctx) || nmNameKey(core); arr = ctx.M.get(c1);
    if (arr && arr.length === 1) { r.status = "dirty"; r.persons = [arr[0]]; r.text = c1; r.note = "名字里多了符号或空格（原文「" + s + "」），已按「" + c1 + "」读取"; r.fix = c1; return r; }
  }
  /* ④ 两人（或三人）同格：有分隔符的按分隔符拆，没有的按名单姓名切 */
  const flat = s.replace(/[\/、,，;；&＆|·]+/g, "");
  let ps = null;
  const parts = NM_SEP.test(s) ? s.split(NM_SEP).filter(Boolean) : null;
  if (parts && parts.length >= 2) {
    ps = parts.map((n) => nmOne(n, ctx));
    if (ps.some((p) => !p)) ps = null;
  }
  if (!ps) {
    const cuts = nmSeg(flat, 0, [], ctx);
    if (cuts) { ps = []; let a = 0; cuts.forEach((b) => { ps.push(nmOne(flat.slice(a, b), ctx)); a = b; }); }
  }
  if (ps && ps.length >= 2) {
    /* 同一个人写了两遍（「陈小宾陈小宾」）：不是两个人，按一个人读，并改成一遍 */
    if (ps.every((p) => p === ps[0])) {
      r.status = "dirty"; r.persons = [ps[0]]; r.text = ps[0].name; r.fix = ps[0].name;
      r.note = "这一格把「" + r.text + "」写了两遍，已按一个人读取；已按考勤名单改成一遍";
      return r;
    }
    r.status = "compound"; r.persons = ps; r.text = ps.map((p) => p.name).join(" / ");
    r.note = "这一格写了 " + ps.length + " 个人：" + r.text + "（一台机只有 操作工＋3 个副手格，人多了就被写进同一格）；台账原文不动，统计时拆成几个人各记一份";
    return r;
  }
  /* ⑤ 一头是名单姓名，另一头是对不上的字（如「何刘兴朝」「王严学中」） */
  let best = null;
  for (let i = 1; i < flat.length - 1; i++) {
    const L = flat.slice(0, i), R = flat.slice(i), pl = nmOne(L, ctx), pr = nmOne(R, ctx);
    if (pr && !pl && (!best || i < best.len)) best = { p: pr, left: L, len: i };
    if (pl && !pr && (!best || (flat.length - i) < best.len)) best = { p: pl, left: R, len: flat.length - i };
  }
  if (best && best.len <= 3) {
    r.status = "partial"; r.persons = [best.p]; r.text = best.p.name; r.left = best.left;
    r.near = best.left.length >= 2 ? nmNear(best.left, true, ctx) : [];
    const dup = r.near.indexOf(r.text) >= 0;
    r.note = "这一格原文是「" + s + "」：" + (dup ? "「" + best.left + "」疑似就是「" + r.text + "」打错了（同一个名字打了两遍）" : "「" + best.left + "」在考勤名单里找不到，像是另一个人的名字少打了字");
    /* 自动改正只认两种：多打了一个字（名单姓名至少三个字，免得把别人的三字姓名当成「多打一个字」），或者同一个名字打错了一遍 */
    r.fix = (best.len === 1 && best.p.name.length >= 3) || dup ? best.p.name : null;
    if (r.fix) r.note += "；已按考勤名单改成「" + r.fix + "」";
    return r;
  }
  /* ⑥ 整名对不上：与名单里某个人只差一个字（错别字 / 多字 / 少字）且候选唯一 → 按考勤名单自动改
     （与出勤名单校准 kqCalOne 同一条思路，候选唯一才改）；像的人不止一个（如「王祥」：王强 / 王洋 都只差一个字）
     分不清是谁，仍列出来等人到报表的「姓名对照表」里指定 */
  r.near = nmNear(flat, false, ctx);
  if (!r.near.length && flat.length >= 3) r.near = nmNear(flat, true, ctx);
  r.status = r.near.length ? "near" : "unknown"; r.text = flat;
  if (r.near.length === 1) {
    const hit = nmOne(r.near[0], ctx);
    if (hit) {
      r.persons = [hit]; r.text = hit.name; r.fix = hit.name;
      r.note = "考勤名单里没有「" + flat + "」，和「" + hit.name + "」只差一个字且没有第二个像的人——已按考勤名单改成「" + hit.name + "」";
      return r;
    }
  }
  r.note = r.near.length
    ? "考勤名单里没有「" + flat + "」，疑似「" + r.near.join("、") + "」——到报表的「姓名对照表」里指定"
    : "考勤名单里没有「" + flat + "」（不在本月考勤名单里，或写法和名单差得多）——到报表的「姓名对照表」里指定，或到考勤统计页核对";
  return r;
}
/* 读好名单和对照表，返回 resolve(raw, date)：一个姓名格的解析结果（date 用来定用哪个月的名单）。
   一份考勤名单都没有时返回 null —— 那就什么都不改 */
async function kqNameResolver() {
  const [alias, rows] = await Promise.all([lsJson("gangxiao_alias_v1", {}), exec("SELECT month, grp, name FROM kaoqin_people")]);
  const byMonth = new Map(), seen = new Set(), all = [];
  for (const p of rows) {
    if (!p || !nmClean(p.name)) continue;
    if (!byMonth.has(p.month)) byMonth.set(p.month, []);
    byMonth.get(p.month).push(p);
    const u = nmClean(p.name) + "\u0001" + (p.grp || ""); // 跨月去重：同一个人在两个月里各有一行，别当成两个同名的人
    if (!seen.has(u)) { seen.add(u); all.push(p); }
  }
  const cache = new Map();
  return function resolve(raw, date) {
    const month = /^\d{4}-\d{2}/.test(String(date || "")) ? String(date).slice(0, 7) : "";
    let rs = byMonth.get(month);
    if (!rs || !rs.length) rs = all; // 那个月还没有考勤名单（月初常见）：用所有月份的名单
    if (!rs.length) return null;
    const key = rs === all ? "*" : month;
    if (!cache.has(key)) cache.set(key, nmMakeCtx(rs, alias));
    return nmParse(raw, cache.get(key));
  };
}
/* 一整包台账里的姓名格按考勤名单改正（只改认得出的，认不出的原样留着）。返回 null = 没有要改的 */
function badgeFixNamesInDoc(doc, resolve) {
  if (!doc || typeof doc !== "object" || !doc.recs || typeof doc.recs !== "object" || Array.isArray(doc.recs)) return null;
  const memo = new Map();
  let n = 0;
  const fixes = {};
  for (const [key, r] of Object.entries(doc.recs)) {
    if (!r || typeof r !== "object") continue;
    const date = String(key).split("|")[0];
    for (const f of NM_FIELDS) {
      const v = r[f];
      if (!v || typeof v !== "string" || !v.trim()) continue;
      const mk = date.slice(0, 7) + "\u0001" + v;
      if (!memo.has(mk)) memo.set(mk, resolve(v, date));
      const pr = memo.get(mk);
      if (!pr || !pr.fix || pr.fix === v) continue;
      fixes[v] = pr.fix; r[f] = pr.fix; n++;
    }
  }
  return n ? { n, fixes } : null;
}

/* ---------- 人名更正（意见 #7 追加，2026-12：所有模块的人名，管理员自己可改） ----------
   「错的名字」→「正确的名字」，一处改、处处对。规则只在这一份：
   ① 记进姓名对照表（gangxiao_alias_v1，与岗效报表、每日出勤名单的「选他是谁」同一份）：出勤名单读取（kqCalSource）、
      今日填报保存 / AI 导入 / 页面打开时的 fix-names（nmParse）以后都按它认 —— 所以出勤名单存着的原文不用动
   ② 已经记下的跟着改：今日填报的姓名格（badgeFixNamesInDoc，与保存时同一条规则）、产量记录（prod_stat_v1 的 recs.p / people / leads）、
      管理岗名单（workhour_mgmt_v1）
   ③ 错的名字要是还在考勤名册里（多半是被「新员工自动录入」录进去的）：并到正确的名字那一行（kqPersonMove，考勤格子跟着走），
      那个月没有那一行就地改名；自动录入的记录（kaoqin_enroll）让位或跟着改名
   ④ 每次记一笔在 name_fix_log_v1；对照表里的条目可以删（只影响以后，已改的不回退）
   接口 /api/names/fix/*，只许管理员。名字比较按 nfKey：去空白、去首尾符号（「赵贝贝.」和「赵贝贝」算同一个写法） */
const NF_LOG_KEY = "name_fix_log_v1";
const nfKey = (s) => nmNameKey(nmClean(s));
const nfSame = (a, b) => { const k = nfKey(a); return !!k && k === nfKey(b); };
const nfName = (s) => String(s == null ? "" : s).replace(/\s+/g, "");   // 参数整理：去掉空白
const nfBad = (name) => /[\u0000-\u001f\u007f、,，;；/|]/.test(name);     // 带分隔符的不是一个名字
function nfArgs(b) {
  const raw = nfName(b.raw), name = nfName(b.name);
  if (!raw || !name) return { error: "「错的名字」和「改成谁」都要填" };
  if (raw.length > 20 || name.length > 20) return { error: "名字不超过 20 个字" };
  if (nfSame(raw, name)) return { error: "两个名字是一样的，不用更正" };
  if (nfBad(raw) || nfBad(name)) return { error: "一次只更正一个名字（名字里不能带顿号、逗号、斜杠这些分隔符）" };
  return { raw, name };
}
async function nfDoc(key) {
  const v = await lsJson(key, null);
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}
/* 整包写回 ls_store（带新的时间戳，页面照常走同步层载入），镜像和同步日志跟着记 */
async function nfPutLs(key, doc) {
  const v = JSON.stringify(doc), ts = Date.now();
  await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES (${qs(key)}, ${qs(v)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
  try { await mirrorKey(key, v); } catch (e) { console.error("[镜像失败]", key, e.message); }
  await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), ${qs("namefix:" + key)}, 0, 0, 0, 1, 0)`).catch(() => {});
}
async function nfAliasSave(alias) {
  await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('gangxiao_alias_v1', ${qs(JSON.stringify(alias))}, ${Date.now()}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`);
}
/* 出勤名单的原文（不校准）：[{date, name}]。取数顺序与 loadWorkhourSource 一样：kpi_raw_v1 优先，其次 kaoqinwarn_data_v1 */
async function nfRawRoster() {
  const out = [];
  const raw = await lsJson("kpi_raw_v1", null);
  if (raw && Array.isArray(raw.days)) {
    for (const d of raw.days) for (const e of (d && d.entries) || []) if (e && e.name) out.push({ date: String(d.date || ""), name: String(e.name) });
    if (out.length) return out;
  }
  const kr = await exec("SELECT value FROM ls_store WHERE key = 'kaoqinwarn_data_v1'");
  if (kr.length && kr[0].value) {
    try {
      const val = kr[0].value;
      const warn = val.trim().startsWith("{") ? JSON.parse(val) : JSON.parse(Buffer.from(val, "base64").toString("utf8"));
      for (const row of (warn && warn.detail) || []) if (Array.isArray(row) && row.length >= 7 && row[6]) out.push({ date: String(row[0]), name: String(row[6]) });
    } catch (e) {}
  }
  return out;
}
/* 考勤名册里所有的人（各月份）按名字归并（去掉同名后缀）：名字 → { grp, gc, gw, months }，队伍 / 工程 / 岗位取最新月份的 */
function nfKqIndex() {
  const byName = new Map();
  for (const p of db.prepare("SELECT month, grp, name, gongcheng, gangwei FROM kaoqin_people ORDER BY month").all()) {
    const b = kqSplitName(p.name).base;
    if (!b) continue;
    if (!byName.has(b)) byName.set(b, { name: b, grp: p.grp, gc: p.gongcheng || "", gw: p.gangwei || "", months: new Set() });
    const a = byName.get(b);
    a.months.add(p.month);
    a.grp = p.grp; a.gc = p.gongcheng || ""; a.gw = p.gangwei || "";
  }
  return byName;
}
/* 管理岗名单的树里（日期 → 岗位 → [姓名]）等于 raw 的名字换成 name；数组里换重了的只留一个。返回换了几处 */
function nfRenameIn(v, raw, name) {
  let n = 0;
  const walk = (x) => {
    if (typeof x === "string") { if (nfSame(x, raw)) { n++; return name; } return x; }
    if (Array.isArray(x)) {
      const out = [];
      for (const y of x) { const w = walk(y); if (!out.includes(w)) out.push(w); }
      x.splice(0, x.length, ...out);
      return x;
    }
    if (x && typeof x === "object") for (const k of Object.keys(x)) x[k] = walk(x[k]);
    return x;
  };
  walk(v);
  return n;
}
/* 以姓名为键的表（管理岗的「谁上 8 小时」）里等于 raw 的键：数几处 / 换成 name（换完和别的键重了就并过去） */
function nfCountKeys(m, raw) { let n = 0; if (!m || typeof m !== "object") return 0; for (const k of Object.keys(m)) if (nfSame(k, raw)) n++; return n; }
function nfRenameKeys(m, raw, name) {
  if (!m || typeof m !== "object") return 0;
  let n = 0;
  for (const k of Object.keys(m)) {
    if (!nfSame(k, raw)) continue;
    n++;
    if (m[name] === undefined) m[name] = m[k];
    delete m[k];
  }
  return n;
}
/* 模拟考勤（workhour_simatt_v1）里等于旧名字的也跟着换：格子键的最后一段（键 = 日期\1姓名）和明细里的姓名。
   键换完和已有的重了留改得晚的那条（另一条丢掉）。数几处 / 换几处，与人名更正的预览和正式改共用 */
function nfCountSimAtt(sa, raw) {
  if (!sa || typeof sa !== "object") return 0;
  let n = 0;
  for (const k of Object.keys(sa.cells || {})) if (nfSame(k.slice(11), raw)) n++;
  for (const x of sa.log || []) if (nfSame(x.n, raw)) n++;
  return n;
}
function nfRenameSimAtt(sa, raw, name) {
  if (!sa || typeof sa !== "object") return 0;
  let n = 0;
  const cells = sa.cells || {};
  for (const k of Object.keys(cells)) {
    if (!nfSame(k.slice(11), raw)) continue;
    n++;
    const k2 = k.slice(0, 11) + name;
    if (k2 !== k) {
      if (cells[k2] && cells[k2].at >= cells[k].at) delete cells[k];
      else { cells[k2] = cells[k]; delete cells[k]; }
    }
  }
  for (const x of sa.log || []) if (nfSame(x.n, raw)) { x.n = name; n++; }
  return n;
}
/* 更正 raw → name 会动哪些地方（预览和正式更正共用；这里不改任何东西） */
async function nfPlan(raw, name) {
  const alias = (await lsJson("gangxiao_alias_v1", {})) || {};
  const plan = { raw, name, aliasNow: nmAliasOf(raw, { alias }) || "", inKq: 0, roster: { n: 0, days: 0, first: "", last: "" }, badge: 0, prod: { recs: 0, people: 0, dup: false }, mgmt: 0, kaoqin: [], enroll: 0 };
  plan.inKq = nfKqIndex().has(name) ? 1 : 0;
  try {
    const days = new Set();
    for (const r of await nfRawRoster()) if (nfSame(r.name, raw)) { plan.roster.n++; days.add(r.date); }
    plan.roster.days = days.size;
    if (days.size) { const ds = [...days].sort(); plan.roster.first = ds[0]; plan.roster.last = ds[ds.length - 1]; }
  } catch (e) {}
  const badge = await nfDoc("badge_v3");
  if (badge && badge.recs && typeof badge.recs === "object" && !Array.isArray(badge.recs)) {
    for (const rec of Object.values(badge.recs)) {
      if (!rec || typeof rec !== "object") continue;
      for (const f of NM_FIELDS) if (typeof rec[f] === "string" && nfSame(rec[f], raw)) plan.badge++;
    }
  }
  const prod = await nfDoc("prod_stat_v1");
  if (prod) {
    plan.prod.recs = (Array.isArray(prod.recs) ? prod.recs : []).filter((x) => x && nfSame(x.p, raw)).length;
    const people = Array.isArray(prod.people) ? prod.people : [];
    plan.prod.people = people.filter((p) => p && nfSame(p.name, raw)).length;
    plan.prod.dup = people.some((p) => p && nfSame(p.name, name));
  }
  const mg = await nfDoc("workhour_mgmt_v1");
  if (mg) plan.mgmt = nfCountIn(mg.people, raw) + nfCountIn(mg.pool, raw) + nfCountKeys(mg.def, raw) + (mg.hours ? Object.values(mg.hours).reduce((s, m) => s + nfCountKeys(m, raw), 0) : 0);
  try { const reDoc = await nfDoc(WH_RE_KEY); if (reDoc) plan.rosterEdit = nfRosterRename(JSON.parse(JSON.stringify(reDoc)), raw, name); } catch (e) {}   /* 只数会动几处（在副本上换） */
  try { const sa = await nfDoc(WH_SIM_KEY); if (sa) plan.simatt = nfCountSimAtt(sa, raw); } catch (e) {}   /* 模拟考勤的手工格子和明细（意见 #21） */
  /* 考勤名册：错的名字的行；那个月里正确的名字已有行的记下来（并过去），没有的就地改名 */
  const tgtByMonth = new Map();
  const rows = db.prepare("SELECT month, grp, name FROM kaoqin_people ORDER BY month, grp, name").all();
  for (const p of rows) {
    if (kqSplitName(p.name).base !== name) continue;
    if (!tgtByMonth.has(p.month)) tgtByMonth.set(p.month, []);
    tgtByMonth.get(p.month).push({ grp: p.grp, name: p.name });
  }
  const cells = db.prepare("SELECT count(*) AS n FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?");
  for (const p of rows) {
    if (kqSplitName(p.name).base !== raw) continue;
    const tg = tgtByMonth.get(p.month) || [];
    plan.kaoqin.push({ month: p.month, grp: p.grp, name: p.name, cells: Number(cells.get(p.month, p.grp, p.name).n), to: tg.find((t) => t.grp === p.grp) || tg[0] || null });
  }
  plan.enroll = Number(db.prepare("SELECT count(*) AS n FROM kaoqin_enroll WHERE name = ? AND state <> 'off'").get(raw).n);
  return plan;
}
function nfCountIn(v, raw) {
  let n = 0;
  const walk = (x) => { if (typeof x === "string") { if (nfSame(x, raw)) n++; } else if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") Object.values(x).forEach(walk); };
  walk(v);
  return n;
}
/* 正式更正。顺序：对照表 → 今日填报 → 产量记录 → 管理岗名单 → 考勤名册 → 自动录入的记录 → 记一笔 */
async function nfApply(user, ip, raw, name) {
  const plan = await nfPlan(raw, name);
  const out = { raw, name, badge: 0, prod: plan.prod.recs, people: plan.prod.people, mgmt: 0, kaoqin: [], enroll: 0 };
  const alias = (await lsJson("gangxiao_alias_v1", {})) || {};
  alias[raw] = name;
  await nfAliasSave(alias);
  const badge = await nfDoc("badge_v3");
  if (badge && badge.recs && typeof badge.recs === "object" && !Array.isArray(badge.recs)) {
    const fx = badgeFixNamesInDoc(badge, await kqNameResolver());   // 整包按对照表再过一遍（与保存、页面打开时同一条规则）
    if (fx) { await nfPutLs("badge_v3", badge); out.badge = fx.n; }
  }
  const prod = await nfDoc("prod_stat_v1");
  if (prod && (plan.prod.recs || plan.prod.people)) {
    for (const x of Array.isArray(prod.recs) ? prod.recs : []) if (x && nfSame(x.p, raw)) x.p = name;
    if (Array.isArray(prod.people)) {
      const keep = [];
      for (const p of prod.people) {
        if (!p || !nfSame(p.name, raw)) { keep.push(p); continue; }
        if (!plan.prod.dup && !keep.some((q) => q && nfSame(q.name, name))) { p.name = name; keep.push(p); }   // 人员表里还没有正确的名字：这一条就地改名；已经有 → 这一条并过去（不重复留）
      }
      prod.people = keep;
    }
    if (prod.leads && typeof prod.leads === "object") for (const k of Object.keys(prod.leads)) if (nfSame(prod.leads[k], raw)) prod.leads[k] = name;
    await nfPutLs("prod_stat_v1", prod);
  }
  const mg = await nfDoc("workhour_mgmt_v1");
  if (mg && plan.mgmt) { out.mgmt = nfRenameIn(mg.people, raw, name) + nfRenameIn(mg.pool, raw, name) + nfRenameKeys(mg.def, raw, name) + (mg.hours ? Object.values(mg.hours).reduce((s, m) => s + nfRenameKeys(m, raw, name), 0) : 0); await nfPutLs("workhour_mgmt_v1", mg); }
  const reDoc = await nfDoc(WH_RE_KEY);   /* 岗位明细的人工修改里等于旧名字的也换成新名字（键、改成的新名字、加的人） */
  if (reDoc) { const n = nfRosterRename(reDoc, raw, name); if (n) { await nfPutLs(WH_RE_KEY, reDoc); out.rosterEdit = n; } }
  const sa = await nfDoc(WH_SIM_KEY);   /* 模拟考勤里等于旧名字的也换成新名字（格子键的最后一段、明细条目） */
  if (sa) { const n = nfRenameSimAtt(sa, raw, name); if (n) { await nfPutLs(WH_SIM_KEY, sa); out.simatt = n; } }
  const who = user ? user.username : "";
  for (const row of plan.kaoqin) {
    const toName = row.to ? row.to.name : name, toGrp = row.to ? row.to.grp : row.grp;
    db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = 0").run(row.month, row.grp, row.name);   // 这个名字的「存疑」结论：并过去以后就不需要了
    const res = impTransaction(() => kqPersonMove(row.month, row.grp, row.name, toGrp, toName));
    kqCalLog({ month: row.month, kind: "name", grp: row.grp, name: toName, raw: row.name, suggest: [], result: toName, how: "manual", by: who });
    out.kaoqin.push({ month: row.month, merged: !!res.merged, moved: res.moved, dropped: res.dropped });
  }
  for (const e of kqEnrollRows()) {
    if (e.name !== raw || e.state === "off") continue;
    const mergedHere = out.kaoqin.some((m) => m.month === e.month && m.merged), taken = db.prepare("SELECT 1 FROM kaoqin_enroll WHERE month = ? AND name = ?").get(e.month, name);
    if (mergedHere || taken) kqEnrollPut(Object.assign({}, e, { state: "off", note: "已并到「" + name + "」（人名更正），不再自动录入" }));
    else { db.prepare("DELETE FROM kaoqin_enroll WHERE month = ? AND name = ?").run(e.month, raw); kqEnrollPut(Object.assign({}, e, { name, note: "人名更正：原写法「" + raw + "」" })); }
    out.enroll++;
  }
  await nfLogAdd({ kind: "fix", by: user ? user.display_name || user.username : "", raw, name, roster: plan.roster.days, badge: plan.badge, prod: plan.prod.recs, people: plan.prod.people, mgmt: plan.mgmt, kq: out.kaoqin.length, enroll: out.enroll });
  writeAudit(user, "name_fix", "人名更正：「" + raw + "」→「" + name + "」：今日填报 " + plan.badge + " 格、产量记录 " + plan.prod.recs + " 条、考勤名册 " + out.kaoqin.length + " 行、出勤名单 " + plan.roster.days + " 天", ip);
  return Object.assign({ plan }, out);
}
async function nfLogAdd(item) {
  const cur = await lsJson(NF_LOG_KEY, null);
  const items = Array.isArray(cur) ? cur : [];
  items.unshift(Object.assign({ id: Date.now() + Math.floor(Math.random() * 1000), ts: Date.now() }, item));
  if (items.length > 300) items.length = 300;
  await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES (${qs(NF_LOG_KEY)}, ${qs(JSON.stringify(items))}, ${Date.now()}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`);
}
/* 页面打开「人名更正」时要的：考勤名册里的人（选「改成谁」用）、出勤名单里对不上的写法（点选「错的名字」用）、对照表、更正记录 */
async function nfMeta() {
  const alias = (await lsJson("gangxiao_alias_v1", {})) || {};
  const log = await lsJson(NF_LOG_KEY, null);
  const kq = nfKqIndex();
  const people = [...kq.values()].map((a) => ({ name: a.name, grp: a.grp, gc: a.gc, gw: a.gw, months: a.months.size })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const tally = new Map(), done = new Set(Object.keys(alias).map(nfKey));   // 对照表里已经指定的写法不再列（它们已经按对的人读了）
  for (const r of await nfRawRoster()) {
    const k = nmNameKey(nmClean(r.name));
    if (!k || kq.has(k) || done.has(k)) continue;   // 考勤名册里有的写法不算「对不上」
    let t = tally.get(k);
    if (!t) { t = { raw: nmClean(r.name), n: 0, days: new Set(), first: r.date, last: r.date }; tally.set(k, t); }
    t.n++;
    t.days.add(r.date);
    if (r.date < t.first) t.first = r.date;
    if (r.date > t.last) t.last = r.date;
  }
  const resolve = tally.size ? await kqNameResolver() : null;
  const suspects = [...tally.values()].sort((a, b) => b.days.size - a.days.size || (a.raw < b.raw ? -1 : 1)).slice(0, 80).map((t) => {
    const r = resolve ? resolve(t.raw, t.last) : null;
    return { raw: t.raw, n: t.n, days: t.days.size, first: t.first, last: t.last, alias: nmAliasOf(t.raw, { alias }) || "", near: (r && r.near) || [] };
  });
  /* 对照表里指定过、但以前记下的还有没改的（产量记录 / 今日填报 / 考勤名册里还留着这个写法）：列出来，页面上点一下就能补改 */
  const pending = [];
  if (Object.keys(alias).length) {
    const badge = await nfDoc("badge_v3"), prod = await nfDoc("prod_stat_v1");
    const hit = new Map(Object.keys(alias).map((k) => [nfKey(k), { raw: k, name: alias[k], prod: 0, badge: 0, kq: kq.has(nmClean(k)) ? 1 : 0 }]));
    for (const x of (prod && Array.isArray(prod.recs) ? prod.recs : [])) { const h = x && hit.get(nfKey(x.p)); if (h) h.prod++; }
    if (badge && badge.recs && typeof badge.recs === "object" && !Array.isArray(badge.recs)) {
      for (const rec of Object.values(badge.recs)) {
        if (!rec || typeof rec !== "object") continue;
        for (const f of NM_FIELDS) { const h = typeof rec[f] === "string" && hit.get(nfKey(rec[f])); if (h) h.badge++; }
      }
    }
    for (const h of hit.values()) if (h.prod || h.badge || h.kq) pending.push(h);
  }
  return { people, suspects, pending, alias: Object.entries(alias).map(([raw, name]) => ({ raw, name })).sort((a, b) => (a.raw < b.raw ? -1 : 1)), log: Array.isArray(log) ? log : [] };
}

// 日期按 UTC 的 YYYY-MM-DD 推算，不受服务器时区影响
function whAddDays(ds, n) {
  const t = new Date(ds + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

async function loadWorkhourSource() {
  const cand = [];
  const raw = await lsJson("kpi_raw_v1", null);
  if (raw && Array.isArray(raw.days) && raw.days.length) {
    const kr = await exec("SELECT updated_at FROM ls_store WHERE key = 'kpi_raw_v1'");
    cand.push({ days: raw.days, meta: null, generated: raw.generated || null, source: "kpi_raw", storedAt: kr.length ? kr[0].updated_at : 0 });
  }
  const kr = await exec("SELECT value, updated_at FROM ls_store WHERE key = 'kaoqinwarn_data_v1'");
  if (kr.length && kr[0].value) {
    try {
      const val = kr[0].value;
      const warn = val.trim().startsWith("{") ? JSON.parse(val) : JSON.parse(Buffer.from(val, "base64").toString("utf8"));
      if (warn && Array.isArray(warn.detail)) {
        const groups = new Map();
        for (const row of warn.detail) {
          if (!Array.isArray(row) || row.length < 7) continue;
          const [date, , shift, proc, machine, role, name] = row;
          if (!date || !proc || !shift || !name) continue;
          const key = date + "\u0001" + proc + "\u0001" + shift;
          let g = groups.get(key);
          if (!g) {
            g = { date: String(date), shift: String(shift), process: String(proc), entries: [], leave: [] };
            groups.set(key, g);
          }
          g.entries.push({ name: String(name), role: String(role || ""), machine: String(machine || "") });
        }
        if (groups.size) {
          const one = { days: [...groups.values()], meta: warn, generated: warn.generated || null, source: "kaoqinwarn", storedAt: kr[0].updated_at || 0 };
          await kqCalSource(one);   /* 姓名按考勤名单校准（规则见 kqCalOne）；存着的原文不动 */
          cand.push(one);
        }
      }
    } catch (e) { console.error("[出勤名单读取失败]", (e && e.stack) || e); }
  }
  if (!cand.length) return null;
  cand.forEach((c) => { c.last = c.days.reduce((m, d) => (d.date && d.date > m ? d.date : m), ""); });
  cand.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
  const one = cand[0];
  one.rosterEdit = whRosterEditOf(await lsJson(WH_RE_KEY, null));   /* 岗位明细的人工修改（说明见 WH_RE_KEY）：挂在 src 上带下去，调用方不用改 */
  return one;
}

// 两个名字是否只差一个字（替换 / 多字 / 少字）
function whEdit1(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length === b.length) { i++; j++; } else if (a.length > b.length) i++; else j++;
  }
  return true;
}

async function whSettings() {
  const s = (await lsJson("workhour_settings_v1", null)) || {};
  return Object.assign({}, WORKHOUR_DEFAULTS, s, { shiftHours: Object.assign({}, WORKHOUR_DEFAULTS.shiftHours, s.shiftHours || {}) });
}

function buildWorkhourModel(src, settings, quotas, actions) {
  const placeholders = new Set((Array.isArray(settings.placeholders) ? settings.placeholders : []).map((s) => String(s).trim()).filter(Boolean));
  const issues = [];
  const records = [];        // 清洗后的出勤记录：每人 · 每天 · 每班次一条
  const seen = new Set();    // 姓名|日期|班次 去重
  const personDay = new Map();
  for (const d of src.days) {
    const leave = new Set(d.leave || []);
    for (const e of d.entries || []) {
      const name = String(e.name || "").trim();
      if (!name || !d.date || leave.has(name)) continue;
      if (placeholders.has(name)) { issues.push({ t: "placeholder", d: d.date, s: d.shift || "", p: d.process || "", n: name }); continue; }
      if (e.nst === "bad") continue;   // 不像姓名的写法（离职张、号压出…）不当作人：已列在「数据待核实」里，等人用对照表指定
      const s = String(d.shift || ""), p = String(d.process || "");
      const k = name + "\u0001" + d.date + "\u0001" + s;
      if (seen.has(k)) { issues.push({ t: "dup", d: d.date, s, p, n: name }); continue; }
      seen.add(k);
      records.push({ d: d.date, s, p, m: normKqMachine(p, e.machine), r: String(e.role || ""), n: name, raw: e.raw != null ? String(e.raw) : name, nst: e.nst || "", near: e.nst === "suspect" ? e.near || [] : undefined });   // near 只在对不上时带（页面停上去看候选）
    }
  }
  /* 岗位明细的人工修改（说明见 WH_RE_KEY）：套在清洗好的记录上；后面的人日、连班、人员清单都用套用后的记录 ——
     工时、人数、报废页调人都跟着人工修改走 */
  const re = whRosterApply(records, src.rosterEdit || whRosterEditOf(null));
  records.length = 0;
  records.push(...re.records);
  for (const r of records) {
    const pk = r.n + "\u0001" + r.d;
    if (!personDay.has(pk)) personDay.set(pk, new Set());
    personDay.get(pk).add(r.s);
  }
  for (const [pk, shifts] of personDay) {
    if (shifts.size > 1) {
      const i = pk.indexOf("\u0001");
      issues.push({ t: "double", d: pk.slice(i + 1), n: pk.slice(0, i), shifts: [...shifts] });
    }
  }

  const dates = [...new Set(src.days.map((d) => d.date).filter(Boolean))].sort();
  const dateSet = new Set(dates);
  const last = dates[dates.length - 1] || "";
  const month = last.slice(0, 7);
  const wkFrom = last ? whAddDays(last, -((new Date(last + "T00:00:00Z").getUTCDay() + 6) % 7)) : "";
  const hoursOf = (s) => {
    const h = settings.shiftHours ? settings.shiftHours[s] : null;
    if (typeof h === "number" && h > 0) return h;
    const m = /(\d+)\s*h$/i.exec(String(s));   // 班次名自带时长（如 白班8h）就用名字里的（与参考表格一致），与 workhour.html 的 hoursOf 同一条规则
    return m ? Number(m[1]) : 12;
  };
  const byName = new Map();
  const autoNames = new Set(src.cal ? [...src.cal.idx.enrolledOn].map((k) => k.slice(k.indexOf("\u0001") + 1)) : []);   // 系统自动录入考勤统计的新员工
  for (const r of records) {
    let o = byName.get(r.n);
    if (!o) { o = { days: new Set(), recs: [], hours: 0, procs: new Map(), posts: new Map(), raws: new Set() }; byName.set(r.n, o); }
    o.days.add(r.d); o.recs.push(r); o.hours += hoursOf(r.s);
    if (r.nst && r.raw !== r.n) o.raws.add(r.raw);   // 名单里的原写法（已按考勤名单校准的）
    o.procs.set(r.p, (o.procs.get(r.p) || 0) + 1);
    if (r.r) { const key = [r.m, r.r].filter(Boolean).join(" "); o.posts.set(key, (o.posts.get(key) || 0) + 1); }
  }
  const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const meta = src.meta && Array.isArray(src.meta.rows) ? new Map(src.meta.rows.filter((r) => r && r.name).map((r) => [String(r.name), r])) : null;
  const people = [];
  for (const [name, o] of byName) {
    // 连续出勤：从数据最后一天往前数；数到窗口起点仍没断开，说明窗口之前的情况未知（streak 只是个下限）
    let streak = 0, start = last, truncated = false;
    if (last && o.days.has(last)) {
      let cur = last;
      for (;;) {
        streak++; start = cur;
        const prev = whAddDays(cur, -1);
        if (!dateSet.has(prev)) { truncated = true; break; }
        if (!o.days.has(prev)) break;
        cur = prev;
      }
    }
    const state = streak >= settings.restDay + 1 ? "limit" : streak >= settings.restDay ? "rest" : streak >= settings.remindDay ? "remind" : "normal";
    // 处理记录只在「登记时的那一轮连班」内有效：休息之后再连班是新一轮，旧记录自动失效
    const act = actions[name];
    const handled = act && streak > 0 && act.roundStart === start ? act : null;
    const pending = state !== "normal" && (!handled || state === "limit");
    const m = meta ? meta.get(name) : null;
    const dayList = [...o.days].sort();
    people.push({
      name,
      raws: [...o.raws],
      auto: autoNames.has(name),
      proc: m && m.proc ? String(m.proc) : (top(o.procs)[0] || ""),
      post: m && m.post ? String(m.post) : top(o.posts).slice(0, 3).join("、"),
      days: dayList, streak, start: streak ? start : "", truncated, state, handled: handled || null, pending,
      weekDays: dayList.filter((d) => d >= wkFrom && d <= last).length,
      monthDays: dayList.filter((d) => d.slice(0, 7) === month).length,
      hours: o.hours,
    });
  }

  // 疑似同名异写：三个字及以上、同姓、只差一个字、在同一工序同一岗位、且从未在同一天同时出现 —— 只提示，不自动合并
  // （只看「像」会把 陈小丽 / 陈小斌 这种本来就不同的两个人也算进来，所以再加工序与岗位都要对得上）
  const names = people.map((p) => p.name).filter((n) => n.length >= 3).sort();
  const daySets = new Map(people.map((p) => [p.name, p.days]));
  const jobs = new Map([...byName].map(([n, o]) => [n, { procs: top(o.procs), posts: top(o.posts).map((x) => x.split(" ").pop()) }]));
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i], b = names[j];
      if (a[0] !== b[0] || !whEdit1(a, b)) continue;
      const ja = jobs.get(a), jb = jobs.get(b);
      if (!ja.procs.some((p) => jb.procs.includes(p)) || !ja.posts.some((p) => jb.posts.includes(p))) continue;
      if (!daySets.get(a).some((d) => daySets.get(b).includes(d))) issues.push({ t: "variant", n: a, n2: b });
    }
  }

  /* 出勤名单按考勤名单校准的结果（规则见 kqCalOne）：已校准的列出来备查，对不上的要人核实 */
  if (src.cal) for (const t of src.cal.list) {
    const p0 = [...t.procs][0] || "";
    if (t.st === "fix" || t.st === "alias") issues.push({ t: "namefix", n: t.raw, n2: t.name, c: t.n, d: t.last, p: p0 });
    else if (t.st === "suspect") issues.push({ t: "namesus", n: t.raw, near: t.near, c: t.n, d: t.last, p: p0, why: t.why || "" });
    else if (t.st === "bad") issues.push({ t: "badname", n: t.raw, c: t.n, d: t.last, p: p0, why: t.why || "" });
    else if (t.st === "new") {
      const mon = String(src.last || t.last).slice(0, 7), en = src.cal.idx.enroll.get(mon + "\u0001" + t.name);   // 月份口径与 kqEnrollRun 一致：名单最后一天所在的月
      const state = en ? en.state : (src.cal.idx.off.has(t.name) ? "off" : "");
      issues.push({ t: "newface", n: t.name, c: t.n, days: t.days.size, d: t.last, p: p0, r: [...t.posts][0] || "", enroll: state ? { state, month: mon, grp: en ? en.grp || "" : "", banzu: en ? en.banzu || "" : "", gongcheng: en ? en.gongcheng || "" : "", gangwei: en ? en.gangwei || "" : "", note: en ? en.note || "" : "已停止自动录入" } : null });
    }
  }
  /* 类别列对不上机台表的写法（KQ_MACHINES） */
  const unk = new Map();
  for (const r of records) {
    if (!r.m || kqMachKnown(r.p, r.m)) continue;
    const k = r.p + "\u0001" + r.m;
    if (!unk.has(k)) unk.set(k, { t: "munknown", p: r.p, m: r.m, n: r.n, c: 0 });
    unk.get(k).c++;
  }
  issues.push(...unk.values());
  /* 同一班次里同一台机有两个以上的主手：多半是机台号打错了（2026-12-01 线上实例：21O → 211，210 的主手被记到了 211 上）。
     只提示，不自动改 —— 谁在哪台机要以名单为准。挨着的机台（编号差 1）这一班没有主手时一并指出来。
     一个班次一条；C402 不算（出勤名单里每天自带的一行，车间只有 C401，用户 2026-12-06 定保持现状） */
  const mains = new Map();
  for (const r of records) {
    if (!r.m || r.r !== "主手" || KQ_MID_MULTI_OK.has(r.m)) continue;
    const k = [r.d, r.s, r.p, r.m].join("\u0001");
    if (!mains.has(k)) mains.set(k, new Set());
    mains.get(k).add(r.n);
  }
  const conf = new Map();
  for (const [k, set] of mains) {
    if (set.size < 2) continue;
    const [d, s, p, m] = k.split("\u0001");
    const num = Number((/(\d{3})$/.exec(m) || [])[1]);
    const sib = [];
    if (num) for (const dn of [1, -1]) {
      const sm = m.replace(/\d{3}$/, String(num + dn).padStart(3, "0"));
      if (kqMachKnown(p, sm) && !mains.has([d, s, p, sm].join("\u0001"))) sib.push(sm);
    }
    const ck = [d, s, p].join("\u0001");
    if (!conf.has(ck)) conf.set(ck, []);
    conf.get(ck).push({ m, ns: [...set], sib });
  }
  for (const [ck, list] of conf) {
    const [d, s, p] = ck.split("\u0001");
    issues.push({ t: "mconflict", d, s, p, list });
  }
  const summary = { remind: 0, rest: 0, limit: 0, people: people.length, maxStreak: 0 };
  for (const p of people) {
    if (p.streak > summary.maxStreak) summary.maxStreak = p.streak;
    if (p.pending) summary[p.state]++;
  }
  people.sort((a, b) => a.proc.localeCompare(b.proc, "zh") || a.name.localeCompare(b.name, "zh"));
  issues.push(...re.issues);
  return { records, dates, people, issues, summary, rosterTombs: re.tombs };
}

/* ================= AI 数据导入：按行合并 / 预览 / 按批次撤销 =================
   页面（PGSync）把整包 JSON 覆盖写入 ls_store。外部程序如果也整包写，会和开着的页面互相覆盖：
   页面里的旧副本在下一次编辑后 2 秒内整包回传，导入的数据就没了。所以导入不走整包——
   导入方只传「新增或修改的行」，服务端在一个同步事务里把它们合并进整包并刷新 updated_at，
   页面照常在 30 秒轮询里发现新版本后自动刷新。每次导入记成一个批次（import_batches），保存逐行旧值，可整批撤销。 */
const SJ_PRICE = 12.91;                 /* 与 sys/原料称重管理系统.html 的 SJ_PRICE 一致；只用于预览时算「应补」给导入方核对 */
const SJ_SHIFTS = ["早班", "夜班"];
const WMS_KINDS = [
  ["stock", "盘存（当日结存数）"], ["plan", "计划（当日计划量）"], ["in", "收进（按单据）"], ["use", "发出（按班组/大类）"], ["open", "期初（旧数据用）"],
];
const KAOQIN_INFO_LABEL = { bh: "编号", banzu: "班组", gongcheng: "工程", gangwei: "岗位" };
/* 考勤代码表。2026-12-07 起官方记法「休息」那一行里原来不认识的 A 产假 / B 探亲 / 婚 / 丧 / 哺 / 护 / S 计生 / * 工伤 / 甲 调休 也认了
   （公 = 公出原来就在表里）：导入不再提醒「系统不认识」，页面上有颜色、都算休息天数（用户定的规则） */
const KAOQIN_KNOWN_CODES = new Set(["Y1", "Y2", "Y3", "1", "2", "H/2", "H", "E", "+", "M", "休", "0", "？", "?", "离职", "调岗", "调走", "开除", "旷离", "公", "Y", "Y11", "Y3Y", "3Y", "3",
  "A", "B", "婚", "丧", "哺", "护", "S", "*", "甲", "Ø", "ø", "X", "x", "⊕"]);
/* 出勤那一行的记法（用户 2026-12-07 定，和 PR #54 时的「不用管」不同）：中班 2、加班 H、迟到 ø、早退 x、迟到早退 ⊕ 都算出勤 1 天（迟到早退不进奖罚）；
   额外加班写成「班次-小时」（A-B），如 1-1 = 早班加班 1 小时、Y3-2 = 夜班加班 2 小时，也算出勤 1 天。
   这份规则页面 kaoqin.html 的 CODES、岗效报表的 WORK 各有一份，冒烟测试比对三处是否一致 */
const KAOQIN_OT_RE = /^(?:1|2|3|Y1|Y2|Y3)-[123]$/;
const kqCodeKnown = (c) => KAOQIN_KNOWN_CODES.has(c) || KAOQIN_OT_RE.test(c);
/* 考勤代码的常见错写（大小写、全角 / 半角的差别在 kqNormCode 里统一，这里只列统一之后仍然对不上的） */
const KAOQIN_CODE_ALIAS = { YI: "Y1", Y1Y: "Y1", "Y.3": "Y3", "Y3.": "Y3" };
/* 各代码折合的出勤天数，与 kaoqin.html 里 CODES 的 day 一致；只用来核对 Excel 自带的「在岗天数」列 */
const KAOQIN_CODE_DAY = { Y1: 1, Y: 1, Y11: 1, Y2: 1, Y3: 1, "3": 1, Y3Y: 1, "3Y": 1, "1": 1, "2": 1, "H/2": 1, "H": 1, "Ø": 1, "ø": 1, "X": 1, "x": 1, "⊕": 1 };
const kqCodeDay = (c) => KAOQIN_CODE_DAY[c] || (KAOQIN_OT_RE.test(c) ? 1 : 0);
const IMP_MAX_ROWS = 5000;
const IMP_MAX_NOTE = 200;

const IMP_F = (type, label, extra) => Object.assign({ type, label }, extra || {});
/* short：给人看的短名（预览 / 批次明细用）；label 是给导入方看的完整说明 */
/* 半制品填报的班次：页面里记作 早 / 夜，产量报表里叫 白班 / 夜班；接口统一写成 早班 / 夜班，其它叫法自动归过去 */
const BD_SHIFT = IMP_F("enum", "班次", { options: ["早班", "夜班"], alias: { 早: "早班", 白: "早班", 白班: "早班", 晚: "夜班", 晚班: "夜班", 夜: "夜班" } });

/* 可导入的模块。新增一类数据 = 在这里加一条（字段 + 业务键），接口、预览、撤销、schema、本地工具自动跟上。
   kind: keyed  按 nk（业务键）判断是新增还是修改；修改时「文件里没写的字段保持原值，写 null 清空」
         append 整批追加（同一条记录可以有好多行，如一架一行的称重明细）；靠工具自动带的 batchKey 防止同一文件重复提交
         map    「月份 → {班组|姓名: 天数}」这样的两级对象
         replace 整份替换（只有导入接口会写的键）
         kaoqin 考勤月表（kaoqin_people / kaoqin_days），按班组整组替换
         badge  半制品填报记录（存在整包的一个「日期|行号」映射里，按「日期 + 班次 + 机台」定位），产量同时同步产量报表 */
const IMPORT_MODULES = {
  weigh: {
    label: "原料称重", key: "weigh_sys_v1", kind: "blob",
    collections: {
      shoujin: {
        label: "胶料收进", array: "shoujinEntries", kind: "keyed", nk: ["d", "sh"], t: "shoujin",
        example: { d: "2026-12-03", sh: "夜班", jin: 161, cz: 68, dsum: -599 },
        fields: {
          d: IMP_F("date", "日期"),
          sh: IMP_F("enum", "班次", { options: SJ_SHIFTS }),
          jin: IMP_F("num", "总收进架数", { required: true, int: true, min: 0, short: "总收进架数" }),
          cz: IMP_F("num", "称重架数", { required: true, int: true, min: 0, short: "称重架数" }),
          dsum: IMP_F("num", "差异总和 kg（实称−手写，少为负，如 -599）", { round: 3, short: "差异总和" }),
          avg: IMP_F("num", "平均差异 kg/架（填了差异总和就不用填，系统会算）", { round: 2, short: "平均差异" }),
        },
        /* 与页面 sjSync 同口径：填了差异总和，平均值 = −差异总和 ÷ 称重架数，存两位小数 */
        finalize: (row, ctx, ex) => {
          const ds = row.dsum !== undefined ? row.dsum : (ex ? ex.dsum : undefined);
          if (ds === "" || ds == null) return {};
          const cz = Number(row.cz !== undefined ? row.cz : (ex ? ex.cz : 0));
          return { avg: cz > 0 ? Math.round(-Number(ds) / cz * 100) / 100 : "" };
        },
        calc: (e) => sjCalcPreview(e),
      },
      huisi: {
        label: "回丝", array: "huisiEntries", kind: "keyed", nk: ["d", "sh", "name"],
        example: { d: "2026-12-03", sh: "夜班", name: "A883", price: 9.73, kg: 1830 },
        fields: {
          d: IMP_F("date", "日期"),
          sh: IMP_F("enum", "班次", { options: SJ_SHIFTS }),
          name: IMP_F("str", "胶名", { maxLen: 30 }),
          price: IMP_F("num", "单价 元/kg", { required: true, min: 0, round: 3 }),
          kg: IMP_F("num", "重量 kg", { required: true, min: 0, round: 1 }),
        },
        finalize: (row, ctx, ex) => ({ money: Math.round(Number(row.price !== undefined ? row.price : ex.price) * Number(row.kg !== undefined ? row.kg : ex.kg) * 100) / 100 }),
        calc: (e) => ({ money: e.money }),
      },
      weigh: {
        label: "称重明细", array: "weighEntries", kind: "append", t: "weigh",
        example: { d: "2026-12-03", sh: "夜班", m: "10", v: -25, rm: "抽查1203夜班" },
        fields: {
          d: IMP_F("date", "日期", { required: true }),
          sh: IMP_F("enum", "班次（不填 = 全天）", { options: ["", "白班", "夜班"], default: "", short: "班次" }),
          m: IMP_F("str", "机台", { required: true, maxLen: 12 }),
          v: IMP_F("num", "差异 kg（实际−标准，少为负）", { required: true, short: "差异 kg" }),
          rm: IMP_F("str", "备注 / 这批的说明（如 抽查1203夜班）", { maxLen: 60, short: "备注" }),
        },
        labelOf: (r) => `${r.d} ${r.sh || "全天"} · ${r.m}号机台 · ${r.v}`,
      },
      registry: {
        label: "原料登记表", array: "registryRows", kind: "append", autoIndex: "序号", idField: "序号",
        example: { "胶名": "J267", "生产日期": "11.14", "班次": "G10", "生产车次": "Y3B 20-21", "标签净重(KG)": 788, "盖皮重量(KG)": 728, "实重(KG)": 714, "毛重(KG)": 761, "差异(KG)": -74, "架子类型(KG)": 47, "备注": "", "来源页": "12/1夜2", "称重日期": "2026-12-01" },
        fields: {
          "胶名": IMP_F("str", "胶名", { required: true, maxLen: 30 }),
          "生产日期": IMP_F("str", "生产日期（照原表填，如 11.14）", { maxLen: 20, short: "生产日期" }),
          "班次": IMP_F("str", "班次 / 机台（如 G10）", { maxLen: 20, short: "班次" }),
          "生产车次": IMP_F("str", "生产车次（如 Y3B 20-21）", { maxLen: 30, short: "生产车次" }),
          "标签净重(KG)": IMP_F("num", "标签净重 kg", { min: 0 }),
          "盖皮重量(KG)": IMP_F("num", "盖皮重量 kg", { min: 0 }),
          "实重(KG)": IMP_F("num", "实重 kg", { required: true, min: 0 }),
          "毛重(KG)": IMP_F("num", "毛重 kg", { min: 0 }),
          "差异(KG)": IMP_F("num", "差异 kg", { required: true }),
          "架子类型(KG)": IMP_F("num", "架子类型 kg", { min: 0 }),
          "备注": IMP_F("str", "备注", { maxLen: 200 }),
          "来源页": IMP_F("str", "来源页（如 12/1夜2）", { maxLen: 30 }),
          "称重日期": IMP_F("slashdate", "称重日期", { required: true }),
        },
        labelOf: (r) => `#${r["序号"]} ${r["称重日期"]} ${r["胶名"]} · 实重 ${r["实重(KG)"]}`,
      },
    },
  },
  wms: {
    label: "物料收发存", key: "wms_inout_v3", kind: "blob",
    collections: {
      records: {
        label: "收发存流水", array: "records", kind: "keyed",
        nk: ["m", "s", "d", "k", "sh", "c", "doc", "party"],
        example: [{ s: "JL-001", d: "2026-12-03", k: "stock", qty: 3.2 }, { s: "J140", d: "2026-12-03", k: "in", doc: "1990", sh: "白班", qty: 1.972 }],
        fields: {
          m: IMP_F("enum", "物料类别", { options: ["compound", "steel", "bead", "outmat", "mat"], default: "compound",
            note: "compound 胶料 / steel 钢丝 / bead 钢丝圈 / outmat 外供物料 / mat 原材料。不填时按这个规格在名册里归属的类别自动补，补不上按胶料" }),
          s: IMP_F("spec", "规格（编号如 JL-001，或规格名册里的完整名称）", { required: true, short: "规格" }),
          d: IMP_F("date", "日期", { required: true }),
          k: IMP_F("enum", "类型（stock 盘存 / plan 计划 / in 收进 / use 发出 / open 期初）", { options: WMS_KINDS.map((x) => x[0]), required: true, short: "类型" }),
          sh: IMP_F("enum", "班次（收进、发出分班；其余不填）", { options: ["", "白班", "夜班"], default: "", short: "班次" }),
          c: IMP_F("str", "大类（原料 / 返回胶 / 回丝；收进、发出不填按「原料」）", { maxLen: 20, default: "", short: "大类" }),
          doc: IMP_F("str", "单据号", { maxLen: 40, default: "", short: "单据号" }),
          party: IMP_F("str", "对方单位", { maxLen: 40, default: "", short: "对方单位" }),
          qty: IMP_F("num", "数量（收进 = 单据量；其余 = 实际数量）", { required: true, short: "数量" }),
          act: IMP_F("num", "实际收进量（仅收进可填；不填按单据量）", { short: "实际收进量" }),
          rm: IMP_F("str", "备注", { maxLen: 100, default: "", short: "备注" }),
        },
        /* 页面默认大类是「原料」；规格名册里每个规格归属哪个物料类别也是现成的：文件没写就按名册补上 */
        defaults: (raw, row, ctx) => {
          if (!Object.prototype.hasOwnProperty.call(raw, "c")) row.c = (row.k === "in" || row.k === "use") ? "原料" : "";
          if (!Object.prototype.hasOwnProperty.call(raw, "m")) row.m = ctx.specIndex.get("code:" + row.s) || row.m;
        },
        labelOf: (r) => `${r.d} ${r.s} ${WMS_KINDS.find((x) => x[0] === r.k)?.[1] || r.k}${r.sh ? " " + r.sh : ""}${r.doc ? " 单据 " + r.doc : ""}`,
      },
    },
  },
  xldays: {
    label: "考勤在岗天数", key: "kaoqin_xldays_v1", kind: "map",
    desc: "Excel 表核对过的在岗天数，岗效报表优先用它。「班组|姓名」必须与考勤统计里完全一致；名单里有同名的人时用列表写法带上班组或编号。",
    /* 「班组|姓名」在当月考勤统计里找不到时返回一句提醒（不阻止写入）：以前写错的人名会悄悄成为一条谁也用不上的数据 */
    checkKey: (month, person) => {
      const i = person.indexOf("|");
      return db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(month, person.slice(0, i), person.slice(i + 1)) ? "" : person;
    },
    /* 列表写法 [{ grp, name, banzu?, bh?, days }]：按考勤统计里实际的名字认人 */
    fromList: (month, list) => impXlFromList(month, list),
    example: { "2026-12": { "坛丰劳务|徐甫寿": 25, "坛丰劳务|方晨(B)": 26 } },
  },
  kaoqinwarn: {
    label: "每日出勤名单", key: "kaoqinwarn_data_v1", kind: "replace",
    desc: "工时核对 · 加班管控页的数据源，整份替换。每行 7 列：[日期, 星期, 班次, 工序, 机台, 岗位, 姓名]。机台尽量写机台号（见接口文档 8.1 的机台名称对照），胎面201 / 立贴210 / 三复合201 / 包布1# 这些名称写法和纯数字也认。姓名照群里的原文写，不用自己纠错：系统按考勤统计的名单自动校准错别字。考勤统计里没有的新员工，出现满两天后系统自动录入考勤统计（队伍认不出来的先记「新员」）；自动录入过的人，下个月建考勤表时系统接着带进去。",
    example: { dates: ["2026-12-03"], detail: [["2026-12-03", "周三", "白班", "压出", "", "供料", "张三"]] },
  },
  kaoqin: {
    label: "考勤统计", kind: "kaoqin",
    desc: "整月考勤。默认按班组整组替换（与页面导入 Excel 相同）；请求体写 mode: \"merge\" 为增量合并：只写文件里带来的，不移除人、不清没带的日子，默认只填空格（系统里已有内容的格子列在 skipped 里不动；要覆盖需在人身上写 force: [几号]，但人在考勤页上校准过的格子不覆盖）。整理数据前先用 GET /api/import/kaoqin/state?month=YYYY-MM（命令行 kaoqin-state）读当月名单和考勤格。队伍名照历史考勤里已有的写法（队伍、班组、工程、岗位分开写）。同名的人照原表填，系统按「姓名(班组)」区分。拿不准的格子写「？」并带 review（原图 + 候选值），拿不准的姓名带 nameReview（见接口文档 7.1）。",
    example: { month: "2026-12", teams: [{ grp: "坛丰劳务", people: [
      { name: "徐甫寿", bh: "1", banzu: "A", gongcheng: "压出", gangwei: "内衬供料", days: { "1": "？", "2": "Y1", "3": "休" },
        review: { "1": { suggest: ["Y3", "Y1"], note: "先写 Y1 又划改成 Y3，最后一笔像 3", crop: "data:image/jpeg;base64,…（这一格的裁片，四周多留半格）", box: [96, 96, 144, 144], page: 3 } } },
      { name: "方晨", bh: "6", banzu: "A", gongcheng: "压出", gangwei: "胎侧卷取", days: { "1": "Y1", "2": "休" } },
      { name: "方晨", bh: "41", banzu: "B", gongcheng: "压出", gangwei: "胎侧卷取", days: { "1": "Y3", "2": "休" } },
    ] }] },
  },
  /* 半制品报废与脱节：按「日期 + 班次 + 机台」合并进页面的填报表，产量另外同步一份给产量报表（见下方「半制品报废与脱节」一节） */
  badge: {
    label: "半制品报废与脱节", key: "badge_v3", kind: "badge",
    desc: "半制品报废与脱节页面的「今日填报」：报废、产量按机台逐行填写；实际脱节按小时填，写入时自动 ×60 换算成页面记的分钟；班组报的整道工序合计也用小时导入，换算后写到各机台。操作工、副手、组长姓名可以不写：导入时系统会按日期班次从「每日出勤名单」自动补上还空着的；名单比数字晚到的话，之后有人打开页面时系统会自动补上，不用再导一次。姓名以考勤统计的名单为准：多了符号 / 空格、多打了一个字的写法，导入时自动改成名单里的（预览的提醒里逐条列出）。废料称重登记表里几台机一起称的合计数（包布机全机台、三复合全机台）照原样报，系统自动平均分到各机台。",
    collections: {
      recs: {
        label: "填报记录", kind: "keyed", nk: ["d", "sh", "m"],
        example: [
          { d: "2026-12-01", sh: "早班", m: "B201", o: "马德磊", q: 12840, s: 1, r: "机头料", tj: 0.65 },
          { d: "2026-12-01", sh: "早班", m: "帘布C202", o: "谢尹", a1: "姚杨", q: 11360, s: 848 },
          { d: "2026-12-01", sh: "夜班", m: "压出组长", o: "张校军", s: 6.5 },
          { d: "2026-12-01", sh: "早班", m: "包布机全机台", s: 21 },
        ],
        fields: {
          d: IMP_F("date", "日期"),
          sh: BD_SHIFT,
          m: IMP_F("str", "机台", { required: true, maxLen: 24,
            note: "填机台号（B201、C101、D103、BH1），也认「帘布C202」这样的名称和「包布1#」「零度」「三复合201」这些旧写法。组长行填「压出组长」「带束组长」「帘布组长」「钢丝圈组长」，值班长行填「值班长」。登记表里几台机一起称的合计数照原样填：「包布机全机台」「包布机台」= 包布 BH1～BH7，「三复合全机台」「全钢机台」= 三复合 D201～D204，实际报废 s 填合计数，系统自动平均分到各机台" }),
          o: IMP_F("str", "操作工 / 主手姓名", { maxLen: 20, noUncertain: true, note: "可以不写：空着的操作工导入时会自动从「每日出勤名单」补上（只填空格）。副手填在 a1～a3，同样按考勤名单自动改正。两个人写在一格的原样保存，统计时按两个人各记一份。组长行、值班长行填的是组长、值班长的姓名" }),
          a1: IMP_F("str", "副手1", { maxLen: 20, noUncertain: true }),
          a2: IMP_F("str", "副手2", { maxLen: 20, noUncertain: true }),
          a3: IMP_F("str", "副手3", { maxLen: 20, noUncertain: true }),
          q: IMP_F("num", "产量", { min: 0, round: 2, note: "生产米数" }),
          s: IMP_F("num", "实际报废 kg", { min: 0, round: 2, note: "手写看不清的数字先向用户确认，只填数字" }),
          r: IMP_F("str", "报废原因", { maxLen: 20, note: "不填 = 用这台机的默认原因" }),
          tj: IMP_F("num", "实际脱节 小时", { min: 0, round: 2, note: "按小时填原始数，写入时自动 ×60 换算成页面记的分钟：0.65 → 39，不需要自己先乘 60。来源是钉钉班组报的整道工序合计时，用「脱节记录」数据集，它会写到这一类的各机台" }),
        },
      },
      tuanjie: {
        label: "脱节记录（班组报）", kind: "keyed", nk: ["d", "sh"],
        example: { d: "2026-12-01", sh: "早班", "胎面": 0.53, "胎侧": 0, "内衬": 1.99, "帘布": 0.36, "带束": 0.44, "钢丝圈": 0 },
        fields: {
          d: IMP_F("date", "日期", { note: "晚班 20 时到次日 8 时的班组报，日期写 20 时所在的那一天" }),
          sh: BD_SHIFT,
          "胎面": IMP_F("num", "胎面脱节 小时", { required: true, min: 0, round: 2, note: "没有就填 0，不留空" }),
          "胎侧": IMP_F("num", "胎侧脱节 小时", { required: true, min: 0, round: 2, note: "没有就填 0，不留空" }),
          "内衬": IMP_F("num", "内衬脱节 小时", { required: true, min: 0, round: 2, note: "没有就填 0，不留空" }),
          "帘布": IMP_F("num", "帘布脱节 小时", { required: true, min: 0, round: 2, note: "没有就填 0，不留空" }),
          "带束": IMP_F("num", "带束脱节 小时", { required: true, min: 0, round: 2, note: "没有就填 0，不留空" }),
          "钢丝圈": IMP_F("num", "钢丝圈（胎圈）脱节 小时", { required: true, min: 0, round: 2,
            note: "班组报里的「钢包脱节」不是胎圈，不要填进来；班组报没写胎圈就填 0" }),
        },
      },
      roster: {
        label: "补人员（出勤名单）", kind: "keyed", nk: ["d", "sh"],
        example: [{ d: "2026-12-01", sh: "早班" }, { d: "2026-12-01", sh: "夜班" }],
        fields: {
          d: IMP_F("date", "日期", { required: true, note: "要补人员的日期；出勤名单里得有这一天" }),
          sh: BD_SHIFT,
        },
      },
    },
  },
};

/* 令牌的「可导入范围」按操控台左侧栏的板块划分：名称（label，= 左侧栏显示的简称）从板块登记表 assets/modules.js 取，
   这里只写「哪个板块包含哪些导入模块」，按登记表里的 importKey 对上（勾选时一眼能和左侧栏对上）。
   一个板块可含几个导入模块（「考勤统计」= 考勤统计月表 + 在岗天数）；每个模块必须归属且只归属一个板块。 */
const IMPORT_GROUPS = [
  { key: "weigh", modules: ["weigh"] },
  { key: "wms", modules: ["wms"] },
  { key: "badge", modules: ["badge"] },
  { key: "kaoqin", modules: ["kaoqin", "xldays"] },
  { key: "kaoqinwarn", modules: ["kaoqinwarn"] },
].map((g) => {
  const m = LEDGER_MODULES.MODULES.find((x) => x.importKey === g.key);
  if (!m) throw new Error("导入板块「" + g.key + "」在板块登记表里没有对应的板块：请在 assets/modules.js 里给那个板块写 importKey");
  return Object.assign({}, g, { label: m.name, full: m.full });
});
const IMPORT_GROUP_OF = new Map(IMPORT_GROUPS.flatMap((g) => g.modules.map((m) => [m, g.key])));
for (const k of Object.keys(IMPORT_MODULES)) {
  if (!IMPORT_GROUP_OF.has(k)) throw new Error("导入模块「" + k + "」没有归入任何板块：请在 IMPORT_GROUPS 里登记");
}
const impGroupOf = (modKey) => IMPORT_GROUPS.find((g) => g.key === IMPORT_GROUP_OF.get(modKey));
const IMP_KIND_TEXT = { keyed: "按业务键新增或修改", append: "整批追加", map: "按月份合并", replace: "整份替换", kaoqin: "按班组整组替换", badge: "按日期 + 班次 + 机台合并" };

/* 与页面 sjCalc 同口径（仅用于预览展示，不参与入库）：有差异总和按差异总和算，否则按手填的平均值 */
function sjCalcPreview(e) {
  const jin = Number(e.jin) || 0, cz = Number(e.cz) || 0;
  const hasD = e.dsum !== "" && e.dsum != null && !Number.isNaN(Number(e.dsum));
  const hasA = e.avg !== "" && e.avg != null && !Number.isNaN(Number(e.avg));
  const avg = hasD ? (cz > 0 ? -Number(e.dsum) / cz : null) : (hasA ? Number(e.avg) : null);
  const zcy = (avg != null && jin > 0) ? Math.round(avg * jin * 10) / 10 : null;
  return { avg, zcy, money: zcy != null ? Math.round(zcy * SJ_PRICE * 100) / 100 : null };
}

/* 页面里的 uid()：同一格式，页面据此认行 */
function impGenId(used) {
  let id;
  do { id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7); } while (used.has(id));
  used.add(id);
  return id;
}

/* 日期：接受 2026-12-03 / 2026/12/3 / 2026.12.3 / 2026年12月3日 / 20261203；slash = 输出页面用的斜杠格式（原料登记表） */
function impNormDate(v, slash) {
  const s = String(v == null ? "" : v).trim();
  const m = /^(\d{4})[-/.年]\s*(\d{1,2})[-/.月]\s*(\d{1,2})日?$/.exec(s) || /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, da));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== da) return null;
  const p = (n) => String(n).padStart(2, "0");
  return slash ? `${y}/${p(mo)}/${p(da)}` : `${y}-${p(mo)}-${p(da)}`;
}

/* 数字："" / null → ""（表示清空）；全角数字、全角负号、千分位逗号都接受；非法返回 null */
function impNormNum(v) {
  if (v === "" || v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  let s = String(v).trim();
  if (!s) return "";
  s = s.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/[−–—]/g, "-").replace(/，/g, ",");
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else if (/[,\s]/.test(s)) return null;
  const n = Number(s);
  return (s !== "" && Number.isFinite(n)) ? n : null;
}

/* 与页面 stockKey 同口径：忽略空格 / 连字符 / 大小写后比较规格 */
function impStockKey(v) {
  return String(v == null ? "" : v).replace(/[\uFEFF\u200B\u00A0]/g, "").replace(/[\s\-－—_·]/g, "").toUpperCase();
}

function impNormValue(spec, v, ctx) {
  if (spec.type === "date" || spec.type === "slashdate") {
    const s = impNormDate(v, spec.type === "slashdate");
    return s ? { value: s } : { error: "日期无法识别（应形如 2026-12-03），收到 " + JSON.stringify(v) };
  }
  if (spec.type === "enum") {
    const raw = String(v).trim();
    // alias：同一个值的别的叫法（白班 = 早班），存成 options 里的正字
    const s = (spec.alias && spec.alias[raw]) || raw;
    return spec.options.includes(s) ? { value: s } : { error: "只能是 " + spec.options.filter(Boolean).join(" / ") + (spec.options.includes("") ? " / 不填" : "") + "，收到 " + JSON.stringify(v) };
  }
  if (spec.type === "str" || spec.type === "spec") {
    const s = String(v).trim();
    if (s.length > (spec.maxLen || 60)) return { error: "过长（最多 " + (spec.maxLen || 60) + " 个字）" };
    // noUncertain：姓名这类字段——手写识别出的「张三?」不是确定的姓名，写进去会在按人统计里多出一个假人
    if (spec.noUncertain && /[?？\uFFFD]/.test(s)) return { error: "里有「?」或乱码字符，说明这个字没看清：请先向用户确认；确认不了就留空，不要带着问号填，收到 " + JSON.stringify(v) };
    if (spec.type === "spec") {
      const hit = ctx.specIndex.get(impStockKey(s));
      return hit ? { value: hit.code } : { error: "规格不存在（" + s + "）：请填规格名册里的编号或完整名称" };
    }
    return { value: s };
  }
  const n = impNormNum(v);
  if (n === null) return { error: "不是有效的数字，收到 " + JSON.stringify(v) };
  if (spec.int && !Number.isInteger(n)) return { error: "必须是整数，收到 " + n };
  if (spec.min !== undefined && n < spec.min) return { error: "不能小于 " + spec.min + "，收到 " + n };
  return { value: spec.round !== undefined ? Math.round(n * 10 ** spec.round) / 10 ** spec.round : n };
}

/* 把一行原始数据规整成可入库的字段（按行计算的派生字段见 impFinalize 的调用处）。
   写 null 或 "" = 清空；业务键字段必须有值（默认值为 "" 的除外，如班次不填）。 */
function impNormalizeRow(coll, raw, ctx, where) {
  const row = {}, errors = [], explicit = new Set(), bad = new Set();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: [where + "：每一行必须是对象"], bad };
  const nk = new Set(coll.nk || []);
  for (const key of Object.keys(raw)) {
    if (!coll.fields[key]) errors.push(where + "：字段「" + key + "」不可导入（可导入字段见 schema）");
  }
  for (const [f, spec] of Object.entries(coll.fields)) {
    const provided = Object.prototype.hasOwnProperty.call(raw, f);
    if (!provided) {
      if (coll.kind === "append" || spec.default !== undefined) row[f] = spec.default !== undefined ? spec.default : "";
      if (row[f] === undefined && (coll.kind === "append" || nk.has(f))) { errors.push(where + "：缺少" + spec.label + "（" + f + "）"); bad.add(f); }
      continue;
    }
    let v = raw[f];
    if (v === null || (typeof v === "string" && v.trim() === "")) v = "";
    if (v === "") {
      if (spec.required || (nk.has(f) && spec.default === undefined)) { errors.push(where + "：" + spec.label + "（" + f + "）不能为空"); bad.add(f); continue; }
      row[f] = "";
      explicit.add(f);
      continue;
    }
    const out = impNormValue(spec, v, ctx);
    if (out.error) { errors.push(where + "：" + spec.label + "（" + f + "）" + out.error); bad.add(f); continue; }
    row[f] = out.value;
    explicit.add(f);
  }
  if (!errors.length && coll.defaults) coll.defaults(raw, row, ctx);
  nk.forEach((f) => { if (f in row) explicit.add(f); });
  return { row, errors, explicit: [...explicit], bad };
}

function impNkOf(coll, row) {
  return (coll.nk || []).map((f) => String(row[f] == null ? "" : row[f])).join("\u0001");
}

/* 行标识：大多数集合是 id；原料登记表这类没有 id 的行用自增的「序号」（idField） */
function impRowId(coll, r) {
  return coll.idField ? r[coll.idField] : (r ? r.id : undefined);
}

function impFindRow(arr, coll, id) {
  return arr.findIndex((r) => r && String(impRowId(coll, r)) === String(id));
}

function impKeyText(coll, row) {
  if (coll.labelOf) return coll.labelOf(row);
  return coll.nk.map((f) => String(row[f] == null ? "" : row[f])).filter(Boolean).join(" ");
}

function impFingerprint(coll, row) {
  return JSON.stringify(Object.keys(coll.fields).map((f) => [f, row[f]]));
}

function impShow(v) {
  return v === undefined || v === null ? "" : v;
}

/* 空值口径：undefined / null / "" 视为相等 */
function impValEq(x, y) {
  const empty = (v) => v === undefined || v === null || v === "";
  if (empty(x) && empty(y)) return true;
  return x === y;
}

function impSameRow(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!impValEq(a[k], b[k])) return false;
  return true;
}

/* 键序无关的稳定序列化，用来比较「现在的是不是还是导入当时写进去的那份」 */
function impCanonical(v) {
  if (Array.isArray(v)) return "[" + v.map(impCanonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + impCanonical(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}

/* 差异清单：按字段顺序列出真正变了的字段；按行计算出来的字段（如回丝金额）排在最后 */
const IMP_COMPUTED_LABEL = { money: "金额 元" };

function impDiff(coll, before, set) {
  const out = [];
  // id / ts 是行内部字段，不算业务差异
  const keys = Object.keys(coll.fields).filter((f) => f in set).concat(Object.keys(set).filter((f) => !coll.fields[f] && f !== "id" && f !== "ts"));
  for (const f of keys) {
    const from = before ? before[f] : undefined, to = set[f];
    if (before ? impValEq(from, to) : impValEq(to, "")) continue;
    out.push({ f, label: coll.fields[f] ? (coll.fields[f].short || coll.fields[f].label) : (IMP_COMPUTED_LABEL[f] || f), from: impShow(from), to: impShow(to) });
  }
  return out;
}

/* 各模块的上下文：从整包里取导入时要参照的东西（称重项目的 key、规格名册） */
function impContext(mod, doc) {
  const types = Array.isArray(doc.weighTypes) ? doc.weighTypes : [];
  const typeKey = (kind) => {
    const t = types.find((x) => x && x.key && (kind === "weigh" ? (!x.kind || x.kind === "weigh") : x.kind === kind));
    return t ? t.key : (kind === "shoujin" ? "shoujin" : "compound");
  };
  const specIndex = new Map();
  for (const [m, list] of Object.entries(doc.specs || {})) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!s || !s.code) continue;
      const kc = impStockKey(s.code), kn = impStockKey(s.name);
      if (kc && !specIndex.has(kc)) specIndex.set(kc, { code: s.code, m });
      if (kn && !specIndex.has(kn)) specIndex.set(kn, { code: s.code, m });
      specIndex.set("code:" + s.code, m);
    }
  }
  return { typeKeys: { shoujin: typeKey("shoujin"), weigh: typeKey("weigh") }, specIndex };
}

/* ---------- 计划：只读当前数据，算出「将要发生什么」，不改任何东西 ---------- */
function impPlan(mod, data, state, ctx, opt) {
  if (mod.kind === "kaoqin") return impPlanKaoqin(data, ctx, opt);
  if (mod.kind === "badge") return impPlanBadge(mod, data, state, ctx || {});
  if (mod.kind === "replace") return impPlanReplace(mod, data, state);
  if (mod.kind === "map") return impPlanMap(mod, data, state);
  return impPlanCollections(mod, data, state);
}

function impPlanCollections(mod, data, state) {
  const errors = [], warnings = [], changes = [];
  const summary = { add: 0, upd: 0, same: 0 };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { errors: ["data 必须是对象：{ 数据集名: [行, …] }"], warnings, changes, summary };
  const ctx = impContext(mod, state.doc);
  const used = new Set();
  for (const c of Object.values(mod.collections)) for (const r of (Array.isArray(state.doc[c.array]) ? state.doc[c.array] : [])) if (r) { const v = impRowId(c, r); if (v !== undefined && v !== "") used.add(String(v)); }
  const now = Date.now();
  let seq = 0;
  for (const [name, rawRows] of Object.entries(data)) {
    const coll = mod.collections[name];
    if (!coll) { errors.push("未知的数据集「" + name + "」（本模块可导入：" + Object.keys(mod.collections).join(" / ") + "）"); continue; }
    if (!Array.isArray(rawRows)) { errors.push(coll.label + "：必须是数组"); continue; }
    if (!rawRows.length) { warnings.push(coll.label + "：没有数据，已跳过"); continue; }
    const arr = Array.isArray(state.doc[coll.array]) ? state.doc[coll.array] : (state.doc[coll.array] = []);
    const index = new Map();
    for (const r of arr) { const k = impNkOf(coll, r); if (!index.has(k)) index.set(k, r); }
    const seen = new Set();
    let seqNo = coll.autoIndex ? arr.reduce((mx, r) => Math.max(mx, Number(r[coll.autoIndex]) || 0), 0) : 0;
    let fingerprints = null, dup = 0;
    if (coll.kind === "append") fingerprints = new Set(arr.map((r) => impFingerprint(coll, r)));
    rawRows.forEach((raw, i) => {
      const where = coll.label + " 第 " + (i + 1) + " 行";
      const n = impNormalizeRow(coll, raw, ctx, where);
      const base = coll.t ? { t: ctx.typeKeys[coll.t] } : {};
      if (coll.kind === "append") {
        if (n.errors.length) { errors.push(...n.errors); return; }
        let id;
        if (coll.autoIndex) { n.row[coll.autoIndex] = ++seqNo; id = n.row[coll.autoIndex]; }
        else { id = impGenId(used); n.row.id = id; }
        // 原料登记表这类「列名就是字段」的行没有 id / ts：拿自增序号当行标识
        const row = Object.assign({}, base, n.row, coll.idField ? {} : { ts: now + (seq++) });
        const fp = impFingerprint(coll, row);
        if (fingerprints.has(fp)) dup++;
        fingerprints.add(fp);
        changes.push({ c: name, op: "add", id, after: row, label: impKeyText(coll, row), diff: impDiff(coll, null, n.row) });
        summary.add++;
        return;
      }
      const key = n.errors.length ? "" : impNkOf(coll, n.row);
      if (key && seen.has(key)) { errors.push(where + "：与本次导入里的另一行是同一条记录（" + impKeyText(coll, n.row) + "），请合并成一行"); return; }
      if (key) seen.add(key);
      const ex = (key && index.get(key)) || null;
      if (!ex) {
        // 新记录（或业务键还不完整、无从判断是不是已有行）：必填字段都得有；已经报过错的字段不重复报
        for (const [f, spec] of Object.entries(coll.fields)) {
          if (spec.required && impValEq(n.row[f], "") && !n.bad.has(f)) errors.push(where + "：缺少" + spec.label + "（" + f + "）");
        }
      }
      if (n.errors.length) { errors.push(...n.errors); return; }
      if (coll.finalize) {
        const computed = coll.finalize(n.row, ctx, ex) || {};
        for (const [f, v] of Object.entries(computed)) { n.row[f] = v; n.explicit.push(f); }
      }
      if (!ex) {
        const id = impGenId(used);
        const row = Object.assign({ id }, base, n.row, { ts: now + (seq++) });
        changes.push({ c: name, op: "add", id, nk: key, after: row, label: impKeyText(coll, row), diff: impDiff(coll, null, n.row), calc: coll.calc ? coll.calc(row) : undefined });
        summary.add++;
        index.set(key, row);
        return;
      }
      const set = {};
      for (const f of n.explicit) if (f in n.row) set[f] = n.row[f];
      const diff = impDiff(coll, ex, set);
      if (!diff.length) { summary.same++; return; }
      const after = Object.assign({}, ex, set);
      changes.push({ c: name, op: "upd", id: ex.id, nk: key, before: ex, after, label: impKeyText(coll, ex), diff, calc: coll.calc ? coll.calc(after) : undefined });
      summary.upd++;
      index.set(key, after);
    });
    if (dup) warnings.push(coll.label + "：其中 " + dup + " 行与已有记录完全相同，疑似重复导入（仍会追加，请确认）");
  }
  return { errors, warnings, changes, summary };
}

function impPlanMap(mod, data, state) {
  const errors = [], warnings = [], changes = [];
  const summary = { add: 0, upd: 0, same: 0 };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { errors: ["data 必须是对象：{ \"YYYY-MM\": { \"班组|姓名\": 天数 } }"], warnings, changes, summary };
  for (const [month, persons] of Object.entries(data)) {
    if (!/^\d{4}-\d{2}$/.test(month) || Number(month.slice(5)) < 1 || Number(month.slice(5)) > 12) { errors.push("月份「" + month + "」格式应为 YYYY-MM（月份 01~12）"); continue; }
    // 两种写法：{ "班组|姓名": 天数 }；名单里有同名的人时用列表 [{ grp, name, banzu?, bh?, days }]，由模块自己换成库里的名字
    let entries;
    if (Array.isArray(persons)) {
      if (!mod.fromList) { errors.push(month + "：必须是 { \"班组|姓名\": 天数 } 这样的对象"); continue; }
      const r = mod.fromList(month, persons);
      errors.push(...r.errors);
      if (r.errors.length) continue;
      entries = r.entries;
    } else {
      if (!persons || typeof persons !== "object") { errors.push(month + "：必须是 { \"班组|姓名\": 天数 } 这样的对象"); continue; }
      entries = Object.entries(persons).map(([person, v]) => ({ person, v, where: month + " 「" + person + "」" }));
    }
    const missing = [];
    for (const { person, v, where } of entries) {
      const parts = person.split("|");
      if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) { errors.push(where + "：应写成「班组|姓名」，与考勤统计里的班组和姓名完全一致"); continue; }
      const n = impNormNum(v);
      if (n === "" || n === null || n < 0) { errors.push(where + "：天数应为不小于 0 的数字，收到 " + JSON.stringify(v)); continue; }
      const cur = (state.doc[month] && typeof state.doc[month] === "object") ? state.doc[month] : {};
      const before = cur[person];
      const val = Math.round(n * 10) / 10;
      if (impValEq(before, val)) { summary.same++; continue; }
      // 要写的这个人得在当月考勤统计里：写错的名字以前会悄悄存成一条谁也用不上的数据
      if (mod.checkKey && mod.checkKey(month, person)) missing.push(person);
      const isAdd = before === undefined;
      changes.push({ op: isAdd ? "add" : "upd", mk: month + "\u0001" + person, before: isAdd ? null : before, after: val, label: month + " " + person,
        diff: [{ f: "days", label: "在岗天数", from: impShow(before), to: val }] });
      if (isAdd) summary.add++; else summary.upd++;
    }
    if (missing.length) warnings.push(month + "：有 " + missing.length + " 个「班组|姓名」在当月考勤统计里找不到（" + missing.slice(0, 5).join("、") + (missing.length > 5 ? " 等" : "") + "）。班组和姓名要与考勤统计完全一致；同名的人写成区分后的名字（如 方晨(B)），或改用列表写法带上班组 banzu / 编号 bh；考勤统计还没导入的可先忽略");
  }
  return { errors, warnings, changes, summary };
}

/* 在岗天数的列表写法：[{ grp, name, banzu?, bh?, days }]。名单里有同名的人时用它并带上班组或编号，
   服务端按考勤统计里实际的名字认人（kqAssignNames），调用方不用去猜「方晨(B)」这样的入库名字 */
function impXlFromList(month, list) {
  const entries = [], errors = [];
  const seen = new Map();        // 「班组|库里的名字」→ 第几条：两条指向同一个人就没法都写进去（不同班组里的同名人是两个人）
  const rosters = new Map();
  list.forEach((e, i) => {
    const where = month + " 第 " + (i + 1) + " 条";
    if (!e || typeof e !== "object" || Array.isArray(e)) { errors.push(where + "：必须是 { \"grp\": 班组, \"name\": 姓名, \"days\": 天数 } 这样的对象"); return; }
    const grp = String(e.grp == null ? "" : e.grp).trim(), name = String(e.name == null ? "" : e.name).trim();
    if (!grp || !name) { errors.push(where + "：班组 grp 和姓名 name 不能为空"); return; }
    if (!rosters.has(grp)) rosters.set(grp, kqRoster(month, grp));
    const roster = rosters.get(grp);
    const person = { name, bh: String(e.bh == null ? "" : e.bh).trim(), banzu: String(e.banzu == null ? "" : e.banzu).trim() };
    const hit = kqAssignNames(roster, [person]).get(person);
    if (!hit) { errors.push(where + "：当月考勤统计的「" + grp + "」里没有「" + name + "」这个人" + (roster.length ? "" : "（这个班组还没有导入考勤统计）") + "，请先导入考勤统计"); return; }
    if (seen.has(grp + "|" + hit)) { errors.push(where + "：和第 " + seen.get(grp + "|" + hit) + " 条是同一个人（库里都记作「" + grp + "|" + hit + "」），同名的人请带上 banzu 班组或 bh 编号"); return; }
    seen.set(grp + "|" + hit, i + 1);
    entries.push({ person: grp + "|" + hit, v: e.days, where: month + " 「" + grp + "|" + name + (person.banzu ? " " + person.banzu + "班" : "") + "」" });
  });
  return { entries, errors };
}

function impDecodeLs(raw) {
  const s = String(raw || "");
  return s.trim().startsWith("{") ? s : Buffer.from(s, "base64").toString("utf8");
}

function impPlanReplace(mod, data, state) {
  const errors = [], warnings = [], changes = [];
  const summary = { add: 0, upd: 0, same: 0 };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { errors: ["data 必须是出勤名单 JSON 对象（含 detail 明细数组）"], warnings, changes, summary };
  if (!Array.isArray(data.detail) || !data.detail.length) errors.push("data.detail 必须是非空数组，每行 7 列：[日期, 星期, 班次, 工序, 机台, 岗位, 姓名]");
  else data.detail.forEach((r, i) => {
    if (!Array.isArray(r) || r.length < 7) { errors.push("detail 第 " + (i + 1) + " 行：需要 7 列 [日期, 星期, 班次, 工序, 机台, 岗位, 姓名]"); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r[0]))) errors.push("detail 第 " + (i + 1) + " 行：日期应为 YYYY-MM-DD，收到 " + JSON.stringify(r[0]));
    if (!String(r[2] || "").trim() || !String(r[3] || "").trim() || !String(r[6] || "").trim()) errors.push("detail 第 " + (i + 1) + " 行：班次 / 工序 / 姓名不能为空");
  });
  if (errors.length) return { errors, warnings, changes, summary };
  normKqDetail(data.detail);   /* 入库前把「类别」列的机台号统一成字母开头写法（与读取侧同一套规则，幂等） */
  const after = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  const before = state.raw || null;
  let oldCount = 0, same = false;
  if (before) {
    try {
      const old = JSON.parse(impDecodeLs(before));
      oldCount = (old.detail || []).length;
      same = impCanonical(old) === impCanonical(data);
    } catch (e) {}
  }
  if (same) { summary.same = 1; return { errors, warnings, changes, summary }; }
  changes.push({ op: "replace", before, after, label: mod.label,
    diff: [{ f: "detail", label: "明细行数", from: before ? oldCount : "", to: data.detail.length }] });
  if (before) summary.upd++; else summary.add++;
  return { errors, warnings, changes, summary };
}

/* ================= 考勤识别存疑（AI 导入时带原图的「？」格、拿不准的姓名）=================
   考勤月表是 AI 识别手写考勤表的扫描件写进来的，书写不标准会认错。拿不准的格子写成「？」并带上那一格的原图裁片，
   人在考勤页上看着原图几秒钟就能校准（选中那一格立刻弹出原图和候选值）。
   - 存放：kaoqin_review 一行一处。格子存疑 kind = 'cell'、d = 几号；姓名存疑 kind = 'name'、d = 0。跟着考勤格走：
     导入按班组整组替换、批次撤销、页面导入 Excel 都和考勤格一起处理（impKaoqinGrpRows / Clear / Write）
   - 待校准 = state 还是 pending（格子也还是「？」）。格子存疑的格子一旦不再是「？」——打字、选码、粘贴、刷满，不管从哪个入口改的——
     就算校准过：kqReviewAfterWrite 把记录改成 state = done（原图留着）、结果记进 kaoqin_cal_log。之后格子又改回「？」→ 记录恢复成 pending、
     原图跟着回来重新等着校准（用户 2026-12-08 第一次在真实数据上用，就在校准卡上点偏了候选值：按老规则原图立刻被收走、改回「？」也回不来）。
     确实看不清的点「维持「？」」→ state = keep，不再催（维持过的格子被改写后是 keep-done，改回「？」时回到 keep、不用再看）
   - 姓名：导入的名字在历史考勤（所有月份）里找不到、却恰好和一个已有的名字只差一个字、这次导入里又没有那个人 →
     自动改成已有的写法（kqCalImportNames，预览和写入的 warnings 里逐条列出）。有好几个候选、编号对不上、或 AI 自己标了
     存疑（nameReview）的 → 记成姓名存疑，留给人指定是谁
   - kaoqin_cal_log：校准结果（AI 原来写的 → 最后定的、谁定的、怎么定的）。写入 AI 可以读回去改识别
     （GET /api/import/kaoqin/cal-log） */
const KQRV_COLS = "name, d, kind, src, suggest, note, crop, box, page, state";
const KQRV_CROP_MAX = 80 * 1024;            // 一张裁片解码后的上限
const KQRV_ITEMS_MAX = 1000;                // 一次导入最多带多少处存疑（格子 + 姓名）

/* 一条存疑记录的校验（格子的 review 和姓名的 nameReview 共用）：suggest 候选值（数组或单个）、note 说明、crop 裁片（dataURL）、
   box 这一部在裁片里的像素位置、page 页码。返回 { suggest, note, crop, box, page } 或 { err } */
function kqReviewOne(r, where, maxLen) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return { err: where + "：必须是对象" };
  const crop = String(r.crop == null ? "" : r.crop).trim();
  const head = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(crop);
  if (!head) return { err: where + "：crop 必须是图片的 dataURL（data:image/png;base64,<图片数据>；支持 png / jpeg / webp），示例里的 … 要换成真实的裁片数据" };
  const mime = head[1].toLowerCase(), sig = FB_ATT.types[mime];
  if (!sig) return { err: where + "：裁片只支持 png / jpeg / webp" };
  const buf = Buffer.from(head[2].replace(/\s+/g, ""), "base64");
  if (!buf.length) return { err: where + "：裁片是空的" };
  if (buf.length > KQRV_CROP_MAX) return { err: where + "：裁片太大（解码后超过 80KB），请缩小一点或改用 jpeg" };
  if (!sig.every(([i, v]) => buf[i] === v)) return { err: where + "：裁片的内容不是 " + mime };
  const arr = r.suggest == null ? [] : (Array.isArray(r.suggest) ? r.suggest : [r.suggest]);
  const suggest = arr.slice(0, 6).map((s) => String(s == null ? "" : s).trim()).filter(Boolean);
  if (suggest.some((s) => s.length > maxLen)) return { err: where + "：suggest 里的候选值不能超过 " + maxLen + " 个字" };
  let box = null;
  if (r.box != null) {
    if (!Array.isArray(r.box) || r.box.length !== 4 || !r.box.every((x) => Number.isFinite(Number(x)))) return { err: where + "：box 要写成 [x0, y0, x1, y1] 四个数（这一格在裁片里的像素位置）" };
    box = r.box.map((x) => Math.round(Number(x)));
  }
  return { suggest, note: String(r.note == null ? "" : r.note).trim().slice(0, 200), crop, box, page: r.page == null ? "" : String(r.page).trim().slice(0, 40) };
}

/* 导入的姓名按历史考勤校准（页面导入 Excel 和 AI 导入都走这里）。ctx.kqIdx = kqNameIndex()；ctx.allBases = 这次导入里所有的名字
   （去掉「(班组)」后缀）。就地把人改名，并在人上留 nameCal（自动校准过）或 nameDoubt（留给人定）。返回提醒 */
/* 历史考勤里这个写法实际存成的名字：有不带「(班组)」后缀的就用它，否则用最近一次带后缀的 */
function kqStoredName(idx, base) {
  const rows = idx.byBase.get(base) || [];
  const plain = rows.find((r) => !kqSplitName(r.name).sfx);
  return plain ? plain.name : (idx.latest.get(base) || rows[0] || { name: base }).name;
}

function kqCalImportNames(month, grp, people, ctx) {
  const warnings = [];
  const idx = ctx && ctx.kqIdx;
  if (!idx) return warnings;
  for (const p of people) {
    if (p.nameDoubt) continue;                                     // AI 自己标了存疑的：不猜
    const base = kqSplitName(p.name).base;
    if (!base || idx.byBase.has(base)) continue;                   // 历史考勤里就有这个写法
    // 姓名对照表里指定过的写法（每日出勤名单页上「王钢 → 王刚」）：照对照表改。这次导入里另有着个名字的人时不动（会是两个人）
    const al = String(idx.alias[base] == null ? "" : idx.alias[base]).trim();
    if (al && idx.byBase.has(al) && !ctx.allBases.has(al)) {
      const to = kqStoredName(idx, al);
      warnings.push(`姓名按对照表改正：${grp}「${p.name}」→「${to}」（姓名对照表里指定过的写法）`);
      p.nameCal = { raw: p.name, to, by: "alias" };
      p.name = to;
      continue;
    }
    // 单字的写法不按「只差一个字」算：两个不同的单字名字也只差一个字，照这个规则会把新员工直接改成别人（2026-12-08 浏览器实测时抓到：甲、乙、丙都被改成了戊）
    const near = base.length < 2 ? [] : idx.names.filter((n) => n.length >= 2 && whEdit1(base, n) && !ctx.allBases.has(n));   // 这次导入里另有那个人写法的不算
    if (!near.length) continue;
    const bh = String(p.bh || "").trim();
    const okBh = near.filter((n) => { const lb = String(idx.latest.get(n).bh == null ? "" : idx.latest.get(n).bh).trim(); return !bh || !lb || lb === bh; });
    if (near.length === 1 && okBh.length === 1) {
      const to = kqStoredName(idx, near[0]);                      // 库里带着「(班组)」后缀的，用库里的写法
      warnings.push(`姓名自动校准：${grp}「${p.name}」→「${to}」——历史考勤里没有「${base}」，只有一个只差一个字的「${near[0]}」。如果确是新员工，请在考勤页上改回来`);
      p.nameCal = { raw: p.name, to };
      p.name = to;
    } else {
      const lb = near.map((n) => String(idx.latest.get(n).bh == null ? "" : idx.latest.get(n).bh).trim());
      const why = near.length > 1 ? `写法只差一个字的有：${near.join("、")}` : `历史考勤里只有「${near[0]}」只差一个字，但编号对不上（表里 ${bh || "没写"}，库里 ${lb[0] || "没写"}）`;
      p.nameDoubt = { src: "auto", suggest: okBh.concat(near.filter((n) => !okBh.includes(n))), note: `历史考勤里没有「${base}」，${why}。是其中的哪一位，还是新员工？` };
    }
  }
  return warnings;
}

/* 这一组人身上带的存疑记录（导入写入时用） */
function kqReviewRowsOf(people) {
  const out = [];
  for (const p of people) {
    if (p.nameDoubt) out.push({ name: p.name, d: 0, kind: "name", src: p.nameDoubt.src, suggest: p.nameDoubt.suggest || [], note: p.nameDoubt.note || "", crop: p.nameDoubt.crop || "", box: p.nameDoubt.box ? JSON.stringify(p.nameDoubt.box) : "", page: p.nameDoubt.page || "", state: "pending" });
    for (const [d, r] of Object.entries(p.review || {})) out.push({ name: p.name, d: Number(d), kind: "cell", src: "ai", suggest: r.suggest, note: r.note, crop: r.crop, box: r.box ? JSON.stringify(r.box) : "", page: r.page, state: "pending" });
  }
  return out;
}

function kqCalLog(o) {
  db.prepare("INSERT INTO kaoqin_cal_log (month, kind, grp, name, d, raw, suggest, result, how, by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(o.month, o.kind, o.grp || "", o.name || "", o.d == null ? 0 : Number(o.d), o.raw == null ? "" : String(o.raw), JSON.stringify(o.suggest || []), o.result == null ? "" : String(o.result), o.how || "", o.by || "", Date.now());
}

/* 格子被改写后收尾存疑记录（/api/kaoqin/cell、/api/kaoqin/cells 每次写入后调用）：格子不再是「？」→ 这一处的存疑算校准过，
   记录不删、原图留着，state 改成 done（原来是待校准的）或 keep-done（原来是维持「？」的）；改成空（清空）的不记日志。
   之后格子又改回「？」→ 记录回到校准之前的状态（done → pending 重新等着校准；keep-done → keep 还是维持），原图跟着回来。
   撤掉的是一次真的校准时在校准日志里记一条 how = revert（不然写入 AI 读日志会以为那一次校准的值是最后定的）；
   只是清空又填回「？」、或者已经撤过一次的，不重复记。已经校准过的格子再改成别的值不算又校准了一次 */
const kqRvIsDone = (state) => state === "done" || state === "keep-done";
function kqReviewAfterWrite(month, cells, by) {
  const get = db.prepare("SELECT suggest, state FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = 'cell'");
  const setSt = db.prepare("UPDATE kaoqin_review SET state = ? WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const last = db.prepare("SELECT result, how FROM kaoqin_cal_log WHERE month = ? AND kind = 'cell' AND grp = ? AND name = ? AND d = ? AND how <> 'keep' ORDER BY id DESC LIMIT 1");
  let n = 0;
  for (const c of cells) {
    const code = kqNormCode(c.code);
    const row = get.get(month, c.grp, c.name, Number(c.d));
    if (!row) continue;
    const wasKeep = row.state === "keep" || row.state === "keep-done";
    if (code === "？") {                                             // 改回「？」：回到校准之前（维持过的不用再看）
      if (kqRvIsDone(row.state)) {
        setSt.run(wasKeep ? "keep" : "pending", month, c.grp, c.name, Number(c.d));
        const l = last.get(month, c.grp, c.name, Number(c.d));     // 这一刻日志里最后一条不是「撤过」= 撤掉的是一次真的校准
        if (l && l.how !== "revert") kqCalLog({ month, kind: "cell", grp: c.grp, name: c.name, d: Number(c.d), raw: l.result, suggest: JSON.parse(row.suggest || "[]"), result: "？", how: "revert", by });
      }
      continue;
    }
    if (kqRvIsDone(row.state)) continue;
    setSt.run(wasKeep ? "keep-done" : "done", month, c.grp, c.name, Number(c.d));
    if (code) {
      const sug = JSON.parse(row.suggest || "[]");
      kqCalLog({ month, kind: "cell", grp: c.grp, name: c.name, d: Number(c.d), raw: "？", suggest: sug, result: code, how: sug.includes(code) ? "suggest" : "manual", by });
      n++;
    }
  }
  return n;
}

/* 队伍 / 班组变了的人：和这个人在这个月之前最后一次出现时的记录比（只看更早的月份；拿后面的月份来比没有意义）。
   带「(班组)」后缀的名字各算各的 */
function kqMovesOf(month) {
  const latest = new Map();
  for (const p of db.prepare("SELECT month, grp, name, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month < ? ORDER BY month").all(month)) {
    const key = kqSplitName(p.name).sfx ? p.name : kqSplitName(p.name).base;
    if (key) latest.set(key, p);                                   // 按月份升序，最后留下的是最近的
  }
  // 人已经确认过的（「队伍没错」，或者改过之后就是这个队伍班组）这个月不再列
  const done = new Set(db.prepare("SELECT grp, name, result FROM kaoqin_cal_log WHERE month = ? AND kind = 'move'").all(month).map((l) => l.grp + "\u0001" + l.name + "\u0001" + l.result));
  const out = [];
  for (const p of db.prepare("SELECT grp, name, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(month)) {
    const sp = kqSplitName(p.name);
    const old = latest.get(sp.sfx ? p.name : sp.base);
    if (!old) continue;
    const bz = String(p.banzu == null ? "" : p.banzu).trim(), obz = String(old.banzu == null ? "" : old.banzu).trim();
    if (old.grp !== p.grp || (bz && obz && obz !== bz)) {            // 这次没写班组的不算变了（导入常不带班组，算了就是满屏提示）
      if (done.has(p.grp + "\u0001" + p.name + "\u0001" + p.grp + "|" + bz)) continue;
      out.push({ grp: p.grp, name: p.name, banzu: bz, gongcheng: p.gongcheng || "", gangwei: p.gangwei || "", from: { month: old.month, grp: old.grp, banzu: obz, gongcheng: old.gongcheng || "", gangwei: old.gangwei || "" } });
    }
  }
  return out;
}

/* 页面用：这个月还等着人校准的存疑（格子存疑只列格子仍是「？」的）、自动校准过的姓名、队伍 / 班组和以前不一样的人。
   人已经不在的记录顺手清掉；格子已经被别的入口改成不是「？」的（比如撤销删除补回的记录、那一格后来已经填过），不删，改成校准过（原图留着） */
function kqReviewView(month) {
  const del = db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const setSt = db.prepare("UPDATE kaoqin_review SET state = ? WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const person = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
  const cell = db.prepare("SELECT code FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const items = [];
  for (const r of db.prepare(`SELECT grp, ${KQRV_COLS} FROM kaoqin_review WHERE month = ? AND state = 'pending' ORDER BY grp, name, d`).all(month)) {
    if (!person.get(month, r.grp, r.name)) { del.run(month, r.grp, r.name, r.d); continue; }
    if (r.kind === "cell") {
      const c = cell.get(month, r.grp, r.name, Number(r.d));
      if (!c || kqNormCode(c.code) !== "？") { setSt.run("done", month, r.grp, r.name, r.d); continue; }
    }
    // 清单不带原图（一个月几百处时页面不用一次拉几 MB）：打开哪一处，页面再用 /api/kaoqin/review/crop 取那一处的
    items.push({ grp: r.grp, name: r.name, d: r.d, kind: r.kind, src: r.src, suggest: JSON.parse(r.suggest || "[]"), note: r.note || "", hasCrop: !!r.crop, box: r.box ? JSON.parse(r.box) : null, page: r.page || "" });
  }
  // 人已经确认「名字没错」的不再列（页面上姓名旁的「校」标，点一下收起——/api/kaoqin/review/name action = ack 记一条 how = ack；意见 #23）
  const acked = new Set(db.prepare("SELECT grp, raw, result FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND how = 'ack'").all(month).map((l) => l.grp + "\u0001" + l.raw + "\u0001" + l.result));
  const auto = [], seen = new Set();
  for (const l of db.prepare("SELECT grp, result, raw, at FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND how = 'auto' ORDER BY id").all(month)) {
    if (acked.has(l.grp + "\u0001" + l.raw + "\u0001" + l.result)) continue;
    const k = l.grp + "\u0001" + l.result;
    if (!seen.has(k) && person.get(month, l.grp, l.result)) { seen.add(k); auto.push({ grp: l.grp, raw: l.raw, name: l.result, at: l.at }); }
  }
  // 这个月的哪些队伍名在更早的考勤里没出现过（队伍基本固定——用户 2026-12-08）：页签上打「新队伍」标记
  const before = kqTeamsBefore(month);
  const newTeams = before ? db.prepare("SELECT DISTINCT grp FROM kaoqin_people WHERE month = ?").all(month).map((r) => r.grp).filter((g) => !before.teams.includes(g)) : [];
  return { items, auto, moves: kqMovesOf(month), teamsBefore: before, newTeams, delUndo: kqDelList(month) };   // delUndo = 这个月还能撤销的删除
}

/* 把这个人（这一月的这一行）改成 toGrp / toName。目标那里已经有人 → 两行并成一行：目标已有的格子保留，空着的格子用搬过来的填；
   否则直接改名 / 换队伍。考勤格和格子存疑的记录都跟着走。返回 { merged, moved, dropped } */
function kqPersonMove(month, grp, name, toGrp, toName) {
  const same = toGrp === grp && toName === name;
  const tgt = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(month, toGrp, toName);
  if (tgt && !same) {
    const moved = [], dropped = [];
    const hasT = db.prepare("SELECT 1 FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? AND d = ?");
    for (const r of db.prepare("SELECT d FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").all(month, grp, name)) (hasT.get(month, toGrp, toName, r.d) ? dropped : moved).push(Number(r.d));
    const inList = (arr) => arr.map(() => "?").join(",");
    if (moved.length) {
      db.prepare(`UPDATE kaoqin_days SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ? AND d IN (${inList(moved)})`).run(toGrp, toName, month, grp, name, ...moved);
      db.prepare(`UPDATE OR REPLACE kaoqin_review SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ? AND kind = 'cell' AND d IN (${inList(moved)})`).run(toGrp, toName, month, grp, name, ...moved);
    }
    db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
    db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
    db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
    if (db.prepare("SELECT 1 FROM kaoqin_leave WHERE month = ? AND grp = ? AND name = ?").get(month, toGrp, toName)) {
      db.prepare("DELETE FROM kaoqin_leave WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
    } else {
      db.prepare("UPDATE kaoqin_leave SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ?").run(toGrp, toName, month, grp, name);
    }
    return { merged: true, moved: moved.length, dropped: dropped.length };
  }
  if (same) return { merged: false, moved: 0, dropped: 0 };
  db.prepare("UPDATE kaoqin_people SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ?").run(toGrp, toName, month, grp, name);
  db.prepare("UPDATE kaoqin_days SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ?").run(toGrp, toName, month, grp, name);
  db.prepare("UPDATE kaoqin_review SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ?").run(toGrp, toName, month, grp, name);
  if (db.prepare("SELECT 1 FROM kaoqin_leave WHERE month = ? AND grp = ? AND name = ?").get(month, toGrp, toName)) {
    db.prepare("DELETE FROM kaoqin_leave WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
  } else {
    db.prepare("UPDATE kaoqin_leave SET grp = ?, name = ? WHERE month = ? AND grp = ? AND name = ?").run(toGrp, toName, month, grp, name);
  }
  return { merged: false, moved: 0, dropped: 0 };
}

/* ---------- 离职标记、按月离职清单与在职名单跨月顺延（意见 #6-1，2026-12-09） ----------
   · 哪些状态算「已离职、下月不顺延、进当月离职清单」：离职 / 旷离 / 开除 / 调走（调岗仍顺延、不进离职清单）。
   · 两个来源合并：
     1) 表上自动认定：当月考勤格里出现以上 4 种代码之一（取最早那一天作为离职日期）；
     2) 手动标记：kaoqin_leave（补齐表上没标离职格、或月初离职未出现在表里的人；同人同时有表上记号时手动记录优先，便于补充准确日期和备注）。
   · 跨月顺延：首次进入还没有名单的新月份时，页面自动调 POST /api/kaoqin/rollover，从紧邻的上一个月（prevMonth）复制在职人员
     （排除上月离职清单里的人；保留队伍 / 班组 / 工程 / 岗位 / 编号，不带考勤格）。写 kaoqin_rollover 记录，支持撤销；
     撤销只删仍然没有考勤格的顺延人员（已录考勤的保留），并将状态标为 undone（此后不再自动顺延，可手动点按钮再顺延） */
const KAOQIN_LEAVE_CODES = new Set(["离职", "旷离", "开除", "调走"]);

function kqPrevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
}

function kqLeavesOf(month) {
  const manual = new Map();
  for (const r of db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei, leave_date, reason, note, by_user, at FROM kaoqin_leave WHERE month = ? ORDER BY grp, leave_date, name").all(month)) {
    manual.set(r.grp + "\u0001" + r.name, {
      grp: r.grp, name: r.name, bh: r.bh || "", banzu: r.banzu || "", gongcheng: r.gongcheng || "", gangwei: r.gangwei || "",
      leaveDate: r.leave_date || "", reason: r.reason || "离职", note: r.note || "",
      source: "manual", fromCell: false, cellDate: "", cellCode: "", by: r.by_user || "", at: r.at || 0,
    });
  }
  const pMap = new Map();
  for (const p of db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ?").all(month)) {
    pMap.set(p.grp + "\u0001" + p.name, p);
  }
  const byCell = new Map();
  for (const r of db.prepare("SELECT grp, name, d, code FROM kaoqin_days WHERE month = ? AND code IN ('离职','旷离','开除','调走') ORDER BY d ASC").all(month)) {
    const k = r.grp + "\u0001" + r.name;
    if (!byCell.has(k)) byCell.set(k, { d: Number(r.d), code: r.code });
  }
  const out = [];
  for (const [k, m] of manual) {
    const c = byCell.get(k);
    if (c) {
      m.fromCell = true;
      m.cellDate = month + "-" + String(c.d).padStart(2, "0");
      m.cellCode = c.code;
      if (!m.leaveDate) m.leaveDate = m.cellDate;
    }
    const p = pMap.get(k);
    if (p) {
      if (!m.bh && p.bh) m.bh = p.bh;
      if (!m.banzu && p.banzu) m.banzu = p.banzu;
      if (!m.gongcheng && p.gongcheng) m.gongcheng = p.gongcheng;
      if (!m.gangwei && p.gangwei) m.gangwei = p.gangwei;
    }
    out.push(m);
  }
  for (const [k, c] of byCell) {
    if (manual.has(k)) continue;
    const [grp, name] = k.split("\u0001");
    const p = pMap.get(k) || {};
    const dt = month + "-" + String(c.d).padStart(2, "0");
    out.push({
      grp, name, bh: p.bh || "", banzu: p.banzu || "", gongcheng: p.gongcheng || "", gangwei: p.gangwei || "",
      leaveDate: dt, reason: c.code, note: "", source: "cell", fromCell: true, cellDate: dt, cellCode: c.code, by: "", at: 0,
    });
  }
  out.sort((a, b) => a.grp.localeCompare(b.grp, "zh") || (a.leaveDate || "9999").localeCompare(b.leaveDate || "9999") || a.name.localeCompare(b.name, "zh"));
  return out;
}

/* 这个月能不能顺延、以及有没有顺延记录（只读，绝不写库） */
function kqRolloverInfo(month) {
  const curN = Number((db.prepare("SELECT count(*) AS n FROM kaoqin_people WHERE month = ?").get(month) || {}).n || 0);
  const rec = db.prepare("SELECT month, from_month, state, n_people, n_skipped, snapshot, by_user, at FROM kaoqin_rollover WHERE month = ?").get(month);
  let rollover = null;
  if (rec) {
    let snap = [];
    try { snap = JSON.parse(rec.snapshot || "[]"); } catch (e) {}
    let canUndo = false;
    if (rec.state === "done" && curN > 0 && snap.length) {
      const hasP = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
      const hasD = db.prepare("SELECT 1 FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? LIMIT 1");
      for (const x of snap) if (hasP.get(month, x.grp, x.name) && !hasD.get(month, x.grp, x.name)) { canUndo = true; break; }
    }
    rollover = { fromMonth: rec.from_month, state: rec.state, nPeople: rec.n_people, nSkipped: rec.n_skipped, by: rec.by_user, at: rec.at, canUndo };
  }
  let canRollover = null;
  if (curN === 0) {
    const prev = kqPrevMonth(month);
    const prevPeople = db.prepare("SELECT grp, name FROM kaoqin_people WHERE month = ?").all(prev);
    if (prevPeople.length) {
      const lvKeys = new Set(kqLeavesOf(prev).map((x) => x.grp + "\u0001" + x.name));
      const leaveCount = prevPeople.filter((p) => lvKeys.has(p.grp + "\u0001" + p.name)).length;
      const activeCount = prevPeople.length - leaveCount;
      // 自动顺延只在「全新空白月」触发：没顺延过/撤销过、且最近没有删除备份（避免刚把某月删空就被自动复活）。
      // 这里只读：过期的备份只过滤掉、不去删（清理由删除 / 撤销那两个接口顺手做），GET 接口不写库
      let delN = 0;
      try { delN = (JSON.parse(kqLsGet(kqDelMetaKey(month)) || "{}").list || []).filter((x) => x && x.id && x.at > Date.now() - KQ_DEL_KEEP).length; } catch (e) {}
      const auto = !rec && delN === 0 && activeCount > 0;
      if (activeCount > 0) canRollover = { fromMonth: prev, activeCount, leaveCount, auto };
    }
  }
  return { canRollover, rollover };
}

function kqDoRollover(month, user, ip, isAuto) {
  const prev = kqPrevMonth(month);
  const out = impTransaction(() => {
    const curN = Number((db.prepare("SELECT count(*) AS n FROM kaoqin_people WHERE month = ?").get(month) || {}).n || 0);
    if (curN > 0) {
      if (isAuto) return { ok: true, skipped: true, reason: "already_has_people" };
      throw impErr(409, `${month} 已经有 ${curN} 人名单，不能重复顺延`);
    }
    const oldRec = db.prepare("SELECT state FROM kaoqin_rollover WHERE month = ?").get(month);
    if (isAuto && (oldRec || kqDelList(month).length > 0)) return { ok: true, skipped: true, reason: "already_handled" };
    const prevPeople = db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(prev);
    if (!prevPeople.length) {
      if (isAuto) return { ok: true, skipped: true, reason: "no_prev_month" };
      throw impErr(400, `上个月（${prev}）没有考勤名单，无法顺延`);
    }
    const lvKeys = new Set(kqLeavesOf(prev).map((x) => x.grp + "\u0001" + x.name));
    const active = prevPeople.filter((p) => !lvKeys.has(p.grp + "\u0001" + p.name));
    const nSkipped = prevPeople.length - active.length;
    if (!active.length) {
      if (isAuto) return { ok: true, skipped: true, reason: "no_active" };
      throw impErr(400, `上个月（${prev}）的 ${prevPeople.length} 人全部标记为已离职，没有可顺延的在职人员`);
    }
    const ins = db.prepare("INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const p of active) ins.run(month, p.grp, p.name, p.bh, p.banzu, p.gongcheng, p.gangwei);
    const snap = active.map((p) => ({ grp: p.grp, name: p.name }));
    const now = Date.now();
    db.prepare("INSERT INTO kaoqin_rollover (month, from_month, state, n_people, n_skipped, snapshot, by_user, at) VALUES (?, ?, 'done', ?, ?, ?, ?, ?) ON CONFLICT (month) DO UPDATE SET from_month=EXCLUDED.from_month, state='done', n_people=EXCLUDED.n_people, n_skipped=EXCLUDED.n_skipped, snapshot=EXCLUDED.snapshot, by_user=EXCLUDED.by_user, at=EXCLUDED.at")
      .run(month, prev, active.length, nSkipped, JSON.stringify(snap), user.username, now);
    writeAudit(user, "kaoqin_rollover", `${prev} → ${month} ${isAuto ? "自动" : "手动"}顺延在职人员 ${active.length} 人（跳过离职 ${nSkipped} 人）`, ip);
    return { ok: true, skipped: false, fromMonth: prev, month, people: active.length, skippedLeave: nSkipped, at: now };
  });
  return out;
}

function kqUndoRollover(month, user, ip) {
  return impTransaction(() => {
    const rec = db.prepare("SELECT from_month, state, snapshot FROM kaoqin_rollover WHERE month = ?").get(month);
    if (!rec || rec.state !== "done") throw impErr(404, `${month} 没有可撤销的顺延记录`);
    let snap = [];
    try { snap = JSON.parse(rec.snapshot || "[]"); } catch (e) {}
    const hasP = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
    const hasD = db.prepare("SELECT 1 FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? LIMIT 1");
    const hasRv = db.prepare("SELECT 1 FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? LIMIT 1");
    const delP = db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
    let removed = 0, kept = 0;
    for (const x of snap) {
      if (!hasP.get(month, x.grp, x.name)) continue;
      if (hasD.get(month, x.grp, x.name) || hasRv.get(month, x.grp, x.name)) { kept++; continue; }
      delP.run(month, x.grp, x.name);
      removed++;
    }
    db.prepare("UPDATE kaoqin_rollover SET state = 'undone', by_user = ?, at = ? WHERE month = ?").run(user.username, Date.now(), month);
    writeAudit(user, "kaoqin_rollover_undo", `${month} 撤销顺延（来自 ${rec.from_month}）：移除未录考勤的 ${removed} 人${kept ? `，另有 ${kept} 人已有考勤记录保留未动` : ""}`, ip);
    return { ok: true, month, fromMonth: rec.from_month, removed, kept };
  });
}

/* ---------- 队伍这一级：改名 / 并入 / 删除；删人的云端备份和撤销 ----------
   用户 2026-12-08：「队伍可以新建但是没法删除和修改，已导入人员只有逐个删除功能」。
   · 删人（一个队，或者勾选的若干人）：考勤格、识别存疑记录一起删；系统自动录入的新员工记成「已删，不再自动录入」。
     删之前在同一个事务里把删掉的内容存进 ls_store（清单 kaoqin_del_undo_<月份>，每次一条数据），7 天内可以撤销（/api/kaoqin/restore）——
     备份和删除要么都成、要么都没发生。撤销只补回现在还缺的人和还空着的格子，不会盖掉之后新填的内容
   · 队伍改名：新名字这个月还没有队伍 = 整队改名；已经有了 = 并进去（那边有同名的人时拒绝：两个人并成一行会丢考勤，让人先处理）
     人员一行一行走的还是 kqPersonMove（考勤格、识别存疑记录跟着人走） */
const KQ_DEL_KEEP = 7 * 24 * 3600 * 1000, KQ_DEL_MAX = 5;
const kqDelMetaKey = (m) => "kaoqin_del_undo_" + m;
const kqDelDataKey = (m, id) => "kaoqin_del_undo_" + m + "_" + id;
const kqLsGet = (key) => { const r = db.prepare("SELECT value FROM ls_store WHERE key = ?").get(key); return r && r.value != null ? String(r.value) : null; };
const kqLsSet = (key, val) => db.prepare("INSERT INTO ls_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at").run(key, val, Date.now());
const kqLsDel = (key) => db.prepare("DELETE FROM ls_store WHERE key = ?").run(key);
/* 这个月还能撤销的删除，新的在前；过了 7 天的连数据一起清掉 */
function kqDelList(m) {
  let list = [];
  try { list = JSON.parse(kqLsGet(kqDelMetaKey(m)) || "{}").list || []; } catch (e) { list = []; }
  const keep = list.filter((x) => x && x.id && x.at > Date.now() - KQ_DEL_KEEP);
  if (keep.length !== list.length) {
    for (const x of list) if (!keep.includes(x)) kqLsDel(kqDelDataKey(m, x.id));
    kqLsSet(kqDelMetaKey(m), JSON.stringify({ list: keep }));
  }
  return keep;
}
/* 系统自动录入的新员工被删掉：以后不再自动录入。以前（别的月份）自动录入过的，这个月也记一笔「已删」，建表时不再把他带进这个月 */
function kqEnrollOff(month, name) {
  const nm = kqSplitName(name).base;
  const had = db.prepare("SELECT 1 FROM kaoqin_enroll WHERE name = ? AND state <> 'off'").get(nm);
  db.prepare("UPDATE kaoqin_enroll SET state = 'off', note = '用户删除，不再自动录入', updated_at = ? WHERE month = ? AND name = ? AND state <> 'off'").run(Date.now(), month, nm);
  if (had) db.prepare("INSERT OR IGNORE INTO kaoqin_enroll (month, name, state, note, updated_at) VALUES (?, ?, 'off', '用户删除，不再自动录入', ?)").run(month, nm, Date.now());
}
/* 删人并备份。list = [[队伍, 姓名], …]；label = 撤销按钮上显示的字。返回 { people, cells, review }
   备份里带着这个人的识别存疑记录（连同原图裁片）；一份备份超过 8MB（原图太多）时不带存疑记录，只备份人和班次格 */
function kqPeopleDelete(month, list, label) {
  return impTransaction(() => {
    const snap = { people: [], cells: 0, enr: [], review: [] };
    const hasP = db.prepare("SELECT bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
    const rvRows = db.prepare("SELECT d, kind, src, suggest, note, crop, box, page, state FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ?");
    const seen = new Set();
    for (const [grp0, name0] of list) {
      const grp = String(grp0 == null ? "" : grp0), name = String(name0 == null ? "" : name0), k = grp + "\u0001" + name;
      if (seen.has(k)) continue;
      seen.add(k);
      const r = hasP.get(month, grp, name);
      if (!r) continue;
      const days = {};
      for (const c of db.prepare("SELECT d, code FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").all(month, grp, name)) days[String(c.d)] = c.code;
      snap.cells += Object.keys(days).length;
      snap.people.push(Object.assign({ grp, name }, r, { days }));
      for (const v of rvRows.all(month, grp, name)) snap.review.push(Object.assign({ grp, name }, v));
      const nm = kqSplitName(name).base;
      const e = db.prepare("SELECT state, grp, note FROM kaoqin_enroll WHERE month = ? AND name = ?").get(month, nm);
      snap.enr.push({ name: nm, had: !!e, state: e ? e.state || "" : "", grp: e ? e.grp || "" : "", note: e ? e.note || "" : "" });
      kqEnrollOff(month, name);
      db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
      db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
      db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
    }
    if (snap.people.length) {
      let body = JSON.stringify(snap);
      const entry = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), label: String(label || "").slice(0, 60), n: snap.people.length, cells: snap.cells };
      if (body.length > 8e6) { snap.review = []; entry.noReview = true; body = JSON.stringify(snap); }   // 原图太多：这份备份不带识别存疑记录
      entry.review = snap.review.length;
      const all = [entry, ...kqDelList(month)], keep = all.slice(0, KQ_DEL_MAX);   // 最多留 5 次，最旧的连数据一起清掉
      for (const x of all.slice(KQ_DEL_MAX)) kqLsDel(kqDelDataKey(month, x.id));
      kqLsSet(kqDelDataKey(month, entry.id), body);
      kqLsSet(kqDelMetaKey(month), JSON.stringify({ list: keep }));
    }
    return { people: snap.people.length, cells: snap.cells, review: snap.review.length };
  });
}
/* 撤销删除：按备份补回来——人（这个月这个队里）已经有的不重复加，格子只填还空着的，新员工记录恢复成删之前的状态，
   识别存疑记录补回删之前还有效的（同一处已经有了的不重复加；格子已经不是「？」的，读清单时会改成校准过、原图留着）。返回 { people, cells, review } */
function kqPeopleRestore(month, id) {
  if (!kqDelList(month).some((x) => x.id === id)) return null;
  let snap;
  try { snap = JSON.parse(kqLsGet(kqDelDataKey(month, id)) || "null"); } catch (e) { snap = null; }
  if (!snap || !Array.isArray(snap.people)) return null;
  const out = impTransaction(() => {
    const nd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
    const hasP = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
    const insP = db.prepare("INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const hasD = db.prepare("SELECT 1 FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? AND d = ?");
    const insD = db.prepare("INSERT INTO kaoqin_days (month, grp, name, d, code) VALUES (?, ?, ?, ?, ?)");
    let people = 0, cells = 0, review = 0;
    for (const p of snap.people) {
      const grp = String((p && p.grp) || ""), name = String((p && p.name) || "");
      if (!grp || !name || grp.length > 40 || name.length > 20 || name.includes("\uFFFD")) continue;
      if (!hasP.get(month, grp, name)) { insP.run(month, grp, name, String(p.bh || ""), String(p.banzu || ""), String(p.gongcheng || ""), String(p.gangwei || "")); people++; }
      for (const [d, code] of Object.entries((p && p.days) || {})) {
        const dn = Number(d);
        if (!(dn >= 1 && dn <= nd) || code == null || code === "" || hasD.get(month, grp, name, dn)) continue;
        insD.run(month, grp, name, dn, String(code)); cells++;
      }
    }
    const hasR = db.prepare("SELECT 1 FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ?");   // 主键：(月份, 队伍, 姓名, 几号)
    const insR = db.prepare("INSERT OR IGNORE INTO kaoqin_review (month, grp, name, d, kind, src, suggest, note, crop, box, page, state, batch_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const r of snap.review || []) {
      const grp = String((r && r.grp) || ""), name = String((r && r.name) || ""), dn = Number(r && r.d);
      if (!grp || !name || !(dn >= 0 && dn <= nd) || hasR.get(month, grp, name, dn)) continue;
      insR.run(month, grp, name, dn, r.kind || "cell", String(r.src || ""), typeof r.suggest === "string" ? r.suggest : JSON.stringify(r.suggest || []), String(r.note || ""), String(r.crop || ""), String(r.box || ""), String(r.page || ""), r.state || "pending", null, Date.now()); review++;
    }
    for (const e of snap.enr || []) {
      if (!e || !e.name) continue;
      if (e.had) db.prepare("UPDATE kaoqin_enroll SET state = ?, grp = ?, note = ?, updated_at = ? WHERE month = ? AND name = ?").run(e.state, e.grp, e.note, Date.now(), month, e.name);
      else db.prepare("DELETE FROM kaoqin_enroll WHERE month = ? AND name = ? AND state = 'off' AND note = '用户删除，不再自动录入'").run(month, e.name);
    }
    kqLsDel(kqDelDataKey(month, id));
    kqLsSet(kqDelMetaKey(month), JSON.stringify({ list: kqDelList(month).filter((x) => x.id !== id) }));
    return { people, cells, review };
  });
  return Object.assign({ ok: true }, out);
}

/* ---------- 考勤月表：文件里出现的班组整组替换 ----------
   页面导入 Excel（/api/kaoqin/import）和 AI 导入（/api/import/kaoqin）在这里汇合：解析脚本只负责把表读出来，
   代码规范化、同名区分和各项提醒都是下面这一份，两条导入路径对同一份表得到同样的结果。 ---------- */
function impKaoqinGrpRows(month, grp) {
  return {
    people: db.prepare("SELECT name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? ORDER BY name").all(month, grp),
    days: db.prepare("SELECT name, d, code FROM kaoqin_days WHERE month = ? AND grp = ? ORDER BY name, d").all(month, grp),
    review: db.prepare(`SELECT ${KQRV_COLS} FROM kaoqin_review WHERE month = ? AND grp = ? ORDER BY name, d`).all(month, grp),
  };
}

function impKaoqinClear(month, grp) {
  db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ?").run(month, grp);
  db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ?").run(month, grp);
  db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ?").run(month, grp);
}

/* 原样写入一组人员与考勤格。撤销时也走这里，所以值不做任何加工：库里有 NULL 就写回 NULL，不做 NULL ↔ "" 的转换。
   review 是这个班组的存疑记录（见下面「考勤识别存疑」）：导入时是这次带进来的，撤销时是导入前的那一份（保留原来的 state） */
function impKaoqinWrite(month, grp, people, days, review, batchId) {
  const insP = db.prepare("INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insD = db.prepare("INSERT INTO kaoqin_days (month, grp, name, d, code) VALUES (?, ?, ?, ?, ?)");
  for (const p of people) insP.run(month, grp, p.name, p.bh, p.banzu, p.gongcheng, p.gangwei);
  for (const r of days) insD.run(month, grp, r.name, Number(r.d), r.code);
  if (review && review.length) {
    const insR = db.prepare("INSERT INTO kaoqin_review (month, grp, name, d, kind, src, suggest, note, crop, box, page, state, batch_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const r of review) insR.run(month, grp, r.name, Number(r.d), r.kind || "cell", r.src || "", typeof r.suggest === "string" ? r.suggest : JSON.stringify(r.suggest || []), r.note || "", r.crop || "", r.box || "", r.page || "", r.state || "pending", r.batch_id == null ? (batchId || null) : r.batch_id, r.created_at || Date.now());
  }
}

/* 该月的指纹：人数 / 考勤格数 / 两个表的最大 rowid。只用来发现「预览之后又有增删」；格内修改由提交结果与预览的汇总比对兜底 */
function impKaoqinBase(month) {
  try {
    const p = db.prepare("SELECT count(*) AS n, coalesce(max(rowid), 0) AS r FROM kaoqin_people WHERE month = ?").get(month);
    const d = db.prepare("SELECT count(*) AS n, coalesce(max(rowid), 0) AS r FROM kaoqin_days WHERE month = ?").get(month);
    return `p${p.n}d${d.n}:${p.r}:${d.r}`;
  } catch (e) {
    const n = db.prepare("SELECT (SELECT count(*) FROM kaoqin_people WHERE month = ?) AS p, (SELECT count(*) FROM kaoqin_days WHERE month = ?) AS d").get(month, month);
    return `p${n.p}d${n.d}`;
  }
}

function impTrimDiff(diff, max) {
  if (diff.length <= max) return diff;
  return diff.slice(0, max).concat([{ f: "…", label: "另有 " + (diff.length - max) + " 处", from: "", to: "" }]);
}

/* ============ 考勤导入的共用加工（页面导入 Excel 与 AI 导入都走这里） ============ */

/* 考勤代码的规范写法，与页面录入时的 normCode 同一口径：去首尾空格、全角转半角、转大写、半角问号记成「？」；
   再把公认的错写（YI、Y.3 …）归到正字上，页面才认得。不认识的代码不在这里改写：表是用户核对过的，原样保存，只在导入时提醒 */
function kqNormCode(v) {
  let s = String(v == null ? "" : v).trim().replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).toUpperCase();
  if (s === "?") s = "？";
  return KAOQIN_CODE_ALIAS[s] || s;
}

/* 「方晨(B)」→ { base: "方晨", sfx: "B" }；没有括号后缀时 base 就是原名 */
function kqSplitName(name) {
  const m = /^(.*)\(([^()]*)\)$/.exec(name);
  return m && m[1] ? { base: m[1], sfx: m[2] } : { base: name, sfx: "" };
}

/* 人员信息留空的入库时存 NULL（页面导入一直这样存，两条导入路径保持一致）。撤销走 impKaoqinWrite 原样写回，不经过这里 */
const kqInfoRow = (p) => ({ name: p.name, bh: p.bh || null, banzu: p.banzu || null, gongcheng: p.gongcheng || null, gangwei: p.gangwei || null });

/* 库里这个班组在这个月的人，只取认人用得到的几项 */
function kqRoster(month, grp) {
  return db.prepare("SELECT name, bh, banzu FROM kaoqin_people WHERE month = ? AND grp = ? ORDER BY name").all(month, grp)
    .map((s) => Object.assign(kqSplitName(s.name), { name: s.name, bh: String(s.bh == null ? "" : s.bh).trim(), banzu: String(s.banzu == null ? "" : s.banzu).trim() }));
}

/* 认人：people 里的每个人对应 roster（库里这个班组现有的人）里的哪一个。名字对不上的不算（不是同一个人）。
   同名的几个按 ① 编号 ② 班组 ③ 名字恰好对得上 的顺序来认；都不对时，没带后缀的名字按原顺序依次对应库里剩下的同名的人
   （和第一次导入时的排法一致；同名的只有一位时就是对上那一位）。自己写了带后缀的名字（方晨(C)）却谁也对不上的，当作新的人，不并到别人名下。
   返回「人 → 库里的名字」，没认出来的不在里面。 */
function kqAssignNames(roster, people) {
  const own = new Map();
  const groups = new Map();
  for (const p of people) {
    const base = kqSplitName(p.name).base;
    if (!groups.has(base)) groups.set(base, { persons: [], cand: roster.filter((s) => s.base === base) });
    groups.get(base).persons.push(p);
  }
  for (const { persons, cand } of groups.values()) {
    // 原名排最前（对应「排在前面的保留原名」），带后缀的按名字排
    cand.sort((a, b) => (a.sfx ? 1 : 0) - (b.sfx ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const free = new Set(cand.map((s) => s.name));
    const by = [(p, s) => p.bh && s.bh === p.bh, (p, s) => p.banzu && s.banzu === p.banzu, (p, s) => s.name === p.name, (p) => !kqSplitName(p.name).sfx];
    for (const ok of by) {
      for (const p of persons) {
        if (own.has(p)) continue;
        const s = cand.find((c) => free.has(c.name) && ok(p, c));
        if (s) { free.delete(s.name); own.set(p, s.name); }
      }
    }
  }
  return own;
}

/* 同一个班组里有同名的人（外包名单里常见：A 班、B 班各有一个「方晨」）。库里的主键是「月份 + 班组 + 姓名」，
   同名的两个人必须分开存：排在前面的那位保留原名，后面的写成「方晨(B)」。
   已经导入过的月份不只看顺序：先按编号、再按班组对回库里原来那个人（kqAssignNames），名单顺序变了也不会把两个人的考勤调换。
   就地把各人的 name 换成入库用的名字，返回提醒。 */
function kqResolveNames(month, grp, people) {
  const own = kqAssignNames(kqRoster(month, grp), people);
  const warnings = [];
  const groups = new Map();
  for (const p of people) {
    const base = kqSplitName(p.name).base;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(p);
  }
  for (const [base, group] of groups) {
    const used = new Set(group.filter((p) => own.has(p)).map((p) => own.get(p)));
    for (const p of group) {
      const before = p.name;
      if (own.has(p)) p.name = own.get(p);
      else {
        // 库里没有的人：用自己的名字；已被同名的人占用时用「姓名(班组)」区分开
        let name = before, k = 2;
        while (used.has(name)) { name = base + "(" + (p.banzu ? p.banzu + (k > 2 ? k : "") : k) + ")"; k++; }
        used.add(name);
        p.name = name;
      }
      if (p.name !== before) warnings.push(kqSplitName(before).sfx ? `${grp}：${before} 在库里记作 ${p.name}，已按库里的名字写入` : `${grp}: 重名 ${before} 已区分为 ${p.name}`);
    }
  }
  return warnings;
}

/* 一组人员入库前的加工，返回提醒：
   ① 考勤代码归到规范写法（y1 → Y1、Y.3 → Y3、全角 → 半角）；不认识的代码原样保存，只提醒——表是用户核对过的，不替用户改
   ② 姓名按历史考勤校准（kqCalImportNames：写法只差一个字的自动改，拿不准的留给人）
   ③ 同名的人区分开（kqResolveNames）
   ④ Excel 自带的「在岗天数」和按代码实算的对不上时提醒（岗效报表优先用 Excel 的数，两者不一致得让人知道）
   ctx = { kqIdx }（kqNameIndex() 的结果，调用方在事务外读好带进来）和 allBases（这次导入里所有的名字）；没有 ctx 时跳过 ② */
function kqPrepareTeam(month, grp, people, ctx) {
  const warnings = [];
  for (const p of people) {
    for (const [d, raw] of Object.entries(p.days)) {
      const c = kqNormCode(raw);
      if (c !== raw) p.days[d] = c;
      if (!kqCodeKnown(c)) warnings.push(`${grp}/${p.name} ${d}日: 代码[${raw}]系统不认识，已原样保存，请核对它的含义`);
    }
  }
  warnings.push(...kqCalImportNames(month, grp, people, ctx || { kqIdx: null }));
  warnings.push(...kqResolveNames(month, grp, people));
  for (const p of people) {
    if (p.xl_days === undefined || p.xl_days === "" || p.xl_days == null) continue;
    const xl = Number(p.xl_days);
    if (!Number.isFinite(xl)) continue;
    const calc = Object.values(p.days).reduce((a, c) => a + kqCodeDay(c), 0);
    if (Math.abs(calc - xl) > 0.51) warnings.push(`${grp}/${p.name}: Excel出勤${xl}天 vs 系统计算${calc}天`);
  }
  return warnings;
}

/* days 的键是几号（"1"~"31"）；写成这个月的日期（2026-12-01、12-01）也认。不是这个月的日子返回 null */
function kqDayOfKey(dk, month) {
  const s = String(dk).trim();
  const md = /^(\d{2})-(\d{1,2})$/.exec(s);
  if (md) return md[1] === month.slice(5) ? Number(md[2]) : null;
  const full = /^(\d{4})-(\d{2})-(\d{1,2})$/.exec(s);
  if (full) return full[1] + "-" + full[2] === month ? Number(full[3]) : null;
  return Number.isInteger(Number(s)) ? Number(s) : null;
}

function impPlanKaoqin(data, ctx, opt) {
  const errors = [], warnings = [], changes = [];
  const summary = { addPeople: 0, removePeople: 0, infoUpd: 0, addCells: 0, updCells: 0, removeCells: 0, sameCells: 0, review: 0, nameReview: 0, newTeams: 0 };
  // mode：不写 = 按班组整组替换（原来的做法）；merge = 增量合并（只写带来的，见 impPlanKaoqinMerge）
  const mode = String((opt && opt.mode) || "").trim();
  if (mode && mode !== "replace" && mode !== "merge") return { errors: ["mode 只能写 merge（增量合并）或 replace（按班组整组替换，不写就是它）"], warnings, changes, summary };
  const merge = mode === "merge";
  const month = String((data && data.month) || "").trim();
  if (!/^\d{4}-\d{2}$/.test(month)) return { errors: ["month 必须是 YYYY-MM"], warnings, changes, summary };
  if (!Array.isArray(data.teams) || !data.teams.length) return { errors: ["teams 必须是非空数组"], warnings, changes, summary };
  if (data.review !== undefined) errors.push("识别存疑要写在每个人里面（teams[].people[].review，键是几号），不要放在 data.review 下面；写法见接口文档 7.1");
  const nd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
  const nctx = Object.assign({}, ctx || {}, { allBases: new Set() });   // 姓名校准用：历史考勤的姓名索引 + 这次导入里所有的名字
  const teams = [], seenGrp = new Set();
  data.teams.forEach((t, ti) => {
    const grp = String((t && typeof t === "object" && t.grp) || "").trim();
    if (!grp || grp.length > 40) { errors.push("第 " + (ti + 1) + " 个班组：班组名 grp 不能为空且不超过 40 字"); return; }
    if (seenGrp.has(grp)) { errors.push("班组「" + grp + "」在文件里出现了不止一次，请合并成一条"); return; }
    seenGrp.add(grp);
    if (!Array.isArray(t.people)) { errors.push(grp + "：people 必须是数组"); return; }
    const people = [];
    t.people.forEach((p, pi) => {
      const pw = grp + " 第 " + (pi + 1) + " 人";
      const name = String((p && typeof p === "object" && p.name) || "").trim();
      if (!name || name.length > 20) { errors.push(pw + "：姓名不能为空且不超过 20 字"); return; }
      if (name.includes("\uFFFD")) { errors.push(pw + "：姓名不是有效的文字（乱码），请按原表重新填写"); return; }
      const days = {};
      const src = (p && p.days && typeof p.days === "object" && !Array.isArray(p.days)) ? p.days : {};
      for (const [dk, code] of Object.entries(src)) {
        const c = String(code == null ? "" : code).trim();
        if (c === "") continue;
        const d = kqDayOfKey(dk, month);
        if (d === null || d < 1 || d > nd) { errors.push(pw + "：" + dk + " 不是 " + month + " 里的日子（写成几号，如 \"3\"）"); continue; }
        if (c.length > 8) { errors.push(pw + "：" + d + " 日的代码过长"); continue; }
        if (c.includes("\uFFFD")) { errors.push(pw + "：" + d + " 日的代码不是有效的文字（乱码），请按原表重新填写"); continue; }
        days[d] = c;
      }
      // 增量合并里要改掉系统里已有内容的格子：在人身上写 force: [几号]（必须同时在这一天的 days 里带了新值）
      let force = null;
      if (merge && p && p.force !== undefined && p.force !== null) {
        const list = Array.isArray(p.force) ? p.force : [p.force];
        for (const fk of list) {
          const fd = kqDayOfKey(fk, month);
          if (fd === null || !(String(fd) in days)) errors.push(pw + "：force 里的 " + fk + " 不在 days 里（force 指定要覆盖的格子，要和 days 里的新值一起写）");
          else (force || (force = new Set())).add(fd);
        }
      }
      // 识别存疑：格子里的「？」带原图裁片（review）；姓名拿不准（nameReview）。两条的校验是同一份（kqReviewOne）
      const person = { name, bh: String((p && p.bh) || "").trim(), banzu: String((p && p.banzu) || "").trim(), gongcheng: String((p && p.gongcheng) || "").trim(), gangwei: String((p && p.gangwei) || "").trim(), days };
      if (p && p.review !== undefined && p.review !== null) {
        if (typeof p.review !== "object" || Array.isArray(p.review)) errors.push(pw + "：review 必须是对象，键是几号");
        else {
          const review = {};
          for (const [dk, r] of Object.entries(p.review)) {
            const d = kqDayOfKey(dk, month);
            if (d === null || d < 1 || d > nd) { errors.push(pw + "：review 的键 " + dk + " 不是 " + month + " 里的日子（写成几号，如 \"3\"）"); continue; }
            const one = kqReviewOne(r, pw + " " + d + " 日的 review", 8);
            if (one.err) { errors.push(one.err); continue; }
            if (kqNormCode(days[d]) !== "？") { warnings.push(`${grp}/${name} ${d}日：带了 review，但格子里写的是「${days[d] || "空"}」——存疑的格子要写「？」，这一条没有收`); continue; }
            review[d] = one;
          }
          if (Object.keys(review).length) person.review = review;
        }
      }
      if (p && p.nameReview !== undefined && p.nameReview !== null) {
        const one = kqReviewOne(p.nameReview, pw + " 的 nameReview", 20);
        if (one.err) errors.push(one.err);
        else person.nameDoubt = { src: "ai", suggest: one.suggest, note: one.note, crop: one.crop, box: one.box, page: one.page };
      }
      nctx.allBases.add(kqSplitName(name).base);
      if (force) person.forceSet = force;
      people.push(person);
    });
    teams.push({ grp, people });
  });
  if (teams.reduce((a, t) => a + t.people.length, 0) > IMP_MAX_ROWS) errors.push("一次最多导入 " + IMP_MAX_ROWS + " 人，请分批");
  const nRv = teams.reduce((a, t) => a + t.people.reduce((b, p) => b + Object.keys(p.review || {}).length + (p.nameDoubt ? 1 : 0), 0), 0);
  if (nRv > KQRV_ITEMS_MAX) errors.push("一次最多带 " + KQRV_ITEMS_MAX + " 处识别存疑（本次 " + nRv + " 处），请分批");
  if (errors.length) return { errors, warnings, changes, summary };
  if (merge) errors.push(...kqMergeRenamed(month, teams, warnings));   // 增量合并：人这个月改过的名字先对上，再做下面的姓名校准
  if (errors.length) return { errors, warnings, changes, summary };
  // 代码规范化、姓名按历史考勤校准、同名的人区分开，都在这里（以前是直接报「姓名重复」拒掉整份文件；实际名单里 A 班、B 班各有一个同名的人很常见）
  for (const t of teams) {
    warnings.push(...kqPrepareTeam(month, t.grp, t.people, nctx));
    const dup = t.people.map((p) => p.name).filter((n, i, a) => a.indexOf(n) !== i);
    if (dup.length) errors.push(t.grp + "：同名的人区分之后仍有重名（" + [...new Set(dup)].join("、") + "），请检查名单");
  }
  if (errors.length) return { errors, warnings, changes, summary };
  if (merge) return impPlanKaoqinMerge(month, teams, nctx, warnings);
  const cur = new Map();
  for (const p of db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(month)) {
    if (!cur.has(p.grp)) cur.set(p.grp, new Map());
    cur.get(p.grp).set(p.name, { info: p, days: new Map(), rv: {} });
  }
  for (const r of db.prepare("SELECT grp, name, d, code FROM kaoqin_days WHERE month = ?").all(month)) {
    const g = cur.get(r.grp);
    if (g && g.has(r.name)) g.get(r.name).days.set(Number(r.d), r.code);
  }
  for (const r of db.prepare("SELECT grp, name, d, kind FROM kaoqin_review WHERE month = ?").all(month)) {
    const g = cur.get(r.grp);
    if (g && g.has(r.name)) g.get(r.name).rv[Number(r.d)] = r.kind;
  }
  for (const grp of cur.keys()) if (!teams.some((t) => t.grp === grp)) warnings.push(grp + "：不在本次文件里，保持原样（只替换文件里出现的班组）");
  for (const t of teams) {
    const g = cur.get(t.grp) || new Map();
    for (const [name, rec] of g) {
      if (t.people.some((p) => p.name === name)) continue;
      summary.removePeople++;
      summary.removeCells += rec.days.size;
      changes.push({ op: "remove", label: t.grp + " " + name, diff: [{ f: "person", label: "人员", from: "在册（" + rec.days.size + " 天记录）", to: "移除" }] });
    }
    for (const p of t.people) {
      const rec = g.get(p.name);
      const n = Object.keys(p.days).length;
      // 存疑的摘要：格子存疑几处、姓名存疑（谁标的）、姓名自动校准（原写法 → 改成）
      const rvN = Object.keys(p.review || {}).length;
      const rvDiff = (old) => {
        const d = [];
        const oldCell = Object.values(old).filter((k) => k === "cell").length;
        if (rvN !== oldCell) d.push({ f: "review", label: "识别存疑（？+ 原图）", from: oldCell + " 处", to: rvN + " 处" });
        const nd0 = p.nameDoubt ? (p.nameDoubt.src === "ai" ? "AI 标记存疑" : "系统发现：和历史考勤里的名字只差一个字") : "";
        if (nd0 !== (old[0] === "name" ? "存疑" : "")) d.push({ f: "nameReview", label: "姓名存疑", from: old[0] === "name" ? "存疑" : "", to: nd0 });
        if (p.nameCal) d.push({ f: "name", label: "姓名自动校准", from: p.nameCal.raw, to: p.nameCal.to });
        return d;
      };
      summary.review += rvN;
      if (p.nameDoubt) summary.nameReview++;
      if (!rec) {
        summary.addPeople++;
        summary.addCells += n;
        changes.push({ op: "add", label: t.grp + " " + p.name, diff: [{ f: "person", label: "人员", from: "", to: "新增（" + n + " 天）" }].concat(rvDiff({})) });
        continue;
      }
      const diff = [];
      for (const f of Object.keys(KAOQIN_INFO_LABEL)) {
        if (String(rec.info[f] || "") !== p[f]) diff.push({ f, label: KAOQIN_INFO_LABEL[f], from: rec.info[f] || "", to: p[f] });
      }
      summary.infoUpd += diff.length;
      for (const [d, c] of Object.entries(p.days)) {
        const old = rec.days.get(Number(d));
        if (old === undefined) { summary.addCells++; diff.push({ f: d + "日", label: d + " 日", from: "", to: c }); }
        else if (old !== c) { summary.updCells++; diff.push({ f: d + "日", label: d + " 日", from: old, to: c }); }
        else summary.sameCells++;
      }
      for (const [d, c] of rec.days) {
        if (!(String(d) in p.days)) { summary.removeCells++; diff.push({ f: d + "日", label: d + " 日", from: c, to: "(清空)" }); }
      }
      diff.push(...rvDiff(rec.rv));
      if (diff.length) changes.push({ op: "upd", label: t.grp + " " + p.name, diff: impTrimDiff(diff, 12) });
    }
  }
  // 队伍名以前没出现过的提醒（用户 2026-12-08：队伍基本固定、队伍名以历史为准；12 月就被写入 AI 并成了「坛丰钢压出A组」这种一个名字）。
  // 只提醒不拦：真有新队伍时照常写入，预览里看得见
  summary.newTeams = kqNewTeamWarn(warnings, ctx && ctx.kqTeams, teams);
  return { errors, warnings, changes, summary, month, teams };
}

/* 队伍名以前没出现过的提醒（用户 2026-12-08：队伍基本固定、队伍名以历史为准；12 月就被写入 AI 并成了「坛丰钢压出A组」这种一个名字）。
   before = kqTeamsBefore(month)（更早的月份里最近的那个有数据的月份和它的队伍名），没有更早的月份时不提醒。只提醒不拦：真有新队伍时照常写入。返回新队伍名的个数 */
function kqNewTeamWarn(warnings, before, teams) {
  if (!(before && before.teams && before.teams.length)) return 0;
  const fresh = teams.map((t) => t.grp).filter((g) => !before.teams.includes(g));
  if (fresh.length) warnings.push(`队伍名在更早的考勤里没出现过：${fresh.join("、")}。${before.month} 的队伍是：${before.teams.slice(0, 12).join("、")}。队伍名请照历史考勤里已有的写法；队伍、班组、工程、岗位分开写，不要把队伍、工程、班组合成一个名字（写法见接口文档 7.1）`);
  return fresh.length;
}

/* 姓名自动校准过的记进校准日志（同一次导入反复预览 / 提交、同一班组重导时不重复记） */
function kqCalLogAutoName(month, grp, p) {
  if (!p.nameCal) return;
  if (db.prepare("SELECT 1 FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND grp = ? AND raw = ? AND result = ? AND how = 'auto'").get(month, grp, p.nameCal.raw, p.name)) return;
  kqCalLog({ month, kind: "name", grp, name: p.name, raw: p.nameCal.raw, suggest: [kqSplitName(p.nameCal.to).base], result: p.name, how: "auto", by: "system" });
}

/* ============ 考勤月表：增量合并（请求里 mode: "merge"）============
   整组替换要求每次都带整份名单：写入 AI 只想补几天考勤时，得先在自己那边把整份名单拼齐，漏一个人就被移除、漏一天就被清空
   （2026-12-08 写入 AI 的反馈：每次补录都要构造完整快照、再用 dryRun 反推系统状态，当天差点因为对齐方向用反误清 4 格）。
   增量合并只写文件里带来的，没提到的人、没提到的日子一律不动：
     · 空格才填。系统里已经有内容的格子（包括「？」）默认不动，列在返回的 skipped 里
     · 要改已有的格子：在这个人身上写 force: [几号]，days 里带上新值。人在考勤页上校准过的格子（对着原图定的、维持「？」的）
       即使写了 force 也不动，整批不收——人的结论比识别结果可靠
     · 已有人员的 编号 / 班组 / 工程 / 岗位 以系统里的为准，空着的才补上
     · 不移除人、不清没带的日子；文件里没有的队伍不动
     · 撤销按格子恢复（impUndoKaoqinMerge），不是整组回滚：导入之后同一个队伍里别人改过的格子不受影响
   先读一遍当月名单再整理数据：GET /api/import/kaoqin/state?month=（impKaoqinState），命令行工具 kaoqin-state */

/* 增量合并：这个月人在考勤页上改过的名字（姓名存疑卡上「改成别的名字」或「是已有的某个人」），AI 还按旧写法写进来时对到改过的名字上——
   不然会多出一行、原来那一行的考勤反而没补上。只对「这个队伍里按旧写法找不到人、按改过的名字找得到」的生效；
   对上以后 AI 自己标的姓名存疑不再带（人已经定了）。文件里另有一个人正好叫改过的名字时报错（会是两个人并到一个名字上）。返回错误清单 */
function kqMergeRenamed(month, teams, warnings) {
  const errors = [];
  const renamed = new Map();
  for (const l of db.prepare("SELECT grp, raw, result FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND how IN ('suggest', 'manual') AND result <> raw ORDER BY id").all(month)) renamed.set(l.grp + "\u0001" + l.raw, l.result);
  if (!renamed.size) return errors;
  for (const t of teams) {
    const names = new Set(db.prepare("SELECT name FROM kaoqin_people WHERE month = ? AND grp = ?").all(month, t.grp).map((r) => r.name));
    if (!names.size) continue;
    for (const p of t.people) {
      if (names.has(p.name)) continue;
      const to = renamed.get(t.grp + "\u0001" + p.name);
      if (!to || !names.has(to)) continue;
      if (t.people.some((q) => q !== p && q.name === to)) { errors.push(`${t.grp}：「${p.name}」这个月已经被改名为「${to}」，文件里又另有一个「${to}」：这是两个人还是写重了？请核对名单`); continue; }
      warnings.push(`姓名按人改过的写法对上：${t.grp}「${p.name}」这个月已经被改名为「${to}」，按「${to}」写入`);
      p.name = to;
      delete p.nameDoubt;
    }
  }
  return errors;
}

function impPlanKaoqinMerge(month, teams, ctx, warnings) {
  const errors = [], changes = [], skipped = [], persons = [];
  const summary = { mode: "merge", addPeople: 0, removePeople: 0, infoUpd: 0, addCells: 0, updCells: 0, removeCells: 0, sameCells: 0, skipCells: 0, review: 0, nameReview: 0, newTeams: 0 };
  const cur = new Map();
  for (const p of db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(month)) {
    if (!cur.has(p.grp)) cur.set(p.grp, new Map());
    cur.get(p.grp).set(p.name, { info: p, days: new Map(), rv: new Map() });     // rv：这一格存疑记录的状态（姓名存疑记在 0 上）
  }
  for (const r of db.prepare("SELECT grp, name, d, code FROM kaoqin_days WHERE month = ?").all(month)) {
    const g = cur.get(r.grp);
    if (g && g.has(r.name)) g.get(r.name).days.set(Number(r.d), r.code);
  }
  for (const r of db.prepare("SELECT grp, name, d, kind, state FROM kaoqin_review WHERE month = ?").all(month)) {
    const g = cur.get(r.grp);
    if (g && g.has(r.name)) g.get(r.name).rv.set(r.kind === "name" ? 0 : Number(r.d), r.state);
  }
  const over = [];        // 这次要改掉的已有内容：预览基线带上它，提交时这些格子还是预览时的值才写得进去
  const nameDoubtText = (p) => (p.nameDoubt.src === "ai" ? "AI 标记存疑" : "系统发现：和历史考勤里的名字只差一个字");
  const humanSet = (st) => st === "done" || st === "keep-done" || st === "keep";   // 人在考勤页上对这一格下过结论
  for (const t of teams) {
    const g = cur.get(t.grp) || new Map();
    for (const p of t.people) {
      const rec = g.get(p.name), label = t.grp + " " + p.name;
      if (!rec) {
        const n = Object.keys(p.days).length, nRv = Object.keys(p.review || {}).length;
        const diff = [{ f: "person", label: "人员", from: "", to: "新增（" + n + " 天）" }];
        if (nRv) diff.push({ f: "review", label: "识别存疑（？+ 原图）", from: "0 处", to: nRv + " 处" });
        if (p.nameDoubt) diff.push({ f: "nameReview", label: "姓名存疑", from: "", to: nameDoubtText(p) });
        if (p.nameCal) diff.push({ f: "name", label: "姓名自动校准", from: p.nameCal.raw, to: p.nameCal.to });
        summary.addPeople++; summary.addCells += n; summary.review += nRv; if (p.nameDoubt) summary.nameReview++;
        persons.push({ grp: t.grp, name: p.name, isNew: true, info: kqInfoRow(p), days: p.days, rvKeys: kqReviewRowsOf([p]).map((r) => [Number(r.d), r.kind]) });
        changes.push({ op: "add", label, diff });
        continue;
      }
      const cells = [], infoFill = {}, rvAdd = [], rvDel = [], diff = [];
      for (const f of Object.keys(KAOQIN_INFO_LABEL)) {
        if (String(rec.info[f] == null ? "" : rec.info[f]).trim() || !p[f]) continue;
        infoFill[f] = { to: p[f], was: rec.info[f] == null ? null : String(rec.info[f]) };
        summary.infoUpd++;
        diff.push({ f, label: KAOQIN_INFO_LABEL[f], from: "", to: p[f] });
      }
      for (const [dk, c] of Object.entries(p.days)) {
        const d = Number(dk), old = rec.days.get(d), st = rec.rv.get(d);
        const r1 = kqNormCode(c) === "？" ? (p.review || {})[dk] : null;       // 解析时只收格子是「？」的 review
        if (old !== undefined && old === c) {
          if (!r1 || st !== undefined) { summary.sameCells++; continue; }      // 值一样：不动（带了原图、系统里这一格还没有存疑记录的，把记录补上）
          rvAdd.push({ d, kind: "cell" });
          summary.review++;
          diff.push({ f: "review", label: d + " 日识别存疑（？+ 原图）", from: "", to: "补上原图" });
          continue;
        }
        const upd = old !== undefined;
        if (upd && !(p.forceSet && p.forceSet.has(d))) {                       // 系统里已有内容、没写 force：不动
          summary.skipCells++;
          skipped.push({ grp: t.grp, name: p.name, d, have: old, got: c, why: humanSet(st) ? "calibrated" : "" });
          continue;
        }
        if (upd && humanSet(st)) {
          errors.push(`${t.grp}/${p.name} ${d}日：这一格是人在考勤页上校准过的（现在是「${old}」），增量合并不改动它；确实要改请在考勤页上改`);
          continue;
        }
        cells.push({ d, before: upd ? old : null, after: c });
        over.push([t.grp, p.name, d, upd ? old : "", st || ""].join("|"));
        diff.push({ f: d + "日", label: d + " 日", from: upd ? old : "", to: c });
        if (upd) summary.updCells++; else summary.addCells++;
        if (st !== undefined) rvDel.push({ d, kind: "cell" });                 // 只可能是 AI 自己标的待校准记录（人下过结论的上面已经拦下）
        if (r1) { rvAdd.push({ d, kind: "cell" }); summary.review++; }
      }
      const nameRvAdd = Boolean(p.nameDoubt) && !rec.rv.has(0);               // 已有姓名存疑记录的（不管校准过没有）保持原来的
      if (nameRvAdd) { summary.nameReview++; diff.push({ f: "nameReview", label: "姓名存疑", from: "", to: nameDoubtText(p) }); }
      if (cells.length || Object.keys(infoFill).length || rvAdd.length || rvDel.length || nameRvAdd) {
        persons.push({ grp: t.grp, name: p.name, isNew: false, infoFill, cells, rvAdd, rvDel, nameRvAdd });
        changes.push({ op: "upd", label, diff: impTrimDiff(diff, 12) });
      }
    }
  }
  summary.newTeams = kqNewTeamWarn(warnings, ctx && ctx.kqTeams, teams);
  if (summary.skipCells) warnings.unshift(`增量合并：${summary.skipCells} 格系统里已经有内容，没有动（逐格列在 skipped 里）；确实要改的在这个人身上写 force，见接口文档 7.1`);
  const base = impKaoqinBase(month) + (over.length ? ":" + sha256hex(JSON.stringify(over)).slice(0, 16) : "");
  return { errors, warnings, changes, summary, month, teams, merge: true, persons, skipped, base };
}

/* 增量合并的写入（调用方已开启事务）：按计划逐格写，不整组重写。被替换掉的存疑记录先原样存进计划（撤销时写回） */
function impApplyKaoqinMerge(plan) {
  const month = plan.month;
  const by = new Map();
  for (const t of plan.teams) for (const p of t.people) by.set(t.grp + "\u0001" + p.name, p);
  const getInfo = db.prepare("SELECT bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
  const setInfo = db.prepare("UPDATE kaoqin_people SET bh = ?, banzu = ?, gongcheng = ?, gangwei = ? WHERE month = ? AND grp = ? AND name = ?");
  const setCode = db.prepare("INSERT INTO kaoqin_days (month, grp, name, d, code) VALUES (?, ?, ?, ?, ?) ON CONFLICT (month, grp, name, d) DO UPDATE SET code = EXCLUDED.code");
  const getRv = db.prepare("SELECT month, grp, name, d, kind, src, suggest, note, crop, box, page, state, batch_id, created_at FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = ?");
  const delRv = db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = ?");
  let nPeople = 0, nDays = 0;
  for (const t of plan.persons) {
    const p = by.get(t.grp + "\u0001" + t.name);
    if (t.isNew) {
      const days = Object.entries(t.days).map(([d, c]) => ({ name: t.name, d: Number(d), code: c }));
      impKaoqinWrite(month, t.grp, [t.info], days, kqReviewRowsOf([p]), null);
      kqCalLogAutoName(month, t.grp, p);
      nPeople++; nDays += days.length;
      continue;
    }
    if (Object.keys(t.infoFill).length) {
      const info = getInfo.get(month, t.grp, t.name), row = {};
      for (const f of Object.keys(KAOQIN_INFO_LABEL)) row[f] = t.infoFill[f] ? t.infoFill[f].to : info[f];
      setInfo.run(row.bh, row.banzu, row.gongcheng, row.gangwei, month, t.grp, t.name);
    }
    for (const c of t.cells) { setCode.run(month, t.grp, t.name, c.d, c.after); nDays++; }
    t.rvDelFull = t.rvDel.map((r) => getRv.get(month, t.grp, t.name, r.d, r.kind)).filter(Boolean);
    for (const r of t.rvDel) delRv.run(month, t.grp, t.name, r.d, r.kind);
    impKaoqinWrite(month, t.grp, [], [], kqReviewRowsOf([p]).filter((r) => t.rvAdd.some((x) => x.d === Number(r.d) && x.kind === r.kind) || (t.nameRvAdd && r.kind === "name")), null);
    kqCalLogAutoName(month, t.grp, p);
    nPeople++;
  }
  // 注意：这里是直接走 SQLite，没有 exec() 里那层 now() 改写，时间用参数传
  db.prepare("INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (?, ?, ?, ?, 1, 0, 0)")
    .run(Math.floor(Date.now() / 1000), "ai-kaoqin-merge:" + month, nPeople, nDays);
}

/* 增量合并的批次记上批次号（只记这次新写的存疑记录；撤销时据此判断记录还是不是这批写进去的那一条） */
function impStampKaoqinMerge(plan, id) {
  const st = db.prepare("UPDATE kaoqin_review SET batch_id = ? WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = ? AND state = 'pending' AND batch_id IS NULL");
  for (const t of plan.persons) {
    if (t.isNew) { for (const [d, kind] of t.rvKeys || []) st.run(id, plan.month, t.grp, t.name, Number(d), kind); continue; }
    for (const r of t.rvAdd || []) st.run(id, plan.month, t.grp, t.name, r.d, r.kind);
    if (t.nameRvAdd) st.run(id, plan.month, t.grp, t.name, 0, "name");
  }
}

/* 撤销增量合并的批次：按格子恢复，不是整组回滚——导入之后同一个队伍里别人改过的格子不受影响。
   这一格现在仍是这批写入的值才恢复；人已经对它下过结论（存疑记录不再是待校准）的算冲突、不动。
   新增的人要人、每一格、每一处存疑都还是这批写进去的样子才整行去掉 */
function impUndoKaoqinMerge(stored) {
  let undone = 0, conflicts = 0;
  const month = stored.month;
  const flat = (v) => String(v == null ? "" : v).trim();
  const getCode = db.prepare("SELECT code FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const setCode = db.prepare("INSERT INTO kaoqin_days (month, grp, name, d, code) VALUES (?, ?, ?, ?, ?) ON CONFLICT (month, grp, name, d) DO UPDATE SET code = EXCLUDED.code");
  const delCode = db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ? AND d = ?");
  const getRvSt = db.prepare("SELECT state FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = ?");
  const delRv = db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = ?");
  for (const t of stored.persons || []) {
    if (t.isNew) {
      const info = db.prepare("SELECT bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(month, t.grp, t.name);
      const days = db.prepare("SELECT d, code FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").all(month, t.grp, t.name);
      const rvs = db.prepare("SELECT d, kind, state FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ?").all(month, t.grp, t.name);
      const keys = t.rvKeys || [];
      const same = info && Object.keys(KAOQIN_INFO_LABEL).every((f) => flat(info[f]) === flat(t.info[f]))
        && days.length === Object.keys(t.days).length && days.every((r) => t.days[String(r.d)] === r.code)
        && rvs.length === keys.length && rvs.every((r) => r.state === "pending" && keys.some((k) => Number(k[0]) === Number(r.d) && k[1] === r.kind));
      if (!same) { conflicts++; continue; }
      impKaoqinClearPerson(month, t.grp, t.name);
      undone += 1 + days.length;
      continue;
    }
    const rvLeft = (t.rvAdd || []).slice();
    for (const c of t.cells || []) {
      const cur = getCode.get(month, t.grp, t.name, c.d);
      if (!cur || cur.code !== c.after) { conflicts++; continue; }
      const addI = rvLeft.findIndex((r) => r.kind === "cell" && Number(r.d) === c.d);
      const oldRow = (t.rvDelFull || []).find((r) => r.kind === "cell" && Number(r.d) === c.d);
      const rvNow = getRvSt.get(month, t.grp, t.name, c.d, "cell");
      if (addI >= 0 && (!rvNow || rvNow.state !== "pending")) { conflicts++; continue; }   // 人对这一处下过结论（维持「？」）
      if (oldRow && rvNow) { conflicts++; continue; }                                      // 这一格后来又有了新的存疑记录
      if (c.before == null) delCode.run(month, t.grp, t.name, c.d); else setCode.run(month, t.grp, t.name, c.d, c.before);
      undone++;
      if (addI >= 0) { delRv.run(month, t.grp, t.name, c.d, "cell"); rvLeft.splice(addI, 1); }
      if (oldRow) impKaoqinWrite(month, t.grp, [], [], [oldRow], null);
    }
    for (const r of rvLeft) {     // 值没变、只补了存疑记录的格子：记录还是这批写进去的待校准就去掉
      const rvNow = getRvSt.get(month, t.grp, t.name, r.d, r.kind);
      if (rvNow && rvNow.state === "pending") { delRv.run(month, t.grp, t.name, r.d, r.kind); undone++; }
      else conflicts++;
    }
    if (t.nameRvAdd) {
      const rvNow = getRvSt.get(month, t.grp, t.name, 0, "name");
      if (rvNow && rvNow.state === "pending") { delRv.run(month, t.grp, t.name, 0, "name"); undone++; }
      else conflicts++;
    }
    for (const [f, v] of Object.entries(t.infoFill || {})) {
      const info = db.prepare(`SELECT ${f} AS v FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?`).get(month, t.grp, t.name);
      if (info && flat(info.v) === flat(v.to)) { db.prepare(`UPDATE kaoqin_people SET ${f} = ? WHERE month = ? AND grp = ? AND name = ?`).run(v.was, month, t.grp, t.name); undone++; }
      else conflicts++;
    }
  }
  return { undone, conflicts };
}

/* 去掉这个月的某一个人（人、考勤格、存疑记录） */
function impKaoqinClearPerson(month, grp, name) {
  db.prepare("DELETE FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
  db.prepare("DELETE FROM kaoqin_days WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
  db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ?").run(month, grp, name);
}

/* 写入 AI 读当月名单用（GET /api/import/kaoqin/state?month=）：名单、每个人的考勤格、存疑记录的状态。
   teams 的写法和导入文件的 data 一样（grp / name / bh / banzu / gongcheng / gangwei / days），读出来改一改就能当导入文件的 data；
   不带原图（原图是 AI 自己带进来的）。rv = 这个人哪几格带存疑记录、现在是什么状态（pending 待校准 / done 人校准过 /
   keep 人维持「？」/ keep-done 维持过之后又被改写），nameRv = 姓名存疑的状态 */
function impKaoqinState(month) {
  const people = db.prepare("SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(month);
  const byKey = new Map(), teams = [], teamIx = new Map();
  for (const p of people) {
    const k = p.grp + "\u0001" + p.name;
    const o = { name: p.name, bh: p.bh, banzu: p.banzu, gongcheng: p.gongcheng, gangwei: p.gangwei, days: {} };
    byKey.set(k, o);
    if (!teamIx.has(p.grp)) { teamIx.set(p.grp, teams.length); teams.push({ grp: p.grp, people: [] }); }
    teams[teamIx.get(p.grp)].people.push(o);
  }
  const counts = { people: people.length, cells: 0, pendingCells: 0, pendingNames: 0 };
  const pending = [];
  for (const r of db.prepare("SELECT grp, name, d, code FROM kaoqin_days WHERE month = ? ORDER BY grp, name, d").all(month)) {
    const o = byKey.get(r.grp + "\u0001" + r.name);
    if (o) o.days[String(r.d)] = r.code;
    counts.cells++;
  }
  for (const r of db.prepare("SELECT grp, name, d, kind, state, suggest FROM kaoqin_review WHERE month = ? ORDER BY grp, name, d").all(month)) {
    const o = byKey.get(r.grp + "\u0001" + r.name);
    if (!o) continue;
    if (r.kind === "name") o.nameRv = r.state; else (o.rv || (o.rv = {}))[String(r.d)] = r.state;
    if (r.state !== "pending") continue;
    if (r.kind === "name") counts.pendingNames++; else counts.pendingCells++;
    pending.push({ grp: r.grp, name: r.name, d: r.kind === "name" ? 0 : Number(r.d), kind: r.kind, suggest: JSON.parse(r.suggest || "[]") });
  }
  return { ok: true, month, generatedAt: Date.now(), teams, counts, pending, leaves: kqLeavesOf(month).map((l) => ({ grp: l.grp, name: l.name, leaveDate: l.leaveDate, reason: l.reason, source: l.source })), daysInMonth: new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate() };
}

/* ================= 半制品报废与脱节（badge）=================
   页面「今日填报」的一行 = 某天某班的一台机（或组长 / 值班长这样的汇总行）：操作工、副手、产量、实际报废、报废原因、实际脱节
   都存在 badge_v3.recs 里，键是「日期|模板行号」。导入按「日期 + 班次 + 机台」找到模板行再合并字段，调用方不用知道行号。
     recs     填报记录：报废、产量、人员按机台逐行写；实际脱节按小时填，写入时 ×60 换算成页面记的分钟
     tuanjie  脱节记录（钉钉班组报）：每一类是整道工序一个班次的合计小时数。页面的填法是换算成分后写在这一类的每台机上
              （胎面 B201 / B202 / B203 三行是同一个数），组长行、值班长行再写本组合计——页面计算时组长行的手填合计
              优先于按抽查机台自动汇总，所以只改机台不改组长行的话，页面上看到的还是旧合计
   产量另有一份：页面填完产量会把这个班次的记录同步给产量报表用的 prod_stat_v1（页面函数 syncProdShift），导入在服务端
   按同一口径补做这一步，并随批次一起撤销。 */
const BD_PROD_KEY = "prod_stat_v1";
/* 接口里的班次 → 页面里的班次 */
const BD_SH = { 早班: "早", 夜班: "夜" };
/* 组长行的写法 → 模板里组长行的制品名 */
const BD_LEADERS = { 压出组长: "压出", 带束组长: "带束", 帘布组长: "帘布", 钢丝圈组长: "钢丝圈" };
/* 脱节记录的六类：字段名 → 写到哪些机台（按制品名）。钢丝圈不落机台，只写组长行 */
const BD_TJ_CATS = [["胎面", "胎面"], ["胎侧", "胎侧"], ["内衬", "内衬"], ["帘布", "帘布"], ["带束", "带束"], ["钢丝圈", ""]];
/* 不参与班组报脱节分摊的机台：零度（C105）、剥胶虽属带束工序，但车间的填法里带束脱节
   只落在 C101～C104 四台裁断机上（2026-11 整月台账里这两行从没填过脱节值）。
   从前光靠 /^[A-Z]\d{3}$/ 正则就能把它们挡在外面（中文名），零度改名 C105 后必须显式排除；
   「零度」保留是给过渡期——云端模板要等有人打开报废页才会改名 */
const BD_TJ_SKIP = new Set(["C105", "零度", "剥胶"]);
/* 每位组长管哪几类脱节：压出组长 = 胎面 + 胎侧 + 内衬，带束组长 = 带束，帘布组长 = 帘布，钢丝圈组长 = 钢丝圈 */
const BD_TJ_GROUPS = [["压出组长", ["胎面", "胎侧", "内衬"]], ["带束组长", ["带束"]], ["帘布组长", ["帘布"]], ["钢丝圈组长", ["钢丝圈"]]];
/* 产量报表用的机台号：页面模板已把 包布1#~7#、零度 改名为 BH1~BH7、C105（与产量报表一致，走 || 兜底直接命中）；
   旧键保留给过渡期——部署后云端模板要等有人打开报废页才会改名，这期间导入仍要能把旧名换算成产量报表的机台号 */
const BD_QTY_MID = { "包布1#": "BH1", "包布2#": "BH2", "包布3#": "BH3", "包布4#": "BH4", "包布5#": "BH5", "包布6#": "BH6", "包布7#": "BH7", 零度: "C105", A1: "CB45" };
/* 废料称重登记表里的「合计名」：几台机一起称的报废，页面上没有这一行。
   2026-12-06 与生产确认：合计数由系统平均分到各机台——页面上现在就是这么手工分的（11 月中旬起包布 7 台每天 3×7 / 4×7 / 5×7），
   组长行留空才会按本组机台自动相加；记到组长行手填的合计上，会把组长合计定死（手填的数不再跟机台变）。
   - 三复合：平均分给这一班的全部 4 台（D201～D204）
   - 包布：平均分给这一班里开动的机台（BH1～BH7；白班的包布1# 常常不开），怎么算「开动」见 bdLumpSplit */
const BD_LUMPS = [
  { key: "三复合", names: ["全钢机台", "三复合全机台", "三复合机台"], mids: ["D201", "D202", "D203", "D204"], running: false },
  { key: "包布", names: ["包布机全机台", "包布机台", "包布全机台"], mids: ["BH1", "BH2", "BH3", "BH4", "BH5", "BH6", "BH7"], running: true },
];
function bdLumpOf(input) {
  const s = bdNormName(input);
  return BD_LUMPS.find((l) => l.names.includes(s)) || null;
}
/* 接口字段在记录里的名字（实际脱节在页面里记作 d）和预览里的叫法 */
const BD_DIFF_LABEL = { o: "操作工", a1: "副手1", a2: "副手2", a3: "副手3", q: "产量", s: "实际报废 kg", r: "报废原因", tj: "实际脱节 分" };
const bdRecKey = (f) => (f === "tj" ? "d" : f);
const bdEmpty = (v) => v === undefined || v === null || v === "";
const bdRound2 = (v) => Math.round(v * 100) / 100;
const bdNum = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return isNaN(n) ? null : n; };   // 与页面 num() 相同
const bdToday = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
/* 「日期|班次」的先后：按日期，同一天早班在夜班前面（与机台模板的顺序一致） */
const bdTouchedOrder = (dk) => dk.slice(0, 10) + (dk.endsWith("|夜") ? "1" : "0");
const bdLabel = (date, sh) => Number(date.slice(5, 7)) + "月" + Number(date.slice(8, 10)) + "日 " + (sh === "早" ? "早班" : "夜班");

/* 机台模板以页面文件里内置的台账为准（页面每次打开都用它把指标对齐回去），所以行号跟页面一致。
   云端还没有这份数据时（新部署、还没人打开过页面），就从页面文件里取出内置台账来建第一份 */
let bdSnapCache = { mtime: 0, snap: null };
function bdPageSnapshot() {
  const file = path.join(__dirname, PAGE["/badge"][0]);
  const mtime = fs.statSync(file).mtimeMs;
  if (bdSnapCache.snap && bdSnapCache.mtime === mtime) return bdSnapCache.snap;
  const m = /^const SNAPSHOT = (\{.*\});[ \t\r]*$/m.exec(fs.readFileSync(file, "utf8"));
  let snap = null;
  try { snap = m ? JSON.parse(m[1]) : null; } catch (e) { snap = null; }
  if (!snap || !Array.isArray(snap.tpl) || !snap.tpl.length) throw impErr(500, "无法从页面文件里读取机台模板，已中止，未做任何修改");
  bdSnapCache = { mtime, snap };
  return snap;
}

/* 云端还没有这份数据时建的第一份：机台、参数、人员、原因取页面内置台账，记录从空开始。
   seedMerged / __fix1104 是页面的两个一次性迁移标记：新数据不需要补 11 月的内置台账，也不需要做 11 月 4 日那次日期修复 */
function bdSeedDoc() {
  const snap = bdPageSnapshot();
  return { v: 1, month: bdToday().slice(0, 7), params: snap.params, people: snap.people || [], reasons: snap.reasons || [], tpl: snap.tpl, recs: {}, seedMerged: 1, __fix1104: 1 };
}

function bdLoadState(mod) {
  const read = (key) => {
    const r = db.prepare("SELECT value, updated_at FROM ls_store WHERE key = ?").get(key);
    return { raw: r && r.value != null ? String(r.value) : "", ts: r ? (Number(r.updated_at) || 0) : 0 };
  };
  const b = read(mod.key), p = read(BD_PROD_KEY);
  // 基线由两份数据的更新时间合成：预览之后任何一份变过，写入都会被拒绝
  const state = { raw: b.raw, ts: b.ts + ":" + p.ts, doc: null, prod: null };
  if (b.raw) {
    try { state.doc = JSON.parse(b.raw); } catch (e) { state.doc = null; }
    if (!state.doc || typeof state.doc !== "object" || Array.isArray(state.doc)) throw impErr(500, "云端这份数据不是合法的整包 JSON，已中止，未做任何修改");
  }
  if (p.raw) {
    try { state.prod = JSON.parse(p.raw); } catch (e) { state.prod = null; }
    if (!state.prod || typeof state.prod !== "object" || Array.isArray(state.prod)) throw impErr(500, "产量报表的数据不是合法的整包 JSON，已中止，未做任何修改");
  }
  return state;
}

/* 机台名的写法：认机台号（B201、BH1），也认「帘布C202」「钢丝压延B101」这样的「名称 + 机台号」，
   还认旧写法和出勤名单的变体写法（包布1#、零度、三复合201、B201胎面…，见 bdResolve 里的统一机台号匹配） */
function bdNormName(s) {
  return String(s == null ? "" : s).trim().replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/°/g, "度").replace(/\s+/g, "").toUpperCase();
}

/* 在某个班次的机台模板里找到这一行，返回 { i, t, leader }（leader 是「压出组长」这样的写法，机台行为空串）。
   找不到时把原因记进 errors 并返回 null */
function bdResolve(tpl, sh, input, where, errors) {
  const s = bdNormName(input), shown = String(input == null ? "" : input).trim();
  if (BD_LEADERS[s] || s === "值班长") {
    const pt = BD_LEADERS[s];
    const i = tpl.findIndex((t) => t.sh === sh && t.rt === (pt ? "组长" : "值班长") && (!pt || t.pt === pt));
    if (i < 0) { errors.push(where + "：机台模板的" + (sh === "夜" ? "夜班" : "早班") + "里没有「" + s + "」这一行"); return null; }
    return { i, t: tpl[i], leader: s };
  }
  if (s === "组长") { errors.push(where + "：组长有四位，请写明是哪一位：压出组长 / 带束组长 / 帘布组长 / 钢丝圈组长"); return null; }
  const rows = tpl.map((t, i) => ({ t, i })).filter((x) => x.t.sh === sh && x.t.rt === "机台");
  const noHash = (x) => x.replace(/#/g, "");
  /* 统一机台号：云端模板和输入都可能是旧写法（包布1#、零度、三复合201、B201胎面…），
     两边都归一化成同一个字母机台号（BH1、C105、D201、B201）再比，新旧写法互相都认得。
     注意这里用 base 规则：不含出勤名单特有的 B303→B300、C601→A1 别名——废料称重登记表里的 B303 就是垫胶本身 */
  const s2 = normKqMachineBase("", s);
  const midOf = (x) => normKqMachineBase("", bdNormName(x.t.mid));
  const hit =
    rows.find((x) => bdNormName(x.t.mid) === s) ||                                                        // B201、BH1
    rows.find((x) => midOf(x) === s2) ||                                                                  // 旧写法 / 变体写法 → 统一机台号
    rows.find((x) => noHash(bdNormName(x.t.mid)) === noHash(s)) ||                                       // 包布1
    rows.find((x) => bdNormName(x.t.pt) + bdNormName(x.t.mid) === s) ||                                  // 帘布C202、钢丝压延B101
    rows.find((x) => bdNormName(x.t.pj) + bdNormName(x.t.pt) + bdNormName(x.t.mid) === s);               // 压出胎面B201
  if (hit) return { i: hit.i, t: hit.t, leader: "" };
  // 前面带了没料到的名称时（压出B201），按结尾的机台号认；只写制品名时，只有一台机的制品（薄通、垫胶、剥胶、成型退回、45度包布）可以直接认
  const code = /([A-Z]\d{3})$/.exec(s);
  const byCode = code ? rows.filter((x) => bdNormName(x.t.mid) === code[1]) : [];
  if (byCode.length === 1) return { i: byCode[0].i, t: byCode[0].t, leader: "" };
  const byPt = rows.filter((x) => bdNormName(x.t.pt) === s);
  if (byPt.length === 1) return { i: byPt[0].i, t: byPt[0].t, leader: "" };
  if (byPt.length > 1) { errors.push(where + "：「" + shown + "」是 " + byPt.length + " 台机（" + byPt.map((x) => x.t.mid).join("、") + "）的统称，请写具体机台号"); return null; }
  const lump = bdLumpOf(s);
  if (lump) { errors.push(where + "：「" + shown + "」是几台机一起称的合计数，只能作为填报记录的一行、实际报废填合计数（" + lump.mids.join("、") + " 由系统自动平均分）"); return null; }
  errors.push(where + "：这个班次的机台里没有「" + shown + "」，请按接口文档机台表里的机台号填写");
  return null;
}

/* 把这次的字段合并进一行记录（没写的字段保持原样），返回 { before, after, same }。
   after 为 null 表示合并后这一行空了，应当删掉；清空的数字页面记作 null，清空的文字记作 "" */
function bdMergeRec(recs, k, set, t) {
  const before = recs[k] && typeof recs[k] === "object" ? recs[k] : null;
  const rec = Object.assign({}, before || {});
  for (const [f, v] of Object.entries(set)) {
    // 报废原因：与页面一致，等于这台机的默认原因时不落记录（页面按机台默认原因显示）
    if (f === "r") { if (v === "" || v === (t.r || "")) delete rec.r; else rec.r = v; continue; }
    rec[bdRecKey(f)] = v === "" ? (f === "q" || f === "s" || f === "tj" ? null : "") : v;
  }
  if (!Object.keys(rec).some((x) => !bdEmpty(rec[x]))) return { before, after: null, same: false };
  return { before, after: rec, same: !!before && impSameRow(before, rec) };
}

/* 一行记录改动前后的差异。报废原因页面不存等于机台默认值的值，这里按页面的显示效果来比
   （还没有记录的新行，页面上显示的也是这台机的默认原因——否则只补了姓名的新行会多列一条「报废原因 → 默认原因」） */
function bdRecDiff(before, after, t) {
  const out = [];
  const rVal = (rec) => (bdEmpty(rec ? rec.r : "") ? (t.r || "") : rec.r);
  for (const [f, label] of Object.entries(BD_DIFF_LABEL)) {
    const k = bdRecKey(f);
    const from = f === "r" ? rVal(before) : before ? before[k] : undefined;
    const to = f === "r" ? rVal(after) : after ? after[k] : undefined;
    if (impValEq(from, to)) continue;
    out.push({ f, label, from: impShow(from), to: impShow(to) });
  }
  return out;
}

/* 这一行按出勤名单该补哪几格姓名：只补空着的（名单里有、这一格里还没有）；没有要补的返回 null。
   导入自动补人员（impPlanBadge）和报废页打开时自动补（bdAutoRosterFill）都从这里算 */
function bdRosterSet(p, cur) {
  const set = {};
  [["o", p.o], ["a1", p.a[0]], ["a2", p.a[1]], ["a3", p.a[2]]].forEach(([f, v]) => {
    const s = String(v == null ? "" : v).trim();
    if (s && !String(cur && cur[f] != null ? cur[f] : "").trim()) set[f] = s;
  });
  return Object.keys(set).length ? set : null;
}

/* 写一格：合并字段，并记下改动前后的样子（撤销按它逐格恢复）。diffOf 给出这一格的差异清单 */
function bdPut(w, c, k, name, set, diffOf) {
  const t = w.doc.tpl[Number(k.split("|")[1])];
  const m = bdMergeRec(w.doc.recs, k, set, t);
  const diff = m.same ? [] : diffOf(m.before, m.after);
  if (m.same || (!m.after && !diff.length)) { w.summary.same++; return; }   // 删掉一行本来就空着的记录，页面上看不出变化，不算改动
  if (m.after) w.doc.recs[k] = m.after; else delete w.doc.recs[k];
  w.changes.push({ c, op: m.before ? "upd" : "add", k, before: m.before, after: m.after, label: w.label + " " + name, diff });
  if (m.before) w.summary.upd++; else w.summary.add++;
  if (t.rt === "机台" || t.rt === "组长") w.touched.add(w.date + "|" + t.sh);
}

/* 把几个字段并进一行的现有记录（本次导入前面的步骤已经写过这一行时，接着它的结果写）。
   这一行已经有改动时并进它的最后一条：预览里一行看全，撤销链条保持连贯（每一条的「改后」仍是下一条的「改前」——
   只改第一条的话，同一台机分成两行写时撤销会把这一行误判成「后来被改过」）。
   set 里的报废原因按页面的规矩：等于这台机的默认原因时不落记录。返回这一行有没有变化 */
function bdAmend(w, c, k, set, label) {
  const t = w.doc.tpl[Number(k.split("|")[1])];
  const m = bdMergeRec(w.doc.recs, k, set, t);
  if (m.same) return false;
  let last = null;
  for (let j = w.changes.length - 1; j >= 0; j--) if (w.changes[j].k === k) { last = w.changes[j]; break; }
  const add = bdRecDiff(last ? last.after : m.before, m.after, t);   // 只算这一次新添的差异：已有的那条保留它自己的叫法（比如「胎面脱节 分」）
  if (!add.length) return false;   // 页面上看不出变化（比如删掉一行本来就空着的记录）
  if (m.after) w.doc.recs[k] = m.after; else delete w.doc.recs[k];
  if (last) { last.diff = last.diff.concat(add); last.after = m.after; }
  else {
    w.changes.push({ c, op: m.before ? "upd" : "add", k, before: m.before, after: m.after, label, diff: add });
    if (m.before) w.summary.upd++; else w.summary.add++;
  }
  if (t.rt === "机台" || t.rt === "组长") w.touched.add(k.slice(0, 10) + "|" + t.sh);
  return true;
}

/* 合计行 → 平均分到各机台的实际报废（BD_LUMPS）。
   - 写法是「替换」不是「相加」：这几台机这一班的报废就以合计数为准，同一份重复导入不会越加越多；
     判断为没开的机台上原有的报废数清掉（不清合计会对不上）。
     登记表是按机台分开称的那天，就照常按机台报、不要再报合计（同一班既报单机又报合计的，拦下来让 AI 来问）
   - 分给谁：三复合 = 这一班的全部 4 台；包布 = 这一班里开动的机台，按顺序取第一个判断得出的：
       ① 这一组里有产量 → 有产量的算开动（线上数据里开动的机台都有产量，没开的机台产量是空的；出勤名单只能当参考——
          11-28 白班包布4# 名单上有主手，实际没开）；
       ② 产量还没导入 → 出勤名单里有它的人、或者页面上这一行已经有姓名 / 报废 / 脱节的算开动；
       ③ 都没有 → 按全部机台分并提醒。
     ①②③ 都是按导入当时的数据分的；产量或名单到了以后把同样的数据再导一次，会按新情况重新分
   - 除不尽时余数放在最后一台。组长行不动：留空就是按本组机台自动相加 */
function bdLumpSplit(w, L, env, errors, warnings) {
  const { date, sh, row, where, label, no } = L, def = L.lump;
  const extra = ["o", "a1", "a2", "a3", "q", "tj"].filter((f) => f in row);
  if (extra.length) { errors.push(where + "：「" + row.m + "」是几台机一起称的合计数，只能填实际报废 s（可带报废原因 r），不能填 " + extra.map((f) => BD_DIFF_LABEL[f] + "（" + f + "）").join("、")); return; }
  if (!("s" in row) || bdEmpty(row.s)) { errors.push(where + "：「" + row.m + "」是几台机一起称的合计数，实际报废 s 要填合计数"); return; }
  const want = new Set(def.mids);
  const rows = w.tpl.map((t, i) => ({ t, i, mid: normKqMachineBase("", t.mid) })).filter((x) => x.t.sh === sh && x.t.rt === "机台" && want.has(x.mid));
  if (!rows.length) { errors.push(where + "：机台模板的" + row.sh + "里没有「" + def.key + "」这一组机台（" + def.mids.join("、") + "），合计数没有地方可分"); return; }
  const gk = date + "|" + sh + "|" + def.key;
  const prev = env.seen.get(gk);
  if (prev) { errors.push(where + "：与第 " + prev.no + " 行是同一班同一组的合计数（" + label + " " + def.key + "），请核对后只保留一行"); return; }
  env.seen.set(gk, { no, set: {} });
  const clash = rows.filter((x) => env.ownScrap.has(date + "|" + x.i));
  if (clash.length) {
    errors.push(where + "：同一班的「" + def.key + "」既按单机报了实际报废（" + clash.map((x) => x.t.mid).join("、") + "），又报了合计数「" + row.m + "」，只能选一种——登记表是分开称的就按机台报，不要再报合计");
    return;
  }
  let targets = rows, how = "全部 " + rows.length + " 台", byQ = false, blind = false;
  if (def.running) {
    const recOf = (x) => w.doc.recs[date + "|" + x.i] || {};
    const withQ = rows.filter((x) => (bdNum(recOf(x).q) || 0) > 0);
    const kqShift = sh === "早" ? "白班" : "夜班";
    const onRoster = new Set((((env.roster || {}).records) || []).filter((r) => r.d === date && r.s === kqShift && r.m).map((r) => r.m));
    const on = rows.filter((x) => onRoster.has(x.mid) || [recOf(x).o, recOf(x).a1, recOf(x).a2, recOf(x).a3].some((v) => String(v == null ? "" : v).trim()) || !bdEmpty(recOf(x).s) || !bdEmpty(recOf(x).d));
    if (withQ.length) { targets = withQ; how = "开动的 " + withQ.length + " 台"; byQ = true; }
    else if (on.length) { targets = on; how = "开动的 " + on.length + " 台"; }
    else blind = true;
  }
  const n = targets.length, total = bdRound2(bdNum(row.s));
  const share = Math.floor(total / n * 100 + 1e-9) / 100;
  let used = 0, lastV = share;
  targets.forEach((x, j) => {
    const v = j === n - 1 ? bdRound2(total - used) : share;
    if (j === n - 1) lastV = v;
    used = bdRound2(used + v);
    const set = { s: v };
    if ("r" in row) set.r = row.r;
    bdAmend(w, "recs", date + "|" + x.i, set, label + " " + x.t.mid);
  });
  // 没参与分摊的机台上原有的报废数清掉（只在「有产量」时会有这种机台：②③ 里有机台上已经有报废数的都算开动）
  const cleared = [];
  rows.forEach((x) => {
    if (targets.includes(x)) return;
    const cur = w.doc.recs[date + "|" + x.i];
    if (cur && !bdEmpty(cur.s) && bdAmend(w, "recs", date + "|" + x.i, { s: "" }, label + " " + x.t.mid)) cleared.push(x.t.mid + " " + impShow(cur.s) + " kg");
  });
  warnings.push("合计分摊：「" + row.m + "」" + total + " kg（" + label + "）已平均分到" + how + "（" + targets.map((x) => x.t.mid).join("、") + "），每台 " + share + " kg"
    + (lastV !== share ? "，最后一台 " + lastV + " kg" : "")
    + (byQ ? "（按这一班的产量判断哪些机台开着）" : "")
    + (def.running && !byQ && !blind ? "（这一班还没有产量，按出勤名单和页面上已有的姓名判断哪些机台开着；产量到了以后把同样的数据再导一次，会按产量重新分）" : "")
    + "。组长行不用填，留空就是按本组机台自动相加"
    + (cleared.length ? "。" + cleared.join("、") + "：这一班没有产量、判断为没开，没有参与分摊，原来的报废数已清掉（这几台机的报废以这一行的合计数为准）" : "")
    + (blind ? "。提醒：这一班还没有产量、出勤名单里也没有「" + def.key + "」的人，没能判断哪些机台开着，所以按全部分；产量或出勤名单到了以后，把同样的数据再导一次会按开动的机台重新分" : ""));
}

/* 与页面 syncProdShift 同一口径：用填报记录重建「这一天这一班」由报废表产生的产量记录（备注以 badge 开头的那几行）。
   产量报表里手工录的行不动；手工行的日期 / 班次 / 机台 / 姓名都对得上时，只更新它的产量。每一处增删改都记进 ops */
function bdProdSync(prodDoc, doc, date, sh, ops) {
  const psh = sh === "夜" ? "夜班" : "白班";
  const recs = Array.isArray(prodDoc.recs) ? prodDoc.recs : [];
  const mine = (r) => r && r.d === date && r.sh === psh && r.note && r.note.indexOf("badge") === 0;
  const old = recs.filter(mine);
  const keep = recs.filter((r) => !mine(r));
  const slotOfMid = new Map();      // 产量报表里的机台号 → 填报记录的格子，撤销时产量行跟着它所属的那一格走
  const rebuilt = [];
  doc.tpl.forEach((t, i) => {
    // 云端模板可能还是旧写法（包布1# / 零度：页面一打开才会就地改名并推上去）：先换算成产量报表的机台号再筛，
    // 否则这几台机的产量行会被当成「没有再重建出来」而移除（2026-12-06 在旧模板的数据副本上实测：导入一次移除 7 行）
    const mid = BD_QTY_MID[t.mid] || t.mid;
    if (t.sh !== sh || t.rt !== "机台" || !/^(B\d{3}|C\d{3}|D\d{3}|BH\d|CB45)$/.test(mid)) return;
    const src = date + "|" + i;
    slotOfMid.set(mid, src);
    const r = doc.recs[src] || {};
    const q = bdNum(r.q);
    if (q == null || q <= 0) return;
    const x = { mid, p: String(r.o || "").trim(), q };
    const j = keep.findIndex((s) => s && s.d === date && s.sh === psh && s.m === x.mid && s.p === x.p);
    if (j >= 0) {
      if (impValEq(keep[j].q, x.q)) return;
      const row = Object.assign({}, keep[j], { q: x.q });
      ops.push({ op: "upd", id: row.id, before: keep[j], after: row, src });
      keep[j] = row;
      return;
    }
    rebuilt.push({ row: { id: "bd" + date.replace(/-/g, "") + psh + x.mid + (x.p || ""), d: date, sh: psh, m: x.mid, p: x.p || x.mid, q: x.q, note: "badge" }, src });
  });
  // 原来由报废表产生的行：没变的沿用原对象，其余记成修改；没有再重建出来的记成移除
  const oldById = new Map(old.map((r) => [r.id, r]));
  const gone = new Set(old);
  const fresh = rebuilt.map(({ row, src }) => {
    const o = oldById.get(row.id);
    if (!o) { ops.push({ op: "add", id: row.id, before: null, after: row, src }); return row; }
    gone.delete(o);
    if (impSameRow(o, row)) return o;
    ops.push({ op: "upd", id: row.id, before: o, after: row, src });
    return row;
  });
  // 移除的行记下「这一班同步完之后」它应在的位置（原来的位置减去排在它前面、同样被移除的行数）：撤销是倒着做的，
  // 按原来的位置倒序插回会跟后面的行交错（2026-12-06 在真实数据副本上实测：一次移除 7 行，撤销后 7 行跟后面的行一行隔一行）
  [...gone].forEach((r, n) => ops.push({ op: "remove", id: r.id, before: r, at: recs.indexOf(r) - n, src: slotOfMid.get(r.m) }));
  // 行的先后：原来就有的行留在原来的位置，只有新重建出来的行排在最后。页面保存时是把这一班的行删掉再追加到末尾，
  // 导入这边如果也挪位置，撤销就没法回到导入前的样子（内容一样、行序不同）
  const freshById = new Map(fresh.map((r) => [r.id, r])), placed = new Set(), out = [];
  let j = 0;
  recs.forEach((r) => {
    if (mine(r)) { const f = freshById.get(r.id); if (f && !placed.has(f)) { placed.add(f); out.push(f); } }
    else out.push(keep[j++]);
  });
  fresh.forEach((r) => { if (!placed.has(r)) out.push(r); });
  prodDoc.recs = out;
  // 组长姓名同步到产量报表的组长表（键 = 日期|班次|工序，组长产量汇总用）
  const leadsBefore = prodDoc.leads && typeof prodDoc.leads === "object" && !Array.isArray(prodDoc.leads) ? prodDoc.leads : {};
  const leads = Object.assign({}, leadsBefore);
  const leadSrc = {};
  doc.tpl.forEach((t, i) => {
    if (t.sh !== sh || t.rt !== "组长") return;
    const g = t.pt || t.pj || "";
    if (!["压出", "帘布", "带束", "钢丝圈"].includes(g)) return;
    const name = String((doc.recs[date + "|" + i] || {}).o || "").trim();
    const k = date + "|" + psh + "|" + g;
    leadSrc[k] = date + "|" + i;
    if (name) leads[k] = name; else delete leads[k];
  });
  for (const k of Object.keys(Object.assign({}, leads, leadsBefore))) {
    if (!k.startsWith(date + "|" + psh + "|")) continue;
    if (!impValEq(leadsBefore[k], leads[k])) ops.push({ op: "lead", k, before: leadsBefore[k], after: leads[k], src: leadSrc[k] });
  }
  prodDoc.leads = leads;
}

/* 预览计划：只读当前数据，算出将要发生什么 */
function impPlanBadge(mod, data, state, opt) {
  const errors = [], warnings = [], changes = [];
  const summary = { add: 0, upd: 0, same: 0 };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { errors: ["data 必须是对象：{ 数据集名: [行, …] }"], warnings, changes, summary };
  for (const name of Object.keys(data)) if (!mod.collections[name]) errors.push("未知的数据集「" + name + "」（本模块可导入：" + Object.keys(mod.collections).join(" / ") + "）");
  // 整份数据先复制一层再改：校验没通过时云端的数据原样不动
  const doc = Object.assign({}, state.doc || bdSeedDoc());
  if (!doc.recs || typeof doc.recs !== "object" || Array.isArray(doc.recs)) doc.recs = {};
  doc.recs = Object.assign({}, doc.recs);
  // rosterRefs：这次导入涉及的「日期|班次」（用来决定给哪些班补人员）；rosterOnly：「补人员」数据集点名的
  const w = { doc, tpl: doc.tpl, changes, summary, touched: new Set(), tjFromRecs: new Set(), rosterRefs: new Set(), rosterOnly: new Set(), date: "", label: "" };
  const roster = (opt || {}).roster || null;
  const names = (opt || {}).names || null;   // 姓名解析（kqNameResolver）：导入的姓名按考勤名单自动改正
  const ctx = { specIndex: new Map(), typeKeys: {} };
  const seen = new Map();   // 业务键 → 第一次出现时的行号和字段
  const lumps = [];         // 填报记录里的合计行（包布机全机台、三复合全机台…）：其它行都写完后统一平摊，才能拿这一班的产量判断哪些机台开着
  const ownScrap = new Set();   // 本次导入里按单机报了实际报废的行（「日期|行号」）：同一班同一组又报了合计的要拦下
  // 固定先处理填报记录、再处理脱节记录：两者写了同一台机的实际脱节时，以班组报为准；「补人员」只点名日期班次，放在最后
  for (const name of ["recs", "tuanjie", "roster"]) {
    const rawRows = data[name];
    if (rawRows === undefined) continue;
    const coll = mod.collections[name];
    if (!Array.isArray(rawRows)) { errors.push(coll.label + "：必须是数组"); continue; }
    if (!rawRows.length) { warnings.push(coll.label + "：没有数据，已跳过"); continue; }
    rawRows.forEach((raw, i) => {
      const where = coll.label + " 第 " + (i + 1) + " 行";
      const n = impNormalizeRow(coll, raw, ctx, where);
      if (n.errors.length) { errors.push(...n.errors); return; }
      // 必填字段没写（如脱节记录少了一类）：与其它模块一样报错，不替导入方补 0
      const missing = Object.entries(coll.fields).filter(([f, spec]) => spec.required && impValEq(n.row[f], "") && !n.bad.has(f)).map(([f, spec]) => spec.label + "（" + f + "）");
      if (missing.length) { errors.push(where + "：缺少" + missing.join("、")); return; }
      const sh = BD_SH[n.row.sh], date = n.row.d;
      if (date > bdToday()) { errors.push(where + "：日期（d）还没到（" + date + "），请检查是不是年份或月日写错了"); return; }
      w.date = date;
      w.label = bdLabel(date, sh);
      if (name === "roster") { w.rosterOnly.add(date + "|" + sh); return; }
      if (name === "recs") {
        const lump = bdLumpOf(n.row.m);
        if (lump) { w.rosterRefs.add(date + "|" + sh); lumps.push({ lump, row: n.row, date, sh, where, label: w.label, no: i + 1 }); return; }
        const hit = bdResolve(w.tpl, sh, n.row.m, where, errors);
        if (!hit) return;
        if (hit.t.rt === "机台" || hit.t.rt === "组长") w.rosterRefs.add(date + "|" + sh);
        const extra = ["a1", "a2", "a3", "q", "r"].filter((f) => f in n.row);
        if (hit.leader && extra.length) { errors.push(where + "：「" + hit.leader + "」是汇总行，只能填操作工 o、实际报废 s、实际脱节 tj，不能填 " + extra.map((f) => BD_DIFF_LABEL[f] + "（" + f + "）").join("、")); return; }
        const key = date + "|" + sh + "|" + hit.i;
        const k = date + "|" + hit.i, set = {};
        for (const f of Object.keys(BD_DIFF_LABEL)) if (f in n.row) set[f] = n.row[f];
        // 姓名按考勤名单自动改正：多了符号 / 空格、多打了字的写法改成名单里的（规则见 nmParse，与页面保存时同一条）；两人一格的原样保留
        if (names) for (const f of ["o", "a1", "a2", "a3"]) {
          if (bdEmpty(set[f])) continue;
          const shown = String(set[f]).trim(), pr = names(shown, date), fixed = pr && pr.fix;
          if (fixed && fixed !== shown) {
            warnings.push(where + "：" + BD_DIFF_LABEL[f] + "姓名「" + shown + "」已按考勤名单改成「" + fixed + "」");
            set[f] = fixed;
          }
        }
        // 实际脱节按小时填（AI 抓来的原始单位），写入时 ×60 换算成页面记的分钟：0.65 → 39。只换算本次导入的值，已存的分钟数不动
        if ("tj" in set && !bdEmpty(set.tj)) set.tj = bdRound2(set.tj * 60);
        // 同一台机可以分成几行写（产量一行、报废一行：它们来自不同的原始表）。几行的字段合在一起；同一格填了两个不同的值才算错
        const prev = seen.get(key);
        if (prev) {
          const clash = Object.keys(set).filter((f) => f in prev.set && !bdEmpty(set[f]) && !bdEmpty(prev.set[f]) && !impValEq(prev.set[f], set[f]));
          if (clash.length) {
            errors.push(where + "：与第 " + prev.no + " 行是同一台机（" + w.label + " " + hit.t.mid + "），但" + clash.map((f) => BD_DIFF_LABEL[f] + "不一样（" + impShow(prev.set[f]) + " / " + impShow(set[f]) + "）").join("、") + "，请核对后只保留一个");
            return;
          }
          for (const f of Object.keys(set)) if (!(f in prev.set) || bdEmpty(prev.set[f])) prev.set[f] = set[f];
        } else seen.set(key, { no: i + 1, set });
        if ("tj" in set) w.tjFromRecs.add(k);
        if (!bdEmpty(set.s) && hit.t.rt === "机台") ownScrap.add(k);
        bdPut(w, "recs", k, hit.leader || hit.t.mid, set, (before, after) => bdRecDiff(before, after, hit.t));
        return;
      }
      // 脱节记录：小时 × 60 换成分，写到这一类的每台机，再写各位组长和值班长的合计
      const key = date + "|" + sh;
      if (seen.has(key)) { errors.push(where + "：与本次导入里的另一行是同一天的同一个班（" + w.label + "），请合并成一行"); return; }
      seen.set(key, { no: i + 1, set: {} });
      w.rosterRefs.add(key);
      const min = (h) => bdRound2(h * 60);
      for (const [cat, pt] of BD_TJ_CATS) {
        if (!pt) continue;
        const rows = w.tpl.map((t, i) => ({ t, i })).filter((x) => x.t.sh === sh && x.t.rt === "机台" && x.t.pt === pt && /^[A-Z]\d{3}$/.test(x.t.mid) && !BD_TJ_SKIP.has(x.t.mid));
        if (!rows.length) { errors.push(where + "：机台模板的" + n.row.sh + "里没有「" + cat + "」机台，这一项脱节没有地方可写"); continue; }
        rows.forEach((x) => bdPut(w, "tuanjie", date + "|" + x.i, x.t.mid, { tj: min(n.row[cat]) },
          (before) => [{ f: cat, label: cat + "脱节 分", from: impShow(before ? before.d : undefined), to: impShow(min(n.row[cat])) }]));
      }
      const totals = {};
      for (const [leader, cats] of BD_TJ_GROUPS) {
        totals[leader] = min(cats.reduce((a, c) => a + n.row[c], 0));
        const hit = bdResolve(w.tpl, sh, leader, where, errors);
        if (hit) bdPut(w, "tuanjie", date + "|" + hit.i, leader, { tj: totals[leader] },
          (before) => [{ f: "tj", label: "实际脱节 分（本组合计）", from: impShow(before ? before.d : undefined), to: impShow(totals[leader]) }]);
      }
      const chief = bdResolve(w.tpl, sh, "值班长", where, errors);
      if (chief) {
        const total = bdRound2(Object.values(totals).reduce((a, v) => a + v, 0));
        bdPut(w, "tuanjie", date + "|" + chief.i, "值班长", { tj: total },
          (before) => [{ f: "tj", label: "实际脱节 分（本班合计）", from: impShow(before ? before.d : undefined), to: impShow(total) }]);
      }
    });
  }
  // 合计数平均分到各机台（放在最后：这一班的产量已经写进去了，判断「开动的机台」用得上）
  for (const L of lumps) bdLumpSplit(w, L, { roster, ownScrap, seen }, errors, warnings);
  if (errors.length) return { errors, warnings, changes, summary };
  // 人员：从「每日出勤名单」补上空着的操作工 / 副手 / 组长（规则见 kqRosterPlan，与页面「从出勤名单调取」同一份）。
  // 只填空格：已填的姓名和所有数字都不动。范围 = 这次导入涉及的每一个「日期 + 班次」，外加「补人员」数据集点名的。
  // 随数据自动带的那部分，名单里没有这一天只提醒（数字照常导入）；「补人员」点名要补却补不了，才算校验不通过
  const rosterOff = !!(opt || {}).noRoster;   // 请求里写了 fillRoster: false：这次完全不补人员
  if (rosterOff && w.rosterOnly.size) errors.push("请求里写了 fillRoster: false（不补人员），就不能同时用「补人员」数据集");
  const rosterTargets = rosterOff ? new Set() : new Set([...w.rosterRefs, ...w.rosterOnly]);
  const rosterOrder = [...rosterTargets].sort((a, b) => bdTouchedOrder(a) - bdTouchedOrder(b));
  const rosterMissing = rosterOrder.filter((dk) => !roster || !(roster.dates || []).includes(dk.split("|")[0]));
  for (const dk of rosterMissing) {
    const what = bdLabel(dk.slice(0, 10), dk.endsWith("|夜") ? "夜" : "早");
    const why = roster ? "出勤名单里没有这一天的数据（现有 " + (roster.window ? roster.window.from + " ~ " + roster.window.to : "无数据") + "）" : "出勤名单数据暂时读不到";
    if (w.rosterOnly.has(dk)) errors.push("补人员（出勤名单）" + what + "：" + why + "，人员没有补成。请先导入当天的出勤名单再补");
    else warnings.push(what + "：" + why + "，操作工 / 副手 / 组长没有补上。名单到了以后，有人打开「" + modName("badge") + "」页面时系统会自动补上；也可以在页面上点「从出勤名单调取」，或用「补人员」数据集再导一次");
  }
  if (errors.length) return { errors, warnings, changes, summary };
  const nameCells = { n: 0, shifts: [] };
  for (const dk of rosterOrder) {
    if (rosterMissing.includes(dk)) continue;
    const date = dk.slice(0, 10), sh = dk.endsWith("|夜") ? "夜" : "早";
    const plan = kqRosterPlan(roster, date, sh, w.tpl, w.doc.recs);
    let cells = 0;
    for (const p of plan.rows) {
      const k = date + "|" + p.i;
      const set = bdRosterSet(p, w.doc.recs[k]);
      if (!set) continue;
      // 这一格本次导入已经写过（比如写了脱节）：并进同一条改动——预览里一行看全，撤销也只记一次（见 bdAmend）
      const moved = bdAmend(w, "roster", k, set, bdLabel(date, sh) + " " + (p.kind === "leader" ? p.label.replace("组长 · ", "") + "组长" : w.tpl[p.i].mid));
      if (moved) cells += Object.keys(set).length;
    }
    if (cells) { nameCells.n += cells; nameCells.shifts.push(bdLabel(date, sh) + " " + cells + " 处"); w.touched.add(dk); }
  }
  if (nameCells.n) warnings.push("人员：已从出勤名单补上 " + nameCells.n + " 处空着的姓名（" + nameCells.shifts.join("；") + "）——操作工 ← 主手，副手 ← 供料 / 卷曲 / 卷取 / 副手 / 学徒，组长 ← 同工序组长；已填过的姓名没有动");
  // 产量同步：导入改到了哪些班次（产量、操作工、组长姓名），就按页面的做法重建这些班次的产量记录
  const prodOps = [];
  let prodDoc = null;
  if (w.touched.size) {
    prodDoc = state.prod
      ? Object.assign({}, state.prod, { recs: Array.isArray(state.prod.recs) ? state.prod.recs.slice() : [], leads: Object.assign({}, state.prod.leads || {}) })
      : { v: 1, machines: [], people: [], recs: [], leads: {}, meta: { created: bdToday() } };
    // 按模板里的班次顺序（早班在前）逐个班次同步，产量行的先后与页面上先填早班、再填夜班时一致
    [...w.touched].sort((a, b) => bdTouchedOrder(a) - bdTouchedOrder(b)).forEach((dk) => { const [date, sh] = dk.split("|"); bdProdSync(prodDoc, w.doc, date, sh, prodOps); });
  }
  const nProd = (op) => prodOps.filter((x) => x.op === op).length;
  if (prodOps.length) {
    const nLead = nProd("lead");
    warnings.push("产量报表同步：已按导入后的填报记录更新产量统计用的数据（" + w.touched.size + " 个班次）——新增 " + nProd("add") + " 行、更新 " + nProd("upd") + " 行、移除 " + nProd("remove") + " 行"
      + (nLead ? "，组长姓名 " + nLead + " 处" : "") + "。这部分不在上面的逐行清单里，撤销批次时一起恢复");
  }
  const tjKeys = new Set(changes.filter((ch) => ch.c === "tuanjie").map((ch) => ch.k));
  const both = [...w.tjFromRecs].filter((k) => tjKeys.has(k));
  if (both.length) warnings.push("有 " + both.length + " 台机的实际脱节在「填报记录」和「脱节记录」里都写了，已按「脱节记录」（班组报）写入");
  return { errors, warnings, changes, summary, doc, prodDoc, prodOps, stored: { changes, prod: prodOps } };
}

/* 撤销：填报记录逐格恢复成导入前的样子；产量报表里同步出来的行按当时记下的增删改反过来做 */
function impUndoBadge(mod, stored) {
  let undone = 0, conflicts = 0;
  const state = bdLoadState(mod);
  const slotChanges = Array.isArray(stored) ? stored : (stored && Array.isArray(stored.changes) ? stored.changes : []);
  const prodOps = stored && Array.isArray(stored.prod) ? stored.prod : [];
  if (!state.doc || !state.doc.recs || typeof state.doc.recs !== "object") return { undone, conflicts: conflicts + slotChanges.length + prodOps.length };
  const recs = state.doc.recs;
  const clashed = new Set();   // 导入之后被改过、这次没有恢复的格子
  for (const ch of slotChanges.slice().reverse()) {
    const cur = recs[ch.k] || null;
    if (impSameRow(cur, ch.before)) continue;
    if (!impSameRow(cur, ch.after)) { conflicts++; clashed.add(ch.k); continue; }
    if (ch.before) recs[ch.k] = ch.before; else delete recs[ch.k];
    undone++;
  }
  const hasProd = state.prod && Array.isArray(state.prod.recs);
  if (prodOps.length && !hasProd) conflicts += prodOps.length;
  if (hasProd) {
    const arr = state.prod.recs;
    if (!state.prod.leads || typeof state.prod.leads !== "object" || Array.isArray(state.prod.leads)) state.prod.leads = {};
    for (const op of prodOps.slice().reverse()) {
      // 这一格的填报记录因为后来被改过而没有恢复：由它同步出来的产量行也不动，免得产量报表和填报对不上
      if (op.src && clashed.has(op.src)) { conflicts++; continue; }
      if (op.op === "lead") {
        if (impValEq(state.prod.leads[op.k], op.before)) continue;
        if (!impValEq(state.prod.leads[op.k], op.after)) { conflicts++; continue; }
        if (bdEmpty(op.before)) delete state.prod.leads[op.k]; else state.prod.leads[op.k] = op.before;
        undone++;
        continue;
      }
      const i = arr.findIndex((r) => r && r.id === op.id);
      if (op.op === "add") {
        if (i < 0) continue;
        if (!impSameRow(arr[i], op.after)) { conflicts++; continue; }
        arr.splice(i, 1);
      } else if (op.op === "remove") {
        if (i >= 0) { if (!impSameRow(arr[i], op.before)) conflicts++; continue; }
        arr.splice(Math.min(op.at || 0, arr.length), 0, op.before);
      } else {
        if (i < 0) { conflicts++; continue; }
        if (impSameRow(arr[i], op.before)) continue;
        if (!impSameRow(arr[i], op.after)) { conflicts++; continue; }
        arr[i] = op.before;
      }
      undone++;
    }
  }
  if (undone) {
    const now = Date.now();
    impUpsertLs(mod.key, JSON.stringify(state.doc), now);
    if (prodOps.length && hasProd) impUpsertLs(BD_PROD_KEY, JSON.stringify(state.prod), now);
  }
  return { undone, conflicts };
}

/* ---------- 读 / 写当前数据。提交时整个「读 → 合并 → 写 → 记批次」在一个同步事务里完成，中间不会插进别的请求 ---------- */
function impErr(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return Object.assign(e, extra || {});
}

function impTransaction(fn) {
  db.exec("BEGIN IMMEDIATE");
  let out;
  try { out = fn(); db.exec("COMMIT"); }
  catch (e) { try { db.exec("ROLLBACK"); } catch (e2) {} throw e; }
  return out;
}

function impLoadState(mod) {
  if (mod.kind === "kaoqin") return {};
  if (mod.kind === "badge") return bdLoadState(mod);
  const r = db.prepare("SELECT value, updated_at FROM ls_store WHERE key = ?").get(mod.key);
  const raw = (r && r.value != null) ? String(r.value) : "";
  const state = { raw, ts: r ? (Number(r.updated_at) || 0) : 0, doc: null };
  if (mod.kind === "blob" || mod.kind === "map") {
    if (!raw) state.doc = {};
    else {
      try { state.doc = JSON.parse(raw); } catch (e) { state.doc = null; }
      if (!state.doc || typeof state.doc !== "object" || Array.isArray(state.doc)) throw impErr(500, "云端这份数据不是合法的整包 JSON，已中止，未做任何修改");
    }
  }
  return state;
}

function impUpsertLs(key, value, ts) {
  db.prepare("INSERT INTO ls_store (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at").run(key, value, ts);
}

function impApply(mod, plan, state) {
  if (mod.kind === "kaoqin") {
    if (plan.merge) return impApplyKaoqinMerge(plan);
    plan.snap = {};
    let nPeople = 0, nDays = 0;
    for (const t of plan.teams) {
      const before = impKaoqinGrpRows(plan.month, t.grp);
      impKaoqinClear(plan.month, t.grp);
      const days = [];
      for (const p of t.people) for (const [d, c] of Object.entries(p.days)) days.push({ name: p.name, d: Number(d), code: c });
      impKaoqinWrite(plan.month, t.grp, t.people.map(kqInfoRow), days, kqReviewRowsOf(t.people));
      for (const p of t.people) kqCalLogAutoName(plan.month, t.grp, p);
      nPeople += t.people.length;
      nDays += days.length;
      // 撤销只拿 before 里的存疑记录原样写回；after 只用来比「导入之后又改过没有」，不带裁片（免得批次记录白白存一份图）
      plan.snap[t.grp] = { before, after: (() => { const a = impKaoqinGrpRows(plan.month, t.grp); return { people: a.people, days: a.days }; })() };
    }
    // 注意：这里是直接走 SQLite，没有 exec() 里那层 now() 改写，时间用参数传
    db.prepare("INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (?, ?, ?, ?, 1, 0, 0)")
      .run(Math.floor(Date.now() / 1000), "ai-kaoqin-import:" + plan.month, nPeople, nDays);
    return;
  }
  // 半制品：计划里已经是合并好的整份数据（填报记录 + 产量报表同步的结果），直接接管
  if (mod.kind === "badge") {
    state.doc = plan.doc;
    // 产量报表那份可能原本不存在（新部署）：这次同步出了变化才建
    if (plan.prodOps.length && plan.prodDoc) state.prod = Object.assign({ ts: 0, raw: "" }, state.prod || {}, { doc: plan.prodDoc });
    return;
  }
  if (mod.kind === "replace") {
    for (const ch of plan.changes) state.raw = ch.after;
    return;
  }
  const arrs = new Map();
  for (const ch of plan.changes) {
    if (ch.mk) {
      const [month, person] = ch.mk.split("\u0001");
      if (!state.doc[month] || typeof state.doc[month] !== "object") state.doc[month] = {};
      state.doc[month][person] = ch.after;
      continue;
    }
    const coll = mod.collections[ch.c];
    const a = coll.array;
    if (!arrs.has(a)) arrs.set(a, Array.isArray(state.doc[a]) ? state.doc[a] : (state.doc[a] = []));
    const i = impLocate(arrs.get(a), coll, ch);
    if (i < 0) arrs.get(a).push(ch.after);
    else if (ch.op !== "add") arrs.get(a)[i] = ch.after;
  }
}

/* 在数组里找到某条变更对应的那一行：按键（keyed）的用业务键定位，其余用行标识 */
function impLocate(arr, coll, ch) {
  if (ch.nk) return arr.findIndex((r) => r && impNkOf(coll, r) === ch.nk);
  return impFindRow(arr, coll, ch.id);
}

/* 返回写完之后的指纹，供下一次「预览 → 提交」做基线 */
function impSaveState(mod, state, plan) {
  const now = Date.now();
  if (mod.kind === "kaoqin") return impKaoqinBase(plan.month);
  if (mod.kind === "badge") {
    impUpsertLs(mod.key, JSON.stringify(state.doc), now);
    // 产量报表那份只在确实同步出了变化时才写，免得打开着的产量页面白白刷新一次
    if (plan.prodOps.length && state.prod && state.prod.doc) {
      impUpsertLs(BD_PROD_KEY, JSON.stringify(state.prod.doc), now);
      return now + ":" + now;
    }
    return now + ":" + (state.prod ? state.prod.ts : 0);
  }
  if (mod.kind === "blob" || mod.kind === "map") state.raw = JSON.stringify(state.doc);
  impUpsertLs(mod.key, state.raw, now);
  return String(now);
}

/* 撤销一个批次。只恢复「现在仍是导入当时写进去的那一行」；导入之后又在页面上改过的行保留不动并计为冲突。 */
function impUndo(mod, stored) {
  let undone = 0, conflicts = 0;
  if (mod.kind === "kaoqin") {
    if (stored && stored.mode === "merge") return impUndoKaoqinMerge(stored);
    for (const [grp, s] of Object.entries(stored.groups || {})) {
      // 只比人员和考勤格：存疑记录在人校准之后会变（记录删掉、点了「维持」），那不算「导入之后又改过」
      const nowRows = impKaoqinGrpRows(stored.month, grp);
      if (impCanonical({ people: nowRows.people, days: nowRows.days }) !== impCanonical({ people: s.after.people, days: s.after.days })) { conflicts++; continue; }
      impKaoqinClear(stored.month, grp);
      impKaoqinWrite(stored.month, grp, s.before.people, s.before.days, s.before.review || []);
      undone++;
    }
    return { undone, conflicts };
  }
  if (mod.kind === "badge") return impUndoBadge(mod, stored);
  const state = impLoadState(mod);
  if (mod.kind === "replace") {
    for (const ch of stored) {
      if (state.raw !== ch.after) { conflicts++; continue; }
      if (ch.before == null) db.prepare("DELETE FROM ls_store WHERE key = ?").run(mod.key);
      else impUpsertLs(mod.key, ch.before, Date.now());
      undone++;
    }
    return { undone, conflicts };
  }
  for (const ch of stored.slice().reverse()) {
    if (ch.mk) {
      const [month, person] = ch.mk.split("\u0001");
      const bucket = state.doc[month];
      const curVal = bucket ? bucket[person] : undefined;
      if (impValEq(curVal, ch.before)) continue;
      if (!impValEq(curVal, ch.after)) { conflicts++; continue; }
      if (ch.before === null || ch.before === undefined) {
        delete bucket[person];
        if (!Object.keys(bucket).length) delete state.doc[month];   // 这个月撤空了就整个去掉，不留空壳
      }
      else bucket[person] = ch.before;
      undone++;
      continue;
    }
    const coll = mod.collections[ch.c];
    const arr = Array.isArray(state.doc[coll.array]) ? state.doc[coll.array] : [];
    const i = impLocate(arr, coll, ch);
    if (ch.op === "add") {
      if (i < 0) continue;
      if (!impSameRow(arr[i], ch.after)) { conflicts++; continue; }
      arr.splice(i, 1);
      undone++;
    } else {
      if (i < 0) { conflicts++; continue; }
      if (impSameRow(arr[i], ch.before)) continue;
      if (!impSameRow(arr[i], ch.after)) { conflicts++; continue; }
      arr[i] = ch.before;
      undone++;
    }
  }
  if (undone) impUpsertLs(mod.key, JSON.stringify(state.doc), Date.now());
  return { undone, conflicts };
}

function impSummaryText(mod, s) {
  if (mod.kind === "kaoqin") return (s.mode === "merge" ? "增量合并 · " : "") + `新增 ${s.addPeople} 人 / 移除 ${s.removePeople} 人 / 人员信息 ${s.infoUpd} 处 / 考勤格 +${s.addCells} ~${s.updCells} -${s.removeCells}` + (s.skipCells ? ` / 已有未动 ${s.skipCells} 格` : "") + (s.review ? ` / 识别存疑 ${s.review} 处` : "") + (s.nameReview ? ` / 姓名存疑 ${s.nameReview} 人` : "");
  return `新增 ${s.add || 0} / 修改 ${s.upd || 0}` + (s.same ? ` / 无变化 ${s.same}` : "");
}

function impChangeView(mod, ch) {
  return { coll: ch.c, collLabel: (mod.collections && mod.collections[ch.c] ? mod.collections[ch.c].label : ""), op: ch.op, label: ch.label, diff: ch.diff, calc: ch.calc };
}

function impCountRows(mod, data) {
  if (mod.kind === "kaoqin") return (Array.isArray(data.teams) ? data.teams : []).reduce((a, t) => a + (t && Array.isArray(t.people) ? t.people.length : 0), 0);
  if (mod.collections) return Object.values(data || {}).reduce((a, v) => a + (Array.isArray(v) ? v.length : 0), 0);
  return 1;
}

/* 预览（commit = false）或提交（commit = true；调用方已开启事务）。两种情况都基于「此刻」的数据重新算一遍。 */
function impRun(modKey, body, commit, user, ip, ctx) {
  const mod = IMPORT_MODULES[modKey];
  const data = body.data;
  if (data === undefined || data === null) throw impErr(400, "缺少 data", { errors: ["缺少 data"] });
  const nRows = impCountRows(mod, data);
  if (nRows > IMP_MAX_ROWS) throw impErr(400, "一次最多导入 " + IMP_MAX_ROWS + " 行（本次 " + nRows + " 行），请分批", { errors: ["行数超过上限 " + IMP_MAX_ROWS] });
  const state = impLoadState(mod);
  const plan = impPlan(mod, data, state, ctx, { mode: body.mode });
  if (plan.errors.length) throw impErr(400, "数据校验未通过（" + plan.errors.length + " 处），未做任何修改", { errors: plan.errors.slice(0, 100) });
  const base = mod.kind === "kaoqin" ? (plan.base || impKaoqinBase(plan.month)) : String(state.ts);
  const mergeExtra = plan.merge ? { mode: "merge", skipped: (plan.skipped || []).slice(0, 300), skippedTotal: (plan.skipped || []).length } : {};
  if (!commit) {
    const LIMIT = 300;
    return Object.assign({ ok: true, dryRun: true, module: modKey, moduleLabel: mod.label, base, summary: plan.summary, warnings: plan.warnings,
      changes: plan.changes.slice(0, LIMIT).map((ch) => impChangeView(mod, ch)), total: plan.changes.length, truncated: plan.changes.length > LIMIT }, mergeExtra);
  }
  const note = String(body.note || "").trim().slice(0, IMP_MAX_NOTE);
  if (body.expectBase !== undefined && body.expectBase !== null && String(body.expectBase) !== base) {
    throw impErr(409, "预览之后数据发生了变化，请重新预览再提交", { code: "stale" });
  }
  if (!plan.changes.length) return Object.assign({ ok: true, dryRun: false, module: modKey, moduleLabel: mod.label, changed: false, base, summary: plan.summary, warnings: plan.warnings }, mergeExtra);
  impApply(mod, plan, state);
  const baseAfter = impSaveState(mod, state, plan);
  const stored = mod.kind === "kaoqin"
    ? (plan.merge ? { mode: "merge", month: plan.month, persons: plan.persons, diff: plan.changes } : { month: plan.month, groups: plan.snap, diff: plan.changes })
    : mod.kind === "badge" ? plan.stored : plan.changes;
  const batchKey = String(body.batchKey || "").trim() || null;
  const createdAt = Date.now();
  const info = db.prepare("INSERT INTO import_batches (module, note, batch_key, created_at, by_user, by_token_id, summary, changes, base_after, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(modKey, note, batchKey, createdAt, user.username, user.token ? user.tokenId : null, JSON.stringify(plan.summary), JSON.stringify(stored), baseAfter, String(ip || ""));
  const id = Number(info.lastInsertRowid);
  // 这次导入带进来的存疑记录记上批次（只记这次导入的班组：页面导入 Excel 带进来的不属于任何批次）
  if (mod.kind === "kaoqin" && plan.teams.length) {
    if (plan.merge) impStampKaoqinMerge(plan, id);
    else {
      const gs = plan.teams.map((t) => t.grp);
      db.prepare(`UPDATE kaoqin_review SET batch_id = ? WHERE month = ? AND grp IN (${gs.map(() => "?").join(",")}) AND batch_id IS NULL`).run(id, plan.month, ...gs);
    }
  }
  writeAudit(user, "import_commit", `${mod.label} ${impSummaryText(mod, plan.summary)} · 批次 #${id}${note ? " · " + note : ""}`, ip);
  return Object.assign({ ok: true, dryRun: false, module: modKey, moduleLabel: mod.label, changed: true, base: baseAfter, summary: plan.summary, warnings: plan.warnings,
    batch: { id, module: modKey, moduleLabel: mod.label, note, created_at: createdAt, summary: plan.summary } }, mergeExtra);
}

function impSchema() {
  const modules = {};
  for (const [key, mod] of Object.entries(IMPORT_MODULES)) {
    const g = impGroupOf(key);
    const m = { label: mod.label, kind: mod.kind, group: g.key, groupLabel: g.label };
    if (mod.desc) m.desc = mod.desc;
    if (mod.collections) {
      m.collections = {};
      for (const [n, c] of Object.entries(mod.collections)) {
        m.collections[n] = {
          label: c.label, kind: c.kind,
          nk: (c.nk || []).map((f) => ({ f, label: c.fields[f].label })),
          fields: c.fields,
          example: c.example,
        };
        if (c.autoIndex) m.collections[n].autoIndex = c.autoIndex;
      }
    } else m.example = mod.example;
    modules[key] = m;
  }
  // sets：这个板块下能导入的数据（管理后台勾选项后面的小字用）
  const groups = IMPORT_GROUPS.map((g) => ({
    key: g.key, label: g.label, modules: g.modules.slice(),
    sets: g.modules.flatMap((mk) => { const mod = IMPORT_MODULES[mk]; return mod.collections ? Object.values(mod.collections).map((c) => c.label) : [mod.label]; }),
  }));
  return { ok: true, maxRows: IMP_MAX_ROWS, groups, modules };
}

const IMP_BATCH_COLS = "id, module, note, batch_key, created_at, by_user, by_token_id, summary, undone_at, undone_by";

function impBatchView(b) {
  let summary = b.summary;
  try { summary = JSON.parse(b.summary); } catch (e) {}
  const g = impGroupOf(b.module);
  return { id: b.id, module: b.module, moduleLabel: (IMPORT_MODULES[b.module] || {}).label || b.module, groupLabel: g ? g.label : "", note: b.note || "", batchKey: b.batch_key || "",
    createdAt: b.created_at, by: b.by_user, summary: summary || {}, undoneAt: b.undone_at || null, undoneBy: b.undone_by || "" };
}

/* 镜像表是派生数据：导入写完整包后，按归属把它对应的那几张表刷新一下（失败只记日志，不影响已提交的数据）。
   半制品除了自己的整包，还要刷新产量报表那份（产量同步写的是另一个键） */
function impRemirrorAll(mod) {
  for (const key of [mod.key, ...(mod.kind === "badge" ? [BD_PROD_KEY] : [])]) {
    if (!key || !M[key]) continue;
    setImmediate(async () => {
      try {
        const r = db.prepare("SELECT value FROM ls_store WHERE key = ?").get(key);
        if (r && r.value != null) await mirrorKey(key, String(r.value));
      } catch (e) { console.error("[镜像失败]", key, e.message); }
    });
  }
}

/* 报废页打开时自动补人员（用户 2026-12-07 定）：某天某班的出勤名单已经到了、台账里姓名还空着的，按出勤名单补上。
   数字先到、名单后到的时候用得上。规则和范围与 AI 导入的「补人员」数据集完全一样（kqRosterPlan + bdRosterSet：只填空格，数字不动）——
   这里就是替打开页面的人点名了一次「补人员」，所以走导入那条路：记成一个批次（管理后台能整批撤销），没有可补的就不留批次。
   重复调用没有副作用（第二次已经没有空格可补）。要录入权限（只读账号在 EDITOR_WRITE_PATHS 那里被拦） */
async function bdAutoRosterFill(user, ip) {
  const none = () => ({ ok: true, n: 0, shifts: [] });
  const roster = await loadKqRosterModel();
  if (!roster) return none();
  const mod = IMPORT_MODULES.badge;
  // 先只读半制品这一包数一遍（多数时候没有要补的：名单比数字先到的话，导入时已经补过了），有要补的才走导入那条路
  let doc = null;
  try { const r = db.prepare("SELECT value FROM ls_store WHERE key = ?").get(mod.key); doc = r && r.value != null ? JSON.parse(String(r.value)) : null; } catch (e) { doc = null; }
  if (!doc || !Array.isArray(doc.tpl) || !doc.recs || typeof doc.recs !== "object") return none();
  const empty = (v) => bdEmpty(v) || !String(v).trim();
  const want = new Set();   // 有填报记录、姓名还空着的「日期|班次」，只看出勤名单里有的日期
  for (const k of Object.keys(doc.recs)) {
    const t = doc.tpl[Number(k.slice(11))], cur = doc.recs[k];
    if (!t || !cur || (t.rt !== "机台" && t.rt !== "组长") || !roster.dates.includes(k.slice(0, 10))) continue;
    if (empty(cur.o) || (t.rt === "机台" && (empty(cur.a1) || empty(cur.a2) || empty(cur.a3)))) want.add(k.slice(0, 10) + "|" + t.sh);
  }
  if (!want.size) return none();
  // 数一遍名单里确实有可补的（与导入时同一个算法）；这里的数就是返回给页面的「补了几处」
  const shifts = [];
  for (const dk of [...want].sort((a, b) => bdTouchedOrder(a) - bdTouchedOrder(b))) {
    const date = dk.slice(0, 10), sh = dk.endsWith("|夜") ? "夜" : "早";
    let cells = 0;
    for (const p of kqRosterPlan(roster, date, sh, doc.tpl, doc.recs).rows) {
      const set = bdRosterSet(p, doc.recs[date + "|" + p.i]);
      if (set) cells += Object.keys(set).length;
    }
    if (cells) shifts.push({ d: date, sh, cells });
  }
  if (!shifts.length) return none();
  const body = { data: { roster: shifts.map((x) => ({ d: x.d, sh: x.sh === "夜" ? "夜班" : "早班" })) }, note: "报废页打开时自动补人员" };
  let out;
  impTransaction(() => { out = impRun("badge", body, true, user, ip, { roster }); });
  if (!out.changed) return none();
  impRemirrorAll(mod);
  return { ok: true, n: shifts.reduce((s, x) => s + x.cells, 0), shifts, batch: out.batch.id, warnings: out.warnings };
}

/* ================= 接口文档页 /api-docs（免登录只读） =================
   正文是手写的 api-docs.html（规则、示例、注意事项）；字段表、板块对照、行示例这些「必须与代码一致」的部分
   由上面的登记表生成，填进 html 里的占位块 <!-- gen:名字 --><!-- /gen -->。新增数据集后文档自动带上，不会漏。 */
function docEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
}

function docFieldType(s) {
  if (s.type === "date") return "日期";
  if (s.type === "slashdate") return "日期（存为 YYYY/MM/DD）";
  if (s.type === "enum") return "枚举：" + s.options.map((o) => o || "（不填）").join(" / ") + (s.alias ? "；也接受 " + Object.entries(s.alias).map(([a, b]) => a + "＝" + b).join("、") : "");
  if (s.type === "spec") return "规格（名册里的编号或完整名称）";
  if (s.type === "str") return "文本，最多 " + (s.maxLen || 60) + " 字";
  return "数字" + (s.int ? "，整数" : "") + (s.min !== undefined ? "，不小于 " + s.min : "") + (s.round !== undefined ? "，保留 " + s.round + " 位小数" : "");
}

function docFieldTable(coll) {
  const nk = new Set(coll.nk || []);
  const rows = Object.entries(coll.fields).map(([f, s]) => {
    // 业务键里没有默认值的字段（如日期）不能为空，等同必填
    const must = s.required || (nk.has(f) && s.default === undefined);
    const req = must ? '<td><b>必填</b></td>' : `<td>选填${s.default !== undefined ? "，默认" + (s.default === "" ? "空" : "「" + docEsc(s.default) + "」") : ""}</td>`;
    return `<tr><td class="nw"><code>${docEsc(f)}</code>${nk.has(f) ? ' <span class="chip">业务键</span>' : ""}</td><td>${docEsc(s.note || s.label)}</td><td>${docEsc(docFieldType(s))}</td>${req}</tr>`;
  });
  return `<table class="ftable"><thead><tr><th>字段</th><th>含义与说明</th><th>格式</th><th>必填</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

/* 行示例直接取登记表里的 example，包成一份可直接提交的导入文件 */
function docExample(modKey, collName) {
  const mod = IMPORT_MODULES[modKey];
  const ex = collName ? mod.collections[collName].example : mod.example;
  const data = collName ? { [collName]: Array.isArray(ex) ? ex : [ex] } : ex;
  return '<pre class="ex"><code>' + docEsc(JSON.stringify({ module: modKey, data }, null, 2)) + "</code></pre>";
}

function docGroupTable() {
  // 第一列 = 左侧栏显示的简称（令牌里勾选的也是它），下面一行是全称；两样都给，用户口头说哪个都对得上
  let html = '<table class="ftable"><thead><tr><th>左侧栏板块（简称；令牌里勾选的就是它）</th><th>模块 <code>module</code></th><th>可导入的数据</th><th>写入方式</th></tr></thead><tbody>';
  for (const g of IMPORT_GROUPS) {
    const cells = [];
    for (const mk of g.modules) {
      const mod = IMPORT_MODULES[mk];
      if (mod.collections) for (const [n, c] of Object.entries(mod.collections)) cells.push({ mk, label: c.label, name: n, kind: c.kind });
      else cells.push({ mk, label: mod.label, name: "", kind: mod.kind });
    }
    html += cells.map((c, i) => "<tr>" + (i ? "" : `<td rowspan="${cells.length}"><b>${docEsc(g.label)}</b><br>（全称 ${docEsc(g.full)}）</td>`)
      + `<td><code>${c.mk}</code></td><td>${docEsc(c.label)}${c.name ? ` <code>${docEsc(c.name)}</code>` : ""}</td><td>${IMP_KIND_TEXT[c.kind] || docEsc(c.kind)}</td></tr>`).join("");
  }
  return html + "</tbody></table>";
}

/* 半制品的机台表：取云端那份填报数据里的机台模板（云端还没有时取页面内置台账）。只列机台号和工序 / 制品，不含指标 */
function bdTemplate() {
  const r = db.prepare("SELECT value FROM ls_store WHERE key = ?").get("badge_v3");
  if (r && r.value != null) {
    try { const d = JSON.parse(String(r.value)); if (d && Array.isArray(d.tpl) && d.tpl.length) return d.tpl; } catch (e) {}
  }
  return bdPageSnapshot().tpl;
}
function docBadgeMachines() {
  const groups = [];
  bdTemplate().forEach((t) => {
    if (t.rt !== "机台") return;
    const last = groups[groups.length - 1];
    if (last && last.sh === t.sh && last.pj === t.pj && last.pt === t.pt) last.mids.push(t.mid);
    else groups.push({ sh: t.sh, pj: t.pj, pt: t.pt, mids: [t.mid] });
  });
  let html = '<table class="ftable"><thead><tr><th>班次</th><th>工序</th><th>制品</th><th>机台（<code>m</code> 填这里的机台号）</th></tr></thead><tbody>';
  groups.forEach((g, i) => {
    const sameShift = i > 0 && groups[i - 1].sh === g.sh;
    html += "<tr>" + (sameShift ? "" : `<td rowspan="${groups.filter((x) => x.sh === g.sh).length}">${g.sh === "早" ? "早班" : "夜班"}</td>`)
      + `<td>${docEsc(g.pj)}</td><td>${docEsc(g.pt)}</td><td>${g.mids.map(docEsc).join("、")}</td></tr>`;
  });
  return html + "</tbody></table>";
}

/* 每日出勤名单的机台名称对照（KQ_MACHINES）：给导入方（钉钉群消息的抽取）和核对用 */
function docKqMachines() {
  const also = { "压出": "胎面201 / 201胎面 / 201、403内衬", "带束": "101 / C101", "帘布": "203 / 帘布203 / 小冠带501", "钢丝圈": "立贴210 / 卧贴205 / 三复合201 / 裸钢圈101 / 包布1# / 包布301，以及纯数字 210、101、301" };
  let html = '<table class="ftable"><thead><tr><th class="nw">工序</th><th>机台（<code>机台</code> 列建议写机台号）</th><th>也认的写法</th></tr></thead><tbody>';
  for (const [proc, list] of Object.entries(KQ_MACHINES)) {
    html += '<tr><td class="nw">' + docEsc(proc) + '</td><td>' + list.map(([mid, name]) => docEsc(mid) + (name && name !== mid ? "（" + docEsc(name) + "）" : "")).join("、") + '</td><td>' + docEsc(also[proc] || "") + "</td></tr>";
  }
  return html + "</tbody></table>";
}

function docGen(name) {
  if (name === "version") return docEsc(VERSION_LABEL);
  if (name === "groups") return docGroupTable();
  if (name === "badge-machines") return docBadgeMachines();
  if (name === "kq-machines") return docKqMachines();
  const mf = /^fields:([a-z]+)\.([A-Za-z]+)$/.exec(name);
  if (mf) return docFieldTable(IMPORT_MODULES[mf[1]].collections[mf[2]]);
  const me = /^example:([a-z]+)(?:\.([A-Za-z]+))?$/.exec(name);
  if (me) return docExample(me[1], me[2]);
  throw new Error("api-docs.html 里有未知的占位块：" + name);
}

function apiDocsHtml() {
  const html = fs.readFileSync(path.join(__dirname, "api-docs.html"), "utf8");
  return html.replace(/<!-- gen:([\w.:-]+) -->[\s\S]*?<!-- \/gen -->/g, (m, name) => "<!-- gen:" + name + " -->" + docGen(name) + "<!-- /gen -->");
}

/* ---- 同一份文档的纯文本（Markdown）版 /api-docs.md：给读网页不方便的 AI 助手，命令行工具的 guide 命令打印的就是它 ----
   页面只用了一小组标签（标题 / 段落 / 列表 / 表格 / 代码块 / 提示框 / 问答），按这些标签逐类转换，两份输出永远同源 */
function docUnescape(s) {
  return String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

/* 行内标签 → Markdown（代码 / 加粗 / 链接 / 业务键标记），其余标签去掉 */
function docInlineMd(s) {
  return docUnescape(String(s)
    .replace(/<br\s*\/?>/g, " ")
    .replace(/<code>([\s\S]*?)<\/code>/g, "`$1`")
    .replace(/<b>([\s\S]*?)<\/b>/g, "**$1**")
    .replace(/<a [^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, "[$2]($1)")
    .replace(/<span class="chip">([\s\S]*?)<\/span>/g, "（$1）")
    .replace(/<[^>]+>/g, ""));
}

function docFence(code) {
  const t = docUnescape(code).replace(/^\n+/, "").replace(/\s+$/, "");
  const lang = /^(POST|GET|PUT|DELETE|PATCH) /.test(t) ? "http" : /^(#|node |npm |npx |curl |Invoke-)/.test(t) ? "bash" : /^(\{|\/\/)/.test(t) ? "json" : "";
  return "```" + lang + "\n" + t + "\n```";
}

/* 表格 → Markdown 管道表；跨行单元格（rowspan）在后面几行补上同样的内容，免得读的时候对不上是哪个板块 */
function docTableMd(tbl) {
  const rows = [...tbl.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((r) => [...r[1].matchAll(/<t([hd])([^>]*)>([\s\S]*?)<\/t[hd]>/g)]
    .map((c) => ({ span: Number((/rowspan="(\d+)"/.exec(c[2]) || [])[1] || 1), text: docInlineMd(c[3]).replace(/\s+/g, " ").trim().replace(/\|/g, "\\|") })));
  const spanLeft = [], spanText = [];
  const grid = rows.map((cells) => {
    const line = [];
    let i = 0;
    for (let col = 0; i < cells.length || spanLeft[col] > 0; col++) {
      if (spanLeft[col] > 0) { line.push(spanText[col]); spanLeft[col]--; continue; }
      const c = cells[i++];
      line.push(c.text);
      if (c.span > 1) { spanLeft[col] = c.span - 1; spanText[col] = c.text; }
    }
    return line;
  });
  const width = Math.max(1, ...grid.map((r) => r.length));
  const line = (r) => "| " + r.concat(Array(Math.max(0, width - r.length)).fill("")).join(" | ") + " |";
  return [line(grid[0].map((c) => c || " ")), "|" + Array(width).fill(" --- ").join("|") + "|", ...grid.slice(1).map(line)].join("\n");
}

function docToMarkdown(html) {
  let s = String(html);
  s = s.slice(Math.max(0, s.indexOf("<main")));                    // 只要正文：丢掉样式和左侧目录
  const saved = [];
  const keep = (text) => "\u0000" + (saved.push(text) - 1) + "\u0000";
  s = s.replace(/<pre class="ex"><code>([\s\S]*?)<\/code><\/pre>/g, (m, code) => "\n\n" + keep(docFence(code)) + "\n\n");
  s = s.replace(/<table[^>]*>[\s\S]*?<\/table>/g, (m) => "\n\n" + keep(docTableMd(m)) + "\n\n");
  s = s.replace(/<ol>([\s\S]*?)<\/ol>/g, (m, raw) => { let k = 0; return raw.replace(/<\/li>\s*<li>/g, "</li><li>").replace(/<li>([\s\S]*?)<\/li>/g, (x, c) => `\n${++k}. ${c}`); });
  s = s.replace(/<ul>([\s\S]*?)<\/ul>/g, (m, raw) => raw.replace(/<\/li>\s*<li>/g, "</li><li>").replace(/<li>([\s\S]*?)<\/li>/g, "\n- $1"));
  s = s.replace(/<h1>([\s\S]*?)<\/h1>/g, "\n\n# $1\n\n").replace(/<h2>([\s\S]*?)<\/h2>/g, "\n\n## $1\n\n").replace(/<h3>([\s\S]*?)<\/h3>/g, "\n\n### $1\n\n");
  s = s.replace(/<p[^>]*>([\s\S]*?)<\/p>/g, "\n\n$1\n\n").replace(/<div class="note">([\s\S]*?)<\/div>/g, "\n\n> $1\n\n");
  s = s.replace(/<dt>([\s\S]*?)<\/dt>/g, "\n\n**$1**\n\n").replace(/<dd>([\s\S]*?)<\/dd>/g, "$1\n\n");
  s = docInlineMd(s);                                               // 行内标签转 Markdown，其余容器标签直接去掉（换行都由上面的块级规则负责）
  s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => saved[Number(i)]);
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/* 导入工具随接口一起对外提供：AI 助手一般不在仓库目录里工作，拿不到 tools/ledger-import.js，从 TOOL_URL 免登录下载，
   给的就是和接口同一个版本的那份。工具自己比对下面的指纹，手里的文件不是这一份时提醒重新下载 */
const TOOL_FILE = path.join(__dirname, "tools", "ledger-import.js");
const TOOL_URL = "/api-docs/ledger-import.js";
let toolShaCache = null;
function toolSha() {
  if (toolShaCache == null) {
    try { toolShaCache = sha256hex(fs.readFileSync(TOOL_FILE, "utf8").replace(/\r/g, "")); } catch (e) { toolShaCache = ""; }
  }
  return toolShaCache;
}

/* /api/import/* 的全部路由。调用方已做完登录态校验；令牌只能到这里（见上面的白名单）。 */
async function handleImportApi(req, res, url, pathname, user, ip) {
  if (req.method !== "GET" && user.role === "viewer") return json(res, 403, { ok: false, error: "当前账号为只读权限（viewer），无权导入数据" });

  if (req.method === "GET" && pathname === "/api/import/schema") return json(res, 200, impSchema());

  if (req.method === "GET" && pathname === "/api/import/kaoqin/cal-log") {
    /* 考勤识别的校准结果（AI 原来写的 → 最后定的），给写入 AI 读回去改识别。要有「考勤统计 · 岗效报表」板块的令牌权限。
       how：auto 系统按历史考勤自动改的 / suggest 人选了候选值 / manual 人另外定的 / keep 人维持原样（？或原名字） */
    if (user.token && !user.scopes.includes(IMPORT_GROUP_OF.get("kaoqin"))) return json(res, 403, { ok: false, error: "该导入令牌没有「" + impGroupOf("kaoqin").label + "」的权限" });
    const month = String(url.searchParams.get("month") || "").trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return json(res, 400, { ok: false, error: "month 要写成 YYYY-MM" });
    const rows = db.prepare("SELECT kind, grp, name, d, raw, suggest, result, how, at FROM kaoqin_cal_log WHERE month = ? ORDER BY id").all(month);
    return json(res, 200, { ok: true, month, items: rows.map((r) => ({ kind: r.kind, grp: r.grp, name: r.name, d: r.d, raw: r.raw, suggest: JSON.parse(r.suggest || "[]"), result: r.result, how: r.how, at: r.at })) });
  }

  if (req.method === "GET" && pathname === "/api/import/kaoqin/state") {
    /* 考勤当月名单和考勤格（只读，不带原图），给写入 AI 补录前对照用——不用再自己拼全量快照靠 dryRun 反推。要有考勤板块的令牌权限 */
    if (user.token && !user.scopes.includes(IMPORT_GROUP_OF.get("kaoqin"))) return json(res, 403, { ok: false, error: "该导入令牌没有「" + impGroupOf("kaoqin").label + "」的权限" });
    const month = String(url.searchParams.get("month") || "").trim();
    if (!/^\d{4}-\d{2}$/.test(month)) return json(res, 400, { ok: false, error: "month 要写成 YYYY-MM" });
    return json(res, 200, impKaoqinState(month));
  }

  if (req.method === "GET" && pathname === "/api/import/batches") {
    const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 300);
    const m = String(url.searchParams.get("module") || "");
    const rows = IMPORT_MODULES[m]
      ? db.prepare(`SELECT ${IMP_BATCH_COLS} FROM import_batches WHERE module = ? ORDER BY id DESC LIMIT ?`).all(m, limit)
      : db.prepare(`SELECT ${IMP_BATCH_COLS} FROM import_batches ORDER BY id DESC LIMIT ?`).all(limit);
    return json(res, 200, { ok: true, batches: rows.map(impBatchView) });
  }

  const mdet = /^\/api\/import\/batches\/(\d+)$/.exec(pathname);
  if (mdet && req.method === "GET") {
    const b = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(Number(mdet[1]));
    if (!b) return json(res, 404, { ok: false, error: "批次不存在" });
    let changes = [];
    try { changes = JSON.parse(b.changes || "[]"); } catch (e) {}
    const list = Array.isArray(changes) ? changes
      : (changes && Array.isArray(changes.diff) ? changes.diff : Array.isArray(changes && changes.changes) ? changes.changes : []);
    const colls = (IMPORT_MODULES[b.module] || {}).collections || {};
    return json(res, 200, { ok: true, batch: impBatchView(b), changes: list.slice(0, 2000).map((ch) => ({ coll: ch.c, collLabel: ch.c ? (colls[ch.c] || {}).label : "", op: ch.op, label: ch.label, diff: ch.diff })), total: list.length });
  }

  const mud = /^\/api\/import\/batches\/(\d+)\/undo$/.exec(pathname);
  if (mud && req.method === "POST") {
    const b = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(Number(mud[1]));
    if (!b) return json(res, 404, { ok: false, error: "批次不存在" });
    // 令牌只能撤销自己导入的批次；账号须是管理员
    if (user.token ? b.by_token_id !== user.tokenId : user.role !== "admin") {
      return json(res, 403, { ok: false, error: user.token ? "导入令牌只能撤销自己导入的批次" : "仅管理员可撤销导入批次" });
    }
    if (b.undone_at) return json(res, 409, { ok: false, error: "该批次已经撤销过了" });
    const mod = IMPORT_MODULES[b.module];
    if (!mod) return json(res, 400, { ok: false, error: "该批次对应的模块已不存在，无法自动撤销" });
    let stored = [];
    try { stored = JSON.parse(b.changes || "[]"); } catch (e) {}
    let out;
    impTransaction(() => {
      out = impUndo(mod, stored);
      if (!out.undone && out.conflicts) throw impErr(409, `撤销未执行：这批数据在导入之后又被改过（${out.conflicts} 处冲突）`);
      const who = user.username + (out.conflicts ? `（${out.conflicts} 处因后来改过而未撤销）` : "");
      db.prepare("UPDATE import_batches SET undone_at = ?, undone_by = ? WHERE id = ?").run(Date.now(), who, b.id);
      writeAudit(user, "import_undo", `撤销批次 #${b.id} ${mod.label}${b.note ? " · " + b.note : ""}：恢复 ${out.undone} 处${out.conflicts ? "，" + out.conflicts + " 处因后来改过而保留" : ""}`, ip);
    });
    impRemirrorAll(mod);
    if (mod.kind === "kaoqin" && out.undone) {
      /* 撤销后这个月可能只剩系统自动录入的新员工：按规则再核对一遍（kqEnrollRun），该回到「等导入」的回去 */
      try { kqEnrollAudit(user, ip, await kqEnrollRun(), "撤销考勤导入后自动核对"); } catch (e) { console.error("[新员工自动录入失败]", e.message); }
    }
    return json(res, 200, { ok: true, undone: out.undone, conflicts: out.conflicts });
  }

  const pmod = /^\/api\/import\/([a-z][a-z0-9_-]{0,31})$/.exec(pathname);
  if (pmod && req.method === "POST") {
    const key = pmod[1];
    const mod = IMPORT_MODULES[key];
    if (!mod) return json(res, 404, { ok: false, error: "未知的导入模块：" + key });
    if (user.token && !user.scopes.includes(IMPORT_GROUP_OF.get(key))) return json(res, 403, { ok: false, error: "该导入令牌没有「" + impGroupOf(key).label + "」的导入权限" });
    let body;
    try { body = await readBody(req, 20e6); }
    catch (e) {                                                 // 带原图裁片的考勤一次带多了会超：说清楚怎么办（按班组拆开，每次是一个班组完整的名单）
      if (/body too large/.test(String(e && e.message))) throw impErr(413, "导入文件超过 20MB：请按班组拆成几次提交（每次带一个或几个班组的完整名单，系统按班组整组替换；裁片也可以缩小一点或改用 jpeg）");
      throw e;
    }
    const dryRun = body.dryRun !== false;               // 不明确写 false 一律只预览
    const batchKey = String(body.batchKey || "").trim();
    if (batchKey && !/^[A-Za-z0-9._-]{1,80}$/.test(batchKey)) return json(res, 400, { ok: false, error: "batchKey 只能含字母、数字、._-，且不超过 80 位" });
    // 幂等：同一个 batchKey 的批次还在（没被撤销）→ 直接返回那次的结果，不再写一遍
    if (!dryRun && batchKey) {
      const prev = db.prepare(`SELECT ${IMP_BATCH_COLS} FROM import_batches WHERE module = ? AND batch_key = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 1`).get(key, batchKey);
      if (prev) return json(res, 200, { ok: true, duplicate: true, batch: impBatchView(prev) });
    }
    let out;
    // 半制品：先把出勤名单模型读好带进事务（事务里不能 await），导入时用它补操作工 / 副手 / 组长；请求里写 fillRoster: false 可关掉。
    // 同时读好考勤名单，导入的姓名按它自动改正（规则见 nmParse）
    const ctx = key === "badge"
      ? Object.assign(body.fillRoster !== false ? { roster: await loadKqRosterModel() } : { roster: null, noRoster: true }, { names: await kqNameResolver() })
      // 考勤月表：导入的姓名按历史考勤校准，姓名索引在事务外读好带进去（事务里不能 await）；队伍名以前没出现过的要提醒
      : key === "kaoqin" ? { kqIdx: await kqNameIndex().catch(() => null), kqTeams: kqTeamsBefore(String((body && body.data && body.data.month) || "")) }
      : {};
    impTransaction(() => { out = impRun(key, body, !dryRun, user, ip, ctx); });
    if (!dryRun && out.changed) impRemirrorAll(mod);
    if (!dryRun && out.changed && (key === "kaoqinwarn" || key === "kaoqin")) {
      /* 出勤名单导入后 / 考勤月表写入后：新员工自动录入考勤统计（规则见 kqEnrollRun）。失败不影响已导入的数据 */
      try {
        const en = await kqEnrollRun();
        kqEnrollAudit(user, ip, en, "AI 导入" + mod.label + "后自动核对");
        if (en && (en.on.length || en.wait.length || en.back.length || en.off.length)) {
          out.enroll = en;
          out.warnings = (out.warnings || []).concat([
            en.on.length && "新员工已自动录入考勤统计（队伍认不出来的记在「新员」）：" + en.on.join("、"),
            en.wait.length && "名单里有考勤统计里没有的新员工 " + en.wait.join("、") + "：当月考勤表还没导入，导入后自动录入「新员」队伍",
            en.back.length && "新员工被整组替换冲掉，已补回「新员」队伍：" + en.back.join("、"),
            en.off.length && "考勤表里已有、自动录入的那条已让位：" + en.off.join("、"),
          ].filter(Boolean));
        }
      } catch (e) { console.error("[新员工自动录入失败]", e.message); out.enrollError = String((e && e.message) || e); }
    }
    return json(res, 200, out);
  }

  return json(res, 404, { ok: false, error: "not found" });
}

/* ================= 意见反馈：提想法、报问题 → 管理员复述需求 → 提出人确认 → 上线 → 验收 =================
   一条意见 = 一段对话（feedback_notes：留言 + 系统动作，按时间排）+ 一张「需求确认卡」（feedback.spec，管理员写的
   「我理解的需求」）+ 截图（feedback_atts）。领导口头说的需求说不清、记不住，靠这一条线落成文字。
   · 数据在自己的三张表里，不走页面的 localStorage 云同步（那是整包覆盖，两个人同时留言会丢）；每天的热备自动带上。
   · 登录就能提交、留言；默认只有提出人和管理员看得到某一条（领导的有些想法未必适合全员看）。
   · 确认、验收只有提出人；改状态、写确认卡、删除、替别人提交只有管理员。只读账号也能提交：
     EDITOR_WRITE_PATHS 是白名单，这些接口不在里面。导入令牌进不来（登录校验那里只放 /api/import/*）。
   · 文字一律当纯文本存，页面按纯文本显示；截图只收 JPEG / PNG / WebP（按文件头核对），缩略图与原图分开存，列表只取缩略图；
     另外能带参考文件（Excel、CSV、Word、PDF：看扩展名认类型，再核对内容，原样存），下发时一律当附件下载。 */
const FB_KINDS = { idea: "新想法", improve: "改进", bug: "问题" };
const FB_HOPES = { today: "今天要", week: "这周", later: "不急" };
const FB_STATUS = { wait: "待确认", agreed: "已确认", doing: "开发中", live: "待验收", done: "已完成", hold: "暂缓", drop: "不做" };
const FB_OPEN = ["wait", "agreed", "doing", "live", "hold"];          // 没办完的
const FB_RANK = { wait: 0, live: 1, doing: 2, agreed: 3, hold: 4, done: 5, drop: 6 };   // 列表先后：等人的在前
// 状态能怎么改：开发者一行；提出人只能「确认」「验收通过」「验收没通过」
const FB_ADMIN_MOVES = {
  wait: ["agreed", "doing", "live", "hold", "drop"], agreed: ["doing", "live", "wait", "hold", "drop"], doing: ["live", "wait", "hold", "drop"],
  live: ["done", "doing", "wait", "hold"], done: ["doing", "wait"], hold: ["agreed", "doing", "live", "wait", "drop"], drop: ["agreed", "wait"],
};
const FB_OWNER_MOVES = { wait: ["agreed"], live: ["done", "doing"] };
// 管理员角色里再分两种人（只在意见反馈里这样分）：
//  · 开发者 —— 写 / 改需求确认卡、改状态（开始做 / 已上线 / 暂缓…）、删除任何意见。只有 FB_DEV_ACCOUNTS 里列出的管理员账号才是开发者；
//    以后要加开发者，在这个名单里加一个账号，或者在环境变量 FB_DEV_ACCOUNTS 里用逗号分隔写上（测试用）
//  · 其余的管理员账号（比如领导用的 admin）按「提出人」对待：提意见、确认需求、验收，能做的和普通提出人一样
// 领导和开发者都是管理员角色，所以都看得到所有人提的意见、都可以替别人提交
const FB_DEV_ACCOUNTS = new Set(String(process.env.FB_DEV_ACCOUNTS === undefined ? "airuan" : process.env.FB_DEV_ACCOUNTS).split(",").map((s) => s.trim()).filter(Boolean));
function fbIsDev(user) { return user.role === "admin" && FB_DEV_ACCOUNTS.has(user.username); }
function fbSeesAll(user) { return user.role === "admin"; }
function fbCap(user) { return { dev: fbIsDev(user), seeAll: fbSeesAll(user) }; }
// 「在哪个板块」= 左侧栏「业务板块」里的条目（名称从板块登记表 assets/modules.js 取，和导入令牌的可导入范围同一条规矩）；
// 不列意见反馈自己——给意见反馈提意见直接写在讨论里
const FB_MODULES = LEDGER_MODULES.MODULES.filter((m) => m.biz && m.id !== "feedback").map((m) => [m.id, m.name]).concat([["", "整个工作台 / 其他"]]);
const FB_MODULE_LABEL = Object.fromEntries(FB_MODULES);
const FB_LIM = { title: 120, body: 5000, spec: 5000, note: 2000, liveNote: 1000, name: 30 };
const FB_ATT = {   // 截图在浏览器里压好再传来；这里按压缩后的大小限制，并按文件头核对类型（webp = "RIFF" … "WEBP"）
  max: 6, thumbMax: 80 * 1024, dataMax: 450 * 1024,
  types: { "image/jpeg": [[0, 0xff], [1, 0xd8], [2, 0xff]], "image/png": [[0, 0x89], [1, 0x50], [2, 0x4e], [3, 0x47]],
    "image/webp": [[0, 0x52], [1, 0x49], [2, 0x46], [3, 0x46], [8, 0x57], [9, 0x45], [10, 0x42], [11, 0x50]] },
  // 参考文件（做系统时要照着做的表格、文档、网页、文本、压缩包）：原样存、不压缩、不解压。按扩展名认类型，再按文件头核对内容和扩展名对得上（见 fbDocOk）。
  // 要收别的类型：在 docs 里加一行，并在 fbDocOk 里写清怎么核对
  docMax: 3, docSize: 10 * 1024 * 1024, docName: 80,
  docs: {
    xlsx: { label: "Excel", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    xls: { label: "Excel", mime: "application/vnd.ms-excel" },
    csv: { label: "CSV", mime: "text/csv" },
    docx: { label: "Word", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
    doc: { label: "Word", mime: "application/msword" },
    pdf: { label: "PDF", mime: "application/pdf" },
    pptx: { label: "PPT", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
    ppt: { label: "PPT", mime: "application/vnd.ms-powerpoint" },
    html: { label: "网页", mime: "text/html" },
    htm: { label: "网页", mime: "text/html" },
    txt: { label: "文本", mime: "text/plain" },
    md: { label: "文本", mime: "text/markdown" },
    json: { label: "文本", mime: "application/json" },
    xml: { label: "文本", mime: "application/xml" },
    zip: { label: "压缩包", mime: "application/zip" },
    rar: { label: "压缩包", mime: "application/vnd.rar" },
    "7z": { label: "压缩包", mime: "application/x-7z-compressed" },
  },
};
const FB_BODY_MAX = 48e6;   // 提交意见 / 留言的请求体上限：附件都转成 base64 放在同一个请求里，6 张截图 + 3 个 10 MB 的文件约 46.3 MB（nginx 那边是 50 MB）
const FB_ORDER_SQL = "CASE f.status " + Object.entries(FB_RANK).map(([k, v]) => "WHEN '" + k + "' THEN " + v).join(" ") + " END, f.id DESC";

function fbErr(status, message) { const e = new Error(message); e.status = status; return e; }
function fbText(v, max) {
  return String(v == null ? "" : v).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
}
// 同一个人连着提交的最短间隔（内存里的简单节流，防手滑连点）。被挡下的那一次不重新计时，等够原来的间隔就能再提交。
// 本地预览要一次灌一批示例数据时，用环境变量 FEEDBACK_THROTTLE_MS=0 关掉；线上不设
const FB_THROTTLE_MS = Number(process.env.FEEDBACK_THROTTLE_MS === undefined ? 8000 : process.env.FEEDBACK_THROTTLE_MS);
const fbLastAt = new Map();
function fbTooFast(user, key, ms) {
  const k = user.username + ":" + key, now = Date.now();
  if (now - (fbLastAt.get(k) || 0) < ms) return true;
  fbLastAt.set(k, now);
  if (fbLastAt.size > 5000) fbLastAt.clear();
  return false;
}
function fbLoad(id) { return db.prepare("SELECT * FROM feedback WHERE id = ?").get(Number(id)) || null; }
function fbOwner(f) { return f.for_user || f.by_user; }   // 提出人：替别人提交时是那个人
function fbIsOwner(f, user) { return fbOwner(f) === user.username; }
function fbCanSee(f, user) { return fbSeesAll(user) || f.by_user === user.username || Boolean(f.for_user) && f.for_user === user.username; }
function fbMoves(f, user) {
  if (fbIsDev(user)) return FB_ADMIN_MOVES[f.status] || [];
  return fbIsOwner(f, user) ? (FB_OWNER_MOVES[f.status] || []) : [];
}
function fbNote(fid, kind, body, user, at) {
  db.prepare("INSERT INTO feedback_notes (fid, kind, body, by_user, by_name, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(fid, kind, fbText(body, FB_LIM.note + 300), user.username, user.display_name, at);
}
function fbView(f, user, nNotes, nAtts, nImgs) {
  return {
    id: f.id, kind: f.kind, kindLabel: FB_KINDS[f.kind] || f.kind, module: f.module, moduleLabel: FB_MODULE_LABEL[f.module] || f.module,
    title: f.title, body: f.body, hope: f.hope, hopeLabel: FB_HOPES[f.hope] || f.hope,
    status: f.status, statusLabel: FB_STATUS[f.status] || f.status, ver: f.ver, spec: f.spec, liveVer: f.live_ver, liveNote: f.live_note,
    byName: f.by_name, forName: f.for_name, ownerName: f.for_name || f.by_name,
    mine: fbIsOwner(f, user), byMe: f.by_user === user.username, createdAt: f.created_at, updatedAt: f.updated_at,
    nNotes: nNotes, nAtts: nAtts, nImgs: nImgs,   // nImgs：附件里截图有几个，其余是参考文件
  };
}
const FB_NATTS_SQL = "(SELECT COUNT(*) FROM feedback_atts a WHERE a.fid = f.id) AS n_atts, (SELECT COUNT(*) FROM feedback_atts a WHERE a.fid = f.id AND a.mime LIKE 'image/%') AS n_imgs";
function fbDetail(f, user) {
  const n = db.prepare("SELECT kind, COUNT(*) AS c FROM feedback_notes WHERE fid = ? GROUP BY kind").all(f.id).reduce((a, r) => (a[r.kind] = r.c, a), { msg: 0, sys: 0 });
  const na = db.prepare("SELECT " + FB_NATTS_SQL + " FROM feedback f WHERE f.id = ?").get(f.id);
  const view = fbView(f, user, n.msg, na.n_atts, na.n_imgs);
  const notes = db.prepare("SELECT id, kind, body, by_user, by_name, at FROM feedback_notes WHERE fid = ? ORDER BY id").all(f.id)
    .map((r) => ({ id: r.id, kind: r.kind, body: r.body, by: r.by_name, byMe: r.by_user === user.username, at: r.at }));
  const atts = db.prepare("SELECT id, note_id, name, mime, size FROM feedback_atts WHERE fid = ? ORDER BY id").all(f.id)
    .map((r) => ({ id: r.id, noteId: r.note_id, name: r.name, mime: r.mime, size: r.size }));
  return Object.assign(view, {
    notes, atts, moves: fbMoves(f, user),
    // 内容还能改：还没写确认卡、还没人开始处理的时候；删除：开发者随时，提出人只在自己的意见还没人回复过时
    canEdit: f.status === "wait" && !f.spec && (fbIsDev(user) || fbIsOwner(f, user)),
    canDelete: fbIsDev(user) || (fbIsOwner(f, user) && f.status === "wait" && n.msg === 0),
  });
}
const fbExtOf = (name) => { const m = /\.([a-z0-9]+)$/i.exec(String(name || "").trim()); return m ? m[1].toLowerCase() : ""; };
const fbOwn = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null);   // 查类型表只认自己的键（不然 "constructor" 这种扩展名会撞上原型上的东西）
const fbHasSig = (buf, sig) => sig.every(([i, v]) => buf[i] === v);
const FB_DOC_SIG = {
  zip: [[0, 0x50], [1, 0x4b], [2, 0x03], [3, 0x04]],                                       // docx / xlsx / pptx：zip 包
  zipEmpty: [[0, 0x50], [1, 0x4b], [2, 0x05], [3, 0x06]],                                  // 什么都没放的 zip 包（「新建压缩文件夹」）
  zipSpan: [[0, 0x50], [1, 0x4b], [2, 0x07], [3, 0x08]],                                   // 分卷的 zip 包
  ole: [[0, 0xd0], [1, 0xcf], [2, 0x11], [3, 0xe0], [4, 0xa1], [5, 0xb1], [6, 0x1a], [7, 0xe1]],   // doc / xls / ppt：老式的 OLE 复合文档
  pdf: [[0, 0x25], [1, 0x50], [2, 0x44], [3, 0x46]],                                       // %PDF
  rar4: [[0, 0x52], [1, 0x61], [2, 0x72], [3, 0x21], [4, 0x1a], [5, 0x07], [6, 0x00]],      // Rar!…
  rar5: [[0, 0x52], [1, 0x61], [2, 0x72], [3, 0x21], [4, 0x1a], [5, 0x07], [6, 0x01], [7, 0x00]],
  "7z": [[0, 0x37], [1, 0x7a], [2, 0xbc], [3, 0xaf], [4, 0x27], [5, 0x1c]],
};
const FB_TEXT_EXTS = ["html", "htm", "txt", "md", "json", "xml"];   // 当文本收的类型：不解析，只要求不是二进制
// 参考文件的内容和扩展名对不对得上：
// · docx / xlsx / pptx 都是 zip 包，包里必须有 Word 的正文 / Excel 的工作簿 / 演示文稿；带宏的（xlsm、docm 改了名）不算
// · doc / xls / ppt 的目录里记着流的名字（UTF-16）：Word 文档有 WordDocument，Excel 工作簿有 Workbook 或 Book，演示文稿有 PowerPoint Document
// · pdf 开头是 %PDF；csv、网页、文本是文本，开头不能有二进制的 0 字节
// · zip / rar / 7z 只认文件头（和 pdf 一样）：加密的压缩包文件头相同，照收；这里不解压
function fbDocOk(buf, ext) {
  if (ext === "pdf") return fbHasSig(buf, FB_DOC_SIG.pdf);
  if (ext === "docx" || ext === "xlsx" || ext === "pptx") {
    if (!fbHasSig(buf, FB_DOC_SIG.zip) || buf.includes("vbaProject.bin")) return false;
    return buf.includes(ext === "docx" ? "word/document.xml" : ext === "pptx" ? "ppt/presentation.xml" : "xl/workbook.xml");
  }
  if (ext === "doc" || ext === "xls" || ext === "ppt") {
    if (!fbHasSig(buf, FB_DOC_SIG.ole)) return false;
    if (ext === "doc") return buf.includes(Buffer.from("WordDocument", "utf16le"));
    if (ext === "ppt") return buf.includes(Buffer.from("PowerPoint Document", "utf16le"));
    return buf.includes(Buffer.from("Workbook", "utf16le")) || buf.includes(Buffer.from("Book", "utf16le"));
  }
  if (ext === "csv" || FB_TEXT_EXTS.includes(ext)) return !buf.subarray(0, 4096).includes(0);
  if (ext === "zip") return fbHasSig(buf, FB_DOC_SIG.zip) || fbHasSig(buf, FB_DOC_SIG.zipEmpty) || fbHasSig(buf, FB_DOC_SIG.zipSpan);
  if (ext === "rar") return fbHasSig(buf, FB_DOC_SIG.rar4) || fbHasSig(buf, FB_DOC_SIG.rar5);
  if (ext === "7z") return fbHasSig(buf, FB_DOC_SIG["7z"]);
  return false;
}
// 参考文件的文件名：去掉路径和控制字符，超长时截前面、留扩展名（下载时用它）
function fbDocName(raw, ext) {
  let n = String(raw == null ? "" : raw).split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"<>|?*:]/g, "").trim();
  if (!n) n = "参考文件";
  if (!fbExtOf(n)) n += "." + ext;
  const chars = Array.from(n);
  if (chars.length > FB_ATT.docName) n = chars.slice(0, FB_ATT.docName - ext.length - 1).join("").trimEnd() + "." + ext;
  return n;
}
function fbDocIn(raw, ext, data, where) {
  const name = fbDocName(raw.name, ext), d = FB_ATT.docs[ext];   // 调到这里之前已经确认过 ext 在表里
  const b64 = String(data || "").replace(/^data:[^,]*,/i, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw fbErr(400, where + "：「" + name + "」的内容不是 base64");
  const buf = Buffer.from(b64, "base64");
  if (!buf.length) throw fbErr(400, where + "：「" + name + "」是空的");
  if (buf.length > FB_ATT.docSize) throw fbErr(413, where + "：「" + name + "」超过 " + Math.round(FB_ATT.docSize / 1024 / 1024) + " MB，请压缩或拆分后再传");
  if (!fbDocOk(buf, ext)) throw fbErr(400, where + "：「" + name + "」的内容不是 " + d.label + " 文件（扩展名和内容对不上，或者加了密码），请用相应的软件另存一份再传");
  return { name, mime: d.mime, size: buf.length, thumb: Buffer.alloc(0), data: buf };   // 没有缩略图：页面上画类型标签，取原图就是下载
}
// 附件：截图（data URL 或纯 base64。只认 JPEG / PNG / WebP，按文件头核对；缩略图没带时先用原图顶着）
// 和参考文件（看扩展名认类型，内容核对见 fbDocOk）
function fbAttIn(raw, where) {
  if (!raw || typeof raw !== "object") throw fbErr(400, where + "：格式不对");
  const data = String(raw.data || ""), thumb = String(raw.thumb || "");
  const ext = fbExtOf(raw.name);
  if (fbOwn(FB_ATT.docs, ext)) return fbDocIn(raw, ext, data, where);
  const head = /^data:([\w.+-]+\/[\w.+-]+);base64,/i.exec(data);
  const mime = fbText(raw.mime || (head ? head[1] : ""), 40).toLowerCase();
  const sig = fbOwn(FB_ATT.types, mime);
  if (!sig) throw fbErr(400, where + "：附件只支持截图（JPEG / PNG / WebP）和参考文件（Excel、CSV、Word、PDF、PPT、网页、文本、压缩包）");
  const dec = (s, what) => {
    const b64 = String(s || "").replace(/^data:[^,]*,/i, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw fbErr(400, where + "：" + what + "不是 base64");
    return Buffer.from(b64, "base64");
  };
  const buf = dec(data, "原图"), tb = thumb ? dec(thumb, "缩略图") : buf;
  if (!buf.length) throw fbErr(400, where + "：截图是空的");
  if (buf.length > FB_ATT.dataMax) throw fbErr(413, where + "：压缩后还是太大（超过 " + Math.round(FB_ATT.dataMax / 1024) + " KB）");
  if (tb.length > FB_ATT.thumbMax) throw fbErr(413, where + "：缩略图太大（超过 " + Math.round(FB_ATT.thumbMax / 1024) + " KB）");
  if (!sig.every(([i, v]) => buf[i] === v)) throw fbErr(400, where + "：文件内容不是 " + mime);
  return { name: fbText(raw.name, FB_LIM.name) || "截图", mime, size: buf.length, thumb: tb, data: buf };
}
function fbAttsIn(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw fbErr(400, "附件的格式不对");
  const out = list.map((a, i) => fbAttIn(a, "第 " + (i + 1) + " 个附件"));
  const nImg = out.filter((a) => /^image\//.test(a.mime)).length, nDoc = out.length - nImg;
  if (nImg > FB_ATT.max) throw fbErr(400, "一次最多带 " + FB_ATT.max + " 张截图");
  if (nDoc > FB_ATT.docMax) throw fbErr(400, "一次最多带 " + FB_ATT.docMax + " 个参考文件");
  return out;
}
function fbAttSave(fid, noteId, list, user, at) {
  if (!list.length) return;
  const st = db.prepare("INSERT INTO feedback_atts (fid, note_id, name, mime, size, thumb, data, by_user, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const a of list) st.run(fid, noteId, a.name, a.mime, a.size, a.thumb, a.data, user.username, at);
}

// 待办数字（两个工作台左侧栏的角标）：提出人看「待确认 + 待验收」，开发者看「还没写确认卡的新意见 + 已确认待开发」
function fbCount(user) {
  const seesAll = fbSeesAll(user), dev = fbIsDev(user);
  const rows = db.prepare("SELECT status, spec, by_user, for_user FROM feedback WHERE deleted_at IS NULL" + (seesAll ? "" : " AND (by_user = ? OR for_user = ?)"))
    .all(...(seesAll ? [] : [user.username, user.username]));
  const c = { mine: { wait: 0, live: 0 }, admin: { fresh: 0, agreed: 0 }, total: rows.length };
  for (const r of rows) {
    if (fbOwner(r) === user.username) { if (r.status === "wait") c.mine.wait++; else if (r.status === "live") c.mine.live++; }
    if (dev && ((r.status === "wait" && !r.spec) || r.status === "agreed")) c.admin[r.status === "agreed" ? "agreed" : "fresh"]++;
  }
  c.todo = dev ? c.admin.fresh + c.admin.agreed : c.mine.wait + c.mine.live;
  return Object.assign({ ok: true }, c);
}

function fbList(sp, user) {
  const seesAll = fbSeesAll(user), dev = fbIsDev(user);
  const where = ["f.deleted_at IS NULL"], args = [];
  if (!seesAll) { where.push("(f.by_user = ? OR f.for_user = ?)"); args.push(user.username, user.username); }
  // 先按「这个人能看到的全部」数一遍，给页签用；下面的筛选不影响它
  const counts = { open: 0, done: 0, all: 0, mineWait: 0, mineLive: 0, queue: 0 };
  for (const r of db.prepare("SELECT f.status AS s, f.spec AS spec, f.by_user AS by_user, f.for_user AS for_user FROM feedback f WHERE " + where.join(" AND ")).all(...args)) {
    counts.all++;
    if (FB_OPEN.includes(r.s)) counts.open++;
    if (r.s === "done") counts.done++;
    if (fbOwner(r) === user.username) { if (r.s === "wait") counts.mineWait++; else if (r.s === "live") counts.mineLive++; }
    if (dev && ((r.s === "wait" && !r.spec) || r.s === "agreed")) counts.queue++;
  }
  // 范围：mine = 我提的（页签「待我确认 / 待我验收」再配 status）；queue = 开发者的待办（还没写确认卡的新意见 + 已确认待开发）
  const scope = fbText(sp.get("scope"), 12);
  if (scope === "mine") { where.push("((f.for_user = '' AND f.by_user = ?) OR f.for_user = ?)"); args.push(user.username, user.username); }
  else if (scope === "queue" && dev) where.push("((f.status = 'wait' AND f.spec = '') OR f.status = 'agreed')");
  const want = String(sp.get("status") || "").split(",").map((s) => s.trim()).filter((s) => FB_STATUS[s]);
  if (want.length) { where.push("f.status IN (" + want.map(() => "?").join(",") + ")"); args.push(...want); }
  const kind = fbText(sp.get("kind"), 12);
  if (FB_KINDS[kind]) { where.push("f.kind = ?"); args.push(kind); }
  const module = fbText(sp.get("module"), 24);   // 注意「整个工作台 / 其他」的键就是空串：不带参数 = 不筛，带了 module= 才筛
  if (sp.has("module") && module in FB_MODULE_LABEL) { where.push("f.module = ?"); args.push(module); }
  const q = fbText(sp.get("q"), 60);
  if (q) {
    const like = "%" + q.replace(/[\\%_]/g, "\\$0") + "%";
    where.push("(f.title LIKE ? ESCAPE '\\' OR f.body LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  const rows = db.prepare("SELECT f.*, (SELECT COUNT(*) FROM feedback_notes n WHERE n.fid = f.id AND n.kind = 'msg') AS n_notes, " + FB_NATTS_SQL +
    " FROM feedback f WHERE " + where.join(" AND ") + " ORDER BY " + FB_ORDER_SQL + " LIMIT 300").all(...args);
  return { ok: true, counts, items: rows.map((f) => fbView(f, user, f.n_notes, f.n_atts, f.n_imgs)) };
}

function fbCreate(b, user) {
  const admin = user.role === "admin";
  const kind = fbText(b.kind, 12);
  if (!FB_KINDS[kind]) throw fbErr(400, "请选一个类型（新想法 / 改进 / 问题）");
  const module = fbText(b.module, 24);
  if (!(module in FB_MODULE_LABEL)) throw fbErr(400, "板块不对，请从下拉里选");
  const title = fbText(b.title, FB_LIM.title);
  if (!title) throw fbErr(400, "请先用一句话说明");
  const body = fbText(b.body, FB_LIM.body);
  const hope = FB_HOPES[b.hope] ? b.hope : "later";
  let forUser = "", forName = "";
  if (admin && b.forUser) {   // 替别人提交：只能选已有的账号，提出人 = 那个人，之后由他确认、验收
    forUser = fbText(b.forUser, 40);
    const u = forUser && forUser !== user.username ? db.prepare("SELECT display_name FROM users WHERE username = ? AND enabled = 1").get(forUser) : null;
    if (!u) throw fbErr(400, "替谁提交：这个账号不存在或已停用");
    forName = u.display_name;
  }
  const atts = fbAttsIn(b.atts);
  if (fbTooFast(user, "create", FB_THROTTLE_MS)) throw fbErr(429, "刚提交过一条，稍等几秒再提交");
  const now = Date.now(), label = versionInfo().label;
  let id;
  impTransaction(() => {   // 意见 + 第一条记录 + 截图一起写（与 AI 导入共用同一个事务小函数）
    id = Number(db.prepare("INSERT INTO feedback (kind, module, title, body, hope, status, ver, by_user, by_name, for_user, for_name, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'wait', ?, ?, ?, ?, ?, ?, ?)")
      .run(kind, module, title, body, hope, label, user.username, user.display_name, forUser, forName, now, now).lastInsertRowid);
    fbNote(id, "sys", forName ? "提交了意见（" + user.display_name + " 替 " + forName + " 提交）" : "提交了意见", user, now);
    fbAttSave(id, null, atts, user, now);
  });
  return Object.assign({ ok: true }, fbDetail(fbLoad(id), user));
}

// 状态变化的说法：时间线里读出来是一句人话（「王主任 确认了需求，可以照这个做」）
function fbMoveText(f, to, byOwner, note, liveVer, liveNote) {
  const tail = note ? "：" + note : "";
  if (to === "agreed") return byOwner ? "确认了需求，可以照这个做" : "确认为需求" + tail;
  if (to === "doing") return (f.status === "live" ? "验收没通过，退回继续做" : "开始做") + tail;
  if (to === "live") return "已经上线" + (liveVer ? "（" + liveVer + "）" : "") + (liveNote ? "：" + liveNote : "") + tail;
  if (to === "done") return "验收通过" + tail;
  if (to === "hold") return "先放一放（暂缓）" + tail;
  if (to === "drop") return "不做了" + tail;
  if (to === "wait") return "需要提出人再确认一下" + tail;
  return (FB_STATUS[f.status] || f.status) + " → " + (FB_STATUS[to] || to) + tail;
}

async function handleFeedbackApi(req, res, url, pathname, user, ip) {
  const refuse = (code, error) => json(res, code, { ok: false, error });
  try {
    if (req.method === "GET" && pathname === "/api/feedback/meta") {
      const pairs = (o) => Object.entries(o).map(([key, label]) => ({ key, label }));
      return json(res, 200, { ok: true, kinds: pairs(FB_KINDS), hopes: pairs(FB_HOPES), statuses: pairs(FB_STATUS), open: FB_OPEN,
        modules: FB_MODULES.map(([key, label]) => ({ key, label })), limits: FB_LIM, attMax: FB_ATT.max,
        docMax: FB_ATT.docMax, docSize: FB_ATT.docSize, docTypes: Object.entries(FB_ATT.docs).map(([ext, d]) => ({ ext, label: d.label })),
        version: versionInfo(), cap: fbCap(user) });
    }
    if (req.method === "GET" && pathname === "/api/feedback/count") return json(res, 200, fbCount(user));
    if (req.method === "GET" && pathname === "/api/feedback") return json(res, 200, fbList(url.searchParams, user));
    if (req.method === "POST" && pathname === "/api/feedback") return json(res, 200, fbCreate(await readBody(req, FB_BODY_MAX), user));

    let m = /^\/api\/feedback\/atts\/(\d+)$/.exec(pathname);
    if (m) {
      if (req.method !== "GET") return refuse(404, "接口不存在");
      const a = db.prepare("SELECT a.id, a.name, a.mime, a.thumb, a.data, f.deleted_at, f.by_user, f.for_user FROM feedback_atts a JOIN feedback f ON f.id = a.fid WHERE a.id = ?").get(Number(m[1]));
      if (!a || a.deleted_at) return refuse(404, "这个附件不存在");
      if (user.role !== "admin" && a.by_user !== user.username && a.for_user !== user.username) return refuse(403, "这条意见只有提出人和管理员能看");
      const doc = !/^image\//.test(a.mime);
      const buf = Buffer.from(doc || url.searchParams.get("p") === "full" ? a.data : a.thumb);   // 不带 p = 缩略图（列表、对话流里用）；参考文件没有缩略图，取到的就是文件本身
      const head = { "Content-Type": a.mime, "Content-Length": buf.length, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" };
      if (doc) {
        // 参考文件一律当「附件」下发：浏览器只下载、不打开（上传的文档里可能带脚本）。文件名可能有中文，按 RFC 5987 的写法编码，另给一个纯英文的兜底名
        const fn = encodeURIComponent(a.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
        head["Content-Disposition"] = 'attachment; filename="feedback-att-' + a.id + "." + (fbExtOf(a.name) || "bin") + '"; filename*=UTF-8' + "''" + fn;
      }
      res.writeHead(200, head);
      res.end(buf);
      return;
    }
    m = /^\/api\/feedback\/(\d+)(?:\/(notes|status|spec|edit))?$/.exec(pathname);
    if (!m) return refuse(404, "接口不存在");
    const f = fbLoad(m[1]);
    if (!f || f.deleted_at) return refuse(404, "这条意见不存在（可能已经被删除）");
    if (!fbCanSee(f, user)) return refuse(403, "这条意见只有提出人和管理员能看");
    const act = m[2] || "", dev = fbIsDev(user), owner = fbIsOwner(f, user);
    if (req.method === "GET" && !act) return json(res, 200, Object.assign({ ok: true }, fbDetail(f, user)));
    if (req.method === "DELETE" && !act) {
      if (!(dev || (owner && f.status === "wait" && !db.prepare("SELECT 1 FROM feedback_notes WHERE fid = ? AND kind = 'msg' LIMIT 1").get(f.id)))) {
        return refuse(403, "已经有人回复过，这条意见不能自己撤回了");
      }
      db.prepare("UPDATE feedback SET deleted_at = ?, updated_at = ? WHERE id = ?").run(Date.now(), Date.now(), f.id);
      writeAudit(user, "feedback_delete", "#" + f.id + " " + f.title.slice(0, 80), ip);
      return json(res, 200, { ok: true, id: f.id });
    }
    if (req.method !== "POST") return refuse(404, "接口不存在");
    const b = await readBody(req, FB_BODY_MAX), now = Date.now();

    // 留言（可以带截图）。谁能看到这条意见，谁就能留言
    if (act === "notes") {
      const body = fbText(b.body, FB_LIM.note), atts = fbAttsIn(b.atts);
      if (!body && !atts.length) return refuse(400, "写点什么或者贴张图再发送");
      if (fbTooFast(user, "note", Math.round(FB_THROTTLE_MS / 4))) return refuse(429, "发得太快了，稍等一下再发");
      impTransaction(() => {
        const r = db.prepare("INSERT INTO feedback_notes (fid, kind, body, by_user, by_name, at) VALUES (?, 'msg', ?, ?, ?, ?)").run(f.id, body, user.username, user.display_name, now);
        fbAttSave(f.id, Number(r.lastInsertRowid), atts, user, now);
        db.prepare("UPDATE feedback SET updated_at = ? WHERE id = ?").run(now, f.id);
      });
      return json(res, 200, Object.assign({ ok: true }, fbDetail(fbLoad(f.id), user)));
    }
    if (act === "status") {
      const to = fbText(b.to, 12);
      if (!FB_STATUS[to]) return refuse(400, "没有这个状态");
      if (to === f.status) return refuse(400, "这条意见已经在「" + FB_STATUS[to] + "」了");
      if (!fbMoves(f, user).includes(to)) return refuse(403, dev ? "不能从「" + FB_STATUS[f.status] + "」直接改成「" + FB_STATUS[to] + "」" : "当前状态（" + FB_STATUS[f.status] + "）下你不用操作，等开发者处理就行");
      const note = fbText(b.note, FB_LIM.note), liveNote = fbText(b.liveNote, FB_LIM.liveNote);
      if (to === "drop" && !note) return refuse(400, "标成「不做」要写一下原因");
      const label = versionInfo().label;
      const liveVer = to === "live" && label !== "开发版" ? label : "";   // 本地开发没有版本号，记录里就不带
      db.prepare("UPDATE feedback SET status = ?, live_ver = ?, live_note = ?, updated_at = ? WHERE id = ?").run(to, liveVer || f.live_ver, liveNote || (to === "live" ? "" : f.live_note), now, f.id);
      fbNote(f.id, "sys", fbMoveText(f, to, owner && !dev, note, liveVer, liveNote), user, now);
      return json(res, 200, Object.assign({ ok: true }, fbDetail(fbLoad(f.id), user)));
    }
    // 需求确认卡：开发者把「我理解的需求」写下来，提出人看过点头才算数。已经确认过的卡改了内容 → 退回「待确认」重新确认
    if (act === "spec") {
      if (!dev) return refuse(403, "需求确认卡只有开发者能写");
      const spec = fbText(b.spec, FB_LIM.spec);
      if (spec === f.spec) return json(res, 200, Object.assign({ ok: true, changed: false }, fbDetail(f, user)));
      const reopen = f.status === "agreed";
      db.prepare("UPDATE feedback SET spec = ?, status = ?, updated_at = ? WHERE id = ?").run(spec, reopen ? "wait" : f.status, now, f.id);
      fbNote(f.id, "sys", reopen ? "改了需求确认卡，请提出人重新确认" : (f.spec ? "改了需求确认卡" : "写了需求确认卡"), user, now);
      return json(res, 200, Object.assign({ ok: true, changed: true, reopened: reopen }, fbDetail(fbLoad(f.id), user)));
    }
    // 改内容：还没写确认卡、没开始处理的时候，提出人自己（或开发者）可以改
    if (act === "edit") {
      if (!(f.status === "wait" && !f.spec && (dev || owner))) return refuse(403, "已经开始处理的内容不能改了，有补充请在下面留言");
      const title = fbText(b.title, FB_LIM.title);
      if (!title) return refuse(400, "标题不能是空的");
      const kind = FB_KINDS[fbText(b.kind, 12)] ? fbText(b.kind, 12) : f.kind;
      const module = fbText(b.module, 24) in FB_MODULE_LABEL ? fbText(b.module, 24) : f.module;
      const hope = FB_HOPES[b.hope] ? b.hope : f.hope;
      db.prepare("UPDATE feedback SET title = ?, body = ?, kind = ?, module = ?, hope = ?, updated_at = ? WHERE id = ?")
        .run(title, fbText(b.body, FB_LIM.body), kind, module, hope, now, f.id);
      fbNote(f.id, "sys", "改了意见的内容", user, now);
      return json(res, 200, Object.assign({ ok: true }, fbDetail(fbLoad(f.id), user)));
    }
    return refuse(404, "接口不存在");
  } catch (e) {
    if (e && e.status) return refuse(e.status, e.message);
    if (/^body too large$/.test(String((e && e.message) || e))) return refuse(413, "一次带的附件太多了，少带几个再提交");
    if (/body too large|JSON|Unexpected/.test(String((e && e.message) || e))) return refuse(400, "提交的内容不对（太大或格式有误）");
    throw e;
  }
}

/* ================= HTTP 服务器 ================= */
// 考勤扫描件识别：只给它现成的东西（数据库、导入通道里的那几个函数、代码表、每日出勤名单），规则不在两边各写一份
const OCR = createOcr({
  db, json, readBody, writeAudit, impTransaction, impRun, kqNameIndex, kqTeamsBefore, kqLeavesOf, kqEnrollRun, kqEnrollAudit, impRemirrorAll, kaoqinMod: IMPORT_MODULES.kaoqin,
  kqRosterSource: loadWorkhourSource, kqInfer: kqInferFields,
  dataDir: DATA_DIR, pythonExe: resolvePythonExe, knownCodes: KAOQIN_KNOWN_CODES, normCode: kqNormCode, otRe: KAOQIN_OT_RE,
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;
  const ip = getClientIp(req);
  const httpsReq = isHttpsReq(req);

  try {
    /* ---------- 1. 公开接口（无需登录） ---------- */
    if (req.method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    // 统一操控台桥接脚本（公开静态资源，不含任何业务数据）
    if (req.method === "GET" && pathname === "/assets/shell-bridge.js") {
      const js = fs.readFileSync(path.join(__dirname, "assets", "shell-bridge.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(js);
      return;
    }

    // 新版外观的共用主题（公开静态资源，不含任何业务数据；不缓存，改了三个页面一起生效）
    if (req.method === "GET" && pathname === "/assets/v2-theme.css") {
      const css = fs.readFileSync(path.join(__dirname, "assets", "v2-theme.css"), "utf8");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" });
      res.end(css);
      return;
    }

    // 新版外观的共用脚本：外观设置（浅色 / 深色 / 跟随系统、表格密度）的读取与同步；公开静态资源，不含业务数据
    if (req.method === "GET" && pathname === "/assets/v2-appearance.js") {
      const js = fs.readFileSync(path.join(__dirname, "assets", "v2-appearance.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(js);
      return;
    }

    // 「人名更正」的弹窗脚本：工时核对页和报废页共用（公开静态资源，不含业务数据）
    if (req.method === "GET" && pathname === "/assets/name-fix.js") {
      const js = fs.readFileSync(path.join(__dirname, "assets", "name-fix.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(js);
      return;
    }

    // 姓名输入框自动补全的候选脚本：工时核对 / 考勤统计 / 综合录入三个页面共用（公开静态资源，不含业务数据）
    if (req.method === "GET" && pathname === "/assets/name-complete.js") {
      const js = fs.readFileSync(path.join(__dirname, "assets", "name-complete.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(js);
      return;
    }

    // 板块登记表：两个工作台的侧栏从它取板块的简称 / 全称（公开静态资源，不含业务数据）
    if (req.method === "GET" && pathname === "/assets/modules.js") {
      const js = fs.readFileSync(path.join(__dirname, "assets", "modules.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(js);
      return;
    }

    // 意见反馈的提醒宠物：两个工作台共用的脚本（公开静态资源，不含业务数据；数据由工作台转交）
    // 这份脚本七万多字节，出口带宽紧，浏览器认 gzip 就压着发（其它几个静态脚本都小，不用）
    if (req.method === "GET" && pathname === "/assets/feedback-pet.js") {
      const file = path.join(__dirname, "assets", "feedback-pet.js");
      const js = fs.readFileSync(file, "utf8");
      const headers = { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" };
      const gz = gzipIfAccepted(res, js, "feedback-pet.js:" + Math.round(fs.statSync(file).mtimeMs) + ":" + js.length);   // 按文件修改时间记：本地改了文件（哪怕长度没变）也不会发旧的压缩结果
      if (gz) { headers["Content-Encoding"] = "gzip"; headers.Vary = "Accept-Encoding"; headers["Content-Length"] = gz.length; res.writeHead(200, headers); res.end(gz); return; }
      res.writeHead(200, headers);
      res.end(js);
      return;
    }

    if (req.method === "GET" && pathname === "/api/health") {
      const check = db.prepare("SELECT 1 AS ok").get();
      json(res, 200, {
        ok: Boolean(check && check.ok === 1),
        port: PORT,
        pid: process.pid,
        version: VERSION_INFO.commit,
        versionLabel: VERSION_LABEL,
        branch: VERSION_INFO.branch,
        deployedAt: VERSION_INFO.deployedAt,
        uptimeSec: Math.floor((Date.now() - START_TS) / 1000),
        tool: { sha256: toolSha(), url: TOOL_URL },        // 导入工具的指纹：tools/ledger-import.js 用它判断手里的文件是不是线上这一份
      });
      return;
    }

    // AI 数据导入接口文档：免登录只读（纯说明文字与字段定义，不含任何业务数据或凭据）
    if (req.method === "GET" && pathname === "/api-docs") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(apiDocsHtml());
      return;
    }

    // 文档的纯文本版（命令行里的 AI 助手读它：tools/ledger-import.js guide 打印的就是这份）
    if (req.method === "GET" && pathname === "/api-docs.md") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(docToMarkdown(apiDocsHtml()));
      return;
    }

    // 导入工具本身：免登录下载（源码本来就在公开仓库里），AI 助手不需要拿到仓库
    if (req.method === "GET" && pathname === TOOL_URL) {
      let js;
      try { js = fs.readFileSync(TOOL_FILE); } catch (e) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "Content-Disposition": "attachment; filename=\"ledger-import.js\"", "X-Robots-Tag": "noindex" });
      res.end(js);
      return;
    }

    if (req.method === "GET" && pathname === "/login") {
      const u = getAuthUser(req);
      if (u) {
        res.writeHead(302, { Location: "/" });
        res.end();
        return;
      }
      const html = fs.readFileSync(path.join(__dirname, "login.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    // 新版管理后台已并入新版工作台（2026-12-07）：直接打开 /admin-v2 也落到工作台里（管理页面列在工作台左侧栏），
    // 没登录时由下面的登录校验送去登录页。只有「要嵌进工作台里的那一页」和演示模式还在这里原样下发：
    // 页面是纯静态文件、不含任何数据；带了 Authorization 头（导入令牌）的请求不走这里，照旧落到下面的登录校验被 302：导入令牌不能浏览任何页面。
    //   · embed=1 —— 工作台内容区里嵌的那一页（各管理页面）；
    //   · demo=1 —— 演示模式（示例数据在内存里，不登录、不写任何东西），留作独立展示用。
    const v2AdminQuery = url.searchParams;
    if (req.method === "GET" && pathname === "/admin-v2" && !req.headers.authorization &&
        (v2AdminQuery.get("embed") === "1" || v2AdminQuery.get("demo") === "1")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(fs.readFileSync(path.join(__dirname, "admin-v2.html"), "utf8"));
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      const limit = checkLoginRateLimit(ip);
      if (!limit.ok) return json(res, 429, { ok: false, error: limit.error });
      const { username, password, remember } = await readBody(req, 64 * 1024);
      const uname = String(username || "").trim();
      const pass = String(password || "");
      if (!uname || !pass) return json(res, 400, { ok: false, error: "请输入账号和密码" });
      const user = db.prepare("SELECT id, username, display_name, role, pass_hash, enabled FROM users WHERE username = ?").get(uname);
      if (!user || !user.enabled || !verifyPassword(pass, user.pass_hash)) {
        recordLoginFail(ip);
        writeAudit({ username: uname, role: "" }, "login_fail", user && !user.enabled ? "账号已禁用" : "密码错误或账号不存在", ip);
        return json(res, 401, { ok: false, error: user && !user.enabled ? "该账号已被禁用，请联系管理员" : "账号或密码错误" });
      }
      clearLoginFail(ip);
      db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(Date.now(), user.id);
      writeAudit(user, "login_ok", remember ? "记住登录30天" : "普通会话", ip);
      const cookie = makeSessionCookie(user, Boolean(remember), httpsReq);
      json(res, 200, {
        ok: true,
        user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role },
      }, { "Set-Cookie": cookie });
      return;
    }

    /* ---------- 2. 登录态校验 ---------- */
    const currentUser = getAuthUser(req) || getTokenPrincipal(req);
    if (!currentUser) {
      if (pathname.startsWith("/api/")) {
        // 带了令牌却没通过：单独说明，方便导入工具一眼看出是令牌的问题
        if (req.headers.authorization) return json(res, 401, { ok: false, error: "导入令牌无效、已过期或已被吊销" });
        return json(res, 401, { ok: false, error: "未登录或登录已过期，请重新登录" });
      }
      const next = encodeURIComponent(req.url || "/");
      res.writeHead(302, { Location: `/login?next=${next}` });
      res.end();
      return;
    }
    // 导入令牌只开放导入接口：不能浏览页面、不能进管理后台、不能改密码
    if (currentUser.token && !(pathname.startsWith("/api/import/") || pathname === "/api/auth/me")) {
      if (pathname.startsWith("/api/")) return json(res, 403, { ok: false, error: "导入令牌只能调用 /api/import/* 接口" });
      res.writeHead(302, { Location: "/login" });
      res.end();
      return;
    }

    // 已登录：直接打开 /admin-v2（旧书签、旧后台里的「打开新版」等）落到工作台里的「系统管理」，原来带的参数一起带过去。
    // 是不是管理员由工作台和管理接口自己拦。（工作台 2026-12-17 起在 /，见 PAGE 表）
    if (req.method === "GET" && pathname === "/admin-v2") {
      res.writeHead(302, { Location: "/#/admin-v2" + url.search, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    /* ---------- 3. 个人认证接口（任意已登录用户） ---------- */
    if (req.method === "GET" && pathname === "/api/auth/me") {
      json(res, 200, { ok: true, user: currentUser, version: versionInfo() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/logout") {
      writeAudit(currentUser, "logout", "", ip);
      json(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(httpsReq) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/auth/password") {
      const { oldPassword, newPassword } = await readBody(req, 64 * 1024);
      const np = String(newPassword || "");
      if (np.length < 6) return json(res, 400, { ok: false, error: "新密码长度不能少于 6 位" });
      const row = db.prepare("SELECT id, username, display_name, role, pass_hash FROM users WHERE id = ?").get(currentUser.id);
      if (!row || !verifyPassword(String(oldPassword || ""), row.pass_hash)) {
        return json(res, 400, { ok: false, error: "原密码不正确" });
      }
      const newHash = hashPassword(np);
      db.prepare("UPDATE users SET pass_hash = ?, updated_at = ? WHERE id = ?").run(newHash, Date.now(), currentUser.id);
      writeAudit(currentUser, "change_password", "自主修改密码", ip);
      const cookie = makeSessionCookie(Object.assign({}, row, { pass_hash: newHash }), true, httpsReq);
      json(res, 200, { ok: true }, { "Set-Cookie": cookie });
      return;
    }

    /* ---------- 3.5 姓名输入自动补全的候选（任意已登录用户） ----------
       考勤名册各月份的人按名字归并（nfKqIndex，同名后缀去掉），给页面上带 data-nc 的姓名输入框出候选。
       只读、不含任何考勤记录；谁都要打名字，登录即可用，不要求管理员。cur = 当月名册里有没有这个人。 */
    if (req.method === "GET" && pathname === "/api/names/people") {
      const now = new Date();
      const ym = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
      const people = [...nfKqIndex().values()].map((a) => ({ name: a.name, grp: a.grp, gc: a.gc, gw: a.gw, months: a.months.size, cur: a.months.has(ym) }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      json(res, 200, { ok: true, month: ym, people });
      return;
    }

    /* ---------- 4. 管理员页面与接口（仅 admin） ---------- */
    if (pathname === "/admin" || pathname.startsWith("/api/admin/")) {
      if (currentUser.role !== "admin") {
        if (pathname === "/admin") {
          res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h3>403 无权限访问管理后台（需要管理员角色）</h3><p><a href='/'>返回首页</a></p>");
          return;
        }
        return json(res, 403, { ok: false, error: "无权限：仅管理员可执行此操作" });
      }

      if (req.method === "GET" && pathname === "/admin") {
        const html = injectShellBridge(fs.readFileSync(path.join(__dirname, "admin.html"), "utf8"));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && pathname === "/api/admin/users") {
        const users = db.prepare("SELECT id, username, display_name, role, enabled, created_at, updated_at, last_login_at FROM users ORDER BY id ASC").all();
        json(res, 200, { ok: true, users });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/users") {
        const { username, display_name, role, password } = await readBody(req, 64 * 1024);
        const u = String(username || "").trim();
        const dn = String(display_name || u).trim();
        const r = String(role || "editor").trim();
        const p = String(password || "");
        if (!/^[a-zA-Z0-9._-]{2,32}$/.test(u)) return json(res, 400, { ok: false, error: "账号仅支持 2-32 位字母、数字、._-" });
        if (!VALID_ROLES.has(r)) return json(res, 400, { ok: false, error: "无效角色" });
        if (p.length < 6) return json(res, 400, { ok: false, error: "密码至少 6 位" });
        const dup = db.prepare("SELECT 1 FROM users WHERE username = ?").get(u);
        if (dup) return json(res, 400, { ok: false, error: `账号「${u}」已存在` });
        const now = Date.now();
        db.prepare("INSERT INTO users (username, display_name, role, pass_hash, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
          .run(u, dn, r, hashPassword(p), now, now);
        writeAudit(currentUser, "user_create", `创建账号 ${u} (${r})`, ip);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/users/update") {
        const { id, display_name, role, enabled, password } = await readBody(req, 64 * 1024);
        const uid = Number(id);
        const target = db.prepare("SELECT id, username, role, enabled FROM users WHERE id = ?").get(uid);
        if (!target) return json(res, 404, { ok: false, error: "用户不存在" });
        const newRole = role ? String(role) : target.role;
        const newEnabled = typeof enabled === "boolean" ? (enabled ? 1 : 0) : target.enabled;
        if (!VALID_ROLES.has(newRole)) return json(res, 400, { ok: false, error: "无效角色" });
        if (target.role === "admin" && target.enabled === 1 && (newRole !== "admin" || newEnabled !== 1)) {
          const adminCnt = db.prepare("SELECT count(*) AS n FROM users WHERE role = 'admin' AND enabled = 1").get().n;
          if (adminCnt <= 1) return json(res, 400, { ok: false, error: "必须至少保留一个启用的管理员账号" });
        }
        const now = Date.now();
        if (password && String(password).length > 0) {
          if (String(password).length < 6) return json(res, 400, { ok: false, error: "重置密码至少 6 位" });
          db.prepare("UPDATE users SET display_name = ?, role = ?, enabled = ?, pass_hash = ?, updated_at = ? WHERE id = ?")
            .run(String(display_name || target.username).trim(), newRole, newEnabled, hashPassword(String(password)), now, uid);
        } else {
          db.prepare("UPDATE users SET display_name = ?, role = ?, enabled = ?, updated_at = ? WHERE id = ?")
            .run(String(display_name || target.username).trim(), newRole, newEnabled, now, uid);
        }
        writeAudit(currentUser, "user_update", `修改 ${target.username}: role=${newRole} enabled=${newEnabled}${password ? " +重置密码" : ""}`, ip);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/users/delete") {
        const { id } = await readBody(req, 64 * 1024);
        const uid = Number(id);
        if (uid === currentUser.id) return json(res, 400, { ok: false, error: "不能删除当前登录账号" });
        const target = db.prepare("SELECT id, username, role, enabled FROM users WHERE id = ?").get(uid);
        if (!target) return json(res, 404, { ok: false, error: "用户不存在" });
        if (target.role === "admin" && target.enabled === 1) {
          const adminCnt = db.prepare("SELECT count(*) AS n FROM users WHERE role = 'admin' AND enabled = 1").get().n;
          if (adminCnt <= 1) return json(res, 400, { ok: false, error: "不能删除最后一个管理员账号" });
        }
        db.prepare("DELETE FROM users WHERE id = ?").run(uid);
        writeAudit(currentUser, "user_delete", `删除账号 ${target.username}`, ip);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/api/admin/audit") {
        const limit = Math.min(Number(url.searchParams.get("limit")) || 120, 500);
        const logs = db.prepare("SELECT id, ts, username, role, action, detail, ip FROM audit_logs ORDER BY id DESC LIMIT ?").all(limit);
        json(res, 200, { ok: true, logs });
        return;
      }

      /* ----- 导入令牌（给 AI 导入工具用的凭据；见「导入令牌」一节） ----- */
      if (req.method === "GET" && pathname === "/api/admin/tokens") {
        const tokens = db.prepare("SELECT id, name, prefix, scopes, created_by, created_at, expires_at, last_used_at, revoked_at FROM api_tokens ORDER BY id DESC").all();
        json(res, 200, { ok: true, tokens });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tokens") {
        const { name, scopes, expiresInDays } = await readBody(req, 64 * 1024);
        const nm = String(name || "").trim();
        if (!nm || nm.length > 30) return json(res, 400, { ok: false, error: "令牌名称不能为空，且不超过 30 字" });
        // 范围按板块（IMPORT_GROUPS）勾选，存的是板块名
        const sc = [...new Set((Array.isArray(scopes) ? scopes : []).map((s) => String(s)))].filter((s) => IMPORT_GROUPS.some((g) => g.key === s));
        if (!sc.length) return json(res, 400, { ok: false, error: "请至少勾选一个可导入的板块" });
        const days = expiresInDays === 0 || expiresInDays === "0" ? 0 : Number(expiresInDays);
        if (days !== 0 && !(Number.isInteger(days) && days >= 1 && days <= 3650)) return json(res, 400, { ok: false, error: "有效期无效（0 = 永不过期，否则为 1~3650 天）" });
        const token = TOKEN_PREFIX + crypto.randomBytes(24).toString("base64url");
        const now = Date.now();
        const expiresAt = days ? now + days * 86400000 : null;
        const info = db.prepare("INSERT INTO api_tokens (name, token_hash, prefix, scopes, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(nm, sha256hex(token), token.slice(0, 10) + "…", JSON.stringify(sc), currentUser.username, now, expiresAt);
        const scNames = sc.map((k) => IMPORT_GROUPS.find((g) => g.key === k).label);
        writeAudit(currentUser, "token_create", `生成导入令牌「${nm}」 可导入板块: ${scNames.join(" / ")} · ${days ? days + " 天" : "长期有效"}`, ip);
        // 明文只在这一刻返回一次，库里只有哈希
        json(res, 200, { ok: true, token, tokenInfo: { id: Number(info.lastInsertRowid), name: nm, scopes: sc, expires_at: expiresAt } });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/tokens/revoke") {
        const { id } = await readBody(req, 64 * 1024);
        const t = db.prepare("SELECT id, name, revoked_at FROM api_tokens WHERE id = ?").get(Number(id));
        if (!t) return json(res, 404, { ok: false, error: "令牌不存在" });
        if (!t.revoked_at) db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ?").run(Date.now(), t.id);
        writeAudit(currentUser, "token_revoke", `吊销导入令牌「${t.name}」`, ip);
        json(res, 200, { ok: true });
        return;
      }

      /* 修改已有令牌的可导入板块：新增了板块（或要收回某个板块）时不用换令牌，用它配置的 AI 助手不用重新接入。
         令牌明文和哈希都不动，只改范围；下一次请求就按新范围校验（每个请求都现读库，没有缓存） */
      if (req.method === "POST" && pathname === "/api/admin/tokens/scopes") {
        const { id, scopes } = await readBody(req, 64 * 1024);
        const t = db.prepare("SELECT id, name, scopes, revoked_at FROM api_tokens WHERE id = ?").get(Number(id));
        if (!t) return json(res, 404, { ok: false, error: "令牌不存在" });
        if (t.revoked_at) return json(res, 400, { ok: false, error: "这个令牌已经吊销，不能再修改" });
        const sc = [...new Set((Array.isArray(scopes) ? scopes : []).map((s) => String(s)))].filter((s) => IMPORT_GROUPS.some((g) => g.key === s));
        if (!sc.length) return json(res, 400, { ok: false, error: "请至少勾选一个可导入的板块" });
        // 早期令牌的范围里可能是模块名（如 xldays），比对时先换成它所属的板块
        const groupKeyOf = (k) => IMPORT_GROUP_OF.get(k) || k;
        const groupName = (k) => { const g = IMPORT_GROUPS.find((x) => x.key === k); return g ? g.label : k; };
        let old = [];
        try { old = JSON.parse(t.scopes) || []; } catch (e) {}
        const oldKeys = old.map(groupKeyOf), newKeys = sc.map(groupKeyOf);
        const added = newKeys.filter((k) => !oldKeys.includes(k)), removed = oldKeys.filter((k) => !newKeys.includes(k));
        if (!added.length && !removed.length) return json(res, 200, { ok: true, changed: false, token: { id: t.id, name: t.name, scopes: sc }, added: [], removed: [] });
        db.prepare("UPDATE api_tokens SET scopes = ? WHERE id = ?").run(JSON.stringify(sc), t.id);
        writeAudit(currentUser, "token_scopes", `修改导入令牌「${t.name}」可导入板块: ${sc.map(groupName).join(" / ")}` + (added.length ? `（新增：${added.map(groupName).join(" / ")}）` : "") + (removed.length ? `（移除：${removed.map(groupName).join(" / ")}）` : ""), ip);
        json(res, 200, { ok: true, changed: true, token: { id: t.id, name: t.name, scopes: sc }, added, removed });
        return;
      }

      if (req.method === "GET" && pathname === "/api/admin/system") {
        const dbStat = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH) : null;
        const sqliteVer = db.prepare("SELECT sqlite_version() AS v").get().v;
        const mem = process.memoryUsage();
        const backups = listFilesSorted(BACKUP_DIR, (f) => f.endsWith(".db")).slice(0, 30);
        const deploying = fs.existsSync(DEPLOY_LOCK);
        json(res, 200, {
          ok: true,
          version: versionInfo(),
          runtime: {
            node: process.version,
            sqlite: sqliteVer,
            pid: process.pid,
            port: PORT,
            host: HOST,
            uptimeSec: Math.floor((Date.now() - START_TS) / 1000),
            rssMB: +(mem.rss / 1048576).toFixed(1),
            dbPath: DB_PATH,
            dbSizeMB: dbStat ? +(dbStat.size / 1048576).toFixed(2) : 0,
            canOnlineUpdate: fs.existsSync(DEPLOY_SCRIPT),
            deploying,
            onlineCheck: fs.existsSync(path.join(GIT_REPO_DIR, ".git")),
          },
          backups,
          releases: releaseList(),
        });
        return;
      }

      // 检查 GitHub 上是否有比线上更新的提交（结果缓存 5 分钟；force=1 立即重新检查）
      if (req.method === "GET" && pathname === "/api/admin/update/check") {
        const r = await checkRemoteUpdate(url.searchParams.get("force") === "1");
        json(res, 200, Object.assign({ ok: true }, r));
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/backup") {
        const b = createHotBackup("manual");
        writeAudit(currentUser, "db_backup", `${b.filename} (${(b.size / 1048576).toFixed(2)}MB)`, ip);
        json(res, 200, { ok: true, backup: b });
        return;
      }

      if (req.method === "GET" && pathname === "/api/admin/backup/download") {
        const file = String(url.searchParams.get("file") || "");
        if (!/^[a-zA-Z0-9._-]+\.db$/.test(file)) return json(res, 400, { ok: false, error: "非法文件名" });
        const fp = path.join(BACKUP_DIR, file);
        if (!fs.existsSync(fp)) return json(res, 404, { ok: false, error: "备份文件不存在" });
        const st = fs.statSync(fp);
        writeAudit(currentUser, "db_backup_download", file, ip);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${file}"`,
          "Content-Length": st.size,
          "Cache-Control": "no-store",
        });
        fs.createReadStream(fp).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/update") {
        if (fs.existsSync(DEPLOY_LOCK)) return json(res, 409, { ok: false, error: "已有更新任务正在执行，请稍候查看日志" });
        const info = triggerDetachedScript(DEPLOY_SCRIPT);
        writeAudit(currentUser, "online_update", `触发 GitHub 在线更新 (${info.mode})`, ip);
        json(res, 200, { ok: true, info });
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/rollback") {
        if (fs.existsSync(DEPLOY_LOCK)) return json(res, 409, { ok: false, error: "已有更新任务正在执行，请稍候" });
        const body = await readBody(req, 16 * 1024);
        const target = body.release ? String(body.release) : "";
        if (target && !/^[a-zA-Z0-9._-]+$/.test(target)) return json(res, 400, { ok: false, error: "非法版本号" });
        const info = triggerDetachedScript(ROLLBACK_SCRIPT, target ? [target] : []);
        writeAudit(currentUser, "online_rollback", `触发版本回滚 ${target || "(上一版)"}`, ip);
        json(res, 200, { ok: true, info });
        return;
      }

      if (req.method === "GET" && pathname === "/api/admin/update/log") {
        let text = "";
        if (fs.existsSync(DEPLOY_LOG)) {
          const buf = fs.readFileSync(DEPLOY_LOG, "utf8");
          text = buf.length > 30000 ? buf.slice(-30000) : buf;
        }
        json(res, 200, { ok: true, deploying: fs.existsSync(DEPLOY_LOCK), log: text, version: versionInfo() });
        return;
      }

      // 受保护的数据库迁移恢复端点（仅 ALLOW_DB_RESTORE=1 时启用）
      if (req.method === "POST" && pathname === "/api/admin/restore-db") {
        if (!ALLOW_DB_RESTORE) return json(res, 403, { ok: false, error: "未开启数据库恢复开关" });
        const chunks = [];
        let total = 0;
        for await (const c of req) {
          chunks.push(c);
          total += c.length;
          if (total > 80 * 1024 * 1024) return json(res, 413, { ok: false, error: "文件过大" });
        }
        const buf = Buffer.concat(chunks);
        if (buf.length < 100 || buf.subarray(0, 16).toString("utf8") !== "SQLite format 3\0") {
          return json(res, 400, { ok: false, error: "不是有效的 SQLite 3 数据库文件" });
        }
        const expectedSha = String(req.headers["x-db-sha256"] || "").toLowerCase();
        const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
        if (expectedSha && expectedSha !== actualSha) {
          return json(res, 400, { ok: false, error: "SHA-256 校验失败" });
        }
        const tmpDb = path.join(DATA_DIR, `_restore_${Date.now()}.db`);
        fs.writeFileSync(tmpDb, buf);
        try {
          const checkDb = new DatabaseSync(tmpDb, { readOnly: true });
          const ic = checkDb.prepare("PRAGMA integrity_check").all();
          const lsCnt = checkDb.prepare("SELECT count(*) AS n FROM ls_store").get().n;
          checkDb.close();
          if (!ic.length || ic[0].integrity_check !== "ok") throw new Error("数据库完整性校验未通过");
          // 先热备当前库，并保留当前 users 账号表
          const curUsers = db.prepare("SELECT username, display_name, role, pass_hash, enabled, created_at, updated_at, last_login_at FROM users").all();
          createHotBackup("pre_restore");
          // 将新库中的业务表完整导入或写入 staged 文件后重启切换；这里采用安全表合并/写入 staged
          const staged = path.join(DATA_DIR, "ledger_local.db.staged");
          // 把当前 users 表写入新库，确保迁移后管理员账号不丢！
          const rwNew = new DatabaseSync(tmpDb);
          for (const ddl of LS_DDL) rwNew.exec(ddl);
          const ins = rwNew.prepare("INSERT INTO users (username, display_name, role, pass_hash, enabled, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(username) DO NOTHING");
          for (const u of curUsers) ins.run(u.username, u.display_name, u.role, u.pass_hash, u.enabled, u.created_at, u.updated_at, u.last_login_at);
          rwNew.close();
          fs.renameSync(tmpDb, staged);
          writeAudit(currentUser, "db_restore_staged", `sha256=${actualSha.slice(0, 12)} ls_store=${lsCnt}`, ip);
          json(res, 200, { ok: true, sha256: actualSha, bytes: buf.length, lsKeys: lsCnt, staged });
        } catch (e) {
          try { fs.unlinkSync(tmpDb); } catch (_) {}
          return json(res, 400, { ok: false, error: e.message });
        }
        return;
      }

      return json(res, 404, { ok: false, error: "not found" });
    }

    /* ---------- 5. 只读角色写拦截（viewer 禁止一切业务写接口） ---------- */
    if (req.method !== "GET" && EDITOR_WRITE_PATHS.has(pathname) && currentUser.role === "viewer") {
      return json(res, 403, { ok: false, error: "当前账号为只读权限（viewer），无权修改数据" });
    }

    /* ---------- 6. 业务页面路由（始终读取磁盘文件） ---------- */
    if (req.method === "GET" && (pathname === "/wrms" || pathname === "/wrms/")) {
      res.writeHead(302, { Location: "/weigh?view=registry" });
      res.end();
      return;
    }

    // /yywb（压出产量工作台）：2026-12-12 误按备份恢复成独立板块后并入「产量统计 › 产量明细」，
    // 独立板块已撤，旧地址统一 302 到 /prod?view=detail
    if (req.method === "GET" && pathname === "/yywb") {
      res.writeHead(302, { Location: "/prod?view=detail" });
      res.end();
      return;
    }

    // /prodembed 独立打开时跳到新板块 /prod（保留 view 参数）；带 ?embed=1 时继续按内嵌模式直出，兼容旧地址
    if (req.method === "GET" && pathname === "/prodembed" && url.searchParams.get("embed") !== "1") {
      const v = String(url.searchParams.get("view") || "").trim();
      const target = /^[a-z0-9_-]{1,24}$/i.test(v) ? ("/prod?view=" + encodeURIComponent(v)) : "/prod";
      res.writeHead(302, { Location: target });
      res.end();
      return;
    }

    // 已下线的页面：旧入口页 V0.5（/classic，只是一张链接菜单，各板块都在两个工作台的侧栏里）。旧书签 / 旧链接改开当前工作台
    if (req.method === "GET" && (pathname === "/classic" || pathname === "/classic/")) {
      res.writeHead(302, { Location: "/" });
      res.end();
      return;
    }

    // 已合并的旧页面：加班预警看板 / 工序班次KPI汇总 → 统一页「工时核对 · 加班管控」的对应页签
    if (req.method === "GET") {
      const mergedView = pathname === "/kaoqin-warn" ? "kaoqin-warn" : (pathname === "/kpi" ? "kpi" : "");
      if (mergedView) {
        res.writeHead(302, { Location: "/kaoqin-warn-kpi?view=" + mergedView });
        res.end();
        return;
      }
    }

    if (req.method === "GET" && PAGE[pathname]) {
      const [file, ct, engineFile] = PAGE[pathname];
      // 带引擎文件的路由（/wms-v2）返回时拼接；其余页面直接读盘
      let html = engineFile ? composeV2Page(file, engineFile) : fs.readFileSync(path.join(__dirname, file), "utf8");
      // 工作台外壳本体（/ 与别名 /console-v2、旧版备用地址 /console-v1，见 SHELL_PATHS）不注入；其余子页注入统一桥接脚本
      if (!SHELL_PATHS.has(pathname)) html = injectShellBridge(html);
      res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(injectShellBridge(fs.readFileSync(path.join(__dirname, "index.html"), "utf8")));
      return;
    }

    /* ---------- 7. 业务 API ---------- */
    if (req.method === "GET" && pathname === "/api/ls/get") {
      const keys = (url.searchParams.get("keys") || "").split(",").filter(Boolean);
      const data = {};
      for (const k of keys) {
        const r = await exec(`SELECT value, updated_at FROM ls_store WHERE key = ${qs(k)}`);
        data[k] = r.length ? { v: r[0].value, ts: Number(r[0].updated_at) || 0 } : null;
      }
      json(res, 200, { ok: true, data }, null, keys.map((k) => `${k}=${data[k] ? data[k].ts : "-"}`).join("&"));
      return;
    }

    if (req.method === "POST" && pathname === "/api/ls/put") {
      const { k, v } = await readBody(req);
      if (!k || typeof v !== "string" || v.length > 20e6) return json(res, 400, { ok: false, error: "bad request" });
      if (String(k).startsWith("webpage_") || k === "server_js_b64") {
        return json(res, 400, { ok: false, error: "页面代码已改为 GitHub 管理，禁止写入该键" });
      }
      /* badge_v3：姓名格按考勤名单自动改正（规则见 nmParse）。不是整包 JSON、解析失败时原样保存，不影响这次保存。
         nameFixes = 这次改了哪些写法（原文 → 名单姓名），页面据此知道云端和自己手里的有点不一样；
         改正过程自己出了错时带上 nameFixError（数据照常保存），免得错了还没人知道 */
      let nameFixes = null, nameFixError = "", val = v;
      if (k === "badge_v3") {
        try {
          const doc = JSON.parse(v), fx = badgeFixNamesInDoc(doc, await kqNameResolver());
          if (fx) { val = JSON.stringify(doc); nameFixes = fx.fixes; }
        } catch (e) { nameFixError = String((e && e.message) || e); console.error("[姓名自动改正失败]", nameFixError); }
      }
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES (${qs(k)}, ${qs(val)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      try { await mirrorKey(k, val); } catch (e) { console.error("[镜像失败]", k, e.message); }
      await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), 'pgsync:${k}', 0, 0, 1, 0, 0)`).catch(() => {});
      json(res, 200, Object.assign({ ok: true, ts }, nameFixes ? { nameFixes } : {}, nameFixError ? { nameFixError } : {}));
      return;
    }

    if (req.method === "POST" && pathname === "/api/page/push") {
      return json(res, 410, { ok: false, error: "已停用数据库页面同步，请通过 GitHub 仓库与管理后台进行在线更新" });
    }

    if (req.method === "GET" && pathname === "/api/page/status") {
      json(res, 200, { ok: true, mode: "github-release", version: VERSION_INFO, pages: Object.keys(PAGE) });
      return;
    }

    if (req.method === "GET" && pathname === "/api/init") {
      const [machines, people, targets, badgePeople, badgeReasons, weighTypes, specs, jlList, shList, catList] = await Promise.all([
        exec("SELECT id, name, grp, cat, unit, plan FROM prod_machines ORDER BY id"),
        exec("SELECT id, name, post, grp, on_duty FROM prod_people ORDER BY name"),
        exec("SELECT cat, value FROM scrap_targets ORDER BY cat"),
        exec("SELECT value FROM sys_meta WHERE key = 'badge_people'"),
        exec("SELECT value FROM sys_meta WHERE key = 'badge_reasons'"),
        exec("SELECT value FROM weigh_meta WHERE key = 'weighTypes'"),
        exec("SELECT value FROM weigh_meta WHERE key = 'specs'"),
        exec("SELECT DISTINCT s FROM weigh_records WHERE s LIKE 'JL-%' ORDER BY s"),
        exec("SELECT DISTINCT sh FROM prod_records WHERE sh <> '' ORDER BY sh"),
        exec("SELECT DISTINCT m FROM weigh_entries WHERE m <> '' ORDER BY m"),
      ]);
      const bp = badgePeople.length ? JSON.parse(badgePeople[0].value) : [];
      const br = badgeReasons.length ? JSON.parse(badgeReasons[0].value) : [];
      const wt = weighTypes.length ? JSON.parse(weighTypes[0].value) : [];
      const sp = specs.length ? JSON.parse(specs[0].value) : {};
      json(res, 200, {
        ok: true,
        machines, people, targets,
        badgePeople: bp, badgeReasons: br, weighTypes: wt,
        jlList: jlList.map((r) => r.s), shList: shList.map((r) => r.sh), entryM: catList.map((r) => r.m),
        specsKeys: Object.keys(sp),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/rows") {
      const t = url.searchParams.get("table");
      const def = TABLES[t];
      if (!def) return json(res, 400, { ok: false, error: "unknown table" });
      const from = url.searchParams.get("from");
      const to = url.searchParams.get("to");
      const kw = url.searchParams.get("kw");
      const dateCol = t === "badge_records" ? "id" : def.cols.includes("d") ? "d" : null;
      const limit = Math.min(Number(url.searchParams.get("limit")) || 500, 5000);
      const conds = [];
      if (dateCol && from) conds.push(`${dateCol} >= ${qs(from)}`);
      if (dateCol && to) conds.push(`${dateCol} <= ${qs(to + (dateCol === "id" ? "~" : ""))}`);
      if (kw) {
        const numset = NUM_BY_TABLE[t] || NUMCOLS;
        const textCols = def.cols.filter((c) => !numset.has(c) && c !== "on_duty" && c !== "ts");
        if (textCols.length) conds.push("(" + textCols.map((c) => `coalesce(${c}::text,'') LIKE ${qs("%" + kw + "%")}`).join(" OR ") + ")");
      }
      const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
      const rows = await exec(`SELECT ${def.cols.join(",")} FROM ${t} ${where} ORDER BY ${dateCol || "id"} DESC LIMIT ${limit}`);
      json(res, 200, { ok: true, rows });
      return;
    }

    if (req.method === "POST" && pathname === "/api/save") {
      const { table, row } = await readBody(req);
      const def = TABLES[table];
      if (!def || !row) return json(res, 400, { ok: false, error: "bad request" });
      const cols = [], vals = [], sets = [];
      for (const c of def.cols) {
        const v = buildValue(table, c, row[c]);
        cols.push(c); vals.push(v);
        if (!def.pk.includes(c)) sets.push(`${c} = ${v}`);
      }
      const sql = `INSERT INTO ${table} (${cols.join(",")}) VALUES (${vals.join(",")}) ON CONFLICT (${def.pk.join(",")}) DO UPDATE SET ${sets.join(", ") || cols[0] + "=" + cols[0]}`;
      await exec(sql);
      await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), 'web-save:${table}', 1, 1, 1, 0, 0)`);
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/del") {
      const { table, pk } = await readBody(req);
      const def = TABLES[table];
      if (!def || !pk) return json(res, 400, { ok: false, error: "bad request" });
      const cond = def.pk.map((c) => `${c} = ${qs(pk[c])}`).join(" AND ");
      await exec(`DELETE FROM ${table} WHERE ${cond}`);
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/month") {
      const m = url.searchParams.get("m") || new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "bad month" });
      const like = m + "-%";
      const [prodByM, prodByShift, weighByK, weighByJL, scrapByCat, targets, badgeByReason, badgeTop, entriesStat, shoujinStat] = await Promise.all([
        exec(`SELECT m AS machine, sh, count(*) n, sum(q) q FROM prod_records WHERE d LIKE '${like}' GROUP BY m, sh ORDER BY q DESC`),
        exec(`SELECT sh, count(*) n, sum(q) q FROM prod_records WHERE d LIKE '${like}' GROUP BY sh`),
        exec(`SELECT k, count(*) n, sum(qty) qty FROM weigh_records WHERE d LIKE '${like}' GROUP BY k`),
        exec(`SELECT s, sum(CASE WHEN k='plan' THEN qty ELSE 0 END) plan, sum(CASE WHEN k='stock' THEN qty ELSE 0 END) stock, sum(CASE WHEN k='in' THEN qty ELSE 0 END) used FROM weigh_records WHERE d LIKE '${like}' AND s LIKE 'JL-%' GROUP BY s ORDER BY s`),
        exec(`SELECT cat, sum(zh) zh, sum(ns) ns, sum(a) a, count(*) days FROM scrap_days WHERE d LIKE '${like}' GROUP BY cat`),
        exec(`SELECT cat, value FROM scrap_targets`),
        exec(`SELECT r, count(*) n, sum(d) kg FROM badge_records WHERE id LIKE '${m}%' GROUP BY r ORDER BY kg DESC NULLS LAST`),
        exec(`SELECT o, count(*) n, sum(d) kg FROM badge_records WHERE id LIKE '${m}%' GROUP BY o ORDER BY kg DESC NULLS LAST LIMIT 15`),
        exec(`SELECT count(*) n, sum(v) v, avg(v) avg FROM weigh_entries WHERE d LIKE '${like}'`),
        exec(`SELECT count(*) n, sum(sn) sn, sum(skg) skg, sum(mn) mn, sum(mkg) mkg FROM shoujin_entries WHERE d LIKE '${like}'`),
      ]);
      json(res, 200, { ok: true, month: m, prodByM, prodByShift, weighByK, weighByJL, scrapByCat, targets, badgeByReason, badgeTop, entriesStat: entriesStat[0] || {}, shoujinStat: shoujinStat[0] || {} });
      return;
    }

    if (req.method === "GET" && pathname === "/api/trend") {
      const n = Math.min(Number(url.searchParams.get("n")) || 6, 24);
      const months = [];
      const now = new Date();
      for (let i = n - 1; i >= 0; i--) {
        const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
        months.push(dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0"));
      }
      const d1 = months[0] + "-01";
      const series = {};
      for (const m of months) series[m] = { prod: 0, stock: 0, plan: 0, used: 0, scrapJL: 0, scrapXW: 0, scrapDS: 0, scrapGS: 0, badge: 0, entries: 0 };
      const put = (m, k, v) => { if (series[m] && v !== null && v !== undefined) series[m][k] = Number(v); };
      const [prod, wms, scrap, badge, entries] = await Promise.all([
        exec(`SELECT substring(d,1,7) m, sum(q) v FROM prod_records WHERE d >= '${d1}' GROUP BY 1`),
        exec(`SELECT substring(d,1,7) m, sum(CASE WHEN k='plan' THEN qty ELSE 0 END) plan, sum(CASE WHEN k='stock' THEN qty ELSE 0 END) stock, sum(CASE WHEN k='in' THEN qty ELSE 0 END) used FROM weigh_records WHERE d >= '${d1}' AND s LIKE 'JL-%' GROUP BY 1`),
        exec(`SELECT substring(d,1,7) m, cat, sum(a) v FROM scrap_days WHERE d >= '${d1}' GROUP BY 1, 2`),
        exec(`SELECT substring(id,1,7) m, sum(d) v FROM badge_records WHERE id >= '${d1}' GROUP BY 1`),
        exec(`SELECT substring(d,1,7) m, count(*) v FROM weigh_entries WHERE d >= '${d1}' GROUP BY 1`),
      ]);
      prod.forEach((r) => put(r.m, "prod", r.v));
      wms.forEach((r) => { put(r.m, "plan", r.plan); put(r.m, "stock", r.stock); put(r.m, "used", r.used); });
      scrap.forEach((r) => put(r.m, r.cat === "jl" ? "scrapJL" : r.cat === "xw" ? "scrapXW" : r.cat === "ds" ? "scrapDS" : "scrapGS", r.v));
      badge.forEach((r) => put(r.m, "badge", r.v));
      entries.forEach((r) => put(r.m, "entries", r.v));
      json(res, 200, { ok: true, months, series });
      return;
    }

    /* ---------- 8. 考勤系统 ---------- */
    if (req.method === "GET" && pathname === "/api/kaoqin-warn/data") {
      try {
        const cr = await exec("SELECT value FROM ls_store WHERE key = 'kaoqinwarn_data_v1'");
        if (cr.length && cr[0].value) {
          const val = cr[0].value;
          const parsed = val.trim().startsWith("{") ? JSON.parse(val) : JSON.parse(Buffer.from(val, "base64").toString("utf8"));
          return json(res, 200, parsed);
        }
        const p = path.join(DATA_DIR, "attendance_view.json");
        if (fs.existsSync(p)) return json(res, 200, JSON.parse(fs.readFileSync(p, "utf8")));
        json(res, 200, { error: "暂无数据" });
      } catch (e) {
        json(res, 200, { error: "暂无数据：" + e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/kaoqin-warn/import") {
      const body = await readBody(req, 20e6);
      let payload = typeof body === "string" ? body : JSON.stringify(body);
      /* 入库前把「类别」列的机台号统一成字母开头写法（与 /api/workhour/data 读取侧同一套规则） */
      try {
        const decoded = payload.trim().startsWith("{") ? payload : Buffer.from(payload, "base64").toString("utf8");
        const obj = JSON.parse(decoded);
        if (obj && Array.isArray(obj.detail)) { normKqDetail(obj.detail); payload = JSON.stringify(obj); }
      } catch (e) {}
      const b64 = Buffer.from(payload, "utf8").toString("base64");
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('kaoqinwarn_data_v1', ${qs(b64)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "kaoqinwarn_import", `${payload.length} bytes`, ip);
      let enrollOut = null, enrollErr = "";
      try {
        const en = await kqEnrollRun();   /* 名单里考勤统计没有的新员工自动录入（规则见 kqEnrollRun） */
        kqEnrollAudit(currentUser, ip, en, "导入出勤名单后自动核对");
        enrollOut = en;
      } catch (e) { enrollErr = String((e && e.message) || e); console.error("[新员工自动录入失败]", enrollErr); }
      json(res, 200, Object.assign({ ok: true, ts }, enrollOut ? { enroll: enrollOut } : {}, enrollErr ? { enrollError: enrollErr } : {}));
      return;
    }

    if (req.method === "GET" && pathname === "/api/kaoqin/months") {
      // 已录入考勤的月份列表（操控台总览据此自动选择最新月份）
      const months = await exec("SELECT month, count(*) AS n FROM kaoqin_people GROUP BY month ORDER BY month DESC");
      json(res, 200, { ok: true, months });
      return;
    }

    if (req.method === "GET" && pathname === "/api/kaoqin/data") {
      const m = url.searchParams.get("m");
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "bad month" });
      const people = await exec(`SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ${qs(m)} ORDER BY grp, rowid`);
      const days = await exec(`SELECT grp, name, d, code FROM kaoqin_days WHERE month = ${qs(m)} ORDER BY grp, name, d`);
      const byKey = {};
      for (const p of people) {
        const k = p.grp + "\u0001" + p.name;
        byKey[k] = { name: p.name, bh: p.bh, banzu: p.banzu, gongcheng: p.gongcheng, gangwei: p.gangwei, days: {} };
      }
      for (const d of days) {
        const k = d.grp + "\u0001" + d.name;
        if (byKey[k]) byKey[k].days[String(d.d)] = d.code;
      }
      const teams = {};
      for (const p of people) (teams[p.grp] = teams[p.grp] || []).push(byKey[p.grp + "\u0001" + p.name]);
      /* 自动录入的新员工（kqEnrollRun）：auto = 这个月已录入的（页面上标出来，请核对队伍 / 班组 / 工程 / 岗位）；
         pending = 等这个月的考勤表导入后自动录入的（这个月还没有考勤数据时页面据此提示） */
      const enr = await exec("SELECT name, state, grp, banzu, gongcheng, gangwei, first_seen, last_seen, n, note FROM kaoqin_enroll WHERE month = " + qs(m));
      const pick = (st) => enr.filter((e) => e.state === st).map((e) => ({ name: e.name, grp: e.grp || "", banzu: e.banzu || "", gongcheng: e.gongcheng || "", gangwei: e.gangwei || "", firstSeen: e.first_seen || "", lastSeen: e.last_seen || "", n: e.n || 0, note: e.note || "" }));
      const leaves = kqLeavesOf(m);
      const ro = kqRolloverInfo(m);
      json(res, 200, { ok: true, month: m, teams: Object.entries(teams).map(([grp, arr]) => ({ grp, people: arr })), auto: pick("on"), pending: pick("wait"), leaves, canRollover: ro.canRollover, rollover: ro.rollover });
      return;
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/cell") {
      const { m, grp, name, d, code } = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name || !d) return json(res, 400, { ok: false, error: "bad request" });
      if (!code) {
        await exec(`DELETE FROM kaoqin_days WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)} AND d=${qn(d)}`);
      } else {
        await exec(`INSERT INTO kaoqin_days (month, grp, name, d, code) VALUES (${qs(m)}, ${qs(grp)}, ${qs(name)}, ${qn(d)}, ${qs(code)}) ON CONFLICT (month, grp, name, d) DO UPDATE SET code = EXCLUDED.code`);
      }
      kqReviewAfterWrite(m, [{ grp, name, d, code }], currentUser.username);   // 这一格原来带着识别存疑的记录：改了就算校准过
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/cells") {
      const { m, cells } = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(m) || !Array.isArray(cells)) return json(res, 400, { ok: false, error: "bad request" });
      if (cells.length > 20000) return json(res, 400, { ok: false, error: "too many cells" });
      const dels = [], inss = [], valid = [];
      for (const c of cells) {
        const g = c.grp, n = c.name, d = Number(c.d), code = String(c.code ?? "");
        if (!g || !n || !Number.isInteger(d) || d < 1 || d > 31) continue;
        valid.push({ grp: g, name: n, d, code });
        if (!code) dels.push(`(grp=${qs(g)} AND name=${qs(n)} AND d=${qn(d)})`);
        else inss.push(`(${qs(m)},${qs(g)},${qs(n)},${qn(d)},${qs(code)})`);
      }
      for (let i = 0; i < dels.length; i += 400)
        await exec(`DELETE FROM kaoqin_days WHERE month=${qs(m)} AND (${dels.slice(i, i + 400).join(" OR ")})`);
      for (let i = 0; i < inss.length; i += 400)
        await exec(`INSERT INTO kaoqin_days (month,grp,name,d,code) VALUES ${inss.slice(i, i + 400).join(",")} ON CONFLICT (month,grp,name,d) DO UPDATE SET code=EXCLUDED.code`);
      kqReviewAfterWrite(m, valid, currentUser.username);                    // 其中原来带着识别存疑记录的格子：改了就算校准过
      json(res, 200, { ok: true, n: dels.length + inss.length });
      return;
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/person") {
      const { m, grp, name, action, newName, bh, banzu, gongcheng, gangwei } = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name || !action) return json(res, 400, { ok: false, error: "bad request" });
      if (action === "rename") {
        const nn = (newName || "").trim();
        if (!nn) return json(res, 400, { ok: false, error: "新名字不能为空" });
        const dup = await exec(`SELECT 1 FROM kaoqin_people WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(nn)} AND name <> ${qs(name)}`);
        if (dup.length) return json(res, 400, { ok: false, error: `${grp} 里已有「${nn}」` });
        await exec(`UPDATE kaoqin_people SET name=${qs(nn)} WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        await exec(`UPDATE kaoqin_days SET name=${qs(nn)} WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        await exec(`UPDATE kaoqin_review SET name=${qs(nn)} WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);   // 识别存疑的记录跟着人走
        await exec(`UPDATE OR REPLACE kaoqin_leave SET name=${qs(nn)} WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        /* 这个人要是系统自动录入的新员工：记录跟着改名（各月份的记录是同一个人），原写法进「姓名对照表」（名单里再出现这个写法就知道是他） */
        if ((await exec("SELECT 1 FROM kaoqin_enroll WHERE name = " + qs(kqSplitName(name).base) + " AND state <> 'off'")).length) {
          try { await exec("UPDATE kaoqin_enroll SET name = " + qs(kqSplitName(nn).base) + ", updated_at = " + Date.now() + " WHERE name = " + qs(kqSplitName(name).base)); }
          catch (err) { await exec("UPDATE kaoqin_enroll SET name = " + qs(kqSplitName(nn).base) + ", updated_at = " + Date.now() + " WHERE month = " + qs(m) + " AND name = " + qs(kqSplitName(name).base)); }
          const cur = (await lsJson("gangxiao_alias_v1", {})) || {};
          cur[kqSplitName(name).base] = kqSplitName(nn).base;
          await exec("INSERT INTO ls_store (key, value, updated_at) VALUES ('gangxiao_alias_v1', " + qs(JSON.stringify(cur)) + ", " + Date.now() + ") ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at");
        }
        json(res, 200, { ok: true });
        return;
      }
      if (action === "add") {
        const dup = await exec(`SELECT 1 FROM kaoqin_people WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        if (dup.length) return json(res, 400, { ok: false, error: `${grp} 里已有「${name}」` });
        await exec(`INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (${qs(m)}, ${qs(grp)}, ${qs(name)}, ${qs(bh || "")}, ${qs(banzu || "")}, ${qs(gongcheng || "")}, ${qs(gangwei || "")})`);
        /* 这个月第一次有了考勤数据：等导入的新员工这时录进来。页面据 enroll 判断要不要整页重新拉（多出来的人不在本次添加里） */
        let enr = null;
        try { enr = await kqEnrollRun(); kqEnrollAudit(currentUser, ip, enr, "考勤页添加人员后自动核对"); } catch (e) { console.error("[新员工自动录入失败]", e.message); }
        json(res, 200, Object.assign({ ok: true }, enr && (enr.on.length + enr.back.length + enr.off.length) ? { enroll: { on: enr.on, back: enr.back, off: enr.off } } : {}));
        return;
      }
      if (action === "del") {
        /* 和「删除人员」对话框同一个接口（kqPeopleDelete）：先存备份再删，7 天内可以撤销（/api/kaoqin/restore） */
        const out = kqPeopleDelete(m, [[grp, name]], `人员「${name}」`);
        writeAudit(currentUser, "kaoqin_people_del", `${m} ${grp}/${name}（${out.cells} 格；可撤销）`, ip);
        json(res, 200, Object.assign({ ok: true }, out));
        return;
      }
      if (action === "info") {
        await exec(`UPDATE kaoqin_people SET bh=${qs(bh ?? "")}, banzu=${qs(banzu ?? "")}, gongcheng=${qs(gongcheng ?? "")}, gangwei=${qs(gangwei ?? "")} WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        json(res, 200, { ok: true });
        return;
      }
      json(res, 400, { ok: false, error: "unknown action" });
      return;
    }

    /* ---------- 考勤识别存疑：考勤页看着原图校准（规则见上面「考勤识别存疑」一段） ---------- */
    if (req.method === "GET" && pathname === "/api/kaoqin/review") {
      const m = url.searchParams.get("m");
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "bad month" });
      return json(res, 200, Object.assign({ ok: true, month: m }, kqReviewView(m)));
    }

    if (req.method === "GET" && pathname === "/api/kaoqin/review/crop") {
      /* 校准卡 / 姓名卡打开时才取这一处的原图（清单接口不带图）。只给还等着校准的 */
      const q = url.searchParams, m = String(q.get("m") || ""), grp = String(q.get("grp") || ""), name = String(q.get("name") || ""), d = Number(q.get("d"));
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name || !Number.isInteger(d)) return json(res, 400, { ok: false, error: "bad request" });
      const row = db.prepare("SELECT crop, box FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND state = 'pending'").get(m, grp, name, d);
      if (!row) return json(res, 404, { ok: false, error: "这一处没有存疑记录（可能已经校准过）" });
      return json(res, 200, { ok: true, crop: row.crop, box: row.box ? JSON.parse(row.box) : null });
    }

    if (req.method === "GET" && pathname === "/api/kaoqin/persons") {
      /* 姓名存疑时找人：历史考勤（所有月份）里名字含 q 的人，最近的在前。m = 现在看的月份，用来标出这个人本月有没有行 */
      const q = String(url.searchParams.get("q") || "").trim().slice(0, 20);
      const m = String(url.searchParams.get("m") || "");
      const inMonth = new Set(db.prepare("SELECT name FROM kaoqin_people WHERE month = ?").all(m).map((r) => kqSplitName(r.name).base));
      const seen = new Map();
      for (const p of db.prepare("SELECT name, grp, banzu, gongcheng, gangwei, month FROM kaoqin_people WHERE month <> ? AND name LIKE ? ORDER BY month DESC").all(m, "%" + q + "%")) {
        const sp = kqSplitName(p.name), key = sp.sfx ? p.name : sp.base;
        if (!seen.has(key)) seen.set(key, { name: p.name, grp: p.grp, banzu: p.banzu == null ? "" : p.banzu, gongcheng: p.gongcheng == null ? "" : p.gongcheng, gangwei: p.gangwei == null ? "" : p.gangwei, month: p.month, inMonth: inMonth.has(sp.base) });
      }
      return json(res, 200, { ok: true, persons: [...seen.values()].slice(0, 30) });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/review/keep") {
      /* 看不清、先维持「？」：这一处不再催。格子还是「？」，异常查询的「待确认」里照样有它 */
      const { m, grp, name, d } = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name || !d) return json(res, 400, { ok: false, error: "bad request" });
      const row = db.prepare("SELECT suggest, state FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = ? AND kind = 'cell'").get(m, grp, name, Number(d));
      if (!row || kqRvIsDone(row.state)) return json(res, 404, { ok: false, error: "这一处没有存疑记录（可能已经校准过）" });   // 校准过的记录留着（原图），但格子已经不是「？」：不能再维持
      if (row.state === "keep") return json(res, 200, { ok: true });                     // 已经维持过：不重复记
      db.prepare("UPDATE kaoqin_review SET state = 'keep' WHERE month = ? AND grp = ? AND name = ? AND d = ?").run(m, grp, name, Number(d));
      kqCalLog({ month: m, kind: "cell", grp, name, d: Number(d), raw: "？", suggest: JSON.parse(row.suggest || "[]"), result: "？", how: "keep", by: currentUser.username });
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/review/name") {
      /* 姓名存疑的结论：pick = 是已有的某个人（toGrp、toName；这个人本月已有行就并到那一行）；rename = 名字不对，改成 newName；
         keep = 名字没错；ack = 系统自动改过的名字（姓名旁的「校」标）确认没错、标记收起。另一个动作 move = 队伍 / 班组变了的人按以前的改回去（toGrp、banzu、gongcheng、gangwei） */
      const b = await readBody(req);
      const m = b.m, grp = b.grp, name = b.name, action = b.action, who = currentUser.username;
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name || !action) return json(res, 400, { ok: false, error: "bad request" });
      /* move：confirm = 队伍班组没错、这个月不用再列；否则按带来的 toGrp / banzu / gongcheng / gangwei 改。
         日志的 result 记成「队伍|班组」，kqMovesOf 据它知道这个人在这个月已经确认过 */
      if (action === "move") {
        const tg = String(b.toGrp || grp).trim() || grp;
        const before = db.prepare("SELECT banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(m, grp, name);
        if (!before) return json(res, 404, { ok: false, error: "这个人已经不在了（页面可能需要刷新）" });
        const sets = [], vals = [];
        for (const f of ["banzu", "gongcheng", "gangwei"]) if (b[f] !== undefined) { sets.push(f + " = ?"); vals.push(String(b[f] ?? "").trim()); }
        if (tg.length > 40) return json(res, 400, { ok: false, error: "队伍名不超过 40 字" });
        const out = impTransaction(() => {
          const o = kqPersonMove(m, grp, name, tg, name);
          if (sets.length) db.prepare(`UPDATE kaoqin_people SET ${sets.join(", ")} WHERE month = ? AND grp = ? AND name = ?`).run(...vals, m, tg, name);
          return o;
        });
        const after = db.prepare("SELECT banzu FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(m, tg, name) || before;
        kqCalLog({ month: m, kind: "move", grp, name, raw: [grp, before.banzu == null ? "" : before.banzu].join("|"), suggest: [], result: tg + "|" + (after.banzu == null ? "" : after.banzu), how: b.confirm ? "keep" : "manual", by: who });
        writeAudit(currentUser, "kq_review_move", `${m} ${grp}/${name}${before.banzu ? "(" + before.banzu + ")" : ""}` + (b.confirm ? " 队伍班组没错" : ` → ${tg}/${name}`) + (sets.length ? " " + sets.map((s, i) => s.split(" ")[0] + "=" + vals[i]).join(" ") : "") + (out.merged ? "（并入已有的一行）" : ""), ip);
        return json(res, 200, Object.assign({ ok: true }, out));
      }
      /* ack = 姓名旁「校」标（系统按历史考勤自动改过的名字）人确认名字没错，这个标记收起（意见 #23：校准过了标记也不消失）。
         自动改的那条日志留着给写入 AI 读，这里另记一条 how = ack；同一个人反复点不重复记；这个名字没有被自动改过的记录 → 404 */
      if (action === "ack") {
        if (!db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(m, grp, name)) return json(res, 404, { ok: false, error: "这个人已经不在了（页面可能需要刷新）" });
        const raws = [...new Set(db.prepare("SELECT raw FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND grp = ? AND result = ? AND how = 'auto' ORDER BY id").all(m, grp, name).map((r) => r.raw))];
        if (!raws.length) return json(res, 404, { ok: false, error: "这个名字没有系统自动改过的记录（页面可能需要刷新）" });
        const has = db.prepare("SELECT 1 FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND grp = ? AND raw = ? AND result = ? AND how = 'ack'");
        for (const raw of raws) if (!has.get(m, grp, raw, name)) kqCalLog({ month: m, kind: "name", grp, name, raw, suggest: [], result: name, how: "ack", by: who });
        return json(res, 200, { ok: true, n: raws.length });
      }
      const doubt = db.prepare(`SELECT suggest FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = 0 AND kind = 'name'`).get(m, grp, name);
      const sug = doubt ? JSON.parse(doubt.suggest || "[]") : [];
      db.prepare("DELETE FROM kaoqin_review WHERE month = ? AND grp = ? AND name = ? AND d = 0").run(m, grp, name);
      if (action === "keep") {
        kqCalLog({ month: m, kind: "name", grp, name, raw: name, suggest: sug, result: name, how: "keep", by: who });
        return json(res, 200, { ok: true });
      }
      const toGrp = action === "pick" && b.toGrp ? String(b.toGrp).trim() : grp;
      const toName = String(action === "pick" ? (b.toName || "") : (b.newName || "")).trim();
      if (!toName || toName.length > 20 || toName.includes("\uFFFD")) return json(res, 400, { ok: false, error: "名字不能为空、不超过 20 个字" });
      const out = impTransaction(() => kqPersonMove(m, grp, name, toGrp, toName));
      kqCalLog({ month: m, kind: "name", grp, name: toName, raw: name, suggest: sug, result: toName, how: sug.map((s) => kqSplitName(s).base).includes(kqSplitName(toName).base) ? "suggest" : "manual", by: who });
      writeAudit(currentUser, "kq_review_name", `${m} ${grp}/${name} → ${toGrp}/${toName}` + (out.merged ? `（并入已有的一行：搬过去 ${out.moved} 格` + (out.dropped ? `，${out.dropped} 格那边已有内容、没有覆盖` : "") + "）" : ""), ip);
      return json(res, 200, Object.assign({ ok: true }, out));
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/review/moves") {
      /* 「队伍 / 班组和以前不一样」整批处理。back = 全部改回去：每个人挪回以前的队伍，班组 / 工程 / 岗位也照以前
         （用户 2026-12-08：队伍基本固定，以历史为准——12 月被写入 AI 并成的队伍名就这样一次改回）；
         keep = 全部没错。一个人一个人做的结果和 /api/kaoqin/review/name（action = move）一样 */
      const b = await readBody(req);
      const m = String(b.m || ""), action = String(b.action || ""), who = currentUser.username;
      if (!/^\d{4}-\d{2}$/.test(m) || (action !== "back" && action !== "keep")) return json(res, 400, { ok: false, error: "bad request" });
      const list = kqMovesOf(m);
      const out = { ok: true, n: list.length, merged: 0, failed: [] };
      for (const p of list) {
        try {
          const raw = [p.grp, p.banzu].join("|");
          if (action === "keep") {
            kqCalLog({ month: m, kind: "move", grp: p.grp, name: p.name, raw, suggest: [], result: p.grp + "|" + p.banzu, how: "keep", by: who });
            continue;
          }
          const f = p.from, tg = f.grp;
          const o = impTransaction(() => {
            const o = kqPersonMove(m, p.grp, p.name, tg, p.name);
            db.prepare("UPDATE kaoqin_people SET banzu = ?, gongcheng = ?, gangwei = ? WHERE month = ? AND grp = ? AND name = ?").run(String(f.banzu || ""), String(f.gongcheng || ""), String(f.gangwei || ""), m, tg, p.name);
            return o;
          });
          if (o.merged) out.merged++;
          const after = db.prepare("SELECT banzu FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(m, tg, p.name) || {};
          kqCalLog({ month: m, kind: "move", grp: p.grp, name: p.name, raw, suggest: [], result: tg + "|" + (after.banzu == null ? "" : after.banzu), how: "manual", by: who });
        } catch (e) { out.failed.push(p.name); }
      }
      writeAudit(currentUser, "kq_review_moves", `${m} ${action === "keep" ? "队伍班组都没错" : "全部改回以前的队伍班组"}（${list.length} 人${out.merged ? "，并入已有的一行 " + out.merged : ""}${out.failed.length ? "，失败 " + out.failed.length : ""}）`, ip);
      return json(res, 200, out);
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/team") {
      /* 队伍这一级：改名（新名字这个月已经有队伍 = 并进去）/ 删除整队（先备份，7 天内可撤销）。
         Excel 确认的出勤天数、异常查询的核对 / 备注按「队伍|姓名」存在页面自己的云端键里，由页面跟着改 */
      const b = await readBody(req);
      const m = String(b.m || ""), grp = String(b.grp || "").trim(), action = String(b.action || "");
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !action) return json(res, 400, { ok: false, error: "bad request" });
      const rows = db.prepare("SELECT name FROM kaoqin_people WHERE month = ? AND grp = ? ORDER BY rowid").all(m, grp);
      if (!rows.length) return json(res, 404, { ok: false, error: `${m} 没有「${grp}」这个队伍（页面可能需要刷新）` });
      if (action === "delete") {
        const out = kqPeopleDelete(m, rows.map((r) => [grp, r.name]), `队伍「${grp}」`);
        writeAudit(currentUser, "kaoqin_team_del", `${m} ${grp}（${out.people} 人 / ${out.cells} 格${out.review ? " / " + out.review + " 处识别存疑" : ""}；可撤销）`, ip);
        return json(res, 200, Object.assign({ ok: true }, out));
      }
      if (action === "rename") {
        const to = String(b.to || "").trim();
        // 队伍名会进页面自己的云端键（「队伍|姓名」）和页签：不要控制字符和竖线
        if (!to || to.length > 40 || /[\u0000-\u001f\u007f\uFFFD|]/.test(to)) return json(res, 400, { ok: false, error: "新的队伍名不能为空、不超过 40 个字、不带竖线「|」" });
        if (to === grp) return json(res, 400, { ok: false, error: "新名字和现在一样" });
        const hasT = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? LIMIT 1").get(m, to);
        if (hasT) {   // 并入：那边已经有同名的一个人 → 不动，让人先处理（两个人并成一行会丢考勤）
          const hasP = db.prepare("SELECT 1 FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?");
          const dup = rows.filter((r) => hasP.get(m, to, r.name)).map((r) => r.name);
          if (dup.length) return json(res, 409, { ok: false, error: `「${to}」里已经有同名的 ${dup.length} 人：${dup.slice(0, 6).join("、")}${dup.length > 6 ? " 等" : ""}。并进去会把两个人的考勤混在一起，先把这几个人处理掉（改名或删除其中一行）再并入`, dup });
        }
        const sets = [], vals = [];
        for (const f of ["banzu", "gongcheng", "gangwei"]) if (b[f] !== undefined && String(b[f] ?? "").trim() !== "") { sets.push(f + " = ?"); vals.push(String(b[f]).trim()); }
        impTransaction(() => {
          for (const r of rows) kqPersonMove(m, grp, r.name, to, r.name);
          if (sets.length) db.prepare(`UPDATE kaoqin_people SET ${sets.join(", ")} WHERE month = ? AND grp = ?`).run(...vals, m, to);
          db.prepare("UPDATE kaoqin_cal_log SET grp = ? WHERE month = ? AND grp = ?").run(to, m, grp);   // 这个月记过的校准日志跟着队伍名走
          // 手动离职标记跟着队伍名走：名单里的人上面 kqPersonMove 已经带过去，这里补名单里没有的人（月初就离职、只标了离职）；那边已有同名的就不动
          db.prepare("UPDATE kaoqin_leave SET grp = ? WHERE month = ? AND grp = ? AND name NOT IN (SELECT name FROM kaoqin_leave WHERE month = ? AND grp = ?)").run(to, m, grp, m, to);
          try { db.prepare("UPDATE kaoqin_enroll SET grp = ? WHERE month = ? AND grp = ? AND state <> 'off'").run(to, m, grp); } catch (e) {}
        });
        writeAudit(currentUser, "kaoqin_team_rename", `${m} ${grp} → ${to}（${rows.length} 人${hasT ? "，并入已有的队伍" : ""}${sets.length ? "；" + sets.map((s, i) => s.split(" ")[0] + "=" + vals[i]).join(" ") : ""}）`, ip);
        return json(res, 200, { ok: true, people: rows.length, merged: !!hasT });
      }
      return json(res, 400, { ok: false, error: "unknown action" });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/people/delete") {
      /* 删勾选的若干人（整批、一个事务；先备份，7 天内可撤销）。以前是页面一个人一个人调 /api/kaoqin/person，删了就找不回来 */
      const b = await readBody(req);
      const m = String(b.m || "");
      if (!/^\d{4}-\d{2}$/.test(m) || !Array.isArray(b.people) || !b.people.length) return json(res, 400, { ok: false, error: "bad request" });
      const list = b.people.slice(0, 2000).map((p) => [String((p && p.grp) || ""), String((p && p.name) || "")]).filter((x) => x[0] && x[1]);
      const out = kqPeopleDelete(m, list, list.length === 1 ? `人员「${list[0][1]}」` : "勾选的人员");   // 撤销按钮上的字：一个人写名字（编号列的 ×），多个写「勾选的人员」
      writeAudit(currentUser, "kaoqin_people_del", `${m} ${out.people} 人 / ${out.cells} 格${out.review ? " / " + out.review + " 处识别存疑" : ""}（可撤销）：` + list.slice(0, 20).map((x) => x[0] + "/" + x[1]).join("、") + (list.length > 20 ? ` 等 ${list.length} 人` : ""), ip);
      return json(res, 200, Object.assign({ ok: true }, out));
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/restore") {
      /* 撤销删除（7 天内）：按备份补回还缺的人、还空着的格子、删掉的识别存疑记录 */
      const b = await readBody(req);
      const m = String(b.m || ""), id = String(b.id || "");
      if (!/^\d{4}-\d{2}$/.test(m) || !/^[\w-]{4,40}$/.test(id)) return json(res, 400, { ok: false, error: "bad request" });
      const out = kqPeopleRestore(m, id);
      if (!out) return json(res, 404, { ok: false, error: "这次删除的备份已经不在了（超过 7 天，或者已经撤销过）" });
      writeAudit(currentUser, "kaoqin_restore", `${m} 撤销删除：补回 ${out.people} 人 / ${out.cells} 格${out.review ? " / " + out.review + " 处识别存疑" : ""}`, ip);
      return json(res, 200, out);
    }

    if (req.method === "GET" && pathname === "/api/kaoqin/leaves") {
      const m = String(url.searchParams.get("m") || "");
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "bad month" });
      return json(res, 200, { ok: true, month: m, items: kqLeavesOf(m) });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/leave") {
      /* 手动标记 / 修改离职（下月不顺延、进当月离职清单）。reason 仅限 离职 / 旷离 / 开除 / 调走 */
      const b = await readBody(req);
      const m = String(b.m || "").trim(), grp = String(b.grp || "").trim(), name = String(b.name || "").trim();
      const reason = String(b.reason || "离职").trim(), leaveDate = String(b.leaveDate || "").trim(), note = String(b.note || "").trim().slice(0, 200);
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || grp.length > 40 || !name || name.length > 20) return json(res, 400, { ok: false, error: "月份、队伍、姓名不能为空" });
      if (/[\u0000-\u001f\u007f\uFFFD]/.test(grp + name)) return json(res, 400, { ok: false, error: "队伍、姓名里不能有控制字符" });
      if (!KAOQIN_LEAVE_CODES.has(reason)) return json(res, 400, { ok: false, error: "离职原因只能选：离职 / 旷离 / 开除 / 调走（调岗仍顺延，不进离职清单）" });
      const dim = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)), 0)).getUTCDate(), lDay = Number(String(leaveDate).slice(8));
      if (leaveDate && (!/^\d{4}-\d{2}-\d{2}$/.test(leaveDate) || !leaveDate.startsWith(m + "-") || !(lDay >= 1 && lDay <= dim))) return json(res, 400, { ok: false, error: `离职日期必须是 ${m} 月里的一天（YYYY-MM-DD），或留空` });
      const p = db.prepare("SELECT bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? AND name = ?").get(m, grp, name);
      const bh = String(b.bh !== undefined ? b.bh : (p && p.bh) || "").trim();
      const banzu = String(b.banzu !== undefined ? b.banzu : (p && p.banzu) || "").trim();
      const gongcheng = String(b.gongcheng !== undefined ? b.gongcheng : (p && p.gongcheng) || "").trim();
      const gangwei = String(b.gangwei !== undefined ? b.gangwei : (p && p.gangwei) || "").trim();
      const now = Date.now();
      db.prepare("INSERT INTO kaoqin_leave (month, grp, name, bh, banzu, gongcheng, gangwei, leave_date, reason, note, by_user, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (month, grp, name) DO UPDATE SET bh=EXCLUDED.bh, banzu=EXCLUDED.banzu, gongcheng=EXCLUDED.gongcheng, gangwei=EXCLUDED.gangwei, leave_date=EXCLUDED.leave_date, reason=EXCLUDED.reason, note=EXCLUDED.note, by_user=EXCLUDED.by_user, at=EXCLUDED.at")
        .run(m, grp, name, bh || null, banzu || null, gongcheng || null, gangwei || null, leaveDate, reason, note, currentUser.username, now);
      writeAudit(currentUser, "kaoqin_leave", `${m} 标记${reason}：${grp}/${name}${leaveDate ? "（" + leaveDate + "）" : ""}${note ? " · " + note : ""}`, ip);
      return json(res, 200, { ok: true, month: m, items: kqLeavesOf(m) });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/leave/delete") {
      const b = await readBody(req);
      const m = String(b.m || "").trim(), grp = String(b.grp || "").trim(), name = String(b.name || "").trim();
      if (!/^\d{4}-\d{2}$/.test(m) || !grp || !name) return json(res, 400, { ok: false, error: "bad request" });
      const info = db.prepare("DELETE FROM kaoqin_leave WHERE month = ? AND grp = ? AND name = ?").run(m, grp, name);
      if (!info.changes) return json(res, 404, { ok: false, error: "没有找到这条手动离职标记（如果是考勤表里写的离职记号，请直接在考勤录入页改掉对应格子）" });
      writeAudit(currentUser, "kaoqin_leave_del", `${m} 撤销离职标记：${grp}/${name}`, ip);
      return json(res, 200, { ok: true, month: m, items: kqLeavesOf(m) });
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/rollover") {
      const b = await readBody(req);
      const m = String(b.m || "").trim();
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "月份格式须为 YYYY-MM" });
      let out;
      try { out = kqDoRollover(m, currentUser, ip, b.auto === true); }
      catch (e) { if (e && e.status) return json(res, e.status, { ok: false, error: e.message }); throw e; }
      if (!out.skipped) {
        try { const en = await kqEnrollRun(); kqEnrollAudit(currentUser, ip, en, "跨月顺延在职名单后自动核对"); } catch (e) { console.error("[新员工自动录入失败]", e.message); }
      }
      return json(res, 200, out);
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/rollover/undo") {
      const b = await readBody(req);
      const m = String(b.m || "").trim();
      if (!/^\d{4}-\d{2}$/.test(m)) return json(res, 400, { ok: false, error: "月份格式须为 YYYY-MM" });
      let out;
      try { out = kqUndoRollover(m, currentUser, ip); }
      catch (e) { if (e && e.status) return json(res, e.status, { ok: false, error: e.message }); throw e; }
      try { const en = await kqEnrollRun(); kqEnrollAudit(currentUser, ip, en, "撤销跨月顺延后自动核对"); } catch (e) { console.error("[新员工自动录入失败]", e.message); }
      return json(res, 200, out);
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/import") {
      const { month, b64 } = await readBody(req, 30e6);
      if (!/^\d{4}-\d{2}$/.test(month) || !b64) return json(res, 400, { ok: false, error: "bad request" });
      const tmp = path.join(os.tmpdir(), "kaoqin_" + Date.now() + ".xlsx");
      fs.writeFileSync(tmp, Buffer.from(b64, "base64"));
      const pyExe = resolvePythonExe();
      const childEnv = Object.assign({}, process.env);
      if (process.env.KQ_PYTHONPATH) {
        childEnv.PYTHONPATH = process.env.KQ_PYTHONPATH + (childEnv.PYTHONPATH ? path.delimiter + childEnv.PYTHONPATH : "");
      }
      let stdout;
      try {
        stdout = await new Promise((resolve, reject) => {
          execFile(pyExe, [path.join(__dirname, "kaoqin-parse.py"), tmp, month], { maxBuffer: 50e6, encoding: "utf8", env: childEnv }, (err, so, se) => {
            if (err) reject(new Error(String(se || err.message).slice(0, 500)));
            else resolve(so);
          });
        });
      } finally {
        fs.unlink(tmp, () => {});
      }
      const parsed = JSON.parse(stdout);
      const warnings = parsed.warnings || [];
      // 导入的姓名也按历史考勤校准（和 AI 导入同一段 kqPrepareTeam）：姓名索引在事务里读不了（不能 await），先读好
      const kqCtx = { kqIdx: await kqNameIndex().catch(() => null), allBases: new Set(), kqTeams: kqTeamsBefore(month) };
      for (const t of parsed.teams || []) for (const p of t.people || []) kqCtx.allBases.add(kqSplitName(String(p.name == null ? "" : p.name).trim()).base);
      // 解析脚本只把表读出来；代码规范化、姓名校准、同名区分、提醒都在这里——与 AI 导入（/api/import/kaoqin）是同一段（kqPrepareTeam）
      const teams = [];
      for (const t of parsed.teams || []) {
        const people = (t.people || []).map((p) => ({
          name: String(p.name == null ? "" : p.name).trim(), bh: String(p.bh == null ? "" : p.bh).trim(), banzu: String(p.banzu == null ? "" : p.banzu).trim(),
          gongcheng: String(p.gongcheng == null ? "" : p.gongcheng).trim(), gangwei: String(p.gangwei == null ? "" : p.gangwei).trim(), xl_days: p.xl_days, days: Object.assign({}, p.days),
        }));
        warnings.push(...kqPrepareTeam(month, t.grp, people, kqCtx));
        teams.push({ grp: t.grp, people });
      }
      // 与 AI 导入用同一组写入函数，整个月在同一个事务里换完；人员信息留空的照旧存 NULL
      const counts = impTransaction(() => {
        let nPeople = 0, nDays = 0;
        for (const t of teams) {
          impKaoqinClear(month, t.grp);
          const days = [];
          for (const p of t.people) for (const [d, c] of Object.entries(p.days)) days.push({ name: p.name, d: Number(d), code: c });
          impKaoqinWrite(month, t.grp, t.people.map(kqInfoRow), days, kqReviewRowsOf(t.people));
          for (const p of t.people) if (p.nameCal && !db.prepare("SELECT 1 FROM kaoqin_cal_log WHERE month = ? AND kind = 'name' AND grp = ? AND raw = ? AND result = ? AND how = 'auto'").get(month, t.grp, p.nameCal.raw, p.name)) {
            kqCalLog({ month, kind: "name", grp: t.grp, name: p.name, raw: p.nameCal.raw, suggest: [kqSplitName(p.nameCal.to).base], result: p.name, how: "auto", by: "system" });
          }
          nPeople += t.people.length;
          nDays += days.length;
        }
        db.prepare("INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (?, ?, ?, ?, 1, 0, 0)")
          .run(Math.floor(Date.now() / 1000), "kaoqin-import:" + month, nPeople, nDays);
        return { nPeople, nDays };
      });
      const { nPeople, nDays } = counts;
      writeAudit(currentUser, "kaoqin_import", `${month} ${nPeople}人/${nDays}条`, ip);
      try {   /* 这个月有了考勤数据（或名单被整组替换）：自动录入的新员工这时核对一遍 */
        const en = await kqEnrollRun();
        kqEnrollAudit(currentUser, ip, en, "导入考勤月表后自动核对");
        if (en) for (const [k, txt] of [["on", "新员工已自动录入考勤统计："], ["back", "新员工被整组替换冲掉，已补回「新员」队伍："], ["off", "考勤表里已有、自动录入的那条已让位："]]) if (en[k].length) warnings.push(txt + en[k].join("、"));
      } catch (e) { console.error("[新员工自动录入失败]", e.message); warnings.push("新员工自动录入核对失败：" + e.message); }
      json(res, 200, { ok: true, teams: teams.map((t) => ({ grp: t.grp, people: t.people.length })), nPeople, nDays, warnings });
      return;
    }

    /* ---------- 9. 工序班次 KPI ---------- */
    if (req.method === "GET" && pathname === "/api/kpi/data") {
      try {
        let raw = null;
        let source = "";
        const kr = await exec("SELECT value FROM ls_store WHERE key = 'kpi_raw_v1'");
        if (kr.length && kr[0].value) {
          const parsed = JSON.parse(kr[0].value);
          if (parsed && Array.isArray(parsed.days) && parsed.days.some((d) => d && d.date && d.date >= "2026-12-01")) {
            raw = parsed;
            source = "kpi_raw";
          }
        }
        if (!raw) {
          const p1 = path.join(DATA_DIR, "attendance_raw.json");
          const p2 = path.join(__dirname, "scripts_data", "attendance_raw.json");
          const fp = fs.existsSync(p1) ? p1 : (fs.existsSync(p2) ? p2 : null);
          if (fp) {
            const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
            if (parsed && Array.isArray(parsed.days) && parsed.days.some((d) => d && d.date && d.date >= "2026-12-01")) {
              raw = parsed;
              source = "file";
            }
          }
        }
        if (!raw) {
          const wr = await exec("SELECT value FROM ls_store WHERE key = 'kaoqinwarn_data_v1'");
          if (wr.length && wr[0].value) {
            const val = wr[0].value;
            const warn = val.trim().startsWith("{") ? JSON.parse(val) : JSON.parse(Buffer.from(val, "base64").toString("utf8"));
            if (warn && Array.isArray(warn.detail)) {
              const groups = new Map();
              for (const row of warn.detail) {
                if (!Array.isArray(row) || row.length < 7) continue;
                const [date, , shift, proc, machine, role, name] = row;
                if (!date || date < "2026-12-01" || !proc || !shift || !name) continue;
                const key = date + "\u0001" + proc + "\u0001" + shift;
                let g = groups.get(key);
                if (!g) {
                  g = { date: String(date), shift: String(shift), process: String(proc), reported: null, actual: null, entries: [], note: "" };
                  groups.set(key, g);
                }
                g.entries.push({ name: String(name), role: String(role || ""), machine: String(machine || "") });
              }
              const builtDays = [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.process.localeCompare(b.process) || a.shift.localeCompare(b.shift));
              if (builtDays.length) {
                raw = { days: builtDays };
                source = "kaoqinwarn";
              }
            }
          }
        }
        if (!raw) return json(res, 200, { ok: false, error: "暂无考勤原始数据（可在管理后台或接口导入 attendance_raw.json）" });
        const qr = await exec("SELECT value FROM ls_store WHERE key = 'kpi_quota_v1'");
        let quotas = {};
        if (qr.length && qr[0].value) { try { quotas = JSON.parse(qr[0].value); } catch (e) {} }
        const APPR = new Set(["学徒", "徒弟", "新员工", "实习", "见学"]);
        const days = [];
        for (const d of (raw.days || [])) {
          if (!d.date || d.date < "2026-12-01") continue;
          const leave = new Set(d.leave || []);
          const entries = (d.entries || []).filter((e) => !leave.has(e.name));
          const apps = entries.filter((e) => APPR.has(e.role));
          days.push({
            date: d.date, shift: d.shift || "", process: d.process || "",
            reported: d.reported == null ? null : d.reported,
            actual: d.actual == null ? null : d.actual,
            parsed: entries.length, apprentices: apps.length,
            appNames: apps.map((e) => e.name),
            entries: entries.map((e) => ({ name: e.name, role: e.role || "", machine: e.machine || "" })),
            note: d.note || "",
          });
        }
        json(res, 200, { ok: true, source, days, quotas, generated: new Date().toISOString() });
      } catch (e) {
        json(res, 200, { ok: false, error: e.message });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/kpi/import") {
      const body = await readBody(req, 20e6);
      if (!body || !Array.isArray(body.days)) return json(res, 400, { ok: false, error: "格式无效，需要包含 days 数组" });
      /* 入库前把机台号统一成字母开头写法（与 /api/workhour/data 读取侧同一套规则） */
      body.days.forEach((d) => {
        if (!d || !Array.isArray(d.entries)) return;
        d.entries.forEach((e) => { if (e && typeof e === "object") e.machine = normKqMachine(String(d.process || ""), e.machine); });
      });
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('kpi_raw_v1', ${qs(JSON.stringify(body))}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "kpi_import", `${body.days.length} days`, ip);
      json(res, 200, { ok: true, days: body.days.length, ts });
      return;
    }

    if (req.method === "POST" && pathname === "/api/kpi/quota") {
      const body = await readBody(req);
      const key = String(body.key || "");
      if (!/^[^\|]+\|(白班|夜班)$/.test(key)) return json(res, 400, { ok: false, error: "bad key" });
      const qr = await exec("SELECT value FROM ls_store WHERE key = 'kpi_quota_v1'");
      let quotas = {};
      if (qr.length && qr[0].value) { try { quotas = JSON.parse(qr[0].value); } catch (e) {} }
      const v = body.value;
      if (v === null || v === "" || typeof v === "undefined") delete quotas[key];
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) return json(res, 400, { ok: false, error: "bad value" });
        quotas[key] = n;
      }
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('kpi_quota_v1', ${qs(JSON.stringify(quotas))}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      json(res, 200, { ok: true, quotas });
      return;
    }

    /* ---------- 9b. 工作台首页四张汇总卡（意见 #40，2026-12-29） ----------
       首页不再整包拉大库（wms_inout_v3 的包 1.4MB），三张新卡的数字在服务端算好再给：
         lingliao 最新领料重量：wms_inout_v3.matLedger（原材料领料台账）最新有记录日期的 Σw(kg)、卷数（规格 unit=卷 的 Σj）、笔数
         huisilv  回丝率：huangsi_ledger_v1 最新有数据月份的 成本/当班 回丝率（Σ回丝/Σ用料×100）与最大日号
         jia      架数：发炼胶回丝 / 当班产生回丝（weights 每架一项）/ 返回胶收进（frames 字段）各自最新日期的当日架数
       任一键读不到 / 形状不对：对应块返回 null，接口本身不报错；要登录（走上面的登录态校验）。 */
    if (req.method === "GET" && pathname === "/api/home/cards") {
      const out = { ok: true, lingliao: null, huisilv: null, jia: null };
      try {
        const wms = await lsJson("wms_inout_v3", null);
        const ml = wms && wms.matLedger && typeof wms.matLedger === "object" ? wms.matLedger : null;
        if (ml) {
          const days = Object.keys(ml).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && ml[d] && typeof ml[d] === "object").sort();
          const d = days[days.length - 1];
          if (d) {
            const specs = (wms.specs && wms.specs.mat) || [];
            const unitOf = (code) => { const s = specs.find((x) => x && x.code === code); return (s && s.unit) || ""; };
            let kg = 0, juan = 0, n = 0;
            for (const [code, en] of Object.entries(ml[d])) {
              if (!en || typeof en !== "object") continue;
              n++;
              kg += Number(en.w) || 0;
              if (/^\s*卷\s*$/.test(unitOf(code))) juan += Number(en.j) || 0;
            }
            if (n) out.lingliao = { d, kg: Math.round(kg * 1000) / 1000, juan: Math.round(juan * 1000) / 1000, n };
          }
        }
      } catch (e) {}
      try {
        const led = await lsJson("huangsi_ledger_v1", null);
        const rowsOk = (a) => Array.isArray(a) && a.some((r) => r && (Array.isArray(r.u) || Array.isArray(r.s)));
        if (led && rowsOk(led.cost) || led && rowsOk(led.act)) {
          const sum = (rows, k) => rows.reduce((s, r) => s + (Array.isArray(r[k]) ? r[k].reduce((a, b) => a + (Number(b) || 0), 0) : 0), 0);
          const rate = (rows) => { const u = sum(rows, "u"), s = sum(rows, "s"); return u > 0 ? Math.round(s / u * 10000) / 100 : null; };
          const ds = [].concat(led.cost || [], led.act || []).map((r) => Number(r && r.d)).filter((x) => x > 0);
          out.huisilv = { ym: typeof led.ym === "string" ? led.ym : "", cost: rate(led.cost || []), act: rate(led.act || []), last: ds.length ? Math.max.apply(null, ds) : null };
        }
      } catch (e) {}
      try {
        const jiaOf = (raw, key) => {
          const recs = raw && Array.isArray(raw.records) ? raw.records : [];
          const days = {};
          for (const r of recs) {
            if (!r || typeof r !== "object") continue;
            let n = 0;
            if (key === "shou") n = Number(r.frames) || 0;
            else n = Array.isArray(r.weights) ? r.weights.length : 0;
            if (!n) continue;
            const d = String(r.date || "");
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
            days[d] = (days[d] || 0) + n;
          }
          const ds = Object.keys(days).sort();
          return ds.length ? { d: ds[ds.length - 1], n: days[ds[ds.length - 1]] } : null;
        };
        const [song, ban, shou] = await Promise.all([
          lsJson("fhj_songhuisi_v1", null), lsJson("fhj_banhuisi_v1", null), lsJson("fanhuijiao_shoujin_v1", null),
        ]);
        const s = jiaOf(song, "song"), b = jiaOf(ban, "ban"), h = jiaOf(shou, "shou");
        if (s || b || h) {
          const last = [s, b, h].filter(Boolean).map((x) => x.d).sort();
          out.jia = { song: s, ban: b, shou: h, last: last[last.length - 1] || null };
        }
      } catch (e) {}
      json(res, 200, out);
      return;
    }

    /* ---------- 10. 工时核对 · 加班管控 ---------- */
    if (req.method === "GET" && pathname === "/api/workhour/data") {
      try {
        const src = await loadWorkhourSource();
        const [settings, quotas, actions, mgmtRaw] = await Promise.all([
          whSettings(), lsJson("kpi_quota_v1", {}), lsJson("workhour_actions_v1", {}), lsJson("workhour_mgmt_v1", null),
        ]);
        if (!src) return json(res, 200, { ok: false, error: "暂无考勤原始数据（可在管理后台或接口导入）" });
        const model = buildWorkhourModel(src, settings, quotas || {}, actions || {});
        json(res, 200, Object.assign({
          ok: true, source: src.source, generated: src.generated, storedAt: src.storedAt || 0,
          window: { from: model.dates[0] || "", to: model.dates[model.dates.length - 1] || "", days: model.dates.length },
          settings, quotas: quotas || {}, mgmt: whMgmtOf(mgmtRaw), machines: KQ_MACHINES, multiOk: [...KQ_MID_MULTI_OK],
          canEditMgmt: !!currentUser && currentUser.role !== "viewer",   /* 管理岗的名单、定员、每人每天几小时：要录入权限（与 /api/workhour/mgmt 同一道门） */
          canEditRoster: !!currentUser && currentUser.role === "admin",   /* 岗位明细的人工修改只许管理员（rosterTombs 在 model 里） */
        }, model));
      } catch (e) {
        json(res, 200, { ok: false, error: e.message });
      }
      return;
    }

    /* ---------- 10a. 名单体检（考勤统计 › 名单体检，只读）----------
       GET /api/kaoqin/checkup?m=YYYY-MM：把这个月的考勤名单、每日出勤名单、考勤表照片的识别结果、上个月的名单放在一起对，
       一类一类列出对不上的地方和原因（判法与说明见 kqCheckupBuild）。不改任何数据；要登录 */
    if (req.method === "GET" && pathname === "/api/kaoqin/checkup") {
      try { json(res, 200, await kqCheckupBuild(/^\d{4}-\d{2}$/.test(String(url.searchParams.get("m") || "")) ? String(url.searchParams.get("m")) : (n => n.getFullYear() + "-" + String(n.getMonth() + 1).padStart(2, "0"))(new Date()))); }
      catch (e) { console.error("[名单体检] 没算出来", e.message); json(res, 200, { ok: false, error: "名单体检没算出来：" + e.message }); }
      return;
    }

    /* ---------- 10b. 模拟考勤（意见 #21，做在「考勤统计」页） ----------
       GET /api/simatt/data?m=YYYY-MM：这个月的推导格值（每日出勤名单 → Y1/Y3；同日双班由真实考勤 kaoqin_days 仲裁，
       没仲裁出来的列在 doubles 里、格子留空由页面红框标出）+ 手工修改（workhour_simatt_v1）+ 名单里有、名册还没有的人（extras，页面单独一组）。
       行本身页面用考勤名册（与录入表同一批人），不在这里重复给。POST /api/simatt：改格子（op=set v∈WH_SIM_VALUES / op=reset 撤销），
       只许管理员（EDITOR_WRITE_PATHS + 这里的 admin 校验），日期要在那个月里、人要在名册或名单里；返回整个 simatt 让页面原地更新。 */
    if (req.method === "GET" && pathname === "/api/simatt/data") {
      try {
        const month = /^\d{4}-\d{2}$/.test(String(url.searchParams.get("m") || "")) ? String(url.searchParams.get("m")) : (n => n.getFullYear() + "-" + String(n.getMonth() + 1).padStart(2, "0"))(new Date());   // 不带月份 = 当前月（页面总带着；以前这里写的 curMonth() 并不存在，不带月份会报错）
        const src = await loadWorkhourSource();
        const model = src ? buildWorkhourModel(src, await whSettings(), {}, {}) : { records: [], dates: [] };
        const nd = whMonthDays(month);
        const inMonth = model.records.filter((r) => r.d && r.d.startsWith(month + "-") && Number(r.d.slice(8)) <= nd);
        const people = db.prepare("SELECT name FROM kaoqin_people WHERE month = ?").all(month);
        const known = new Set(people.map((p) => p.name));
        const extras = [];
        for (const r of inMonth) {
          if (!r.n || known.has(r.n)) continue;
          known.add(r.n);
          extras.push({ grp: "", banzu: "", name: r.n, gongcheng: "", gangwei: r.r || "" });
        }
        const sim = whSimMonthCells(inMonth, month);   // { cells, doubles（双班还没定的）, resolved（已按真实考勤定的双班格数）}
        const simatt = whSimOf(await lsJson(WH_SIM_KEY, null));
        json(res, 200, {
          ok: true, month, nday: nd,
          dates: [...new Set(model.dates.filter((d) => d.startsWith(month + "-") && Number(d.slice(8)) <= nd))].sort(),
          cells: sim.cells,
          doubles: sim.doubles.filter((x) => !simatt.cells[x.d + "\u0001" + x.n]),   // 领导已经手工定过的双班格不再列（红框只标真正待定的）
          resolvedReal: sim.resolved,
          extras, simatt,
          canEditSim: !!currentUser && currentUser.role === "admin",   /* 模拟考勤改格子只许管理员（与 POST /api/simatt 同一道门） */
        });
      } catch (e) {
        json(res, 200, { ok: false, error: e.message });
      }
      return;
    }

    /* 姓名格 → 考勤名单里的人（规则见 nmParse）。页面用 persons 把「两人一格」拆成两个人各记一份；
       录入时名字离开格子也先问这里（fix = 应当改成的名单姓名）。只读，不改任何数据。
       names 一次最多 5000 个写法；month 可选（YYYY-MM），给了就用那个月的考勤名单，没给或那个月没有名单就用所有月份的 */
    if (req.method === "POST" && pathname === "/api/badge/name-map") {
      try {
        const b = await readBody(req);
        const names = Array.isArray(b.names) ? b.names : [];
        if (names.length > 5000) return json(res, 400, { ok: false, error: "names 一次最多 5000 个" });
        const month = /^\d{4}-\d{2}$/.test(String(b.month || "")) ? String(b.month) : "";
        const resolve = await kqNameResolver();
        const map = {};
        for (const raw of names) {
          const s = String(raw == null ? "" : raw).slice(0, 40);
          if (s in map) continue;
          const pr = resolve(s, month ? month + "-01" : "");
          map[s] = pr
            ? { status: pr.status, persons: pr.persons.map((p) => p.name), text: pr.text, fix: pr.fix, near: pr.near || [] }
            : { status: "noroster", persons: [], text: s, fix: null, near: [] };
        }
        return json(res, 200, { ok: true, month, map });
      } catch (e) { return json(res, 400, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 今日填报姓名标黄点选替换用的候选人清单（只读，不改任何数据）。
       参数：date=YYYY-MM-DD，shift=早|夜（可选），proc=制品/工序（如 钢丝压延/胎面/带束），pj=大工序（可选），raw=当前格原文（可选，用来把只差一字的排最前面），row=当前模板行号（可选，不算「已在其它机台」）。
       口径：同工程优先；当天考勤已有记录时，当天考勤在岗且本班未排其它机台的排最前；当天还没导入考勤时退回本工程考勤名单（本班未排其它机台的在前） */
    if (req.method === "GET" && pathname === "/api/badge/name-candidates") {
      const date = String(url.searchParams.get("date") || "").trim();
      const rawSh = String(url.searchParams.get("shift") || "").trim();
      const sh = (rawSh === "夜" || rawSh === "夜班" || rawSh === "晚班") ? "夜" : (rawSh ? "早" : "");
      const proc = String(url.searchParams.get("proc") || "").trim();
      const pj = String(url.searchParams.get("pj") || "").trim();
      const raw = String(url.searchParams.get("raw") || "").trim().slice(0, 40);
      const rowIdx = url.searchParams.get("row") != null && url.searchParams.get("row") !== "" ? Number(url.searchParams.get("row")) : -1;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { ok: false, error: "参数 date 应为 YYYY-MM-DD" });
      try {
        const month = date.slice(0, 7), day = Number(date.slice(8, 10));
        let rosterMonth = month;
        let people = db.prepare("SELECT grp, name, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ?").all(month);
        if (!people.length) {
          const latest = db.prepare("SELECT MAX(month) AS m FROM kaoqin_people").get();
          if (latest && latest.m) {
            rosterMonth = latest.m;
            people = db.prepare("SELECT grp, name, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ?").all(rosterMonth);
          }
        }
        const gc = bdProcToGc(proc, pj);
        // 收集当天考勤格（只有在考勤月份就是当月时才读当天）
        const dayCode = new Map();
        let hasDayKq = false;
        if (rosterMonth === month && day >= 1 && day <= 31) {
          const dRows = db.prepare("SELECT name, code FROM kaoqin_days WHERE month = ? AND d = ?").all(month, day);
          for (const r of dRows) {
            const c = String(r.code || "").trim();
            if (!c) continue;
            const b = kqSplitName(r.name).base;
            if (!b) continue;
            if (!dayCode.has(b) || kqCodeDay(c) > kqCodeDay(dayCode.get(b))) dayCode.set(b, c);
          }
        }
        // 按 base 名去重，并先筛同工程；若该工程没人（例如未知工序）退回全员
        const dedup = (arr) => {
          const m = new Map();
          for (const p of arr) {
            const b = kqSplitName(p.name).base;
            if (!b || m.has(b)) continue;
            m.set(b, { name: b, grp: p.grp || "", banzu: p.banzu || "", gc: kqGcNorm(p.gongcheng), gw: p.gangwei || "" });
          }
          return [...m.values()];
        };
        const allPeople = dedup(people);
        let pool = gc ? allPeople.filter((p) => p.gc === gc) : allPeople;
        let mode = gc && pool.length ? "gc_roster" : "all_roster";
        if (!pool.length) pool = allPeople;
        // 看这个工程里当天有没有考勤格（有至少一条即视为当天考勤已录入）
        for (const p of pool) { if (dayCode.has(p.name)) { hasDayKq = true; break; } }
        if (hasDayKq) mode = "day_kq";

        // 本班已在其它机台/行出现过的人（badge_v3 当前日期同班次 + 出勤名单当天同班次）；同时记录本机台与当天出勤名单里的人
        const usedAt = new Map();
        const selfRoster = new Set();
        const dayRoster = new Set();
        const bRow = db.prepare("SELECT value FROM ls_store WHERE key = 'badge_v3'").get();
        let bDoc = null;
        try { bDoc = bRow && bRow.value ? JSON.parse(String(bRow.value)) : null; } catch (e) {}
        if (bDoc && Array.isArray(bDoc.tpl) && bDoc.recs) {
          bDoc.tpl.forEach((t, i) => {
            if (i === rowIdx) return;
            if (sh && t.sh !== sh) return;
            const rec = bDoc.recs[date + "|" + i];
            if (!rec) return;
            const label = t.rt === "机台" ? t.mid : (t.rt === "组长" ? "组长·" + t.pt : t.rt);
            for (const f of NM_FIELDS) {
              const v = String(rec[f] || "").trim();
              if (v && !usedAt.has(v)) usedAt.set(v, label);
            }
          });
        }
        if (sh) {
          const M = await loadKqRosterModel();
          const kqShift = sh === "早" ? "白班" : "夜班";
          if (M && Array.isArray(M.records)) {
            const selfRow = (bDoc && Array.isArray(bDoc.tpl) && rowIdx >= 0 && bDoc.tpl[rowIdx]) ? bDoc.tpl[rowIdx] : null;
            const selfMid = selfRow && selfRow.rt === "机台" ? normKqMachineBase("", selfRow.mid || "") : "";
            for (const r of M.records) {
              if (r.d !== date || r.s !== kqShift || !r.n) continue;
              if (kqNstOk(r.nst)) dayRoster.add(r.n);
              const mid = r.m ? normKqMachineBase("", r.m) : (KQ_PROC_MID[r.p] || "");
              if (selfMid && mid === selfMid) {
                if (kqNstOk(r.nst)) selfRoster.add(r.n);
                continue;
              }
              if (!usedAt.has(r.n)) usedAt.set(r.n, mid || r.p || "出勤名单");
            }
          }
        }

        // 写法相近（near）集合：基于 raw 用 nmParse + whEdit1 找，哪怕跨工程也一并带出标在最前
        const nearSet = new Set();
        if (raw) {
          const resolve = await kqNameResolver();
          const pr = resolve ? resolve(raw, date) : null;
          if (pr && Array.isArray(pr.near)) pr.near.forEach((n) => nearSet.add(n));
          const cleanRaw = nmClean(raw);
          if (cleanRaw) {
            for (const p of allPeople) {
              if (whEdit1(cleanRaw, p.name) || (cleanRaw.length >= 2 && p.name.endsWith(cleanRaw))) nearSet.add(p.name);
            }
          }
        }

        // 组装候选清单（pool 里的所有人 + 跨工程的 near / 本机出勤名单候选）
        const inPool = new Set(pool.map((p) => p.name));
        const extra = allPeople.filter((p) => (nearSet.has(p.name) || selfRoster.has(p.name)) && !inPool.has(p.name));
        const candidates = [...extra, ...pool].map((p) => {
          const code = dayCode.get(p.name) || "";
          const onDuty = code ? kqCodeDay(code) > 0 : dayRoster.has(p.name);
          const u = usedAt.get(p.name) || "";
          return {
            name: p.name,
            gw: p.gw,
            grp: p.grp,
            banzu: p.banzu,
            gc: p.gc,
            sameGc: !gc || p.gc === gc,
            code,
            onDuty,
            selfMach: selfRoster.has(p.name),
            usedAt: u,
            near: nearSet.has(p.name),
          };
        });
        candidates.sort((a, b) => {
          if (a.selfMach !== b.selfMach) return a.selfMach ? -1 : 1;
          if (a.near !== b.near) return a.near ? -1 : 1;
          if (a.sameGc !== b.sameGc) return a.sameGc ? -1 : 1;
          if ((hasDayKq || dayRoster.size) && a.onDuty !== b.onDuty) return a.onDuty ? -1 : 1;
          const au = a.usedAt ? 1 : 0, bu = b.usedAt ? 1 : 0;
          if (au !== bu) return au - bu;
          return a.name.localeCompare(b.name, "zh-CN");
        });
        return json(res, 200, { ok: true, date, shift: sh, proc, gc, rosterMonth, hasDayKq, mode, candidates });
      } catch (e) {
        return json(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
    }

    /* 页面打开时：把云端台账里写错的姓名按考勤名单改正（与保存时同一条规则，见 nmParse）。
       只改认得出的（多了符号 / 空格、多打了字、对照表指定的），认不出的原样留着；重复调用没有副作用。
       改动后云端这一包变新，页面照常走同步层载入 */
    if (req.method === "POST" && pathname === "/api/badge/fix-names") {
      try {
        const resolve = await kqNameResolver();
        const r = await exec("SELECT value FROM ls_store WHERE key = 'badge_v3'");
        let doc = null;
        try { doc = r.length && r[0].value != null ? JSON.parse(String(r[0].value)) : null; } catch (e) {}
        const fx = doc ? badgeFixNamesInDoc(doc, resolve) : null;
        if (!fx) return json(res, 200, { ok: true, n: 0, fixes: {} });
        const v = JSON.stringify(doc), ts = Date.now();
        await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('badge_v3', ${qs(v)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
        try { await mirrorKey("badge_v3", v); } catch (e) { console.error("[镜像失败] badge_v3", e.message); }
        await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), 'namefix:badge_v3', 0, 0, 0, ${fx.n}, 0)`).catch(() => {});
        writeAudit(currentUser, "badge_name_fix", "按考勤名单改正半制品台账姓名 " + fx.n + " 格：" + Object.entries(fx.fixes).map(([a, c]) => a + "→" + c).join("、").slice(0, 300), ip);
        return json(res, 200, { ok: true, n: fx.n, fixes: fx.fixes, ts });
      } catch (e) { return json(res, 200, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 报废页打开时：出勤名单已经到了、台账里姓名还空着的，按出勤名单补上（只填空格；与导入的「补人员」是同一份规则，见 bdAutoRosterFill）。
       补了的话记成一个批次（管理后台可整批撤销），没有可补的什么都不留。要录入权限（只读账号在 EDITOR_WRITE_PATHS 那里被拦） */
    if (req.method === "POST" && pathname === "/api/badge/roster-fill") {
      try { return json(res, 200, await bdAutoRosterFill(currentUser, ip)); }
      catch (e) { console.error("[报废页自动补人员]", (currentUser && currentUser.username) || "-", e && e.message); return json(res, 200, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 某一天某一班的「出勤名单 → 今日填报人员」方案（页面「从出勤名单调取」的预览用；规则见 kqRosterPlan）。
       现状一栏按云端那份填报记录算，页面会用自己当前的数据再对一遍 */
    if (req.method === "GET" && pathname === "/api/workhour/roster-plan") {
      const date = String(url.searchParams.get("date") || ""), sh = String(url.searchParams.get("shift") || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (sh !== "早" && sh !== "夜")) return json(res, 400, { ok: false, error: "参数应为 date=YYYY-MM-DD、shift=早 或 夜" });
      try {
        const M = await loadKqRosterModel();
        if (!M) return json(res, 200, { ok: false, error: "出勤名单里还没有数据（请先在「" + modName("kaoqin-warn-kpi") + "」导入出勤名单）" });
        if (!M.dates.includes(date)) return json(res, 200, { ok: false, error: "出勤名单里没有 " + date + "，请先导入当天考勤", window: M.window });
        const r = db.prepare("SELECT value FROM ls_store WHERE key = 'badge_v3'").get();
        let doc = null;
        try { doc = r && r.value != null ? JSON.parse(String(r.value)) : null; } catch (e) {}
        if (!doc || !Array.isArray(doc.tpl)) return json(res, 200, { ok: false, error: "报废页的机台模板还没建立，请先打开一次「" + modName("badge") + "」页面" });
        const plan = kqRosterPlan(M, date, sh, doc.tpl, doc.recs || {});
        // JSON 里没有 Map / Set：mach 转成普通对象（页面的「未填入清单」要用）
        const mach = {};
        for (const [k, g] of plan.mach) mach[k] = { mid: g.mid, raws: [...g.raws], main: g.main, assist: g.assist };
        json(res, 200, { ok: true, plan: Object.assign(plan, { mach }) });
      } catch (e) {
        json(res, 200, { ok: false, error: e.message });
      }
      return;
    }

    /* 手动跑一遍「新员工自动录入考勤统计」（规则见 kqEnrollRun）。出勤名单导入后系统会自己跑，
       这个接口给工时核对页打开时补调用（功能上线前的存量名单也要过一遍）。要录入权限 */
    if (req.method === "POST" && pathname === "/api/workhour/enroll") {
      try {
        let b = {};
        try { b = (await readBody(req)) || {}; } catch (e) {}
        const force = Array.isArray(b.force) ? b.force.map((x) => String(x == null ? "" : x).trim().slice(0, 20)).filter(Boolean).slice(0, 50) : [];   // 页面「现在录入」：不看「满两天」那条
        const en = await kqEnrollRun(force);
        kqEnrollAudit(currentUser, ip, en, force.length ? "页面手动录入新员工" : "工时核对页打开时自动核对");
        return json(res, 200, Object.assign({ ok: true }, en ? { enroll: en } : {}));
      } catch (e) { return json(res, 200, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 「姓名对照表」加一条：出勤名单里的某个写法就是考勤名单里的某人（规则见 kqCalOne）。
       与岗效报表的「姓名对照表」是同一份（gangxiao_alias_v1），两边的台账姓名、出勤名单都按它认 */
    if (req.method === "POST" && pathname === "/api/workhour/alias") {
      try {
        const b = await readBody(req);
        const raw = String(b.raw == null ? "" : b.raw).trim().replace(/\s+/g, ""), name = String(b.name == null ? "" : b.name).trim();
        if (!raw || raw.length > 20 || !name || name.length > 20) return json(res, 400, { ok: false, error: "raw（名单里的写法）和 name（考勤名单里的姓名）都要填" });
        const hit = await exec("SELECT 1 FROM kaoqin_people WHERE name = " + qs(name) + " OR name LIKE " + qs(name + "(%") + " LIMIT 1");
        if (!hit.length) return json(res, 400, { ok: false, error: "考勤统计的名单里没有「" + name + "」" });
        const cur = (await lsJson("gangxiao_alias_v1", {})) || {};
        cur[raw] = name;
        const ts = Date.now();
        await exec("INSERT INTO ls_store (key, value, updated_at) VALUES ('gangxiao_alias_v1', " + qs(JSON.stringify(cur)) + ", " + ts + ") ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at");
        writeAudit(currentUser, "kq_alias", "出勤名单写法「" + raw + "」= " + name, ip);
        return json(res, 200, { ok: true, raw, name });
      } catch (e) { return json(res, 400, { ok: false, error: String((e && e.message) || e) }); }
    }
    /* 人名更正（意见 #7 追加；规则见 nfPlan / nfApply）：预览 → 确认 → 各处一起改，记一笔。只许管理员（录入员、只读账号、导入令牌都进不来） */
    if (pathname.startsWith("/api/names/fix/")) {
      if (!currentUser || currentUser.role !== "admin") return json(res, 403, { ok: false, error: "人名更正只有管理员能做" });
      const sub = pathname.slice("/api/names/fix/".length);
      try {
        if (req.method === "GET" && sub === "meta") return json(res, 200, Object.assign({ ok: true }, await nfMeta()));
        if (req.method === "POST" && sub === "preview") {
          const a = nfArgs(await readBody(req));
          if (a.error) return json(res, 400, { ok: false, error: a.error });
          return json(res, 200, Object.assign({ ok: true }, await nfPlan(a.raw, a.name)));
        }
        if (req.method === "POST" && sub === "apply") {
          const a = nfArgs(await readBody(req));
          if (a.error) return json(res, 400, { ok: false, error: a.error });
          return json(res, 200, Object.assign({ ok: true }, await nfApply(currentUser, ip, a.raw, a.name)));
        }
        if (req.method === "POST" && sub === "alias-del") {
          const b = await readBody(req), raw = nfName(b.raw);
          if (!raw) return json(res, 400, { ok: false, error: "要写明删哪个写法" });
          const alias = (await lsJson("gangxiao_alias_v1", {})) || {};
          let hit = null;
          for (const k of Object.keys(alias)) if (nfKey(k) === nfKey(raw)) { hit = { raw: k, name: alias[k] }; delete alias[k]; }
          if (!hit) return json(res, 404, { ok: false, error: "对照表里没有「" + raw + "」这个写法" });
          await nfAliasSave(alias);
          await nfLogAdd({ kind: "del", by: currentUser.display_name || currentUser.username, raw: hit.raw, name: hit.name });
          writeAudit(currentUser, "name_fix_alias_del", "删掉姓名对照表：「" + hit.raw + "」= " + hit.name + "（只影响以后，已更正的记录不回退）", ip);
          return json(res, 200, { ok: true, raw: hit.raw, name: hit.name });
        }
        return json(res, 404, { ok: false, error: "接口不存在" });
      } catch (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    }

    if (req.method === "POST" && pathname === "/api/workhour/settings") {
      const b = await readBody(req);
      const num = (v) => (v === null || v === undefined || (typeof v === "string" && !v.trim()) ? NaN : Number(v));
      const remindDay = Math.round(num(b.remindDay)), restDay = Math.round(num(b.restDay));
      if (!(remindDay >= 1 && remindDay <= 31)) return json(res, 400, { ok: false, error: "提醒线需为 1~31 的整数" });
      if (!(restDay > remindDay && restDay <= 31)) return json(res, 400, { ok: false, error: "休息线必须大于提醒线" });
      if (!b.shiftHours || typeof b.shiftHours !== "object") return json(res, 400, { ok: false, error: "缺少班次时长" });
      const shiftHours = {};
      for (const [k, v] of Object.entries(b.shiftHours)) {
        const h = num(v);
        if (!/^[\u4e00-\u9fa5A-Za-z0-9]{1,6}$/.test(k)) continue;
        if (!(h >= 0.5 && h <= 24)) return json(res, 400, { ok: false, error: `「${k}」的班次时长需在 0.5 ~ 24 小时之间` });
        shiftHours[k] = h;
      }
      const placeholders = [...new Set((Array.isArray(b.placeholders) ? b.placeholders : []).map((s) => String(s).trim()).filter(Boolean))].slice(0, 20);
      if (placeholders.some((s) => s.length > 12)) return json(res, 400, { ok: false, error: "占位姓名过长" });
      const next = { shiftHours, remindDay, restDay, placeholders };
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('workhour_settings_v1', ${qs(JSON.stringify(next))}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "workhour_settings", `提醒 ${remindDay} 天 / 休息 ${restDay} 天 / 时长 ${Object.entries(shiftHours).map(([k, v]) => k + v + "h").join(" ")}`, ip);
      json(res, 200, { ok: true, settings: next });
      return;
    }

    /* 岗位明细的人工修改（用户 2026-12-10；存法见 WH_RE_KEY）。只许管理员：录入员、只读账号、导入令牌都进不来。
       请求体 { op, d, s, p, m, r, n, to?, note? }，d s p m r n 是页面上现在显示的那条记录的位置（改过的记录显示的是改以后的值）。
         op=edit  to:{n?,m?,r?} 要改成的新值（只带改了的项）；源记录写 edits，加的人直接改 adds 里那一条
         op=add   加一个人（d s p m r n 就是要加的；这一天这一班在名单里存在才行）
         op=del   删一个人；源记录写 dels，加的人从 adds 里去掉
         op=undo  撤销：被删的恢复、改过的还原、加的去掉；也可以直接给 key，撤销一条已经对不上的修改
       校验不过一律 400 + 中文错误；每次成功记审计、写 log */
    if (req.method === "POST" && pathname === "/api/workhour/roster-edit") {
      if (!currentUser || currentUser.role !== "admin") return json(res, 403, { ok: false, error: "岗位明细的人工修改只有管理员能做" });
      const user = currentUser.display_name || currentUser.username;
      const save = async (ov, text) => {
        const ts = Date.now();
        ov.log.push({ t: "op", at: ts, by: user, text });
        if (ov.log.length > 300) ov.log.splice(0, ov.log.length - 300);
        await exec("INSERT INTO ls_store (key, value, updated_at) VALUES ('workhour_roster_edit_v1', " + qs(JSON.stringify(ov)) + ", " + ts + ") ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = " + ts);
        writeAudit(currentUser, "workhour_roster_edit", text, ip);
      };
      try {
        const b = (await readBody(req)) || {};
        const op = String(b.op || "");
        const ov = whRosterEditOf(await lsJson(WH_RE_KEY, null));
        const src = await loadWorkhourSource();
        if (!src) return json(res, 400, { ok: false, error: "还没有出勤名单" });
        src.rosterEdit = ov;
        const model = buildWorkhourModel(src, await whSettings(), {}, {});
        const tombs = model.rosterTombs || [];
        const str = (v) => (v == null ? "" : String(v).trim());
        const same = (r, o) => r.d === str(o.d) && r.s === str(o.s) && r.p === str(o.p) && r.m === str(o.m) && r.r === str(o.r) && r.n === str(o.n);
        const describe = (r) => r.d + " " + r.s + " " + r.p + " " + (r.m || "—") + " " + (r.r || "—") + " " + r.n;
        const badName = () => json(res, 400, { ok: false, error: "姓名应是 1~20 个字；几个人要分开加，不要写成「张三、李四」" });
        const badStr = (k) => json(res, 400, { ok: false, error: "「" + k + "」不超过 20 个字，不要带换行" });
        if (op === "undo" && typeof b.key === "string") {
          if (ov.edits[b.key]) { delete ov.edits[b.key]; await save(ov, "撤销修改：" + describe(whReUnkey(b.key))); return json(res, 200, { ok: true }); }
          if (ov.dels[b.key]) { delete ov.dels[b.key]; await save(ov, "撤销删除：" + describe(whReUnkey(b.key))); return json(res, 200, { ok: true }); }
          return json(res, 404, { ok: false, error: "这条修改已经不存在了" });
        }
        const day = str(b.d);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || isNaN(Date.parse(day + "T00:00:00"))) return json(res, 400, { ok: false, error: "日期格式应为合法的 YYYY-MM-DD" });
        const cur = model.records.find((r) => same(r, b)) || null;        /* 页面上现在显示的那条 */
        const tomb = cur ? null : tombs.find((r) => same(r, b)) || null;  /* 已经被删掉的 */
        const at = Date.now(), note = str(b.note).slice(0, 100);
        /* 名单里原有记录的键：改过的记录显示的是改以后的值，原值在 ovFrom */
        const srcOf = (r) => Object.assign({ d: r.d, s: r.s, p: r.p }, r.ovFrom || { m: r.m, r: r.r, n: r.n });
        const addOf = (r) => ov.adds.find((a) => same(a, r)) || null;
        /* 同一天同一班次里，除了自己（except）还有没有叫这个名的人 */
        const clash = (name, except) => model.records.some((r) => r !== except && r.d === day && r.s === except.s && r.n === name);

        if (op === "edit") {
          if (!cur) return json(res, tomb ? 400 : 404, { ok: false, error: tomb ? "这个人已经被删掉了，要先恢复才能改" : "名单里没有这一条（可能刚被导入的名单改了），刷新页面再看" });
          const to = b.to && typeof b.to === "object" ? b.to : {};
          const nn = to.n !== undefined ? str(to.n) : cur.n, nm = to.m !== undefined ? str(to.m) : cur.m, nr = to.r !== undefined ? str(to.r) : cur.r;
          if (!whReName(nn)) return badName();
          if (!whReStr(nm, true)) return badStr("机台");
          if (!whReStr(nr, true)) return badStr("岗位");
          if (nn === cur.n && nm === cur.m && nr === cur.r) return json(res, 400, { ok: false, error: "没有改动" });
          if (nn !== cur.n && clash(nn, cur)) return json(res, 400, { ok: false, error: "这天这个班次已经有「" + nn + "」了（一个人一天一个班次只能出现一次）" });
          const add = addOf(cur);
          if (add) {   /* 加的人：直接改 adds 里那一条 */
            add.n = nn; add.m = nm; add.r = nr; add.at = at; add.by = user; add.note = note;
            await save(ov, "修改（加的人）：" + describe(cur) + " → " + describe(add));
            return json(res, 200, { ok: true });
          }
          const k = whReKey(srcOf(cur)), was = srcOf(cur);
          const e = Object.assign({}, ov.edits[k] || {}, { at, by: user });
          if (note) e.note = note; else delete e.note;
          if (nn !== was.n) e.n = nn; else delete e.n;
          if (nm !== was.m) e.m = nm; else delete e.m;
          if (nr !== was.r) e.r = nr; else delete e.r;
          const after = { d: was.d, s: was.s, p: was.p, m: nm, r: nr, n: nn };
          if (e.n === undefined && e.m === undefined && e.r === undefined) { delete ov.edits[k]; await save(ov, "改回原样：" + describe(was)); }
          else { ov.edits[k] = e; await save(ov, "修改：" + describe(was) + " → " + describe(after) + (note ? "（" + note + "）" : "")); }
          return json(res, 200, { ok: true });
        }
        if (op === "add") {
          const c = { d: day, s: str(b.s), p: str(b.p), m: str(b.m), r: str(b.r), n: str(b.n) };
          if (!whReName(c.n)) return badName();
          if (!whReStr(c.s)) return badStr("班次");
          if (!whReStr(c.p)) return badStr("工序");
          if (!whReStr(c.m, true)) return badStr("机台");
          if (!whReStr(c.r, true)) return badStr("岗位");
          if (!(src.days || []).some((x) => x.date === day && x.shift === c.s && x.process === c.p)) return json(res, 400, { ok: false, error: "这一天没有「" + c.p + " " + c.s + "」的名单，不能在这里加人" });
          if (clash(c.n, c)) return json(res, 400, { ok: false, error: "这天这个班次已经有「" + c.n + "」了（一个人一天一个班次只能出现一次）" });
          if (ov.adds.some((a) => whReKey(a) === whReKey(c))) return json(res, 400, { ok: false, error: "这个人已经加过了" });
          const a = Object.assign({ at, by: user, note }, c);
          ov.adds.push(a);
          await save(ov, "加人：" + describe(a) + (note ? "（" + note + "）" : ""));
          return json(res, 200, { ok: true });
        }
        if (op === "del") {
          if (tomb) return json(res, 400, { ok: false, error: "这个人已经删掉了" });
          if (!cur) return json(res, 404, { ok: false, error: "名单里没有这一条（可能刚被导入的名单改了），刷新页面再看" });
          const add = addOf(cur);
          if (add) { ov.adds.splice(ov.adds.indexOf(add), 1); await save(ov, "删掉（加的人）：" + describe(add)); return json(res, 200, { ok: true }); }
          const k = whReKey(srcOf(cur)), was = srcOf(cur);
          ov.dels[k] = { at, by: user, note };
          delete ov.edits[k];
          await save(ov, "删掉：" + describe(was) + (note ? "（" + note + "）" : ""));
          return json(res, 200, { ok: true });
        }
        if (op === "undo") {
          if (cur) {
            const add = addOf(cur);
            if (add) { ov.adds.splice(ov.adds.indexOf(add), 1); await save(ov, "撤销加人：" + describe(add)); return json(res, 200, { ok: true }); }
            const k = whReKey(srcOf(cur));
            if (ov.edits[k]) { delete ov.edits[k]; await save(ov, "撤销修改：" + describe(srcOf(cur))); return json(res, 200, { ok: true }); }
            return json(res, 400, { ok: false, error: "这条记录没有人工修改" });
          }
          if (tomb) { const k = whReKey(tomb); delete ov.dels[k]; await save(ov, "撤销删除：" + describe(tomb)); return json(res, 200, { ok: true }); }
          return json(res, 404, { ok: false, error: "名单里没有这一条" });
        }
        return json(res, 400, { ok: false, error: "op 应为 edit / add / del / undo" });
      } catch (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 模拟考勤改格子（意见 #21，做在「考勤统计」页）。请求体：
         {op:"set", d, n, v}     v ∈ WH_SIM_VALUES（Y1/Y3/休/常见假别/""）；from = 改之前格子显示的值（手工值优先，没有就是名单推导值）
         {op:"reset", d, n}      撤销这格的手工修改，回到名单推导值（也记一条 log，t = reset）
     日期必须合法且是当月存在的日子（草表可以先填没名单数据的日子），人必须在这个月名册或名单里，免得打错字存进没用的格子。
     只许管理员（与 /api/simatt 的读取同一道门）。返回整个 simatt {cells, log}：页面拿它原地更新，不用整页重拉。 */
    if (req.method === "POST" && pathname === "/api/simatt") {
      if (!currentUser || currentUser.role !== "admin") return json(res, 403, { ok: false, error: "模拟考勤只有管理员能改" });
      const user = currentUser.display_name || currentUser.username;
      try {
        const b = (await readBody(req)) || {};
        const op = String(b.op || "");
        const d = String(b.d || ""), n = String(b.n || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(Date.parse(d + "T00:00:00"))) return json(res, 400, { ok: false, error: "日期格式应为合法的 YYYY-MM-DD" });
        const [yy, mm] = d.split("-").map(Number);
        if (!yy || !mm || Number(d.slice(8)) < 1 || Number(d.slice(8)) > new Date(yy, mm, 0).getDate()) return json(res, 400, { ok: false, error: d + " 不是真实存在的日子" });
        if (!whReName(n)) return json(res, 400, { ok: false, error: "姓名应是 1~20 个字" });
        const ov = whSimOf(await lsJson(WH_SIM_KEY, null));
        const src = await loadWorkhourSource();
        const model = src ? buildWorkhourModel(src, await whSettings(), {}, {}) : { records: [], dates: [] };
        if (!whSimRowNames(d.slice(0, 7), model.records).has(n)) return json(res, 400, { ok: false, error: "考勤名册和出勤名单里都没有「" + n + "」，改不了这一格" });
        const realMap = whSimRealMap(d.slice(0, 7));
        const derivedOf = () => whSimCell(model.records, realMap, d, n).v;   // 与页面显示同一套推导（含真实考勤仲裁）
        const k = d + "\u0001" + n, now = Date.now();
        const save = async (t, from, to, text) => {
          ov.log.push({ t, d, n, from, to, at: now, by: user });
          if (ov.log.length > 2000) ov.log.splice(0, ov.log.length - 2000);
          const ts = Date.now();
          await exec("INSERT INTO ls_store (key, value, updated_at) VALUES ('workhour_simatt_v1', " + qs(JSON.stringify(ov)) + ", " + ts + ") ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = " + ts);
          writeAudit(currentUser, "workhour_simatt", text, ip);
        };
        if (op === "set") {
          const v = typeof b.v === "string" ? b.v : undefined;
          if (v === undefined || !WH_SIM_VALUES.includes(v)) return json(res, 400, { ok: false, error: "v 应为 Y1 / Y3 / 休 / 常见假别（E + M A B 0）/ 空字符串" });
          const from = ov.cells[k] ? ov.cells[k].v : derivedOf();
          if (from === v) return json(res, 400, { ok: false, error: "没有改动（这格现在是 " + (from || "空") + "）" });
          ov.cells[k] = { v, at: now, by: user };
          await save("set", from, v, "模拟考勤 " + d + " " + n + "：" + (from || "空") + " → " + (v || "空"));
          return json(res, 200, { ok: true, simatt: ov });
        }
        if (op === "reset") {
          const c = ov.cells[k];
          if (!c) return json(res, 400, { ok: false, error: "这一格没有手工修改" });
          delete ov.cells[k];
          const to = derivedOf();
          await save("reset", c.v, to, "模拟考勤撤销 " + d + " " + n + "：" + (c.v || "空") + " → " + (to || "空"));
          return json(res, 200, { ok: true, simatt: ov });
        }
        return json(res, 400, { ok: false, error: "op 应为 set / reset" });
      } catch (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    }

    /* 每日出勤名单「管理岗」的定员 / 在岗名单（意见 #7）。服务管理岗卡片、当日 KPI 汇报框和「标准工时核对」里的「管理岗 · 全天」一行，
       加班管控不算管理岗。请求体里带哪一项改哪一项：
         quotas  { 担当: 定员, 值班长: 定员 }               只认这两个岗位（值 0~50 整数）
         people  { 担当: [姓名…], 值班长: [姓名…] } + date  某天在岗的名单；只改传来的岗位，空数组 = 这天录过、一个都没有
         pool    { 担当: [姓名…], 值班长: [姓名…] }         名单库，整份替换（每个岗位最多 100 人）
         actual  { 日期: { 担当: 人数 } } + date        早先手填的实到（兼容保留；null = 清除当天手填）
         hours   { 姓名: 8 或 12 } + date               某天某个管理岗按几小时计（12 = 改回默认，并忘掉这个人的 8 小时设置）
       要录入权限（与 /api/workhour/settings 同一道门，只读账号在 EDITOR_WRITE_PATHS 那里被拦） */
    if (req.method === "POST" && pathname === "/api/workhour/mgmt") {
      const b = await readBody(req);
      const numOrNaN = (v) => (v === null || v === undefined || (typeof v === "string" && !v.trim()) ? NaN : Number(v));
      const badNum = (k, label) => json(res, 400, { ok: false, error: `「${k}」的${label}需为 0 ~ 50 的整数` });
      const badDate = () => json(res, 400, { ok: false, error: "日期格式应为合法的 YYYY-MM-DD" });
      const next = whMgmtOf(await lsJson("workhour_mgmt_v1", null));
      const what = [];
      if (b.quotas !== undefined && b.quotas !== null) {
        if (!b.quotas || typeof b.quotas !== "object" || Array.isArray(b.quotas)) return json(res, 400, { ok: false, error: "quotas 应为 { 担当: 定员, 值班长·白班: 定员, 值班长·夜班: 定员 }" });
        for (const [k, v] of Object.entries(b.quotas)) {
          if (!WH_MGMT_ROLES.includes(k)) return json(res, 400, { ok: false, error: "管理岗只有 担当 / 值班长·白班 / 值班长·夜班，不认「" + k + "」" });
          const n = numOrNaN(v);
          if (!Number.isInteger(n) || n < 0 || n > 50) return badNum(k, "定员");
          next.quotas[k] = n;
        }
        what.push(`定员 ${whMgmtLabel("担当")} ${next.quotas["担当"]} 人 / ${whMgmtLabel("值班长·白班")} ${next.quotas["值班长·白班"]} 人 / ${whMgmtLabel("值班长·夜班")} ${next.quotas["值班长·夜班"]} 人`);
      }
      if (b.pool !== undefined) {
        if (!b.pool || typeof b.pool !== "object" || Array.isArray(b.pool)) return json(res, 400, { ok: false, error: "pool 应为 { 担当: [姓名…], 值班长·白班: [姓名…], 值班长·夜班: [姓名…] }" });
        for (const [k, v] of Object.entries(b.pool)) {
          if (!WH_MGMT_ROLES.includes(k)) return json(res, 400, { ok: false, error: "管理岗只有 担当 / 值班长·白班 / 值班长·夜班，不认「" + k + "」" });
          const names = whMgmtNames(v, 100);
          if (!names) return json(res, 400, { ok: false, error: "「" + k + "」的名单库应是姓名数组（每个 1~20 个字，最多 100 人；几个人要分开写，不要写成「张三、李四」）" });
          next.pool[k] = names;
        }
        what.push(`名单库 ${whMgmtLabel("担当")} ${next.pool["担当"].length} 人 / ${whMgmtLabel("值班长·白班")} ${next.pool["值班长·白班"].length} 人 / ${whMgmtLabel("值班长·夜班")} ${next.pool["值班长·夜班"].length} 人`);
      }
      if (b.people !== undefined) {
        const dt = String(b.date || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || isNaN(Date.parse(dt + "T00:00:00"))) return badDate();
        if (!b.people || typeof b.people !== "object" || Array.isArray(b.people)) return json(res, 400, { ok: false, error: "people 应为 { 担当: [姓名…], 值班长·白班: [姓名…], 值班长·夜班: [姓名…] }" });
        const day = Object.assign({}, next.people[dt] || {});
        for (const [k, v] of Object.entries(b.people)) {
          if (!WH_MGMT_ROLES.includes(k)) return json(res, 400, { ok: false, error: "管理岗只有 担当 / 值班长·白班 / 值班长·夜班，不认「" + k + "」" });
          const names = whMgmtNames(v, 50);
          if (!names) return json(res, 400, { ok: false, error: "「" + k + "」这一天的名单应是姓名数组（每个 1~20 个字，最多 50 人；几个人要分开写，不要写成「张三、李四」）" });
          day[k] = names;
          what.push(dt + " 「" + whMgmtLabel(k) + "」在岗：" + (names.length ? names.join("、") : "无"));
        }
        next.people[dt] = day;
        // 名单里的人：以前标过 8 小时的默认还按 8 小时；名单里已经没有的人，那天的标记一并去掉
        const all = WH_MGMT_ROLES.reduce((s, r) => s.concat(day[r] || []), []);
        const hs = next.hours[dt] || (next.hours[dt] = {});
        for (const nm of all) if (hs[nm] === undefined && next.def[nm] === WH_MGMT_SHORT) hs[nm] = WH_MGMT_SHORT;
        for (const nm of Object.keys(hs)) if (!all.includes(nm)) delete hs[nm];
        if (!Object.keys(hs).length) delete next.hours[dt];
      }
      if (b.hours !== undefined && b.hours !== null) {
        const dt = String(b.date || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || isNaN(Date.parse(dt + "T00:00:00"))) return badDate();
        if (!b.hours || typeof b.hours !== "object" || Array.isArray(b.hours)) return json(res, 400, { ok: false, error: "hours 应为 { 姓名: 8 或 12 }" });
        for (const [nm, v] of Object.entries(b.hours)) {
          if (!whMgmtShortName(nm)) return json(res, 400, { ok: false, error: "「" + nm + "」不像一个姓名" });
          const n = v === null ? WH_MGMT_DEFAULT_HOURS : numOrNaN(v);
          if (n !== WH_MGMT_SHORT && n !== WH_MGMT_DEFAULT_HOURS) return json(res, 400, { ok: false, error: "管理岗每人每天只能按 12 小时或 8 小时计" });
          const dayH = next.hours[dt] || (next.hours[dt] = {});
          if (n === WH_MGMT_SHORT) { dayH[nm] = WH_MGMT_SHORT; next.def[nm] = WH_MGMT_SHORT; }   // 记住这个人上 8 小时，以后别的日期默认照这个算
          else { delete dayH[nm]; delete next.def[nm]; if (!Object.keys(dayH).length) delete next.hours[dt]; }
          what.push(dt + " 「" + nm + "」按 " + n + " 小时计");
        }
      }
      if (b.actual !== undefined && b.actual !== null) {
        const dt = String(b.date || "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || isNaN(Date.parse(dt + "T00:00:00"))) return badDate();
        if (!b.actual || typeof b.actual !== "object" || Array.isArray(b.actual)) return json(res, 400, { ok: false, error: "actual 应为 { 担当: 实到人数, 值班长·白班: 实到人数, 值班长·夜班: 实到人数 }" });
        const day = Object.assign({}, next.actual[dt] || {});
        for (const [k, v] of Object.entries(b.actual)) {
          if (!WH_MGMT_ROLES.includes(k)) return json(res, 400, { ok: false, error: "管理岗只有 担当 / 值班长·白班 / 值班长·夜班，不认「" + k + "」" });
          if (v === null) { day[k] = null; what.push(dt + " 担当/值班长实到：「" + whMgmtLabel(k) + "」已清除"); continue; }
          const n = numOrNaN(v);
          if (!Number.isInteger(n) || n < 0 || n > 50) return badNum(k, "实到人数");
          day[k] = n;
          what.push(dt + " 「" + whMgmtLabel(k) + "」实到 " + n + " 人");
        }
        next.actual[dt] = day;
      }
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('workhour_mgmt_v1', ${qs(JSON.stringify(next))}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "workhour_mgmt", what.join("；") || "无修改", ip);
      json(res, 200, { ok: true, mgmt: next });
      return;
    }

    if (req.method === "POST" && pathname === "/api/workhour/action") {
      const { name, action, date, note } = await readBody(req);
      const nm = String(name || "").trim();
      if (!nm || nm.length > 20) return json(res, 400, { ok: false, error: "姓名无效" });
      if (!["rest", "ack", "undo"].includes(action)) return json(res, 400, { ok: false, error: "未知操作" });
      const dt = String(date || "");
      if (dt && !/^\d{4}-\d{2}-\d{2}$/.test(dt)) return json(res, 400, { ok: false, error: "休息日期格式应为 YYYY-MM-DD" });
      if (action === "rest" && !dt) return json(res, 400, { ok: false, error: "请选择休息日期" });
      const src = await loadWorkhourSource();
      if (!src) return json(res, 400, { ok: false, error: "暂无考勤原始数据" });
      const [settings, actions] = await Promise.all([whSettings(), lsJson("workhour_actions_v1", {})]);
      const person = buildWorkhourModel(src, settings, {}, {}).people.find((p) => p.name === nm);
      if (!person) return json(res, 400, { ok: false, error: `名单里没有「${nm}」` });
      if (action !== "undo" && !person.streak) return json(res, 400, { ok: false, error: `「${nm}」当前没有连班记录` });
      const next = Object.assign({}, actions || {});
      if (action === "undo") delete next[nm];
      else next[nm] = { kind: action, date: dt, note: String(note || "").trim().slice(0, 200), roundStart: person.start, by: currentUser.username, at: Date.now() };
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('workhour_actions_v1', ${qs(JSON.stringify(next))}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "workhour_action", `${nm} ${{ rest: "安排休息", ack: "已知晓", undo: "撤销" }[action]}${dt ? " " + dt : ""}${note ? " " + String(note).trim().slice(0, 60) : ""}`, ip);
      json(res, 200, { ok: true });
      return;
    }

    /* ---------- 11. AI 数据导入（令牌或登录态均可；见「AI 数据导入」一节） ---------- */
    if (pathname === "/api/import" || pathname.startsWith("/api/import/")) {
      try {
        return await handleImportApi(req, res, url, pathname, currentUser, ip);
      } catch (e) {
        // 校验失败 / 版本冲突等「预期内」的错误原样告诉调用方，其余交给外层记 500
        if (e && e.expose && e.status) {
          return json(res, e.status, Object.assign({ ok: false, error: e.message }, e.errors ? { errors: e.errors } : {}, e.code ? { code: e.code } : {}));
        }
        throw e;
      }
    }

    /* ---------- 12. 意见反馈（登录即可提交；谁能改状态、谁能看，规则见「意见反馈」一节） ---------- */
    if (pathname === "/api/feedback" || pathname.startsWith("/api/feedback/")) {
      return await handleFeedbackApi(req, res, url, pathname, currentUser, ip);
    }

    /* ---------- 13. 考勤扫描件识别（登录即可看任务；上传 / 回答 / 重试 / 取消要录入员以上，规则在 lib/ocr.js） ---------- */
    if (pathname === "/api/ocr" || pathname.startsWith("/api/ocr/")) {
      return await OCR.route(req, res, url, pathname, currentUser, ip);
    }

    json(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    sendErr(res, e);
  }
});

// 优雅退出：蓝绿切换停止旧进程时等在途请求处理完再关闭 SQLite
function gracefulShutdown(sig) {
  console.log(`[信号 ${sig}] 准备优雅停止服务 (PID=${process.pid}, PORT=${PORT})...`);
  server.close(() => {
    try { db.close(); } catch (e) {}
    process.exit(0);
  });
  setTimeout(() => {
    try { db.close(); } catch (e) {}
    process.exit(0);
  }, 5000).unref();
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

server.listen(PORT, HOST, () => {
  console.log(`车间台账工作台(云端版)已启动: http://${HOST}:${PORT} | version=${VERSION_INFO.commit} | db=${DB_PATH}`);
  try { OCR.boot(); } catch (e) { console.error("[扫描件识别] 启动失败", e.message); }
});

/* 启动后按归属把镜像表重建一遍：两个整包键以前是全量互相镜像的，线上镜像表里现在是「谁最后推送谁说了算」的旧状态；
   页面不读镜像表，所以不用抢时间——延迟一下再跑，失败（比如蓝绿切换时旧进程正占着写锁）就隔会儿再试，最多三次。 */
async function remirrorOwnedKeys(attempt) {
  for (const key of Object.keys(M)) {
    if (!M[key].owns) continue;
    try {
      const r = db.prepare("SELECT value FROM ls_store WHERE key = ?").get(key);
      if (r && r.value != null) await mirrorKey(key, String(r.value));
    } catch (e) {
      console.error("[镜像重建失败]", key, e.message);
      if (attempt < 3) setTimeout(() => remirrorOwnedKeys(attempt + 1), 15000).unref();
      return;
    }
  }
}
setTimeout(() => remirrorOwnedKeys(1), 3000).unref();
