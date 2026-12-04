/**
 * 车间台账工作台 · 云端版服务器（Node 22 原生 SQLite，零外部 npm 依赖）
 * - 多账号分级权限（admin / editor / viewer）+ HttpOnly 签名会话 Cookie
 * - 代码与数据彻底分离：页面仅读磁盘文件（停用旧 PAGE_SYNC 覆写），数据存独立 DB_PATH
 * - 支持蓝绿双端口无感在线更新（通过 GitHub 拉取）+ SQLite 热备 + 操作审计
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { execFile, spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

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
  return {
    commit: c,
    short: c === "local-dev" ? "" : c.slice(0, 7),
    label: versionLabel(),
    branch: VERSION_INFO.branch,
    message: VERSION_INFO.message,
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

function json(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }, extraHeaders || {}));
  res.end(body);
}

function sendErr(res, e) {
  console.error("[API错误]", e && e.message ? e.message : e);
  json(res, 500, { ok: false, error: String((e && e.message) || e) });
}

async function readBody(req, maxBytes = 20e6) {
  let chunks = [], size = 0;
  for await (const c of req) {
    chunks.push(c);
    size += c.length;
    if (size > maxBytes) throw new Error("body too large");
  }
  const data = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(data || "{}");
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

const M = {
  "weigh_sys_v1": { tables: "weigh", meta: "weigh_meta", arrays: ["records", "weighEntries", "shoujinEntries", "rawWeigh", "outWeigh", "huisiEntries"] },
  "wms_inout_v3": { tables: "weigh", meta: "weigh_meta", arrays: ["records", "weighEntries", "shoujinEntries", "rawWeigh", "outWeigh", "huisiEntries"] },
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
    await mirrorTable("weigh_records", j.records || [], ["id"]);
    await mirrorTable("weigh_entries", j.weighEntries || [], ["id"]);
    await mirrorTable("shoujin_entries", j.shoujinEntries || [], ["id"]);
    await mirrorTable("raw_weigh", j.rawWeigh || [], ["id"]);
    await mirrorTable("out_weigh", j.outWeigh || [], ["id"]);
    await mirrorTable("huisi_entries", j.huisiEntries || [], ["id"]);
    const metaPairs = Object.entries(j).filter(([mk]) => !cfg.arrays.includes(mk)).map(([mk, mv]) => [mk, mv]);
    await upsertMeta("weigh_meta", metaPairs);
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

/* 历史发布版本：读取各发布目录里的 version.json，补出版本号与提交说明 */
function releaseList() {
  const cur = String(VERSION_INFO.release || "");
  return listFilesSorted(RELEASES_DIR, (f) => !f.startsWith(".")).slice(0, 10).map((f) => {
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(RELEASES_DIR, f.name, "version.json"), "utf8")); } catch (e) {}
    return {
      name: f.name, mtime: f.mtime, current: f.name === cur,
      commit: meta.commit || "", short: String(meta.commit || "").slice(0, 7), message: meta.message || "",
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
      const cnt = await runGit(["-C", GIT_REPO_DIR, "rev-list", "--count", `${cur}..${best.commit}`]);
      if (cnt.ok && /^\d+$/.test(cnt.out)) {
        result.ahead = Number(cnt.out);
        result.hasUpdate = result.ahead > 0;
      }
      if (result.hasUpdate) {
        const lg = await runGit(["-C", GIT_REPO_DIR, "log", "--format=%h%x1f%s%x1f%ci", "-n", "20", `${cur}..${best.commit}`]);
        if (lg.ok) {
          result.commits = lg.out.split("\n").map((l) => {
            const [hash, subject, date] = l.split("\x1f");
            return { hash, subject, date };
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
const PAGE = {
  "/": ["console.html", "text/html; charset=utf-8"],
  "/classic": ["launcher.html", "text/html; charset=utf-8"],
  "/panel": ["index.html", "text/html; charset=utf-8"],
  "/weigh": ["sys/原料称重管理系统.html", "text/html; charset=utf-8"],
  "/wms": ["sys/物料收发存系统.html", "text/html; charset=utf-8"],
  "/prodembed": ["sys/产量统计系统.html", "text/html; charset=utf-8"],
  "/badge": ["sys/半制品报废与脱节系统.html", "text/html; charset=utf-8"],
  "/gangxiao": ["sys/半制品岗效报表.html", "text/html; charset=utf-8"],
  "/huisi": ["sys/回丝率分析看板.html", "text/html; charset=utf-8"],
  "/glm": ["sys/隔离膜台账看板.html", "text/html; charset=utf-8"],
  "/kaoqin": ["kaoqin.html", "text/html; charset=utf-8"],
  "/huisi-fhj": ["huisi-fhj.html", "text/html; charset=utf-8"],
  // 二合一页面：考勤统计 + 岗效报表（combo.html，按路径选择组合）
  "/kaoqin-gangxiao": ["combo.html", "text/html; charset=utf-8"],
  // 工时核对 · 加班管控：原「加班预警看板」「工序班次KPI汇总」合并成的统一页面（旧地址 /kaoqin-warn、/kpi 在下方 302 到这里）
  "/kaoqin-warn-kpi": ["workhour.html", "text/html; charset=utf-8"],
};

// 统一操控台桥接：所有子页在响应时注入 shell-bridge.js（不改动任何业务 HTML 源文件）
// 注意：不能用 toLowerCase() 后的下标切原串（内嵌 JS 库含会改变串长的特殊字符，会造成错位），
// 这里始终在原文上用正则定位，并要求目标标签处于所有 <script> 块之外。
// 注入点优先选 </head> 前：桥接脚本在 head 阶段同步执行，可赶在首帧绘制前隐藏
// 操控台内页面自身的侧栏等导航（如 /badge 的 aside.side），避免“先绘制再隐藏”的闪烁。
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

// 角色保护：只读账号（viewer）禁止调用的所有业务写入接口
const EDITOR_WRITE_PATHS = new Set([
  "/api/ls/put",
  "/api/save",
  "/api/del",
  "/api/kaoqin/cell",
  "/api/kaoqin/cells",
  "/api/kaoqin/person",
  "/api/kaoqin/import",
  "/api/kpi/quota",
  "/api/kpi/import",
  "/api/kaoqin-warn/import",
  "/api/workhour/settings",
  "/api/workhour/action",
]);

/* ================= 工时核对 · 加班管控：统一的出勤人日模型 =================
   数据来源与 /api/kpi/data 相同（kpi_raw_v1 → kaoqinwarn_data_v1.detail，两份都有时取日期更新的一份），定员读 kpi_quota_v1；
   口径设置（workhour_settings_v1）与处理记录（workhour_actions_v1）也存在 ls_store。
   服务端只做「清洗 + 每人连续出勤天数 + 管控状态」，工时汇总、筛选和下钻都由页面在同一份模型上计算。 */
const WORKHOUR_DEFAULTS = { shiftHours: { "白班": 12, "夜班": 12 }, remindDay: 5, restDay: 6, placeholders: ["停机"] };

async function lsJson(key, fallback) {
  const r = await exec(`SELECT value FROM ls_store WHERE key = ${qs(key)}`);
  if (!r.length || !r[0].value) return fallback;
  try { return JSON.parse(r[0].value); } catch (e) { return fallback; }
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
    cand.push({ days: raw.days, meta: null, generated: raw.generated || null, source: "kpi_raw" });
  }
  const kr = await exec("SELECT value FROM ls_store WHERE key = 'kaoqinwarn_data_v1'");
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
        if (groups.size) cand.push({ days: [...groups.values()], meta: warn, generated: warn.generated || null, source: "kaoqinwarn" });
      }
    } catch (e) {}
  }
  if (!cand.length) return null;
  cand.forEach((c) => { c.last = c.days.reduce((m, d) => (d.date && d.date > m ? d.date : m), ""); });
  cand.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
  return cand[0];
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
      const s = String(d.shift || ""), p = String(d.process || "");
      const k = name + "\u0001" + d.date + "\u0001" + s;
      if (seen.has(k)) { issues.push({ t: "dup", d: d.date, s, p, n: name }); continue; }
      seen.add(k);
      records.push({ d: d.date, s, p, m: String(e.machine || ""), r: String(e.role || ""), n: name });
      const pk = name + "\u0001" + d.date;
      if (!personDay.has(pk)) personDay.set(pk, new Set());
      personDay.get(pk).add(s);
    }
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
    return typeof h === "number" && h > 0 ? h : 12;
  };
  const byName = new Map();
  for (const r of records) {
    let o = byName.get(r.n);
    if (!o) { o = { days: new Set(), recs: [], hours: 0, procs: new Map(), posts: new Map() }; byName.set(r.n, o); }
    o.days.add(r.d); o.recs.push(r); o.hours += hoursOf(r.s);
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

  const summary = { remind: 0, rest: 0, limit: 0, people: people.length, maxStreak: 0 };
  for (const p of people) {
    if (p.streak > summary.maxStreak) summary.maxStreak = p.streak;
    if (p.pending) summary[p.state]++;
  }
  people.sort((a, b) => a.proc.localeCompare(b.proc, "zh") || a.name.localeCompare(b.name, "zh"));
  return { records, dates, people, issues, summary };
}

