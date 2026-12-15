#!/usr/bin/env node
/**
 * 车间台账工作台 · AI 数据导入工具
 *
 * 给 AI 助手 / 脚本用的命令行入口：把整理好的数据「按行合并」进云端，而不是整包覆盖
 * （页面是整包覆盖写入的，外部程序也整包写会和开着的页面互相抹掉数据）。
 * 每一步都先在服务器上预览（不写入），确认后才提交；每次提交记成一个批次，可整批撤销。
 *
 * 单文件、零依赖（需要 Node 18 以上），不需要拿到代码仓库：不在仓库目录里工作的 AI 助手，
 * 从 <服务器地址>/api-docs/ledger-import.js 下载到的就是和接口同一个版本的那一份。
 *
 * 流程：
 *   1. guide     读一遍接口规则（打印 /api-docs.md，即网页版接口文档的纯文本版）
 *   2. schema    看清要导入的模块有哪些字段、业务键是什么、示例怎么写
 *   3. 把提取结果写成一个 JSON 文件：{ "module": "weigh", "note": "说明", "data": { … } }
 *   4. preview   只预览：将新增 / 修改哪些行、每处改了什么（不写入）
 *   5. commit    写入。同一份文件重复提交不会重复写入；提取错了可以 undo 整批撤销
 *
 * 用法：
 *   node ledger-import.js setup --url https://tz.moncloud.cn --token ldg_xxx   保存服务器地址和导入令牌
 *   node ledger-import.js guide                                               读接口规则（纯文本版文档）
 *   node ledger-import.js whoami                                              检查令牌、能导入哪些板块
 *   node ledger-import.js schema [模块]                                       字段、业务键、示例
 *   node ledger-import.js preview <文件.json> [--module 模块] [--mode merge]  只预览，不写入
 *   node ledger-import.js commit  <文件.json> --yes [--note 说明] [--mode merge]  写入（会先自动预览）
 *   node ledger-import.js batches [--module 模块] [--limit 20]                最近的导入批次
 *   node ledger-import.js undo <批次号> --yes                                 撤销一个批次
 *   node ledger-import.js cal-log [--month YYYY-MM]                           考勤校准记录：人在考勤页上对着原图改了哪些格子 / 姓名
 *   node ledger-import.js kaoqin-state [--month YYYY-MM] [--json]             读取某月考勤名单、考勤格与待校准（增量合并前对照用）
 *
 * 令牌：管理后台「账号与角色 → AI 导入令牌」生成，可导入的范围按左侧栏的板块勾选。默认保存在 ~/.ledger/import.json
 *       （不要放进仓库）；也可用环境变量 LEDGER_URL / LEDGER_TOKEN 或 --url / --token 临时指定。
 * 结尾提醒：没读过文档、或文档随线上版本更新过时提示运行 guide；手里的工具文件和线上不是同一份时提示重新下载。
 * 退出码：0 成功 · 1 数据校验或接口出错 · 2 用法 / 配置问题 · 3 只预览未写入（缺 --yes） · 4 预览后数据有变化，需重新预览
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

/* 提示里写的命令路径按这个文件实际所在的位置来：在仓库里是 tools/ledger-import.js，下载到别处后就是那个路径 */
const SELF = (() => {
  try {
    const rel = path.relative(process.cwd(), process.argv[1] || "");
    return "node " + (rel && !rel.startsWith("..") ? rel : String(process.argv[1] || "tools/ledger-import.js")).split(path.sep).join("/");
  } catch (e) { return "node tools/ledger-import.js"; }
})();

const USAGE = `用法：
  ${SELF} setup --url <地址> --token <ldg_…>   保存服务器地址和导入令牌
  ${SELF} guide                               读接口规则（网页版文档的纯文本版）
  ${SELF} whoami                              检查令牌、能导入哪些板块
  ${SELF} schema [模块]                       字段、业务键、示例
  ${SELF} preview <文件.json> [--module 模块] [--mode merge] 只预览，不写入
  ${SELF} commit <文件.json> --yes [--note 说明] [--mode merge]
  ${SELF} batches [--module 模块] [--limit 20]
  ${SELF} undo <批次号> --yes
  ${SELF} cal-log [--month YYYY-MM]           考勤校准记录（不带 --month 看本月）
  ${SELF} kaoqin-state [--month YYYY-MM] [--json]  读取当月考勤名单与考勤格（--json 输出完整 JSON）

接口文档：<服务器地址>/api-docs（网页版）/ <服务器地址>/api-docs.md（纯文本版），都免登录
其他参数：--url / --token 临时指定服务器和令牌；-h --help 显示本说明。`;

