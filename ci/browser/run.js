#!/usr/bin/env node
// 一条命令跑新版工作台的浏览器检查：自动起一个本地测试服务（临时数据库，跑完即删）、建测试账号、依次跑检查、收尾。
// 这些检查会登录、点按钮、打开业务页面，所以只对这里自己起的本地服务跑，不碰任何真实数据。
//
// 用法：node ci/browser/run.js [检查名…] [--keep]
//   不写检查名 = 跑五套功能检查：entry shell nav theme rail
//   检查名：
//     entry              入口（2026-12-17 起默认是新版工作台）：登录后落在哪、旧链接 /#/模块 和原来的地址 /console-v2 落到哪、旧版操控台的备用地址 /console-v1
//     shell              新版工作台外壳的功能（左侧栏、单页切换、保活、地址直达、搜索、抽屉、权限、登录过期……）
//     nav                带自己导航的页面在新版工作台 / 旧版操控台（备用地址 /console-v1）/ 独立打开时的表现
//     theme              外观设置（浅色 / 深色 / 跟随系统、表格密度，几个标签页之间同步）
//     rail               左侧导航轨的「下面还有」淡出条
//     pet                意见反馈的提醒宠物（有待我验收 / 确认的意见时从角落冒出来）：灌几条样例意见，以录入员身份在两个工作台里实际走一遍
//     feedback           意见反馈的参考文件（Excel、CSV、Word、PDF、PPT、网页、文本、压缩包）：从文件选框选、超出的和不合规的挡掉、上传、详情里下载、留言里带文件
//     audit              外壳体检（小字 / 溢出 / 截断 / 指示块），深浅两色 × 六个宽度，结果写成 JSON；查出问题时逐项列出来，退出码 1
//     shots              整套截图，深浅两色（浅色直接在输出目录里，深色在它的 dark 子目录）
//     errors:<路径>,…    直接打开这些页面（不经过工作台，如 errors:/weigh,/badge），各收集 12 秒内的脚本报错；有报错时汇总里记「有报错」，不算失败
//   --keep              跑完不删临时目录（截图、体检结果在里面，路径最后会打印）
//
// 浏览器：默认找本机的 Edge / Chrome，也可以用环境变量 LEDGER_BROWSER 指定可执行文件。
// 需要 Node 22 或更新（服务端用到 node:sqlite）。单个脚本也可以单独跑，参数见各文件开头。
const { spawn, spawnSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path"), net = require("net"), crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..", "..");
const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const names = argv.filter((a) => !a.startsWith("--"));
const CHECKS = {
  entry: { file: "entry-check.js", title: "入口", extra: (c) => [c.out] },
  shell: { file: "shell-func-check.js", title: "外壳功能", extra: (c) => [c.editor, c.editorPass] },
  nav: { file: "own-nav-check.js", title: "带自己导航的页面", extra: (c) => [c.out] },
  theme: { file: "theme-func-check.js", title: "外观设置", extra: () => [] },
  rail: { file: "rail-more-check.js", title: "导航轨淡出条", extra: (c) => [c.out] },
  pet: { file: "feedback-pet-check.js", title: "提醒宠物", extra: (c) => [c.editor, c.editorPass, c.out] },
  feedback: { file: "feedback-file-check.js", title: "意见反馈参考文件", extra: (c) => [c.editor, c.editorPass, c.out] },
  audit: { file: "shell-audit.js", title: "外壳体检", extra: (c) => [c.out, "light"], again: (c) => [c.out, "dark"], toFile: (c, i) => path.join(c.out, "audit-" + i + ".json") },
  shots: { file: "shell-shots.js", title: "截图", extra: (c) => [c.out, "light", c.editorPass, c.editor], again: (c) => [path.join(c.out, "dark"), "dark"], toFile: (c, i) => path.join(c.out, "shots-" + i + ".log") },
};