/* ================= HTTP 服务器 ================= */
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
      });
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
    const currentUser = getAuthUser(req);
    if (!currentUser) {
      if (pathname.startsWith("/api/")) {
        return json(res, 401, { ok: false, error: "未登录或登录已过期，请重新登录" });
      }
      const next = encodeURIComponent(req.url || "/");
      res.writeHead(302, { Location: `/login?next=${next}` });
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

    // 已下线的页面：压出产量工作台（各工序产量汇总改由报废系统内的产量统计承接）。旧书签 / 旧链接改开报废系统
    if (req.method === "GET" && (pathname === "/yywb" || pathname === "/yywb/")) {
      res.writeHead(302, { Location: "/badge" });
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
      const [file, ct] = PAGE[pathname];
      let html = fs.readFileSync(path.join(__dirname, file), "utf8");
      // 操控台本体不注入；其余子页注入统一桥接脚本
      if (pathname !== "/") html = injectShellBridge(html);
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
      json(res, 200, { ok: true, data });
      return;
    }

    if (req.method === "POST" && pathname === "/api/ls/put") {
      const { k, v } = await readBody(req);
      if (!k || typeof v !== "string" || v.length > 20e6) return json(res, 400, { ok: false, error: "bad request" });
      if (String(k).startsWith("webpage_") || k === "server_js_b64") {
        return json(res, 400, { ok: false, error: "页面代码已改为 GitHub 管理，禁止写入该键" });
      }
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES (${qs(k)}, ${qs(v)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      try { await mirrorKey(k, v); } catch (e) { console.error("[镜像失败]", k, e.message); }
      await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), 'pgsync:${k}', 0, 0, 1, 0, 0)`).catch(() => {});
      json(res, 200, { ok: true, ts });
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
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      const b64 = Buffer.from(payload, "utf8").toString("base64");
      const ts = Date.now();
      await exec(`INSERT INTO ls_store (key, value, updated_at) VALUES ('kaoqinwarn_data_v1', ${qs(b64)}, ${ts}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${ts}`);
      writeAudit(currentUser, "kaoqinwarn_import", `${payload.length} bytes`, ip);
      json(res, 200, { ok: true, ts });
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
      const people = await exec(`SELECT grp, name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ${qs(m)} ORDER BY grp, name`);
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
      json(res, 200, { ok: true, month: m, teams: Object.entries(teams).map(([grp, arr]) => ({ grp, people: arr })) });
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
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/kaoqin/cells") {
      const { m, cells } = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(m) || !Array.isArray(cells)) return json(res, 400, { ok: false, error: "bad request" });
      if (cells.length > 20000) return json(res, 400, { ok: false, error: "too many cells" });
      const dels = [], inss = [];
      for (const c of cells) {
        const g = c.grp, n = c.name, d = Number(c.d), code = String(c.code ?? "");
        if (!g || !n || !Number.isInteger(d) || d < 1 || d > 31) continue;
        if (!code) dels.push(`(grp=${qs(g)} AND name=${qs(n)} AND d=${qn(d)})`);
        else inss.push(`(${qs(m)},${qs(g)},${qs(n)},${qn(d)},${qs(code)})`);
      }
      for (let i = 0; i < dels.length; i += 400)
        await exec(`DELETE FROM kaoqin_days WHERE month=${qs(m)} AND (${dels.slice(i, i + 400).join(" OR ")})`);
      for (let i = 0; i < inss.length; i += 400)
        await exec(`INSERT INTO kaoqin_days (month,grp,name,d,code) VALUES ${inss.slice(i, i + 400).join(",")} ON CONFLICT (month,grp,name,d) DO UPDATE SET code=EXCLUDED.code`);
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
        json(res, 200, { ok: true });
        return;
      }
      if (action === "add") {
        const dup = await exec(`SELECT 1 FROM kaoqin_people WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        if (dup.length) return json(res, 400, { ok: false, error: `${grp} 里已有「${name}」` });
        await exec(`INSERT INTO kaoqin_people (month, grp, name, bh, banzu, gongcheng, gangwei) VALUES (${qs(m)}, ${qs(grp)}, ${qs(name)}, ${qs(bh || "")}, ${qs(banzu || "")}, ${qs(gongcheng || "")}, ${qs(gangwei || "")})`);
        json(res, 200, { ok: true });
        return;
      }
      if (action === "del") {
        await exec(`DELETE FROM kaoqin_days WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        await exec(`DELETE FROM kaoqin_people WHERE month=${qs(m)} AND grp=${qs(grp)} AND name=${qs(name)}`);
        json(res, 200, { ok: true });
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
      let nPeople = 0, nDays = 0;
      for (const t of parsed.teams) {
        await exec(`DELETE FROM kaoqin_people WHERE month=${qs(month)} AND grp=${qs(t.grp)}`);
        await exec(`DELETE FROM kaoqin_days WHERE month=${qs(month)} AND grp=${qs(t.grp)}`);
        for (let i = 0; i < t.people.length; i += 80) {
          const chunk = t.people.slice(i, i + 80);
          await exec(`INSERT INTO kaoqin_people (month,grp,name,bh,banzu,gongcheng,gangwei) VALUES ${chunk.map((p) => `(${[qs(month), qs(t.grp), qs(p.name), qs(p.bh), qs(p.banzu), qs(p.gongcheng), qs(p.gangwei)].join(",")})`).join(", ")}`);
          nPeople += chunk.length;
        }
        const drows = [];
        for (const p of t.people) for (const [d, code] of Object.entries(p.days)) drows.push({ name: p.name, d: Number(d), code });
        for (let i = 0; i < drows.length; i += 120) {
          const chunk = drows.slice(i, i + 120);
          await exec(`INSERT INTO kaoqin_days (month,grp,name,d,code) VALUES ${chunk.map((r) => `(${[qs(month), qs(t.grp), qs(r.name), qn(r.d), qs(r.code)].join(",")})`).join(", ")}`);
          nDays += chunk.length;
        }
      }
      await exec(`INSERT INTO synclog (sync_time, direction, local_count, cloud_count, pushed_add, pushed_update, pulled_to_local) VALUES (now(), 'kaoqin-import:${month}', ${nPeople}, ${nDays}, 1, 0, 0)`);
      writeAudit(currentUser, "kaoqin_import", `${month} ${nPeople}人/${nDays}条`, ip);
      json(res, 200, { ok: true, teams: parsed.teams.map((t) => ({ grp: t.grp, people: t.people.length })), nPeople, nDays, warnings });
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

    /* ---------- 10. 工时核对 · 加班管控 ---------- */
    if (req.method === "GET" && pathname === "/api/workhour/data") {
      try {
        const src = await loadWorkhourSource();
        const [settings, quotas, actions] = await Promise.all([
          whSettings(), lsJson("kpi_quota_v1", {}), lsJson("workhour_actions_v1", {}),
        ]);
        if (!src) return json(res, 200, { ok: false, error: "暂无考勤原始数据（可在管理后台或接口导入）" });
        const model = buildWorkhourModel(src, settings, quotas || {}, actions || {});
        json(res, 200, Object.assign({
          ok: true, source: src.source, generated: src.generated,
          window: { from: model.dates[0] || "", to: model.dates[model.dates.length - 1] || "", days: model.dates.length },
          settings, quotas: quotas || {},
        }, model));
      } catch (e) {
        json(res, 200, { ok: false, error: e.message });
      }
      return;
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
});
