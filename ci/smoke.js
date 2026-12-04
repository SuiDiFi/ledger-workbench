#!/usr/bin/env node
/**
 * 冒烟测试 —— 提交 PR 前与 CI 中都会运行：node ci/smoke.js
 * 用临时数据库启动 server.js，登录后逐个打开所有页面路由并核对内容与源文件一致，
 * 再调用几个只读接口；结束后关闭服务、删除临时数据。约 3~5 秒，不触碰任何真实数据。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.CI_PORT || 3788);
const BASE = `http://127.0.0.1:${PORT}`;
const USER = "ci_admin";
const PASS = "ci-pass-" + Math.random().toString(36).slice(2);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-ci-"));
// 除操控台本体（/）外，服务端会在 </head> 前（无 </head> 时退回 </body> 前）注入桥接脚本
const BRIDGE_TAG = '\n<script src="/assets/shell-bridge.js"></script>\n';
let failed = 0;
const ok = (name) => console.log("ok   " + name);
const fail = (name, why) => { failed++; console.log("FAIL " + name + " :: " + why); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 页面路由表以 server.js 里的 PAGE 为准，新增页面后自动纳入检查
function pageRoutes() {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const m = /const PAGE\s*=\s*\{([\s\S]*?)\};/.exec(src);
  if (!m) throw new Error("无法从 server.js 读取 PAGE 路由表");
  return [...m[1].matchAll(/"([^"]+)":\s*\["([^"]+)"/g)].map((x) => ({ route: x[1], file: x[2] }));
}

async function waitForServer(child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error("server.js 启动即退出（exit " + child.exitCode + "）");
    try { const r = await fetch(BASE + "/api/health"); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(250);
  }
  throw new Error("等待服务启动超时（端口 " + PORT + "）");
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
        GIT_REPO_DIR: path.join(tmp, "no-repo"),
        AUTH_SECRET: "ci-smoke-secret-not-for-production",
        INIT_ADMIN_USER: USER, INIT_ADMIN_PASS: PASS,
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

    r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: USER, password: PASS }) });
    if (r.status !== 200) throw new Error("登录失败 status " + r.status + " " + (await r.text()).slice(0, 200));
    const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
    if (!cookie) throw new Error("登录未返回 Cookie");
    ok("POST /api/auth/login");

    for (const { route, file } of routes) {
      const name = "GET " + route;
      const res = await fetch(BASE + route, { headers: { Cookie: cookie } });
      const body = await res.text();
      if (res.status !== 200) { fail(name, "status " + res.status); continue; }
      if (route !== "/" && !body.includes("/assets/shell-bridge.js")) { fail(name, "未注入 shell-bridge.js"); continue; }
      const disk = fs.readFileSync(path.join(ROOT, file), "utf8");
      const stripped = route === "/" ? body : body.replace(BRIDGE_TAG, "");
      if (stripped !== disk) fail(name, "返回内容与 " + file + " 不一致");
      else ok(name);
    }

    // 报废系统内嵌产量报表用的地址：页面与路由必须保留
    r = await fetch(BASE + "/prodembed?embed=1&view=daily", { headers: { Cookie: cookie } });
    const embedBody = r.status === 200 ? await r.text() : "";
    if (r.status === 200 && embedBody.includes("html.embed-mode")) ok("GET /prodembed?embed=1（报废系统内嵌的产量报表）");
    else fail("GET /prodembed?embed=1", "status " + r.status);
    // 已下线的页面：旧地址要跳到接替它的页面，而不是 404
    r = await fetch(BASE + "/yywb", { headers: { Cookie: cookie }, redirect: "manual" });
    if (r.status === 302 && r.headers.get("location") === "/badge") ok("GET /yywb（已下线页面 → 302 /badge）");
      else fail("GET /yywb 旧地址跳转", "status " + r.status + " location " + r.headers.get("location"));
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
    // 工时核对 · 加班管控：空库时应返回 ok=false 并带提示，而不是报错
    const wh = await (await fetch(BASE + "/api/workhour/data", { headers: hdr })).json();
    if (wh && wh.ok === false && wh.error) ok("GET /api/workhour/data（空库返回 ok=false 并带提示）");
    else fail("GET /api/workhour/data", JSON.stringify(wh).slice(0, 200));
  } catch (e) {
    failed++;
    console.log("FAIL " + e.message);
  } finally {
    if (child) { child.kill(); await sleep(300); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  if (failed) console.log("--- server.js 输出（末尾） ---\n" + output.split("\n").slice(-30).join("\n"));
  console.log(failed ? "SMOKE_FAIL " + failed : "SMOKE_OK");
  process.exit(failed ? 1 : 0);
})();
