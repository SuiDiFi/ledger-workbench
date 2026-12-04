#!/usr/bin/env node
/**
 * 车间台账工作台 · AI 数据导入工具
 *
 * 给 AI 助手 / 脚本用的命令行入口：把整理好的数据「按行合并」进云端，而不是整包覆盖
 * （页面是整包覆盖写入的，外部程序也整包写会和开着的页面互相抹掉数据）。
 * 每一步都先在服务器上预览（不写入），确认后才提交；每次提交记成一个批次，可整批撤销。
 *
 * 流程：
 *   1. schema    看清要导入的模块有哪些字段、业务键是什么、示例怎么写
 *   2. 把提取结果写成一个 JSON 文件：{ "module": "weigh", "note": "说明", "data": { … } }
 *   3. preview   只预览：将新增 / 修改哪些行、每处改了什么（不写入）
 *   4. commit    写入。同一份文件重复提交不会重复写入；提取错了可以 undo 整批撤销
 *
 * 用法：
 *   node tools/ledger-import.js setup --url https://tz.moncloud.cn --token ldg_xxx   保存服务器地址和导入令牌
 *   node tools/ledger-import.js whoami                                               检查令牌、能导入哪些板块
 *   node tools/ledger-import.js schema [模块]                                        字段、业务键、示例
 *   node tools/ledger-import.js preview <文件.json> [--module 模块]                  只预览，不写入
 *   node tools/ledger-import.js commit  <文件.json> --yes [--note 说明]             写入（会先自动预览）
 *   node tools/ledger-import.js batches [--module 模块] [--limit 20]                最近的导入批次
 *   node tools/ledger-import.js undo <批次号> --yes                                  撤销一个批次
 *
 * 令牌：管理后台「账号与角色 → AI 导入令牌」生成，可导入的范围按左侧栏的板块勾选。默认保存在 ~/.ledger/import.json
 *       （不要放进仓库）；也可用环境变量 LEDGER_URL / LEDGER_TOKEN 或 --url / --token 临时指定。
 * 接口文档：<服务器地址>/api-docs（免登录；各板块的写入规则、字段格式、示例都在里面，整理数据前先读它）。
 * 退出码：0 成功 · 1 数据校验或接口出错 · 2 用法 / 配置问题 · 3 只预览未写入（缺 --yes） · 4 预览后数据有变化，需重新预览
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const USAGE = `用法：
  node tools/ledger-import.js setup --url <地址> --token <ldg_…>   保存服务器地址和导入令牌
  node tools/ledger-import.js whoami                               检查令牌、能导入哪些板块
  node tools/ledger-import.js schema [模块]                        字段、业务键、示例
  node tools/ledger-import.js preview <文件.json> [--module 模块]  只预览，不写入
  node tools/ledger-import.js commit <文件.json> --yes [--note 说明]
  node tools/ledger-import.js batches [--module 模块] [--limit 20]
  node tools/ledger-import.js undo <批次号> --yes

接口文档：<服务器地址>/api-docs（免登录，各板块的写入规则、字段格式、示例）
其他参数：--url / --token 临时指定服务器和令牌；-h --help 显示本说明。`;

function fail(msg, code) {
  console.error(String(msg));
  process.exit(code === undefined ? 1 : code);
}

function parseArgs(argv) {
  const a = { _: [], yes: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--yes" || x === "-y") a.yes = true;
    else if (x === "-h" || x === "--help") a.help = true;
    else if (["--url", "--token", "--module", "--limit", "--note"].includes(x)) {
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

function loadConfig(args) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath(), "utf8")); } catch (e) {}
  const url = String(args.url || process.env.LEDGER_URL || cfg.url || "").trim().replace(/\/+$/, "");
  const token = String(args.token || process.env.LEDGER_TOKEN || cfg.token || "").trim();
  if (!url || !token) {
    fail("还没有配置服务器地址和导入令牌。\n" +
      "请先在管理后台「账号与角色 → AI 导入令牌」里生成一个令牌，然后执行：\n" +
      "  node tools/ledger-import.js setup --url https://tz.moncloud.cn --token ldg_xxxxxxxx\n\n" + USAGE, 2);
  }
  if (!/^https?:\/\/[^\s/]+$/i.test(url)) fail("服务器地址格式不对：" + url + "（应形如 https://tz.moncloud.cn）", 2);
  return { url, token };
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

const KIND_TEXT = { keyed: "按业务键新增或修改", append: "整批追加", map: "按「月份 → 班组|姓名」合并", replace: "整份替换", kaoqin: "按班组整组替换", blob: "按行合并" };
const OP_TEXT = { add: "新增", upd: "修改", remove: "移除" };

function fieldText(s) {
  const t = [];
  if (s.required) t.push("必填");
  if (s.type === "date" || s.type === "slashdate") t.push("日期，如 2026-12-03");
  else if (s.type === "enum") t.push(s.options && s.options.length ? "只能是 " + s.options.map((o) => o || "(不填)").join(" / ") : "枚举");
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
    console.error("\n可用字段和写法请执行：node tools/ledger-import.js schema <模块>，或阅读接口文档 " + cfg.url + "/api-docs");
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
  return { module: String(mod), note: String(args.note !== undefined ? args.note : (obj.note || "")), data: obj.data, batchKey: obj.batchKey ? String(obj.batchKey) : "" };
}

function summaryText(s) {
  if (!s) return "";
  if ("addPeople" in s) {
    return `新增 ${s.addPeople} 人 · 移除 ${s.removePeople} 人 · 人员信息 ${s.infoUpd} 处 · 考勤格 新增 ${s.addCells} / 修改 ${s.updCells} / 清空 ${s.removeCells}` + (s.sameCells ? ` / 不变 ${s.sameCells}` : "");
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
  if (j.warnings && j.warnings.length) {
    console.log("\n提醒：");
    for (const w of j.warnings) console.log("  · " + w);
  }
}

async function preview(cfg, payload) {
  return request(cfg, "POST", "/api/import/" + encodeURIComponent(payload.module), { dryRun: true, note: payload.note, data: payload.data });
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
}

async function cmdWhoami(cfg) {
  const { status, j } = await request(cfg, "GET", "/api/auth/me");
  if (status === 401) fail("令牌无效、已过期或已被吊销（服务器：" + cfg.url + "）", 1);
  if (!j.ok) fail("失败：" + (j.error || status), 1);
  const u = j.user;
  // 令牌的范围按板块存，名字与左侧栏一致：从 schema 取板块名来显示（取不到就显示标识）
  let scopes = u.scopes || [];
  try {
    const s = await request(cfg, "GET", "/api/import/schema");
    if (s.j && s.j.ok) scopes = scopes.map((k) => ((s.j.groups || []).find((g) => g.key === k) || {}).label || k);
  } catch (e) {}
  console.log(`服务器 ${cfg.url}`);
  console.log(`令牌 ${u.display_name || u.username} · 可导入板块：${scopes.join(" / ") || "（无）"}`);
  if (j.version && j.version.label) console.log(`线上版本 ${j.version.label}`);
  console.log(`接口文档 ${cfg.url}/api-docs`);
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
        for (const [f, s] of Object.entries(c.fields)) console.log("    " + pad(f, 16) + pad(s.label, 46) + "  " + fieldText(s));
        console.log("    行示例：" + JSON.stringify(c.example));
      }
      console.log(`\n  文件写法：{ "module": "${key}", "note": "说明", "data": { "数据集名": [ { 行 }, … ] } }`);
    } else {
      console.log("  示例：" + JSON.stringify(m.example));
      console.log(`  文件写法：{ "module": "${key}", "note": "说明", "data": ${m.kind === "replace" ? "出勤名单 JSON 对象" : "{ … }"} }`);
    }
  }
  console.log(`\n一次最多 ${j.maxRows} 行。通用规则：日期可写 2026-12-03 / 2026/12/3；数字可写 "161"；不写的字段保持原值，写 null 清空。`);
  console.log(`各板块完整的写入规则与示例见接口文档：${cfg.url}/api-docs`);
}

async function cmdPreview(cfg, args) {
  const payload = loadPayload(args);
  const { status, j } = await preview(cfg, payload);
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  printPreview(j);
  if (!j.total) console.log("\n没有需要写入的变化（这些数据已经在云端了）。");
  else console.log(`\n确认无误后写入：node tools/ledger-import.js commit ${args._[0]} --yes`);
  return 0;
}

async function cmdCommit(cfg, args) {
  const payload = loadPayload(args);
  const pv = await preview(cfg, payload);
  if (pv.status !== 200 || !pv.j.ok) { printErrors(cfg, pv.j || {}); return 1; }
  printPreview(pv.j);
  if (!pv.j.total) { console.log("\n没有需要写入的变化，未提交。"); return 0; }
  if (!args.yes) {
    console.log("\n未写入：这是预览结果。把上面的内容给用户确认后，再加 --yes 执行写入：");
    console.log(`  node tools/ledger-import.js commit ${args._[0]} --yes`);
    return 3;
  }
  // batchKey 默认取文件内容的指纹：同一份文件重复提交，服务器直接返回上一次的结果，不会重复写入
  const batchKey = payload.batchKey || "f" + crypto.createHash("sha256").update(canonical({ module: payload.module, data: payload.data })).digest("hex").slice(0, 24);
  const ct = await request(cfg, "POST", "/api/import/" + encodeURIComponent(payload.module), {
    dryRun: false, note: payload.note, data: payload.data, batchKey, expectBase: pv.j.base,
  });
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
  console.log("撤销这一批：node tools/ledger-import.js undo " + ct.j.batch.id + " --yes");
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
    const res = "addPeople" in s ? `+${s.addPeople} 人 +${s.addCells} 格 ~${s.updCells}` : `新增 ${s.add || 0} / 修改 ${s.upd || 0}`;
    console.log(pad("#" + b.id, 7) + pad(fmtTime(b.createdAt), 18) + pad(b.moduleLabel, 12) + pad(res, 24) + pad(b.undoneAt ? "已撤销" : "有效", 8) +
      (b.note || "-") + " / " + (b.by || "-") + (b.undoneBy && /未撤销/.test(b.undoneBy) ? "（" + b.undoneBy + "）" : ""));
  }
  console.log("\n撤销某个批次：node tools/ledger-import.js undo <批次号> --yes");
  return 0;
}

async function cmdUndo(cfg, args) {
  const id = args._[0];
  if (!id || !/^\d+$/.test(id)) fail("请指定要撤销的批次号（数字），可用 batches 命令查看\n\n" + USAGE, 2);
  if (!args.yes) {
    console.log("没有撤销：撤销会把该批次写入的数据恢复成导入前的样子（导入之后又改过的行会保留）。确认后加 --yes 执行：");
    console.log("  node tools/ledger-import.js undo " + id + " --yes");
    return 3;
  }
  const { status, j } = await request(cfg, "POST", "/api/import/batches/" + id + "/undo", {});
  if (status !== 200 || !j.ok) { printErrors(cfg, j || {}); return 1; }
  console.log(`批次 #${id} 已撤销：恢复 ${j.undone} 处` + (j.conflicts ? `，另有 ${j.conflicts} 处因导入之后被改过而保留未动` : "") + "。页面会在 30 秒内自动刷新。");
  return 0;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._.shift();
  if (args.help || !cmd) { console.log(USAGE); return args.help ? 0 : 2; }
  if (cmd === "setup") return cmdSetup(args);
  const cfg = loadConfig(args);
  if (cmd === "whoami") return cmdWhoami(cfg);
  if (cmd === "schema") return cmdSchema(cfg, args);
  if (cmd === "preview") return cmdPreview(cfg, args);
  if (cmd === "commit") return cmdCommit(cfg, args);
  if (cmd === "batches") return cmdBatches(cfg, args);
  if (cmd === "undo") return cmdUndo(cfg, args);
  fail("未知命令 " + cmd + "\n\n" + USAGE, 2);
})().then((code) => { if (code) process.exit(code); }).catch((e) => fail(e && e.stack ? e.stack : e, 1));