function fail(msg, code) {
  console.error(String(msg));
  process.exit(code === undefined ? 1 : code);
}

function parseArgs(argv) {
  const a = { _: [], yes: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--yes" || x === "-y") a.yes = true;
    else if (x === "--json") a.json = true;
    else if (x === "-h" || x === "--help") a.help = true;
    else if (["--url", "--token", "--module", "--limit", "--note", "--month", "--mode"].includes(x)) {
      if (i + 1 >= argv.length) fail("参数 " + x + " 后面缺少值\n\n" + USAGE, 2);
      a[x.slice(2)] = argv[++i];
    } else if (x.startsWith("--")) fail("未知参数 " + x + "\n\n" + USAGE, 2);
    else a._.push(x);
  }
  return a;
}

/* ---------- 配置：--url/--token > 环境变量 > ~/.ledger/import.json ---------- */
function configPath() {
  return process.env.LEDGER_CONFIG || path.join(os.homedir(), ".ledger", "import.json");
}

function loadFileConfig() {
  try { const c = JSON.parse(fs.readFileSync(configPath(), "utf8")); return c && typeof c === "object" ? c : {}; } catch (e) { return {}; }
}

const SETUP_HINT = "请先在管理后台「账号与角色 → AI 导入令牌」里生成一个令牌，然后执行：\n  " + SELF + " setup --url https://tz.moncloud.cn --token ldg_xxxxxxxx\n\n" + USAGE;

/* 只要有服务器地址就能用（guide 读的是免登录的文档，不需要令牌） */
function loadUrl(args) {
  const url = String(args.url || process.env.LEDGER_URL || loadFileConfig().url || "").trim().replace(/\/+$/, "");
  if (!url) fail("还没有配置服务器地址。\n" + SETUP_HINT, 2);
  if (!/^https?:\/\/[^\s/]+$/i.test(url)) fail("服务器地址格式不对：" + url + "（应形如 https://tz.moncloud.cn）", 2);
  return url;
}

function loadConfig(args) {
  const url = loadUrl(args);
  const token = String(args.token || process.env.LEDGER_TOKEN || loadFileConfig().token || "").trim();
  if (!token) fail("还没有配置导入令牌。\n" + SETUP_HINT, 2);
  return { url, token };
}

/* ---------- 结尾提醒：文档读没读、手里的工具是不是线上那一份 ----------
   /api/health 免登录，带着线上版本号和工具指纹；配置文件里记着上次读文档（guide）时的线上版本号 */
