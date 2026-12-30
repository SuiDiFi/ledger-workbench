#!/usr/bin/env node
/**
 * 冒烟测试 —— 提交 PR 前与 CI 中都会运行：node ci/smoke.js
 * 用临时数据库启动 server.js，登录后逐个打开所有页面路由并核对内容与源文件一致，
 * 再走一遍 AI 数据导入（令牌 → 预览 → 提交 → 回读 → 撤销，含命令行工具 tools/ledger-import.js），
 * 并核对免登录的接口文档页 /api-docs（正文与源文件一致、字段表等由登记表生成）、它的纯文本版 /api-docs.md、
 * 免登录下载的导入工具 /api-docs/ledger-import.js，以及命令行工具的接入流程（setup → guide → 提醒）；
 * 结束后关闭服务、删除临时数据。约 5~8 秒，不触碰任何真实数据。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.CI_PORT || 3788);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = "ci_admin";
const PASS = "ci-pass-" + Math.random().toString(36).slice(2);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-ci-"));
// 假 OpenAI（对话大模型）：server.js 的 CHAT_BASE 指过来。判断提问（带 "行号|几号"）回固定的判断，
// 其它回 {"code":"ok"}——正好当「测一下」的答案；/bad 路径回 401 故意失败，测报错那一路
const CHAT_PORT = 3791;
const chatFake = require("http").createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    if (req.url === "/v1/bad") { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "bad key" } })); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    let say = '{"code":"ok"}';
    try {
      const m = JSON.parse(body);
      const msgs = m.messages || [];
      const last = String((msgs[msgs.length - 1] || {}).content || "");
      const all = msgs.map((x) => (typeof x.content === "string" ? x.content : "")).join("\n");
      if (/^(-system|\d+\|\d+)/m.test("") || /{"j":\[/.test(all) || /行号\|几号/.test(all) || /要判断的格子/.test(all)) {
        // 判断提问：把识别候选第一认成同一个（Y2），sure=true → 冒烟里这格「没见过的记号」会被确认后直接写
        say = JSON.stringify({ j: [{ k: "2|5", code: "Y2", sure: true, why: "格子里是 Y 加 2，和示例一致" }] });
      } else if (/可用的工具/.test(all) && !/\[工具 /.test(all)) {
        // 数据问答第一轮：点菜查月汇总
        say = JSON.stringify({ tool: "kaoqin_month", args: {} });
      } else if (/\[工具 kaoqin_month/.test(all)) {
        // 拿到工具结果后给最终回答（把结果里的数字带出来，验证「数字必须来自工具结果」）
        const hit = /\b(\d+) 格/.exec(last);
        say = "这个月有考勤格 " + (hit ? hit[1] : "N") + " 格。";
      } else if (/值得长期记住/.test(all)) {
        // 记忆提炼：给两条，其中一条是已有记忆的重复（测去重）
        say = JSON.stringify({ items: ["领导认的口径：出勤以格子为准", "用户喜欢简短回答", "今天问了 12 月考勤"] });
      }
    } catch (e) { /* 保持默认回答 */ }
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: say } }], usage: { prompt_tokens: 12, completion_tokens: 8 } }));
  });
});
chatFake.listen(CHAT_PORT, "127.0.0.1");
// 除操控台本体（/）外，服务端会在 </head> 前（无 </head> 时退回 </body> 前）注入桥接脚本
const BRIDGE_TAG = '\n<script src="/assets/shell-bridge.js"></script>\n';
// 板块登记表（assets/modules.js）：全站的板块名称只有这一份。冒烟测试里凡是比对板块名称的地方都从它取，不再手写。
const REG = require("../assets/modules.js");
const IMPORT_ORDER = ["weigh", "wms", "badge", "kaoqin", "kaoqinwarn"];   // 可导入板块的顺序 = server.js 里 IMPORT_GROUPS 的顺序
const impMod = (k) => REG.MODULES.find((m) => m.importKey === k);
const impName = (k) => (impMod(k) || {}).name;
// 两个工作台的侧栏从登记表取板块：挂了哪些代码名（["weigh", …].map(MOD) 和 MOD("admin")）、有没有引登记表脚本、有没有又把板块名写死在页面里
function shellOf(f) {
  const src = fs.readFileSync(path.join(ROOT, f), "utf8");
  const ids = [...src.matchAll(/\[([^\]]*)\]\.map\(MOD\)/g)].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]))
    .concat([...src.matchAll(/MOD\("([^"]+)"\)/g)].map((x) => x[1]));
  const literals = REG.MODULES.filter((m) => m.biz).filter((m) => src.includes('name: "' + m.name + '"') || src.includes('name: "' + m.full + '"')).map((m) => m.id);
  return { ids, hooked: src.includes('src="/assets/modules.js"'), literals };
}
let failed = 0;
const ok = (name) => console.log("ok   " + name);
const fail = (name, why) => { failed++; console.log("FAIL " + name + " :: " + why); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 页面路由表以 server.js 里的 PAGE 为准，新增页面后自动纳入检查；带第三项的是拼接页面（第三项 = 引擎文件，如 /wms-v2）
function pageRoutes() {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const m = /const PAGE\s*=\s*\{([\s\S]*?)\};/.exec(src);
  if (!m) throw new Error("无法从 server.js 读取 PAGE 路由表");
  return [...m[1].matchAll(/"([^"]+)":\s*\["([^"]+)"(?:,\s*"[^"]*",\s*"([^"]+)")?/g)].map((x) => ({ route: x[1], file: x[2], engine: x[3] || "" }));
}

async function waitForServer(child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error("server.js 启动即退出（exit " + child.exitCode + "）");
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(250);
  }
  throw new Error("等待服务启动超时（端口 " + PORT + "）");
}

// 拼接页面（界面层模板 + 引擎文件）的完整性：模板的每一行都在返回内容里、引擎的每个脚本块原样出现、
// 旧样式逐行出现且被包进隔离区、两个占位都已替换。独立于 server.js 的拼接逻辑重新核对一遍。
function checkComposed(name, viewFile, engineFile, body) {
  const norm = (s) => s.replace(/\r\n/g, "\n");
  const served = norm(body);
  const view = norm(fs.readFileSync(path.join(ROOT, viewFile), "utf8"));
  const src = norm(fs.readFileSync(path.join(ROOT, engineFile), "utf8"));
  const allScripts = src.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi) || [];
  // 开头标签上带 data-no-compose 的脚本块（引擎页面自己 <head> 里接主题用的两段）不拼：服务端滤掉，返回内容里也不能有
  const isNoCompose = (s) => /^<script\b[^>]*\sdata-no-compose\b/.test(s);
  const scripts = allScripts.filter((s) => !isNoCompose(s));
  const skipped = allScripts.filter(isNoCompose);
  const css = [...src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const problems = [];
  const viewLines = view.split("\n").filter((l) => l.trim() && !/^<!--v2:(legacy-style|engine)-->$/.test(l.trim()));
  const lostView = viewLines.filter((l) => !served.includes(l));
  if (lostView.length) problems.push("模板有 " + lostView.length + " 行不在返回内容里，如：" + lostView[0].trim().slice(0, 60));
  const lostScripts = scripts.filter((s) => !served.includes(s));
  if (!scripts.length) problems.push("引擎文件里没有脚本块");
  if (lostScripts.length) problems.push("有 " + lostScripts.length + " 个引擎脚本块未原样出现");
  const leaked = skipped.filter((s) => served.includes(s));
  if (leaked.length) problems.push("有 " + leaked.length + " 个带 data-no-compose 的脚本块被拼了进来");
  // 旧样式：服务端会改写选择器（:root → .wms-legacy、其余包进 @scope），所以逐个顶层块比较「块体」——
  // 去掉注释与空白后必须都出现在返回内容里（块体里的规则一条都不能少）
  const squash = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
  const servedSq = squash(served);
  const blocks = [];
  let depth = 0, start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && depth > 0) { depth--; if (depth === 0) { blocks.push(css.slice(start, i + 1)); start = i + 1; } }
  }
  const lostCss = blocks.map((b) => squash(b.slice(b.indexOf("{") + 1, b.lastIndexOf("}")))).filter((b) => b && !servedSq.includes(b));
  if (!blocks.length) problems.push("引擎文件里没有样式");
  if (lostCss.length) problems.push("有 " + lostCss.length + " 个旧样式块不在返回内容里，如：" + lostCss[0].slice(0, 60));
  if (!served.includes("@scope (.wms-legacy) {")) problems.push("旧样式没有包进 @scope (.wms-legacy) 隔离区");
  if (served.includes("<!--v2:")) problems.push("返回内容里还留着占位注释");
  // 脚本块：引擎的 + 界面层 1 + 外观 2（<head> 里先于首屏生效的内联脚本、共用的 /assets/v2-appearance.js）+ 桥接 1
  const scriptCount = (served.match(/<script\b/g) || []).length;
  if (scriptCount !== scripts.length + 4) problems.push("脚本块数 " + scriptCount + "（应为 引擎 " + scripts.length + " + 界面层 1 + 外观 2 + 桥接 1）");
  if (problems.length) fail(name, problems.join("；"));
  else ok(name + "（界面层模板 + " + scripts.length + " 个引擎脚本块原样拼入 + 旧样式隔离" + (skipped.length ? "；引擎页自己接主题用的 " + skipped.length + " 段没拼" : "") + "）");
}

(async () => {
  let child;
  let output = "";
  try {
    const routes = pageRoutes();
    child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PORT: String(PORT), HOST: "127.0.0.1",
        DB_PATH: path.join(tmp, "ledger_ci.db"), BACKUP_DIR: path.join(tmp, "backups"),
        // 代码仓库与发布目录启动时都还不存在（更新检查应报「不支持」、历史版本为空）；下面「版本说明」一段会现造出来
        GIT_REPO_DIR: path.join(tmp, "repo"), RELEASES_DIR: path.join(tmp, "releases"),
        AUTH_SECRET: "ci-smoke-secret-not-for-production",
        INIT_ADMIN_USER: USER, INIT_ADMIN_PASS: PASS,
        FB_DEV_ACCOUNTS: USER,   // 意见反馈里只有名单里的管理员账号是开发者；冒烟测试的管理员账号要能写确认卡、改状态
        // 考勤扫描件识别走假模式：不调 Python（CI 的机器上没有 Pillow）、不联网，识别接口按固定的假结果回答（见 lib/ocr.js）
        OCR_FAKE_IMAGE: "1", OCR_KEY_FAKE: "ci-fake-key",
        // 对话大模型指向测试进程里现起的假 OpenAI（见下面 chatFake）：对话页签和「存疑判断」都要它才能走通
        CHAT_KEY: "ci-chat-key", CHAT_BASE: "http://127.0.0.1:" + CHAT_PORT + "/v1", CHAT_MODEL: "ci-chat-model",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => { output += d; });
    child.stderr.on("data", (d) => { output += d; });

    const health = await waitForServer(child);
    if (health.ok) ok("GET /api/health"); else fail("GET /api/health", JSON.stringify(health));

    let r = await fetch(BASE + "/login", { redirect: "manual" });
    if (r.status === 200) ok("GET /login（未登录时返回登录页）"); else fail("GET /login", "status " + r.status);
    r = await fetch(BASE + "/admin", { redirect: "manual" });
    if (r.status === 302) ok("GET /admin（未登录时跳转登录）"); else fail("GET /admin 未登录", "status " + r.status);

    // AI 数据导入接口文档：免登录可读。正文与 api-docs.html 逐字一致，字段表等占位块（<!-- gen:名字 -->）由导入登记表生成后填入
    r = await fetch(BASE + "/api-docs", { redirect: "manual" });
    const docBody = r.status === 200 ? await r.text() : "";
    const docDisk = fs.readFileSync(path.join(ROOT, "api-docs.html"), "utf8");
    const GEN_RE = /<!-- gen:([\w.:-]+) -->[\s\S]*?<!-- \/gen -->/g;
    const docStripped = docBody.replace(GEN_RE, (m, n) => "<!-- gen:" + n + " --><!-- /gen -->");
    const genNames = [...docDisk.matchAll(/<!-- gen:([\w.:-]+) -->/g)].map((m) => m[1]);
    const genEmpty = genNames.filter((n) => { const mm = new RegExp("<!-- gen:" + n.replace(/\./g, "\\.") + " -->([\\s\\S]*?)<!-- /gen -->").exec(docBody); return !(mm && mm[1].trim()); });
    if (r.status === 200 && /text\/html/.test(r.headers.get("content-type") || "") && docStripped === docDisk)
      ok("GET /api-docs（免登录；正文与 api-docs.html 一致）");
    else fail("GET /api-docs", "status " + r.status + " 一致=" + (docStripped === docDisk) + " 占位块数=" + genNames.length);
    // 板块对照表的第一列 = 左侧栏显示的简称 + 全称，都取自板块登记表
    const DOC_MODS = IMPORT_ORDER.map(impMod);
    if (genNames.length >= 10 && !genEmpty.length && DOC_MODS.every((m) => docBody.includes("<b>" + m.name + "</b><br>（全称 " + m.full + "）")) && ["通用写入规则", '<span class="chip">业务键</span>', "rowspan=\"4\""].every((s) => docBody.includes(s)))
      ok("接口文档的字段表 / 板块对照 / 行示例由登记表生成（" + genNames.length + " 处，无空块；板块对照表写的是左侧栏的简称 + 全称）");
    else fail("接口文档生成块", "空块=" + genEmpty.join(",") + " 板块对照=" + DOC_MODS.map((m) => docBody.includes("<b>" + m.name + "</b>")).join(","));
    if (!/ldg_[A-Za-z0-9_-]{24,}/.test(docBody)) ok("接口文档不含真实令牌"); else fail("接口文档泄露令牌", "");

    // 文档的纯文本版：和网页版同一份内容（标题 / 列表 / 表格 / 代码块都转成 Markdown），没有残留标签
    r = await fetch(BASE + "/api-docs.md", { redirect: "manual" });
    const md = r.status === 200 ? await r.text() : "";
    const mdPre = (docBody.match(/<pre class="ex"/g) || []).length;
    const mdClean = r.status === 200 && /markdown/.test(r.headers.get("content-type") || "")
      && !/<\/?(div|span|table|thead|tbody|tr|td|th|ul|ol|li|p|h[123]|pre|code|section|header|footer|b|a|dl|dt|dd)\b[^>]*>/i.test(md) && !md.includes("\u0000")
      && (md.match(/^```/gm) || []).length === 2 * mdPre && mdPre >= 10;
    if (mdClean) ok("GET /api-docs.md（免登录；文档纯文本版，无残留标签，" + mdPre + " 个代码块齐全）"); else fail("GET /api-docs.md", "status " + r.status + " 代码块围栏=" + (md.match(/^```/gm) || []).length + "/" + 2 * mdPre);
    const DOC_W = impMod("weigh"), DOC_K = impMod("kaoqin");   // 称重（跨 4 行）、考勤统计（跨 2 行）
    const cellMd = (m) => "| **" + m.name + "** （全称 " + m.full + "）";
    const mdNeed = ["# 车间台账工作台 · AI 数据导入接口文档", "## 5 · " + DOC_W.full, "## 9 · " + impMod("badge").full, "### 3.3 AI 助手的固定工作方式", "1. **接入（只做一次）**",
      cellMd(DOC_W) + " | `weigh` | 胶料收进 `shoujin` | 按业务键新增或修改 |", "| `d` （业务键） | 日期 | 日期 | **必填** |", cellMd(DOC_K) + " | `kaoqin` | 考勤统计 |", '`{ "YYYY-MM": { "班组|姓名": 天数 } }`', "- 同一份文件里**业务键相同的两行**会报错"];
    const mdMiss = mdNeed.filter((s) => !md.includes(s));
    const mdSpan = (md.match(new RegExp("\\*\\*" + DOC_W.name + "\\*\\* （全称 " + DOC_W.full + "） \\| `weigh`", "g")) || []).length;
    if (mdClean && !mdMiss.length && mdSpan === 4)
      ok("纯文本版的板块对照 / 字段表 / 编号步骤转换正确（跨行单元格每行都带上板块名）");
    else fail("纯文本版内容", "缺：" + mdMiss.join(" ；") + " 跨行=" + mdSpan);

    // 导入工具免登录下载：给的就是仓库里的那一份（和接口同一个版本）；/api/health 带着它的指纹
    r = await fetch(BASE + "/api-docs/ledger-import.js", { redirect: "manual" });
    const toolBody = r.status === 200 ? await r.text() : "";
    const toolDisk = fs.readFileSync(path.join(ROOT, "tools", "ledger-import.js"), "utf8");
    const toolHash = crypto.createHash("sha256").update(toolDisk.replace(/\r/g, "")).digest("hex");
    const healthTool = ((await (await fetch(BASE + "/api/health")).json()).tool) || {};
    if (r.status === 200 && /javascript/.test(r.headers.get("content-type") || "") && toolBody === toolDisk && healthTool.sha256 === toolHash && healthTool.url === "/api-docs/ledger-import.js")
      ok("GET /api-docs/ledger-import.js（免登录下载导入工具，与仓库文件一致；/api/health 带工具指纹）");
    else fail("GET /api-docs/ledger-import.js", "status " + r.status + " 一致=" + (toolBody === toolDisk) + " 指纹一致=" + (healthTool.sha256 === toolHash));

    r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: USER, password: PASS }) });
    if (r.status !== 200) throw new Error("登录失败 status " + r.status + " " + (await r.text()).slice(0, 200));
    const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
    if (!cookie) throw new Error("登录未返回 Cookie");
    ok("POST /api/auth/login");

    // 新版管理后台已并入新版工作台（2026-12-07）：直接打开 /admin-v2 = 落到工作台里的管理页面（左侧栏「账号与接入 / 版本与发布 / 数据与审计」）；
    // 只有嵌进工作台的那一页（embed=1）和演示模式（demo=1）还原样下发这个静态文件（不含数据，不注入工作台桥接脚本）
    const v2Disk = fs.readFileSync(path.join(ROOT, "admin-v2.html"), "utf8");
    r = await fetch(BASE + "/admin-v2?demo=1", { redirect: "manual" });
    const v2Body = r.status === 200 ? await r.text() : "";
    if (r.status === 200 && v2Body === v2Disk && !v2Body.includes("/assets/shell-bridge.js") && !/ldg_[A-Za-z0-9_-]{24,}/.test(v2Body)) ok("GET /admin-v2?demo=1（管理后台演示模式：不用登录，与 admin-v2.html 一致，不含桥接脚本与令牌）");
    else fail("GET /admin-v2?demo=1", "status " + r.status + " 一致=" + (v2Body === v2Disk));
    r = await fetch(BASE + "/admin-v2", { redirect: "manual" });
    if (r.status === 302 && (r.headers.get("location") || "").startsWith("/login?next=")) ok("GET /admin-v2（未登录 → 登录页，登录后回到工作台里的管理页面）");
    else fail("GET /admin-v2 未登录", "status " + r.status + " " + (r.headers.get("location") || ""));
    r = await fetch(BASE + "/admin-v2", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/#/admin-v2") ok("GET /admin-v2（已登录 → 落到工作台里的管理页面）");
    else fail("GET /admin-v2 已登录", "status " + r.status + " " + (r.headers.get("location") || ""));
    r = await fetch(BASE + "/admin-v2?view=users&new=1", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/#/admin-v2?view=users&new=1") ok("GET /admin-v2 带的参数一起带到工作台");
    else fail("GET /admin-v2 带参数", "status " + r.status + " " + (r.headers.get("location") || ""));
    r = await fetch(BASE + "/admin-v2?embed=1", { headers: { Cookie: cookie } });
    {
      const b = await r.text();
      if (r.status === 200 && b === v2Disk && !b.includes("/assets/shell-bridge.js")) ok("GET /admin-v2?embed=1（嵌进工作台的那一页，原样下发、不注入桥接脚本）");
      else fail("GET /admin-v2?embed=1", "status " + r.status + " 一致=" + (b === v2Disk));
    }
    // 「首页面板」形态（panel=1）已随单页切换一起去掉：「系统运行」成了左侧栏里单独的一项，不再是原样下发的页面
    r = await fetch(BASE + "/admin-v2?panel=1", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/#/admin-v2?panel=1") ok("GET /admin-v2?panel=1（旧的总览面板形态已取消：和管理页一样落到工作台）");
    else fail("GET /admin-v2?panel=1", "status " + r.status + " " + (r.headers.get("location") || ""));
    // 登录页的回跳：管理页面 / 新版页面的地址登录后回工作台里的那一页；工作台自己的两个地址（/、冻结的旧版 /console-v1、原来的 /console-v2）原样回去；其余地址的行为不变
    {
      const loginDisk = fs.readFileSync(path.join(ROOT, "login.html"), "utf8");
      const m = /const nextUrl = \(\(\) => \{[\s\S]*?\n\}\)\(\);/.exec(loginDisk);
      const nextOf = m ? new Function("params", m[0] + "\nreturn nextUrl;") : null;
      const cases = [["/admin-v2", "/#/admin-v2"], ["/wms-v2?mod=compound", "/#/wms-v2?mod=compound"],
        ["/", "/"], ["/console-v1", "/console-v1"], ["/console-v2", "/console-v2"], ["/console-v2?x=1", "/console-v2?x=1"], ["/console-v2#/badge", "/console-v2#/badge"],
        ["/classic", "/"], ["/#/wms", "/#/wms"], ["/#/admin-v2?view=users", "/#/admin-v2?view=users"], ["/admin", "/#/admin"], ["/badge?m=11", "/#/badge?m=11"], ["//evil.example/", "/"], ["https://evil.example/", "/"]];
      const badNext = nextOf ? cases.filter(([i, o]) => nextOf(new URLSearchParams({ next: i })) !== o).map((c) => c[0]) : ["没找到回跳代码"];
      if (!badNext.length) ok("login.html 回跳：管理页面 / 新版页面的地址登录后回工作台里的那一页，已下线的 /classic 回首页，工作台自己的地址原样回去，其余地址不变，外站地址挡掉");
      else fail("login.html 回跳", badNext.join("，"));
    }
    // 入口切换（2026-12-17）：默认入口是新版工作台——/ 与它原来的地址 /console-v2 下发同一页；旧版操控台挪到 /console-v1 冻结保留；未登录都先去登录页
    {
      const v2Shell = fs.readFileSync(path.join(ROOT, "console-v2.html"), "utf8");
      const v1Shell = fs.readFileSync(path.join(ROOT, "console.html"), "utf8");
      const noCookie = { redirect: "manual" }, withCookie = { redirect: "manual", headers: { Cookie: cookie } };
      const rRoot = await fetch(BASE + "/", withCookie), rAlias = await fetch(BASE + "/console-v2", withCookie), rV1 = await fetch(BASE + "/console-v1", withCookie);
      const rootBody = await rRoot.text(), aliasBody = await rAlias.text(), v1Body = await rV1.text();
      const rRootOut = await fetch(BASE + "/", noCookie), rV1Out = await fetch(BASE + "/console-v1", noCookie);
      const problems = [];
      if (/console-v2/.test(v2Shell.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n").replace(/\/\*[\s\S]*?\*\//g, ""))) problems.push("console-v2.html 的页面或脚本里还写着 /console-v2（应该只用 /；说明性的注释除外）");
      if (v2Shell.includes("回到当前版工作台") || v2Shell.includes("V1.0")) problems.push("console-v2.html 里还有回旧版的入口或 V1.0 标识");
      if (!/function gotoLogin\(\) \{ location\.replace\("\/login\?next=" \+ encodeURIComponent\("\/" \+ location\.hash\)\); \}/.test(v2Shell)) problems.push("console-v2.html 去登录页时带的回跳地址不是 /");
      if (!/targetHash \|\| "\/"/.test(v2Shell)) problems.push("console-v2.html 地址栏的基准不是 /");
      if (!/const SHELL_BASE = "\/console-v1";/.test(v1Shell) || /targetHash \|\| "\/"/.test(v1Shell)) problems.push("console.html 地址栏的基准不是 /console-v1");
      if (rootBody.includes("/assets/shell-bridge.js") || v1Body.includes("/assets/shell-bridge.js")) problems.push("工作台外壳被注入了桥接脚本");
      if (rRoot.status === 200 && rAlias.status === 200 && rV1.status === 200 && rootBody === aliasBody && rootBody === v2Shell && v1Body === v1Shell
        && rRootOut.status === 302 && rRootOut.headers.get("location") === "/login?next=%2F"
        && rV1Out.status === 302 && rV1Out.headers.get("location") === "/login?next=%2Fconsole-v1" && !problems.length)
        ok("入口切换：/ 与原来的地址 /console-v2 下发同一个工作台（新版外观），旧版操控台在 /console-v1 原样下发（都不注入桥接脚本）；两个地址未登录都先去登录页；新版里不再有回旧版的入口");
      else fail("入口切换", JSON.stringify({ st: [rRoot.status, rAlias.status, rV1.status, rRootOut.status, rV1Out.status], same: rootBody === aliasBody, isV2: rootBody === v2Shell, isV1: v1Body === v1Shell, loc: [rRootOut.headers.get("location"), rV1Out.headers.get("location")], problems }).slice(0, 700));
    }

    // 板块登记表（assets/modules.js）：全站的板块名称只有这一份——简称的规则、两个工作台都从它取、发下去的就是仓库里那一份
    {
      const problems = REG.check();
      const wantIds = REG.MODULES.map((m) => m.id).sort().join(",");
      const disk = fs.readFileSync(path.join(ROOT, "assets", "modules.js"), "utf8");
      const [oldShell, v2Shell] = ["console.html", "console-v2.html"].map(shellOf);
      // 工作台（console-v2.html）必须挂上全部板块；旧版外壳 2026-12-17 起冻结在备用地址 /console-v1，不再跟着加板块——
      // 只要求它仍从登记表取名字、写死的板块名一个没有、它引用的板块都还在登记表里（以后新增板块不用改它）
      const shellsOk = v2Shell.hooked && !v2Shell.literals.length && v2Shell.ids.slice().sort().join(",") === wantIds
        && oldShell.hooked && !oldShell.literals.length && oldShell.ids.every((id) => REG.MODULES.some((m) => m.id === id));
      // 新版管理页演示模式里的示例文字（真的数据由服务端给）：板块名也要和登记表一致，免得演示时又是另一套叫法
      const av = fs.readFileSync(path.join(ROOT, "admin-v2.html"), "utf8");
      const demoGroup = /const GROUP = \{([^}]*)\};/.exec(av);
      const demoPairs = demoGroup ? [...demoGroup[1].matchAll(/(\w+): "([^"]+)"/g)].map((m) => ({ key: m[1], label: m[2] })) : [];
      const demoBiz = [...av.matchAll(/\{ name: "([^"]+)", path: "([^"]+)"/g)].map((m) => ({ name: m[1], path: m[2] }));
      const demoOk = demoPairs.length === 5 && demoBiz.length === 9
        && demoPairs.every((p) => p.label === impName(p.key === "xldays" ? "kaoqin" : p.key))
        && demoBiz.every((b) => { const m = REG.MODULES.find((x) => x.path === b.path); return !!m && m.name === b.name; });
      // README「板块简称」一节的那张表：序号 / 简称 / 全称 / 代码名 / 地址，每个业务板块一行，和登记表逐格一致（免得文档里又是另一套叫法）
      const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
      const readmeMiss = REG.MODULES.filter((m) => m.biz).filter((m) => !readme.includes("| " + (m.step || "–") + " | " + m.name + " | " + m.full + " | `" + m.id + "` | `" + m.path + "`")).map((m) => m.id);
      r = await fetch(BASE + "/assets/modules.js", { redirect: "manual" });
      const modBody = r.status === 200 ? await r.text() : "";
      if (!problems.length && REG.MODULES.length === 13 && shellsOk && demoOk && !readmeMiss.length && r.status === 200 && /javascript/.test(r.headers.get("content-type") || "") && r.headers.get("cache-control") === "no-store" && modBody === disk)
        ok("板块登记表 assets/modules.js（13 个板块；简称不重复、互不包含、首字互不相同；工作台（和冻结的旧版外壳）的侧栏、演示数据里的名称、README 的简称表都取自它；不登录能取、不缓存、与仓库文件一致）");
      else fail("板块登记表", JSON.stringify({ problems, oldShell, v2Shell, demoPairs: demoPairs.length, demoBiz: demoBiz.length, readmeMiss, status: r.status }).slice(0, 500));
    }

    // 新版外观的共用主题：不登录也能取（公开静态资源，不含业务数据），不缓存，内容与仓库文件一致
    r = await fetch(BASE + "/assets/v2-theme.css", { redirect: "manual" });
    const themeBody = r.status === 200 ? await r.text() : "";
    const themeDisk = fs.readFileSync(path.join(ROOT, "assets", "v2-theme.css"), "utf8");
    if (r.status === 200 && /text\/css/.test(r.headers.get("content-type") || "") && r.headers.get("cache-control") === "no-store" && themeBody === themeDisk)
      ok("GET /assets/v2-theme.css（新版外观共用主题；与仓库文件一致，不缓存）");
    else fail("GET /assets/v2-theme.css", "status " + r.status + " 一致=" + (themeBody === themeDisk));
    // 2026-12-17 起换过肤的业务页也一起查：综合录入（index.html）、返回胶汇总（huisi-fhj.html）、工时核对（workhour.html）、物料收发存、产量统计、报废脱节（sys/ 下）；
    // 2026-12-18 再加考勤二合一（combo.html）和它装的两个页面：考勤统计（kaoqin.html）、岗效报表（sys/ 下）；回丝率看板（sys/ 下：深色大屏，
    // <html> 上固定 data-theme="dark"、不引 v2-appearance.js，只换页头 / 页签 / 按钮 / 输入框）
    // 原料称重（sys/ 下）2026-12-18 换过肤、当天按领导要求撤回，恢复成不引主题的原版界面，所以不在这份名单里
    const THEME_PAGES = ["admin-v2.html", "console-v2.html", "wms-v2.html", "feedback.html", "index.html", "huisi-fhj.html", "workhour.html", "combo.html", "kaoqin.html", "sys/物料收发存系统.html", "sys/产量统计系统.html", "sys/半制品报废与脱节系统.html", "sys/半制品岗效报表.html", "sys/回丝率分析看板.html"];
    for (const f of THEME_PAGES) {
      const n = (fs.readFileSync(path.join(ROOT, f), "utf8").match(/<link rel="stylesheet" href="\/assets\/v2-theme\.css">/g) || []).length;
      if (n === 1) ok(f + " 引用共用主题（一处）"); else fail(f + " 引用共用主题", "找到 " + n + " 处");
    }
    // 提醒宠物（assets/feedback-pet.js）：不登录也能取、不缓存、与仓库文件一致；两个工作台都引入它并交了入口；意见页有开关、认得地址上的页签
    {
      const petDisk = fs.readFileSync(path.join(ROOT, "assets", "feedback-pet.js"), "utf8");
      r = await fetch(BASE + "/assets/feedback-pet.js", { redirect: "manual" });
      const petBody = r.status === 200 ? await r.text() : "";
      if (r.status === 200 && /javascript/.test(r.headers.get("content-type") || "") && r.headers.get("cache-control") === "no-store" && petBody === petDisk)
        ok("GET /assets/feedback-pet.js（意见反馈的提醒宠物；与仓库文件一致，不缓存）");
      else fail("GET /assets/feedback-pet.js", "status " + r.status + " 一致=" + (petBody === petDisk));
      for (const f of ["console.html", "console-v2.html"]) {
        const s = fs.readFileSync(path.join(ROOT, f), "utf8");
        const need = [
          ['<script src="/assets/feedback-pet.js"></script>', "引入脚本"],
          ["window.LedgerFeedbackPetHost = {", "交给它工作台的入口"],
          ["open: (u) => openModule(u)", "打开意见页"],
          ['feedbackActive: () => activeId === "feedback"', "判断正开着意见页"],
          ["insets: () =>", "内容区的边界"],
          ["lastCount: () => lastFeedbackCount", "上一次的待办数"],
          ["LedgerFeedbackPet.count(r)", "待办数转交给它"],
        ];
        const miss = need.filter(([t]) => s.split(t).length !== 2).map((x) => x[1]);
        if (!miss.length) ok(f + " 接入了提醒宠物（引入脚本一处 + 入口齐全）"); else fail(f + " 接入提醒宠物", "缺或多出：" + miss.join("、"));
      }
      const fbPet = fs.readFileSync(path.join(ROOT, "feedback.html"), "utf8");
      if (fbPet.includes('id="petToggle"') && fbPet.includes('sp.get("tab")')) ok("意见反馈页：页头有「喵提醒」开关，认得地址上的页签（tab=accept / mine）");
      else fail("意见反馈页的提醒宠物相关改动", "开关或页签参数不见了");
    }
    // 取值不许悬空：三个页面里用到的每个变量，要么在主题文件里有定义，要么是本页面自己定义的（含脚本里动态设置的）
    {
      const defined = new Set([...themeDisk.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
      const bad = [];
      for (const f of THEME_PAGES) {
        const s = fs.readFileSync(path.join(ROOT, f), "utf8");
        const here = new Set(defined);
        for (const m of s.matchAll(/(--[a-z0-9-]+)\s*:/g)) here.add(m[1]);
        for (const m of s.matchAll(/setProperty\(\s*["'`]--[a-z0-9-]+/g)) here.add(m[0].match(/--[a-z0-9-]+/)[0]);
        for (const m of s.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (!here.has(m[1])) bad.push(f + " → " + m[1]);
      }
      if (bad.length) fail("主题取值都有定义", [...new Set(bad)].slice(0, 8).join("，"));
      else ok("主题取值都有定义（" + THEME_PAGES.length + " 个页面用到的变量都有出处）");
    }
    // 新版工作台的外壳与演示模式的管理后台是同一个（单页切换）：结构上必须是
    //   .stage > .app-frame > [.rail（#railNav + #navThumb）+ .workspace（.topbar + .content#stage）]
    // 没有标签栏、二级视图条、首页面板形态；脚本里不留对它们的引用。
    {
      const shell = fs.readFileSync(path.join(ROOT, "console-v2.html"), "utf8");
      const admin = fs.readFileSync(path.join(ROOT, "admin-v2.html"), "utf8");
      const need = ['<div class="stage" id="shell">', '<div class="app-frame" id="frame">', '<aside class="rail m-rail"', '<nav class="rail-nav" id="railNav"', '<div class="workspace" id="workspace">', '<header class="topbar">', '<main class="content" id="stage">', '<section class="pane active" id="pane-home">', 'id="bizToggle"', 'class="grain-layer"'];
      const gone = [/class="tabbar"/, /id="tabsScroll"/, /id="subnavBar"/, /id="subnavList"/, /id="sysFrame"/, /id="sysBand"/, /id="domainGrid"/, /id="recentSection"/, /id="navScroll"/, /id="sideVer"/, /id="crumbGrp"/, /closeOtherTabs/, /renderSubnav/, /mountSysPanel/, /ledger_side_collapsed/];
      const missing = need.filter((s) => !shell.includes(s)), left = gone.filter((re) => re.test(shell)).map(String);
      // 外壳的样式在共用主题文件里，两个页面都靠它：关键的几条不能丢
      const themeNeed = [/^\.stage \{ position: relative; min-height: 100dvh; padding: 8px;/m, /^\.app-frame \{/m, /^\.rail \{ position: relative; z-index: 5;/m, /^\.nav-thumb \{/m, /^\.nav-item \{/m, /^\.topbar \{/m, /^\.crumbs \{/m, /^\.cmd-trigger \{/m, /^\.user-chip \{/m, /^\.content \{ position: relative; min-height: 0; overflow-y: auto;/m, /^\.m-pill \{/m, /^\.icon-btn \{/m, /^\.grain-layer \{/m, /--rail-w: 232px;/, /--topbar-h: 64px;/];
      const themeMiss = themeNeed.filter((re) => !re.test(themeDisk)).map(String);
      // 管理页：各管理页面逐项列在工作台左侧栏（清单要与 admin-v2 的 PAGES 对上），「系统运行」= 它的工作台那一页
      const adminKeys = [...admin.matchAll(/^\s{2}([a-z]+): \{ title:/gm)].map((m) => m[1]).sort().join(",");
      const shellKeys = [...shell.matchAll(/\{ v: "([a-z]+)", name:/g)].map((m) => m[1]).sort().join(",");
      if (!missing.length && !left.length && adminKeys && adminKeys === shellKeys && /v: "dashboard", name: "系统运行"/.test(shell) && /IN_SHELL \? "系统运行" : "工作台"/.test(admin)) ok("新版工作台外壳：与演示模式同一个结构，没有标签栏 / 视图条 / 首页面板；左侧栏的管理页面清单与管理页一致（" + adminKeys + "）");
      else fail("新版工作台外壳结构", JSON.stringify({ missing, left, adminKeys, shellKeys }));
      // 新版工作台没有二级视图条：带自己导航的页面（报废页侧栏、工时核对的页签条、二合一页的切换条）在这里必须由页面自己显示导航。
      // 靠的是根节点上的 data-ledger-page-nav —— 桥接脚本见到它就不隐藏页面导航；旧版操控台没有这个标记，照旧由视图条接管
      {
        const bridge = fs.readFileSync(path.join(ROOT, "assets", "shell-bridge.js"), "utf8");
        const old = fs.readFileSync(path.join(ROOT, "console.html"), "utf8");
        const v2Root = (shell.match(/<html[^>]*>/) || [""])[0], oldRoot = (old.match(/<html[^>]*>/) || [""])[0];
        const bad = [];
        if (!/data-ledger-shell/.test(v2Root) || !/data-ledger-page-nav="1"/.test(v2Root)) bad.push("console-v2 根节点缺 data-ledger-shell / data-ledger-page-nav");
        if (!/data-ledger-shell/.test(oldRoot) || /data-ledger-page-nav/.test(oldRoot)) bad.push("console.html 根节点标记不对（应只有 data-ledger-shell）");
        if (!/hasAttribute\("data-ledger-page-nav"\)/.test(bridge)) bad.push("shell-bridge.js 没有读 data-ledger-page-nav");
        if (!/const subnav = STRIP_TAKES_NAV \? SUBCONF : null;/.test(bridge)) bad.push("shell-bridge.js 隐藏页面导航的条件不对");
        if (/querySelectorAll\(subnav\.items\)/.test(bridge)) bad.push("shell-bridge.js 切视图还在用 subnav.items（页面自己显示导航时会取不到）");
        if (!bad.length) ok("页面自己的导航：新版工作台里由页面自己显示，旧版操控台里由视图条接管");
        else fail("页面自己的导航由谁显示", bad.join("；"));
      }
      if (!themeMiss.length) ok("共用主题里有外壳样式（舞台 / 外框 / 导航轨 / 顶栏 / 内容区 / 图标按钮 / 颗粒层）");
      else fail("共用主题缺外壳样式", themeMiss.join(" "));
      if (!/is-panel|renderPanel|ledger:resize|SHELL_MODE === "panel"/.test(admin)) ok("管理页里不留「首页面板」形态");
      else fail("管理页里还有首页面板形态的残留");
    }
    // 外观设置只在用户动手改的时候写存储（V2_APPEARANCE.set），各页面 <head> 里那段只在带过来老设置时写一次。
    // 跟着别处变的时候不许往存储里写：几个标签页同时开着，会互相盖掉刚存进去的设置（2026-12-07 修过管理页的一处）。
    {
      const bad = [];
      const FILES = [...THEME_PAGES, path.join("assets", "v2-appearance.js")];
      for (const f of FILES) {
        const s = fs.readFileSync(path.join(ROOT, f), "utf8");
        const allowed = f.endsWith("v2-appearance.js") ? [/^KEY,\s*raw\)*$/, /^KEY,\s*JSON\.stringify\(next\)\)*$/] : [/^KEY,\s*raw\)*$/];
        for (const m of s.matchAll(/localStorage\.setItem\(([^;\n]*)/g)) {
          const call = m[1].trim();
          if ((/^(KEY|APPEARANCE_KEY)\b/.test(call) || /ledger\.(v2|adminV2)\.appearance/.test(call)) && !allowed.some((re) => re.test(call))) bad.push(f + " → setItem(" + call.slice(0, 44) + ")");
        }
      }
      if (bad.length) fail("外观设置只有一个写入口", bad.join("；"));
      else ok("外观设置只有一个写入口（页面不在跟随变化时往存储里写）");
    }
    // 旧后台里进入新版的入口：页头与区块导航在操控台内会被隐藏，所以入口放在正文里；新标签页打开，不在操控台的内嵌框里套娃
    r = await fetch(BASE + "/admin", { headers: { Cookie: cookie } });
    const adminBody = r.status === 200 ? await r.text() : "";
    if (r.status === 200 && /<div class="v2-entry">\s*<span>[\s\S]*?<a class="btn sm" href="\/admin-v2" target="_blank" rel="noopener"/.test(adminBody)) ok("GET /admin（正文顶部有「打开新版」入口，指向 /admin-v2，新标签页打开）");
    else fail("GET /admin 新版入口", "status " + r.status);

    for (const { route, file, engine } of routes) {
      const name = "GET " + route;
      const res = await fetch(BASE + route, { headers: { Cookie: cookie } });
      const body = await res.text();
      if (res.status !== 200) { fail(name, "status " + res.status); continue; }
      // 工作台外壳本体（/、它的旧地址 /console-v2、冻结的旧版 /console-v1）不注入桥接脚本；其余子页注入
      const isShell = route === "/" || route === "/console-v2" || route === "/console-v1";
      if (!isShell && !body.includes("/assets/shell-bridge.js")) { fail(name, "未注入 shell-bridge.js"); continue; }
      if (engine) { checkComposed(name, file, engine, body); continue; }
      const disk = fs.readFileSync(path.join(ROOT, file), "utf8");
      const stripped = isShell ? body : body.replace(BRIDGE_TAG, "");
      if (stripped !== disk) fail(name, "返回内容与 " + file + " 不一致");
      else ok(name);
    }

    // 新版收发存与其它业务页一样必须登录；导入令牌也不能浏览
    r = await fetch(BASE + "/wms-v2", { redirect: "manual" });
    if (r.status === 302) ok("GET /wms-v2（未登录时跳转登录）"); else fail("GET /wms-v2 未登录", "status " + r.status);

    // 产量统计独立板块 /prod 与旧地址兼容（/prodembed?embed=1 保留内嵌直出，独立访问 /prodembed → 302 /prod）
    r = await fetch(BASE + "/prodembed?embed=1&view=daily", { headers: { Cookie: cookie } });
    const embedBody = r.status === 200 ? await r.text() : "";
    if (r.status === 200 && embedBody.includes("html.embed-mode")) ok("GET /prodembed?embed=1（兼容内嵌的产量报表）");
    else fail("GET /prodembed?embed=1", "status " + r.status);
    r = await fetch(BASE + "/prodembed?view=machine", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/prod?view=machine") ok("GET /prodembed?view=machine（独立打开 → 302 /prod?view=machine）");
    else fail("GET /prodembed 独立跳转", "status " + r.status + " location " + r.headers.get("location"));
    // 压出产量工作台 /yywb：2026-12-12 误按备份恢复成独立板块，当天并入「产量统计 › 产量明细」只读视图，
    // 独立板块已撤（yywb.html 已删），旧地址 302 到 /prod?view=detail
    r = await fetch(BASE + "/yywb", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/prod?view=detail") ok("GET /yywb（压出产量工作台已并入产量统计 → 302 /prod?view=detail）");
    else fail("GET /yywb 旧地址跳转", "status " + r.status + " location " + (r.headers.get("location") || ""));
    if (!fs.existsSync(path.join(ROOT, "yywb.html"))) ok("yywb.html 已删除（独立板块的文件不再随版本下发）");
    else fail("yywb.html", "压出产量已并入产量统计，独立板块文件应删除");
    // 已下线的页面：旧入口页 V0.5（/classic，只是一张链接菜单）→ 当前工作台；页面文件不再随版本下发
    r = await fetch(BASE + "/classic", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/") ok("GET /classic（旧入口页已下线 → 302 /）");
      else fail("GET /classic 旧地址跳转", "status " + r.status + " location " + (r.headers.get("location") || ""));
    if (!fs.existsSync(path.join(ROOT, "launcher.html"))) ok("launcher.html 已删除（旧入口页的文件不再随版本下发）");
      else fail("launcher.html", "旧入口页已下线，文件应删除");
    // 已合并的旧页面：加班预警看板 / 工序班次KPI汇总 → 统一页「工时核对 · 加班管控」的对应页签
    for (const [oldPath, view] of [["/kaoqin-warn", "kaoqin-warn"], ["/kpi", "kpi"]]) {
      r = await fetch(BASE + oldPath, { headers: { Cookie: cookie }, redirect: "manual" });
      if (r.status === 302 && r.headers.get("location") === "/kaoqin-warn-kpi?view=" + view) ok("GET " + oldPath + "（旧地址 → 302 统一页）");
      else fail("GET " + oldPath + " 旧地址跳转", "status " + r.status + " location " + r.headers.get("location"));
    }

    const hdr = { Cookie: cookie };
    const me = await (await fetch(BASE + "/api/auth/me", { headers: hdr })).json();
    if (me.ok && me.user && me.user.role === "admin") ok("GET /api/auth/me"); else fail("GET /api/auth/me", JSON.stringify(me).slice(0, 200));
    const sys = await (await fetch(BASE + "/api/admin/system", { headers: hdr })).json();
    if (sys.ok) ok("GET /api/admin/system"); else fail("GET /api/admin/system", JSON.stringify(sys).slice(0, 200));
    const chk = await (await fetch(BASE + "/api/admin/update/check", { headers: hdr })).json();
    if (chk.ok && chk.supported === false) ok("GET /api/admin/update/check（无代码仓库 → supported=false）");
      else fail("GET /api/admin/update/check", JSON.stringify(chk).slice(0, 200));

    // 版本说明 = PR 标题：合并提交的标题是「Merge pull request #N from …」，看不出改了什么；GitHub 把 PR 标题写在合并提交的正文第一行。
    // 现造一个小仓库（一次「合并进主线」+ 一次直接提交）和两个发布目录，核对历史版本读出来的说明：
    // 合并提交 → PR 标题 + PR 号；普通提交 → 提交标题照旧。部署脚本更新日志里的那一行同样读成 PR 标题。
    {
      const repo = path.join(tmp, "repo");
      const git = (...a) => {
        const r = spawnSync("git", ["-C", repo, "-c", "user.name=ci", "-c", "user.email=ci@example.com", "-c", "commit.gpgsign=false"].concat(a), { encoding: "utf8" });
        if (r.status !== 0) throw new Error("git " + a.join(" ") + " 失败：" + String(r.stderr || "").slice(0, 200));
        return r.stdout.trim();
      };
      fs.mkdirSync(repo, { recursive: true });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "init");
      const mainBranch = git("rev-parse", "--abbrev-ref", "HEAD");   // 默认分支名各机器不同（main / master），按实际的来
      git("checkout", "-q", "-b", "feat-x");
      git("commit", "-q", "--allow-empty", "-m", "feat(ci): 功能提交（不单独出现在版本说明里）");
      git("checkout", "-q", mainBranch);
      const PR_TITLE = "测试 PR 标题：历史版本的提交说明读成这一行";
      git("merge", "--no-ff", "--no-edit", "-q", "feat-x", "-m", "Merge pull request #12 from ci/feat-x", "-m", PR_TITLE);
      const mergeSha = git("rev-parse", "HEAD");   // -q 下 commit / merge 不回显提交号，单独取
      const DIRECT_MSG = "fix(ci): 直接推主线的提交，说明照旧用提交标题";
      git("commit", "-q", "--allow-empty", "-m", DIRECT_MSG);
      const directSha = git("rev-parse", "HEAD");
      const mkRel = (name, commit, message) => {
        fs.mkdirSync(path.join(tmp, "releases", name), { recursive: true });
        fs.writeFileSync(path.join(tmp, "releases", name, "version.json"), JSON.stringify({ commit, branch: "main", message, release: name, deployedAt: new Date().toISOString() }));
      };
      mkRel("20991230_090000_" + mergeSha.slice(0, 7), mergeSha, "Merge pull request #12 from ci/feat-x");
      mkRel("20991231_090000_" + directSha.slice(0, 7), directSha, DIRECT_MSG);
      const rels = ((await (await fetch(BASE + "/api/admin/system", { headers: hdr })).json()).releases) || [];
      const rm = rels.find((x) => x.commit === mergeSha), rd = rels.find((x) => x.commit === directSha);
      const deploySh = fs.readFileSync(path.join(ROOT, "deploy", "deploy.sh"), "utf8");
      if (rm && rm.message === PR_TITLE && rm.pr === 12 && rm.label === "v2099.12.30-0900" && rd && rd.message === DIRECT_MSG && rd.pr === 0 && rels.length === 2
        && /"Merge pull request #"\*\)/.test(deploySh) && /目标提交: \$SHORT_COMMIT \| \$LOG_MSG/.test(deploySh))
        ok("版本说明 = PR 标题（历史版本：合并提交读成 PR 标题并带 PR 号，直接推主线的照旧；部署日志的目标提交一行同样读成 PR 标题）");
      else fail("版本说明 = PR 标题", JSON.stringify({ rm, rd, n: rels.length }).slice(0, 400));
    }
    // 工时核对 · 加班管控：空库时应返回 ok=false 并带提示，而不是报错
    const wh = await (await fetch(BASE + "/api/workhour/data", { headers: hdr })).json();
    if (wh && wh.ok === false && wh.error) ok("GET /api/workhour/data（空库返回 ok=false 并带提示）");
    else fail("GET /api/workhour/data", JSON.stringify(wh).slice(0, 200));

    /* ===== AI 数据导入：令牌 → 预览 → 提交 → 回读 → 撤销，以及本地命令行工具 =====
       全部写在临时库上。月份用 2099，避免和真实数据撞车。 */
    const jpost = async (p, body, headers) => (await fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, headers || hdr), body: JSON.stringify(body) })).json();
    const jget = async (p, headers) => (await fetch(BASE + p, { headers: headers || hdr })).json();
    const lsVal = async (k) => { const d = await jget("/api/ls/get?keys=" + k); return d.data && d.data[k] ? d.data[k].v : null; };
    // 范围按板块勾选（名字与左侧栏一致）：这里不给「物料收发存」
    const tk = await jpost("/api/admin/tokens", { name: "ci", scopes: ["weigh", "kaoqin", "kaoqinwarn"], expiresInDays: 0 });
    if (tk.ok && /^ldg_[A-Za-z0-9_-]{30,}$/.test(tk.token)) ok("POST /api/admin/tokens（生成导入令牌，明文只返回一次）");
    else fail("POST /api/admin/tokens", JSON.stringify(tk).slice(0, 200));
    const tok = { Authorization: "Bearer " + (tk.token || "") };
    const tokGet = async (p) => fetch(BASE + p, { headers: tok, redirect: "manual" });
    const tokPost = async (p, body) => (await fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, tok), body: JSON.stringify(body) })).json();

    const sch = await (await tokGet("/api/import/schema")).json();
    if (sch.ok && ["weigh", "wms", "xldays", "kaoqinwarn", "kaoqin", "badge"].every((k) => sch.modules[k])) ok("GET /api/import/schema（令牌可读模块与字段）");
    else fail("GET /api/import/schema", JSON.stringify(sch).slice(0, 200));
    const GROUP_NAMES = IMPORT_ORDER.map(impName).join("|");
    if ((sch.groups || []).map((g) => g.label).join("|") === GROUP_NAMES && sch.modules.xldays.group === "kaoqin" && sch.modules.kaoqin.groupLabel === impName("kaoqin") && sch.modules.badge.group === "badge")
      ok("可导入范围按左侧栏的板块划分（名称取自板块登记表；在岗天数归在「" + impName("kaoqin") + "」下；" + impName("badge") + " 自成一个板块）");
    else fail("import groups", JSON.stringify(sch.groups).slice(0, 300));
    const noScope = await jpost("/api/admin/tokens", { name: "ci-none", scopes: ["nosuch", "xldays"], expiresInDays: 0 });
    const denied = await tokPost("/api/import/wms", { dryRun: true, data: { records: [{ s: "JL-001", d: "2099-01-02", k: "stock", qty: 1 }] } });
    if (noScope.ok === false && /板块/.test(noScope.error || "") && denied.ok === false && String(denied.error || "").includes(impName("wms")))
      ok("令牌范围按板块生效（没勾选的板块 403；一个板块都不勾选不能生成）");
    else fail("import scope by group", JSON.stringify({ noScope, denied }).slice(0, 300));
    // 修改已有令牌的可导入板块：上线了新板块时给旧令牌勾上就行，不用换令牌（单独建一个令牌，不动上面那个 ci 令牌）
    const scTk = await jpost("/api/admin/tokens", { name: "ci-scope", scopes: ["wms"], expiresInDays: 0 });
    const scH = { Authorization: "Bearer " + scTk.token };
    const scPreview = async () => fetch(BASE + "/api/import/badge", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, scH), body: JSON.stringify({ dryRun: true, note: "ci", data: { tuanjie: [{ d: "2026-10-06", sh: "早班", "胎面": 0.5, "胎侧": 0, "内衬": 0, "帘布": 0, "带束": 0, "钢丝圈": 0 }] } }) });
    const scBefore = await scPreview();
    const scUpd = await jpost("/api/admin/tokens/scopes", { id: scTk.tokenInfo.id, scopes: ["wms", "badge"] });
    const scAfter = await (await scPreview()).json();
    const scSame = await jpost("/api/admin/tokens/scopes", { id: scTk.tokenInfo.id, scopes: ["badge", "wms"] });
    const scEmpty = await jpost("/api/admin/tokens/scopes", { id: scTk.tokenInfo.id, scopes: ["nosuch"] });
    const scNone = await jpost("/api/admin/tokens/scopes", { id: 999999, scopes: ["wms"] });
    const scMe = await (await fetch(BASE + "/api/auth/me", { headers: scH })).json();
    if (scBefore.status === 403 && scUpd.ok && scUpd.changed && (scUpd.added || []).join() === "badge" && scAfter.ok === true && scAfter.dryRun === true && (scAfter.changes || []).length > 0
      && scSame.ok && scSame.changed === false && scEmpty.ok === false && scNone.ok === false && ((scMe.user || {}).scopes || []).includes("badge"))
      ok("修改令牌的可导入板块（旧令牌补上新板块后同一个令牌立即可用，不用换令牌；无变化、空范围、令牌不存在）");
    else fail("token scope edit", JSON.stringify({ before: scBefore.status, scUpd, after: { ok: scAfter.ok, err: scAfter.error, n: (scAfter.changes || []).length }, scSame, scEmpty, scNone, me: scMe.user }).slice(0, 400));
    if ((await tokGet("/api/admin/system")).status === 403 && (await tokGet("/weigh")).status === 302) ok("导入令牌只能调用导入接口（管理接口 403、页面 302）");
    else fail("导入令牌权限边界", "admin=" + (await tokGet("/api/admin/system")).status + " page=" + (await tokGet("/weigh")).status);
    if ((await tokGet("/admin-v2")).status === 302) ok("导入令牌不能浏览新版管理后台页面（带令牌访问 /admin-v2 → 302 登录页）");
    else fail("导入令牌浏览 /admin-v2", "status " + (await tokGet("/admin-v2")).status);

    // 预览：不写入；应补金额与页面 sjCalc 同口径（161 架收进、68 架称重、差异总和 -599 → 18,308.96）
    const file = { dryRun: true, note: "ci", data: {
      shoujin: [{ d: "2099-01-02", sh: "夜班", jin: "161", cz: "68", dsum: "-599" }, { d: "2099-01-02", sh: "早班", jin: 200, cz: 90, avg: 8.8 }],
      huisi: [{ d: "2099-01-02", sh: "夜班", name: "J172", price: 9.95, kg: 1586 }],
      weigh: [{ d: "2099-01-02", sh: "夜班", m: "10", v: -25 }, { d: "2099-01-02", sh: "夜班", m: "10", v: -8 }],
      registry: [{ "胶名": "J172", "实重(KG)": 696, "差异(KG)": -4, "称重日期": "2099-01-01" }],
    } };
    const pv = await tokPost("/api/import/weigh", file);
    const sj = pv.ok && pv.changes.find((c) => c.coll === "shoujin" && c.label === "2099-01-02 夜班");
    if (pv.ok && pv.dryRun === true && pv.total === 6 && sj && sj.calc && sj.calc.money === 18308.96 && sj.calc.zcy === 1418.2 && (await lsVal("weigh_sys_v1")) === null)
      ok("POST /api/import/weigh dryRun（只预览不写入，应补金额与页面同口径）");
    else fail("POST /api/import/weigh dryRun", JSON.stringify(pv).slice(0, 400));
    const bad = await tokPost("/api/import/weigh", { dryRun: true, data: { shoujin: [{ d: "2099-13-40", sh: "中班", jin: "abc", cz: 68 }] } });
    if (bad.ok === false && Array.isArray(bad.errors) && bad.errors.length === 3) ok("POST /api/import/weigh 数据校验（逐行报错，未做任何修改）");
    else fail("POST /api/import/weigh 数据校验", JSON.stringify(bad).slice(0, 300));

    // 提交：带上预览时的基线；基线不符要拒绝
    const stale = await tokPost("/api/import/weigh", Object.assign({ dryRun: false, expectBase: "12345", batchKey: "ci-1" }, { data: file.data }));
    if (stale.code === "stale") ok("POST /api/import/weigh 提交（预览后数据有变化 → 409 拒绝）"); else fail("import stale check", JSON.stringify(stale).slice(0, 200));
    const c1 = await tokPost("/api/import/weigh", { dryRun: false, expectBase: pv.base, batchKey: "ci-1", note: "ci", data: file.data });
    const W = JSON.parse(await lsVal("weigh_sys_v1") || "{}");
    const nSj = (W.shoujinEntries || []).find((e) => e.d === "2099-01-02" && e.sh === "夜班");
    const nHs = (W.huisiEntries || []).find((e) => e.d === "2099-01-02");
    const nReg = (W.registryRows || [])[0];
    if (c1.ok && c1.changed === true && c1.batch && c1.batch.id >= 1 && nSj && nSj.jin === 161 && nSj.cz === 68 && nSj.dsum === -599 && nSj.avg === 8.81 && nSj.t === "shoujin" &&
        nHs && nHs.money === 15780.7 && (W.weighEntries || []).length === 2 && W.weighEntries.every((e) => e.t === "compound") && nReg && nReg["序号"] === 1 && nReg["称重日期"] === "2099/01/01")
      ok("POST /api/import/weigh 提交（按行合并进整包，行结构与页面一致）");
    else fail("POST /api/import/weigh 提交", JSON.stringify({ c1, nSj, nHs, nReg }).slice(0, 500));
    const again = await tokPost("/api/import/weigh", { dryRun: false, batchKey: "ci-1", data: file.data });
    if (again.ok && again.duplicate === true && again.batch.id === c1.batch.id) ok("同一 batchKey 重复提交（不重复写入）"); else fail("import idempotency", JSON.stringify(again).slice(0, 200));
    const rb = await tokPost("/api/import/weigh", { dryRun: true, data: { shoujin: [{ d: "2099-01-02", sh: "夜班", jin: 161, cz: 68, dsum: -599 }] } });
    if (rb.ok && rb.total === 0 && rb.summary.same === 1) ok("导入后回读（再预览 → 无变化）"); else fail("import read-back", JSON.stringify(rb).slice(0, 200));

    // 第二批只改一格；之后模拟页面把回丝那行改掉；撤销第一批时那一行保留并计为冲突
    const p2 = await tokPost("/api/import/weigh", { dryRun: true, data: { shoujin: [{ d: "2099-01-02", sh: "夜班", cz: 70 }] } });
    const c2 = await tokPost("/api/import/weigh", { dryRun: false, expectBase: p2.base, batchKey: "ci-2", data: { shoujin: [{ d: "2099-01-02", sh: "夜班", cz: 70 }] } });
    const W2 = JSON.parse(await lsVal("weigh_sys_v1"));
    const e2 = W2.shoujinEntries.find((e) => e.d === "2099-01-02" && e.sh === "夜班");
    if (p2.ok && p2.changes[0] && p2.changes[0].op === "upd" && JSON.stringify(p2.changes[0].diff.map((d) => d.f)) === JSON.stringify(["cz", "avg"]) &&
        e2.cz === 70 && e2.jin === 161 && e2.dsum === -599 && e2.avg === 8.56 && e2.id === nSj.id)
      ok("修改已有行（只改文件里写的字段，平均值跟着重算）"); else fail("import partial update", JSON.stringify({ p2: p2.changes, e2 }).slice(0, 400));
    const u2 = await tokPost("/api/import/batches/" + c2.batch.id + "/undo", {});
    if (u2.ok && u2.undone === 1 && JSON.stringify(JSON.parse(await lsVal("weigh_sys_v1")).shoujinEntries.find((e) => e.d === "2099-01-02" && e.sh === "夜班")) === JSON.stringify(nSj))
      ok("POST /api/import/batches/:id/undo（撤销第二批，整行恢复原样）"); else fail("import undo batch 2", JSON.stringify(u2).slice(0, 200));
    const W3 = JSON.parse(await lsVal("weigh_sys_v1"));
    W3.huisiEntries[0].kg = 999;                                           // 模拟页面的后续修改（页面就是整包写回的）
    await jpost("/api/ls/put", { k: "weigh_sys_v1", v: JSON.stringify(W3) });
    const u1 = await tokPost("/api/import/batches/" + c1.batch.id + "/undo", {});
    const W4 = JSON.parse(await lsVal("weigh_sys_v1"));
    if (u1.ok && u1.undone === 5 && u1.conflicts === 1 && W4.shoujinEntries.length === 0 && W4.weighEntries.length === 0 && W4.registryRows.length === 0 && W4.huisiEntries.length === 1 && W4.huisiEntries[0].kg === 999)
      ok("撤销第一批（导入后被页面改过的行保留，其余恢复）"); else fail("import undo with conflict", JSON.stringify({ u1, W4 }).slice(0, 400));
    const bl = await (await tokGet("/api/import/batches?limit=10")).json();
    if (bl.ok && bl.batches.length === 2 && bl.batches.every((b) => b.undoneAt) && bl.batches.every((b) => b.groupLabel === impName("weigh"))) ok("GET /api/import/batches（批次列表、所属板块与撤销状态）"); else fail("GET /api/import/batches", JSON.stringify(bl).slice(0, 300));

    // 其余模块：整份替换 / 月表 / 两级对象，提交后都能精确撤销
    const kw = { dates: ["2099-01-02"], detail: [["2099-01-02", "周五", "白班", "压出", "", "供料", "张三"]] };
    const kc = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: kw });
    const kwh = await jget("/api/kaoqin-warn/data");
    const ku = await tokPost("/api/import/batches/" + kc.batch.id + "/undo", {});
    if (kc.ok && kwh.ok !== false && Array.isArray(kwh.detail) && kwh.detail.length === 1 && ku.ok && (await lsVal("kaoqinwarn_data_v1")) === null)
      ok("导入出勤名单（整份替换；撤销后回到没有数据）"); else fail("import kaoqinwarn", JSON.stringify({ kc, kwh, ku }).slice(0, 300));
    const xd = await tokPost("/api/import/xldays", { dryRun: false, data: { "2099-01": { "甲组|张三": 25 } } });
    const xBefore = JSON.parse(await lsVal("kaoqin_xldays_v1") || "{}")["2099-01"];          // 先读再撤
    const xu = await tokPost("/api/import/batches/" + xd.batch.id + "/undo", {});
    if (xd.ok && xBefore && xBefore["甲组|张三"] === 25 && xu.ok && !JSON.parse(await lsVal("kaoqin_xldays_v1") || "{}")["2099-01"])
      ok("导入在岗天数（按月份 → 班组|姓名 合并；撤销后撤空）"); else fail("import xldays", JSON.stringify({ xd, xu }).slice(0, 300));
    const kq = await tokPost("/api/import/kaoqin", { dryRun: false, data: { month: "2099-01", teams: [{ grp: "ci班组", people: [{ name: "张三", banzu: "A", days: { "1": "Y1", "2": "休" } }] }] } });
    const kqd = await jget("/api/kaoqin/data?m=2099-01");
    const qu = await tokPost("/api/import/batches/" + kq.batch.id + "/undo", {});
    if (kq.ok && kqd.ok && kqd.teams.length === 1 && kqd.teams[0].people[0].days["2"] === "休" && qu.ok && (await jget("/api/kaoqin/data?m=2099-01")).teams.length === 0)
      ok("导入考勤月表（页面接口能读到；撤销后清空）"); else fail("import kaoqin", JSON.stringify({ kq, kqd, qu }).slice(0, 400));

    // 同一个班组里同名的人（A 班、B 班各一个「方晨」）：以前报「姓名重复」把整份文件拒掉，现在按「姓名(班组)」分开存；
    // 再导一次时顺序颠倒，按编号对回库里原来那个人，两个人的考勤不会调换
    const duo = (reversed) => ({ month: "2099-02", teams: [{ grp: "ci同名", people: (reversed ? [
      { name: "方晨", bh: "2", banzu: "B", days: { "1": "Y3" } }, { name: "方晨", bh: "1", banzu: "A", days: { "1": "Y1" } }] : [
      { name: "方晨", bh: "1", banzu: "A", days: { "1": "Y1" } }, { name: "方晨", bh: "2", banzu: "B", days: { "1": "Y3" } }]) }] });
    const d1 = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-duo", data: duo(false) });
    const dd = (await jget("/api/kaoqin/data?m=2099-02")).teams[0].people.map((p) => p.name + "=" + p.days["1"]).sort().join(",");
    const d2 = await tokPost("/api/import/kaoqin", { dryRun: true, data: duo(true) });
    if (d1.ok && (d1.warnings || []).join("|").includes("重名 方晨 已区分为 方晨(B)") && dd === "方晨(B)=Y3,方晨=Y1" && d2.ok && d2.total === 0)
      ok("导入考勤月表：同名的人按「姓名(班组)」区分，不再整份拒绝；顺序颠倒后按编号对回原来那个人"); else fail("import kaoqin same name", JSON.stringify({ d1, dd, d2 }).slice(0, 500));
    // 考勤代码：公认的错写归到正字（y1 / Y.3 / 全角 / 半角问号），日期形式的键也认；官方记法「休息」那一行的假别（产假 A、婚假 婚、工伤 * …）都认、不提醒；
    // 不认识的代码（Z）原样保存并提醒；乱码报错
    const kc2 = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-codes", data: { month: "2099-02", teams: [{ grp: "ci代码", people: [{ name: "甲", days: { "1": "y1", "2": "Y.3", "3": "Ａ", "2099-02-04": "休", "02-05": "ｅ", "6": "?", "7": "ｓ", "8": "婚", "9": "＊", "10": "Z" } }] }] } });
    const kd2 = (((await jget("/api/kaoqin/data?m=2099-02")).teams.find((t) => t.grp === "ci代码") || { people: [{}] }).people[0].days || {});
    const kbad = await tokPost("/api/import/kaoqin", { dryRun: true, data: { month: "2099-02", teams: [{ grp: "ci代码", people: [{ name: "乙\uFFFD", days: { "1": "Y1" } }] }] } });
    const kunk = (kc2.warnings || []).filter((w) => /系统不认识/.test(w));
    if (kc2.ok && kd2["1"] === "Y1" && kd2["2"] === "Y3" && kd2["3"] === "A" && kd2["4"] === "休" && kd2["5"] === "E" && kd2["6"] === "？" && kd2["7"] === "S" && kd2["8"] === "婚" && kd2["9"] === "*" && kd2["10"] === "Z" &&
        kunk.length === 1 && /代码\[Z\]系统不认识，已原样保存/.test(kunk[0]) && kbad.ok === false && /乱码/.test((kbad.errors || [])[0] || ""))
      ok("导入考勤月表：代码错写归正、产假 A / 婚假 婚 / 工伤 * 等假别都认（不提醒）、不认识的代码原样保存并提醒、乱码姓名报错"); else fail("import kaoqin codes", JSON.stringify({ kc2, kd2, kbad }).slice(0, 500));
    // 出勤侧的记法（用户 2026-12-07 定：都算出勤 1 天，迟到早退不进奖罚）：中班 2、加班 H、「班次-小时」1-1 / Y3-2、迟到 ø、早退 x、迟到早退 ⊕——
    // 导入不再提醒「不认识」、出勤天数各算 1 天（Excel 自带的在岗天数 = 7 和系统算的对得上）；真正不认识的（Z、把 Y 认成 H 的 H1）照样提醒。
    // 规则有三份（考勤页 CODES、服务端 KAOQIN_CODE_DAY、岗效报表 WORK），出勤代码必须一致；考勤页每个出勤代码都要归进出勤汇总的某一栏、导出要有颜色
    const NEWC = { month: "2099-03", teams: [{ grp: "ci出勤侧", people: [{ name: "丙", days: { "1": "2", "2": "H", "3": "1-1", "4": "Y3-2", "5": "ø", "6": "x", "7": "⊕", "8": "Z", "9": "H1" }, xl_days: 7 }] }] };
    const kcA = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-att", data: NEWC });
    const kd3 = (((await jget("/api/kaoqin/data?m=2099-03")).teams.find((t) => t.grp === "ci出勤侧") || { people: [{}] }).people[0].days || {});
    const wA = (kcA.warnings || []).join("|");
    const unkA = (kcA.warnings || []).filter((w) => /系统不认识/.test(w));
    const gotA = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => kd3[String(d)]).join(",");
    if (kcA.ok && gotA === "2,H,1-1,Y3-2,Ø,X,⊕,Z,H1" && unkA.length === 2 && /代码\[Z\]系统不认识/.test(unkA[0]) && /代码\[H1\]系统不认识/.test(unkA[1]) && !/Excel出勤/.test(wA))
      ok("导入考勤月表：中班 2、加班 H、班次-小时（1-1 / Y3-2）、迟到 ø、早退 x、迟到早退 ⊕ 都认（不提醒）、各算 1 天出勤；Z 和 H1 照样提醒"); else fail("import kaoqin attendance codes", JSON.stringify({ kcA, gotA, unkA }).slice(0, 500));
    // 队伍名以历史为准（用户 2026-12-08：队伍基本固定）：队伍名在更早月份的考勤里没出现过 → 提醒并列出上个月的队伍（只提醒不拦）；
    // 没有更早的月份不提醒；已有的队伍不再提醒；考勤页的清单接口带 newTeams / teamsBefore（页签上打「新队伍」）；接口文档写明了写法
    const ntW = (kcA.warnings || []).filter((w) => /队伍名在更早的考勤里没出现过/.test(w));
    const kcN = await tokPost("/api/import/kaoqin", { dryRun: true, data: { month: "2099-03", teams: [{ grp: "ci同名", people: [{ name: "方晨", banzu: "A", days: { "1": "Y1" } }] }] } });
    const rvN = await jget("/api/kaoqin/review?m=2099-03");
    const docTeam = await (await fetch(BASE + "/api-docs.md")).text();
    if (ntW.length === 1 && /^队伍名在更早的考勤里没出现过：ci出勤侧。/.test(ntW[0]) && /2099-02 的队伍是：ci同名、ci代码/.test(ntW[0]) && kcA.summary && kcA.summary.newTeams === 1 &&
        !(d1.warnings || []).some((w) => /队伍名在更早的考勤里没出现过/.test(w)) && kcN.ok && !(kcN.warnings || []).some((w) => /队伍名在更早的考勤里没出现过/.test(w)) && (kcN.summary || {}).newTeams === 0 &&
        rvN.ok && rvN.teamsBefore && rvN.teamsBefore.month === "2099-02" && JSON.stringify(rvN.newTeams) === JSON.stringify(["ci出勤侧"]) && /function newTeamTag\(/.test(fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8")) &&
        /不要把队伍、工程、班组合成一个名字/.test(docTeam))
      ok("导入考勤月表：队伍名在更早的考勤里没出现过时提醒并列出上个月的队伍（只提醒不拦）；没有更早的月份、队伍已有时不提醒；考勤页拿到新队伍名单；文档写明队伍的写法"); else fail("import kaoqin new team names", JSON.stringify({ ntW, kcA: kcA.summary, kcN: kcN.summary, kcNw: kcN.warnings, rvN }).slice(0, 600));
    // 单字的姓名不按「只差一个字」自动改名（两个不同的单字名字也只差一个字——2026-12-08 浏览器实测时抓到：甲、乙、丙都被改成了历史里的「戊」）
    const k1 = await tokPost("/api/import/kaoqin", { dryRun: true, data: { month: "2099-03", teams: [{ grp: "ci单字", people: [{ name: "戊", days: { "1": "Y1" } }] }] } });
    if (k1.ok && !(k1.warnings || []).some((w) => /姓名自动校准|写法只差一个字/.test(w))) ok("导入考勤月表：单字的姓名不按「只差一个字」自动改名（以前「戊」会被改成历史里的「甲」）"); else fail("import kaoqin one-char name", JSON.stringify(k1.warnings).slice(0, 300));
    const pageSrc = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8"), srvSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8"), gxSrc = fs.readFileSync(path.join(ROOT, "sys", "半制品岗效报表.html"), "utf8");
    const between = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); return i < 0 || j < 0 ? "" : s.slice(i, j); };
    let tblErr = "";
    let pageCODES = {}, pageCOUNT = {}, srvDAY = {}, gxWORK = {};
    try {
      const pageTbl = new Function(between(pageSrc, "const CODES = {", "const NIGHT = new Set") + "\nreturn { CODES, COUNT };")();   // 页面的代码表 +「班次-小时」生成 + 归栏
      pageCODES = pageTbl.CODES; pageCOUNT = pageTbl.COUNT;
      srvDAY = new Function("return " + (/const KAOQIN_CODE_DAY = (\{[^\n]*\});/.exec(srvSrc) || [])[1])();
      const otRe = eval((/const KAOQIN_OT_RE = (\/[^\n]*\/);/.exec(srvSrc) || [])[1]);
      const otAll = ["1", "2", "3", "Y1", "Y2", "Y3"].flatMap((s) => [1, 2, 3].map((n) => s + "-" + n));
      srvDAY = Object.assign({}, srvDAY, Object.fromEntries(otAll.filter((c) => otRe.test(c)).map((c) => [c, 1])));
      gxWORK = new Function("const WORK = " + (/const WORK=(\{[^\n]*\});/.exec(gxSrc) || [])[1] + "; " + (/for\(const s of \[[^\n]*WORK\[s\+'-'\+n\]=1;/.exec(gxSrc) || [])[0] + "return WORK;")();
    } catch (e) { tblErr = String(e && e.message || e); }
    const attOf = (o) => Object.keys(o).filter((c) => o[c] === 1 || (o[c] && o[c].day === 1)).sort();
    const pa = attOf(pageCODES), sa = attOf(srvDAY), ga = attOf(gxWORK);
    const need = ["2", "H", "Ø", "X", "⊕", "1-1", "Y3-2"];
    // 考勤页默认月份 = 当前月份（用户 2026-12-08）：页面里不再写死某个月，打开时按日历算（真实浏览器里的核对在 cdp-codes.js）
    if (!/id="mon"[^>]*value="\d{4}-\d{2}"/.test(pageSrc) && /let DATA = null, MON = curMonth\(\), NDAY = ndaysOf\(MON\)/.test(pageSrc) && /document\.getElementById\("mon"\)\.value = MON;/.test(pageSrc) && !/MON = "\d{4}-\d{2}"/.test(pageSrc))
      ok("考勤页默认月份跟着当前月份走（页面里没有写死的月份）"); else fail("kaoqin default month", "");
    const colsOk = pa.every((c) => ["w12", "n12", "m12", "h8", "h4", "ot8", "late"].includes(pageCOUNT[c]));
    if (!tblErr && pa.length >= 30 && need.every((c) => pa.includes(c)) && JSON.stringify(pa) === JSON.stringify(sa) && JSON.stringify(sa) === JSON.stringify(ga) && colsOk &&
        pageSrc.includes('"⊕":"E1BEE7"') && pageSrc.includes("for (const c of OT_CODES) EXP_COLORS[c]"))
      ok("考勤代码表：考勤页、服务端、岗效报表三处的出勤代码一致（" + pa.length + " 个），考勤页每个出勤代码都归进出勤汇总的某一栏、导出都有颜色"); else fail("kaoqin code tables", JSON.stringify({ tblErr, pa, sa, ga, colsOk }).slice(0, 600));
    const docAtt = await (await fetch(BASE + "/api-docs.md")).text();
    if (/班次-小时/.test(docAtt) && /ø/.test(docAtt) && /迟到早退/.test(docAtt) && /各算 1 天出勤/.test(docAtt)) ok("接口文档 7.1：代码表和出勤 / 休息天数的说明带上了出勤侧的记法"); else fail("api-docs attendance codes", docAtt.length);
    // 在岗天数：名单里有同名的人时用列表写法带上班组，服务端按考勤统计里的名字认人；两条指向同一个人要报错；对象写法里写错的名字给提醒
    const xl1 = await tokPost("/api/import/xldays", { dryRun: true, data: { "2099-02": [{ grp: "ci同名", name: "方晨", banzu: "B", days: 20 }, { grp: "ci同名", name: "方晨", days: 21 }] } });
    const xl2 = await tokPost("/api/import/xldays", { dryRun: true, data: { "2099-02": [{ grp: "ci同名", name: "方晨", days: 1 }, { grp: "ci同名", name: "方晨", days: 2 }] } });
    const xl3 = await tokPost("/api/import/xldays", { dryRun: true, data: { "2099-02": { "ci同名|方晨": 9, "ci同名|方dd": 9 } } });
    const xlGot = Object.fromEntries((xl1.changes || []).map((c) => [c.label, c.diff[0].to]));
    if (xl1.ok && xl1.summary.add === 2 && xlGot["2099-02 ci同名|方晨(B)"] === 20 && xlGot["2099-02 ci同名|方晨"] === 21 &&
        xl2.ok === false && /同一个人/.test((xl2.errors || [])[0] || "") && xl3.ok && xl3.warnings.length === 1 && /ci同名\|方dd/.test(xl3.warnings[0]))
      ok("导入在岗天数：列表写法认得出同名的人；对象写法里找不到的人给提醒"); else fail("import xldays same name", JSON.stringify({ xl1, xl2, xl3 }).slice(0, 500));
    for (const b of [d1.batch, kc2.batch, kcA.batch]) if (b && b.id) await tokPost("/api/import/batches/" + b.id + "/undo", {});

    // 半制品报废与脱节：按「日期 + 班次 + 机台」合并进页面的填报表；云端还没有这份数据时用页面内置的机台模板建第一份；
    // 填报记录的实际脱节按小时导入、写入时 ×60（0.65 → 39 分）；班组报的脱节小时数换算成分写到各机台和组长行；产量同步到产量报表，撤销时一起恢复
    const BD = "2026-10-05";
    const bdNoScope = await tokPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: BD, sh: "早班", m: "B201", s: 1 }] } });
    const bdTk = await jpost("/api/admin/tokens", { name: "ci-badge", scopes: ["badge"], expiresInDays: 0 });
    const bdTok = { Authorization: "Bearer " + bdTk.token, "Content-Type": "application/json" };
    const bdPost = async (p, body) => (await fetch(BASE + p, { method: "POST", headers: bdTok, body: JSON.stringify(body) })).json();
    const bdFile = { recs: [{ d: BD, sh: "白班", m: "帘布C202", o: "张三", q: 11360, s: 12 }, { d: BD, sh: "夜班", m: "B201", q: 100, tj: 0.65 }, { d: BD, sh: "夜班", m: "压出组长", o: "李四", tj: 1.99 }],
      tuanjie: [{ d: BD, sh: "早班", "胎面": 0.5, "胎侧": 0, "内衬": 1.99, "帘布": 0.36, "带束": 0.44, "钢丝圈": 0.15 }] };
    const bdPv = await bdPost("/api/import/badge", { dryRun: true, data: bdFile });
    const bd = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge", note: "ci", data: bdFile });
    const B1 = JSON.parse((await lsVal("badge_v3")) || "null"), P1 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const r1 = B1 ? B1.recs : {};
    const bdBad = await bdPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: BD, sh: "早班", m: "C101", o: "张三?" }, { d: BD, sh: "早班", m: "包布机全机台", s: 45, q: 100 }] } });
    const bu = await bdPost("/api/import/batches/" + ((bd.batch || {}).id) + "/undo", {});
    const B2 = JSON.parse((await lsVal("badge_v3")) || "null"), P2 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const bdLeadRow = B1 ? B1.tpl.findIndex((t) => t.sh === "夜" && t.rt === "组长" && t.pt === "压出") : -1;
    if (bdNoScope.ok === false && bdPv.ok && bdPv.dryRun && bd.ok && bd.changed && bd.summary.add === 24 && bd.summary.upd === 1
      && (await lsVal("badge_v3")) !== null && B1 && B1.tpl.length > 100 && B1.month
      && JSON.stringify(r1[BD + "|19"]) === JSON.stringify({ o: "张三", q: 11360, s: 12, d: 21.6 }) && r1[BD + "|0"].d === 30 && r1[BD + "|10"].d === 149.4
      && r1[BD + "|49"].d === 9 && r1[BD + "|52"].d === 206.4 && r1[BD + "|53"].q === 100 && r1[BD + "|53"].d === 39
      && JSON.stringify(r1[BD + "|" + bdLeadRow]) === JSON.stringify({ o: "李四", d: 119.4 })
      && P1.recs.length === 2 && P1.recs.every((x) => x.note === "badge") && P1.recs.some((x) => x.m === "C202" && x.sh === "白班" && x.p === "张三" && x.q === 11360))
      ok("导入半制品填报记录（按机台合并；实际脱节按小时导入自动 ×60 换成分；班组报脱节写到机台和组长行；产量同步到产量报表；没有勾选这个板块的令牌被拒）");
    else fail("import badge", JSON.stringify({ bdNoScope, bdPv: bdPv && bdPv.errors, bd: bd && { ok: bd.ok, summary: bd.summary, errors: bd.errors }, r19: r1[BD + "|19"], r10: r1[BD + "|10"], prod: P1 && P1.recs.length }).slice(0, 600));
    if (bdBad.ok === false && /合计数/.test((bdBad.errors || []).join("|")) && /只能填实际报废/.test((bdBad.errors || []).join("|")) && /没看清/.test((bdBad.errors || []).join("|")))
      ok("导入半制品：合计行里夹带了产量、带问号的姓名都被拦下并说明原因"); else fail("import badge validation", JSON.stringify(bdBad).slice(0, 300));
    if (bu.ok && bu.conflicts === 0 && Object.keys(B2.recs).length === 0 && P2.recs.length === 0)
      ok("撤销半制品批次（填报记录和产量报表同步的行一起恢复）"); else fail("import badge undo", JSON.stringify({ bu, recs: Object.keys(B2.recs).length, prod: P2.recs.length }).slice(0, 300));

    // 半制品导入自动补人员：按「日期 + 班次」从每日出勤名单补上空着的操作工 / 副手 / 组长（只填空格）。
    // 对应规则只在服务端有一份（kqRosterPlan），页面「从出勤名单调取」走 /api/workhour/roster-plan，用的也是它
    {
    const RD = "2026-10-06";
    const kw2 = { dates: [RD], detail: [
      [RD, "周二", "白班", "压出", "B201胎面", "主手", "王主手"], [RD, "周二", "白班", "压出", "B201", "供料", "赵供料"], [RD, "周二", "白班", "压出", "403", "卷取", "钱卷取"],
      [RD, "周二", "白班", "压出", "", "组长", "孙组长"], [RD, "周二", "白班", "帘布", "203", "主手", "李主手"], [RD, "周二", "白班", "钢丝圈", "包布301", "学徒", "周学徒"],
      [RD, "周二", "白班", "带束", "C402", "主手", "吴多余"],
    ] };
    const kc2 = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: kw2 });
    const rp = await (await fetch(BASE + "/api/workhour/roster-plan?date=" + RD + "&shift=" + encodeURIComponent("早"), { headers: hdr })).json();
    const rpRow = (mid) => ((rp.plan || {}).rows || []).find((x) => x.label === mid);
    const rpLead = ((rp.plan || {}).rows || []).find((x) => x.kind === "leader");
    if (rp.ok && (rp.plan.rows || []).length === 5 && rpRow("B201") && rpRow("B201").o === "王主手" && rpRow("B201").a.join() === "赵供料" && rpRow("B201").raws.join() === "B201"
      && rpRow("B403") && rpRow("B403").o === "" && rpRow("B403").a.join() === "钱卷取" && rpRow("C203") && rpRow("C203").o === "李主手" && rpRow("BH1") && rpRow("BH1").a.join() === "周学徒"
      && rpLead && rpLead.o === "孙组长" && rpLead.label === "组长 · 压出" && (rp.plan.unmatchedMids || []).join() === "C402" && rp.plan.nPeople === 7)
      ok("GET /api/workhour/roster-plan（出勤名单 → 填报人员方案：主手 / 副手 / 组长、机台号归一化、对不上的列出来）");
    else fail("workhour roster-plan", JSON.stringify(rp).slice(0, 500));
    const B0 = JSON.parse((await lsVal("badge_v3")) || "null");
    const iB201 = B0 ? B0.tpl.findIndex((t) => t.sh === "早" && t.rt === "机台" && t.mid === "B201") : -1;
    const iB403 = B0 ? B0.tpl.findIndex((t) => t.sh === "早" && t.rt === "机台" && t.mid === "B403") : -1;
    const iBH1 = B0 ? B0.tpl.findIndex((t) => t.sh === "早" && t.rt === "机台" && t.mid === "BH1") : -1;       // 出勤名单里的「包布301」归一化成 BH1（云端模板还是旧写法「包布1#」时也对得上，见本地 roster-equiv 测试）
    const iLead = B0 ? B0.tpl.findIndex((t) => t.sh === "早" && t.rt === "组长" && t.pt === "压出") : -1;
    const iC203 = B0 ? B0.tpl.findIndex((t) => t.sh === "早" && t.rt === "机台" && t.mid === "C203") : -1;
    const nameDiffs = (r) => (r.changes || []).flatMap((c) => (c.diff || []).filter((x) => ["o", "a1", "a2", "a3"].includes(x.f)).map((x) => [c.label, x.f, x.to, c.coll]));
    const tj2 = { d: RD, sh: "早班", "胎面": 0.5, "胎侧": 0, "内衬": 1.99, "帘布": 0.36, "带束": 0.44, "钢丝圈": 0 };
    const rpv = await bdPost("/api/import/badge", { dryRun: true, data: { tuanjie: [tj2] } });
    const nd = nameDiffs(rpv);
    if (rpv.ok && !(rpv.errors || []).length && nd.length === 6 && nd.some((x) => x[0].endsWith("B201") && x[1] === "o" && x[2] === "王主手" && x[3] === "tuanjie")
      && nd.some((x) => x[0].endsWith("B201") && x[1] === "a1" && x[2] === "赵供料") && nd.some((x) => x[0].endsWith("B403") && x[1] === "a1" && x[2] === "钱卷取")
      && nd.some((x) => x[0].endsWith("压出组长") && x[1] === "o" && x[2] === "孙组长") && nd.some((x) => x[0].endsWith("C203") && x[1] === "o" && x[2] === "李主手")
      && nd.some((x) => x[0].endsWith("BH1") && x[1] === "a1" && x[2] === "周学徒" && x[3] === "roster") && (rpv.warnings || []).some((w) => /人员：已从出勤名单补上 6 处/.test(w)))
      ok("导入半制品数据时自动从出勤名单补人员（只填空格；同一行既写脱节又补姓名的在预览里并成一条）");
    else fail("import badge roster", JSON.stringify({ err: rpv.errors, warn: rpv.warnings, nd }).slice(0, 600));
    const rOff = await bdPost("/api/import/badge", { dryRun: true, fillRoster: false, data: { tuanjie: [tj2] } });
    const rOnlyNight = await bdPost("/api/import/badge", { dryRun: true, data: { roster: [{ d: RD, sh: "夜班" }] } });
    const rOnlyMiss = await bdPost("/api/import/badge", { dryRun: true, data: { roster: [{ d: "2026-10-05", sh: "早班" }] } });
    const rNumMiss = await bdPost("/api/import/badge", { dryRun: true, data: { tuanjie: [{ d: "2026-10-05", sh: "早班", "胎面": 0.1, "胎侧": 0, "内衬": 0, "帘布": 0, "带束": 0, "钢丝圈": 0 }] } });
    if (rOff.ok && nameDiffs(rOff).length === 0 && !(rOff.warnings || []).some((w) => /出勤名单|人员/.test(w)) && rOnlyNight.ok && (rOnlyNight.changes || []).length === 0
      && rOnlyMiss.ok === false && /出勤名单里没有这一天的数据/.test((rOnlyMiss.errors || []).join("|")) && rNumMiss.ok && rNumMiss.changes.length > 0 && nameDiffs(rNumMiss).length === 0 && (rNumMiss.warnings || []).some((w) => /没有补上/.test(w)))
      ok("补人员的边界（fillRoster:false 不补也不提醒；名单里没有的班次没有可补；「补人员」点名名单里没有的日期算校验不通过，只导数字则照常导入并提醒）");
    else fail("import badge roster boundaries", JSON.stringify({ off: rOff.warnings, night: { ok: rOnlyNight.ok, n: (rOnlyNight.changes || []).length }, miss: rOnlyMiss.errors, num: { ok: rNumMiss.ok, warn: rNumMiss.warnings } }).slice(0, 500));
    const rc = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-roster", note: "ci", data: { tuanjie: [tj2] } });
    const B3 = JSON.parse((await lsVal("badge_v3")) || "null"), P3 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const r3 = B3.recs;
    const ru = await bdPost("/api/import/batches/" + ((rc.batch || {}).id) + "/undo", {});
    const B4 = JSON.parse((await lsVal("badge_v3")) || "null"), P4 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const ku2 = await tokPost("/api/import/batches/" + ((kc2.batch || {}).id) + "/undo", {});
    if (rc.ok && rc.changed && iB201 >= 0 && r3[RD + "|" + iB201] && r3[RD + "|" + iB201].o === "王主手" && r3[RD + "|" + iB201].a1 === "赵供料" && r3[RD + "|" + iB201].d === 30 && r3[RD + "|" + iB403].a1 === "钱卷取" && r3[RD + "|" + iBH1] && r3[RD + "|" + iBH1].a1 === "周学徒"
      && r3[RD + "|" + iLead].o === "孙组长" && r3[RD + "|" + iC203].o === "李主手" && (P3.leads || {})[RD + "|白班|压出"] === "孙组长" && !(RD + "|白班|帘布" in (P3.leads || {}))
      && ru.ok && ru.conflicts === 0 && Object.keys(B4.recs).length === 0 && P4.recs.length === 0 && JSON.stringify(P4.leads || {}) === "{}" && ku2.ok)
      ok("写入后姓名落在对应行、组长进产量报表的组长表；撤销时随批次一起撤掉");
    else fail("import badge roster commit", JSON.stringify({ rc: { ok: rc.ok, sum: rc.summary }, b201: r3[RD + "|" + iB201], bh1: r3[RD + "|" + iBH1], lead: r3[RD + "|" + iLead], leads: P3 && P3.leads, ru, recs4: Object.keys(B4.recs).length, prod4: P4.recs.length, ku2 }).slice(0, 600));
    }

    // 报废页打开时自动补人员（POST /api/badge/roster-fill）：某天某班的出勤名单已经到了、台账里姓名还空着的，服务端按出勤名单补上
    // （只填空格，数字不动）。规则与 AI 导入的「补人员」数据集是同一份（kqRosterPlan + bdRosterSet）；记成一个批次可整批撤销；没有可补的什么都不留。
    // 按真实顺序走一遍：数字先导进来（那时还没有名单）→ 名单到了 → 有人打开页面
    {
    const RD = "2026-10-08", RD2 = "2026-10-09";
    const tj3 = (d) => ({ d, sh: "早班", "胎面": 0.5, "胎侧": 0, "内衬": 1.99, "帘布": 0.36, "带束": 0.44, "钢丝圈": 0 });
    const nums = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-autofill-nums", data: { tuanjie: [tj3(RD), tj3(RD2)] } });
    const f0 = await jpost("/api/badge/roster-fill", {});
    const kw3 = { dates: [RD], detail: [
      [RD, "周四", "白班", "压出", "B201胎面", "主手", "王主手"], [RD, "周四", "白班", "压出", "B201", "供料", "赵供料"], [RD, "周四", "白班", "压出", "403", "卷取", "钱卷取"],
      [RD, "周四", "白班", "压出", "", "组长", "孙组长"], [RD, "周四", "白班", "帘布", "203", "主手", "李主手"], [RD, "周四", "白班", "钢丝圈", "包布301", "学徒", "周学徒"],
    ] };
    const kc3 = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: kw3 });
    const B5 = JSON.parse(await lsVal("badge_v3"));
    const rowOf = (d, sh, pred) => { const i = B5.tpl.findIndex((t) => t.sh === sh && pred(t)); return i < 0 ? null : d + "|" + i; };
    const k201 = rowOf(RD, "早", (t) => t.rt === "机台" && t.mid === "B201"), k403 = rowOf(RD, "早", (t) => t.rt === "机台" && t.mid === "B403"), kbh1 = rowOf(RD, "早", (t) => t.rt === "机台" && t.mid === "BH1");
    const klead = rowOf(RD, "早", (t) => t.rt === "组长" && t.pt === "压出"), k203 = rowOf(RD, "早", (t) => t.rt === "机台" && t.mid === "C203"), k201b = rowOf(RD2, "早", (t) => t.rt === "机台" && t.mid === "B201");
    const NM = ["o", "a1", "a2", "a3"];
    const sorted = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));           // 键按字母序，记录里字段的先后不影响比较
    const nonNames = (recs) => sorted(Object.fromEntries(Object.keys(recs).sort().map((k) => [k, Object.fromEntries(Object.entries(recs[k]).filter(([f]) => !NM.includes(f)))]).filter((e) => Object.keys(e[1]).length)));   // 只补了姓名的新行不算数字
    const bl = async () => (await jget("/api/import/batches?module=badge&limit=100")).batches || [];
    const bl1 = await bl();
    const f1 = await jpost("/api/badge/roster-fill", {});
    const B6 = JSON.parse(await lsVal("badge_v3")), P6 = JSON.parse(await lsVal("prod_stat_v1")), r6 = B6.recs;
    const f2 = await jpost("/api/badge/roster-fill", {});
    const bl2 = await bl();
    const au2 = await jget("/api/admin/audit?limit=200");
    const bt = bl2.find((b) => b.id === f1.batch);
    const afTokUndo = await bdPost("/api/import/batches/" + f1.batch + "/undo", {});   // 这是打开页面的人（账号）的批次，导入令牌不能撤
    const afUndo = await jpost("/api/import/batches/" + f1.batch + "/undo", {});
    const B7 = JSON.parse(await lsVal("badge_v3")), P7 = JSON.parse(await lsVal("prod_stat_v1")), r7 = B7.recs;
    const numUndo = await bdPost("/api/import/batches/" + ((nums.batch || {}).id) + "/undo", {});
    const ku3 = await tokPost("/api/import/batches/" + ((kc3.batch || {}).id) + "/undo", {});
    const empty = (v) => v === undefined || v === null || v === "";
    const namesKept = Object.keys(B5.recs).every((k) => NM.every((f) => empty(B5.recs[k][f]) || B5.recs[k][f] === r6[k][f]));
    const undoAudit = (au2.logs || []).filter((l) => l.action === "import_commit" && /报废页打开时自动补人员/.test(l.detail || "")).length;
    if (nums.ok && f0.ok && f0.n === 0 && !(f0.shifts || []).length && !bl1.some((b) => b.note === "报废页打开时自动补人员")
      && kc3.ok && f1.ok && f1.n === 6 && JSON.stringify(f1.shifts) === JSON.stringify([{ d: RD, sh: "早", cells: 6 }]) && Number.isInteger(f1.batch)
      && r6[k201].o === "王主手" && r6[k201].a1 === "赵供料" && r6[k403].o !== "钱卷取" && empty(r6[k403].o) && r6[k403].a1 === "钱卷取"
      && r6[kbh1] && r6[kbh1].a1 === "周学徒" && empty(r6[kbh1].o) && r6[klead].o === "孙组长" && r6[k203].o === "李主手" && empty(r6[k201b].o)
      && namesKept && nonNames(B5.recs) === nonNames(r6) && (P6.leads || {})[RD + "|白班|压出"] === "孙组长"
      && bt && bt.note === "报废页打开时自动补人员" && bt.by === USER && !bt.undoneAt && bt.module === "badge" && undoAudit === 1
      && f2.ok && f2.n === 0 && !f2.batch && bl2.length === bl1.length + 1)
      ok("POST /api/badge/roster-fill（打开报废页时自动补人员：名单没到不补、不留批次；名单到了补 6 处空格、数字不动、名单里没有的日期不补；记成批次 + 审计；再调一次 0 处、不留新批次）");
    else fail("badge roster-fill", JSON.stringify({ nums: nums.ok, f0, kc: kc3.ok, f1, f2, b201: r6[k201], b403: r6[k403], bh1: r6[kbh1], lead: r6[klead], c203: r6[k203], b201b: r6[k201b], namesKept, numsSame: nonNames(B5.recs) === nonNames(r6), bt, undoAudit, n: [bl1.length, bl2.length] }).slice(0, 800));
    if (afUndo.ok && afUndo.conflicts === 0 && afTokUndo.ok === false && empty(r7[k201].o) && empty(r7[k201].a1) && empty(r7[k403].a1) && r7[kbh1] === undefined && empty(r7[klead].o) && empty(r7[k203].o)
      && nonNames(r7) === nonNames(B5.recs) && !((RD + "|白班|压出") in (P7.leads || {})) && numUndo.ok && ku3.ok)
      ok("撤销「自动补人员」批次（管理员账号）：补上的姓名撤掉、只补了姓名的新行删掉、数字与产量报表的组长表一起恢复；导入令牌撤不了别人的批次");
    else fail("badge roster-fill undo", JSON.stringify({ afUndo, afTokUndo, b201: r7[k201], b403: r7[k403], bh1: r7[kbh1], lead: r7[klead], numsSame: nonNames(r7) === nonNames(B5.recs), numUndo: numUndo.ok, ku3: ku3.ok }).slice(0, 600));
    }

    // 半制品台账的姓名以考勤统计的名单为准（规则只在服务端一份，见 server.js 的 nmParse）：保存（/api/ls/put）、AI 导入、
    // 页面打开（/api/badge/fix-names）都会把认得出的错写法改成名单里的；两人一格的、对不上的原样留着。
    // /api/badge/name-map 只读，页面用它把两人一格拆成两个人各记一份
    {
    const NMM = "2026-10", NMD = "2026-10-07";
    const person = (name, banzu) => ({ name, banzu, days: { "1": "Y1" } });
    const kqNm = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-names", data: { month: NMM, teams: [
      { grp: "ci甲班", people: ["刘兴朝", "严学中", "陈小宾", "彭凯", "梁聚平", "何北峰", "张苗霞", "马宇涛", "王强", "王洋", "李伟"].map((n) => person(n, "A")) },
      { grp: "ci乙班", people: [person("方晨", "B")] }, { grp: "ci丙班", people: [person("方晨", "C")] }] } });
    const nmq = await jpost("/api/badge/name-map", { month: NMM, names: ["刘兴朝", "何刘兴朝", "王严学中", "晨小宾陈小宾", "陈小宾陈小宾", "彭凯.", "梁聚平-", "何北 峰", ".张苗霞", "，马宇涛",
      "刘兴朝/李伟", "李伟王强", "赵王强", "王小刘兴朝", "张三", "方晨", "张苗霞", "梁聚坪", "王祥"] });
    const N = nmq.map || {};
    const st = (s) => (N[s] || {}).status, pn = (s) => ((N[s] || {}).persons || []).join(","), fx = (s) => (N[s] || {}).fix;
    const nmAll = await jpost("/api/badge/name-map", { names: ["刘兴朝"] });
    const nmBig = await jpost("/api/badge/name-map", { names: new Array(5001).fill("x") });
    const nmTok = await fetch(BASE + "/api/badge/name-map", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, bdTok), body: JSON.stringify({ names: ["彭凯."] }) });
    if (nmq.ok && nmq.month === NMM && st("刘兴朝") === "ok" && fx("刘兴朝") === null
      && [["何刘兴朝", "partial", "刘兴朝", "刘兴朝"], ["王严学中", "partial", "严学中", "严学中"], ["晨小宾陈小宾", "partial", "陈小宾", "陈小宾"], ["陈小宾陈小宾", "dirty", "陈小宾", "陈小宾"],
        ["彭凯.", "dirty", "彭凯", "彭凯"], ["梁聚平-", "dirty", "梁聚平", "梁聚平"], ["何北 峰", "ok", "何北峰", "何北峰"], [".张苗霞", "dirty", "张苗霞", "张苗霞"], ["，马宇涛", "dirty", "马宇涛", "马宇涛"],
        ["刘兴朝/李伟", "compound", "刘兴朝,李伟", null], ["李伟王强", "compound", "李伟,王强", null], ["赵王强", "partial", "王强", null], ["王小刘兴朝", "partial", "刘兴朝", null],
        ["梁聚坪", "near", "梁聚平", "梁聚平"], ["王祥", "near", "", null],
        ["张三", "unknown", "", null], ["方晨", "ambiguous", "", null]].every(([s, a, b, c]) => st(s) === a && pn(s) === b && fx(s) === c)
      && nmAll.ok && nmAll.month === "" && ((nmAll.map || {}).刘兴朝 || {}).status === "ok"
      && nmBig.ok === false && /5000/.test(nmBig.error || "") && nmTok.status === 403)
      ok("POST /api/badge/name-map（姓名格 → 考勤名单里的人：多了符号 / 空格、多打一个字、同一个名字打错一遍或写了两遍的给出应改成的名单姓名；只差一个字且候选唯一的错别字也自动改（梁聚坪 → 梁聚平），候选不止一个的（王祥：王强 / 王洋 都像）仍列疑似不改；两人一格给出两个人；对不上的、同名的、两头都对不上的不改；只读、导入令牌调不了）");
    else fail("badge name-map", JSON.stringify({ nmq: { ok: nmq.ok, err: nmq.error, month: nmq.month }, got: Object.fromEntries(Object.keys(N).map((s) => [s, [st(s), pn(s), fx(s)]])), nmAll: nmAll.ok, nmBig: nmBig.error, nmTok: nmTok.status }).slice(0, 900));

    // 保存：/api/ls/put 存 badge_v3 时顺手改正，响应里的 nameFixes 列出改了哪些写法；两人一格、对不上的原样保存；已经是干净的不带这个字段
    const D0 = JSON.parse(await lsVal("badge_v3"));
    const rowOf = (doc, sh, mid) => doc.tpl.findIndex((t) => t.sh === sh && t.rt === "机台" && t.mid === mid);
    const iA = rowOf(D0, "早", "B201"), iB = rowOf(D0, "早", "B301"), iC = rowOf(D0, "早", "B401");
    const KA = NMD + "|" + iA, KB = NMD + "|" + iB, KC = NMD + "|" + iC;
    const put1 = await jpost("/api/ls/put", { k: "badge_v3", v: JSON.stringify(Object.assign({}, D0, { recs: Object.assign({}, D0.recs, { [KA]: { o: "何刘兴朝", a1: "彭凯.", s: 12, d: 30 }, [KB]: { o: "刘兴朝/李伟", a1: "张三", q: 100 } }) })) });
    const D1 = JSON.parse(await lsVal("badge_v3"));
    const put2 = await jpost("/api/ls/put", { k: "badge_v3", v: JSON.stringify(D1) });
    if (put1.ok && !put1.nameFixError && JSON.stringify(put1.nameFixes) === JSON.stringify({ "何刘兴朝": "刘兴朝", "彭凯.": "彭凯" })
      && JSON.stringify(D1.recs[KA]) === JSON.stringify({ o: "刘兴朝", a1: "彭凯", s: 12, d: 30 }) && JSON.stringify(D1.recs[KB]) === JSON.stringify({ o: "刘兴朝/李伟", a1: "张三", q: 100 })
      && put2.ok && put2.nameFixes == null)
      ok("POST /api/ls/put 存半制品台账时姓名按考勤名单改正（响应带 nameFixes；两人一格和对不上的原样保存；干净的不带这个字段）");
    else fail("badge ls/put name fix", JSON.stringify({ put1, a: D1.recs[KA], b: D1.recs[KB], put2 }).slice(0, 500));

    // 页面打开时的纠正：把一份带错写法的台账直接写进临时库（绕开保存接口的顺手改正），再调 /api/badge/fix-names；重复调用没有副作用
    const { DatabaseSync } = require("node:sqlite");
    const rawDb = new DatabaseSync(path.join(tmp, "ledger_ci.db"));
    try { rawDb.exec("PRAGMA busy_timeout=5000"); } catch (e) {}
    rawDb.prepare("INSERT INTO ls_store (key, value, updated_at) VALUES ('badge_v3', ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at")
      .run(JSON.stringify(Object.assign({}, D1, { recs: Object.assign({}, D1.recs, { [KA]: { o: "何刘兴朝", a1: "彭凯.", a2: "梁聚坪", s: 12, d: 30 }, [KB]: { o: "王严学中", a1: "梁聚平-", s: 2 }, [KC]: { o: "王小虎", s: 3 } }) })), Date.now() - 1000);
    rawDb.close();
    const fx1 = await jpost("/api/badge/fix-names", {});
    const fx2 = await jpost("/api/badge/fix-names", {});
    const D2 = JSON.parse(await lsVal("badge_v3"));
    const au = await jget("/api/admin/audit?limit=30");
    // 对照表：报表「姓名对照表」里指定的写法（保存到 gangxiao_alias_v1）也由同一条规则改到台账里
    const alPut = await jpost("/api/ls/put", { k: "gangxiao_alias_v1", v: JSON.stringify({ "王小虎": "王强" }) });
    const fx3 = await jpost("/api/badge/fix-names", {});
    const D2b = JSON.parse(await lsVal("badge_v3"));
    await jpost("/api/ls/put", { k: "gangxiao_alias_v1", v: "{}" });
    const wantFx = { "何刘兴朝": "刘兴朝", "彭凯.": "彭凯", "梁聚坪": "梁聚平", "王严学中": "严学中", "梁聚平-": "梁聚平" };
    if (fx1.ok && fx1.n === 5 && JSON.stringify(fx1.fixes) === JSON.stringify(wantFx) && fx2.ok && fx2.n === 0
      && JSON.stringify(D2.recs[KA]) === JSON.stringify({ o: "刘兴朝", a1: "彭凯", a2: "梁聚平", s: 12, d: 30 }) && JSON.stringify(D2.recs[KB]) === JSON.stringify({ o: "严学中", a1: "梁聚平", s: 2 })
      && JSON.stringify(D2.recs[KC]) === JSON.stringify({ o: "王小虎", s: 3 }) && D2.tpl.length === D1.tpl.length && JSON.stringify(D2.params) === JSON.stringify(D1.params)
      && au.logs.some((l) => l.action === "badge_name_fix" && /王严学中→严学中/.test(l.detail || ""))
      && alPut.ok && fx3.ok && fx3.n === 1 && JSON.stringify(fx3.fixes) === JSON.stringify({ "王小虎": "王强" }) && JSON.stringify(D2b.recs[KC]) === JSON.stringify({ o: "王强", s: 3 }))
      ok("POST /api/badge/fix-names（页面打开时把云端台账里的错写法按考勤名单改正：5 格，含只差一个字的错别字「梁聚坪」；对不上的不动；再调一次 0 格；记审计；对照表里指定过的写法也改）");
    else fail("badge fix-names", JSON.stringify({ fx1: fx1 && { ok: fx1.ok, n: fx1.n, fixes: fx1.fixes, error: fx1.error }, fx2, a: D2.recs[KA], b: D2.recs[KB], c: D2.recs[KC], fx3, c2: D2b.recs[KC], audit: (au.logs || []).filter((l) => l.action === "badge_name_fix").length }).slice(0, 700));

    // AI 导入：填错的姓名按名单改正，预览的提醒里逐条列出；两人一格、对不上的原样导入
    const iN1 = rowOf(D2, "夜", "B201"), iN2 = rowOf(D2, "夜", "B301");
    const nmFile = { recs: [{ d: NMD, sh: "夜班", m: "B201", o: "何刘兴朝", a1: "彭凯.", s: 1 }, { d: NMD, sh: "夜班", m: "B301", o: "刘兴朝/李伟", a1: "张三", s: 2 }] };
    const impPv = await bdPost("/api/import/badge", { dryRun: true, data: nmFile });
    const got = (r, mid) => (r.changes || []).filter((c) => c.label === "10月7日 夜班 " + mid).flatMap((c) => (c.diff || []).filter((x) => ["o", "a1", "a2", "a3", "s"].includes(x.f)).map((x) => x.f + "=" + x.to)).sort().join(",");
    const impC = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-names", note: "ci", data: nmFile });
    const D3 = JSON.parse(await lsVal("badge_v3"));
    const impU = await bdPost("/api/import/batches/" + ((impC.batch || {}).id) + "/undo", {});
    const D4 = JSON.parse(await lsVal("badge_v3"));
    const sameRecs = Object.keys(D2b.recs).sort().every((k) => JSON.stringify(D4.recs[k]) === JSON.stringify(D2b.recs[k])) && Object.keys(D2b.recs).length === Object.keys(D4.recs).length;
    const restore = await jpost("/api/ls/put", { k: "badge_v3", v: JSON.stringify(D0) });
    const kqUndo = await tokPost("/api/import/batches/" + ((kqNm.batch || {}).id) + "/undo", {});
    if (impPv.ok && !(impPv.errors || []).length && got(impPv, "B201") === "a1=彭凯,o=刘兴朝,s=1" && got(impPv, "B301") === "a1=张三,o=刘兴朝/李伟,s=2"
      && (impPv.warnings || []).some((w) => /操作工姓名「何刘兴朝」已按考勤名单改成「刘兴朝」/.test(w)) && (impPv.warnings || []).some((w) => /副手1姓名「彭凯.」已按考勤名单改成「彭凯」/.test(w))
      && impC.ok && JSON.stringify(D3.recs[NMD + "|" + iN1]) === JSON.stringify({ o: "刘兴朝", a1: "彭凯", s: 1 }) && JSON.stringify(D3.recs[NMD + "|" + iN2]) === JSON.stringify({ o: "刘兴朝/李伟", a1: "张三", s: 2 })
      && impU.ok && impU.conflicts === 0 && sameRecs && restore.ok && kqUndo.ok && (await jget("/api/kaoqin/data?m=" + NMM)).teams.length === 0)
      ok("导入半制品：填错的姓名按考勤名单改正并在提醒里逐条列出（两人一格、对不上的原样导入）；撤销后恢复");
    else fail("import badge name fix", JSON.stringify({ pv: { ok: impPv.ok, err: impPv.errors, warn: impPv.warnings, g1: got(impPv, "B201"), g2: got(impPv, "B301") }, c: impC && { ok: impC.ok, err: impC.errors }, n1: D3.recs[NMD + "|" + iN1], n2: D3.recs[NMD + "|" + iN2], impU, sameRecs, restore, kqUndo }).slice(0, 900));
    }

    // 半制品：几台机一起称的合计数（包布机全机台 / 三复合全机台）由系统平均分到各机台。
    // 三复合 = 这一班的全部 4 台；包布 = 开动的机台（这一班有产量 → 只看产量；产量没到 → 出勤名单 / 已有姓名；都没有 → 按全部并提醒）；
    // 替换而不是相加：同一份重复导入不累加，产量到了再导一次按产量重分；同一班既报单机又报合计、同一组报两行合计的都拦下；撤销一起恢复
    {
    const B0 = JSON.parse((await lsVal("badge_v3")) || "null");
    const ix = (sh, mid) => B0.tpl.findIndex((t) => t.sh === sh && t.rt === "机台" && t.mid === mid);
    const BH = ["BH1", "BH2", "BH3", "BH4", "BH5", "BH6", "BH7"].map((m) => ix("早", m)), SF = ["D201", "D202", "D203", "D204"].map((m) => ix("早", m));
    const vals = (recs, date, idxs) => idxs.map((i) => (i >= 0 && recs[date + "|" + i] ? recs[date + "|" + i].s : undefined));
    const LD = "2026-10-07", LR = "2026-10-08", LQ = "2026-10-09";
    const lumpFile = { recs: [{ d: LD, sh: "早班", m: "包布机全机台", s: 21 }, { d: LD, sh: "早班", m: "三复合全机台", s: 10 }] };
    const lp = await bdPost("/api/import/badge", { dryRun: true, data: lumpFile });
    const lc = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-lump", note: "ci", data: lumpFile });
    const BL = JSON.parse((await lsVal("badge_v3")) || "null"), PL = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const lp2 = await bdPost("/api/import/badge", { dryRun: true, data: lumpFile });
    const lp3 = await bdPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: LD, sh: "早班", m: "包布机台", s: 24.5 }] } });
    if (lp.ok && lp.changes.length === 11 && lp.summary.add === 11 && (lp.warnings || []).some((x) => /已平均分到全部 7 台/.test(x) && /没能判断哪些机台开着/.test(x)) && (lp.warnings || []).some((x) => /已平均分到全部 4 台/.test(x))
      && lc.ok && lc.changed && BH.every((i) => BL.recs[LD + "|" + i].s === 3) && SF.every((i) => BL.recs[LD + "|" + i].s === 2.5)
      && lp2.ok && lp2.changes.length === 0 && lp3.ok && lp3.changes.length === 7 && lp3.changes.every((c) => c.diff.length === 1 && c.diff[0].f === "s" && c.diff[0].to === 3.5))
      ok("合计数平均分到各机台（包布按全部 7 台、三复合按全部 4 台，判断不出哪些机台开着时提醒；同一份重复导入没有变化，合计数改了按新数重分）");
    else fail("import badge lump", JSON.stringify({ lp: lp && { ok: lp.ok, n: (lp.changes || []).length, warn: lp.warnings, err: lp.errors }, lc: lc && { ok: lc.ok, err: lc.errors }, bh: vals(BL.recs, LD, BH), sf: vals(BL.recs, LD, SF), lp2: lp2 && { ok: lp2.ok, n: (lp2.changes || []).length }, lp3: lp3 && { ok: lp3.ok, n: (lp3.changes || []).length, err: lp3.errors } }).slice(0, 700));
    const kw3 = { dates: [LR], detail: [
      ["包布302", "乙2"], ["包布303", "乙3"], ["包布304", "乙4"], ["包布305", "乙5"], ["包布306", "乙6"], ["包布307", "乙7"],
    ].map(([m, n]) => [LR, "周三", "白班", "钢丝圈", m, "主手", n]).concat([[LR, "周三", "白班", "压出", "B201", "主手", "乙主"]]) };
    const kc3 = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: kw3 });
    const LRf = { recs: [{ d: LR, sh: "早班", m: "包布机台", s: 21 }, { d: LR, sh: "早班", m: "B201", q: 100 }, { d: LR, sh: "早班", m: "B201", tj: 0.5 }] };
    const rp3 = await bdPost("/api/import/badge", { dryRun: true, data: LRf });
    const lc3 = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-lump-roster", note: "ci", data: LRf });
    const BR = JSON.parse((await lsVal("badge_v3")) || "null");
    const iB201 = ix("早", "B201");
    if (rp3.ok && (rp3.warnings || []).some((x) => /已平均分到开动的 6 台/.test(x) && !/没能判断/.test(x)) && rp3.changes.filter((c) => /BH[2-7]$/.test(c.label)).every((c) => c.diff.some((d) => d.f === "s" && d.to === 3.5) && c.diff.some((d) => d.f === "o"))
      && lc3.ok && lc3.changed && BR.recs[LR + "|" + BH[0]] === undefined && BH.slice(1).every((i, j) => BR.recs[LR + "|" + i].s === 3.5 && BR.recs[LR + "|" + i].o === "乙" + (j + 2))
      && BR.recs[LR + "|" + iB201] && BR.recs[LR + "|" + iB201].q === 100 && BR.recs[LR + "|" + iB201].d === 30 && BR.recs[LR + "|" + iB201].o === "乙主")
      ok("包布的合计数只分给出勤名单里有主手的机台（BH2～BH7 各 3.5，没开的 BH1 不分），姓名同时补上；同一台机分成两行写的并成一行");
    else fail("import badge lump roster", JSON.stringify({ rp3: rp3 && { ok: rp3.ok, warn: rp3.warnings, err: rp3.errors, ch: (rp3.changes || []).map((c) => c.label + ":" + c.diff.map((d) => d.f + "=" + d.to).join(",")) }, lc3: lc3 && { ok: lc3.ok, err: lc3.errors }, bh: vals(BR.recs, LR, BH), b201: BR.recs[LR + "|" + iB201] }).slice(0, 700));
    const lqp = await bdPost("/api/import/badge", { dryRun: true, fillRoster: false, data: { recs: [{ d: LQ, sh: "早班", m: "BH1", q: 500 }, { d: LQ, sh: "早班", m: "BH3", q: 600 }, { d: LQ, sh: "早班", m: "包布全机台", s: 14 }] } });
    const lq = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-lump-q", note: "ci", fillRoster: false, data: { recs: [{ d: LQ, sh: "早班", m: "BH1", q: 500 }, { d: LQ, sh: "早班", m: "BH3", q: 600 }, { d: LQ, sh: "早班", m: "包布全机台", s: 14 }] } });
    const BQ = JSON.parse((await lsVal("badge_v3")) || "null");
    const lBad = await bdPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: "2026-10-10", sh: "早班", m: "BH3", s: 5 }, { d: "2026-10-10", sh: "早班", m: "包布机全机台", s: 21 }] } });
    const lDup = await bdPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: "2026-10-10", sh: "早班", m: "全钢机台", s: 4 }, { d: "2026-10-10", sh: "早班", m: "三复合机台", s: 8 }] } });
    const lNoS = await bdPost("/api/import/badge", { dryRun: true, data: { recs: [{ d: "2026-10-10", sh: "早班", m: "包布机台" }] } });
    if (lqp.ok && lqp.changes.length === 2 && (lqp.warnings || []).some((x) => /已平均分到开动的 2 台/.test(x)) && lq.ok && lq.changed && lq.summary.add === 2 && BQ.recs[LQ + "|" + BH[0]].q === 500 && BQ.recs[LQ + "|" + BH[0]].s === 7 && BQ.recs[LQ + "|" + BH[2]].s === 7 && BH.filter((i) => i !== BH[0] && i !== BH[2]).every((i) => BQ.recs[LQ + "|" + i] === undefined)
      && lBad.ok === false && /既按单机报了实际报废/.test((lBad.errors || []).join("|")) && lDup.ok === false && /同一班同一组的合计数/.test((lDup.errors || []).join("|")) && lNoS.ok === false && /实际报废 s 要填合计数/.test((lNoS.errors || []).join("|")))
      ok("没有出勤名单时，这一班有产量的算开动（BH1、BH3 各 7，一行里产量和分到的报废并成一条）；同一班既报单机又报合计、同一组报两行合计、合计行不填数都被拦下");
    else fail("import badge lump running/limits", JSON.stringify({ lqp: lqp && { ok: lqp.ok, n: (lqp.changes || []).length, warn: lqp.warnings, err: lqp.errors }, lq: lq && { ok: lq.ok, sum: lq.summary, err: lq.errors }, bh: vals(BQ.recs, LQ, BH), lBad: lBad.errors, lDup: lDup.errors, lNoS: lNoS.errors }).slice(0, 600));
    // 产量到了以后把同样的合计数再导一次：按产量重新分，之前分给没开的机台上的报废数清掉（只剩报废数的整行去掉，有姓名的只去掉报废数）
    const rs1 = { recs: [{ d: LD, sh: "早班", m: "包布机全机台", s: 21 }].concat(["BH2", "BH3", "BH4", "BH5", "BH6", "BH7"].map((m) => ({ d: LD, sh: "早班", m, q: 1000 }))) };
    const rs1p = await bdPost("/api/import/badge", { dryRun: true, data: rs1 });
    const rs1c = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-lump-resplit", note: "ci", data: rs1 });
    const BA = JSON.parse((await lsVal("badge_v3")) || "null");
    const rs2 = { recs: [{ d: LR, sh: "早班", m: "包布机全机台", s: 21 }].concat(["BH2", "BH3", "BH4"].map((m) => ({ d: LR, sh: "早班", m, q: 1000 }))) };
    const rs2p = await bdPost("/api/import/badge", { dryRun: true, data: rs2 });
    const rs2c = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-lump-resplit2", note: "ci", data: rs2 });
    const BB = JSON.parse((await lsVal("badge_v3")) || "null");
    if (rs1p.ok && rs1p.changes.length === 7 && (rs1p.warnings || []).some((x) => /已平均分到开动的 6 台/.test(x) && /按这一班的产量判断/.test(x) && /BH1 3 kg/.test(x) && /已清掉/.test(x))
      && rs1c.ok && BA.recs[LD + "|" + BH[0]] === undefined && BH.slice(1).every((i) => BA.recs[LD + "|" + i].s === 3.5 && BA.recs[LD + "|" + i].q === 1000)
      && rs2p.ok && rs2p.changes.length === 6 && (rs2p.warnings || []).some((x) => /已平均分到开动的 3 台/.test(x) && /BH5 3\.5 kg、BH6 3\.5 kg、BH7 3\.5 kg/.test(x))
      && rs2c.ok && [1, 2, 3].every((j) => BB.recs[LR + "|" + BH[j]].s === 7 && BB.recs[LR + "|" + BH[j]].q === 1000) && [4, 5, 6].every((j) => BB.recs[LR + "|" + BH[j]] && BB.recs[LR + "|" + BH[j]].s === null && BB.recs[LR + "|" + BH[j]].o === "乙" + (j + 1)))
      ok("产量到了以后把同样的合计数再导一次：按产量重新分（按全部分过一次的 7 台 × 3 → 6 台 × 3.5；按名单分过一次的 6 台 × 3.5 → 3 台 × 7），没开的机台上原来的报废数清掉，姓名不动");
    else fail("import badge lump resplit", JSON.stringify({ rs1p: rs1p && { ok: rs1p.ok, n: (rs1p.changes || []).length, warn: rs1p.warnings, err: rs1p.errors }, rs1c: rs1c && { ok: rs1c.ok, err: rs1c.errors }, ld: vals(BA.recs, LD, BH), rs2p: rs2p && { ok: rs2p.ok, n: (rs2p.changes || []).length, warn: rs2p.warnings, err: rs2p.errors }, rs2c: rs2c && { ok: rs2c.ok, err: rs2c.errors }, lr: [1, 2, 3, 4, 5, 6].map((j) => JSON.stringify(BB.recs[LR + "|" + BH[j]])) }).slice(0, 900));
    // 产量同步一次移除多行（操作工改了名 → 原来的产量行对不上）后撤销：几行回到原来的位置，不跟后面的行交错；没变的行也不挪位置
    const LX = "2026-10-11";
    const x1 = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-prod-order-1", note: "ci", fillRoster: false, data: { recs: ["BH1", "BH2", "BH3"].map((m) => ({ d: LX, sh: "早班", m, q: 10 })) } });
    const x1b = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-prod-order-1b", note: "ci", fillRoster: false, data: { recs: [{ d: LX, sh: "早班", m: "B201", q: 10 }] } });   // 排在后面的行
    const PX1 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const x2 = await bdPost("/api/import/badge", { dryRun: false, batchKey: "ci-badge-prod-order-2", note: "ci", fillRoster: false, data: { recs: ["BH1", "BH2", "BH3"].map((m, j) => ({ d: LX, sh: "早班", m, o: "丙" + (j + 1) })) } });
    const PX2 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const ux2 = await bdPost("/api/import/batches/" + ((x2.batch || {}).id) + "/undo", {});
    const PX3 = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const ux1b = await bdPost("/api/import/batches/" + ((x1b.batch || {}).id) + "/undo", {});
    const ux1 = await bdPost("/api/import/batches/" + ((x1.batch || {}).id) + "/undo", {});
    const idsOf = (P) => P.recs.map((r) => r.id);
    if (x1.ok && x1b.ok && x2.ok && PX2.recs.length === PX1.recs.length && idsOf(PX2).slice(0, -4).join() === idsOf(PX1).slice(0, -4).join() && idsOf(PX1).slice(-4).join() === "bd20261011白班BH1,bd20261011白班BH2,bd20261011白班BH3,bd20261011白班B201"
      && ux2.ok && ux2.conflicts === 0 && idsOf(PX3).join() === idsOf(PX1).join() && ux1b.ok && ux1.ok)
      ok("产量同步一次移除多行后撤销：几行回到原来的位置，不跟后面的行交错；没变的产量行不挪位置");
    else fail("import badge prod order", JSON.stringify({ x1: x1 && { ok: x1.ok, err: x1.errors }, x1b: x1b && { ok: x1b.ok, err: x1b.errors }, x2: x2 && { ok: x2.ok, err: x2.errors }, n: [PX1.recs.length, PX2.recs.length], same: idsOf(PX3).join() === idsOf(PX1).join(), ux2, ux1, ids: [idsOf(PX1), idsOf(PX2), idsOf(PX3)] }).slice(0, 1200));
    const undos = [];
    for (const b of [rs2c, rs1c, lq, lc3, lc]) undos.push(await bdPost("/api/import/batches/" + ((b.batch || {}).id) + "/undo", {}));
    const BZ = JSON.parse((await lsVal("badge_v3")) || "null"), PZ = JSON.parse((await lsVal("prod_stat_v1")) || "null");
    const ku3 = await tokPost("/api/import/batches/" + ((kc3.batch || {}).id) + "/undo", {});
    if (undos.every((u) => u.ok && u.conflicts === 0) && Object.keys(BZ.recs).length === 0 && PZ.recs.length === 0 && JSON.stringify(PZ.leads || {}) === "{}" && ku3.ok)
      ok("撤销合计分摊的批次（分到各机台的数、补的姓名、同步的产量行一起恢复；同一台机分成两行写再补姓名的也干净撤销）");
    else fail("import badge lump undo", JSON.stringify({ undos, recs: Object.keys(BZ.recs).length, prod: PZ.recs.length, leads: PZ.leads, ku3 }).slice(0, 500));
    }

    // 镜像表归属：物料收发存推送不再清掉原料称重的胶料收进 / 回丝 / 称重明细
    await jpost("/api/ls/put", { k: "weigh_sys_v1", v: JSON.stringify({ records: [{ id: "a1", m: "compound", s: "JL-001", d: "2099-01-01", k: "plan", qty: 1 }], shoujinEntries: [{ id: "s1", t: "shoujin", d: "2099-01-01", sh: "早班", jin: 1, cz: 1 }], huisiEntries: [{ id: "h1", d: "2099-01-01", sh: "早班", name: "A", price: 1, kg: 1 }] }) });
    await jpost("/api/ls/put", { k: "wms_inout_v3", v: JSON.stringify({ records: [{ id: "b1", m: "compound", s: "JL-002", d: "2099-01-01", k: "plan", qty: 2 }] }) });
    const mr = async (t) => (await jget("/api/rows?table=" + t)).rows || [];
    if ((await mr("shoujin_entries")).length === 1 && (await mr("huisi_entries")).length === 1 && (await mr("weigh_records")).map((r) => r.id).join() === "b1")
      ok("镜像表按归属更新（收发存推送不再清掉收进 / 回丝；流水表跟物料收发存）"); else fail("mirror ownership", JSON.stringify({ sj: await mr("shoujin_entries"), hs: await mr("huisi_entries"), rec: await mr("weigh_records") }).slice(0, 300));

    // 本地命令行工具：预览 → 缺 --yes 不写 → 写入 → 重复提交 → 批次 → 撤销
    const cli = (args2) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "tools", "ledger-import.js"), ...args2], { encoding: "utf8", env: Object.assign({}, process.env, { LEDGER_URL: BASE, LEDGER_TOKEN: tk.token, LEDGER_CONFIG: path.join(tmp, "no-config.json") }) });
      return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
    };
    const cliFile = path.join(tmp, "ci-import.json");
    // 文件里带一条追加型的称重明细：第二次提交时预览仍会显示「新增」，要靠 batchKey 挡住重复写入
    fs.writeFileSync(cliFile, JSON.stringify({ module: "weigh", note: "ci cli", data: {
      shoujin: [{ d: "2099-01-02", sh: "夜班", jin: 161, cz: 68, dsum: -599 }],
      weigh: [{ d: "2099-01-02", sh: "夜班", m: "10", v: -25 }],
    } }));
    const cliBlob = async () => { const w = JSON.parse(await lsVal("weigh_sys_v1")); return { sj: (w.shoujinEntries || []).length, we: (w.weighEntries || []).length }; };
    let c = cli(["preview", cliFile]);
    if (c.code === 0 && /应补 18,308\.96 元/.test(c.out) && /只预览，未写入/.test(c.out)) ok("tools/ledger-import.js preview"); else fail("tools/ledger-import.js preview", "exit " + c.code + " " + c.out.slice(0, 300));
    // 结尾提醒：还没读过文档 → 提示运行 guide；工具就是线上这一份 → 不提示重新下载
    if (/还没有读过接口文档.*guide/.test(c.out) && !/不是同一份/.test(c.out)) ok("命令结尾提醒（没读过文档时提示 guide；工具与线上一致时不提示）"); else fail("cli notes", c.out.slice(-300));
    c = cli(["commit", cliFile]);
    if (c.code === 3 && /未写入/.test(c.out) && (await cliBlob()).sj === 1 && (await cliBlob()).we === 0) ok("tools/ledger-import.js commit（没有 --yes 只预览）"); else fail("tools/ledger-import.js commit guard", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["commit", cliFile, "--yes"]);
    const cliBid = Number((/已写入 · 批次 #(\d+)/.exec(c.out) || [])[1]);
    if (c.code === 0 && cliBid > 0 && (await cliBlob()).sj === 2 && (await cliBlob()).we === 1) ok("tools/ledger-import.js commit --yes"); else fail("tools/ledger-import.js commit --yes", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["commit", cliFile, "--yes"]);
    if (c.code === 0 && /之前已经提交过/.test(c.out) && (await cliBlob()).we === 1) ok("tools/ledger-import.js（同一文件重复提交不重复写入）"); else fail("tools/ledger-import.js duplicate", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["batches"]);
    if (c.code === 0 && new RegExp("#" + cliBid + "\\b").test(c.out)) ok("tools/ledger-import.js batches"); else fail("tools/ledger-import.js batches", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["undo", String(cliBid), "--yes"]);
    if (c.code === 0 && /已撤销/.test(c.out) && (await cliBlob()).sj === 1 && (await cliBlob()).we === 0) ok("tools/ledger-import.js undo"); else fail("tools/ledger-import.js undo", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["schema", "nosuch"]);
    if (c.code === 2) ok("tools/ledger-import.js 用法错误退出码 2"); else fail("tools/ledger-import.js usage exit", "exit " + c.code);
    c = cli(["whoami"]);
    if (c.code === 0 && c.out.includes("可导入板块：" + ["weigh", "kaoqin", "kaoqinwarn"].map(impName).join(" / ")) && /接口文档 .*\/api-docs/.test(c.out)) ok("tools/ledger-import.js whoami（显示板块名与接口文档地址）");
    else fail("tools/ledger-import.js whoami", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["schema", "xldays"]);
    if (c.code === 0 && c.out.includes("板块「" + impName("kaoqin") + "」 · 模块 xldays · 考勤在岗天数") && /\/api-docs/.test(c.out)) ok("tools/ledger-import.js schema（标明所属板块与接口文档地址）");
    else fail("tools/ledger-import.js schema", "exit " + c.code + " " + c.out.slice(0, 300));

    // AI 助手的接入流程：setup（保存令牌、给出下一步）→ guide（打印纯文本版文档，记下读的是哪个线上版本）→ 之后不再提醒
    const cfgFile = path.join(tmp, "no-config.json");
    const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgFile, "utf8")); } catch (e) { return {}; } };
    c = cli(["setup", "--url", BASE, "--token", tk.token]);
    if (c.code === 0 && /已保存到/.test(c.out) && /下一步/.test(c.out) && /guide/.test(c.out) && readCfg().url === BASE && readCfg().token === tk.token)
      ok("tools/ledger-import.js setup（保存令牌，并提示下一步读文档）"); else fail("tools/ledger-import.js setup", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["guide"]);
    if (c.code === 0 && /# 车间台账工作台 · AI 数据导入接口文档/.test(c.out) && /### 3\.3 AI 助手的固定工作方式/.test(c.out) && readCfg().docVersion)
      ok("tools/ledger-import.js guide（打印纯文本版文档，记下读过的线上版本）"); else fail("tools/ledger-import.js guide", "exit " + c.code + " " + c.out.slice(0, 300));
    c = cli(["preview", cliFile]);
    if (c.code === 0 && !/还没有读过接口文档/.test(c.out) && !/更新过/.test(c.out) && !/不是同一份/.test(c.out)) ok("读过文档后不再提醒（工具与线上是同一份）");
    else fail("cli notes after guide", c.out.slice(-300));
    // 手里的工具文件被改过（或过期）→ 提示重新下载
    const toolCopy = path.join(tmp, "ledger-import-old.js");
    fs.writeFileSync(toolCopy, toolDisk + "\n// 这是一份被改过的副本\n");
    const oldRun = spawnSync(process.execPath, [toolCopy, "schema", "xldays"], { encoding: "utf8", env: Object.assign({}, process.env, { LEDGER_URL: BASE, LEDGER_TOKEN: tk.token, LEDGER_CONFIG: cfgFile }) });
    const oldOut = (oldRun.stdout || "") + (oldRun.stderr || "");
    if (oldRun.status === 0 && /不是同一份.*请重新下载/.test(oldOut) && oldOut.includes(BASE + "/api-docs/ledger-import.js")) ok("工具文件与线上不一致时提示重新下载");
    else fail("cli tool mismatch", "exit " + oldRun.status + " " + oldOut.slice(-300));

    // 权限边界：录入员不能撤销批次；只读账号不能导入；吊销后令牌立刻失效
    await jpost("/api/admin/users", { username: "ci_editor", display_name: "ci", role: "editor", password: "ci-editor-pass" });
    await jpost("/api/admin/users", { username: "ci_viewer", display_name: "ci", role: "viewer", password: "ci-viewer-pass" });
    const loginAs = async (u, p) => { const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: p }) }); return { Cookie: (r.headers.get("set-cookie") || "").split(";")[0] }; };
    const edH = await loginAs("ci_editor", "ci-editor-pass"), vwH = await loginAs("ci_viewer", "ci-viewer-pass");
    const edUndo = await jpost("/api/import/batches/" + c1.batch.id + "/undo", {}, edH);
    const vwPost = await fetch(BASE + "/api/import/weigh", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: "{}" });
    const vwFix = await fetch(BASE + "/api/badge/fix-names", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: "{}" });
    const vwFill = await fetch(BASE + "/api/badge/roster-fill", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: "{}" });
    if (edUndo.ok === false && vwPost.status === 403 && vwFix.status === 403 && vwFill.status === 403) ok("权限边界（录入员不能撤销批次；只读账号不能导入，也不能触发台账姓名改正和自动补人员）"); else fail("import permissions", JSON.stringify(edUndo).slice(0, 200) + " viewer=" + vwPost.status + " fix=" + vwFix.status + " fill=" + vwFill.status);
    // 每日出勤名单：机台按「机台名称对照」认写法、姓名按考勤统计的名单校准、新员工自动录入考勤统计
    // （规则只在服务端一份：normKqMachineBase / kqCalOne / kqEnrollRun）。月份用 2098，避开上面的数据
    {
    const EM = "2098-11", D1 = "2098-11-03", D2 = "2098-11-04", WD = ["周一", "周二"];
    const person = (name, banzu, gongcheng, gangwei) => ({ name, banzu, gongcheng, gangwei, days: { "1": "Y1" } });
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-enroll-kq", data: { month: EM, teams: [
      { grp: "甲队", people: [person("刘晟全", "A", "压出", "胎面卷取"), person("陈小宾", "A", "压出", "主手"), person("陈小丽", "B", "钢丝圈", "主手"), person("王刚", "A", "压出", "卷取"), person("王杰", "A", "压出", "内衬供料"), person("汪白明", "B", "带束", "副手"), person("周庆", "B", "钢丝圈", "主手"), person("普有为", "B", "帘裁", "主手"), person("赵铁柱", "B", "带束", "主手")] },
      { grp: "乙队", people: [person("王豹", "B", "压出", "卷取"), person("方晨", "B", "带束", "主手"), person("钱多多", "B", "钢丝圈", "主手")] },
    ] } });
    const row = (d, i, proc, m, role, name) => [d, WD[i], "白班", proc, m, role, name];
    const kwE = { dates: [D1, D2], detail: [
      row(D1, 0, "压出", "胎面201", "主手", "晟全"), row(D1, 0, "压出", "B201胎面", "主手", "周庆"), row(D1, 0, "压出", "B201", "供料", "王杰"), row(D1, 0, "压出", "b201", "卷曲", "王钢"),
      row(D1, 0, "压出", "403内衬", "供料", "陈小斌"), row(D1, 0, "压出", "B202", "主手", "号压出"), row(D1, 0, "压出", "", "主手", "主手张"), row(D1, 0, "压出", "", "主手", "离职张"),
      row(D1, 0, "压出", "B203", "主手", "事假刘"), row(D1, 0, "压出", "B203", "主手", "周庆旷"),   // 状态词夹在字里：不是姓名；「周庆旷」不能读成 周庆 本人出勤
      row(D1, 0, "钢丝圈", "21O机台", "主手", "陈小斌"), row(D1, 0, "钢丝圈", "立贴211", "主手", "钱多多"), row(D1, 0, "钢丝圈", "三复合201", "主手", "汪百明"),
      row(D1, 0, "钢丝圈", "D215", "主手", "方晨"), row(D1, 0, "钢丝圈", "包布1#", "学徒", "熊建华"),
      row(D1, 0, "带束", "C104", "分条工", "敖广辉"), row(D1, 0, "带束", "C104", "主手", "赵铁柱"), row(D1, 0, "带束", "c104", "副手", "方晨"),
      row(D1, 0, "帘布", "小冠带501", "主手", "普有为"), row(D1, 0, "帘布", "203", "卷取", "敷皮陈"), row(D1, 0, "帘布", "帘布C203", "卷取", "乜晓梅"),
      row(D2, 1, "钢丝圈", "包布2#", "主手", "熊建华"), row(D2, 1, "钢丝圈", "301", "辅助", "陈小丽"), row(D2, 1, "带束", "C104", "分条工", "敖广辉"),
      row(D2, 1, "帘布", "帘布C203", "主手", "普有为"), row(D2, 1, "帘布", "203", "卷取", "乜晓梅"),
    ] };
    const kcE = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: kwE });
    const kqE = await jget("/api/kaoqin/data?m=" + EM);
    const inTeam = (d, g, n) => ((d.teams || []).find((t) => t.grp === g) || { people: [] }).people.find((p) => p.name === n);
    const xiong = inTeam(kqE, "新员", "熊建华"), ao = inTeam(kqE, "新员", "敖广辉"), nie = inTeam(kqE, "甲队", "乜晓梅");
    const wE = (kcE.warnings || []).join("|");
    if (kcE.ok && kcE.changed && kcE.enroll && kcE.enroll.on.slice().sort().join() === "乜晓梅,敖广辉,熊建华" && !kcE.enroll.wait.length && !kcE.enroll.back.length
      && /新员工已自动录入考勤统计/.test(wE) && xiong && ao && xiong.gongcheng === "钢丝圈" && xiong.gangwei === "培训生" && ao.gongcheng === "钢裁" && ao.gangwei === "分条工"
      && nie && nie.banzu === "B" && nie.gangwei === "卷取" && (kqE.auto || []).map((x) => x.name).sort().join() === "乜晓梅,敖广辉,熊建华"
      && !kqE.teams.some((t) => t.people.some((p) => p.name === "敷皮陈")) && !kqE.pending.length)
      ok("每日出勤名单导入后：考勤统计里没有的新员工出现满两天自动录入考勤统计（工程、岗位取自出勤名单：带束 → 钢裁、学徒 → 培训生；同机台同事队伍一致的跟着记，认不出的记「新员」）；只出现一天的不录入");
    else fail("kq enroll on import", JSON.stringify({ kc: kcE && { ok: kcE.ok, changed: kcE.changed, err: kcE.errors, warn: kcE.warnings, enroll: kcE.enroll }, kqOk: kqE.ok, auto: kqE.auto, pending: kqE.pending, teams: (kqE.teams || []).map((t) => t.grp + ":" + t.people.map((p) => p.name + "/" + p.banzu).join("/")), xiong, ao, nie }).slice(0, 900));
    let whE = await jget("/api/workhour/data");
    const iss = (t) => whE.issues.filter((i) => i.t === t);
    const fix = (raw) => iss("namefix").find((i) => i.n === raw);
    const on = (d, m, role) => whE.records.find((r) => r.d === d && r.m === m && r.r === role);
    const b201 = whE.records.filter((r) => r.d === D1 && r.m === "B201").map((r) => r.r + ":" + r.n + (r.raw !== r.n ? "(" + r.raw + ")" : "")).sort().join(" ");
    const nv = (d, m, role) => { const r = on(d, m, role); return r ? r.n : "∅"; };
    const namesGot = [nv(D1, "D210", "主手"), nv(D1, "D211", "主手"), nv(D1, "D201", "主手"), nv(D1, "B403", "供料"), nv(D1, "C501", "主手"), nv(D2, "C203", "主手"), nv(D1, "BH1", "学徒"), nv(D2, "BH1", "辅助")].join("|");
    if (whE.ok && fix("晟全") && fix("晟全").n2 === "刘晟全" && fix("陈小斌") && fix("陈小斌").n2 === "陈小宾" && fix("陈小斌").c === 2 && fix("汪百明") && fix("汪百明").n2 === "汪白明"
      && iss("namesus").some((i) => i.n === "王钢" && i.near.includes("王刚") && i.near.includes("王豹") && !i.near.includes("王杰"))
      && iss("badname").map((i) => i.n).sort().join() === "主手张,事假刘,号压出,周庆旷,离职张" && !whE.people.some((p) => ["号压出", "主手张", "离职张", "事假刘", "周庆旷"].includes(p.name))
      && !whE.records.some((r) => r.raw === "事假刘" || r.raw === "周庆旷") && whE.records.filter((r) => r.n === "周庆").length === 1
      && namesGot === "陈小丽|钱多多|汪白明|陈小宾|普有为|普有为|熊建华|陈小丽"
      && b201 === "主手:刘晟全(晟全) 主手:周庆 供料:王杰 卷曲:王钢" && iss("munknown").map((i) => i.p + i.m).sort().join() === "钢丝圈D215"
      && iss("mconflict").some((i) => i.d === D1 && i.p === "压出" && i.list.some((x) => x.m === "B201" && x.ns.sort().join() === "刘晟全,周庆" && x.sib.join() === "B202"))
      && whE.people.find((p) => p.name === "刘晟全").raws.join() === "晟全" && whE.people.find((p) => p.name === "熊建华").auto === true
      && whE.machines && whE.machines["钢丝圈"][0].join() === "D101,裸钢圈101" && whE.multiOk.join() === "C402")
      ok("机台写法按对照表归一（胎面201 / B201胎面 / b201 / 403内衬 / 21O机台 / 立贴211 / 三复合201 / 包布1# / 301 / 小冠带501 / 帘布C203）；姓名按考勤名单校准（晟全 → 刘晟全、陈小斌 按工程分别读作 陈小宾 / 陈小丽、汪百明 → 汪白明）；王钢 候选一多不猜（同班的 王杰 不算候选）；不像姓名的不算人；机台不在表里、一台机多个主手都列进待核实");
    else fail("kq calibrate", JSON.stringify({ namesGot, ok: whE.ok, err: whE.error, fix: iss("namefix").map((i) => i.n + "→" + i.n2 + "×" + i.c), sus: iss("namesus"), bad: iss("badname").map((i) => i.n), d210: on(D1, "D210", "主手"), b403: on(D1, "B403", "供料"), c501: on(D1, "C501", "主手"), c203: on(D2, "C203", "主手"), bh1: [on(D1, "BH1", "学徒"), on(D2, "BH1", "辅助")], b201, unk: iss("munknown"), conf: iss("mconflict").map((i) => i.d + " " + i.p + " " + JSON.stringify(i.list)), rs: whE.people.filter((p) => ["刘晟全", "熊建华"].includes(p.name)).map((p) => [p.name, p.raws, p.auto]) }).slice(0, 900));
    const alOk = await jpost("/api/workhour/alias", { raw: "王钢", name: "王刚" });
    const alBad = await jpost("/api/workhour/alias", { raw: "某某", name: "名单里没有的人" });
    whE = await jget("/api/workhour/data");
    if (alOk.ok && alOk.name === "王刚" && alBad.ok === false && /名单里没有/.test(alBad.error) && !whE.issues.some((i) => i.t === "namesus" && i.n === "王钢")
      && whE.issues.some((i) => i.t === "namefix" && i.n === "王钢" && i.n2 === "王刚") && JSON.parse(await lsVal("gangxiao_alias_v1"))["王钢"] === "王刚")
      ok("姓名对照表（POST /api/workhour/alias，与岗效报表同一份）：「王钢」指定为 王刚 后名单按 王刚 读；名单里没有的人不能指定");
    else fail("kq alias", JSON.stringify({ alOk, alBad, sus: whE.issues.filter((i) => i.t === "namesus"), fix: whE.issues.filter((i) => i.n === "王钢") }).slice(0, 500));
    const delE = await jpost("/api/kaoqin/person", { m: EM, grp: "新员", name: "熊建华", action: "del" });
    const en2 = await jpost("/api/workhour/enroll", {});
    const kq2 = await jget("/api/kaoqin/data?m=" + EM);
    const en3 = await jpost("/api/workhour/enroll", { force: ["敷皮陈"] });
    const kq3 = await jget("/api/kaoqin/data?m=" + EM);
    whE = await jget("/api/workhour/data");
    const nfE = (n) => whE.issues.find((i) => i.t === "newface" && i.n === n);
    const fu = kq3.teams.reduce((a, t) => a.concat(t.people), []).find((p) => p.name === "敷皮陈");
    if (delE.ok && en2.ok && !en2.enroll.on.length && !en2.enroll.back.length && !kq2.auto.some((x) => x.name === "熊建华") && nfE("熊建华") && nfE("熊建华").enroll && nfE("熊建华").enroll.state === "off"
      && en3.ok && en3.enroll.on.join() === "敷皮陈" && kq3.auto.map((x) => x.name).sort().join() === "乜晓梅,敖广辉,敷皮陈" && fu && fu.gangwei === "卷取")
      ok("考勤页删掉自动录入的新员工 → 以后不再自动录入；页面「现在录入」（force）不受「满两天」限制");
    else fail("kq enroll del/force", JSON.stringify({ delE, en2, en3, auto2: kq2.auto.map((x) => x.name), auto3: kq3.auto.map((x) => x.name), fu, nf: whE.issues.filter((i) => i.t === "newface") }).slice(0, 700));
    // 当月考勤表还没导入：先记成「等导入」，不单独造月份；考勤表导入后自动录进「新员」
    const FM = "2098-12", D3 = "2098-12-01", D4 = "2098-12-02";
    const kcF = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: [D3, D4], detail: [row(D3, 0, "带束", "C104", "分条工", "牛得草"), row(D4, 1, "带束", "C104", "分条工", "牛得草")] } });
    const kqF = await jget("/api/kaoqin/data?m=" + FM);
    const kqImp = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-enroll-kq2", data: { month: FM, teams: [{ grp: "丙队", people: [person("普有为", "B", "帘裁", "主手")] }] } });
    const kqF2 = await jget("/api/kaoqin/data?m=" + FM);
    const wF = (kqImp.warnings || []).join("|");
    if (kcF.ok && kcF.enroll && kcF.enroll.wait.join() === "牛得草" && /当月考勤表还没导入/.test((kcF.warnings || []).join("|")) && kqF.ok && !kqF.teams.length && kqF.pending.length === 1 && kqF.pending[0].name === "牛得草" && kqF.pending[0].gongcheng === "钢裁"
      && kqImp.ok && /牛得草/.test(wF) && /新员/.test(wF) && kqF2.teams.map((t) => t.grp).sort().join() === "丙队,新员" && kqF2.auto.map((x) => x.name).join() === "牛得草" && !kqF2.pending.length)
      ok("当月考勤表还没导入：新员工先记成「等导入」（考勤页据此提示），不单独造月份；考勤表导入后自动录进「新员」队伍");
    else fail("kq enroll wait", JSON.stringify({ kc: kcF && { ok: kcF.ok, err: kcF.errors, warn: kcF.warnings, enroll: kcF.enroll }, kqF, imp: kqImp && { ok: kqImp.ok, err: kqImp.errors, warn: kqImp.warnings }, teams: kqF2.teams.map((t) => t.grp + ":" + t.people.map((p) => p.name).join("/")), auto: kqF2.auto }).slice(0, 800));
    // 以后每个月：上个月系统自动录入的新员工还在出勤名单里、这个月的表里没有他 → 建表时接着带进去；表里已经有他的不重复；这个月删过的不带
    const D5 = "2098-12-05";
    WD.push("周三");
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-enroll-kq3", data: { month: FM, teams: [{ grp: "甲队", people: [person("乜晓梅", "B", "帘裁", "卷取")] }] } });
    await jpost("/api/kaoqin/person", { m: FM, grp: "丙队", name: "敷皮陈", action: "add" });
    await jpost("/api/kaoqin/person", { m: FM, grp: "丙队", name: "敷皮陈", action: "del" });
    const kcG = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: [D3, D4, D5], detail: [row(D3, 0, "带束", "C104", "分条工", "牛得草"), row(D4, 1, "带束", "C104", "分条工", "牛得草"), row(D5, 2, "带束", "C104", "分条工", "敖广辉"), row(D5, 2, "帘布", "帘布C203", "卷取", "乜晓梅"), row(D5, 2, "帘布", "203", "卷取", "敷皮陈")] } });
    const kqG = await jget("/api/kaoqin/data?m=" + FM), kqG11 = await jget("/api/kaoqin/data?m=" + EM);
    const cnt = (d, n) => d.teams.reduce((a, t) => a + t.people.filter((p) => p.name === n).length, 0);
    const aoG = kqG.teams.find((t) => t.grp === "新员").people.find((p) => p.name === "敖广辉");
    if (kcG.ok && kcG.enroll && kcG.enroll.on.join() === "敖广辉" && !kcG.enroll.back.length && kqG.auto.map((x) => x.name).sort().join() === "敖广辉,牛得草" && cnt(kqG, "敖广辉") === 1 && cnt(kqG, "乜晓梅") === 1 && cnt(kqG, "敷皮陈") === 0
      && aoG && aoG.gangwei === "分条工" && aoG.gongcheng === "钢裁" && cnt(kqG11, "敖广辉") === 1 && cnt(kqG11, "敷皮陈") === 1)
      ok("下个月有了考勤表：上个月系统自动录入的新员工还在出勤名单里、表里没有他 → 接着带进下个月（队伍 / 工程 / 岗位照旧）；表里已经有他的不重复、这个月删过的不带；上个月的表不动");
    else fail("kq enroll carry", JSON.stringify({ kc: kcG && { ok: kcG.ok, err: kcG.errors, enroll: kcG.enroll }, teams: kqG.teams.map((t) => t.grp + ":" + t.people.map((p) => p.name).join("/")), auto: kqG.auto.map((x) => x.name), aoG, n11: [cnt(kqG11, "敖广辉"), cnt(kqG11, "敷皮陈")] }).slice(0, 700));
    // 这个月原来没有考勤表：在考勤页添加人员 → 这个月第一次有了数据，等导入的新员工同时录进来；接口回 enroll，页面据此重新加载
    const NY = "2099-01", N1 = "2099-01-02", N2 = "2099-01-03";
    const kcH = await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: ["2098-12-20", "2098-12-21", N1, N2], detail: [row("2098-12-20", 0, "带束", "C104", "分条工", "邢远道"), row("2098-12-21", 1, "带束", "C104", "分条工", "邢远道"), row(N1, 0, "带束", "C104", "分条工", "苟小强"), row(N2, 1, "带束", "C104", "分条工", "苟小强")] } });   // 邢远道 只在上个月出现过：也记到当前月
    const whH = await jget("/api/workhour/data");   // 要在下面添加人员之前看：录进考勤统计以后就不再是「新员工」这一条了
    const ydH = whH.issues.find((i) => i.t === "newface" && i.n === "邢远道"), ggH = whH.issues.find((i) => i.t === "newface" && i.n === "苟小强");
    const addH = await jpost("/api/kaoqin/person", { m: NY, grp: "新队伍", name: "测试员", action: "add" });
    const kqH = await jget("/api/kaoqin/data?m=" + NY);
    if (kcH.ok && kcH.enroll && kcH.enroll.wait.slice().sort().join() === "苟小强,邢远道" && ydH && ydH.enroll && ydH.enroll.state === "wait" && ydH.enroll.month === NY && ydH.days === 2
      && ggH && ggH.enroll && ggH.enroll.state === "wait" && ggH.enroll.month === NY
      && addH.ok && addH.enroll && addH.enroll.on.slice().sort().join() === "苟小强,邢远道" && kqH.teams.map((t) => t.grp).sort().join() === "新员,新队伍" && kqH.auto.map((x) => x.name).sort().join() === "苟小强,邢远道" && !kqH.pending.length)
      ok("这个月原来没有考勤表：新员工先记成「等导入」（只进名单最后一天所在的月，上个月出现过的也记到这个月）；在考勤页添加人员后这个月有了数据，等导入的同时录进来，接口回 enroll 让页面重新加载");
    else fail("kq enroll on add", JSON.stringify({ kc: kcH && { ok: kcH.ok, err: kcH.errors, enroll: kcH.enroll }, ydH, add: addH, teams: kqH.teams.map((t) => t.grp + ":" + t.people.map((p) => p.name).join("/")), auto: kqH.auto.map((x) => x.name) }).slice(0, 700));
    // 这个月唯一的正经名单被删掉（导入被撤销时同理，撤销接口里也会跑一遍）：只剩系统自动录入的人 → 不算有了考勤表，撤掉自动录入的、回到「等导入」
    const delH = await jpost("/api/kaoqin/person", { m: NY, grp: "新队伍", name: "测试员", action: "del" });
    const enH = await jpost("/api/workhour/enroll", {});
    const kqH2 = await jget("/api/kaoqin/data?m=" + NY);
    const monH = await jget("/api/kaoqin/months");
    if (delH.ok && enH.ok && enH.enroll && enH.enroll.wait.slice().sort().join() === "苟小强,邢远道" && !kqH2.teams.length && !kqH2.auto.length && kqH2.pending.map((x) => x.name).sort().join() === "苟小强,邢远道" && !monH.months.some((x) => x.month === NY))
      ok("这个月的正经名单删光了（或导入被撤销）、只剩系统自动录入的人：不算有了考勤表，撤掉自动录入的、回到「等导入」，月份列表里不再出现这个月");
    else fail("kq enroll month emptied", JSON.stringify({ delH, en: enH.enroll, teams: kqH2.teams.map((t) => t.grp + ":" + t.people.map((p) => p.name).join("/")), auto: kqH2.auto.map((x) => x.name), pend: kqH2.pending.map((x) => x.name), months: monH.months }).slice(0, 600));
    const vwEnroll = await fetch(BASE + "/api/workhour/enroll", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: "{}" });
    const vwAlias = await fetch(BASE + "/api/workhour/alias", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: JSON.stringify({ raw: "x", name: "y" }) });
    const auditE = await jget("/api/admin/audit?limit=300");
    if (vwEnroll.status === 403 && vwAlias.status === 403 && auditE.logs.some((l) => l.action === "kaoqin_auto_enroll") && auditE.logs.some((l) => l.action === "kq_alias" && /王钢/.test(l.detail || "")))
      ok("只读账号不能触发新员工录入、不能改姓名对照表（403）；两者都记审计"); else fail("kq enroll permissions", JSON.stringify({ vwEnroll: vwEnroll.status, vwAlias: vwAlias.status, acts: [...new Set(auditE.logs.map((l) => l.action))] }).slice(0, 300));
    const docMd = await (await fetch(BASE + "/api-docs.md")).text();
    const docHtml = await (await fetch(BASE + "/api-docs")).text();
    if (/### 8\.1 机台名称对照/.test(docMd) && /裸钢圈101/.test(docMd) && /立贴210/.test(docMd) && /包布1#/.test(docMd) && /### 8\.2 姓名自动校准与新员工/.test(docMd) && /<!-- gen:kq-machines --><table/.test(docHtml) && /裸钢圈101/.test(docHtml))
      ok("接口文档 8.1 机台名称对照、8.2 姓名校准与新员工（网页版和纯文本版都有，机台表由代码生成）"); else fail("kq docs", docMd.slice(docMd.indexOf("8 · 工时核对"), docMd.indexOf("8 · 工时核对") + 600));

    // 意见 #4：表头词（应刭 / 应到 / 实到 / 合计）不进入人员记录；同机台多人时考勤名单里已确认的排前面（不被未确认写法顶掉）；
    // 调取预览标出未确认格（warn / warnCount）；/api/badge/name-candidates 按工程给候选（优先写法相近与当天在岗未排其它机台，只读账号也能读）
    const D4T = "2098-11-01";
    await tokPost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: [D4T], detail: [
      [D4T, "周六", "白班", "钢丝压延", "", "主手", "应刭"],
      [D4T, "周六", "白班", "带束", "C104", "主手", "假错名"],
      [D4T, "周六", "白班", "带束", "C104", "主手", "赵铁柱"],
      [D4T, "周六", "白班", "带束", "C104", "副手", "汪百鸣"],
      [D4T, "周六", "白班", "压出", "B201", "主手", "刘晟全"],
    ] } });
    const wh4 = await jget("/api/workhour/data");
    const rp4 = await jget("/api/workhour/roster-plan?date=" + D4T + "&shift=" + encodeURIComponent("早"));
    const c104 = rp4.ok && rp4.plan && rp4.plan.rows.find((r) => r.label === "C104");
    const nc1 = await jget("/api/badge/name-candidates?date=" + D4T + "&shift=" + encodeURIComponent("早") + "&proc=" + encodeURIComponent("胎面") + "&pj=" + encodeURIComponent("压出") + "&raw=" + encodeURIComponent("王钢"));
    const nc2 = await jget("/api/badge/name-candidates?date=2098-11-09&shift=" + encodeURIComponent("早") + "&proc=" + encodeURIComponent("带束") + "&pj=" + encodeURIComponent("裁断"));
    const ncVw = await fetch(BASE + "/api/badge/name-candidates?date=" + D4T + "&proc=" + encodeURIComponent("带束"), { headers: vwH });
    const ncBad = await fetch(BASE + "/api/badge/name-candidates?date=bad", { headers: hdr });
    const nc1Names = (nc1.candidates || []).map((c) => c.name);
    const nc1Liu = (nc1.candidates || []).find((c) => c.name === "刘晟全");
    const nc1Chen = (nc1.candidates || []).find((c) => c.name === "陈小宾");
    if (wh4.ok && !wh4.records.some((r) => r.n === "应刭") && wh4.issues.some((i) => i.t === "badname" && i.n === "应刭")
      && rp4.ok && c104 && c104.o === "赵铁柱" && c104.a[0] === "汪百鸣" && c104.warn && c104.warn.a1 && c104.warn.a1.st === "new" && rp4.plan.warnCount >= 1
      && nc1.ok && nc1.gc === "压出" && nc1.hasDayKq === true && nc1Names.includes("王刚") && nc1Names.includes("王豹")
      && nc1.candidates[0].near === true && nc1Liu && nc1Liu.usedAt === "B201" && nc1Chen && nc1Chen.onDuty === true && !nc1Chen.usedAt
      && nc2.ok && nc2.gc === "钢裁" && nc2.hasDayKq === false && nc2.mode === "gc_roster" && nc2.candidates.some((c) => c.name === "赵铁柱")
      && ncVw.status === 200 && ncBad.status === 400)
      ok("意见 #4（表头词「应刭」滤掉；同机台已确认主手排前面不被未确认名顶掉；调取预览标待核对 warn/warnCount；GET /api/badge/name-candidates 按工程给候选、只读账号可读）");
    else fail("badge name warn & candidates", JSON.stringify({ hasYing: wh4.records && wh4.records.some((r) => r.n === "应刭"), c104, warnCount: rp4.plan && rp4.plan.warnCount, nc1: { ok: nc1.ok, gc: nc1.gc, hasDayKq: nc1.hasDayKq, top: (nc1.candidates || []).slice(0, 5) }, nc2: { ok: nc2.ok, gc: nc2.gc, hasDayKq: nc2.hasDayKq, mode: nc2.mode, n: (nc2.candidates || []).length }, vw: ncVw.status, bad: ncBad.status }).slice(0, 900));
    }

    // 意见 #7 追加：管理岗在岗名单由用户在页面上录 —— 名单库（pool）+ 按天名单（people）。只改传来的项；
    // 几个人写在一起 / 不是数组 / 岗位不对 / 日期不合法都拦下；只读账号 403；记审计
    {
      const M7 = "2098-11-20", M7b = "2098-11-21";
      const set = (b) => jpost("/api/workhour/mgmt", b);
      const mg = async () => (await jget("/api/workhour/data")).mgmt;
      const s1 = await set({ date: M7, people: { "担当": ["张担当", "李担当", "张担当"], "值班长·白班": ["王值班"], "值班长·夜班": ["赵值班"] }, pool: { "担当": ["张担当", "李担当", "赵担当"], "值班长·白班": ["王值班"], "值班长·夜班": ["赵值班"] } });   // 意见 #39：值班长拆白班 / 夜班
      const g1 = await mg();
      const s2 = await set({ date: M7b, people: { "值班长·白班": [] } });   // 只传白班：这天担当、夜班不录，仍是「未录」
      const g2 = await mg();
      const s3 = await set({ pool: { "担当": ["张担当"] } });            // 名单库整份替换；没传的岗位不动
      const g3 = await mg();
      const s4 = await set({ date: M7, actual: { "担当": 5 } });        // 早先手填的实到照旧能存；录了名单的以名单为准（页面取数）
      const g4 = await mg();
      const stored = JSON.parse((await lsVal("workhour_mgmt_v1")) || "{}");
      const bads7 = [
        [{ date: "2026-13-45", people: { "担当": ["甲"] } }, "日期不合法"], [{ date: M7, people: { "组长": ["甲"] } }, "岗位不对"], [{ date: M7, people: { "担当": "张三" } }, "不是数组"],
        [{ date: M7, people: { "担当": ["张三、李四"] } }, "几个人写在一起"], [{ date: M7, people: { "担当": [""] } }, "空姓名"], [{ date: M7, people: { "担当": [123] } }, "不是文字"],
        [{ date: M7, people: { "担当": ["甲".repeat(21)] } }, "超过 20 个字"], [{ pool: { "值班长·白班": ["乙、丙"] } }, "名单库几个人写在一起"], [{ pool: { "担当": "甲" } }, "名单库不是数组"], [{ date: M7, people: { "值班长": ["旧键"] } }, "旧键值班长已拆分（意见 #39）"],
      ];
      const res7 = []; for (const [b, name] of bads7) { const r = await set(b); if (r.ok !== false || !r.error) res7.push(name + " → " + JSON.stringify(r).slice(0, 60)); }
      const st7 = await fetch(BASE + "/api/workhour/mgmt", { method: "POST", headers: hdr, body: JSON.stringify({ date: M7, people: { "担当": ["张三、李四"] } }) });
      const vw7 = await fetch(BASE + "/api/workhour/mgmt", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: JSON.stringify({ date: M7, people: { "担当": ["甲"] } }) });
      const g5 = await mg();
      const audit7 = await jget("/api/admin/audit?limit=400");
      if (s1.ok && g1.people[M7] && g1.people[M7]["担当"].join() === "张担当,李担当" && g1.people[M7]["值班长·白班"].join() === "王值班" && g1.people[M7]["值班长·夜班"].join() === "赵值班" && g1.pool["担当"].join() === "张担当,李担当,赵担当"
        && g2.people[M7b] && Array.isArray(g2.people[M7b]["值班长·白班"]) && g2.people[M7b]["值班长·白班"].length === 0 && !("担当" in g2.people[M7b]) && g2.people[M7]["担当"].length === 2
        && g3.pool["担当"].join() === "张担当" && g3.pool["值班长·白班"].join() === "王值班" && g3.people[M7]["担当"].length === 2
        && g4.actual[M7] && g4.actual[M7]["担当"] === 5 && g4.people[M7]["担当"].length === 2 && stored.pool && stored.people && stored.actual
        && !res7.length && st7.status === 400 && vw7.status === 403 && g5.people[M7]["担当"].length === 2
        && audit7.logs.some((l) => l.action === "workhour_mgmt" && /在岗/.test(l.detail || "")))
        ok("意见 #7 追加（管理岗名单由用户录入）：POST /api/workhour/mgmt 存名单库 pool + 按天名单 people（去重、只改传来的岗位、名单库整份替换），早先手填的 actual 兼容保留；9 种不合法写法 400；只读账号 403；记审计");
      else fail("workhour mgmt names", JSON.stringify({ s1, p1: g1.people && g1.people[M7], pool1: g1.pool && g1.pool["担当"], b: g2.people && g2.people[M7b], pool3: g3.pool && g3.pool["担当"], act4: g4.actual && g4.actual[M7], res7, st: st7.status, vw: vw7.status, keys: Object.keys(g1) }).slice(0, 900));
      // 意见 #39：旧键「值班长」的存量数据，读取时内存迁移（people 按人数拆白 / 夜、pool 并入两个新键、旧定员忽略），不写回存储
      const OLD7 = { quotas: { "担当": 2, "值班长": 2 }, actual: {}, pool: { "担当": [], "值班长": ["金值班"] }, people: { "2098-11-22": { "担当": ["李担当"], "值班长": ["单值班", "金值班"] } }, hours: {}, def: {} };
      const pOld7 = await jpost("/api/ls/put", { k: "workhour_mgmt_v1", v: JSON.stringify(OLD7) });
      const gOld7 = (await jget("/api/workhour/data")).mgmt;
      const dOld7 = gOld7.people["2098-11-22"];
      const storedOld7 = JSON.parse((await lsVal("workhour_mgmt_v1")) || "{}");
      const mig7 = pOld7.ok && dOld7 && dOld7["值班长·白班"].join() === "单值班" && dOld7["值班长·夜班"].join() === "金值班" && !("值班长" in dOld7)
        && gOld7.pool["值班长·白班"].includes("金值班") && gOld7.pool["值班长·夜班"].includes("金值班") && !("值班长" in gOld7.pool)
        && !("值班长" in gOld7.quotas) && gOld7.quotas["值班长·白班"] === 1 && gOld7.quotas["值班长·夜班"] === 1
        && storedOld7.people["2098-11-22"] && Array.isArray(storedOld7.people["2098-11-22"]["值班长"]);
      if (mig7) ok("意见 #39（旧数据迁移）：读取时旧键「值班长」按人数拆到白班 / 夜班、名单库并入两个新键、旧定员忽略；存储不写回");
      else fail("workhour mgmt migration", JSON.stringify({ pOld: pOld7.ok, dOld: dOld7, poolW: gOld7.pool && gOld7.pool["值班长·白班"], poolN: gOld7.pool && gOld7.pool["值班长·夜班"], q: gOld7.quotas, storedOld: storedOld7.people && storedOld7.people["2098-11-22"] }).slice(0, 900));
    }

    /* ===== 考勤识别存疑：拿不准的格子写成「？」并带原图裁片（review）、拿不准的姓名（nameReview）→ 页面读出来校准；
       导入的姓名按历史考勤自动校准；格子一改就算校准过并记日志（写入 AI 可读）；维持「？」；姓名存疑指定是谁（并入 / 改名 / 没错）；
       队伍班组变了的确认；撤销批次时存疑记录一起恢复。月份用 2099-08 ~ 2099-10 ===== */
    {
    const RM = "2099-10", HM = "2099-09", UM = "2099-08";
    const CROP = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const rv = (suggest, extra) => Object.assign({ suggest, note: "先写 Y1 又划改成 Y3", crop: CROP, box: [96, 96, 144, 144], page: 3 }, extra || {});
    const one = async (p) => tokPost("/api/import/kaoqin", { dryRun: true, data: { month: RM, teams: [{ grp: "ci校准甲", people: [p] }] } });
    // 平铺写法 / 裁片不是图片 / box 不是一个框 / 格子不是「？」却带了 review
    const flat = await tokPost("/api/import/kaoqin", { dryRun: true, data: { month: RM, teams: [{ grp: "ci校准甲", people: [{ name: "覃冠霖", days: { "1": "？" } }] }], review: { "ci校准甲|覃冠霖|1": rv(["Y3"]) } } });
    const notImg = await one({ name: "覃冠霖", days: { "1": "？" }, review: { "1": rv(["Y3"], { crop: "data:image/png;base64,AAAA" }) } });
    const notUrl = await one({ name: "覃冠霖", days: { "1": "？" }, review: { "1": rv(["Y3"], { crop: "https://x.example/a.png" }) } });
    const badBox = await one({ name: "覃冠霖", days: { "1": "？" }, review: { "1": rv(["Y3"], { box: [1, 2, 3] }) } });
    const notQ = await one({ name: "覃冠霖", days: { "2": "Y1" }, review: { "2": rv(["Y3"]) } });
    const errOf = (r) => (r.errors || []).join("|");
    if (flat.ok === false && /识别存疑要写在每个人里面/.test(errOf(flat)) && notImg.ok === false && /裁片的内容不是 image\/png/.test(errOf(notImg)) && notUrl.ok === false && /crop 必须是图片的 dataURL/.test(errOf(notUrl))
      && badBox.ok === false && /box 要写成/.test(errOf(badBox)) && notQ.ok && /存疑的格子要写「？」/.test((notQ.warnings || []).join("|")))
      ok("导入考勤的识别存疑：平铺的 data.review 被拒并指明该写在哪；裁片不是图片、box 不是一个框都拦下；格子不是「？」却带了 review 的不收并提醒");
    else fail("kq review validation", JSON.stringify({ flat: errOf(flat), notImg: errOf(notImg), notUrl: errOf(notUrl), badBox: errOf(badBox), notQ: notQ.warnings }).slice(0, 500));
    // 带原图一次带多了（超过 20MB）：说清楚怎么办，不是一句英文
    const tooBig = await tokPost("/api/import/kaoqin", { dryRun: true, data: { month: RM, teams: [{ grp: "ci校准甲", people: [{ name: "覃冠霖", days: { "1": "？" }, review: { "1": Object.assign({}, rv(["Y3"]), { crop: "data:image/png;base64," + "A".repeat(21e6) }) } }] }] }, pad: "x".repeat(21e6) });
    if (tooBig.ok === false && /超过 20MB/.test(tooBig.error || "") && /按班组/.test(tooBig.error || "")) ok("导入文件超过 20MB：按班组拆开提交的提示（带原图的考勤一次带多了）");
    else fail("kq review too large", JSON.stringify(tooBig).slice(0, 300));
    // 上个月的名单（历史考勤）；这个月 AI 导入：一处自动校准、两位系统姓名存疑、两位 AI 标的姓名存疑、三处格子存疑，队伍和以前不一样
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-rv-hist", data: { month: HM, teams: [{ grp: "ci历", people: [
      { name: "覃冠霖", bh: "301", banzu: "甲", days: { "1": "Y1" } }, { name: "覃冠青", bh: "302", banzu: "甲", days: { "1": "Y1" } }, { name: "覃冠森", bh: "303", banzu: "乙", days: { "1": "Y1" } },
      { name: "缪旭尧", bh: "305", banzu: "甲", gongcheng: "压出", gangwei: "主手", days: { "1": "Y1" } }, { name: "祁同玮", bh: "306", banzu: "甲", days: { "1": "Y1" } }, { name: "皇甫浩", bh: "307", banzu: "丙", days: { "1": "Y1" } },
      { name: "慕容泊", bh: "310", banzu: "乙", days: { "1": "Y1" } }] }] } });
    const file = { month: RM, teams: [{ grp: "ci校准甲", people: [
      { name: "缪旭皓", bh: "305", banzu: "甲", gongcheng: "压出", gangwei: "主手", days: { "1": "Y1", "2": "Y1" } },                       // 历史里没有、只差一个字、编号对得上 → 自动改成 缪旭尧
      { name: "覃冠霖", bh: "301", banzu: "甲", days: { "1": "？", "2": "Y1", "3": "？" }, review: { "1": rv(["Y3", "Y1"]), "3": rv("休", { note: "像休息", page: "5" }) } },
      { name: "覃冠风", days: { "1": "Y1" } },                                                                                              // 只差一个字的有两位（覃冠青、覃冠森，这次导入里都没有）→ 姓名存疑
      { name: "慕容白", bh: "888", days: { "1": "Y3" } },                                                                                   // 只差一个字的一位，但编号对不上 → 姓名存疑
      { name: "祁同玮", bh: "306", days: { "1": "Y1" } },
      { name: "祁同伟", days: { "2": "Y3" }, nameReview: rv(["祁同玮"], { note: "最后一个字像「伟」", page: 1 }) },                           // AI 自己标了存疑：不猜
      { name: "皇甫浩", bh: "307", days: { "1": "Y1", "2": "Y1" } },
      { name: "皇甫灏", days: { "1": "Y1", "2": "Y3" }, nameReview: rv([], { note: "灏字看不清" }) },                                       // AI 标了存疑；这次导入里另有 皇甫浩 → 指定是他时并进那一行
      { name: "皇甫恩", days: { "4": "？" }, review: { "4": rv([], { note: "" }) } },
      { name: "端木磊", days: { "1": "Y1" }, nameReview: rv([], { note: "名单里没见过" }) } ] }] };
    const dry = await tokPost("/api/import/kaoqin", { dryRun: true, data: file });
    const dch = (l) => ((dry.changes || []).find((c) => c.label === l) || { diff: [] }).diff;
    if (dry.ok && dry.dryRun && dry.summary.review === 3 && dry.summary.nameReview === 5 && dry.summary.addPeople === 10 && /姓名自动校准：ci校准甲「缪旭皓」→「缪旭尧」/.test((dry.warnings || []).join("|"))
      && !(dry.warnings || []).some((w) => /覃冠风|慕容白|皇甫灏/.test(w))
      && dch("ci校准甲 缪旭尧").some((x) => x.f === "name" && x.from === "缪旭皓" && x.to === "缪旭尧") && dch("ci校准甲 覃冠霖").some((x) => x.f === "review" && x.to === "2 处")
      && dch("ci校准甲 覃冠风").some((x) => x.f === "nameReview" && /系统发现/.test(x.to)) && dch("ci校准甲 祁同伟").some((x) => x.f === "nameReview" && /AI 标记存疑/.test(x.to)))
      ok("预览：存疑收了几处（summary.review / nameReview）、每个人的改动里有「识别存疑（？+ 原图）」「姓名存疑」「姓名自动校准」；姓名按历史考勤自动校准（只差一个字、编号对得上、这次导入里没有那个人）");
    else fail("kq review dry-run", JSON.stringify({ ok: dry.ok, err: errOf(dry), summary: dry.summary, warn: dry.warnings, ch: (dry.changes || []).filter((c) => /缪旭|覃冠风|覃冠霖/.test(c.label)) }).slice(0, 900));
    const cm = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-review", data: file });
    const kq = async () => jget("/api/kaoqin/data?m=" + RM);
    const person = (d, g, n) => ((d.teams || []).find((t) => t.grp === g) || { people: [] }).people.find((p) => p.name === n);
    const v1 = await jget("/api/kaoqin/review?m=" + RM), k1 = await kq();
    const it = (v, g, n, d) => (v.items || []).find((x) => x.grp === g && x.name === n && x.d === d);
    const c1 = it(v1, "ci校准甲", "覃冠霖", 1), mb = it(v1, "ci校准甲", "慕容白", 0), qg = it(v1, "ci校准甲", "覃冠风", 0), qt = it(v1, "ci校准甲", "祁同伟", 0);
    const sg = (x) => (x ? x.suggest.join() : "∅");
    if (cm.ok && cm.summary.review === 3 && v1.ok && v1.items.length === 8 && c1 && c1.kind === "cell" && c1.suggest.join() === "Y3,Y1" && c1.hasCrop === true && !("crop" in c1) && c1.box.join() === "96,96,144,144" && c1.page === "3" && /划改/.test(c1.note)
      && sg(it(v1, "ci校准甲", "覃冠霖", 3)) === "休" && it(v1, "ci校准甲", "皇甫恩", 4)
      && qg && qg.kind === "name" && qg.src === "auto" && sg(qg) === "覃冠青,覃冠森"
      && mb && mb.kind === "name" && sg(mb) === "慕容泊" && /编号对不上/.test(mb.note)
      && qt && qt.src === "ai" && qt.hasCrop === true && it(v1, "ci校准甲", "皇甫灏", 0).src === "ai" && it(v1, "ci校准甲", "端木磊", 0)
      && !person(k1, "ci校准甲", "缪旭皓") && person(k1, "ci校准甲", "缪旭尧") && v1.auto.length === 1 && v1.auto[0].raw === "缪旭皓" && v1.auto[0].name === "缪旭尧"
      && v1.moves.some((m) => m.name === "缪旭尧" && m.grp === "ci校准甲" && m.from.grp === "ci历" && m.from.banzu === "甲" && m.banzu === "甲") && v1.moves.some((m) => m.name === "皇甫浩" && m.from.banzu === "丙" && m.banzu === "" && m.grp !== m.from.grp) && !v1.moves.some((m) => m.name === "皇甫恩"))   // 皇甫浩 这次没写班组：班组不算变了，列出来是因为换了队伍
      ok("写入后 GET /api/kaoqin/review：待校准 = 格子仍是「？」的存疑（候选值、裁片、格子框、页码原样）+ 姓名存疑（系统发现的带候选人和原因，AI 标的带裁片）；自动校准过的姓名单列；队伍 / 班组和以前不一样的人单列");
    else fail("kq review view", JSON.stringify({ cm: cm && { ok: cm.ok, err: errOf(cm), s: cm.summary }, items: v1.items && v1.items.map((x) => [x.grp, x.name, x.d, x.kind, x.src, x.suggest, x.page, x.box]), c1: c1 && { hasCrop: c1.hasCrop, note: c1.note }, auto: v1.auto, moves: v1.moves && v1.moves.map((m) => [m.grp, m.name, m.banzu, m.from]) }).slice(0, 900));
    const cr1 = await jget("/api/kaoqin/review/crop?m=" + RM + "&grp=" + encodeURIComponent("ci校准甲") + "&name=" + encodeURIComponent("覃冠霖") + "&d=1");
    const crGone = await jget("/api/kaoqin/review/crop?m=" + RM + "&grp=" + encodeURIComponent("ci校准甲") + "&name=" + encodeURIComponent("缪旭尧") + "&d=1");
    if (cr1.ok && cr1.crop === CROP && cr1.box.join() === "96,96,144,144" && crGone.ok === false) ok("GET /api/kaoqin/review/crop：清单不带图，打开哪一处才取那一处的原图；没有存疑记录的返回 404");
    else fail("kq review crop", JSON.stringify({ cr1: cr1 && { ok: cr1.ok, same: cr1.crop === CROP, box: cr1.box }, crGone }).slice(0, 300));
    // 改格子即校准：选了候选值 → suggest；另外定的 → manual；看不清维持「？」→ keep（重复点不重复记）
    const f1 = await jpost("/api/kaoqin/cells", { m: RM, cells: [{ grp: "ci校准甲", name: "覃冠霖", d: 1, code: "Y3" }] });
    const f2 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "覃冠霖", d: 3, code: "1" });
    const kp = await jpost("/api/kaoqin/review/keep", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4 });
    const kp2 = await jpost("/api/kaoqin/review/keep", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4 });
    const kpGone = await jpost("/api/kaoqin/review/keep", { m: RM, grp: "ci校准甲", name: "覃冠霖", d: 1 });
    const v2 = await jget("/api/kaoqin/review?m=" + RM), k2 = await kq();
    const log1 = await (await tokGet("/api/import/kaoqin/cal-log?month=" + RM)).json();
    const lg = (o) => log1.items.find((x) => Object.entries(o).every(([k, v]) => x[k] === v));
    if (f1.ok && f2.ok && kp.ok && kp2.ok && kpGone.ok === false && v2.items.length === 5 && !it(v2, "ci校准甲", "覃冠霖", 1) && !it(v2, "ci校准甲", "覃冠霖", 3) && !it(v2, "ci校准甲", "皇甫恩", 4)
      && person(k2, "ci校准甲", "覃冠霖").days["1"] === "Y3" && person(k2, "ci校准甲", "覃冠霖").days["3"] === "1" && person(k2, "ci校准甲", "皇甫恩").days["4"] === "？"
      && lg({ kind: "cell", name: "覃冠霖", d: 1, raw: "？", result: "Y3", how: "suggest" }) && JSON.stringify(lg({ kind: "cell", name: "覃冠霖", d: 1 }).suggest) === JSON.stringify(["Y3", "Y1"])
      && lg({ kind: "cell", name: "覃冠霖", d: 3, result: "1", how: "manual" }) && lg({ kind: "cell", name: "皇甫恩", d: 4, result: "？", how: "keep" })
      && lg({ kind: "name", grp: "ci校准甲", raw: "缪旭皓", result: "缪旭尧", how: "auto" }) && log1.items.filter((x) => x.how === "keep").length === 1 && log1.items.length === 4 && !("by" in log1.items[0]))
      ok("改格子即校准（任何写入口）：选了候选值 / 另外定的 / 维持「？」都进校准日志（GET /api/import/kaoqin/cal-log，令牌可读、不含操作人）；维持过的不重复记；已校准的再维持 → 404");
    else fail("kq review fix", JSON.stringify({ f1, f2, kp, kp2, kpGone, n: v2.items.length, d: [person(k2, "ci校准甲", "覃冠霖"), person(k2, "ci校准甲", "皇甫恩")], log: log1.items }).slice(0, 900));
    // 校准过的格子原图留着（2026-12-08 用户第一次在真实数据上用，就在校准卡上点偏了候选值）：改回「？」→ 这一处重新等着校准、原图还取得到、日志记 revert；
    // 只是清空又填回「？」的不重复记；再校准再记一条；已校准的格子改成别的值不重复记；校准过的不能再维持。维持过的：改写后改回「？」还是维持
    const rvlog = async () => (await tokGet("/api/import/kaoqin/cal-log?month=" + RM)).json();
    const rvLine = (lg, n, d) => lg.items.filter((x) => x.kind === "cell" && x.name === n && x.d === d).map((x) => [x.raw, x.result, x.how].join(",")).join(";");
    const crURL = "/api/kaoqin/review/crop?m=" + RM + "&grp=" + encodeURIComponent("ci校准甲") + "&name=" + encodeURIComponent("覃冠霖") + "&d=1";
    const q1 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "覃冠霖", d: 1, code: "？" });
    const vq1 = await jget("/api/kaoqin/review?m=" + RM), cq1 = await jget(crURL), lq1 = await rvlog();
    const q2 = await jpost("/api/kaoqin/cells", { m: RM, cells: [{ grp: "ci校准甲", name: "覃冠霖", d: 1, code: "" }] });
    const vq2 = await jget("/api/kaoqin/review?m=" + RM);
    const q3 = await jpost("/api/kaoqin/cells", { m: RM, cells: [{ grp: "ci校准甲", name: "覃冠霖", d: 1, code: "？" }] });
    const vq3 = await jget("/api/kaoqin/review?m=" + RM), lq3 = await rvlog();
    const q4 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "覃冠霖", d: 1, code: "Y1" });
    const q5 = await jpost("/api/kaoqin/cells", { m: RM, cells: [{ grp: "ci校准甲", name: "覃冠霖", d: 1, code: "Y3" }] });
    const q6 = await jpost("/api/kaoqin/review/keep", { m: RM, grp: "ci校准甲", name: "覃冠霖", d: 1 });
    const kq1 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4, code: "Y1" });
    const kq2 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4, code: "？" });
    const kq3 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4, code: "" });
    const kq4 = await jpost("/api/kaoqin/cell", { m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4, code: "？" });
    const vq4 = await jget("/api/kaoqin/review?m=" + RM), lq4 = await rvlog(), kq4d = await kq();
    const L1 = "？,Y3,suggest;Y3,？,revert", L1b = L1 + ";？,Y1,suggest", L4 = "？,？,keep;？,Y1,manual;Y1,？,revert";
    if (q1.ok && q2.ok && q3.ok && q4.ok && q5.ok && kq1.ok && kq2.ok && kq3.ok && kq4.ok
      && it(vq1, "ci校准甲", "覃冠霖", 1) && vq1.items.length === 6 && cq1.ok && cq1.crop === CROP && cq1.box.join() === "96,96,144,144" && rvLine(lq1, "覃冠霖", 1) === L1
      && !it(vq2, "ci校准甲", "覃冠霖", 1) && vq2.items.length === 5 && it(vq3, "ci校准甲", "覃冠霖", 1) && vq3.items.length === 6 && rvLine(lq3, "覃冠霖", 1) === L1
      && !it(vq4, "ci校准甲", "覃冠霖", 1) && vq4.items.length === 5 && !it(vq4, "ci校准甲", "皇甫恩", 4) && q6.ok === false
      && person(kq4d, "ci校准甲", "覃冠霖").days["1"] === "Y3" && person(kq4d, "ci校准甲", "皇甫恩").days["4"] === "？"
      && rvLine(lq4, "覃冠霖", 1) === L1b && rvLine(lq4, "皇甫恩", 4) === L4 && lq4.items.length === 8)
      ok("校准过的格子原图留着：改回「？」→ 重新列在待校准里、原图还取得到、日志记 revert；只是清空又填回「？」的不重复记；再校准再记一条，已校准的格子改成别的值不重复记；校准过的不能再维持（404）；维持过的改写后改回「？」还是维持、不用再看");
    else fail("kq review keep crop", JSON.stringify({ q: [q1, q2, q3, q4, q5, q6, kq1, kq2, kq3, kq4].map((x) => x && x.ok), n: [vq1.items.length, vq2.items.length, vq3.items.length, vq4.items.length], has: [!!it(vq1, "ci校准甲", "覃冠霖", 1), !!it(vq3, "ci校准甲", "覃冠霖", 1), !!it(vq4, "ci校准甲", "覃冠霖", 1)], cq1: cq1 && { ok: cq1.ok, same: cq1.crop === CROP }, l1: rvLine(lq4, "覃冠霖", 1), l4: rvLine(lq4, "皇甫恩", 4), total: lq4.items.length }).slice(0, 700));
    // 姓名存疑的结论：是已有的某个人（那一行不存在 → 改名；已存在 → 并入，那边已有的格子不覆盖）/ 名字没错
    const nPick = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "覃冠风", action: "pick", toName: "覃冠青" });
    const nMerge = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "祁同伟", action: "pick", toName: "祁同玮" });
    const nMerge2 = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "皇甫灏", action: "pick", toName: "皇甫浩" });
    const nKeep = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "端木磊", action: "keep" });
    const nPickBh = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "慕容白", action: "pick", toName: "慕容泊" });
    const v3 = await jget("/api/kaoqin/review?m=" + RM), k3 = await kq();
    const qiw = person(k3, "ci校准甲", "祁同玮"), hf = person(k3, "ci校准甲", "皇甫浩");
    if (nPick.ok && !nPick.merged && nMerge.ok && nMerge.merged && nMerge.moved === 1 && !nMerge.dropped && nMerge2.ok && nMerge2.merged && nMerge2.dropped === 2 && nKeep.ok && nPickBh.ok && !nPickBh.merged && !v3.items.length
      && person(k3, "ci校准甲", "覃冠青") && person(k3, "ci校准甲", "覃冠青").days["1"] === "Y1" && !person(k3, "ci校准甲", "覃冠风") && person(k3, "ci校准甲", "慕容泊") && !person(k3, "ci校准甲", "慕容白")
      && qiw && qiw.days["1"] === "Y1" && qiw.days["2"] === "Y3" && !person(k3, "ci校准甲", "祁同伟")
      && hf && hf.days["1"] === "Y1" && hf.days["2"] === "Y1" && !person(k3, "ci校准甲", "皇甫灏") && person(k3, "ci校准甲", "端木磊"))
      ok("姓名存疑的结论：指定是已有的某个人——那一行还没有就改名、已经有了就并进去（空着的格子搬过去，那边已有的不覆盖）；「名字没错」照留；结论都不再列在待校准里");
    else fail("kq review name", JSON.stringify({ nPick, nMerge, nMerge2, nKeep, items: v3.items.map((x) => x.name), names: ["覃冠青", "覃冠风", "祁同玮", "祁同伟", "皇甫浩", "皇甫灏", "端木磊"].map((n) => n + ":" + JSON.stringify((person(k3, "ci校准甲", n) || {}).days)) }).slice(0, 700));
    // 队伍 / 班组变了：确认没错（这个月不再列）；或者按以前的改回去
    const mvOk = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "缪旭尧", action: "move", confirm: true });
    const mvBack = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "祁同玮", action: "move", toGrp: "ci历", banzu: "甲" });
    const v4 = await jget("/api/kaoqin/review?m=" + RM), k4 = await kq();
    const log2 = await (await tokGet("/api/import/kaoqin/cal-log?month=" + RM)).json();
    const ps = await jget("/api/kaoqin/persons?q=" + encodeURIComponent("覃") + "&m=" + RM);
    const ps2 = await jget("/api/kaoqin/persons?q=" + encodeURIComponent("缪") + "&m=" + RM);
    const qin = person(k4, "ci历", "祁同玮");
    if (mvOk.ok && mvBack.ok && !mvBack.merged && v3.moves.some((m) => m.name === "缪旭尧" && m.from.grp === "ci历" && m.banzu === "甲") && v3.moves.some((m) => m.name === "皇甫浩" && m.from.banzu === "丙")
      && !v4.moves.some((m) => m.name === "缪旭尧") && !v4.moves.some((m) => m.name === "祁同玮") && v4.moves.some((m) => m.name === "皇甫浩")
      && person(k4, "ci校准甲", "缪旭尧") && qin && qin.banzu === "甲" && qin.days["1"] === "Y1" && qin.days["2"] === "Y3" && !person(k4, "ci校准甲", "祁同玮")
      && log2.items.some((x) => x.kind === "move" && x.name === "缪旭尧" && x.how === "keep" && x.result === "ci校准甲|甲") && log2.items.some((x) => x.kind === "move" && x.name === "祁同玮" && x.how === "manual" && x.result === "ci历|甲")
      && log2.items.some((x) => x.kind === "name" && x.raw === "覃冠风" && x.result === "覃冠青" && x.how === "suggest") && log2.items.some((x) => x.kind === "name" && x.raw === "端木磊" && x.how === "keep")
      && ps.persons.length === 3 && ps.persons.find((p) => p.name === "覃冠霖").inMonth && ps.persons.find((p) => p.name === "覃冠青").inMonth && !ps.persons.find((p) => p.name === "覃冠森").inMonth
      && ps2.persons.length === 1 && ps2.persons[0].name === "缪旭尧" && ps2.persons[0].inMonth)
      ok("队伍 / 班组和以前不一样的人：「队伍班组没错」或改回去之后这个月不再列（都进校准日志）；GET /api/kaoqin/persons 能按字找历史考勤里的人");
    else fail("kq review move", JSON.stringify({ mvOk, mvBack, m3: v3.moves.map((m) => [m.name, m.grp, m.banzu, m.from.grp, m.from.banzu]), m4: v4.moves.map((m) => m.name), qin, my: person(k4, "ci校准甲", "缪旭尧"), log: log2.items.map((x) => [x.kind, x.name, x.raw, x.result, x.how]), ps: ps.persons, ps2: ps2.persons }).slice(0, 900));
    // 「校」标（系统按历史考勤自动改过的名字）：人确认「名字没错」（action = ack）以后不再列；校准日志另记一条 how = ack、自动改的那条留着给写入 AI 读；
    // 重复点不重复记；这个名字没有被自动改过的记录 → 404
    const au0 = await jget("/api/kaoqin/review?m=" + RM);
    const a1 = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "缪旭尧", action: "ack" });
    const a2 = await jpost("/api/kaoqin/review/name", { m: RM, grp: "ci校准甲", name: "缪旭尧", action: "ack" });
    const a404 = await fetch(BASE + "/api/kaoqin/review/name", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, hdr), body: JSON.stringify({ m: RM, grp: "ci校准甲", name: "覃冠霖", action: "ack" }) });
    const au1 = await jget("/api/kaoqin/review?m=" + RM), logA = await (await tokGet("/api/import/kaoqin/cal-log?month=" + RM)).json();
    const nAck = logA.items.filter((x) => x.kind === "name" && x.name === "缪旭尧" && x.raw === "缪旭皓" && x.how === "ack").length;
    const nAuto = logA.items.filter((x) => x.kind === "name" && x.name === "缪旭尧" && x.raw === "缪旭皓" && x.how === "auto").length;
    if (a1.ok && a2.ok && au0.auto.some((a) => a.name === "缪旭尧" && a.raw === "缪旭皓") && !au1.auto.some((a) => a.name === "缪旭尧") && nAck === 1 && nAuto === 1 && a404.status === 404)
      ok("「校」标：系统自动改过的名字，人确认名字没错后不再列（页面上点一下收起）；校准日志另记 how = ack、自动改的那条留着；重复点不重复记；没有被自动改过的名字 → 404");
    else fail("kq review ack", JSON.stringify({ a1, a2, s404: a404.status, before: au0.auto, after: au1.auto, nAck, nAuto }).slice(0, 600));
    // 撤销：整组替换前的存疑记录（连同「维持」的状态）一起恢复；导入之后改过格子的 → 冲突、不动
    const uf = (two) => ({ month: UM, teams: [{ grp: "ci撤销", people: [{ name: "宇文拓", days: two ? { "1": "？", "2": "？" } : { "1": "？" }, review: two ? { "1": rv(["Y3"]), "2": rv(["1"]) } : { "1": rv(["Y3"]) } }] }] });
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-rv-u1", data: uf(false) });
    await jpost("/api/kaoqin/review/keep", { m: UM, grp: "ci撤销", name: "宇文拓", d: 1 });
    const u2 = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-rv-u2", data: uf(true) });
    const vu1 = await jget("/api/kaoqin/review?m=" + UM);
    const un = await tokPost("/api/import/batches/" + ((u2.batch || {}).id) + "/undo", {});
    const vu2 = await jget("/api/kaoqin/review?m=" + UM), ku2 = await jget("/api/kaoqin/data?m=" + UM);
    const u3 = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-rv-u3", data: uf(true) });
    await jpost("/api/kaoqin/cell", { m: UM, grp: "ci撤销", name: "宇文拓", d: 2, code: "1" });
    const vu3 = await jget("/api/kaoqin/review?m=" + UM);
    const un3 = await tokPost("/api/import/batches/" + ((u3.batch || {}).id) + "/undo", {});
    const vu4 = await jget("/api/kaoqin/review?m=" + UM), ku4 = await jget("/api/kaoqin/data?m=" + UM);
    const ywt = (k) => JSON.stringify((person(k, "ci撤销", "宇文拓") || {}).days);
    if (u2.ok && vu1.items.length === 2 && un.ok && un.undone === 1 && !un.conflicts && vu2.items.length === 0 && vu2.auto.length === 0 && ywt(ku2) === JSON.stringify({ "1": "？" })
      && u3.ok && vu3.items.length === 1 && vu3.items[0].d === 1 && un3.ok === false && /又被改过/.test(un3.error || "") && vu4.items.length === 1 && ywt(ku4) === JSON.stringify({ "1": "？", "2": "1" }))
      ok("撤销导入批次：整组替换前的存疑记录（连同「维持」的状态）一起恢复；导入之后人改过格子的班组算冲突、整组不动（校准结果保留）");
    else fail("kq review undo", JSON.stringify({ u2: u2.ok, n1: vu1.items.length, un, n2: vu2.items.length, d2: ywt(ku2), u3: u3.ok, n3: vu3.items.map((x) => x.d), un3, n4: vu4.items.map((x) => x.d), d4: ywt(ku4) }).slice(0, 700));
    // 权限：只读账号不能下结论；没有「考勤统计 · 岗效报表」权限的令牌读不了校准日志；命令行工具 cal-log
    const vwKeep = await fetch(BASE + "/api/kaoqin/review/keep", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: JSON.stringify({ m: RM, grp: "ci校准甲", name: "皇甫恩", d: 4 }) });
    const vwName = await fetch(BASE + "/api/kaoqin/review/name", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: JSON.stringify({ m: RM, grp: "ci校准甲", name: "端木磊", action: "keep" }) });
    const noKq = await fetch(BASE + "/api/import/kaoqin/cal-log?month=" + RM, { headers: { Authorization: "Bearer " + scTk.token } });
    const cc = cli(["cal-log", "--month", RM]);
    const schRv = await (await tokGet("/api/import/schema")).json();
    const docRv = await (await fetch(BASE + "/api-docs.md")).text();
    if (vwKeep.status === 403 && vwName.status === 403 && noKq.status === 403 && cc.code === 0 && /考勤校准记录：共/.test(cc.out) && /人另外定的/.test(cc.out) && /人确认自动改的名字没错/.test(cc.out) && /缪旭皓/.test(cc.out) && /覃冠风/.test(cc.out)
      && /识别存疑的格子/.test(docRv) && /nameReview/.test(docRv) && /cal-log/.test(docRv) && schRv.modules.kaoqin.example.teams[0].people[0].review["1"].suggest.join() === "Y3,Y1")
      ok("权限与文档：只读账号不能下校准结论（403）；没勾选考勤板块的令牌读不了校准日志；tools/ledger-import.js cal-log 打印校准记录；接口文档 7.1 写明 review / nameReview / cal-log，示例带 review");
      else fail("kq review perms/docs", JSON.stringify({ vwKeep: vwKeep.status, vwName: vwName.status, noKq: noKq.status, cli: cc.code + " " + cc.out.slice(0, 300), ex: schRv.modules.kaoqin.example.teams[0].people[0] }).slice(0, 700));

    /* ===== 队伍管理：整队改名 / 并入 / 删除；勾选删除人员；删除前先备份、7 天内撤销；「队伍 / 班组要确认的人」整批处理。
       月份用 2099-11（历史）、2099-12（这个月，照 12 月线上的样子：队伍 + 工程 + 班组被写成一个名字） ===== */
    {
    const GM = "2099-12", GH = "2099-11";
    const g = async () => jget("/api/kaoqin/data?m=" + GM), rvw = async () => jget("/api/kaoqin/review?m=" + GM);
    const names = (d, t) => ((d.teams || []).find((x) => x.grp === t) || { people: [] }).people.map((p) => p.name).sort().join();
    const call = async (p, b, h) => { const r = await fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, h || hdr), body: JSON.stringify(b) }); let j = null; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
    const mvN = (v) => v.moves.map((m) => m.name).sort().join(), srt = (a) => JSON.stringify(a.slice().sort());
    const auditHas = (a, action, re) => a.logs.some((l) => l.action === action && re.test(l.detail || ""));
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-tm-hist", data: { month: GH, teams: [
      { grp: "ci坛丰", people: [{ name: "漆雕仁", bh: "501", banzu: "甲", gongcheng: "压出", gangwei: "主手", days: { "1": "Y1" } }, { name: "漆雕义", bh: "502", banzu: "甲", days: { "1": "Y1" } }, { name: "漆雕礼", bh: "503", banzu: "甲", days: { "1": "Y1" } }, { name: "亓官信", bh: "504", banzu: "乙", days: { "1": "Y1" } }] },
      { grp: "ci海潮", people: [{ name: "闻人恭", bh: "601", banzu: "丙", gongcheng: "压延", gangwei: "副手", days: { "1": "Y1" } }] }] } });
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-tm-cur", data: { month: GM, teams: [
      { grp: "ci坛丰钢压出A组", people: [{ name: "漆雕仁", days: { "1": "Y1", "2": "Y1", "3": "1" } }, { name: "漆雕义", days: { "1": "Y1" } }, { name: "漆雕礼", bh: "503", banzu: "甲", days: { "1": "Y1", "2": "H" } }, { name: "闻人恭", days: { "1": "Y3", "2": "Y3" } }] },
      { grp: "ci多余", people: [{ name: "东郭时", days: { "1": "Y1", "2": "Y3" } }] },
      { grp: "ci要删", people: [{ name: "南宫适", days: { "1": "1" } }, { name: "北宫酌", days: { "1": "2", "2": "？" }, review: { "2": rv(["休", "Y1"], { note: "像休息" }) } }] }] } });
    const a1 = await rvw(), a2 = await g();
    if (a1.ok && mvN(a1) === "漆雕义,漆雕仁,漆雕礼,闻人恭" && a1.teamsBefore && a1.teamsBefore.month === GH && a1.teamsBefore.teams.join() === "ci坛丰,ci海潮" && srt(a1.newTeams) === JSON.stringify(["ci坛丰钢压出A组", "ci多余", "ci要删"])
      && Array.isArray(a1.delUndo) && a1.delUndo.length === 0 && names(a2, "ci坛丰钢压出A组") === "漆雕义,漆雕仁,漆雕礼,闻人恭")
      ok("队伍管理之前：这个月 3 个队伍名都是新的（历史 2099-11 只有 ci坛丰、ci海潮），4 个人列在「队伍 / 班组和以前不一样」；备份清单 delUndo 是空的");
    else fail("kq team before", JSON.stringify({ ok: a1.ok, mv: mvN(a1), tb: a1.teamsBefore, nt: a1.newTeams, du: a1.delUndo, teams: a2.teams.map((t) => t.grp + ":" + t.people.map((p) => p.name).join("/")) }).slice(0, 700));
    // 整队改名：新名字这个月还没有
    const b1 = await call("/api/kaoqin/team", { m: GM, grp: "ci坛丰钢压出A组", action: "rename", to: "ci坛丰" }), b2 = await g(), b3 = await rvw();
    const brr = person(b2, "ci坛丰", "漆雕仁");
    if (b1.s === 200 && b1.j.ok && b1.j.people === 4 && b1.j.merged === false && names(b2, "ci坛丰") === "漆雕义,漆雕仁,漆雕礼,闻人恭" && !names(b2, "ci坛丰钢压出A组") && brr && brr.days["3"] === "1"
      && srt(b3.newTeams) === JSON.stringify(["ci多余", "ci要删"]) && mvN(b3) === "闻人恭" && auditHas(await jget("/api/admin/audit?limit=400"), "kaoqin_team_rename", /ci坛丰钢压出A组 → ci坛丰/))
      ok("整队改名（新名字这个月还没有）：人、班次格一起过去，「新队伍」标记没了；回到历史队伍名的人不再列在「队伍 / 班组和以前不一样」；记审计");
    else fail("kq team rename", JSON.stringify({ s: b1.s, j: b1.j, a: names(b2, "ci坛丰"), gone: !names(b2, "ci坛丰钢压出A组"), rr: brr, nt: b3.newTeams, mv: mvN(b3) }).slice(0, 600));
    // 全部改回去
    const c1 = await jpost("/api/kaoqin/review/moves", { m: GM, action: "back" }), c2 = await g(), c3 = await rvw(), lg3 = await (await tokGet("/api/import/kaoqin/cal-log?month=" + GM)).json(), au3 = await jget("/api/admin/audit?limit=400");
    const wr = person(c2, "ci海潮", "闻人恭");
    if (c1.ok && c1.n === 1 && !c1.merged && !c1.failed.length && wr && wr.banzu === "丙" && wr.gongcheng === "压延" && wr.gangwei === "副手" && wr.days["1"] === "Y3" && wr.days["2"] === "Y3" && !person(c2, "ci坛丰", "闻人恭")
      && mvN(c3) === "" && names(c2, "ci坛丰") === "漆雕义,漆雕仁,漆雕礼" && lg3.items.some((x) => x.kind === "move" && x.name === "闻人恭" && x.how === "manual" && x.result === "ci海潮|丙") && auditHas(au3, "kq_review_moves", /全部改回/))
      ok("「全部改回去」：一次把列着的人都挪回以前的队伍，班组 / 工程 / 岗位也照以前（班次格跟着走）；清单清空；校准日志、审计各记一笔");
    else fail("kq moves back", JSON.stringify({ c1, wr, mv: mvN(c3), a: names(c2, "ci坛丰"), log: lg3.items.map((x) => [x.kind, x.name, x.result, x.how]) }).slice(0, 600));
    // 全部没错；然后并进已有的队伍
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-tm-wrong", data: { month: GM, teams: [{ grp: "ci错队", people: [{ name: "亓官信", days: { "1": "Y1" } }] }] } });
    const d0 = await rvw(), d1 = await jpost("/api/kaoqin/review/moves", { m: GM, action: "keep" }), d2 = await rvw();
    const e1 = await call("/api/kaoqin/team", { m: GM, grp: "ci错队", action: "rename", to: "ci坛丰" }), e2 = await g();
    if (mvN(d0) === "亓官信" && d1.ok && d1.n === 1 && d2.moves.length === 0 && names(e2, "ci错队") === "" && e1.s === 200 && e1.j.ok && e1.j.merged === true && names(e2, "ci坛丰") === "亓官信,漆雕义,漆雕仁,漆雕礼" && person(e2, "ci坛丰", "亓官信").days["1"] === "Y1")
      ok("「全部没错」：整批确认，人留在现在的队伍、不再列；队伍并进已有的队伍：那边没有同名的，整队过去");
    else fail("kq moves keep/merge", JSON.stringify({ d0: mvN(d0), d1, d2: mvN(d2), e1, a: names(e2, "ci坛丰") }).slice(0, 500));
    // 并入时那边有同名的人 → 409、不动；同名处理掉以后能并
    await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-tm-dup", data: { month: GM, teams: [{ grp: "ci并队", people: [{ name: "南宫适", days: { "1": "Y3" } }, { name: "西郭衡", days: { "1": "H" } }] }] } });
    const f1 = await call("/api/kaoqin/team", { m: GM, grp: "ci并队", action: "rename", to: "ci要删" }), f2 = await g();
    const f3 = await jpost("/api/kaoqin/person", { m: GM, grp: "ci并队", name: "南宫适", action: "rename", newName: "南宫寅" });
    const f4 = await call("/api/kaoqin/team", { m: GM, grp: "ci并队", action: "rename", to: "ci要删" }), f5 = await g();
    const fy = person(f5, "ci要删", "南宫寅");
    if (f1.s === 409 && f1.j.ok === false && /同名的 1 人/.test(f1.j.error || "") && JSON.stringify(f1.j.dup) === JSON.stringify(["南宫适"]) && names(f2, "ci并队") === "南宫适,西郭衡" && names(f2, "ci要删") === "北宫酌,南宫适"
      && f3.ok && f4.s === 200 && f4.j.ok && f4.j.merged === true && names(f5, "ci并队") === "" && names(f5, "ci要删") === "北宫酌,南宫寅,南宫适,西郭衡" && fy && fy.days["1"] === "Y3" && person(f5, "ci要删", "西郭衡").days["1"] === "H")
      ok("并入已有的队伍：那边有同名的人 → 不动，409 并列出是谁；把同名处理掉（其中一行改名）以后能并，班次格都在");
    else fail("kq team merge dup", JSON.stringify({ f1, a1: names(f2, "ci并队"), b1: names(f2, "ci要删"), f3, f4, a2: names(f5, "ci并队"), b2: names(f5, "ci要删"), fy }).slice(0, 600));
    const v1 = await call("/api/kaoqin/team", { m: GM, grp: "ci要删", action: "rename", to: "" }), v2 = await call("/api/kaoqin/team", { m: GM, grp: "ci要删", action: "rename", to: "甲|乙" }), v3 = await call("/api/kaoqin/team", { m: GM, grp: "ci要删", action: "rename", to: "ci要删" });
    const v4 = await call("/api/kaoqin/team", { m: GM, grp: "ci没有这个队", action: "delete" }), v5 = await call("/api/kaoqin/team", { m: GM, grp: "ci要删", action: "xx" }), v6 = await call("/api/kaoqin/restore", { m: GM, id: "!" }), v7 = await call("/api/kaoqin/people/delete", { m: GM, people: [] });
    if (v1.s === 400 && v2.s === 400 && v3.s === 400 && v4.s === 404 && v5.s === 400 && v6.s === 400 && v7.s === 400 && names(await g(), "ci要删") === "北宫酌,南宫寅,南宫适,西郭衡")
      ok("参数不对都拦下（空名 / 带竖线 / 和现在一样 / 没有这个队伍 404 / 不认识的动作 / 撤销的编号不对 / 空名单），数据不动");
    else fail("kq team validate", [v1.s, v2.s, v3.s, v4.s, v5.s, v6.s, v7.s].join("/"));
    // 整队统一 班组 / 工程 → 删除整队（先备份）
    const h1 = await call("/api/kaoqin/team", { m: GM, grp: "ci要删", action: "rename", to: "ci新队", banzu: "丙", gongcheng: "压出", gangwei: "" }), h2 = await g(), h3 = await rvw();
    const four = ((h2.teams || []).find((t) => t.grp === "ci新队") || { people: [] }).people;
    if (h1.s === 200 && h1.j.ok && h1.j.merged === false && four.length === 4 && four.every((p) => p.banzu === "丙" && p.gongcheng === "压出" && !p.gangwei) && srt(h3.newTeams) === JSON.stringify(["ci多余", "ci新队"]) && !names(h2, "ci要删"))
      ok("整队改名时可以顺手把这一队所有人的 班组 / 工程 / 岗位 统一（留空的不改）");
    else fail("kq team unify", JSON.stringify({ h1, four, nt: h3.newTeams }).slice(0, 500));
    const i1 = await call("/api/kaoqin/team", { m: GM, grp: "ci新队", action: "delete" }), i2 = await g(), i3 = await rvw(), auI = await jget("/api/admin/audit?limit=400");
    if (i1.s === 200 && i1.j.ok && i1.j.people === 4 && i1.j.cells === 5 && i1.j.review === 1 && names(i2, "ci新队") === "" && (i2.teams || []).map((t) => t.grp).sort().join() === "ci坛丰,ci多余,ci海潮" && !it(i3, "ci新队", "北宫酌", 2) && i3.delUndo.length === 1
      && i3.delUndo[0].label === "队伍「ci新队」" && i3.delUndo[0].n === 4 && i3.delUndo[0].cells === 5 && i3.delUndo[0].review === 1 && i3.delUndo[0].id && i3.delUndo[0].at <= Date.now() && auditHas(auI, "kaoqin_team_del", /ci新队/))
      ok("删除整队：人和班次格、识别存疑记录一起删；GET /api/kaoqin/review 的 delUndo 列出这次删除（名字、人数、格数、几处识别存疑、时间），新的在前；记审计");
    else fail("kq team delete", JSON.stringify({ i1, teams: (i2.teams || []).map((t) => t.grp), du: i3.delUndo }).slice(0, 500));
    const ID_TEAM = i3.delUndo[0].id;
    // 勾选删除 → 撤销不盖掉后来填的；编号列的 × 走同一个接口，也能撤销
    const j1 = await call("/api/kaoqin/people/delete", { m: GM, people: [{ grp: "ci坛丰", name: "漆雕义" }, { grp: "ci海潮", name: "闻人恭" }, { grp: "ci没有", name: "无此人" }] }), j2 = await g(), j3 = await rvw(), auJ = await jget("/api/admin/audit?limit=400");
    await jpost("/api/kaoqin/person", { m: GM, grp: "ci海潮", name: "闻人恭", action: "add", banzu: "丙" });
    await jpost("/api/kaoqin/cell", { m: GM, grp: "ci海潮", name: "闻人恭", d: 1, code: "E" });
    const l1 = await jpost("/api/kaoqin/person", { m: GM, grp: "ci坛丰", name: "漆雕礼", action: "del" }), l2 = await rvw(), l3 = await g();
    const ID_SEL = j3.delUndo[0] && j3.delUndo[0].id, ID_ONE = l2.delUndo[0] && l2.delUndo[0].id;
    const m1 = await call("/api/kaoqin/restore", { m: GM, id: ID_ONE }), m2 = await g(), m3 = await rvw(), mAgain = await call("/api/kaoqin/restore", { m: GM, id: ID_ONE });
    const ml = person(m2, "ci坛丰", "漆雕礼");
    const n1 = await call("/api/kaoqin/restore", { m: GM, id: ID_SEL }), n2 = await g(), n3 = await rvw(), nw = person(n2, "ci海潮", "闻人恭");
    if (j1.s === 200 && j1.j.ok && j1.j.people === 2 && j1.j.cells === 3 && names(j2, "ci坛丰") === "亓官信,漆雕仁,漆雕礼" && names(j2, "ci海潮") === "" && j3.delUndo.length === 2 && j3.delUndo[0].label === "勾选的人员" && j3.delUndo[0].n === 2 && j3.delUndo[0].cells === 3
      && auditHas(auJ, "kaoqin_people_del", /漆雕义/) && auditHas(auJ, "kaoqin_people_del", /闻人恭/)
      && l1.ok && l1.people === 1 && l1.cells === 2 && names(l3, "ci坛丰") === "亓官信,漆雕仁" && l2.delUndo.length === 3 && l2.delUndo[0].label === "人员「漆雕礼」"
      && m1.s === 200 && m1.j.ok && m1.j.people === 1 && m1.j.cells === 2 && ml && ml.bh === "503" && ml.banzu === "甲" && ml.days["1"] === "Y1" && ml.days["2"] === "H" && m3.delUndo.length === 2 && mAgain.s === 404
      && n1.s === 200 && n1.j.ok && n1.j.people === 1 && n1.j.cells === 2 && n1.j.review === 0 && person(n2, "ci坛丰", "漆雕义").days["1"] === "Y1" && nw && nw.days["1"] === "E" && nw.days["2"] === "Y3" && n3.delUndo.length === 1)
      ok("删除勾选的人员（一次请求、不存在的忽略）和编号列的 × / 一次只删一个人：都先备份（delUndo 列出这次删除，审计带名字）；撤销 = 还缺的人补回来、只填还空着的格子（删掉之后又填的 E 不盖）、编号 / 班组照删之前；一次备份只能撤销一次（第二次 404）");
    else fail("kq people delete/restore", JSON.stringify({ j1, a: names(j2, "ci坛丰"), hz: names(j2, "ci海潮"), aj: [auditHas(auJ, "kaoqin_people_del", /漆雕义/), auditHas(auJ, "kaoqin_people_del", /闻人恭/)], yi: person(n2, "ci坛丰", "漆雕义"), du3: j3.delUndo, l1, duL: l2.delUndo.map((x) => x.label), m1, ml, mAgain: mAgain.s, duM: m3.delUndo.map((x) => x.label), n1, nw, duN: n3.delUndo.map((x) => x.label) }).slice(0, 1500));
    const o1 = await call("/api/kaoqin/restore", { m: GM, id: ID_TEAM }), o2 = await g(), o3 = await rvw(), auO = await jget("/api/admin/audit?limit=400");
    const o4 = (o2.teams || []).find((t) => t.grp === "ci新队");
    const o5 = it(o3, "ci新队", "北宫酌", 2), ocrop = await jget("/api/kaoqin/review/crop?m=" + GM + "&grp=" + encodeURIComponent("ci新队") + "&name=" + encodeURIComponent("北宫酌") + "&d=2");
    if (o1.s === 200 && o1.j.ok && o1.j.people === 4 && o1.j.cells === 5 && o1.j.review === 1 && o4 && o4.people.length === 4 && o4.people.every((p) => p.banzu === "丙" && p.gongcheng === "压出") && person(o2, "ci新队", "北宫酌").days["2"] === "？"
      && o5 && o5.hasCrop === true && /像休息/.test(o5.note) && ocrop.ok && ocrop.crop === CROP && o3.delUndo.length === 0 && auditHas(auO, "kaoqin_restore", /补回 4 人 \/ 5 格 \/ 1 处识别存疑/))
      ok("撤销删除整队：人和班次格按删之前的样子回来（整队统一过的班组、工程也在），带原图的识别存疑记录也回来（清单里带着裁片标记、取图接口取得到原图）；都撤销以后备份清单是空的；撤销记审计");
    else fail("kq team restore", JSON.stringify({ o1, team: o4 && o4.people.map((p) => [p.name, p.banzu, p.days]), o5, ocrop: ocrop.ok, du: o3.delUndo }).slice(0, 600));
    // 备份最多留最近 5 次：最旧的连内容一起清掉
    const delOne = (grp, name) => jpost("/api/kaoqin/people/delete", { m: GM, people: [{ grp, name }] });
    for (const n of ["南宫适", "南宫寅", "西郭衡", "北宫酌"]) await delOne("ci新队", n);
    await delOne("ci多余", "东郭时");
    const p1 = await rvw(), dataKey = "kaoqin_del_undo_" + GM + "_", lsI = await jget("/api/ls/get?keys=" + dataKey + ID_TEAM), lsL = await jget("/api/ls/get?keys=" + dataKey + p1.delUndo[0].id);
    if (p1.delUndo.length === 5 && !p1.delUndo.some((x) => x.id === ID_TEAM) && p1.delUndo.every((x) => /^人员「.+」$/.test(x.label) && x.n === 1) && lsI.ok && !(lsI.data || {})[dataKey + ID_TEAM] && lsL.data[dataKey + p1.delUndo[0].id])
      ok("备份最多留最近 5 次：第 6 次删除以后最旧的那次从清单里去掉、云端的内容一起清掉（还在清单里的内容取得到）");
    else fail("kq del undo max", JSON.stringify({ du: p1.delUndo.map((x) => [x.label, x.n]), old: lsI, newest: !!lsL.data[dataKey + (p1.delUndo[0] || { id: "" }).id] }).slice(0, 500));
    // 权限
    const vw = (p, b) => call(p, b, vwH);
    const q1 = await vw("/api/kaoqin/team", { m: GM, grp: "ci坛丰", action: "delete" }), q2 = await vw("/api/kaoqin/people/delete", { m: GM, people: [{ grp: "ci坛丰", name: "漆雕仁" }] }), q3 = await vw("/api/kaoqin/restore", { m: GM, id: ID_TEAM }), q4 = await vw("/api/kaoqin/review/moves", { m: GM, action: "back" });
    const q5 = await call("/api/kaoqin/review/moves", { m: GM, action: "keep" }, edH);
    if (q1.s === 403 && q2.s === 403 && q3.s === 403 && q4.s === 403 && names(await g(), "ci坛丰") === "亓官信,漆雕义,漆雕仁,漆雕礼" && q5.s === 200)
      ok("只读账号不能改队伍、删人、撤销、整批处理清单（403）；录入员可以");
    else fail("kq team perms", [q1.s, q2.s, q3.s, q4.s, q5.s].join("/"));
    const pg = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8"), rd = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    if (/function tmOpen\(/.test(pg) && /function undoDelete\(/.test(pg) && /async function rvMoveAllBack\(/.test(pg) && /function dpTeam\(/.test(pg) && /function sideKeysMove\(/.test(pg) && /api\/kaoqin\/people\/delete/.test(pg) && !/且不可撤销/.test(pg) && /队伍管理/.test(rd))
      ok("考勤页：「队伍管理」「撤销删除」「全部改回去」「删除人员（可多选，可按队伍选）」都在；删除的提示不再写「不可撤销」；README 有说明");
    else fail("kq team page", ["tmOpen", "undoDelete", "rvMoveAllBack", "dpTeam", "sideKeysMove"].filter((k) => !pg.includes(k)).join(",") + " readme=" + /队伍管理/.test(rd) + " old=" + /且不可撤销/.test(pg));
    }

    /* ===== 考勤导入「增量合并模式（mode: merge）」+ 令牌读取当月名单（GET /api/import/kaoqin/state）=====
       月份用 2098-06，和上面互不干扰 */
    {
    const MM = "2098-06";
    const CROP = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const rv1 = (s, note) => ({ suggest: s, note: note || "待看", crop: CROP, box: [10, 10, 50, 50], page: 1 });
    const stGet = async (m) => (await tokGet("/api/import/kaoqin/state?month=" + m)).json();
    const mPerson = (st, g, n) => ((st.teams || []).find((t) => t.grp === g) || { people: [] }).people.find((p) => p.name === n);

    // 1. 空月、格式校验、权限
    const s0 = await stGet(MM), sBad = await tokGet("/api/import/kaoqin/state?month=bad");
    const sNo = await fetch(BASE + "/api/import/kaoqin/state?month=" + MM, { headers: { Authorization: "Bearer " + scTk.token } });
    if (s0.ok && s0.month === MM && s0.daysInMonth === 30 && !s0.teams.length && s0.counts.people === 0 && sBad.status === 400 && sNo.status === 403)
      ok("GET /api/import/kaoqin/state：空月正常返回；月份格式不对 400；没勾选考勤板块的令牌 403");
    else fail("kq state empty/perm", JSON.stringify({ s0, sBad: sBad.status, sNo: sNo.status }).slice(0, 400));

    // 2. 造底数据：两个队伍，含 1 格已校准(done)、1 格维持(keep)、1 格待校准(pending)、1 个经姓名存疑改过名的人
    const seed = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kqm-seed", data: { month: MM, teams: [
      { grp: "ci合甲", people: [
        { name: "百里奚", bh: "11", banzu: "A", days: { "1": "Y1", "2": "？", "3": "？", "4": "？" },
          review: { "2": rv1(["Y3", "Y1"]), "3": rv1(["休"]), "4": rv1(["1"]) } },
        { name: "公孙衍", bh: "12", days: { "1": "Y3" } },
        { name: "吴翠永梅", bh: "13", banzu: "B", days: { "1": "Y1" }, nameReview: rv1(["吴翠梅"], "字看不清") },
      ] },
      { grp: "ci合乙", people: [{ name: "司马错", bh: "21", days: { "1": "休", "2": "Y1" } }] },
    ] } });
    await jpost("/api/kaoqin/cell", { m: MM, grp: "ci合甲", name: "百里奚", d: 2, code: "Y3" });        // 校准 → done
    await jpost("/api/kaoqin/review/keep", { m: MM, grp: "ci合甲", name: "百里奚", d: 3 });            // 维持 → keep
    await jpost("/api/kaoqin/review/name", { m: MM, grp: "ci合甲", name: "吴翠永梅", action: "pick", toName: "吴翠梅" });
    const s1 = await stGet(MM), bl = mPerson(s1, "ci合甲", "百里奚");
    const cliSt = cli(["kaoqin-state", "--month", MM]), cliStJ = cli(["kaoqin-state", "--month", MM, "--json"]);
    let parsedSt = null; try { parsedSt = JSON.parse(cliStJ.out); } catch (e) {}
    if (seed.ok && s1.ok && s1.counts.people === 4 && s1.counts.cells === 8 && s1.counts.pendingCells === 1 && s1.counts.pendingNames === 0
      && bl && bl.rv["2"] === "done" && bl.rv["3"] === "keep" && bl.rv["4"] === "pending" && !JSON.stringify(s1).includes("data:image/")
      && mPerson(s1, "ci合甲", "吴翠梅") && s1.pending.length === 1 && s1.pending[0].d === 4
      && cliSt.code === 0 && /4 人 · 8 格/.test(cliSt.out) && /ci合甲/.test(cliSt.out) && cliStJ.code === 0 && parsedSt && parsedSt.counts.people === 4)
      ok("GET /api/import/kaoqin/state 与 tools/ledger-import.js kaoqin-state：返回全月名单、已录考勤格、存疑状态（done / keep / pending）且不带原图；--json 输出完整结构");
    else fail("kq state full", JSON.stringify({ seed: seed.ok, c: s1.counts, bl, pend: s1.pending, cli: cliSt.code + " " + cliSt.out.slice(0, 200), js: cliStJ.code + " " + !!parsedSt }).slice(0, 700));

    // 3. 参数校验：非法 mode / force 不在 days / 文件里班组名重复
    const badMode = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "bad", data: { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "5": "Y1" } }] }] } });
    const badForce = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "5": "Y1" }, force: ["6"] }] }] } });
    const dupGrp = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "5": "Y1" } }] }, { grp: "ci合甲", people: [{ name: "公孙衍", days: { "5": "Y3" } }] }] } });
    if (badMode.ok === false && /mode 只能写/.test((badMode.errors || []).join("|"))
      && badForce.ok === false && /force 里的 6 不在 days/.test((badForce.errors || []).join("|"))
      && dupGrp.ok === false && /出现了不止一次/.test((dupGrp.errors || []).join("|")))
      ok("增量合并校验：非法 mode、force 指向 days 外、同一班组在文件里重复出现均 400 拦下");
    else fail("kq merge validation", JSON.stringify({ badMode, badForce, dupGrp }).slice(0, 600));

    // 4. 增量合并预览与写入：不删未传人/队、不清未传日子、人员信息只补空、已有格未写 force 进 skipped、人改过名自动对上、新人带原图正常入库
    const mPayload = { month: MM, teams: [{ grp: "ci合甲", people: [
      { name: "百里奚", bh: "99", banzu: "C", gongcheng: "压出", days: { "1": "Y3", "2": "Y1", "5": "Y1", "6": "？" }, review: { "6": rv1(["Y1", "休"]) } },
      { name: "吴翠永梅", days: { "5": "Y3" }, nameReview: rv1(["吴翠梅"]) },
      { name: "新来客", bh: "14", banzu: "A", days: { "5": "1", "6": "？" }, review: { "6": rv1(["Y3"]) } },
    ] }] };
    const mpv = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: mPayload });
    const mcm = await tokPost("/api/import/kaoqin", { dryRun: false, mode: "merge", batchKey: "ci-kqm-1", expectBase: mpv.base, data: mPayload });
    const s2 = await stGet(MM), bl2 = mPerson(s2, "ci合甲", "百里奚"), wc2 = mPerson(s2, "ci合甲", "吴翠梅"), xl2 = mPerson(s2, "ci合甲", "新来客");
    const sk1 = (mpv.skipped || []).find((x) => x.name === "百里奚" && x.d === 1);
    const sk2 = (mpv.skipped || []).find((x) => x.name === "百里奚" && x.d === 2);
    if (mpv.ok && mpv.mode === "merge" && mpv.summary.addPeople === 1 && mpv.summary.removePeople === 0 && mpv.summary.removeCells === 0
      && mpv.summary.addCells === 5 && mpv.summary.updCells === 0 && mpv.summary.skipCells === 2 && mpv.summary.infoUpd === 1 && mpv.summary.review === 2
      && sk1 && sk1.have === "Y1" && sk1.got === "Y3" && sk1.why === "" && sk2 && sk2.have === "Y3" && sk2.got === "Y1" && sk2.why === "calibrated"
      && (mpv.warnings || []).some((w) => /已经被改名为「吴翠梅」/.test(w))
      && mcm.ok && mcm.changed && s2.counts.people === 5 && mPerson(s2, "ci合甲", "公孙衍") && mPerson(s2, "ci合乙", "司马错")
      && bl2.bh === "11" && bl2.banzu === "A" && bl2.gongcheng === "压出" && bl2.days["1"] === "Y1" && bl2.days["2"] === "Y3" && bl2.days["5"] === "Y1" && bl2.days["6"] === "？" && bl2.rv["6"] === "pending"
      && wc2 && wc2.days["1"] === "Y1" && wc2.days["5"] === "Y3" && !mPerson(s2, "ci合甲", "吴翠永梅")
      && xl2 && xl2.days["5"] === "1" && xl2.days["6"] === "？" && xl2.rv["6"] === "pending")
      ok("增量合并核心规则：不删未传人/队、不清未传日子、人员信息只补空、已有格未写 force 进 skipped（标出人校准过）、本月改过名自动对上、新人与原图正常入库");
    else fail("kq merge core", JSON.stringify({ mpv: mpv && { ok: mpv.ok, s: mpv.summary, sk: mpv.skipped, w: mpv.warnings }, mcm: mcm && { ok: mcm.ok, err: mcm.error }, c: s2.counts, bl2, wc2, xl2 }).slice(0, 900));

    // 5. force 显式覆盖 + 人校准过/维持过的格即使 force 也 400 拦下 + expectBase 挡住预览后被人改过
    const fCal = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "2": "Y1" }, force: ["2"] }] }] } });
    const fKeep = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "3": "Y1" }, force: ["3"] }] }] } });
    const fOkData = { month: MM, teams: [{ grp: "ci合甲", people: [{ name: "百里奚", days: { "1": "Y3", "4": "1" }, force: ["1", "4"] }] }] };
    const fPv = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: fOkData });
    await jpost("/api/kaoqin/cell", { m: MM, grp: "ci合甲", name: "百里奚", d: 1, code: "休" });        // 预览后有人在页面改了 1 号
    const fStale = await tokPost("/api/import/kaoqin", { dryRun: false, mode: "merge", batchKey: "ci-kqm-stale", expectBase: fPv.base, data: fOkData });
    const fPv2 = await tokPost("/api/import/kaoqin", { dryRun: true, mode: "merge", data: fOkData });
    const fCm = await tokPost("/api/import/kaoqin", { dryRun: false, mode: "merge", batchKey: "ci-kqm-force", expectBase: fPv2.base, data: fOkData });
    const s3 = await stGet(MM), bl3 = mPerson(s3, "ci合甲", "百里奚");
    if (fCal.ok === false && /校准过的/.test((fCal.errors || []).join("|"))
      && fKeep.ok === false && /校准过的/.test((fKeep.errors || []).join("|"))
      && fStale.ok === false && fStale.code === "stale"
      && fCm.ok && fCm.summary.updCells === 2 && bl3.days["1"] === "Y3" && bl3.days["4"] === "1" && !bl3.rv["4"])
      ok("增量合并 force：普通格与 AI 待校准格可用 force 覆盖；人校准过 / 维持「？」的格写 force 也 400 拦下；预览后格子在页面被改过时 expectBase 返回 409 stale");
    else fail("kq merge force", JSON.stringify({ fCal, fKeep, fStale, fCm, bl3 }).slice(0, 700));

    // 6. 按格撤销：同队伍里别人改了其它格不影响撤销；本批写入的某格后来被改过 → 仅那一格计冲突保留，其余照常恢复
    await jpost("/api/kaoqin/cell", { m: MM, grp: "ci合甲", name: "公孙衍", d: 9, code: "H" });         // 同队伍另一人改了格
    await jpost("/api/kaoqin/cell", { m: MM, grp: "ci合甲", name: "百里奚", d: 5, code: "休" });        // 本批 mcm 写的 5 号后来被人改过
    const unM = await tokPost("/api/import/batches/" + mcm.batch.id + "/undo", {});
    const s4 = await stGet(MM), bl4 = mPerson(s4, "ci合甲", "百里奚");
    const unF = await tokPost("/api/import/batches/" + fCm.batch.id + "/undo", {});
    const s5 = await stGet(MM), bl5 = mPerson(s5, "ci合甲", "百里奚");
    if (unM.ok && unM.undone >= 5 && unM.conflicts === 1
      && bl4.days["5"] === "休" && !bl4.days["6"] && !bl4.rv["6"] && bl4.gongcheng === null
      && !mPerson(s4, "ci合甲", "吴翠梅").days["5"] && !mPerson(s4, "ci合甲", "新来客")
      && mPerson(s4, "ci合甲", "公孙衍").days["9"] === "H"
      && unF.ok && unF.undone === 2 && !unF.conflicts && bl5.days["1"] === "休" && bl5.days["4"] === "？" && bl5.rv["4"] === "pending")
      ok("增量合并按格撤销：同队伍里别人改的格不受影响；本批里被页面改过的 1 格保留并计冲突，其余格子 / 补空信息 / 新增人员 / 存疑记录正常撤销；force 覆盖撤销时连原待校准记录一起恢复");
    else fail("kq merge undo", JSON.stringify({ unM, bl4, wc4: mPerson(s4, "ci合甲", "吴翠梅"), xl4: mPerson(s4, "ci合甲", "新来客"), gs4: mPerson(s4, "ci合甲", "公孙衍"), unF, bl5 }).slice(0, 900));

    // 7. 命令行工具 preview/commit --mode merge + 接口文档检查
    const mFile = path.join(tmp, "kq-merge.json");
    fs.writeFileSync(mFile, JSON.stringify({ module: "kaoqin", note: "命令行增量补录", data: { month: MM, teams: [{ grp: "ci合乙", people: [{ name: "司马错", days: { "1": "Y3", "7": "Y1" } }] }] } }), "utf8");
    const cPv = cli(["preview", mFile, "--mode", "merge"]);
    const cCm = cli(["commit", mFile, "--mode", "merge", "--yes"]);
    const s6 = await stGet(MM), sm6 = mPerson(s6, "ci合乙", "司马错");
    const docMerge = await (await fetch(BASE + "/api-docs.md")).text();
    if (cPv.code === 0 && /增量合并/.test(cPv.out) && /\[未动\]/.test(cPv.out) && /司马错 1日/.test(cPv.out)
      && cCm.code === 0 && /已写入/.test(cCm.out) && sm6.days["1"] === "休" && sm6.days["2"] === "Y1" && sm6.days["7"] === "Y1"
      && /kaoqin-state/.test(docMerge) && /mode.*merge/.test(docMerge) && /skipped/.test(docMerge) && /force/.test(docMerge))
      ok("tools/ledger-import.js preview/commit --mode merge 与接口文档 7.1（增量合并 / kaoqin-state / skipped / force）均齐备");
    else fail("kq merge cli/docs", JSON.stringify({ cPv: cPv.code + " " + cPv.out.slice(0, 300), cCm: cCm.code + " " + cCm.out.slice(0, 300), sm6 }).slice(0, 700));
    }

    /* ===== 在职名单跨月顺延 + 标记离职 + 每月离职清单（意见 #6-1）=====
       上个月 2098-08、新月份 2098-09，和上面的互不干扰 */
    {
    const PM = "2098-08", NM = "2098-09";
    const call = async (p, b, h) => { const r = await fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, h || hdr), body: JSON.stringify(b) }); let j = null; try { j = await r.json(); } catch (e) {} return { s: r.status, j }; };
    const data = async (m) => (await jget("/api/kaoqin/data?m=" + m));
    const lvOf = (list, g, n) => (list || []).find((x) => x.grp === g && x.name === n) || null;
    const names = (d, g) => ((d.teams || []).find((t) => t.grp === g) || { people: [] }).people.map((p) => p.name).join(",");
    const first = (d, g) => ((d.teams || []).find((t) => t.grp === g) || { people: [{}] }).people[0] || {};

    // 1. 表上写了 离职 / 旷离 / 开除 / 调走 的自动进当月离职清单（取最早一天）；「调岗」不进
    const seed = await tokPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-kq-ro-seed", data: { month: PM, teams: [
      { grp: "ci顺甲", people: [
        { name: "管仲", bh: "1", banzu: "一班", gongcheng: "压出", gangwei: "主手", days: { "1": "Y1", "2": "Y1", "3": "离职", "6": "离职" } },
        { name: "鲍叔牙", bh: "2", banzu: "一班", days: { "1": "调岗", "2": "Y3" } },
        { name: "晏婴", bh: "3", banzu: "二班", days: { "1": "旷离" } },
        { name: "田穰苴", bh: "4", days: { "5": "开除" } },
        { name: "孙武", bh: "5", days: { "1": "调走" } },
        { name: "伍子胥", bh: "6", banzu: "三班", days: { "1": "Y1" } },
      ] },
      { grp: "ci顺乙", people: [{ name: "范蠡", bh: "7", days: { "1": "Y1" } }, { name: "西施", bh: "8", days: { "2": "Y3" } }] },
    ] } });
    const d0 = await data(PM), l0 = await jget("/api/kaoqin/leaves?m=" + PM), st0 = await (await tokGet("/api/import/kaoqin/state?month=" + PM)).json();
    const gz0 = lvOf(d0.leaves, "ci顺甲", "管仲"), ys0 = lvOf(d0.leaves, "ci顺甲", "晏婴");
    if (seed.ok && d0.ok && (d0.leaves || []).length === 4 && gz0 && gz0.source === "cell" && gz0.reason === "离职" && gz0.leaveDate === PM + "-03" && gz0.cellDate === PM + "-03" && gz0.banzu === "一班" && gz0.gongcheng === "压出"
      && ys0 && ys0.reason === "旷离" && lvOf(d0.leaves, "ci顺甲", "田穰苴").reason === "开除" && lvOf(d0.leaves, "ci顺甲", "孙武").reason === "调走"
      && !lvOf(d0.leaves, "ci顺甲", "鲍叔牙") && d0.canRollover === null && d0.rollover === null && l0.ok && l0.items.length === 4 && st0.leaves.length === 4)
      ok("离职清单（表上自动认定）：考勤格里写了 离职 / 旷离 / 开除 / 调走 的人进当月清单，离职日期取最早的一天；「调岗」不进；GET /api/kaoqin/data、/api/kaoqin/leaves、令牌 kaoqin-state 都带 leaves；已有名单的月份没有顺延入口");
    else fail("kq leaves from cells", JSON.stringify({ seed: seed.ok, lv: d0.leaves, cr: d0.canRollover, n: l0.items && l0.items.length, st: st0.leaves && st0.leaves.length }).slice(0, 700));

    // 2. 手动标记：名单里的人（信息自动带出）、名单里没有的人、和表上记号并存时以手动为准；原因 / 日期校验
    const mk = (b, h) => call("/api/kaoqin/leave", Object.assign({ m: PM }, b), h);
    const a1 = await mk({ grp: "ci顺甲", name: "伍子胥", reason: "离职", leaveDate: PM + "-20", note: "回老家" });
    const a2 = await mk({ grp: "ci顺甲", name: "没上表的人", reason: "离职", leaveDate: PM + "-01", banzu: "一班" });
    const a3 = await mk({ grp: "ci顺甲", name: "管仲", reason: "离职", leaveDate: PM + "-02", note: "2 号最后一天" });
    const bad1 = await mk({ grp: "ci顺甲", name: "鲍叔牙", reason: "调岗" }), bad2 = await mk({ grp: "ci顺甲", name: "鲍叔牙", reason: "离职", leaveDate: "2098-09-01" }), bad3 = await mk({ grp: "", name: "", reason: "离职" });
    const bad4 = await mk({ grp: "ci顺甲", name: "鲍叔牙", reason: "离职", leaveDate: PM + "-99" }), bad5 = await mk({ grp: "ci顺甲\u0001x", name: "鲍叔牙", reason: "离职" }), bad6 = await mk({ grp: "ci顺甲", name: "鲍叔牙", reason: "离职", leaveDate: PM + "-32" });
    const d1 = await data(PM), wx1 = lvOf(d1.leaves, "ci顺甲", "伍子胥"), ns1 = lvOf(d1.leaves, "ci顺甲", "没上表的人"), gz1 = lvOf(d1.leaves, "ci顺甲", "管仲");
    if (a1.s === 200 && a1.j.ok && a2.s === 200 && a3.s === 200 && bad1.s === 400 && bad2.s === 400 && bad3.s === 400 && bad4.s === 400 && bad5.s === 400 && bad6.s === 400 && !lvOf(d1.leaves, "ci顺甲", "鲍叔牙")
      && d1.leaves.length === 6 && wx1 && wx1.source === "manual" && wx1.banzu === "三班" && wx1.leaveDate === PM + "-20" && wx1.note === "回老家" && !!wx1.by
      && ns1 && ns1.source === "manual" && ns1.banzu === "一班"
      && gz1 && gz1.source === "manual" && gz1.fromCell === true && gz1.cellDate === PM + "-03" && gz1.cellCode === "离职" && gz1.leaveDate === PM + "-02")
      ok("手动标记离职：名单里的人信息自动带出；名单里没有的人（月初就离职）也能标；和表上记号并存时以手动为准（表上记号留着）；原因只能是 离职 / 旷离 / 开除 / 调走、日期必须是本月里真实存在的一天、队伍姓名不能带控制字符，否则 400");
    else fail("kq leave manual", JSON.stringify({ a1: a1.s + "/" + (a1.j && a1.j.ok), a2: a2.s, a3: a3.s, bad: [bad1.s, bad2.s, bad3.s, bad4.s, bad5.s, bad6.s], wx1, ns1, gz1, n: d1.leaves && d1.leaves.length }).slice(0, 800));

    // 3. 新月份（还没有名单）：只读接口告诉页面能顺延多少人（跳过离职的），本身不写库——过期的删除备份只过滤、不顺手删
    const duK = "kaoqin_del_undo_" + NM, duD = duK + "_ciold";
    await jpost("/api/ls/put", { k: duK, v: JSON.stringify({ list: [{ id: "ciold", at: Date.now() - 8 * 864e5, n: 1, cells: 0, label: "ci 过期的备份" }] }) });
    await jpost("/api/ls/put", { k: duD, v: "{}" });
    const d2 = await data(NM), duAfter = await jget("/api/ls/get?keys=" + duK + "," + duD);
    const duKept = !!(duAfter.data && duAfter.data[duK] && duAfter.data[duD]);
    if (d2.ok && !(d2.teams || []).length && d2.canRollover && d2.canRollover.fromMonth === PM && d2.canRollover.activeCount === 3 && d2.canRollover.leaveCount === 5 && d2.canRollover.auto === true && d2.rollover === null && duKept)
      ok("新月份 GET /api/kaoqin/data：返回「可从上个月顺延 N 人、跳过离职 M 人、可自动顺延」，本身不写库（名单仍为空，过期的删除备份也没被顺手清掉）；「调岗」的人算在职、名单外的手动标记不计入上个月人数");
    else fail("kq rollover info", JSON.stringify({ teams: (d2.teams || []).length, cr: d2.canRollover, ro: d2.rollover, duKept }).slice(0, 400));

    // 4. 权限：只读账号不能标记 / 撤销标记 / 顺延 / 撤销顺延
    const p1 = await mk({ grp: "ci顺甲", name: "鲍叔牙", reason: "离职" }, vwH), p2 = await call("/api/kaoqin/leave/delete", { m: PM, grp: "ci顺甲", name: "伍子胥" }, vwH);
    const p3 = await call("/api/kaoqin/rollover", { m: NM, auto: true }, vwH), p4 = await call("/api/kaoqin/rollover/undo", { m: NM }, vwH);
    if (p1.s === 403 && p2.s === 403 && p3.s === 403 && p4.s === 403 && !lvOf((await data(PM)).leaves, "ci顺甲", "鲍叔牙") && (await data(NM)).canRollover.auto === true)
      ok("只读账号不能标记离职 / 撤销标记 / 顺延 / 撤销顺延（403，数据没动）");
    else fail("kq rollover perms", [p1.s, p2.s, p3.s, p4.s].join("/"));

    // 5. 顺延：只带在职人员、保留队伍 / 班组 / 编号、不带考勤格；重复顺延拦下；撤销后名单清空、不再自动顺延
    const ro1 = await call("/api/kaoqin/rollover", { m: NM, auto: true }, edH);
    const d3 = await data(NM), bs3 = first(d3, "ci顺甲");
    const ro2 = await call("/api/kaoqin/rollover", { m: NM }, edH), ro2a = await call("/api/kaoqin/rollover", { m: NM, auto: true }, edH);
    const un1 = await call("/api/kaoqin/rollover/undo", { m: NM }, edH);
    const d4 = await data(NM), ro3 = await call("/api/kaoqin/rollover", { m: NM, auto: true }, edH), un2 = await call("/api/kaoqin/rollover/undo", { m: NM }, edH);
    const d5 = await data(NM);
    if (ro1.s === 200 && ro1.j.ok && ro1.j.people === 3 && ro1.j.skippedLeave === 5 && ro1.j.fromMonth === PM
      && d3.teams.length === 2 && names(d3, "ci顺甲") === "鲍叔牙" && names(d3, "ci顺乙") === "范蠡,西施" && bs3.bh === "2" && bs3.banzu === "一班" && Object.keys(bs3.days).length === 0
      && d3.rollover && d3.rollover.state === "done" && d3.rollover.nPeople === 3 && d3.rollover.nSkipped === 5 && d3.rollover.canUndo === true && d3.canRollover === null
      && ro2.s === 409 && ro2a.s === 200 && ro2a.j.skipped === true
      && un1.s === 200 && un1.j.removed === 3 && !(d4.teams || []).length && d4.rollover.state === "undone" && d4.canRollover && d4.canRollover.auto === false && d4.canRollover.activeCount === 3
      && ro3.s === 200 && ro3.j.skipped === true && !(d5.teams || []).length && un2.s === 404)
      ok("跨月顺延：只带在职人员（跳过离职 5 人，「调岗」的照常带），队伍 / 班组 / 编号保留、不带考勤格；已有名单再顺延 409；撤销只移除没录考勤的人，撤销后名单清空、不再自动顺延（可手动）、没有可撤销的记录时 404");
    else fail("kq rollover do/undo", JSON.stringify({ ro1: ro1.s + "/" + JSON.stringify(ro1.j).slice(0, 120), bs3, ro: d3.rollover, ro2: ro2.s, ro2a: ro2a.j, un1: un1.j, d4: { n: (d4.teams || []).length, ro: d4.rollover, cr: d4.canRollover }, ro3: ro3.j, un2: un2.s }).slice(0, 900));

    // 6. 顺延后录了考勤再撤销：已录考勤的人保留；手动顺延可用；顺延来的人改名 / 所在队伍改名，手动离职标记跟着走
    const ro4 = await call("/api/kaoqin/rollover", { m: NM }, edH);
    await jpost("/api/kaoqin/cell", { m: NM, grp: "ci顺甲", name: "鲍叔牙", d: 1, code: "Y1" }, edH);
    const un3 = await call("/api/kaoqin/rollover/undo", { m: NM }, edH);
    const d6 = await data(NM);
    const a4 = await call("/api/kaoqin/leave", { m: NM, grp: "ci顺甲", name: "鲍叔牙", reason: "调走", leaveDate: NM + "-02" }, edH);
    const rn = await jpost("/api/kaoqin/person", { m: NM, grp: "ci顺甲", name: "鲍叔牙", action: "rename", newName: "鲍叔" });
    const d7 = await data(NM);
    const tn = await jpost("/api/kaoqin/team", { m: PM, grp: "ci顺甲", action: "rename", to: "ci顺丙" });
    const d8 = await data(PM);
    const del1 = await call("/api/kaoqin/leave/delete", { m: PM, grp: "ci顺丙", name: "管仲" }), del2 = await call("/api/kaoqin/leave/delete", { m: PM, grp: "ci顺丙", name: "管仲" });
    const d9 = await data(PM);
    if (ro4.s === 200 && un3.s === 200 && un3.j.removed === 2 && un3.j.kept === 1 && names(d6, "ci顺甲") === "鲍叔牙" && d6.rollover.canUndo === false && Object.keys(first(d6, "ci顺甲").days).length === 1
      && a4.s === 200 && rn.ok && lvOf(d7.leaves, "ci顺甲", "鲍叔") && lvOf(d7.leaves, "ci顺甲", "鲍叔").reason === "调走" && !lvOf(d7.leaves, "ci顺甲", "鲍叔牙")
      && tn.ok && lvOf(d8.leaves, "ci顺丙", "管仲") && lvOf(d8.leaves, "ci顺丙", "没上表的人") && lvOf(d8.leaves, "ci顺丙", "晏婴") && !lvOf(d8.leaves, "ci顺甲", "管仲")
      && del1.s === 200 && del1.j.items.length === 6 && lvOf(del1.j.items, "ci顺丙", "管仲").source === "cell" && del2.s === 404 && d9.leaves.length === 6)
      ok("顺延后录了考勤再撤销：已录考勤的人保留（横条不再提供整体撤销）；手动顺延可用；顺延来的人改名、所在队伍改名（含名单外的手动标记）后离职标记跟着走；撤销手动标记后表上记号的回到「考勤表」来源，再撤销 404");
    else fail("kq rollover keep / rename", JSON.stringify({ ro4: ro4.s, un3: un3.j, d6n: names(d6, "ci顺甲"), a4: a4.s, rn: rn.ok, tn: tn.ok, l7: d7.leaves, l8: d8.leaves.map((x) => x.grp + "/" + x.name), del1: del1.s, del2: del2.s }).slice(0, 900));

    // 7. 页面与说明
    const pg2 = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8"), rd2 = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    if (/function renderLeave\(/.test(pg2) && /function openLeaveModal\(/.test(pg2) && /function exportLeavesCsv\(/.test(pg2) && /function renderRoBar\(/.test(pg2) && /function undoRollover\(/.test(pg2)
      && /id="v-leave"/.test(pg2) && /canRollover\.auto && MON <= curMonth\(\) && !AN_RO && !RO_AUTO_TRIED/.test(pg2) && /MON > curMonth\(\)/.test(pg2) && /\/api\/kaoqin\/rollover\/undo/.test(pg2) && /\/api\/kaoqin\/leave\/delete/.test(pg2) && /离职人员/.test(rd2) && /顺延/.test(rd2) && /提前点开下个月不自动/.test(rd2))
      ok("考勤页：「离职人员」页（清单 / 标记 / 导出 CSV）、顺延横条（撤销）、空白新月份自动顺延（只在这个月到了以后）都在；README 有说明");
    else fail("kq rollover page", ["renderLeave", "openLeaveModal", "exportLeavesCsv", "renderRoBar", "undoRollover", "v-leave"].filter((k) => !pg2.includes(k)).join(",") + " readme=" + /顺延/.test(rd2) + " guard=" + /MON <= curMonth\(\)/.test(pg2));
    }
    }

    /* ===== 异常出勤查询「连续没记录」（意见 #6-2）：纯前端规则——把页面里的规则函数取出来在 Node 里跑 ===== */
    {
    const src = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8"), rd0 = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const grab = (name) => { const i = src.indexOf("function " + name + "("); if (i < 0) return ""; const j = src.indexOf("\n}\n", i); return j < 0 ? "" : src.slice(i, j + 3); };   // 顶层函数：到行首的 } 为止
    const MM2 = "2026-10";
    const leaves = { "甲队|月中走": { leaveDate: MM2 + "-12" }, "甲队|月首走": { leaveDate: MM2 + "-02" }, "甲队|没填日期": { leaveDate: "" },
      "甲队|表上离职": { leaveDate: MM2 + "-12" }, "甲队|离职前空五天": { leaveDate: MM2 + "-11" } };                     // 页面里的 LEAVES 含表上记号自动认定的（离职日期 = 最早的那一格）
    const mk = (mon) => new Function("MON", "NDAY", "XLDAYS", "leaveOf", grab("missRefDay") + grab("missScan") + "return { missRefDay, missScan };")(mon, 31, { [MM2]: { "甲队|全空有表": 22 } }, (g, n) => leaves[g + "|" + n] || null);
    const miss = mk(MM2);
    const P = (name, days, grp) => ({ grp: grp || "甲队", name, banzu: "", gongcheng: "", days: days || {} });
    const rng = (a, b, ex) => { const d = {}; for (let i = a; i <= b; i++) d[String(i)] = "Y1"; return Object.assign(d, ex || {}); };
    const ps = [P("全空"), P("全空有表"), P("月首走"), P("没填日期"), P("月中走", rng(1, 10)), P("十号来", rng(10, 31)), P("中间空四天", rng(1, 5, rng(10, 31))), P("两段", rng(1, 3, rng(7, 7, rng(11, 31)))),
      P("只空两天", rng(1, 5, rng(8, 31))), P("写的是休", rng(1, 31, Object.fromEntries(Array.from({ length: 31 }, (_, i) => [String(i + 1), i % 2 ? "Y1" : "休"])))), P("表上离职", rng(1, 10, { "12": "离职" })), P("离职前空五天", rng(1, 5, { "11": "离职" })), P("乙尾", rng(1, 20), "乙队")];
    const line = (m) => m.kind + ":" + m.p.name + ":" + m.runs.map((r) => r.a + "-" + r.b).join(",") + ":" + m.max;
    const r3 = miss.missScan(ps, 3).map(line).join(" "), r5 = miss.missScan(ps, 5).map(line).join(" "), r7 = miss.missScan(ps, 7).map(line).join(" ");
    const fut = mk("2999-01");
    if (grab("missScan") && grab("missRefDay") && miss.missRefDay() === 31
      && r3 === "all:没填日期:1-31:31 all:全空:1-31:31 mid:离职前空五天:6-10:5 mid:中间空四天:6-9:4 mid:两段:4-6,8-10:3 tail:乙尾:21-31:11"
      && r5 === "all:没填日期:1-31:31 all:全空:1-31:31 mid:离职前空五天:6-10:5 tail:乙尾:21-31:11"
      && r7 === "all:没填日期:1-31:31 all:全空:1-31:31 tail:乙尾:21-31:11"
      && fut.missRefDay() === 0 && fut.missScan([P("下月的人")], 3).length === 0)
      ok("连续没记录（规则取自页面源码）：过去的月份算到月末；整月没记录 / 中间有空档 / 从某天起一直空着三组；第一条记录之前、离职日期之后的不算；月初就走的、Excel 确认过在岗天数的、只空 2 天的、写「休」的不列；阈值 3 / 5 / 7；还没到的月份不算");
    else fail("kq miss rule", JSON.stringify({ rd: miss.missRefDay(), r3, r5, r7, fut: fut.missRefDay() }).slice(0, 700));
    if (/function renderMiss\(/.test(src) && /function expMissSheet\(/.test(src) && /function setMissN\(/.test(src) && /id="an-miss"/.test(src) && /id="an-filters"/.test(src) && /\["miss", "连续没记录"\]/.test(src)
      && /AN_VIEW ?=== ?"miss" \? expMissSheet\(scope\) : expAnomSheet\(scope\)/.test(src) && /data-k="\$\{c\.todo\}\/\$\{c\.done\}\/\$\{c\.all\}" data-miss=/.test(src) && /连续没记录/.test(rd0) && /入职|还没入职/.test(rd0))
      ok("考勤页：「连续没记录」页（阈值选择 / 三组 / 标记离职入口 / 导出这一页）都在；待核对 / 已核对 / 全部的人数标记 data-k 还是三段（外部脚本按它对数）；README 有说明");
    else fail("kq miss page", ["renderMiss", "expMissSheet", "setMissN", 'id="an-miss"', 'id="an-filters"'].filter((k) => !src.includes(k)).join(",") + " readme=" + /连续没记录/.test(rd0));
    }

    /* ===== 意见反馈：提交 → 写确认卡 → 提出人确认 → 做 → 上线 → 验收；谁能看到、截图、待办数 =====
       三个账号各提交一条（同一个人连着提交会被节流，单独验）：只读账号 ci_viewer、录入员 ci_editor、管理员替录入员提交一条 */
    {
      const call = async (p, b, h, method) => {
        const r = await fetch(BASE + p, { method: method || (b === undefined ? "GET" : "POST"), headers: Object.assign({ "Content-Type": "application/json" }, h === undefined ? hdr : h), body: b === undefined ? undefined : JSON.stringify(b), redirect: "manual" });
        let j = null; try { j = await r.json(); } catch (e) {}
        return { s: r.status, j, r };
      };
      const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
      const img = (over) => Object.assign({ name: "a.png", mime: "image/png", data: "data:image/png;base64," + PNG.toString("base64") }, over || {});
      const ids = (x) => ((x.j && x.j.items) || []).map((i) => i.id);
      const sorted = (a) => a.slice().sort((x, y) => x - y);
      const lastSys = (x) => { const a = (x.notes || []).filter((n) => n.kind === "sys"); return a.length ? a[a.length - 1].body : ""; };
      // 参考文件（做系统时要照着做的表格、文档），这里现做几个最小的：xlsx / docx 存出来就是 zip 包，按格式拼一个不压缩的（里面只放一个部件）；
      // doc / xls 是老式的 OLE 复合文档，目录里记着流的名字，这里只拼出文件头和流名（够服务端核对）
      const crcTable = new Int32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
      const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
      const zipStore = (name, content) => {
        const nb = Buffer.from(name), cb = Buffer.from(content), crc = crc32(cb), u16 = (b, v, o) => b.writeUInt16LE(v, o), u32 = (b, v, o) => b.writeUInt32LE(v, o);
        const lh = Buffer.alloc(30); u32(lh, 0x04034b50, 0); u16(lh, 20, 4); u32(lh, crc, 14); u32(lh, cb.length, 18); u32(lh, cb.length, 22); u16(lh, nb.length, 26);
        const ch = Buffer.alloc(46); u32(ch, 0x02014b50, 0); u16(ch, 20, 4); u16(ch, 20, 6); u32(ch, crc, 16); u32(ch, cb.length, 20); u32(ch, cb.length, 24); u16(ch, nb.length, 28);
        const eo = Buffer.alloc(22); u32(eo, 0x06054b50, 0); u16(eo, 1, 8); u16(eo, 1, 10); u32(eo, 46 + nb.length, 12); u32(eo, 30 + nb.length + cb.length, 16);
        return Buffer.concat([lh, nb, cb, ch, nb, eo]);
      };
      const XLSX = zipStore("xl/workbook.xml", '<?xml version="1.0"?><workbook/>'), DOCX = zipStore("word/document.xml", '<?xml version="1.0"?><document/>');
      const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n"), CSV = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("车间,机台,数量\n压延,C402,12\n")]);
      const ole = (stream) => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64), Buffer.from(stream, "utf16le"), Buffer.alloc(16)]);
      const DOC = ole("WordDocument"), XLS = ole("Workbook");
      const file = (name, buf) => ({ name, data: "data:application/octet-stream;base64," + buf.toString("base64") });   // 页面传文件时不带 mime（类型由服务端按扩展名认）
      // 2026-12-24 新收的类型：pptx 存出来也是 zip 包（里面要有演示文稿）；ppt 是 OLE 包（流名 PowerPoint Document）；网页、文本就是文本；
      // 空的 zip 包只有一条目录结束记录；7z / rar 服务端只认文件头，拼上文件头和几个字节就行
      const PPTX = zipStore("ppt/presentation.xml", '<?xml version="1.0"?><presentation/>'), PPT = ole("PowerPoint Document");
      const WEB = Buffer.from('<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>看板样板</title></head><body><table><tr><td>甲班</td><td>C105</td><td>1280</td></tr></table></body></html>\n');
      const EOCD = Buffer.alloc(22); EOCD.writeUInt32LE(0x06054b50, 0);
      const NEWDOC = {
        "汇报演示.pptx": PPTX, "汇报演示.ppt": PPT, "看板样板.html": WEB, "看板样板.htm": WEB, "接口说明.txt": Buffer.from("接口说明\n1. 先登录，再取数据\n"), "开发备注.md": Buffer.from("# 开发备注\n\n- 表头以样板为准\n"),
        "接口返回.json": Buffer.from('{\n  "ok": true,\n  "items": [{ "name": "甲班", "value": 1280 }]\n}\n'), "配置.xml": Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<config><theme>light</theme></config>\n'),
        "样板文件包.zip": zipStore("说明.txt", "这个包里有一个文本文件"), "空压缩包.zip": EOCD,
        "样板文件包.rar": Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), Buffer.alloc(64, 0x42)]), "样板文件包.7z": Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), Buffer.alloc(64, 0x41)]),
      };
      // 总大小正好 total 个字节的 zip（里面一个叫 data.bin 的条目）：用来试上限的边
      const zipSized = (total) => {
        const nb = Buffer.from("data.bin"), n = total - (30 + 46 + 22 + 2 * nb.length), cb = Buffer.alloc(n, 65), crc = crc32(cb), lh = Buffer.alloc(30), ch = Buffer.alloc(46), eo = Buffer.alloc(22);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(n, 18); lh.writeUInt32LE(n, 22); lh.writeUInt16LE(nb.length, 26);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(n, 20); ch.writeUInt32LE(n, 24); ch.writeUInt16LE(nb.length, 28);
        eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10); eo.writeUInt32LE(46 + nb.length, 12); eo.writeUInt32LE(30 + nb.length + n, 16);
        return Buffer.concat([lh, nb, cb, ch, nb, eo]);
      };

      // 「板块」下拉的名称、两个工作台左侧栏的板块名，都只有登记表 assets/modules.js 一份：这里核对三处对的是同一批板块
      // （和导入令牌的可导入范围同一条规矩：按板块选的地方，名称 = 左侧栏显示的简称）
      const meta = await call("/api/feedback/meta", undefined, vwH);
      const metaNames = ((meta.j && meta.j.modules) || []).map((m) => m.label);
      const wantNames = REG.MODULES.filter((m) => m.biz && m.id !== "feedback").map((m) => m.name).concat("整个工作台 / 其他");
      const shellsFb = ["console.html", "console-v2.html"].map(shellOf);
      if (meta.s === 200 && ["idea", "improve", "bug"].every((k) => meta.j.kinds.some((x) => x.key === k)) && metaNames.join("|") === wantNames.join("|")
        && shellsFb.every((s) => s.hooked && !s.literals.length && s.ids.includes("feedback")))
        ok("GET /api/feedback/meta（类型 / 期望 / 状态 / 板块；板块名取自登记表，两个工作台的侧栏也从登记表取、都挂着「意见反馈」入口；只读账号可读）");
      else fail("feedback meta", JSON.stringify({ metaNames, want: wantNames, s1: shellsFb[0], s2: shellsFb[1] }).slice(0, 400));
      const NEW_LABEL = { xlsx: "Excel", xls: "Excel", csv: "CSV", docx: "Word", doc: "Word", pdf: "PDF", pptx: "PPT", ppt: "PPT", html: "网页", htm: "网页", txt: "文本", md: "文本", json: "文本", xml: "文本", zip: "压缩包", rar: "压缩包", "7z": "压缩包" };
      if (meta.s === 200 && meta.j.docMax === 3 && meta.j.docSize === 10 * 1024 * 1024 && (meta.j.docTypes || []).map((d) => d.ext).join() === Object.keys(NEW_LABEL).join()
        && (meta.j.docTypes || []).every((d) => d.label === NEW_LABEL[d.ext]))
        ok("GET /api/feedback/meta 带着参考文件的上限（一次最多 3 个、每个不超过 10 MB）和能收的类型（xlsx xls csv docx doc pdf pptx ppt html htm txt md json xml zip rar 7z，各叫什么也对）");
      else fail("feedback meta docs", JSON.stringify({ max: meta.j && meta.j.docMax, size: meta.j && meta.j.docSize, types: meta.j && meta.j.docTypes }).slice(0, 400));

      const anonApi = await fetch(BASE + "/api/feedback", { redirect: "manual" }), anonPage = await fetch(BASE + "/feedback", { redirect: "manual" });
      const tokFb = (await tokGet("/api/feedback")).status, tokCnt = (await tokGet("/api/feedback/count")).status, tokPage = (await tokGet("/feedback")).status;
      if (anonApi.status === 401 && anonPage.status === 302 && tokFb === 403 && tokCnt === 403 && tokPage === 302)
        ok("意见反馈要登录（没登录：接口 401、页面去登录页）；导入令牌进不来（接口 403、页面 302）");
      else fail("feedback auth", [anonApi.status, anonPage.status, tokFb, tokCnt, tokPage].join("/"));

      const c1 = await call("/api/feedback", { kind: "bug", module: "badge", title: "报废日报里 C402 的合计不对", body: "12-06 的日报，C402 那一行合计比机台相加多了 3", hope: "week", atts: [img()] }, vwH);
      const c1dup = await call("/api/feedback", { kind: "idea", module: "", title: "连着点了两下" }, vwH);
      const c2 = await call("/api/feedback", { kind: "idea", module: "", title: "回丝率看板想按班组看", atts: [file("班组统计表.xlsx", XLSX), file("需求说明.docx", DOCX), file("接口流程.pdf", PDF)] }, edH);   // 顺带带 3 个参考文件
      const c3 = await call("/api/feedback", { kind: "improve", module: "wms", title: "收发存导出想带上备注列", forUser: "ci_editor" });
      const c3dup = await call("/api/feedback", { kind: "idea", module: "", title: "x" });
      const g1 = c1.j || {}, g3 = c3.j || {};
      if (g1.ok && g1.status === "wait" && g1.kindLabel === "问题" && g1.moduleLabel === REG.byId("badge").name && g1.hopeLabel === "这周" && g1.mine === true && g1.nAtts === 1 && g1.nImgs === 1 && g1.notes.length === 1 && g1.notes[0].kind === "sys" && g1.moves.join() === "agreed"
        && c1dup.s === 429 && c2.j && c2.j.ok && c2.j.body === "" && c2.j.moduleLabel === "整个工作台 / 其他" && c2.j.hopeLabel === "不急" && c2.j.nAtts === 3 && c2.j.nImgs === 0
        && g3.ok && g3.forName === "ci" && g3.ownerName === "ci" && g3.mine === false && g3.notes[0].body === "提交了意见（" + g3.byName + " 替 ci 提交）" && g3.moves.length === 5 && c3dup.s === 429)
        ok("提交意见（只读账号也能提交；只有一句话必填，板块 / 期望有默认值；第一条记录是「提交了意见」）；同一个人 8 秒内连着提交被挡（429）；管理员可以替别人提交（提出人 = 那个账号）");
      else fail("feedback create", JSON.stringify({ c1: { s: c1.s, ok: g1.ok, st: g1.status, mv: g1.moves, err: g1.error }, c1dup: c1dup.s, c2: { s: c2.s, j: c2.j && { ok: c2.j.ok, err: c2.j.error } }, c3: { s: c3.s, j: c3.j && { ok: c3.j.ok, forName: c3.j.forName, err: c3.j.error } }, c3dup: c3dup.s }).slice(0, 600));
      if (!g1.ok || !(c2.j && c2.j.ok) || !g3.ok) throw new Error("意见没提交成功，后面的检查没法做");
      const ID1 = g1.id, ID2 = c2.j.id, ID3 = g3.id;

      const lv = await call("/api/feedback", undefined, vwH), le = await call("/api/feedback", undefined, edH), la = await call("/api/feedback");
      const seeVE = await call("/api/feedback/" + ID2, undefined, vwH), seeEV = await call("/api/feedback/" + ID1, undefined, edH);
      const mine3 = (le.j.items || []).find((i) => i.id === ID3);
      if (ids(lv).join() === String(ID1) && sorted(ids(le)).join() === sorted([ID2, ID3]).join() && ids(la).length === 3 && seeVE.s === 403 && seeEV.s === 403 && mine3 && mine3.mine === true && mine3.forName === "ci")
        ok("谁能看到：只读账号、录入员只看得到自己提的（被代提交的那条也算他的），管理员看得到全部；别人的意见直接访问 403");
      else fail("feedback visibility", JSON.stringify({ lv: ids(lv), le: ids(le), la: ids(la), seeVE: seeVE.s, seeEV: seeEV.s, mine3: mine3 && mine3.mine }).slice(0, 300));

      const attId = g1.atts[0].id;
      const af = await fetch(BASE + "/api/feedback/atts/" + attId + "?p=full", { headers: vwH }), at = await fetch(BASE + "/api/feedback/atts/" + attId, { headers: vwH }), ax = await fetch(BASE + "/api/feedback/atts/" + attId + "?p=full", { headers: edH });
      const full = Buffer.from(await af.arrayBuffer());
      if (af.status === 200 && PNG.equals(full) && af.headers.get("content-type") === "image/png" && af.headers.get("x-content-type-options") === "nosniff" && at.status === 200 && PNG.equals(Buffer.from(await at.arrayBuffer())) && ax.status === 403)
        ok("截图存取一致（原图、缩略图分开取；没带缩略图时用原图顶着；Content-Type 按实际类型 + nosniff）；看不到这条意见的人取不到图（403）");
      else fail("feedback attachment", [af.status, af.headers.get("content-type"), PNG.equals(full), at.status, ax.status].join("/"));

      // 参考文件：和截图存在同一张表里，取的时候一律当「附件」（Content-Disposition: attachment，浏览器只下载、不打开）；
      // 中文文件名按 RFC 5987 编码、另给一个纯英文名兜底；不带 ?p=full 取到的就是文件本身（没有缩略图）；看不到这条意见的人取不到（403），管理员能取
      const MIME = { xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xls: "application/vnd.ms-excel", doc: "application/msword", pdf: "application/pdf", csv: "text/csv",
        pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ppt: "application/vnd.ms-powerpoint", html: "text/html", htm: "text/html", txt: "text/plain", md: "text/markdown",
        json: "application/json", xml: "application/xml", zip: "application/zip", rar: "application/vnd.rar", "7z": "application/x-7z-compressed" };
      const wantDocs = [["班组统计表.xlsx", XLSX], ["需求说明.docx", DOCX], ["接口流程.pdf", PDF]], docAtts = (c2.j && c2.j.atts) || [];
      const docRes = [];
      for (let i = 0; i < wantDocs.length; i++) {
        const nm = wantDocs[i][0], buf = wantDocs[i][1], ext = nm.split(".").pop(), a = docAtts[i] || {};
        const r = await fetch(BASE + "/api/feedback/atts/" + a.id, { headers: edH }), rx = await fetch(BASE + "/api/feedback/atts/" + a.id + "?p=full", { headers: vwH }), ra = await fetch(BASE + "/api/feedback/atts/" + a.id, { headers: hdr });
        const body = Buffer.from(await r.arrayBuffer()), got = r.headers.get("content-disposition") || "";
        await rx.arrayBuffer(); await ra.arrayBuffer();
        docRes.push(r.status === 200 && body.equals(buf) && r.headers.get("content-type") === MIME[ext] && r.headers.get("x-content-type-options") === "nosniff"
          && got.startsWith('attachment; filename="feedback-att-' + a.id + "." + ext + '"; filename*=UTF-8' + "''" + encodeURIComponent(nm)) && !/inline/.test(got)
          && rx.status === 403 && ra.status === 200 && a.name === nm && a.size === buf.length && a.mime === MIME[ext] && a.noteId == null);
      }
      if (docRes.length === 3 && docRes.every(Boolean))
        ok("提交意见时带 3 个参考文件（xlsx、docx、pdf）：原样存、文件名和大小都在；取的时候按真实类型 + nosniff + Content-Disposition: attachment（中文名按 RFC 5987 编码）；别人的 403、管理员能取");
      else fail("feedback docs", JSON.stringify({ got: (c2.j && c2.j.atts) || null, res: docRes }).slice(0, 500));

      const val = {};
      for (const [k, b] of Object.entries({
        noTitle: { kind: "bug", module: "", title: "  " }, badKind: { kind: "xx", module: "", title: "t" }, badModule: { kind: "bug", module: "nope", title: "t" },
        seven: { kind: "bug", module: "", title: "t", atts: Array(7).fill(img()) }, htmlImg: { kind: "bug", module: "", title: "t", atts: [img({ mime: "text/html" })] },
        fakePng: { kind: "bug", module: "", title: "t", atts: [img({ data: Buffer.from("not a png").toString("base64") })] },
        bigThumb: { kind: "bug", module: "", title: "t", atts: [img({ thumb: Buffer.alloc(90 * 1024).toString("base64") })] }, noUser: { kind: "bug", module: "", title: "t", forUser: "nobody" },
        // 参考文件的校验：超过 3 个；内容和扩展名对不上（假 xlsx、程序改名成 pdf、OLE 包里不是 Word、Word 文档冒充 xls、带宏的、二进制的 csv；
        // 新类型里对不上的：假压缩包、Word / Excel 改名成 pptx、带宏的 pptx、里面是 Word 的 ppt、二进制的网页、假的 7z / rar）；不收的类型；超过 10 MB（413）
        fourDocs: { kind: "bug", module: "", title: "t", atts: [file("a.xlsx", XLSX), file("b.docx", DOCX), file("c.pdf", PDF), file("d.csv", CSV)] },
        fakeXlsx: { kind: "bug", module: "", title: "t", atts: [file("统计.xlsx", Buffer.from("这不是 zip 包"))] },
        exeAsPdf: { kind: "bug", module: "", title: "t", atts: [file("安装包.pdf", Buffer.from([0x4d, 0x5a, 0x90, 0x00]))] },
        msiAsDoc: { kind: "bug", module: "", title: "t", atts: [file("说明.doc", ole("Jetski"))] },
        docAsXls: { kind: "bug", module: "", title: "t", atts: [file("表.xls", DOC)] },
        macroXlsx: { kind: "bug", module: "", title: "t", atts: [file("带宏.xlsx", Buffer.concat([XLSX, Buffer.from("xl/vbaProject.bin")]))] },
        binCsv: { kind: "bug", module: "", title: "t", atts: [file("名单.csv", Buffer.concat([Buffer.from("a,b\n"), Buffer.from([0, 1, 0])]))] },
        exe: { kind: "bug", module: "", title: "t", atts: [file("安装包.exe", Buffer.from([0x4d, 0x5a, 0x90, 0x00]))] },
        fakeZip: { kind: "bug", module: "", title: "t", atts: [file("假包.zip", Buffer.from("这不是压缩包"))] },
        fakePptx: { kind: "bug", module: "", title: "t", atts: [file("假演示.pptx", DOCX)] },
        xlsxAsPptx: { kind: "bug", module: "", title: "t", atts: [file("表格改名.pptx", XLSX)] },
        macroPptx: { kind: "bug", module: "", title: "t", atts: [file("带宏的演示.pptx", Buffer.concat([PPTX, Buffer.from("ppt/vbaProject.bin")]))] },
        fakePpt: { kind: "bug", module: "", title: "t", atts: [file("假演示.ppt", DOC)] },
        binHtml: { kind: "bug", module: "", title: "t", atts: [file("网页.html", Buffer.concat([Buffer.from("<html>"), Buffer.from([0, 1, 0])]))] },
        fake7z: { kind: "bug", module: "", title: "t", atts: [file("假包.7z", Buffer.from("不是 7z"))] }, fakeRar: { kind: "bug", module: "", title: "t", atts: [file("假包.rar", Buffer.from("不是 rar"))] },
        oddExt: { kind: "bug", module: "", title: "t", atts: [file("x.constructor", Buffer.from("x"))] },
        bigDoc: { kind: "bug", module: "", title: "t", atts: [file("大表.xlsx", Buffer.concat([XLSX, Buffer.alloc(10 * 1024 * 1024, 65)]))] },
      })) val[k] = await call("/api/feedback", b);
      const wantCode = { noTitle: 400, badKind: 400, badModule: 400, seven: 400, htmlImg: 400, fakePng: 400, bigThumb: 413, noUser: 400,
        fourDocs: 400, fakeXlsx: 400, exeAsPdf: 400, msiAsDoc: 400, docAsXls: 400, macroXlsx: 400, binCsv: 400, exe: 400, oddExt: 400, bigDoc: 413,
        fakeZip: 400, fakePptx: 400, xlsxAsPptx: 400, macroPptx: 400, fakePpt: 400, binHtml: 400, fake7z: 400, fakeRar: 400 };
      const badVal = Object.keys(wantCode).filter((k) => !(val[k].j && val[k].j.ok === false && val[k].s === wantCode[k]));
      if (!badVal.length) ok("提交时的校验（没写一句话 / 类型不对 / 板块不对 / 超过 6 张图 / 不是图片类型 / 冒充分区头的假图 / 缩略图太大 413 / 代提交的账号不存在）；参考文件：超过 3 个、假 xlsx、程序改名成 pdf、OLE 包里不是 Word、Word 文档冒充 xls、带宏的、二进制的 csv、不收的类型（exe）、超过 10 MB 413 都被挡；新类型里对不上的也挡（假压缩包、Word / Excel 改名成 pptx、带宏的 pptx、里面是 Word 的 ppt、二进制的网页、假的 7z / rar）");
      else fail("feedback validation", badVal.map((k) => k + "=" + val[k].s).join(" "));

      // 一条意见走完全程：确认卡 → 提出人确认 → 改了确认卡退回重确认 → 确认 → 开始做 → 上线 → 验收没通过 → 再上线 → 验收通过
      const spec = await call("/api/feedback/" + ID1 + "/spec", { spec: "1. 报废日报的合计 = 本组机台相加\n2. 差 3 的问题一起查" });
      const specNo = await call("/api/feedback/" + ID1 + "/spec", { spec: "x" }, vwH);
      const same = await call("/api/feedback/" + ID1 + "/spec", { spec: "1. 报废日报的合计 = 本组机台相加\n2. 差 3 的问题一起查" });
      const agree = await call("/api/feedback/" + ID1 + "/status", { to: "agreed" }, vwH);
      const holdNo = await call("/api/feedback/" + ID1 + "/status", { to: "hold" }, vwH);
      const reSpec = await call("/api/feedback/" + ID1 + "/spec", { spec: "1. 改：合计只算开动的机台" });
      const agree2 = await call("/api/feedback/" + ID1 + "/status", { to: "agreed" }, vwH);
      const doing = await call("/api/feedback/" + ID1 + "/status", { to: "doing" });
      const live = await call("/api/feedback/" + ID1 + "/status", { to: "live", liveNote: "合计改成按机台相加，刷新日报即可" });
      const reject = await call("/api/feedback/" + ID1 + "/status", { to: "doing", note: "还是差 3" }, vwH);
      const live2 = await call("/api/feedback/" + ID1 + "/status", { to: "live", liveNote: "找到了，补上 C402 副手那一行" });
      const done = await call("/api/feedback/" + ID1 + "/status", { to: "done" }, vwH);
      const doneTwice = await call("/api/feedback/" + ID1 + "/status", { to: "done" }, vwH);
      const sysLine = (done.j.notes || []).filter((n) => n.kind === "sys").map((n) => n.body);
      const wantLine = ["提交了意见", "写了需求确认卡", "确认了需求，可以照这个做", "改了需求确认卡，请提出人重新确认", "确认了需求，可以照这个做", "开始做", "已经上线：合计改成按机台相加，刷新日报即可",
        "验收没通过，退回继续做：还是差 3", "已经上线：找到了，补上 C402 副手那一行", "验收通过"];
      if (spec.j && spec.j.ok && spec.j.changed === true && spec.j.spec.split("\n").length === 2 && specNo.s === 403 && same.j && same.j.changed === false && agree.j && agree.j.status === "agreed" && agree.j.moves.length === 0
        && holdNo.s === 403 && reSpec.j && reSpec.j.reopened === true && reSpec.j.status === "wait" && agree2.j.status === "agreed" && doing.j.status === "doing" && doing.j.moves.includes("live")
        && live.j.status === "live" && live.j.liveNote === "合计改成按机台相加，刷新日报即可" && live.j.moves.join() === "done,doing,wait,hold" && reject.j.status === "doing" && live2.j.status === "live" && live2.j.liveNote === "找到了，补上 C402 副手那一行"
        && done.j.status === "done" && done.j.moves.join() === "" && doneTwice.s === 400 && sysLine.join("|") === wantLine.join("|"))
        ok("一条意见走完全程：确认卡 → 提出人确认 → 改了确认卡自动退回重确认 → 确认 → 开始做 → 上线（记版本和说明）→ 验收没通过退回 → 再上线 → 验收通过；提出人做不了管理员的操作（403）；记录是一条条人话");
      else fail("feedback flow", JSON.stringify({ spec: spec.j && { ok: spec.j.ok, ch: spec.j.changed }, specNo: specNo.s, agree: agree.j && agree.j.status, moves: agree.j && agree.j.moves, holdNo: holdNo.s, reSpec: reSpec.j && { re: reSpec.j.reopened, st: reSpec.j.status },
        doing: doing.j && { st: doing.j.status, mv: doing.j.moves }, live: live.j && { st: live.j.status, mv: live.j.moves, note: live.j.liveNote }, reject: reject.j && reject.j.status, done: done.j && { st: done.j.status, mv: done.j.moves }, doneTwice: doneTwice.s, sysLine }).slice(0, 900));

      const n1 = await call("/api/feedback/" + ID1 + "/notes", { body: "是哪一天的日报？" });
      const n1dup = await call("/api/feedback/" + ID1 + "/notes", { body: "再问一次" });
      const n2 = await call("/api/feedback/" + ID1 + "/notes", { body: "12-06 的", atts: [img({ name: "日报截图.png" })] }, vwH);
      const nEmpty = await call("/api/feedback/" + ID2 + "/notes", {}, edH);
      // 留言里截图和参考文件混着带：截图跟平时一样，参考文件（csv、老式的 xls / doc）跟在这条留言下面
      const n3 = await call("/api/feedback/" + ID2 + "/notes", { body: "参考文件在这里", atts: [img({ name: "看板截图.png" }), file("班组名单.csv", CSV), file("老表.xls", XLS), file("老文档.doc", DOC)] }, edH);
      const n3csv = (n3.j && n3.j.atts || []).find((a) => a.name === "班组名单.csv");
      const csvRes = n3csv ? await fetch(BASE + "/api/feedback/atts/" + n3csv.id, { headers: edH }) : null;
      const csvBytes = csvRes ? Buffer.from(await csvRes.arrayBuffer()) : Buffer.alloc(0);
      const n3note = n3.j && n3.j.notes ? n3.j.notes[n3.j.notes.length - 1] : {};
      const n3row = ((await call("/api/feedback", undefined, edH)).j.items || []).find((i) => i.id === ID2) || {};   // 列表里这一行：附件总数和其中截图数分开给
      if (n3.j && n3.j.ok && n3.j.atts.length === 7 && n3.j.nAtts === 7 && n3.j.nImgs === 1 && n3.j.atts.slice(3).every((a) => a.noteId === n3note.id) && n3.j.atts[3].mime === "image/png"
        && n3.j.atts[4].mime === MIME.csv && n3.j.atts[5].mime === MIME.xls && n3.j.atts[6].mime === MIME.doc && n3row.nAtts === 7 && n3row.nImgs === 1
        && csvRes && csvRes.status === 200 && csvBytes.equals(CSV) && csvRes.headers.get("content-type") === MIME.csv && /^attachment;/.test(csvRes.headers.get("content-disposition") || ""))
        ok("留言里可以混着带截图和参考文件（csv、老式的 xls / doc）：文件跟在那条留言下面，类型按扩展名认，取的时候照样是附件下载");
      else fail("feedback note docs", JSON.stringify({ s: n3.s, n: n3.j && n3.j.atts && n3.j.atts.map((a) => [a.name, a.mime, a.noteId]), cnt: n3.j && [n3.j.nAtts, n3.j.nImgs], row: [n3row.nAtts, n3row.nImgs], note: n3note.id, csv: csvRes && csvRes.status }).slice(0, 500));
      const e1 = await call("/api/feedback/" + ID2 + "/edit", { title: "回丝率看板按班组看", body: "加一个班组筛选", kind: "improve", module: "huisi", hope: "today" }, edH);
      const eNo = await call("/api/feedback/" + ID2 + "/edit", { title: "别人改不了" }, vwH);
      const sp2 = await call("/api/feedback/" + ID2 + "/spec", { spec: "看板顶部加班组下拉，选了以后几张图一起切" });
      const e2 = await call("/api/feedback/" + ID2 + "/edit", { title: "写了确认卡以后再改" }, edH);
      if (n1.j && n1.j.ok && n1.j.nNotes === 1 && n1.j.notes[n1.j.notes.length - 1].kind === "msg" && n1dup.s === 429 && n2.j && n2.j.ok && n2.j.nNotes === 2 && n2.j.atts.length === 2
        && n2.j.atts[1].noteId === n2.j.notes[n2.j.notes.length - 1].id && nEmpty.s === 400 && e1.j && e1.j.ok && e1.j.title === "回丝率看板按班组看" && e1.j.moduleLabel === REG.byId("huisi").name && e1.j.hopeLabel === "今天要"
        && e1.j.canEdit === true && lastSys(e1.j) === "改了意见的内容" && eNo.s === 403 && sp2.j && sp2.j.changed === true && e2.s === 403 && e2.j && e2.j.ok === false && /不能改/.test(e2.j.error || ""))
        ok("留言（同一个人 2 秒内连发被挡 429；可以带截图，图跟着那条留言；空的 400）；内容在没人处理前提出人自己能改，写了确认卡就不能改了；别人改不了（403）");
      else fail("feedback notes/edit", JSON.stringify({ n1: n1.j && { ok: n1.j.ok, n: n1.j.nNotes }, n1dup: n1dup.s, n2: n2.j && { ok: n2.j.ok, n: n2.j.nNotes, a: n2.j.atts.length }, nEmpty: nEmpty.s, e1: e1.j && { ok: e1.j.ok, err: e1.j.error }, eNo: eNo.s, sp2: sp2.j && sp2.j.changed, e2: e2.s }).slice(0, 400));

      // 页签范围与两个工作台左侧栏的待办数。此时：#1 已完成；#2 录入员的、待确认（有确认卡）；#3 管理员替录入员提的、待确认（没确认卡）
      const cv = await call("/api/feedback/count", undefined, vwH), ce = await call("/api/feedback/count", undefined, edH), ca = await call("/api/feedback/count");
      const qQueue = await call("/api/feedback?scope=queue"), qMine = await call("/api/feedback?scope=mine&status=wait", undefined, edH), qDone = await call("/api/feedback?status=done", undefined, vwH);
      const qSearch = await call("/api/feedback?q=" + encodeURIComponent("合计"), undefined, vwH), qNone = await call("/api/feedback?q=" + encodeURIComponent("考勤导出"), undefined, vwH);
      const queueByEditor = await call("/api/feedback?scope=queue", undefined, edH), kindFilter = await call("/api/feedback?kind=bug");
      if (cv.j.todo === 0 && cv.j.mine.wait === 0 && ce.j.todo === 2 && ce.j.mine.wait === 2 && ca.j.todo === 1 && ca.j.admin.fresh === 1 && ca.j.admin.agreed === 0
        && qMine.j.counts.mineWait === 2 && qMine.j.counts.mineLive === 0 && qDone.j.counts.all === 1 && qQueue.j.counts.queue === 1 && qQueue.j.counts.mineWait === 0
        && ids(qQueue).join() === String(ID3) && qQueue.j.counts.open === 2 && qQueue.j.counts.done === 1 && qQueue.j.counts.all === 3 && ids(qMine).join() === [ID3, ID2].join()
        && ids(qDone).join() === String(ID1) && ids(qSearch).join() === String(ID1) && ids(qNone).length === 0 && ids(queueByEditor).length === 2 && ids(kindFilter).join() === String(ID1))
        ok("页签范围与待办数：提出人看「待我确认 = 2」（自己提的 + 被代提交的），管理员看「待我处理 = 1」（还没写确认卡的新意见；已确认的另算）；没办完 / 已完成 / 搜索 / 类型筛选 / 管理员的 queue 对普通账号不生效");
      else fail("feedback counts", JSON.stringify({ cv: cv.j, ce: ce.j, ca: ca.j, queue: ids(qQueue), cnt: qQueue.j && qQueue.j.counts, mine: ids(qMine), done: ids(qDone), search: ids(qSearch), none: ids(qNone).length, byEd: ids(queueByEditor).length, kind: ids(kindFilter) }).slice(0, 500));

      const dropNo = await call("/api/feedback/" + ID3 + "/status", { to: "drop" });
      const dropOk = await call("/api/feedback/" + ID3 + "/status", { to: "drop", note: "和另一条重复了" });
      const reopen = await call("/api/feedback/" + ID3 + "/status", { to: "wait", note: "再看一下" });
      const dNo = await call("/api/feedback/" + ID1, {}, vwH, "DELETE");
      const dAdmin = await call("/api/feedback/" + ID2, {}, undefined, "DELETE");
      const dOwn = await call("/api/feedback/" + ID3, {}, edH, "DELETE");
      const gone = await call("/api/feedback/" + ID3, undefined, edH);
      const left = await call("/api/feedback");
      const auditFb = await jget("/api/admin/audit?limit=300");
      if (dropNo.s === 400 && lastSys(dropOk.j) === "不做了：和另一条重复了" && reopen.j.status === "wait" && lastSys(reopen.j) === "需要提出人再确认一下：再看一下" && dropOk.j.status === "drop"
        && dNo.s === 403 && dAdmin.s === 200 && dOwn.s === 200 && gone.s === 404 && ids(left).join() === String(ID1) && auditFb.logs.some((l) => l.action === "feedback_delete"))
        ok("标成「不做」必须写原因，记录里能看到原因；删除：提出人只能撤回还没人回复过的（已经办完、有人回复的 403），管理员随时能删；删了以后接口 404、列表里不再有；管理员删除记审计");
      else fail("feedback delete", JSON.stringify({ dropNo: dropNo.s, drop: dropOk.j && dropOk.j.status, reopen: reopen.j && reopen.j.status, dNo: dNo.s, dAdmin: dAdmin.s, dOwn: dOwn.s, gone: gone.s, left: ids(left), audit: auditFb.logs.filter((l) => l.action === "feedback_delete").length }).slice(0, 400));
      // 管理员角色里不是开发者的账号（比如领导用的 admin）：看得到全部，但写确认卡 / 改状态 / 改别人的内容 / 删除别人的都不行，自己提的照提出人的规矩来
      await jpost("/api/admin/users", { username: "ci_leader", display_name: "ci", role: "admin", password: "ci-leader-pass" });
      await jpost("/api/admin/users", { username: "ci_member", display_name: "ci", role: "editor", password: "ci-member-pass" });
      const ldH = await loginAs("ci_leader", "ci-leader-pass"), mbH = await loginAs("ci_member", "ci-member-pass");
      const ldA = await call("/api/feedback", { kind: "idea", module: "", title: "领导自己提的" }, ldH);
      const ldB = await call("/api/feedback", { kind: "idea", module: "", title: "给领导看的一条" }, mbH);
      const LA = ldA.j && ldA.j.id, LB = ldB.j && ldB.j.id;
      const ldOwn = await call("/api/feedback/" + LA, undefined, ldH);
      const ldCap = await call("/api/feedback/meta", undefined, ldH), capA = await call("/api/feedback/meta"), capV = await call("/api/feedback/meta", undefined, vwH);
      const ldSpec = await call("/api/feedback/" + LB + "/spec", { spec: "领导写的卡" }, ldH);
      const ldHold = await call("/api/feedback/" + LB + "/status", { to: "hold", note: "先放一放" }, ldH);
      const ldEdit = await call("/api/feedback/" + LB + "/edit", { title: "领导改的" }, ldH);
      const ldDel = await fetch(BASE + "/api/feedback/" + LB, { method: "DELETE", headers: ldH });
      const ldAgree = await call("/api/feedback/" + LA + "/status", { to: "agreed" }, ldH);
      const ldCnt = await call("/api/feedback/count", undefined, ldH), ldList = await call("/api/feedback", undefined, ldH), ldQueue = await call("/api/feedback?scope=queue", undefined, ldH);
      if (ldCap.j.cap && ldCap.j.cap.dev === false && ldCap.j.cap.seeAll === true && capA.j.cap && capA.j.cap.dev === true && capV.j.cap && capV.j.cap.dev === false && capV.j.cap.seeAll === false
        && ldOwn.j && ldOwn.j.moves.join() === "agreed" && ldOwn.j.canEdit === true && ldSpec.s === 403 && ldHold.s === 403 && ldEdit.s === 403 && ldDel.status === 403
        && ldAgree.j && ldAgree.j.status === "agreed" && ldAgree.j.moves.length === 0
        && (ldList.j.items || []).some((i) => i.id === LB) && ldCnt.j.admin.fresh + ldCnt.j.admin.agreed === 0 && ldCnt.j.todo === ldCnt.j.mine.wait + ldCnt.j.mine.live
        && (ldQueue.j.items || []).length === (ldList.j.items || []).length && (await fetch(BASE + "/api/feedback/" + LB, { headers: hdr })).status === 200)
        ok("管理员账号里不是开发者的（领导用的那种）：看得到全部、自己提的能确认能改，但写确认卡 / 改状态 / 改别人的内容 / 删除别人的都是 403，角标只数自己提的；开发者照常；普通账号不变");
      else fail("feedback leader role", JSON.stringify({ cap: ldCap.j && ldCap.j.cap, capA: capA.j && capA.j.cap, own: ldOwn.j && ldOwn.j.moves, spec: ldSpec.s, hold: ldHold.s, edit: ldEdit.s, del: ldDel.status, agree: ldAgree.j && ldAgree.j.status, cnt: ldCnt.j && [ldCnt.j.todo, ldCnt.j.admin], q: (ldQueue.j.items || []).length, all: (ldList.j.items || []).length }).slice(0, 500));

      // 2026-12-24 新收的 11 种类型各自走一遍「留言里带上 → 原样存 → 取出来一字不差、类型对、当附件下发」（外加一个空压缩包、一个正好 10 MB 的压缩包）。
      // 一次最多 3 个文件、同一个账号 2 秒内只能留一次言：先由还没留过言的两个账号各留一条，等 2.1 秒（前面管理员、提出人刚留过言）再各留一条，最后领导账号再留一条（正好 10 MB 的那个，不超过上限、能传）
      const newAll = Object.keys(NEWDOC).concat(["正好10MB.zip"]), bufOf = (nm) => nm === "正好10MB.zip" ? zipSized(10 * 1024 * 1024) : NEWDOC[nm];
      const newAcct = [[ID1, ldH], [LB, mbH], [ID1, hdr], [ID1, vwH], [ID1, ldH]], newNotes = [], newBad = [];
      for (let i = 0, k = 0; i < newAll.length; i += 3, k++) {
        if (k === 2) await sleep(2100);   // 接下来是管理员和提出人的留言：等节流（2 秒）过去
        newNotes.push(await call("/api/feedback/" + newAcct[k][0] + "/notes", { body: "新类型的参考文件（" + (k + 1) + "）", atts: newAll.slice(i, i + 3).map((nm) => file(nm, bufOf(nm))) }, newAcct[k][1]));
      }
      for (const r of newNotes) {
        const j = r.j || {}, note = j.notes && j.notes[j.notes.length - 1];
        if (!j.ok || !note) { newBad.push("留言没成功：" + r.s + " " + (j.error || "")); continue; }
        for (const a of j.atts.filter((x) => x.noteId === note.id)) {
          const ext = a.name.split(".").pop(), buf = bufOf(a.name), rs = await fetch(BASE + "/api/feedback/atts/" + a.id, { headers: hdr }), body = Buffer.from(await rs.arrayBuffer()), cd = rs.headers.get("content-disposition") || "";
          if (!(rs.status === 200 && body.equals(buf) && a.size === buf.length && a.mime === MIME[ext] && rs.headers.get("content-type") === MIME[ext]
            && rs.headers.get("x-content-type-options") === "nosniff" && cd.startsWith("attachment; filename=" + JSON.stringify("feedback-att-" + a.id + "." + ext) + "; filename*=UTF-8" + "''" + encodeURIComponent(a.name))))
            newBad.push(a.name + "=" + rs.status);
        }
      }
      const newCount = newNotes.reduce((n, r) => n + (((r.j || {}).atts || []).filter((a) => { const notes = (r.j || {}).notes || []; return notes.length && a.noteId === notes[notes.length - 1].id; }).length), 0);
      if (!newBad.length && newNotes.length === 5 && newCount === 13)
        ok("新收的类型：pptx、ppt、html、htm、txt、md、json、xml、zip（含空包）、rar、7z 在留言里各带一个——原样存、取出来一字不差、按真实类型 + nosniff + attachment 下发；正好 10 MB 的压缩包能传（四个账号，含非开发者的管理员）");
      else fail("feedback new doc types", JSON.stringify({ bad: newBad, n: newNotes.map((r) => r.s), count: newCount }).slice(0, 500));
    }
    await jpost("/api/admin/tokens/revoke", { id: tk.tokenInfo.id });
    if ((await tokGet("/api/import/schema")).status === 401) ok("吊销令牌后立刻失效（401）"); else fail("token revoke", "status " + (await tokGet("/api/import/schema")).status);
    // 已吊销的令牌不能再改板块；录入员不能改令牌板块（管理接口仅管理员）
    const scRevoked = await jpost("/api/admin/tokens/revoke", { id: scTk.tokenInfo.id });
    const scopeOnRevoked = await jpost("/api/admin/tokens/scopes", { id: scTk.tokenInfo.id, scopes: ["wms"] });
    const scopeByEditor = await jpost("/api/admin/tokens/scopes", { id: bdTk.tokenInfo.id, scopes: ["wms"] }, edH);
    if (scopeOnRevoked.ok === false && /吊销/.test(scopeOnRevoked.error || "") && scopeByEditor.ok === false && /无权限/.test(scopeByEditor.error || ""))
      ok("已吊销的令牌不能再改板块；录入员不能改令牌板块");
    else fail("token scope edit boundaries", JSON.stringify({ scopeOnRevoked, scopeByEditor }).slice(0, 300));
    /* ===== 人名更正（意见 #7 追加）：所有模块的人名，管理员一处改、处处对（规则见 server.js 的 nfPlan / nfApply） =====
       新造一个月 2099-03：出勤名单里有 程小错（2 天）；考勤名册 ci甲队 里有 程小对（第 1 天有格）；
       程小错 被「新员工自动录入」录进「新员」队伍，有 3 格考勤（第 1 天那格并不过去 —— 程小对 那边已经有）；
       今日填报 2 个姓名格、产量记录 2 条 + 人员表 1 条、管理岗名单 2 处 都有 程小错。更正 程小错 → 程小对 以后一次改齐 */
    const NF_MONTH = "2099-03", NF_A = "程小错", NF_B = "程小对", NF_DAYS = ["2099-03-03", "2099-03-04"];
    const nfTk = await jpost("/api/admin/tokens", { name: "ci-namefix", scopes: ["kaoqin", "kaoqinwarn"], expiresInDays: 0 });   // 前面令牌那一段已经把旧令牌吊销了，这里另起一枚
    const nfTok = { Authorization: "Bearer " + (nfTk.token || "") };
    const nfPost = (p, body) => fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, nfTok), body: JSON.stringify(body) }).then((r) => r.json());
    const nfRow = (d, i, proc, m, role, name) => [d, ["周一", "周二", "周三", "周四", "周五"][i], "白班", proc, m, role, name];   // 这一段自己带的小工具：前面那几个定义在别的代码块里，这里够不着
    const nfPerson = (name, banzu, gongcheng, gangwei) => ({ name, banzu, gongcheng, gangwei, days: { "1": "Y1" } });
    const nfIn = (d, g, n) => ((d.teams || []).find((t) => t.grp === g) || { people: [] }).people.find((p) => p.name === n);
    const nfKc = await nfPost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: NF_DAYS, detail: [nfRow(NF_DAYS[0], 3, "帘布", "帘布C201", "主手", NF_A), nfRow(NF_DAYS[1], 4, "帘布", "帘布C201", "主手", NF_A)] } });
    const nfKq0 = await nfPost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-namefix-kq", data: { month: NF_MONTH, teams: [{ grp: "ci甲队", people: [nfPerson(NF_B, "A", "帘裁", "主手")] }] } });
    const nfKqPre = await jget("/api/kaoqin/data?m=" + NF_MONTH);
    const nfC1 = await jpost("/api/kaoqin/cell", { m: NF_MONTH, grp: "新员", name: NF_A, d: 1, code: "H" });
    await jpost("/api/kaoqin/cell", { m: NF_MONTH, grp: "新员", name: NF_A, d: 3, code: "Y1" });
    await jpost("/api/kaoqin/cell", { m: NF_MONTH, grp: "新员", name: NF_A, d: 4, code: "1" });
    const nfBd = { v: 3, month: NF_MONTH, tpl: [], recs: { "2099-03-03|0": { o: NF_A, a1: "", a2: "", a3: "" }, "2099-03-04|1": { o: "别人", a1: NF_A, a2: "", a3: "" } } };
    const nfPr = { v: 1, machines: [], people: [{ id: "pnf1", name: NF_A, post: "帘布", grp: "帘布", on: true }, { id: "pnf2", name: NF_B, post: "帘布", grp: "帘布", on: true }],
      recs: [{ id: "rnf1", d: NF_DAYS[0], sh: "白班", m: "C201", p: NF_A, q: 100 }, { id: "rnf2", d: NF_DAYS[1], sh: "白班", m: "C201", p: NF_A, q: 200 }, { id: "rnf3", d: NF_DAYS[1], sh: "白班", m: "C201", p: NF_B, q: 300 }], leads: { "2099-03-03|白班|帘布": NF_A } };
    const nfMg = { quotas: { 担当: 2, 值班长: 1 }, actual: {}, pool: { 担当: [NF_A, "张管理"], 值班长: [] }, people: { "2099-03-03": { 担当: [NF_A], 值班长: [] } } };
    const nfPut = await Promise.all([jpost("/api/ls/put", { k: "badge_v3", v: JSON.stringify(nfBd) }), jpost("/api/ls/put", { k: "prod_stat_v1", v: JSON.stringify(nfPr) }), jpost("/api/ls/put", { k: "workhour_mgmt_v1", v: JSON.stringify(nfMg) })]);
    const nfPv = await jpost("/api/names/fix/preview", { raw: NF_A, name: NF_B });
    const nfVw = await fetch(BASE + "/api/names/fix/meta", { headers: vwH }), nfEd = await jpost("/api/names/fix/preview", { raw: NF_A, name: NF_B }, edH), nfSame = await jpost("/api/names/fix/preview", { raw: "甲乙丙", name: "甲乙丙" });
    const nfPvOK = nfPv.ok && nfPv.roster.days === 2 && nfPv.roster.n === 2 && nfPv.roster.first === NF_DAYS[0] && nfPv.badge === 2 && nfPv.prod.recs === 2 && nfPv.prod.people === 1 && nfPv.prod.dup === true
      && nfPv.mgmt === 2 && nfPv.kaoqin.length === 1 && nfPv.kaoqin[0].grp === "新员" && nfPv.kaoqin[0].cells === 3 && nfPv.kaoqin[0].to && nfPv.kaoqin[0].to.grp === "ci甲队" && nfPv.enroll === 1 && nfPv.inKq === 1;
    if (nfKc.ok && nfKq0.ok && nfC1.ok && nfPut.every((x) => x.ok) && (nfKqPre.auto || []).some((x) => x.name === NF_A) && nfPvOK && nfVw.status === 403 && nfEd.ok === false && /管理员/.test(nfEd.error || "") && nfSame.ok === false && /一样/.test(nfSame.error || ""))
      ok("人名更正·预览：出勤名单 2 天、今日填报 2 格、产量记录 2 条（人员表里 程小错 那一条并到 程小对）、管理岗名单 2 处、考勤名册 新员/程小错 3 格 → 并到 ci甲队/程小对、自动录入的记录 1 条；只读账号 403、录入员不能做；两个名字一样的不收");
    else fail("name fix preview", JSON.stringify({ tk: nfTk && { ok: nfTk.ok, error: nfTk.error }, kc: nfKc, kq: nfKq0, nfC1, nfPut, auto: (nfKqPre.auto || []).map((x) => x.name), nfPv, vw: nfVw.status, nfEd, nfSame }).slice(0, 1500));
    const nfAp = await jpost("/api/names/fix/apply", { raw: NF_A, name: NF_B });
    const nfBdA = JSON.parse(await lsVal("badge_v3")), nfPrA = JSON.parse(await lsVal("prod_stat_v1")), nfMgA = JSON.parse(await lsVal("workhour_mgmt_v1")), nfAlA = JSON.parse(await lsVal("gangxiao_alias_v1"));
    const nfKqA = await jget("/api/kaoqin/data?m=" + NF_MONTH), nfWhA = await jget("/api/workhour/data"), nfMetaA = await jget("/api/names/fix/meta");
    const nfPbA = nfIn(nfKqA, "ci甲队", NF_B), nfRecA = nfWhA.records.find((r) => r.d === NF_DAYS[0] && r.n === NF_B);
    if (nfAp.ok && nfAp.badge === 2 && nfBdA.recs["2099-03-03|0"].o === NF_B && nfBdA.recs["2099-03-04|1"].a1 === NF_B && nfBdA.recs["2099-03-04|1"].o === "别人"
      && nfPrA.recs.filter((r) => r.p === NF_B).length === 3 && !nfPrA.recs.some((r) => r.p === NF_A) && nfPrA.people.length === 1 && nfPrA.people[0].id === "pnf2" && nfPrA.leads["2099-03-03|白班|帘布"] === NF_B
      && nfMgA.pool.担当.join() === NF_B + ",张管理" && nfMgA.people["2099-03-03"].担当.join() === NF_B
      && !(nfKqA.teams || []).some((t) => t.people.some((p) => p.name === NF_A)) && nfPbA && nfPbA.days["1"] === "Y1" && nfPbA.days["3"] === "Y1" && nfPbA.days["4"] === "1"
      && !(nfKqA.auto || []).some((x) => x.name === NF_A) && nfRecA && nfRecA.raw === NF_A
      && nfAlA[NF_A] === NF_B && nfMetaA.log[0].kind === "fix" && nfMetaA.log[0].raw === NF_A && nfMetaA.log[0].name === NF_B && nfMetaA.alias.some((a) => a.raw === NF_A && a.name === NF_B)
      && !(nfMetaA.suspects || []).some((s) => s.raw === NF_A))
      ok("人名更正·确定以后：姓名对照表记上；今日填报 2 格、产量记录 2 条、人员表、组长、管理岗名单 2 处都改成 程小对；考勤名册里 程小错 并到 程小对（搬过去 2 格、第 1 天那格不覆盖）、不再自动录入；出勤名单按 程小对 读；更正记录和对照表里看得到");
    else fail("name fix apply", JSON.stringify({ nfAp, badge: nfBdA.recs, prod: { recs: nfPrA.recs.map((r) => r.p), people: nfPrA.people, leads: nfPrA.leads }, mg: { pool: nfMgA.pool, people: nfMgA.people }, kq: (nfKqA.teams || []).map((t) => t.grp + ":" + t.people.map((p) => p.name + "=" + JSON.stringify(p.days)).join("/")), auto: nfKqA.auto, nfPbA, nfRecA, alias: nfAlA[NF_A], log: nfMetaA.log && nfMetaA.log[0] }).slice(0, 1200));
    const nfDel = await jpost("/api/names/fix/alias-del", { raw: NF_A }), nfAlB = JSON.parse(await lsVal("gangxiao_alias_v1")), nfMetaB = await jget("/api/names/fix/meta"), nfDel2 = await jpost("/api/names/fix/alias-del", { raw: NF_A });
    if (nfDel.ok && nfDel.name === NF_B && nfAlB[NF_A] === undefined && nfMetaB.log[0].kind === "del" && nfDel2.ok === false)
      ok("人名更正·对照表的条目可以删（记一笔；只影响以后，已更正的记录不回退）；已经删了的再删报错");
    else fail("name fix alias-del", JSON.stringify({ nfDel, alias: nfAlB[NF_A], log: nfMetaB.log && nfMetaB.log[0], nfDel2 }).slice(0, 400));
    await jpost("/api/admin/tokens/revoke", { id: nfTk.tokenInfo.id });
    const audit = await jget("/api/admin/audit?limit=300");
    if (["token_create", "import_commit", "import_undo", "token_revoke", "token_scopes", "name_fix"].every((a) => audit.logs.some((l) => l.action === a))
      && audit.logs.some((l) => l.action === "token_create" && String(l.detail || "").includes("可导入板块: " + ["weigh", "kaoqin", "kaoqinwarn"].map(impName).join(" / ")))
      && audit.logs.some((l) => l.action === "token_scopes" && String(l.detail || "").includes("新增：" + REG.byId("badge").name)))
      ok("审计日志记录了令牌与导入操作（令牌按板块名记录）"); else fail("audit log", JSON.stringify(audit).slice(0, 200));

    /* ===== 岗位明细的人工修改（用户 2026-12-10）：管理员在每日出勤名单的岗位明细里改姓名 / 加减人 / 换机台 / 改岗位，
       另存 workhour_roster_edit_v1，读取时套在名单上（导入名单不会盖掉）；只许管理员；对不上记待核实；可以撤销 ===== */
    {
      const re = (b) => jpost("/api/workhour/roster-edit", b);
      const data = async () => jget("/api/workhour/data");
      const keyOf = (r) => [r.d, r.s, r.p, r.m, r.r, r.n].join("|");
      const pos = (r) => ({ d: r.d, s: r.s, p: r.p, m: r.m, r: r.r, n: r.n });
      const before = await data();
      const recs0 = before.records.map(keyOf).sort();
      const pick = before.records.find((r) => r.d === before.window.to && r.r !== "组长") || before.records[before.records.length - 1];
      const mates = before.records.filter((r) => r !== pick && r.d === pick.d && r.s === pick.s && r.n !== pick.n);
      const other = mates[0], third = mates[1] || null;
      const e1 = await re(Object.assign({ op: "edit", to: { n: "测试改名" } }, pos(pick)));
      const D1 = await data(), r1 = D1.records.find((r) => r.n === "测试改名");
      const a1 = await re({ op: "add", d: pick.d, s: pick.s, p: pick.p, m: pick.m, r: "学徒", n: "测试加人" });
      const D2 = await data(), a2 = D2.records.find((r) => r.n === "测试加人");
      const m1 = await re(Object.assign({ op: "edit", to: { m: "", r: "辅助岗" } }, pos(r1 || pick)));
      const D3 = await data(), r3 = D3.records.find((r) => r.n === "测试改名");
      const d1 = other ? await re(Object.assign({ op: "del" }, pos(other))) : { ok: true };
      const D4 = await data(), t1 = other ? D4.rosterTombs.find((t) => t.n === other.n && t.d === other.d && t.s === other.s) : { ok: true };
      const bads = [
        [{ op: "add", d: "2099-13-45", s: pick.s, p: pick.p, m: "", r: "学徒", n: "甲" }, "日期不合法"],
        [{ op: "add", d: pick.d, s: pick.s, p: pick.p, m: "", r: "学徒", n: "" }, "空姓名"],
        [{ op: "add", d: pick.d, s: pick.s, p: pick.p, m: "", r: "学徒", n: "甲".repeat(21) }, "姓名太长"],
        [{ op: "add", d: pick.d, s: pick.s, p: pick.p, m: "", r: "学徒", n: "张三、李四" }, "几个人写在一起"],
        [{ op: "add", d: pick.d, s: pick.s, p: "不存在的工序", m: "", r: "学徒", n: "丙" }, "不存在的工序班次"],
        [{ op: "add", d: pick.d, s: pick.s, p: pick.p, m: pick.m, r: "学徒", n: "测试加人" }, "重复加人"],
        [{ op: "add", d: pick.d, s: pick.s, p: pick.p, m: pick.m, r: "学徒", n: "测试改名" }, "和已有的人重名"],
        [{ op: "edit", d: pick.d, s: pick.s, p: pick.p, m: r3 ? r3.m : pick.m, r: r3 ? r3.r : pick.r, n: "测试改名", to: {} }, "什么都没改"],
        [{ op: "edit", d: pick.d, s: pick.s, p: pick.p, m: pick.m, r: pick.r, n: pick.n, to: { n: "丁" } }, "改一条不存在的记录"],
        [{ op: "nope", d: pick.d, s: pick.s, p: pick.p, m: pick.m, r: pick.r, n: pick.n }, "不认识的 op"],
      ];
      if (third) bads.push([{ op: "edit", d: pick.d, s: pick.s, p: pick.p, m: r3 ? r3.m : pick.m, r: r3 ? r3.r : pick.r, n: "测试改名", to: { n: third.n } }, "改成别人已有的名字"]);
      const badRes = []; for (const [b, name] of bads) { const r = await re(b); if (r.ok !== false || !r.error) badRes.push(name + " → " + JSON.stringify(r).slice(0, 80)); }
      const vw = await fetch(BASE + "/api/workhour/roster-edit", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, vwH), body: JSON.stringify({ op: "add", d: pick.d, s: pick.s, p: pick.p, m: "", r: "学徒", n: "只读加的人" }) });
      const vwData = await (await fetch(BASE + "/api/workhour/data", { headers: vwH })).json();
      const u1 = await re(Object.assign({ op: "undo" }, pos(a2)));            // 撤销加的人
      const u2 = await re(Object.assign({ op: "undo" }, pos(r3)));            // 撤销修改
      const u3 = other ? await re(Object.assign({ op: "undo" }, pos(other))) : { ok: true };   // 撤销删除
      const D5 = await data();
      const same = JSON.stringify(D5.records.map(keyOf).sort()) === JSON.stringify(recs0) && D5.rosterTombs.length === 0;
      // 对不上：先改一条，再把名单里那条的姓名换掉重新导入 → ovlost；按键撤销 → 不再提示；把名单导回原样
      let lost = { skip: true };
      try {
        const rawVal = (await lsVal("kaoqinwarn_data_v1")) || "";
        const doc = rawVal.trim().startsWith("{") ? JSON.parse(rawVal) : JSON.parse(Buffer.from(rawVal, "base64").toString("utf8"));
        const row = (doc.detail || []).find((x) => Array.isArray(x) && x[0] === pick.d && x[2] === pick.s && x[3] === pick.p && x[6] === pick.raw && x[5] === pick.r);
        if (row) {
          const e4 = await re(Object.assign({ op: "edit", to: { n: "测试改名2" } }, pos(pick)));
          row[6] = pick.raw + "乙";
          await jpost("/api/kaoqin-warn/import", doc);
          const D6 = await data(), it = D6.issues.find((i) => i.t === "ovlost");
          const u4 = it ? await re({ op: "undo", key: it.key }) : null;
          const D7 = await data();
          row[6] = pick.raw;
          await jpost("/api/kaoqin-warn/import", doc);
          const D8 = await data();
          lost = { e4: e4.ok, found: !!it, key: !!(it && it.key), u4: !!(u4 && u4.ok), gone: !D7.issues.some((i) => i.t === "ovlost"), restored: JSON.stringify(D8.records.map(keyOf).sort()) === JSON.stringify(recs0) };
        }
      } catch (e) { lost = { err: e.message }; }
      const audit8 = await jget("/api/admin/audit?limit=400");
      if (e1.ok && r1 && r1.ov === "edit" && r1.ovFrom && r1.ovFrom.n === pick.n && !D1.records.some((x) => x.n === pick.n && x.d === pick.d && x.s === pick.s && x.p === pick.p && x.m === pick.m)
        && D1.canEditRoster === true && a1.ok && a2 && a2.ov === "add" && a2.r === "学徒"
        && m1.ok && r3 && r3.m === "" && r3.r === "辅助岗" && r3.ovFrom.n === pick.n
        && (!other || (d1.ok && t1 && !D4.records.some((x) => x.n === other.n && x.d === other.d && x.s === other.s && x.p === other.p && x.m === other.m && x.r === other.r)))
        && !badRes.length && vw.status === 403 && vwData.canEditRoster === false && u1.ok && u2.ok && u3.ok && same
        && (lost.skip || (lost.e4 && lost.found && lost.key && lost.u4 && lost.gone && lost.restored))
        && audit8.logs.some((l) => l.action === "workhour_roster_edit"))
        ok("岗位明细人工修改：POST /api/workhour/roster-edit 改姓名 / 改机台岗位 / 加人 / 删人，数据跟着变（改的带原值、删的进 rosterTombs）；" + bads.length + " 种不合法写法 400；只读账号 403、canEditRoster=false；撤销全部回到原样；名单变了以后记 ovlost、按键撤销；记审计");
      else fail("roster edit", JSON.stringify({ e1, r1: r1 && { ov: r1.ov, from: r1.ovFrom }, a1, a2: a2 && { ov: a2.ov, r: a2.r }, m1, r3: r3 && { m: r3.m, r: r3.r }, d1, t1: !!t1, badRes, vw: vw.status, vwCan: vwData.canEditRoster, can: D1.canEditRoster, u1, u2, u3, same, lost, audit: audit8.logs.some((l) => l.action === "workhour_roster_edit") }).slice(0, 1200));
    }
    /* ===== 考勤扫描件识别（智能助手 › 考勤识别，lib/ocr.js）：假模式下把整个流程走一遍——上传 → 认不出月份 → 人选 → 认不出队伍 →
       人选并记住 → 两遍识别 + 名单比对 → 走导入通道增量合并写入，拿不准的格子写成「？」带裁片；同一种表第二次自动带出归属；
       同一张照片再传指回旧任务；只读账号不能传 ===== */
    {
      const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80, 7)]);
      const nowD = new Date(), M = nowD.getFullYear() + "-" + String(nowD.getMonth() + 1).padStart(2, "0");
      const opost = async (p, body, h) => (await fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, h || hdr), body: JSON.stringify(body) })).json();
      const waitState = async (id, states, ms) => { for (const t0 = Date.now(); ; ) { const v = await jget("/api/ocr/jobs/" + id); if (states.includes(v.job.state) || Date.now() - t0 > ms) return v.job; await sleep(150); } };
      const cfg = await jget("/api/ocr/config");
      const up = await opost("/api/ocr/jobs", { name: "209907_ci假公司_ci假班组.jpg", b64: PNG.toString("base64") });
      const id = up.job && up.job.id;
      const s1 = id ? await waitState(id, ["need_month", "failed", "done", "need_team"], 15000) : null;            // 2099 年不在合理范围 → 问月份
      if (id) await opost("/api/ocr/jobs/" + id + "/answer", { month: M });
      const s2 = id ? await waitState(id, ["need_team", "failed", "done", "need_month"], 15000) : null;             // 第一次见到这种表 → 问队伍
      const page = s2 && s2.pageUrl ? await fetch(BASE + s2.pageUrl, { headers: hdr }) : null;
      const qCrop = s2 && s2.question && s2.question.cropUrl ? await fetch(BASE + s2.question.cropUrl, { headers: hdr }) : null;
      if (id) await opost("/api/ocr/jobs/" + id + "/answer", { grp: "ci识别队", banzu: "A", gongcheng: "压出", remember: true });
      const s3 = id ? await waitState(id, ["done", "failed", "need_month", "need_team"], 20000) : null;
      const kd = await jget("/api/kaoqin/data?m=" + M), team = (kd.teams || []).find((t) => t.grp === "ci识别队");
      const yi = team && team.people.find((p) => p.name === "测试乙"), jia = team && team.people.find((p) => p.name === "测试甲");
      const rv = await jget("/api/kaoqin/review?m=" + M);
      const dup = await opost("/api/ocr/jobs", { name: "another-name.jpg", b64: PNG.toString("base64") });
      const up2 = await opost("/api/ocr/jobs", { name: "209907_ci假公司_ci假班组_2.jpg", b64: Buffer.concat([PNG, Buffer.from([1])]).toString("base64") });
      const id2 = up2.job && up2.job.id;
      const s4a = id2 ? await waitState(id2, ["need_month", "failed", "done", "need_team"], 15000) : null;
      if (s4a && s4a.state === "need_month") await opost("/api/ocr/jobs/" + id2 + "/answer", { month: M });
      const s4 = id2 ? await waitState(id2, ["done", "failed", "need_month", "need_team"], 20000) : null;             // 归属记住了：选完月份直接认完
      const vwRes = await fetch(BASE + "/api/ocr/jobs", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: JSON.stringify({ name: "x.jpg", b64: PNG.toString("base64") }) });
      const edRes = await fetch(BASE + "/api/ocr/jobs", { method: "POST", headers: { "Content-Type": "application/json", Cookie: edH.Cookie }, body: JSON.stringify({ name: "x.jpg", b64: "bm90LWFuLWltYWdl" }) });
      const cnt = await jget("/api/ocr/count"), list = await jget("/api/ocr/jobs?state=done");
      const map = await jget("/api/ocr/sheet-map");
      const r3 = s3 && s3.result;
      if (cfg.ok && cfg.can && cfg.can.upload && cfg.can.admin && (cfg.providers || []).some((p) => p.configured)
        && up.ok && s1 && s1.state === "need_month" && s1.question && s1.question.kind === "month" && Array.isArray(s1.question.options)
        && s2 && s2.state === "need_team" && s2.question && s2.question.kind === "team" && s2.month === M && page && page.status === 200 && qCrop && qCrop.status === 200
        && s3 && s3.state === "done" && r3 && r3.people === 2 && r3.cells === 7 && r3.doubt === 1 && r3.nameDoubt === 2 && r3.batchId > 0 && s3.batch && s3.batch.id === r3.batchId
        && s3.people && s3.people.length === 2 && s3.people[1].doubt.join(",") === "5" && s3.grid && s3.grid.rows === 20 && s3.grid.days === 31 && (s3.logs || []).length >= 6
        && (s3.logs || []).some((l) => /大模型判断完 1 格/.test(l)))
        ok("考勤扫描件识别（假模式）：上传 → 认不出月份问人 → 认不出队伍问人 → 两遍识别、名单比对 → 大模型判断存疑格 → 走导入通道增量合并写入（批次可撤销），拿不准的 1 格写成「？」、名单里没有的 2 人按新员工带姓名存疑");
      else fail("扫描件识别 流程", JSON.stringify({ cfg, up: up && { ok: up.ok, err: up.error }, s1: s1 && { s: s1.state, e: s1.error }, s2: s2 && { s: s2.state, e: s2.error }, s3: s3 && { s: s3.state, e: s3.error, logs: s3.logs }, r3 }).slice(0, 800));
      const rvYi = ((rv.items || []).find((x) => x.name === "测试乙" && x.kind === "cell" && Number(x.d) === 5) || {});
      if (kd.ok && team && team.people.length === 2 && jia && jia.days["1"] === "Y1" && jia.days["3"] === "Y1" && jia.banzu === "A" && jia.gongcheng === "压出"
        && yi && yi.days["1"] === "Y1" && yi.days["5"] === "？" && JSON.stringify(rv).includes("测试乙") && JSON.stringify(rv).includes("测试甲")
        && (rvYi.suggest || [])[0] === "Y2")
        ok("写入结果：考勤统计里多了 ci识别队 2 人（1–3 号 Y1，新员工带上班组 / 工程），乙的 5 号是带原图的「？」（大模型判断的候选排在第一），两人的姓名存疑进了待校准清单");
      else fail("扫描件识别 写入结果", JSON.stringify({ people: team && team.people.map((p) => [p.name, p.bh, p.banzu, p.gongcheng, p.days]), rvYi }).slice(0, 400));
      if (dup.ok && dup.duplicate === true && dup.job && dup.job.id === id && s4 && s4.state === "done" && s4.team && s4.team.grp === "ci识别队" && !s4.question
        && vwRes.status === 403 && edRes.status === 400 && cnt.ok && typeof cnt.attention === "number" && list.ok && list.items.length === 2 && !("logs" in list.items[0]))
        ok("同一张照片再传指回旧任务；同一种表第二次按记住的归属自动认完；只读账号不能传（403）、录入员能传；待办数和列表正常");
      else fail("扫描件识别 其余", JSON.stringify({ dup: dup && { ok: dup.ok, d: dup.duplicate }, s4: s4 && { s: s4.state, e: s4.error, team: s4.team }, vw: vwRes.status, ed: edRes.status, cnt, n: list.items && list.items.length }).slice(0, 400));
      const src = fs.readFileSync(path.join(ROOT, "assistant.html"), "utf8"), rd = fs.readFileSync(path.join(ROOT, "README.md"), "utf8"), lib = fs.readFileSync(path.join(ROOT, "lib", "ocr.js"), "utf8");
      const r404 = await fetch(BASE + "/api/ocr/nothing", { headers: hdr });
      const parts = {
        r404: r404.status === 404, py: fs.existsSync(path.join(ROOT, "kq-image.py")), refs: fs.existsSync(path.join(ROOT, "assets", "ocr-ref", "Y1.jpg")),
        rd: rd.includes("`assistant`") && rd.includes("OCR_KEY_TIANYI"),
        viaImport: /impRun\("kaoqin", \{ data: \{ month, teams: \[\{ grp: team\.grp, people \}\] \}, mode: "merge"/.test(lib),   // 写入只走导入通道的增量合并
        noKey: !/OCR_KEY_[A-Z]+ *= *"sk-/.test(lib + src), page: /api\/ocr\/jobs/.test(src) && /v2-theme\.css/.test(src),
      };
      if (Object.values(parts).every(Boolean)) ok("智能助手页面、lib/ocr.js、kq-image.py、记号示例图都在；写入只走 impRun 的增量合并；页面和模块里没有写死的密钥；README 有说明");
      else fail("扫描件识别 文件", JSON.stringify(parts));
      // 回答里的键是日期还是「第几个」：纯函数单独测（都是 26 张真实照片里出现过的写法）
      const msk = require(path.join(ROOT, "lib", "ocr.js")).mapStripKeys;
      const K = (days, m) => { const r = msk(m, days); return JSON.stringify([r.dayOf, r.mixed ? "mixed" : "", r.extra]); };
      const kCases = [
        ["[1,2,5] 报成 1、2、3：3 只能是第 3 个", K([1, 2, 5], { 1: "Y1", 2: "Y3", 3: "休" }), JSON.stringify([{ 1: 1, 2: 2, 3: 5 }, "", 0])],
        ["全是「第几个」：按位置换算", K([5, 9, 13], { 1: "Y1", 2: "Y3", 3: "休" }), JSON.stringify([{ 1: 5, 2: 9, 3: 13 }, "", 0])],
        ["键全是日期：原样", K([13, 10, 6, 3, 2], { 13: "Y1", 10: "Y1", 6: "休", 3: "Y3", 2: "Y1" }), JSON.stringify([{ 13: 13, 10: 10, 6: 6, 3: 3, 2: 2 }, "", 0])],
        ["倒着排的一条里键全是日期：原样（不因为能当位置就当分不清）", K([5, 4, 3, 2, 1], { 1: "Y1", 2: "Y3", 3: "休" }), JSON.stringify([{ 1: 1, 2: 2, 3: 3 }, "", 0])],
        ["混着写且撞车：日期 2–7 报成 1–4", K([2, 3, 4, 5, 6, 7], { 1: "a", 2: "b", 3: "c", 4: "d" }), JSON.stringify([{ 1: 2, 2: 2, 3: 3, 4: 4 }, "mixed", 0])],
        ["混着写、日期键能当位置指向别的格子：分不清", K([6, 5, 4, 3, 2], { 1: "a", 5: "b", 4: "c", 3: "d", 2: "e" }), JSON.stringify([{ 1: 6, 5: 5, 4: 4, 3: 3, 2: 2 }, "mixed", 0])],
        ["混着写但说得通：14、13、12、11、5 → 5 是第 5 个 = 10", K([14, 13, 12, 11, 10], { 14: "a", 13: "b", 12: "c", 11: "d", 5: "e" }), JSON.stringify([{ 14: 14, 13: 13, 12: 12, 11: 11, 5: 10 }, "", 0])],
        ["报了这条里没有的日期：extra", K([1, 2, 5], { 1: "Y1", 2: "Y3", 4: "休" }), JSON.stringify([{ 1: 1, 2: 2 }, "", 1])],
        ["换算后撞在同一天上：分不清", K([3, 6, 9, 12, 15], { 3: "a", 6: "b", 9: "c", 12: "d", 4: "e" }), JSON.stringify([{ 3: 3, 6: 6, 9: 9, 12: 12, 4: 12 }, "mixed", 0])],
      ];
      const kBad = kCases.filter((c) => c[1] !== c[2]);
      if (typeof msk === "function" && !kBad.length) ok("格子条回答的键（日期 / 第几个）换算：" + kCases.length + " 种写法都对");
      else fail("mapStripKeys", JSON.stringify(kBad.length ? kBad : "没有导出").slice(0, 500));
      // 两遍合起来怎么定每一格（lib/ocr.js 的 mergeRow）：规则都是 26 张真实照片里逐格看出来的
      const mr = require(path.join(ROOT, "lib", "ocr.js")).mergeRow, sg = (cells) => ({ ok: true, cells }), cc = (v, alt, unknown) => ({ v, alt: alt || [], unknown: !!unknown });
      const R = (segs, ink, o) => JSON.stringify(mr(segs, 3, ink, Object.assign({ faint: 200 }, o || {})));
      const both = (v) => ({ "3|A|1": sg({ 1: cc(v) }), "3|B|1": sg({ 1: cc(v) }) });
      const mCases = [
        ["两遍认成同一个记号 → 直接写", R(Object.assign(both("Y1"), {}), [900]), JSON.stringify({ 1: { v: "Y1" } })],
        ["两遍不一样 → 存疑，两个写法都列出来", R({ "3|A|1": sg({ 1: cc("Y1") }), "3|B|1": sg({ 1: cc("Y3") }) }, [900]), JSON.stringify({ 1: { doubt: true, s: ["Y1", "Y3"], why: "两遍识别不一样" } })],
        ["一遍空白一遍有记号、墨点很少（格线毛刺）→ 当空白，不拿来问人", R({ "3|A|1": sg({ 1: cc("") }), "3|B|1": sg({ 1: cc("Y1") }) }, [17]), "{}"],
        ["一遍空白一遍有记号、墨点不少 → 存疑", R({ "3|A|1": sg({ 1: cc("") }), "3|B|1": sg({ 1: cc("Y1") }) }, [900]), JSON.stringify({ 1: { doubt: true, s: ["Y1"], why: "两遍识别不一样" } })],
        ["墨点很少但两遍是同一个记号 → 照样写", R(both("Y1"), [17]), JSON.stringify({ 1: { v: "Y1" } })],
        ["任一遍给了第二可能 → 存疑", R({ "3|A|1": sg({ 1: cc("Y1", ["休"]) }), "3|B|1": sg({ 1: cc("Y1") }) }, [900]), JSON.stringify({ 1: { doubt: true, s: ["Y1", "休"], why: "字迹潦草或涂改" } })],
        ["这条认得不靠谱（unknown）→ 存疑", R({ "3|A|1": sg({ 1: cc("Y1", [], true) }), "3|B|1": sg({ 1: cc("Y1") }) }, [900]), JSON.stringify({ 1: { doubt: true, s: ["Y1"], why: "代码表里没有这个记号" } })],
        ["记号在代码表里、系统里近几个月从没出现过（Y2）→ 存疑", R(both("Y2"), [900], { used: ["Y1", "Y3", "休"] }), JSON.stringify({ 1: { doubt: true, s: ["Y2"], why: "系统里近几个月没用过这个记号" } })],
        ["系统里出现过的记号 → 直接写", R(both("Y2"), [900], { used: ["Y1", "Y2", "Y3", "休"] }), JSON.stringify({ 1: { v: "Y2" } })],
        ["系统里记录太少、没有可参照的历史（used 为空）→ 不拦", R(both("Y2"), [900]), JSON.stringify({ 1: { v: "Y2" } })],
        ["模型自己读成「？」→ 存疑、没有候选", R(both("？"), [900]), JSON.stringify({ 1: { doubt: true, s: [], why: "模型读成「？」" } })],
        ["两遍都当空白的格子不出现；别的行的段不混进来", R({ "13|A|1": sg({ 1: cc("休") }), "3|A|1": sg({ 1: cc(""), 2: cc("Y3") }), "3|B|2": sg({ 1: cc(""), 2: cc("Y3") }) }, [900, 900]), JSON.stringify({ 2: { v: "Y3" } })],
      ];
      const mBad = mCases.filter((c) => c[1] !== c[2]);
      if (typeof mr === "function" && !mBad.length) ok("两遍识别合成每一格的规则（一致才写、墨点少的不算、没出现过的记号存疑）：" + mCases.length + " 种情形都对");
      else fail("mergeRow", JSON.stringify(mBad.length ? mBad : "没有导出").slice(0, 600));
      // 大模型判断怎么用（lib/ocr.js 的 judgeVerdict）：判定权不变——两遍一致才写的规矩不动，大模型只排候选 / 确认「没见过的」/ 补冲突候选
      const jv = require(path.join(ROOT, "lib", "ocr.js")).judgeVerdict;
      const J = (cell, jd, old) => JSON.stringify(jv(cell, jd, old));
      const jCases = [
        ["存疑 + 大模型点头确认：候选排第一", J({ doubt: true, s: ["Y3", "Y1"], why: "两遍识别不一样" }, { code: "Y3", sure: true }), JSON.stringify({ cell: { doubt: true, s: ["Y3", "Y1"], why: "两遍识别不一样" }, used: true })],
        ["存疑 + 大模型认成另一个：它的答案插到第一", J({ doubt: true, s: ["Y3"] }, { code: "Y1", sure: false }), JSON.stringify({ cell: { doubt: true, s: ["Y1", "Y3"] }, used: true })],
        ["「没见过这个记号」的存疑（两遍本来就一致）+ sure → 直接写、不用人点", J({ doubt: true, s: ["Y2"], why: "系统里近几个月没用过这个记号" }, { code: "Y2", sure: true, why: "格子里的 2 上有一横" }), JSON.stringify({ cell: { v: "Y2", note: "大模型确认：格子里的 2 上有一横" }, used: true })],
        ["同上但 sure=false：还是存疑，只是候选第一", J({ doubt: true, s: ["Y2"], why: "系统里近几个月没用过这个记号" }, { code: "Y2", sure: false }), JSON.stringify({ cell: { doubt: true, s: ["Y2"], why: "系统里近几个月没用过这个记号" }, used: true })],
        ["冲突格（系统里已有旧值）：记下大模型的答案给 stepWrite 并进候选（它认旧值也是信息）", J({ v: "Y1" }, { code: "Y3" }, "Y3"), JSON.stringify({ cell: { v: "Y1", llm: "Y3" }, used: true })],
        ["冲突格大模型答的就是识别值自己：没有新信息，不采纳", J({ v: "Y1" }, { code: "Y1" }, "Y3"), JSON.stringify({ cell: { v: "Y1" }, used: false })],
        ["正常格子、没有冲突：不采纳", J({ v: "Y1" }, { code: "Y1" }, undefined), JSON.stringify({ cell: { v: "Y1" }, used: false })],
        ["大模型答了「？」或空：不采纳", J({ doubt: true, s: ["Y1"] }, { code: "？" }), JSON.stringify({ cell: { doubt: true, s: ["Y1"] }, used: false })],
        ["没有大模型回答：原样", J({ doubt: true, s: ["Y1"] }, null, null), JSON.stringify({ cell: { doubt: true, s: ["Y1"] }, used: false })],
      ];
      const jBad = jCases.filter((c) => c[1] !== c[2]);
      if (typeof jv === "function" && !jBad.length) ok("大模型判断的用法（候选排第一、没见过的确认后直接写、冲突格补候选，判定权不变）：" + jCases.length + " 种情形都对");
      else fail("judgeVerdict", JSON.stringify(jBad.length ? jBad : "没有导出").slice(0, 700));
      // 归属按「表上的人对名单里的分组」来定：主流程里 ci识别队 已经有 测试甲 / 测试乙（压出 · A 班）。先把 测试乙 在名单里改成 B 班
      //（模拟名单登记得和表不一样），再传一张新照片：两个分组各命中 1 个人、打平 → 按上次记下的（表上的人相同）对上 压出 · A，不用问人；
      // 测试乙 进「名单待改」，管理员一键改回 A 班，只读账号不能改
      {
        const { DatabaseSync: DS3 } = require("node:sqlite");
        const raw3 = new DS3(path.join(tmp, "ledger_ci.db"));
        raw3.prepare("UPDATE kaoqin_people SET banzu = 'B' WHERE month = ? AND grp = 'ci识别队' AND name = '测试乙'").run(M);
        raw3.close();
        const up3 = await opost("/api/ocr/jobs", { name: "209907_ci假公司_ci假班组_3.jpg", b64: Buffer.concat([PNG, Buffer.from([2])]).toString("base64") });
        const id3 = up3.job && up3.job.id;
        let s5 = id3 ? await waitState(id3, ["need_month", "failed", "done", "need_team"], 15000) : null;
        if (s5 && s5.state === "need_month") { await opost("/api/ocr/jobs/" + id3 + "/answer", { month: M }); s5 = await waitState(id3, ["done", "failed", "need_month", "need_team"], 20000); }
        const full3 = s5 ? await jget("/api/ocr/jobs/" + id3) : null, fix3 = (full3 && full3.job && full3.job.rosterFix) || [];
        const vwFix = await fetch(BASE + "/api/ocr/jobs/" + (id3 || 0) + "/roster-fix", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie } });
        const ap0 = await opost("/api/ocr/jobs/" + (id3 || 0) + "/roster-fix", { names: [] });     // 一个都没勾：不改
        const ap1 = await opost("/api/ocr/jobs/" + (id3 || 0) + "/roster-fix", {});
        const ap2 = await opost("/api/ocr/jobs/" + (id3 || 0) + "/roster-fix", {});
        const { DatabaseSync: DS4 } = require("node:sqlite");
        const raw4 = new DS4(path.join(tmp, "ledger_ci.db"));
        const bz = (raw4.prepare("SELECT banzu, gongcheng FROM kaoqin_people WHERE month = ? AND grp = 'ci识别队' AND name = '测试乙'").get(M) || {});
        const sig = raw4.prepare("SELECT key, grp, banzu, gongcheng FROM ocr_sheet_map WHERE key LIKE 'people:%'").all();
        raw4.close();
        const t3 = s5 && s5.team;
        const p3 = {
          noAsk: s5 && s5.state === "done" && !s5.question, team: t3 && t3.grp === "ci识别队" && t3.gongcheng === "压出" && t3.banzu === "A",
          fix: fix3.length === 1 && fix3[0].name === "测试乙" && fix3[0].from.banzu === "B" && fix3[0].to.banzu === "A" && fix3[0].to.gongcheng === "压出" && fix3[0].verdict === "ask",
          vw403: vwFix.status === 403, none400: ap0 && ap0.ok === false, applied: ap1.ok && (ap1.changed || []).join() === "测试乙" && ap1.job && ap1.job.rosterFixApplied && ap1.job.rosterFixApplied.count === 1,
          again: ap2.ok && (ap2.changed || []).length === 0, db: bz.banzu === "A" && bz.gongcheng === "压出",
          sig: sig.some((r) => r.key === "people:测试甲,测试乙" && r.grp === "ci识别队" && r.banzu === "A" && r.gongcheng === "压出"),
        };
        if (Object.values(p3).every(Boolean)) ok("表的归属按表上的人对名单里的分组：打平时按上次记下的对上（不用问人）；名单里登记的班组和表不一样的进「名单待改」，管理员一键改、改一次就不再改，只读 403");
        else fail("扫描件识别 归属 / 名单待改", JSON.stringify({ p3, s5: s5 && { s: s5.state, team: s5.team, e: s5.error }, fix3, ap1: ap1 && { ok: ap1.ok, c: ap1.changed, e: ap1.error }, sig }).slice(0, 700));
      }
      // 一张表分段写着两个班组的人（上面几行 A 班、空几行、下面几行 B 班）：下面那一段按 B 班算；连着的行里夹着别的班的人不算另一段；票数打平不算
      {
        const ocrMod = require(path.join(ROOT, "lib", "ocr.js"));
        const rs = ocrMod.rowScopes, fv = ocrMod.fixVerdict;
        const T = { grp: "锦阳", gongcheng: "帘裁", banzu: "A" }, ex = (row, banzu) => ({ row, matched: "exact", gongcheng: "帘裁", banzu });
        const rows = (a) => a.map((row) => ({ row })), has = (m, a) => a.every((r) => m.has(r) && m.get(r).banzu === "B") && m.size === a.length;
        const sc = [
          [rs(rows([1, 2, 3, 4, 5, 6, 15, 16, 17]), [ex(1, "A"), ex(2, "A"), ex(3, "A"), ex(4, "A"), ex(16, "B")], T), [15, 16, 17]],       // 空了 8 行：下面一段是 B 班
          [rs(rows([1, 4, 5]), [ex(1, "A"), ex(4, "B")], T), [4, 5]],                                                                  // 只空 2 行也算另起一段（段里没对上人的行跟着这一段）
          [rs(rows([1, 3]), [ex(1, "A"), ex(3, "B")], T), []],                                                                            // 中间只空 1 行：算同一段
          [rs(rows([1, 2, 3]), [ex(1, "A"), ex(2, "B")], T), []],                                                                         // 打平不算
          [rs(rows([1, 2, 3, 9, 14]), [ex(1, "A"), ex(2, "A"), ex(3, "A"), ex(9, "B")], T), []],                                     // 末尾单独一行是别的班的人：不算另一段，照常进「名单待改」
          [rs(rows([1, 2, 3]), [ex(1, "A"), ex(2, "A")], T), []],                                                                         // 另一段还是整张表的分组：不用标
          [rs(rows([1, 2, 3]), [], T), []],                                                                                               // 一个都对不上：都按整张表的
        ];
        const scBad = sc.filter((c) => typeof rs !== "function" || !has(c[0], c[1]));
        const A = { gongcheng: "帘裁", banzu: "A" }, B = { gongcheng: "帘裁", banzu: "B" }, C = { gongcheng: "压出", banzu: "C" }, r3 = (gongcheng, banzu) => ({ days: 5, gongcheng, banzu }), h = (gongcheng, banzu) => ({ month: "2098-06", gongcheng, banzu });
        const vc = [
          [[A, B, null, null], "ask"],                       // 出勤名单里没有他：按考勤表
          [[A, B, r3("帘裁", "B"), null], "fix"],            // 出勤名单里他和 B 班的人一个机台
          [[A, B, r3("帘裁", "A"), null], "ask"],            // 班组级的证据不够下「不改」：还是给人勾
          [[A, B, r3("压出", "A"), null], "ask"],
          [[{ gongcheng: "压出", banzu: "" }, C, r3("压出", "C"), null], "fix"],          // 名单里没登记班组：补上
          [[{ gongcheng: "压出", banzu: "A" }, C, r3("压出", ""), null], "ask"],          // 班组判不出
          [[{ gongcheng: "压出", banzu: "A" }, { gongcheng: "帘裁", banzu: "C" }, r3("压出", ""), null], "keep"],   // 出勤名单说他还在原来的工程：不改
          [[{ gongcheng: "压出", banzu: "A" }, { gongcheng: "帘裁", banzu: "C" }, r3("帘裁", "C"), null], "fix"],   // 出勤名单说他就在这个工程
          [[A, B, null, h("帘裁", "B")], "fix"],             // 上个月名单就是这个班组
          [[A, B, null, h("帘裁", "A")], "ask"],
        ];
        const vcBad = vc.filter((c) => typeof fv !== "function" || fv(c[0][0], c[0][1], c[0][2], c[0][3]) !== c[1]);
        if (!scBad.length && !vcBad.length) ok("表上分段写着两个班组的人：每一段按这一段里对得上的人算分组（" + sc.length + " 种情形）；名单待改拿每日出勤名单当裁判：只认工程级的证据——说他在这个工程 / 上月名单就是这个班组 → 建议改，说还在原工程 → 不改，班组对不上 / 判不出 → 给人勾（" + vc.length + " 种情形）");
        else fail("扫描件识别 分段 / 名单待改的裁判", JSON.stringify({ scBad, vcBad }).slice(0, 700));
      }
      // 表上有一行只读出一个字（只写了个姓）：这一行跳过、写明原因，别的人照常写入，不能让整张表写入失败（真表上出过：写入被「姓名不能为空」拦下）
      {
        const up4 = await opost("/api/ocr/jobs", { name: "209907_ci假公司_ci假班组_乱名.jpg", b64: Buffer.concat([PNG, Buffer.from([9])]).toString("base64") });
        const id4 = up4.job && up4.job.id;
        let s6 = id4 ? await waitState(id4, ["need_month", "failed", "done", "need_team"], 15000) : null;
        if (s6 && s6.state === "need_month") { await opost("/api/ocr/jobs/" + id4 + "/answer", { month: M }); s6 = await waitState(id4, ["done", "failed", "need_month", "need_team"], 20000); }
        const full4 = s6 ? await jget("/api/ocr/jobs/" + id4) : null, j4 = (full4 && full4.job) || full4 || {}, ppl4 = (j4.result && j4.result.peopleList) || j4.people || [];
        const row3 = ppl4.find((p) => p.row === 3);
        const p4 = { done: s6 && s6.state === "done", two: ppl4.filter((p) => p.matched !== "none").length === 2, skipped: !!row3 && row3.matched === "none" && !!row3.skip && !row3.name };
        if (Object.values(p4).every(Boolean)) ok("有一行只读出一个字的：这一行跳过并写明原因，其余的人照常写入");
        else fail("扫描件识别 只读出一个字的行", JSON.stringify({ p4, s6: s6 && { s: s6.state, e: s6.error }, ppl4 }).slice(0, 600));
      }
      // 表尾一行写的是「值班长」（称呼，真表上出过）：这一行跳过、不能当新员工写进去；存疑的候选里带了一句不是记号的话（阿里那家当第二遍时出过）：
      // 去掉它，整张表照常写入——以前会被导入通道的「候选值不能超过 8 个字」整张拦下
      {
        const run = async (name, tag, month) => {
          const up = await opost("/api/ocr/jobs", { name, b64: Buffer.concat([PNG, Buffer.from([tag])]).toString("base64") });
          const jid = up.job && up.job.id;
          let s = jid ? await waitState(jid, ["need_month", "failed", "done", "need_team"], 15000) : null;
          if (s && s.state === "need_month") { await opost("/api/ocr/jobs/" + jid + "/answer", { month }); s = await waitState(jid, ["done", "failed", "need_month", "need_team"], 20000); }
          if (s && s.state === "need_team") { await opost("/api/ocr/jobs/" + jid + "/answer", { grp: "ci识别队", banzu: "A", gongcheng: "压出", remember: false }); s = await waitState(jid, ["done", "failed", "need_month", "need_team"], 20000); }
          return s;
        };
        const sT = await run("209907_ci假公司_ci假班组_值班长.jpg", 7, M);
        const rowT = ((sT && sT.people) || []).find((p) => p.row === 3) || {}, kdT = await jget("/api/kaoqin/data?m=" + M);
        const LM = "2098-04";   // 换一个空月份：格子里原来没有内容，这一格的存疑才会带着候选写进去
        const sL = await run("209804_ci假公司_ci假班组_长候选.jpg", 8, LM);
        const rvL = await jget("/api/kaoqin/review?m=" + LM), kdL = await jget("/api/kaoqin/data?m=" + LM);
        const yL = ((kdL.teams || []).find((t) => t.grp === "ci识别队") || { people: [] }).people.find((p) => p.name === "测试乙");
        const ocrFx = require(path.join(ROOT, "lib", "ocr.js")), cs = ocrFx.clampSuggest, tn = ocrFx.isTitleName;
        const pT = {
          title: !!sT && sT.state === "done" && rowT.matched === "none" && /称呼/.test(rowT.skip || "") && (sT.people || []).length === 3 && (sT.people || []).filter((p) => p.matched !== "none").length === 2
            && !(sT.people || []).some((p) => p.name === "值班长") && !JSON.stringify(kdT.teams || []).includes("值班长"),
          long: !!sL && sL.state === "done" && sL.result && sL.result.doubt >= 1 && JSON.stringify(rvL).includes("测试乙") && !JSON.stringify(rvL).includes("有涂改") && !!yL && yL.days["5"] === "？",
          pure: JSON.stringify(cs([" Y3 ", "Y1", "", "有涂改可能是首或其他潦草记号", "Y1", "a", "b", "c", "d", "e"], 8)) === JSON.stringify(["Y3", "Y1", "a", "b", "c", "d"]) && cs(null, 8).length === 0 && cs(["一二三四五六七八九"], 20).length === 1 && cs(["一二三四五六七八九"], 8).length === 0
            && tn("值班长") && tn("组长") && !tn("孙组长") && !tn("值班人") && !tn("王晓峰") && !tn(""),
        };
        if (Object.values(pT).every(Boolean)) ok("表尾一行写着「值班长」：按称呼跳过、不写成人（其余 2 人照常）；存疑的候选里带了一句不是记号的话：去掉它、整张表照常写入（不再被「候选值不能超过 8 个字」拦下）；候选整理、称呼判断两个纯函数");
        else fail("扫描件识别 称呼行 / 长候选", JSON.stringify({ pT, sT: sT && { s: sT.state, e: sT.error, ppl: sT.people }, sL: sL && { s: sL.state, e: sL.error, r: sL.result }, rvL: JSON.stringify(rvL).slice(0, 400), yL }).slice(0, 1400));
      }
      // 「测一下」从回答里取记号：提问里要 JSON（阿里要求、天翼不然答空的 {}），回答 {"code":"Y1"} 取出 Y1；空的 {} 算没认出；不按格式答的按纯文本
      {
        const ocrFx = require(path.join(ROOT, "lib", "ocr.js")), pa = ocrFx.probeAnswer, src = fs.readFileSync(path.join(ROOT, "lib", "ocr.js"), "utf8");
        const pP = [pa('{"code":"Y1"}') === "Y1", pa('{\n  "code": "Y3"\n}') === "Y3", pa("```json\n{\"code\":\"Y1\"}\n```") === "Y1", pa("{}") === "", pa("{ }") === "", pa("") === "", pa(null) === "", pa("Y1") === "Y1", pa("记号是 Y3") === "记号是Y3"]
          .every(Boolean) && /只把记号本身填进 JSON/.test(src) && /const got = probeAnswer\(say\)/.test(src);
        if (pP) ok("识别接口「测一下」：提问里明确要 JSON，从回答里取出记号再给页面比（空的 {} 算没认出；不按格式答的按纯文本）");
        else fail("识别接口 测一下 取记号", JSON.stringify([pa('{"code":"Y1"}'), pa("{}"), pa("Y1"), pa("记号是 Y3")]));
      }
      // 识别接口的后台设置：只有管理员能改；key 加密存盘、接口只回头尾几个字符；key 不像 key、主识别选到没配 key 的那家都拦下；改了马上生效
      {
        const post = (body, h) => opost("/api/ocr/settings", body, h);
        const cfg0 = await jget("/api/ocr/config"), cfgV0 = await jget("/api/ocr/config", vwH);
        const bad1 = await post({ providers: { aliyun: { key: "sk-has space" } } }), bad2 = await post({ primary: "volcengine" }), bad3 = await post({ providers: { aliyun: { base: "ftp://x" } } });
        const v403 = await fetch(BASE + "/api/ocr/settings", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: "{}" });
        const e403 = await fetch(BASE + "/api/ocr/settings", { method: "POST", headers: { "Content-Type": "application/json", Cookie: edH.Cookie }, body: "{}" });
        const ok1 = await post({ providers: { aliyun: { key: "sk-test-1234567890", model: "qwen-test", base: "http://127.0.0.1:9/v1" } }, primary: "aliyun", verify: "fake" });
        const cfg1 = await jget("/api/ocr/config"), cfgV1 = await jget("/api/ocr/config", vwH);
        let stored = ""; try { stored = fs.readFileSync(path.join(tmp, "ocr-settings.json"), "utf8"); } catch (e) { /* 没写盘 */ }
        const test1 = await opost("/api/ocr/test", { provider: "aliyun" }), testV = await fetch(BASE + "/api/ocr/test", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: "{}" });
        const back = await post({ providers: { aliyun: { key: "__clear__" } }, primary: "fake", verify: "fake" });
        const cfg2 = await jget("/api/ocr/config");
        const A = (c) => ((c.admin || {}).providers || []).find((p) => p.id === "aliyun") || {};
        const p4 = {
          adminOnly: cfg0.can.settings === true && cfg0.can.admin === true && Array.isArray((cfg0.admin || {}).providers) && cfg0.admin.providers.length >= 5 && cfgV0.can.settings === false && !("admin" in cfgV0),
          bad: bad1.ok === false && bad2.ok === false && bad3.ok === false && v403.status === 403 && e403.status === 403,
          saved: ok1.ok === true && cfg1.primary === "aliyun" && cfg1.verify === "fake" && A(cfg1).configured === true && A(cfg1).from === "settings" && A(cfg1).keyHint === "sk-te…7890" && A(cfg1).model === "qwen-test" && cfgV1.primary === "aliyun" && !("admin" in cfgV1),
          enc: stored.includes("keyEnc") && !stored.includes("sk-test-1234567890"),
          probe: test1.ok === true && (test1.items || []).length === 1 && test1.items[0].id === "aliyun" && test1.items[0].ok === false && !!test1.items[0].error && testV.status === 403,
          back: back.ok === true && cfg2.primary === "fake" && cfg2.verify === "fake" && A(cfg2).configured === false && A(cfg2).from === "",
        };
        if (Object.values(p4).every(Boolean)) ok("识别接口的后台设置：只有管理员能改，key 加密存盘、接口只回头尾；不像 key 的、主识别选到没配 key 的都拦下；「测一下」连不通会报原因；清掉 key 回到环境变量 / 默认");
        else fail("扫描件识别 接口设置", JSON.stringify({ p4, bad1, bad2, bad3, ok1, a1: A(cfg1), a2: A(cfg2), t: test1.items, back: back.error }).slice(0, 800));
      }
      // 智能助手「对话」页签：只读不能看 / 发（403）；假 LLM 下多轮对话、历史按人存、空消息 400、清空、「测一下」；
      // 设置里把「判断」关掉再开；保存对话节（key 加密、模型 / 地址改了马上生效）
      {
        const cfgC = await jget("/api/ocr/config");
        const vwGet = await fetch(BASE + "/api/ocr/chat", { headers: vwH });
        const vwPost = await fetch(BASE + "/api/ocr/chat", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: JSON.stringify({ message: "只读账号" }) });
        const edPost = await fetch(BASE + "/api/ocr/chat", { method: "POST", headers: { "Content-Type": "application/json", Cookie: edH.Cookie }, body: JSON.stringify({ message: "录入员也能聊" }) });
        const c1 = await opost("/api/ocr/chat", { message: "冒烟测试的第一句话" });
        const hist = await jget("/api/ocr/chat"), histEd = await jget("/api/ocr/chat", edH);
        const empty = await opost("/api/ocr/chat", { message: " " });
        const cfgChat0 = (await jget("/api/ocr/config")).chat;
        const judgeOff = await opost("/api/ocr/settings", { chat: { judge: false } });
        const judgeOn = await opost("/api/ocr/settings", { chat: { judge: true } });
        const chatSave = await opost("/api/ocr/settings", { chat: { key: "ci-chat-key-9876", model: "ci-chat-model-2" } });
        const storedChat = (await jget("/api/ocr/config")).chat.admin;
        let encChat = ""; try { encChat = fs.readFileSync(path.join(tmp, "ocr-settings.json"), "utf8"); } catch (e) { /* 没写盘 */ }
        const chatTest = await opost("/api/ocr/test", { provider: "chat" });
        const chatTestV = await fetch(BASE + "/api/ocr/test", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: JSON.stringify({ provider: "chat" }) });
        const clear = await opost("/api/ocr/chat/clear", {});
        const hist2 = await jget("/api/ocr/chat");
        const clearV = await fetch(BASE + "/api/ocr/chat/clear", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: "{}" });
        const pc = {
          perm: cfgC.can.chat === true && vwGet.status === 403 && vwPost.status === 403 && edPost.ok === true,
          chat: c1.ok === true && typeof c1.reply === "string" && c1.reply.length > 0 && c1.model === "ci-chat-model",
          hist: hist.ok === true && hist.items.length === 2 && hist.items[0].role === "user" && histEd.items.length === 2,
          empty: empty.ok === false,
          toggle: judgeOff.ok === true && judgeOff.chat.judge === false && judgeOn.ok === true && judgeOn.chat.judge === true,
          save: chatSave.ok === true && storedChat.configured === true && storedChat.model === "ci-chat-model-2" && storedChat.keyHint === "ci-ch…9876" && !encChat.includes("ci-chat-key-9876"),
          test: chatTest.ok === true && chatTest.items[0].ok === true && chatTest.items[0].say === "ok" && chatTestV.status === 403,
          clear: clear.ok === true && hist2.items.length === 0 && clearV.status === 403,
        };
        if (Object.values(pc).every(Boolean)) ok("智能助手「对话」：只读不能看 / 发（403），录入员能聊；多轮对话、历史按人存；空消息 400；设置里判断开关、对话节保存（key 加密、只回头尾）、「测一下」、清空都通");
        else fail("对话页签", JSON.stringify({ pc, c1: c1 && { e: c1.error, r: c1.reply }, hist: hist && hist.items, judgeOff, storedChat, t: chatTest.items, e2: empty.error }).slice(0, 900));
      }
      // 数据问答（工具循环）+ 长期记忆：假 LLM 按剧本先点菜 kaoqin_month、拿到结果后回答；「记住：…」直接写记忆；
      // 提炼去重（重复的和一次性的不进）；记忆面板删除；只读账号 403
      {
        // 纯函数先单测
        const oc = require(path.join(ROOT, "lib", "ocr.js"));
        const cr = oc.capResult("长；".repeat(3000), 1000, 3);
        const dm1 = oc.dedupeMemory(["领导认的口径：出勤以格子为准", "，领导认的口径：出勤以格子为准。", "记录简短回答", "12345", "x".repeat(150)], ["领导认的口径：出勤以格子为准"], 5);
        if (cr.truncated === true && cr.text.length <= 1010 && cr.text.length < 3000 && dm1.length === 2 && dm1[0].length <= 120 && dm1.includes("记录简短回答") && !dm1.includes("12345") && !dm1.some((x) => x.length > 120))
          ok("工具结果封顶 / 记忆去重（capResult / dedupeMemory）：超长截到限额内带截断提示；和已有记忆重复（只差标点）、全数字、太短的候选丢掉，超长截到 120 字内");
        else fail("capResult/dedupeMemory", JSON.stringify({ cr: { t: cr.truncated, n: cr.text.length }, dm1: dm1.map((x) => x.length) }).slice(0, 400));
        // 链路：只读 403 → 「记住」写记忆 → 数据问答（工具循环，回答带工具结果里的数字）→ GET 带 memory → 删一条
        const vwMem = await fetch(BASE + "/api/ocr/chat/memory/delete", { method: "POST", headers: { "Content-Type": "application/json", Cookie: vwH.Cookie }, body: JSON.stringify({ id: 1 }) });
        const memSay = await opost("/api/ocr/chat", { message: "记住：识别走天翼；判断用阿里" });
        const q1 = await opost("/api/ocr/chat", { message: "这个月考勤怎么样？" });
        const histM = await jget("/api/ocr/chat");
        const q2 = await opost("/api/ocr/chat", { message: "随便聊两句" });   // 凑 chatCount 偶数触发提炼（假 LLM 回两条，一条与已有重复、一条一次性）
        const memAfter = await jget("/api/ocr/chat");
        const delId = ((histM.memory || [])[0] || {}).id;
        const del = delId ? await opost("/api/ocr/chat/memory/delete", { id: delId }) : { ok: false };
        const memGone = await jget("/api/ocr/chat");
        const pc2 = {
          vw: vwMem.status === 403,
          remember: memSay.ok === true && (histM.memory || []).some((m) => m.content === "识别走天翼") && (histM.memory || []).some((m) => m.content === "判断用阿里"),
          toolLoop: q1.ok === true && Array.isArray(q1.tools) && q1.tools.length === 1 && q1.tools[0].id === "kaoqin_month" && /有考勤格 \d+ 格/.test(q1.reply || ""),
          memShape: histM.ok === true && (histM.memory || []).every((m) => m.id > 0 && typeof m.content === "string"),
          distill: (memAfter.memory || []).length >= (histM.memory || []).length && (memAfter.memory || []).filter((m) => m.content === "领导认的口径：出勤以格子为准").length === 1 && (memAfter.memory || []).some((m) => m.content === "用户喜欢简短回答"),
          del: del.ok === true && (memGone.memory || []).every((m) => m.id !== delId),
        };
        if (Object.values(pc2).every(Boolean)) ok("对话·数据问答与长期记忆：「记住：…」直接写记忆；数据问答走工具循环（回答用工具结果里的数字、tools 小字回给页面）；提炼去重（与已有记忆重复的不重复进、偏好类进得来）；面板删除（软删）；只读 403");
        else fail("对话 工具/记忆", JSON.stringify({ pc2, memSay: memSay && { e: memSay.error }, q1: q1 && { e: q1.error, r: q1.reply, t: q1.tools }, n0: (histM.memory || []).length, n1: (memAfter.memory || []).length, del, err: del.error }).slice(0, 900));
      }
      /* ===== 名单体检（考勤统计 › 名单体检）：只读接口 GET /api/kaoqin/checkup 把这个月的考勤名单、每日出勤名单、考勤表照片的识别结果、
         上个月名单放在一起对。要登录、只读账号能看、月份不合法按当前月份；考勤表那一类接着上面「名单待改」的任务（已按表改过的 = 已和这张表一致）；
         再造一个月（2099-05 → 2099-06）把每一类都对出来 ===== */
      {
        const no = await fetch(BASE + "/api/kaoqin/checkup?m=" + M);
        const ckM = await jget("/api/kaoqin/checkup?m=" + M), ckV = await jget("/api/kaoqin/checkup?m=" + M, vwH), ckBad = await jget("/api/kaoqin/checkup?m=abc");
        const shM = (((ckM.groups || []).find((g) => g.id === "sheet") || { items: [] }).items.find((x) => x.name === "测试乙")) || null;
        const kqHtml = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8");
        const notice = ckM.groups && ckM.groups[0] && ckM.groups[0].id;   // 这套冒烟库里当月有没有出勤名单都行：没有时第一类是提示、只给不靠出勤名单也能对的几类
        const pA = {
          auth: no.status === 401, viewer: ckV.ok === true && ckV.month === M, badMonth: ckBad.ok === true && ckBad.month === M,
          shape: ckM.ok === true && ckM.month === M && typeof ckM.sheetJobs === "number" && !!ckM.prev && !!ckM.summary && Array.isArray(ckM.groups) && ckM.groups.length >= 3
            && ckM.groups.every((g) => g.id && g.title && typeof g.count === "number" && Array.isArray(g.items) && g.cause && g.advice)
            && (notice === "noroster" ? ckM.roster === null : notice === "nomonth" ? !!ckM.roster && ckM.roster.days === 0 : !/^(noroster|nomonth)$/.test(notice) && !!ckM.roster && ckM.roster.days > 0)
            && (notice !== "noroster" && notice !== "nomonth" || !ckM.groups.some((g) => ["gone", "gongcheng", "banzu", "newface", "junk"].includes(g.id))),
          sheet: ckM.sheetJobs >= 1 && !!shM && shM.state === "已和这张表一致" && shM.applied === true && shM.by === "ci_admin" && shM.from === "压出 B" && shM.to === "压出 A",
          page: /id="v-check"/.test(kqHtml) && /api\/kaoqin\/checkup/.test(kqHtml) && /function renderCheckup\(/.test(kqHtml),
        };
        if (Object.values(pA).every(Boolean)) ok("名单体检·接口：要登录、只读账号能看、月份不合法按当前月份；每一类都带 原因 / 建议；上面识别任务里「名单待改」的 测试乙 已按表改过 → 体检里是「已和这张表一致」");
        else fail("名单体检 接口", JSON.stringify({ pA, ckM: ckM && { ok: ckM.ok, e: ckM.error, month: ckM.month, jobs: ckM.sheetJobs, ids: (ckM.groups || []).map((g) => g.id) }, shM }).slice(0, 900));
      }
      {
        const tk = await jpost("/api/admin/tokens", { name: "ci-checkup", scopes: ["kaoqin", "kaoqinwarn"], expiresInDays: 0 });
        const tpost = (p, body) => fetch(BASE + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, { Authorization: "Bearer " + (tk.token || "") }), body: JSON.stringify(body) }).then((r) => r.json());
        const CM = "2099-06", PM2 = "2099-05";
        const person = (name, banzu, gongcheng, gangwei) => ({ name, banzu, gongcheng, gangwei, days: { "1": "Y1" } });
        // 上个月 9 人；这个月：改工程郎 换了工程（压出 → 帘裁）、新加 丙班同 / 丁班人、另一个队伍里还有一个同名的 查有辙
        const prevTeam = [person("查有辙", "A", "压出", "主手"), person("乙班一人", "B", "压出", "副手"), person("离职郎", "A", "压出", "主手"), person("空班组", "", "压出", "主手"), person("张凯", "A", "压出", "主手"), person("张凯帆", "A", "压出", "主手"), person("值班人", "A", "值班长", "大组长"), person("改工程郎", "A", "压出", "主手"), person("临时郎", "A", "压出", "主手")];
        const kqP = await tpost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-checkup-prev", data: { month: PM2, teams: [{ grp: "ci体甲", people: prevTeam }] } });
        const kqC = await tpost("/api/import/kaoqin", { dryRun: false, batchKey: "ci-checkup-cur", data: { month: CM, teams: [
          { grp: "ci体甲", people: prevTeam.map((p) => (p.name === "改工程郎" ? person("改工程郎", "A", "帘裁", "主手") : p)).concat([person("丙班同", "B", "压出", "主手"), person("丁班人", "B", "压出", "主手")]) },
          { grp: "ci体乙", people: [person("查有辙", "C", "压出", "主手")] },
        ] } });
        // 出勤名单 3 天：A101 上 A 班的 查有辙 和 B 班的 乙班一人 互为唯一的同事（推得出、都对不上）；A106 上两个 B 班的（推得出、一致）；
        // A102 上 空班组 没登记班组，张凯 / 张凯帆 推不出；改工程郎 3 天都在压出（名单登记帘裁）；临时郎 只在钢丝圈来过 2 天；值班人 在带束；
        // 事假刘 像半句话、旷工 不像姓名、新来的 只来 1 天、张凯丰 像两个人、丁班仁 差一个字（自动改成 丁班人）
        const row = (d, proc, m, role, name) => [d, "周一", "白班", proc, m, role, name];
        const D = ["2099-06-01", "2099-06-02", "2099-06-03"], every = (proc, m, role, name, ds) => (ds || D).map((d) => row(d, proc, m, role, name));
        const detail = [].concat(
          every("压出", "压出A101", "主手", "查有辙"), every("压出", "压出A101", "副手", "乙班一人"),
          every("压出", "压出A106", "主手", "丙班同", D.slice(1)), every("压出", "压出A106", "副手", "丁班人", D.slice(1)),
          every("压出", "压出A102", "主手", "空班组"), every("压出", "压出A102", "主手", "张凯"), every("压出", "压出A102", "主手", "张凯帆"),
          every("压出", "压出A103", "主手", "改工程郎"),
          every("钢丝圈", "钢丝圈B201", "主手", "临时郎", D.slice(0, 2)), every("压出", "压出A104", "副手", "临时郎", D.slice(2)),
          every("带束", "带束D101", "主手", "值班人"),
          every("帘布", "帘布C201", "主手", "事假刘", D.slice(0, 1)), every("帘布", "帘布C201", "副手", "旷工", D.slice(0, 1)), every("钢丝圈", "钢丝圈B202", "主手", "新来的", D.slice(0, 1)),
          every("帘布", "帘布C201", "主手", "晓林旷", D.slice(0, 1)), every("压出", "压出A101", "主手", "张凯旷", D.slice(0, 1)),   // 状态词夹在字里：事假刘（状态词 + 姓）、晓林旷 / 张凯旷（名字 + 旷）——都不是姓名，张凯旷 不能算成 张凯 本人出勤
          every("压出", "压出A105", "主手", "张凯丰", D.slice(0, 1)), every("压出", "压出A107", "主手", "丁班仁", D.slice(0, 1)),
          every("压出", "压出A108", "主手", "值班长", D.slice(1)),   // 报数里「值班长」那一行抄进来、姓名格只剩称呼：出现满两天也不能当新员工自动录入
        );
        const kqR = await tpost("/api/import/kaoqinwarn", { dryRun: false, data: { dates: D, detail } });
        const ck = await jget("/api/kaoqin/checkup?m=" + CM);
        const kdX = await jget("/api/kaoqin/data?m=" + CM), whX = await jget("/api/workhour/data");
        const G = (id) => (ck.groups || []).find((g) => g.id === id) || { count: -1, items: [] };
        const has = (id, f) => G(id).items.some(f);
        const S = ck.summary || {}, P = ck.prev || {}, R = ck.roster || {};
        const pB = {
          imports: kqP.ok && kqC.ok && kqR.ok,
          roster: R.days === 3 && R.from === D[0] && R.to === D[2] && R.people === 12,
          prev: P.month === PM2 && P.count === 9 && P.untouched === false && P.changed.length === 1 && P.changed[0].name === "改工程郎" && P.changed[0].from === "压出 A" && P.changed[0].to === "帘裁 A" && P.added.length === 3 && P.gone === 0,
          summary: S.people === 11 && S.inRoster === 10 && S.gone === 1 && S.gcSame === 7 && S.gcDiff === 1 && S.gcTemp === 1 && S.gcLead === 1 && S.bzSame === 2 && S.bzDiff === 2 && S.bzNo === 5 && S.blank === 1 && S.newface === 2 && S.odd === 0,
          groups: G("sheet").count === 0 && ck.sheetJobs === 0 && has("gongcheng", (x) => x.name === "改工程郎" && x.roster === "压出" && !x.temp) && has("temp", (x) => x.name === "临时郎" && x.temp === true)
            && has("lead", (x) => x.name === "值班人") && has("banzu", (x) => x.name === "查有辙" && x.reg === "A" && x.roster === "B" && x.matesN === 1 && x.mates[0].sample.join() === "乙班一人")
            && has("banzu", (x) => x.name === "乙班一人" && x.reg === "B" && x.roster === "A") && G("banzu").count === 2 && G("bzNo").count === 5
            && has("blank", (x) => x.name === "空班组" && x.banzu === "" && x.roster === "压出 A") && has("gone", (x) => x.name === "离职郎" && x.leave === false)
            && has("newface", (x) => x.name === "新来的" && x.days === 1) && has("suspect", (x) => x.name === "张凯丰" && x.near.includes("张凯") && x.near.includes("张凯帆"))
            && has("junk", (x) => x.raw === "事假刘" && x.st === "系统已不当人") && has("junk", (x) => x.raw === "旷工" && x.st === "系统已不当人")
            && has("junk", (x) => x.raw === "晓林旷" && x.st === "系统已不当人") && has("junk", (x) => x.raw === "张凯旷" && x.st === "系统已不当人")
            && has("junk", (x) => x.raw === "值班长" && x.st === "系统已不当人" && x.n === 2) && G("junk").count === 5
            && !(whX.records || []).some((r) => r.raw === "张凯旷" || r.raw === "晓林旷" || r.raw === "事假刘")
            && has("fixed", (x) => x.raw === "丁班仁" && x.name === "丁班人" && x.n === 1) && has("near", (x) => x.a === "张凯" && x.b === "张凯帆") && G("near").count === 1
            && has("dup", (x) => x.name === "查有辙" && x.a === "ci体甲" && x.b === "ci体乙"),
          // 「值班长」这种称呼：不是人——考勤名单里没有被自动录进去、工时核对的出勤名单里也没有这个人（整词才算：「孙组长」那种姓 + 岗位的写法不受影响，见上面岗位明细那一段）
          title: S.people === 11 && !(kdX.teams || []).some((t) => t.people.some((p) => p.name === "值班长")) && !(kdX.auto || []).some((p) => p.name === "值班长") && !(kdX.pending || []).some((p) => p.name === "值班长")
            && !(whX.records || []).some((r) => r.n === "值班长"),
        };
        await jpost("/api/admin/tokens/revoke", { id: tk.tokenInfo.id });
        if (Object.values(pB).every(Boolean)) ok("名单体检·逐类：出勤名单 3 天 12 人；和上月比 改 1 人 / 新加 3 人；工程 长期不符 1、临时 1、值班长 1；班组 同机台推得出 4（一致 2、不一致 2）、推不出 5；没填 1、没出现 1；名单里没有的写法 新名字 1、存疑 1；不像姓名 5（旷工、「值班长」、状态词夹在字里的 事假刘 / 晓林旷 / 张凯旷——不算人、张凯旷 不算 张凯 出勤）；已自动改正 1、只差一个字 1 对、同名 1；姓名格里写着「值班长」的不当人、不自动录入");
        else fail("名单体检 逐类", JSON.stringify({ pB, kqP: kqP.error, kqC: kqC.error, kqR: kqR && { ok: kqR.ok, e: kqR.error }, S, P, R, groups: (ck.groups || []).map((g) => g.id + ":" + g.count + " " + JSON.stringify(g.items.slice(0, 3))) }).slice(0, 1600));
      }
      {
        // 模拟考勤（意见 #21）：空格子、名单还没到的日子也能填。领导留言「这里没法修改啊」就是页面只给有代码的格子可点、空格子点了没反应——
        // 接口一直支持，这里把接口和页面源码都盯住，别再退回去（沿用上一段 2099-06 的名册和 3 天出勤名单）
        const CM2 = "2099-06", K = (d, n) => d + "\u0001" + n, kqHtml2 = fs.readFileSync(path.join(ROOT, "kaoqin.html"), "utf8");
        const sd = await jget("/api/simatt/data?m=" + CM2), sdV = await jget("/api/simatt/data?m=" + CM2, vwH), sdNo = await fetch(BASE + "/api/simatt/data?m=" + CM2);
        const set = (d, n, v) => jpost("/api/simatt", { op: "set", d, n, v }), reset = (d, n) => jpost("/api/simatt", { op: "reset", d, n });
        const r1 = await set(CM2 + "-20", "张凯", "休"), sd1 = await jget("/api/simatt/data?m=" + CM2);
        const rV = await jpost("/api/simatt", { op: "set", d: CM2 + "-21", n: "张凯", v: "休" }, vwH), r0 = await set(CM2 + "-21", "张凯", ""), rBad = await set(CM2 + "-32", "张凯", "休");
        const r2 = await reset(CM2 + "-20", "张凯"), sd2 = await jget("/api/simatt/data?m=" + CM2);
        const lg = (j) => (j && j.simatt && j.simatt.log) || [], l1 = lg(r1).slice(-1)[0] || {}, l2 = lg(r2).slice(-1)[0] || {};
        const pS = {
          read: sd.ok === true && sd.month === CM2 && sd.canEditSim === true && sd.dates.length === 3 && sd.cells[K(CM2 + "-01", "查有辙")] === "Y1" && !sd.cells[K(CM2 + "-20", "张凯")],
          viewer: sdV.ok === true && sdV.canEditSim === false && sdNo.status === 401,
          blank: r1.ok === true && r1.simatt.cells[K(CM2 + "-20", "张凯")].v === "休" && l1.t === "set" && l1.from === "" && l1.to === "休" && typeof l1.by === "string" && l1.by.length > 0 && sd1.simatt.cells[K(CM2 + "-20", "张凯")].v === "休" && sd1.cells[K(CM2 + "-01", "查有辙")] === "Y1",
          refuse: rV.ok === false && /只读权限|只有管理员/.test(rV.error || "") && r0.ok === false && /没有改动/.test(r0.error || "") && rBad.ok === false && /日期格式|真实存在的日子/.test(rBad.error || ""),
          undo: r2.ok === true && l2.t === "reset" && l2.from === "休" && l2.to === "" && !sd2.simatt.cells[K(CM2 + "-20", "张凯")],
          page: /data-act="scell"/.test(kqHtml2) && !/simCan && \(dbl \|\| v \|\| val\.man\)/.test(kqHtml2) && /空格子也能填/.test(kqHtml2) && /SIM_OPTS\.filter\(\(o\) => o\[0\] !== "" \|\| !!val\.v\)/.test(kqHtml2),
        };
        if (Object.values(pS).every(Boolean)) ok("模拟考勤：要登录、只读账号不能改；管理员能往空格子（名单还没到的日子）里填 休、能撤销，修改明细记 空 → 休；页面上每个格子都可点（不再只给有代码的格子）");
        else fail("模拟考勤 空格子", JSON.stringify({ pS, sd: sd && { ok: sd.ok, e: sd.error, can: sd.canEditSim, dates: sd.dates }, r1: r1 && { ok: r1.ok, e: r1.error }, rV: rV && { ok: rV.ok, e: rV.error }, r0: r0 && { ok: r0.ok, e: r0.error }, rBad: rBad && { ok: rBad.ok, e: rBad.error }, r2: r2 && { ok: r2.ok, e: r2.error }, l1, l2 }).slice(0, 900));
      }
    }
  } catch (e) {
    failed++;
    console.log("FAIL " + e.message);
  } finally {
    if (child) { child.kill(); await sleep(300); }
    chatFake.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  if (failed) console.log("--- server.js 输出（末尾） ---\n" + output.split("\n").slice(-30).join("\n"));
  console.log(failed ? "SMOKE_FAIL " + failed : "SMOKE_OK");
  process.exit(failed ? 1 : 0);
})();