function findBrowser() {
  const cands = [process.env.LEDGER_BROWSER,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
  return cands.find((p) => fs.existsSync(p));
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => crypto.randomBytes(n).toString("base64url");

(async () => {
  const exe = findBrowser();
  if (!exe) { console.error("没找到浏览器：默认位置没有 Edge / Chrome，请用环境变量 LEDGER_BROWSER 指定可执行文件"); process.exit(2); }
  if (Number(process.versions.node.split(".")[0]) < 22) { console.error("需要 Node 22 或更新（服务端用到 node:sqlite），现在是 " + process.version); process.exit(2); }
  for (const n of names) {
    const key = n.split(":")[0];
    if (key !== "errors" && !CHECKS[key]) { console.error("不认识的检查名：" + n + "；可用：" + Object.keys(CHECKS).join(" ") + "，以及 errors:<路径>,…"); process.exit(2); }
    if (key === "errors" && !(n.split(":")[1] || "").trim()) { console.error("errors 后面要跟页面路径，如 errors:/weigh,/badge"); process.exit(2); }
  }
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-browser-check-"));
  const out = path.join(tmp, "out");
  fs.mkdirSync(out);
  const admin = { user: "testadmin", pass: rand(9) }, editor = { user: "testeditor", pass: rand(9) };
  const child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT, stdio: ["ignore", "ignore", "pipe"],
    env: Object.assign({}, process.env, { HOST: "127.0.0.1", PORT: String(port), DB_PATH: path.join(tmp, "test.db"), BACKUP_DIR: path.join(tmp, "backups"), RELEASES_DIR: path.join(tmp, "releases"),
      GIT_REPO_DIR: ROOT, AUTH_SECRET: rand(24), INIT_ADMIN_USER: admin.user, INIT_ADMIN_PASS: admin.pass, FEEDBACK_THROTTLE_MS: "0", FB_DEV_ACCOUNTS: admin.user }),   // 提醒宠物的检查要连着提交几条样例意见，关掉提交节流（节流本身由 ci/smoke.js 另起服务验）；浏览器检查用管理员测试账号写确认卡、改状态：意见反馈里只有名单里的账号是开发者，这里把它列进去
  });
  let serverErr = "";
  child.stderr.on("data", (d) => { serverErr += d; });

  // 收尾：停服务、删临时目录（rmSync 自带重试，等进程放开数据库文件的锁）
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { child.kill(); } catch (e) {}
    if (KEEP) { console.log("临时目录留着：" + tmp); return; }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 }); }
    catch (e) { console.error("临时目录没删掉（可以手动删）：" + tmp + " — " + e.message); }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });
  process.on("uncaughtException", (e) => { console.error("出错：", e && e.stack || e); cleanup(); process.exit(1); });

  // 等服务起来
  let up = false;
  for (let i = 0; i < 80 && child.exitCode === null; i++) {
    try { if ((await fetch(base + "/api/health")).ok) { up = true; break; } } catch (e) {}
    await sleep(250);
  }
  if (!up) { console.error("本地测试服务没起来：\n" + serverErr.slice(-1500)); cleanup(); process.exit(1); }
  // 建一个录入员账号（外壳功能检查里要用到非管理员）
  {
    const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: admin.user, password: admin.pass }) });
    const cookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie")]).map((c) => c.split(";")[0]).join("; ");
    const x = await fetch(base + "/api/admin/users", { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ username: editor.user, display_name: "测试录入员", role: "editor", password: editor.pass }) });
    if (x.status !== 200) { console.error("建测试录入员账号失败：" + x.status + " " + (await x.text())); cleanup(); process.exit(1); }
  }
  console.log("本地测试服务 " + base + "（临时库，跑完即删）｜浏览器 " + exe);

  const ctx = { exe, base, user: admin.user, pass: admin.pass, editor: editor.user, editorPass: editor.pass, out };
  const list = names.length ? names : ["entry", "shell", "nav", "theme", "rail"];
  const results = [];
  // 退出码：0 = 通过；脚本被信号杀掉时 status 是 null，也算没过
  const codeOf = (r) => (r.status === 0 ? 0 : (r.status || 1));
  for (const n of list) {
    const key = n.split(":")[0];
    if (key === "errors") {
      const paths = n.slice("errors:".length).split(",").map((s) => s.trim()).filter(Boolean);
      if (!paths.length) { console.error("errors 后面要跟页面路径，如 errors:/weigh,/badge"); results.push([n, 2, false]); continue; }
      console.log("\n===== 页面报错：" + paths.join(" "));
      const r = spawnSync(process.execPath, [path.join(__dirname, "page-errors.js"), ctx.exe, ctx.base, ctx.user, ctx.pass].concat(paths), { stdio: "inherit" });
      results.push([n, r.status === 3 || r.status === 0 ? 0 : (r.status || 1), r.status === 3]);   // 3 = 有页面报错：这个模式只列出来，不算失败
      continue;
    }
    const c = CHECKS[key];
    const runs = [c.extra(ctx)].concat(c.again ? [c.again(ctx)] : []);
    for (let i = 0; i < runs.length; i++) {
      const args = [path.join(__dirname, c.file), ctx.exe, ctx.base, ctx.user, ctx.pass].concat(runs[i]);
      console.log("\n===== " + c.title + (c.again ? (i ? "（深色）" : "（浅色）") : ""));
      let r;
      if (c.toFile) {   // 输出很多（JSON / 日志）的检查：标准输出写进文件
        const fd = fs.openSync(c.toFile(ctx, i), "w");
        try { r = spawnSync(process.execPath, args, { stdio: ["ignore", fd, "inherit"] }); } finally { fs.closeSync(fd); }
        console.log("结果写在 " + c.toFile(ctx, i));
      } else r = spawnSync(process.execPath, args, { stdio: "inherit" });
      results.push([n + (c.again ? (i ? "（深色）" : "（浅色）") : ""), codeOf(r), false]);
    }
  }
  console.log("\n===== 汇总");
  let bad = 0;
  for (const [n, code, noted] of results) { console.log((code !== 0 ? "没过  " : noted ? "有报错 " : "通过  ") + n + (code ? "（退出码 " + code + "）" : "")); if (code) bad++; }
  cleanup();
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error("出错：", e && e.stack || e); process.exit(1); });