let infoCache = null;
async function serverInfo(url) {
  if (infoCache) return infoCache;
  try {
    const r = await fetch(url + "/api/health", { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    infoCache = { versionLabel: String(j.versionLabel || ""), toolSha: (j.tool && j.tool.sha256) || "", toolUrl: (j.tool && j.tool.url) || "" };
  } catch (e) { infoCache = { versionLabel: "", toolSha: "", toolUrl: "" }; }
  return infoCache;
}

/* 自己这份文件的指纹：与服务端 toolSha() 同口径（去掉回车再算，仓库检出时换行符不同也不影响） */
let myShaCache = null;
function mySha() {
  if (myShaCache == null) {
    try { myShaCache = crypto.createHash("sha256").update(fs.readFileSync(__filename, "utf8").replace(/\r/g, "")).digest("hex"); } catch (e) { myShaCache = ""; }
  }
  return myShaCache;
}

/* 把「已经在哪个线上版本下读过文档」记进配置文件。令牌可能来自环境变量：这时文件里只有这一项，不影响读取顺序 */
function saveDocVersion(v) {
  try {
    const file = configPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(Object.assign({}, loadFileConfig(), { docVersion: v }), null, 2) + "\n", { mode: 0o600 });
  } catch (e) {}
}

/* 只打到 stderr，不影响 stdout 里的结果 */
async function toolNotes(url) {
  const info = await serverInfo(url);
  const seen = String(loadFileConfig().docVersion || "");
  const notes = [];
  if (info.versionLabel && seen !== info.versionLabel) {
    notes.push(seen ? `提示：接口文档随线上版本更新过（你上次阅读时是 ${seen}，现在是 ${info.versionLabel}），请重新阅读：${SELF} guide`
                    : `提示：还没有读过接口文档，整理数据前请先阅读：${SELF} guide`);
  }
  if (info.toolSha && mySha() && info.toolSha !== mySha()) {
    notes.push(`注意：这份工具文件和线上版本不是同一份（功能可能对不上），请重新下载：${url}${info.toolUrl}`);
  }
  if (notes.length) console.error("\n" + notes.join("\n"));
}

/* ---------- 输出排版（中文按两个字符宽对齐） ---------- */
function width(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}
function pad(s, n) { return String(s) + " ".repeat(Math.max(0, n - width(s))); }
function fmtVal(v) {
  if (v === "" || v === undefined || v === null) return "(空)";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  return String(v);
}
function fmtMoney(n) { return Number(n).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function fmtTime(ms) {
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const KIND_TEXT = { keyed: "按业务键新增或修改", append: "整批追加", map: "按「月份 → 班组|姓名」合并", replace: "整份替换", kaoqin: "按班组整组替换 / 增量合并（mode: merge）", badge: "按日期 + 班次 + 机台合并", blob: "按行合并" };
const OP_TEXT = { add: "新增", upd: "修改", remove: "移除" };

function fieldText(s) {
  const t = [];
  if (s.required) t.push("必填");
  if (s.type === "date" || s.type === "slashdate") t.push("日期，如 2026-12-03");
  else if (s.type === "enum") t.push((s.options && s.options.length ? "只能是 " + s.options.map((o) => o || "(不填)").join(" / ") : "枚举") + (s.alias ? "（也认 " + Object.entries(s.alias).map(([a, b]) => a + " = " + b).join("、") + "）" : ""));
  else if (s.type === "num") t.push("数字" + (s.int ? "（整数）" : "") + (s.min !== undefined ? "，≥ " + s.min : ""));
  else if (s.type === "spec") t.push("规格编号或名称");
  else if (s.type === "str") t.push("文本" + (s.maxLen ? "，≤ " + s.maxLen + " 字" : ""));
  return t.join(" ");
}

/* 键序无关的稳定序列化：同一份文件内容算出来的 batchKey 就一样 */
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}

/* ---------- 请求 ---------- */
async function request(cfg, method, p, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  let r;
  try {
    r = await fetch(cfg.url + p, {
      method,
      headers: { Authorization: "Bearer " + cfg.token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (e) {
    fail("无法连接 " + cfg.url + "：" + ((e.cause && e.cause.code) || e.message) + "\n请检查网络、服务器地址（--url）是否正确。", 1);
  } finally { clearTimeout(timer); }
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!j) fail("服务器返回了无法解析的内容（HTTP " + r.status + "），请确认 --url 是台账工作台的地址。", 1);
  return { status: r.status, j };
}

function printErrors(cfg, j) {
  if (j.errors && j.errors.length) {
    console.error("数据校验未通过，未做任何修改。共 " + j.errors.length + " 处：");
    for (const e of j.errors) console.error("  · " + e);
    console.error("\n可用字段和写法请执行：" + SELF + " schema <模块>，或阅读接口文档 " + cfg.url + "/api-docs.md");
  } else {
    console.error("失败：" + (j.error || "接口返回错误"));
  }
}

/* ---------- 导入文件 ---------- */
function loadPayload(args) {
  const file = args._[0];
  if (!file) fail("请指定导入文件（JSON）\n\n" + USAGE, 2);
  let obj;
  try { obj = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (e) { fail("读取或解析 " + file + " 失败：" + e.message, 2); }
  const mod = args.module || obj.module;
  if (!mod) fail(file + " 里没有 \"module\"，也没有用 --module 指定模块\n\n" + USAGE, 2);
  if (!obj.data || typeof obj.data !== "object") fail(file + " 里缺少 \"data\"（要导入的数据）", 2);
  const mode = args.mode !== undefined ? String(args.mode) : (obj.mode ? String(obj.mode) : "");
  return { module: String(mod), note: String(args.note !== undefined ? args.note : (obj.note || "")), data: obj.data, batchKey: obj.batchKey ? String(obj.batchKey) : "", mode };
}

function summaryText(s) {
  if (!s) return "";
  if ("addPeople" in s) {
    return (s.mode === "merge" ? "增量合并 · " : "") + `新增 ${s.addPeople} 人 · 移除 ${s.removePeople} 人 · 人员信息 ${s.infoUpd} 处 · 考勤格 新增 ${s.addCells} / 修改 ${s.updCells} / 清空 ${s.removeCells}` + (s.sameCells ? ` / 不变 ${s.sameCells}` : "") + (s.skipCells ? ` / 已有未动 ${s.skipCells}` : "") + (s.newTeams ? ` · 队伍名以前没出现过 ${s.newTeams} 个（见提醒）` : "");
  }
  return `新增 ${s.add || 0} 条 · 修改 ${s.upd || 0} 条` + (s.same ? ` · 无变化 ${s.same} 条` : "");
}

function calcText(c) {
  if (!c) return "";
  if (c.zcy !== undefined) {
    const out = [];
    if (c.avg != null) out.push("平均 " + fmtVal(Math.round(c.avg * 100) / 100) + " kg/架");
    if (c.zcy != null) out.push("预计总少 " + c.zcy + " kg");
    if (c.money != null) out.push("应补 " + fmtMoney(c.money) + " 元");
    return out.join(" · ");
  }
  if (c.money !== undefined && c.money !== null) return "金额 " + fmtMoney(c.money) + " 元";
  return "";
}

function printPreview(j) {
  console.log(`预览 · ${j.moduleLabel || j.module}（${j.module}）· 只预览，未写入`);
  console.log("  " + summaryText(j.summary));
  const groups = new Map();
  for (const c of j.changes || []) {
    const k = c.coll || "";
    if (!groups.has(k)) groups.set(k, { label: c.collLabel || "人员与考勤格", list: [] });
    groups.get(k).list.push(c);
  }
  for (const g of groups.values()) {
    console.log(`\n■ ${g.label || "数据"}（${g.list.length} 处）`);
    for (const c of g.list) {
      console.log(`  [${OP_TEXT[c.op] || c.op}] ${c.label}`);
      for (const d of c.diff || []) {
        console.log("      " + d.label + ": " + (c.op === "upd" ? fmtVal(d.from) + "  →  " + fmtVal(d.to) : fmtVal(d.to)));
      }
      const calc = calcText(c.calc);
      if (calc) console.log("      → " + calc);
    }
  }
  if (j.truncated) console.log(`\n…（只列出前 ${j.changes.length} 处，共 ${j.total} 处）`);
  if (j.skipped && j.skipped.length) {
    const total = j.skippedTotal || j.skipped.length;
    console.log(`\n■ 系统里已有内容、没有覆盖（${total} 格${j.mode === "merge" ? "；确实要改的在这个人身上写 force" : ""}）`);
    for (const s of j.skipped.slice(0, 40)) console.log(`  [未动] ${s.grp} ${s.name} ${s.d}日：系统里是 ${s.have} · 文件写 ${s.got}` + (s.why === "calibrated" ? "（人在考勤页上校准过）" : ""));
    if (total > 40) console.log(`  …（另 ${total - 40} 格未列出）`);
  }
  if (j.warnings && j.warnings.length) {
    console.log("\n提醒：");
    for (const w of j.warnings) console.log("  · " + w);
  }
}

async function preview(cfg, payload) {
  const body = { dryRun: true, note: payload.note, data: payload.data };
  if (payload.mode) body.mode = payload.mode;
  return request(cfg, "POST", "/api/import/" + encodeURIComponent(payload.module), body);
}

/* ---------- 各命令 ---------- */
async function cmdSetup(args) {
  if (!args.url || !args.token) fail("setup 需要 --url 和 --token\n\n" + USAGE, 2);
  const cfg = loadConfig(args);
  const file = configPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ url: cfg.url, token: cfg.token }, null, 2) + "\n", { mode: 0o600 });
  } catch (e) { fail("写入配置文件失败：" + file + " · " + e.message, 2); }
  console.log("已保存到 " + file);
  await cmdWhoami(cfg);
  console.log("\n下一步：");
  console.log("  1. " + SELF + " guide        阅读完整的接口规则（网页版文档的纯文本版），以后每次整理数据前都先看一遍");
  console.log("  2. " + SELF + " schema [模块] 查看某个板块的字段、业务键和行示例");
  console.log("工作方式：把数据整理成导入文件 → preview 把逐行改动给用户确认 → 用户同意后 commit --yes 写入；写错了用 undo 整批撤销。");
}

async function cmdWhoami(cfg) {
  const { status, j } = await request(cfg, "GET", "/api/auth/me");
  if (status === 401) fail("令牌无效、已过期或已被吊销（服务器：" + cfg.url + "）", 1);
  if (!j.ok) fail("失败：" + (j.error || status), 1);
  const u = j.user;
  // 令牌的范围按板块存，名字与左侧栏一致：从 schema 取板块名来显示（取不到就显示标识）。
  // 早期令牌存的是模块名：换成它所属板块的名字，同一个板块只显示一次
  let scopes = u.scopes || [];
  try {
    const s = await request(cfg, "GET", "/api/import/schema");
    if (s.j && s.j.ok) {
      const name = (k) => { const g = (s.j.groups || []).find((x) => x.key === k); if (g) return g.label; const m = s.j.modules[k]; return m ? m.groupLabel : k; };
      scopes = [...new Set(scopes.map(name))];
    }
  } catch (e) {}
  console.log(`服务器 ${cfg.url}`);
  console.log(`令牌 ${u.display_name || u.username} · 可导入板块：${scopes.join(" / ") || "（无）"}`);
  if (j.version && j.version.label) console.log(`线上版本 ${j.version.label}`);
  console.log(`接口文档 ${cfg.url}/api-docs（网页版）/ ${cfg.url}/api-docs.md（纯文本版）`);
}

async function cmdSchema(cfg, args) {
  const { j } = await request(cfg, "GET", "/api/import/schema");
  if (!j.ok) fail("失败：" + (j.error || "接口返回错误"), 1);
  const only = args._[0];
  if (only && !j.modules[only]) fail("没有模块「" + only + "」。可用模块：" + Object.keys(j.modules).join(" / "), 2);
  for (const [key, m] of Object.entries(j.modules)) {
    if (only && key !== only) continue;
    console.log(`\n◆ 板块「${m.groupLabel || "-"}」 · 模块 ${key} · ${m.label}（${KIND_TEXT[m.kind] || m.kind}）`);
    if (m.desc) console.log("  " + m.desc);
    if (m.collections) {
      for (const [n, c] of Object.entries(m.collections)) {
        console.log(`\n  数据集 "${n}" · ${c.label} · ${KIND_TEXT[c.kind] || c.kind}` + (c.nk && c.nk.length ? ` · 业务键：${c.nk.map((x) => x.f).join(" + ")}` : ""));
        for (const [f, s] of Object.entries(c.fields)) console.log("    " + pad(f, 16) + pad(s.label, 46) + "  " + fieldText(s) + (s.note ? "\n         · " + s.note : ""));
        console.log("    行示例：" + JSON.stringify(c.example));
      }
      console.log(`\n  文件写法：{ "module": "${key}", "note": "说明", "data": { "数据集名": [ { 行 }, … ] } }`);
    } else {
      console.log("  示例：" + JSON.stringify(m.example));
      console.log(`  文件写法：{ "module": "${key}", "note": "说明", "data": ${m.kind === "replace" ? "出勤名单 JSON 对象" : "{ … }"} }`);
    }
  }
  console.log(`\n一次最多 ${j.maxRows} 行。通用规则：日期可写 2026-12-03 / 2026/12/3；数字可写 "161"；不写的字段保持原值，写 null 清空。`);
  console.log(`各板块完整的写入规则与示例见接口文档：${SELF} guide（或 ${cfg.url}/api-docs）`);
}

async function cmdPreview(cfg, args) {
  const payload = loadPayload(args);
  const { status, j } = await preview(cfg, payload);
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  printPreview(j);
  const modeHint = args.mode ? " --mode " + args.mode : "";
  if (!j.total) console.log("\n没有需要写入的变化（这些数据已经在云端了）。");
  else console.log(`\n确认无误后写入：${SELF} commit ${args._[0]} --yes${modeHint}`);
  return 0;
}

async function cmdCommit(cfg, args) {
  const payload = loadPayload(args);
  const pv = await preview(cfg, payload);
  if (pv.status !== 200 || !pv.j.ok) { printErrors(cfg, pv.j || {}); return 1; }
  printPreview(pv.j);
  if (!pv.j.total) { console.log("\n没有需要写入的变化，未提交。"); return 0; }
  if (!args.yes) {
    const modeHint = args.mode ? " --mode " + args.mode : "";
    console.log("\n未写入：这是预览结果。把上面的内容给用户确认后，再加 --yes 执行写入：");
    console.log(`  ${SELF} commit ${args._[0]} --yes${modeHint}`);
    return 3;
  }
  // batchKey 默认取文件内容的指纹：同一份文件重复提交，服务器直接返回上一次的结果，不会重复写入
  const batchKey = payload.batchKey || "f" + crypto.createHash("sha256").update(canonical({ module: payload.module, mode: payload.mode || "", data: payload.data })).digest("hex").slice(0, 24);
  const body = { dryRun: false, note: payload.note, data: payload.data, batchKey, expectBase: pv.j.base };
  if (payload.mode) body.mode = payload.mode;
  const ct = await request(cfg, "POST", "/api/import/" + encodeURIComponent(payload.module), body);
  if (ct.status === 409 && ct.j.code === "stale") {
    console.error("\n没有写入：预览之后云端数据发生了变化（可能有人在页面上改过）。请重新执行 commit，它会重新预览。");
    return 4;
  }
  if (ct.status !== 200 || !ct.j.ok) { printErrors(cfg, ct.j || {}); return 1; }
  if (ct.j.duplicate) {
    console.log(`\n这份文件之前已经提交过（批次 #${ct.j.batch.id}，${fmtTime(ct.j.batch.createdAt)}），本次没有重复写入。`);
    return 0;
  }
  console.log(`\n已写入 · 批次 #${ct.j.batch.id} · ${summaryText(ct.j.summary)}`);
  if (canonical(ct.j.summary) !== canonical(pv.j.summary)) {
    console.log("注意：实际写入结果与上面的预览不完全一致（预览后数据有过变化），请核对：" + summaryText(ct.j.summary));
  }
  console.log("撤销这一批：" + SELF + " undo " + ct.j.batch.id + " --yes");
  console.log("已打开的页面会在 30 秒内自动刷新显示新数据；刷新之前请先不要在旧页面里编辑。");
  return 0;
}

async function cmdBatches(cfg, args) {
  const q = new URLSearchParams({ limit: String(args.limit || 20) });
  if (args.module) q.set("module", args.module);
  const { j } = await request(cfg, "GET", "/api/import/batches?" + q);
  if (!j.ok) fail("失败：" + (j.error || "接口返回错误"), 1);
  if (!j.batches.length) { console.log("还没有导入批次。"); return 0; }
  console.log(pad("批次", 7) + pad("时间", 18) + pad("模块", 12) + pad("结果", 22) + pad("状态", 8) + "说明 / 操作者");
  for (const b of j.batches) {
    const s = b.summary || {};
    const res = "addPeople" in s ? (s.mode === "merge" ? `增量 +${s.addPeople} 人 +${s.addCells} 格 ~${s.updCells}` : `+${s.addPeople} 人 +${s.addCells} 格 ~${s.updCells}`) : `新增 ${s.add || 0} / 修改 ${s.upd || 0}`;
    console.log(pad("#" + b.id, 7) + pad(fmtTime(b.createdAt), 18) + pad(b.moduleLabel, 12) + pad(res, 24) + pad(b.undoneAt ? "已撤销" : "有效", 8) +
      (b.note || "-") + " / " + (b.by || "-") + (b.undoneBy && /未撤销/.test(b.undoneBy) ? "（" + b.undoneBy + "）" : ""));
  }
  console.log("\n撤销某个批次：" + SELF + " undo <批次号> --yes");
  return 0;
}

async function cmdUndo(cfg, args) {
  const id = args._[0];
  if (!id || !/^\d+$/.test(id)) fail("请指定要撤销的批次号（数字），可用 batches 命令查看\n\n" + USAGE, 2);
  if (!args.yes) {
    console.log("没有撤销：撤销会把该批次写入的数据恢复成导入前的样子（导入之后又改过的行会保留）。确认后加 --yes 执行：");
    console.log("  " + SELF + " undo " + id + " --yes");
    return 3;
  }
  const { status, j } = await request(cfg, "POST", "/api/import/batches/" + id + "/undo", {});
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  console.log(`批次 #${id} 已撤销：恢复 ${j.undone} 处` + (j.conflicts ? `，另有 ${j.conflicts} 处因导入之后被改过而保留未动` : "") + "。页面会在 30 秒内自动刷新。");
  return 0;
}

/* 考勤识别的校准记录：人在考勤页上对着原图把哪些「？」格、拿不准的姓名、队伍班组定成了什么。
   写入 AI 读回去改识别——重点是人另外定的那些（给出的候选值都不对的地方） */
const HOW_LABEL = { auto: "系统按历史考勤自动改的", ack: "人确认自动改的名字没错", suggest: "人选了候选值", manual: "人另外定的", keep: "人维持原样", revert: "人又改回了「？」" };
async function cmdCalLog(cfg, args) {
  const now = new Date();
  const month = String(args.month || (now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0")));
  if (!/^\d{4}-\d{2}$/.test(month)) fail("month 要写成 YYYY-MM，如 --month 2026-12\n\n" + USAGE, 2);
  const { status, j } = await request(cfg, "GET", "/api/import/kaoqin/cal-log?month=" + month);
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  const items = j.items || [];
  console.log(month + " 的考勤校准记录：共 " + items.length + " 条");
  if (!items.length) { console.log("这个月还没有校准记录。"); return 0; }
  const by = {};
  for (const it of items) by[it.how] = (by[it.how] || 0) + 1;
  console.log("  " + Object.keys(by).map((h) => (HOW_LABEL[h] || h) + " " + by[h] + " 条").join("；"));
  const order = ["manual", "suggest", "keep", "auto", "ack", "revert"];          // 人另外定的排在最前
  console.log("\n" + pad("谁", 30) + pad("原来", 12) + pad("候选值", 26) + pad("最后定的", 12) + "怎么定的 · 时间");
  for (const it of items.slice().sort((a, b) => order.indexOf(a.how) - order.indexOf(b.how))) {
    const who = it.grp + "/" + it.name + (it.kind === "cell" ? " " + it.d + "日" : it.kind === "name" ? "（姓名）" : "（队伍班组）");
    console.log(pad(who, 30) + pad(it.raw || "-", 12) + pad(it.suggest && it.suggest.length ? it.suggest.join(" ") : "-", 26) + pad(it.result || "-", 12) + (HOW_LABEL[it.how] || it.how) + " · " + fmtTime(it.at));
  }
  console.log("\n重点看「人另外定的」那些：那是你给的候选值都不对的地方，下次识别同类写法时按它改。");
  return 0;
}

/* 某月的考勤名单、考勤格和待校准（不带原图）：增量合并（mode: merge）补录前先读一遍，按库里的名字写、知道哪些日子已经录了。
   不带 --json 只打印概要；--json 原样输出接口的 JSON（teams 的写法和导入文件的 data 相同，改一改就能当导入文件用） */
async function cmdKaoqinState(cfg, args) {
  const now = new Date();
  const month = String(args.month || (now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0")));
  if (!/^\d{4}-\d{2}$/.test(month)) fail("month 要写成 YYYY-MM，如 --month 2026-12\n\n" + USAGE, 2);
  const { status, j } = await request(cfg, "GET", "/api/import/kaoqin/state?month=" + month);
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  if (args.json) { console.log(JSON.stringify(j, null, 2)); return 0; }
  const c = j.counts || {};
  console.log(`${month} 的考勤现状：${c.people || 0} 人 · ${c.cells || 0} 格有记录 · 待校准 ${c.pendingCells || 0} 格 + ${c.pendingNames || 0} 个姓名`);
  if (!j.teams || !j.teams.length) { console.log("这个月还没有考勤名单。"); return 0; }
  console.log("\n" + pad("队伍", 22) + pad("人数", 8) + "已录格数");
  for (const t of j.teams) console.log(pad(t.grp, 22) + pad(String((t.people || []).length), 8) + (t.people || []).reduce((a, p) => a + Object.keys(p.days || {}).length, 0));
  if (j.pending && j.pending.length) {
    console.log(`\n还等着人校准的（共 ${j.pending.length} 处）：`);
    for (const p of j.pending.slice(0, 30)) console.log(`  · ${p.grp}/${p.name}${p.kind === "cell" ? " " + p.d + " 日" : "（姓名）"}` + (p.suggest && p.suggest.length ? "　候选：" + p.suggest.join(" / ") : ""));
    if (j.pending.length > 30) console.log(`  …（另 ${j.pending.length - 30} 处）`);
  }
  console.log(`\n完整的名单和逐格数据：${SELF} kaoqin-state --month ${month} --json`);
  return 0;
}

/* 读接口规则：打印文档的纯文本版（免登录，不需要令牌），并记下读的是哪个线上版本 */
async function cmdGuide(url) {
  let r;
  try { r = await fetch(url + "/api-docs.md", { signal: AbortSignal.timeout(60000) }); }
  catch (e) { fail("无法连接 " + url + "：" + ((e.cause && e.cause.code) || e.message) + "\n请检查网络、服务器地址（--url）是否正确。", 1); }
  if (r.status !== 200) fail("读取接口文档失败（HTTP " + r.status + "），请确认地址是台账工作台的。", 1);
  const text = await r.text();
  process.stdout.write(text + (text.endsWith("\n") ? "" : "\n"));
  const info = await serverInfo(url);
  if (info.versionLabel) saveDocVersion(info.versionLabel);
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._.shift();
  if (args.help || !cmd) { console.log(USAGE); return args.help ? 0 : 2; }
  if (cmd === "setup") return cmdSetup(args);
  if (cmd === "guide") return cmdGuide(loadUrl(args));
  const cfg = loadConfig(args);
  const code = await (cmd === "whoami" ? cmdWhoami(cfg)
    : cmd === "schema" ? cmdSchema(cfg, args)
    : cmd === "preview" ? cmdPreview(cfg, args)
    : cmd === "commit" ? cmdCommit(cfg, args)
    : cmd === "batches" ? cmdBatches(cfg, args)
    : cmd === "undo" ? cmdUndo(cfg, args)
    : cmd === "cal-log" ? cmdCalLog(cfg, args)
    : cmd === "kaoqin-state" ? cmdKaoqinState(cfg, args)
    : fail("未知命令 " + cmd + "\n\n" + USAGE, 2));
  // 查字段、预览、写入这几步顺手提醒：文档读没读、手里的工具是不是线上那一份
  if (cmd === "schema" || cmd === "preview" || cmd === "commit" || cmd === "cal-log" || cmd === "kaoqin-state") await toolNotes(cfg.url);
  return code;
})().then((code) => { if (code) process.exit(code); }).catch((e) => fail(e && e.stack ? e.stack : e, 1));
