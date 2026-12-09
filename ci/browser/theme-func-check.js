// 真浏览器（无头 Edge + 临时配置目录）里复核「统一主题 + 外观设置 + 入口并入」的新行为。只打本地测试服务。
// 用法：node theme-func-check.js <browser.exe> <base> <user> <pass>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-func-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nPass = 0, nFail = 0;
const check = (name, ok, detail) => { if (ok) nPass++; else nFail++; console.log((ok ? "ok   " : "FAIL ") + name + (ok || detail === undefined ? "" : " :: " + JSON.stringify(detail))); };
let ws;
const attach = async (url) => {
  const { targetId } = await send("Target.createTarget", { url });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `(function(){function add(){if(!document.documentElement||document.getElementById("__noanim"))return;var s=document.createElement("style");s.id="__noanim";s.textContent="*,*::before,*::after{transition:none!important;animation:none!important}";(document.head||document.documentElement).appendChild(s);}if(document.documentElement)add();new MutationObserver(add).observe(document,{childList:true,subtree:true});})()` }, sessionId);
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const click = async (x, y) => { for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 }, sessionId); };
  const clickEl = async (selectorExpr) => { const b = await ev(`(() => { const el = ${selectorExpr}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`); if (!b) return false; await sleep(150); await click(b.x, b.y); return true; };
  const go = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
  return { sessionId, ev, click, clickEl, go };
};
(async () => {
  let ver;
  for (let i = 0; i < 80; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); } }
  if (!ver) throw new Error("browser did not start");
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); } };
  send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const A = await attach(base + "/login");
  for (let i = 0; i < 50 && (await A.ev(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  const loginStatus = await A.ev(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(pass)} }) }).then((r) => r.status)`);
  if (loginStatus !== 200) throw new Error("管理员登录失败（状态码 " + loginStatus + "）：检查账号和密码，以及这个地址是不是本地测试服务");
  const THEME = `(() => { const t = (f) => { const el = f && document.querySelector(f); return el && el.contentDocument ? el.contentDocument.documentElement.dataset.theme : null; }; return { shell: document.documentElement.dataset.theme, density: document.documentElement.dataset.density, admin: t("#pane-admin iframe"), wms: t("#pane-wms iframe"), menuOpen: document.getElementById("userMenu").classList.contains("open"), hash: location.hash }; })()`;
  await A.go(base + "/console-v2", 5500);
  // 1. 账号菜单里用真实鼠标点「深色」：外壳、首页面板跟着变，菜单不收起
  check("菜单：点开账号菜单", await A.clickEl(`document.getElementById("userTrigger")`));
  await sleep(300);
  check("菜单：点「深色」", await A.clickEl(`document.querySelector('#umThemeSeg button[data-theme="dark"]')`));
  await sleep(600);
  let s = await A.ev(THEME);
  check("外观：外壳变深色、点选后菜单不收起", s.shell === "dark" && s.menuOpen, s);
  await A.ev(`document.body.click()`);
  // 2. 管理页、收发存页都跟着
  await A.ev(`openModule("/admin-v2?view=users")`);
  await sleep(4500);
  s = await A.ev(THEME);
  check("外观：嵌在工作台里的管理页是深色", s.admin === "dark", s);
  check("入口：工作台嵌的管理页地址带 embed=1 和要打开的那一页，地址栏里不露 embed=1", (await A.ev(`document.querySelector("#pane-admin iframe").getAttribute("src")`)) === "/admin-v2?embed=1&view=users" && s.hash === "#/admin-v2?view=users", s.hash);
  await A.ev(`openModule("/wms-v2?mod=compound")`);
  await sleep(9000);
  s = await A.ev(THEME);
  check("外观：收发存新版页是深色", s.wms === "dark", s);
  check("外观：收发存页的同步角标标了状态（深色下按它盖颜色）", /^ok|warn|idle$/.test(await A.ev(`document.querySelector("#pane-wms iframe").contentDocument.querySelector(".wv-sync").dataset.state`)));
  // 3. 第二个标签页跟着变（storage 事件）
  const B = await attach(base + "/console-v2");
  await sleep(5500);
  check("同步：另一个标签页打开时是同一种外观", (await B.ev(`document.documentElement.dataset.theme`)) === "dark");
  await B.ev(`V2_APPEARANCE.set({ theme: "light" })`);
  await sleep(600);
  s = await A.ev(THEME);
  check("同步：在另一个标签页改成浅色，这一页的外壳、管理页、收发存页都跟着变", s.shell === "light" && s.admin === "light" && s.wms === "light", s);
  // 4. 表格密度
  await A.ev(`V2_APPEARANCE.set({ density: "compact" })`);
  await sleep(600);
  check("外观：表格密度改「紧凑」，管理页跟着", (await A.ev(`document.querySelector("#pane-admin iframe").contentDocument.documentElement.dataset.density`)) === "compact");
  // 4b. 跟着变的时候管理页不往存储里写（以前会把自己内存里的旧设置写回去，两个标签页同时开着时互相盖掉）
  await A.ev(`(() => { document.querySelectorAll("#pane-admin iframe").forEach((f) => { const w = f.contentWindow; w.__w = 0; const o = w.Storage.prototype.setItem; w.Storage.prototype.setItem = function (k, v) { if (k === "ledger.v2.appearance") w.__w++; return o.call(this, k, v); }; }); return true; })()`);
  await A.ev(`V2_APPEARANCE.set({ theme: "dark" })`);
  await sleep(600);
  const writes = await A.ev(`[...document.querySelectorAll("#pane-admin iframe")].map((f) => f.contentWindow.__w)`);
  check("同步：工作台改外观时，嵌着的管理页只跟着变、不往存储里写", writes.length >= 1 && writes.every((n) => n === 0), writes);
  // 5. 记住：重新打开还是上次的设置
  await A.ev(`V2_APPEARANCE.set({ theme: "dark", density: "comfy" })`);
  await A.go(base + "/console-v2", 5500);
  s = await A.ev(THEME);
  check("记住：重新打开工作台，外观与密度都还在", s.shell === "dark" && s.density === "comfy", s);
  // 6. 搜索面板：输入「浅色」回车 → 浅色
  await A.click(820, 520); await sleep(200);
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "k", modifiers: 2, code: "KeyK", windowsVirtualKeyCode: 75 }, A.sessionId);
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", modifiers: 2, code: "KeyK", windowsVirtualKeyCode: 75 }, A.sessionId);
  await sleep(500);
  await A.ev(`(() => { const i = document.getElementById("palInput"); i.value = "浅色"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  await sleep(300);
  const pal = await A.ev(`({ n: palFiltered.length, first: palFiltered[0] && palFiltered[0].name })`);
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, A.sessionId);
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, A.sessionId);
  await sleep(600);
  check("搜索面板：搜「浅色」只剩外观命令，回车后变浅色、面板关上", pal.n === 1 && /浅色/.test(pal.first || "") && (await A.ev(`document.documentElement.dataset.theme`)) === "light" && !(await A.ev(`document.getElementById("paletteModal").classList.contains("open")`)), pal);
  // 7. 老的管理后台外观设置带过来（两个标签页都开着：不能有谁把刚存进去的设置盖回去）
  await A.ev(`localStorage.removeItem("ledger.v2.appearance"); localStorage.setItem("ledger.adminV2.appearance", JSON.stringify({ theme: "dark", density: "compact", railCollapsed: false, bizOpen: false }))`);
  await sleep(1500);
  const migNow = await A.ev(`({ stored: localStorage.getItem("ledger.v2.appearance") })`);
  await A.go(base + "/console-v2", 5500);
  s = await A.ev(THEME);
  const migrated = await A.ev(`localStorage.getItem("ledger.v2.appearance")`);
  check("带过来：只有老的管理后台设置（深色 / 紧凑）时，工作台按它来，并存进新的共用设置", s.shell === "dark" && s.density === "compact" && /"dark"/.test(migrated || ""), { s, migrated, migNow });
  // 8. 跟随系统（模拟系统深浅变化）。后台页里浏览器不派发「系统深浅变化」事件（真实使用里标签页看得见才会收到），所以先把这一页调到前台
  const PROBE = `(() => { window.__mq = []; const log = (tag) => window.__mq.push([Date.now() % 1000000, tag, document.documentElement.dataset.theme, matchMedia("(prefers-color-scheme: dark)").matches, document.visibilityState]); const q = matchMedia("(prefers-color-scheme: dark)"); q.addEventListener("change", () => log("change")); window.addEventListener("ledger:appearance", () => log("appearance")); return { vis: document.visibilityState, mq: q.matches, th: document.documentElement.dataset.theme }; })()`;
  await send("Page.bringToFront", {}, A.sessionId);
  await sleep(400);
  await A.ev(`V2_APPEARANCE.set({ theme: "auto" })`);
  await sleep(300);
  const p0 = await A.ev(PROBE);
  const sw = async (v) => { await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: v }] }, A.sessionId); await sleep(700); return A.ev(`({ theme: document.documentElement.dataset.theme, mq: matchMedia("(prefers-color-scheme: dark)").matches })`); };
  const d1 = await sw("dark"), l1 = await sw("light"), d2 = await sw("dark"), l2 = await sw("light");
  await sleep(800);
  const mqLog = await A.ev(`window.__mq`);
  const sysLight = await A.ev(`({ theme: document.documentElement.dataset.theme, mq: matchMedia("(prefers-color-scheme: dark)").matches, stored: localStorage.getItem("ledger.v2.appearance"), vis: document.visibilityState })`);
  check("跟随系统：系统切到深色、切回浅色，工作台不用刷新就跟着变（测试页在前台）", p0.vis === "visible" && d1.theme === "dark" && l1.theme === "light" && d2.theme === "dark" && l2.theme === "light" && sysLight.theme === "light", { p0, d1, l1, d2, l2, sysLight, mqLog });
  await A.ev(`V2_APPEARANCE.set({ theme: "light", density: "regular" })`);
  // 9. 入口：直接打开 /admin-v2（带参数）——单页切换的外壳里，管理页是左侧栏里单独的一项
  await A.go(base + "/admin-v2?view=tokens", 6500);
  const entry = await A.ev(`({ path: location.pathname + location.hash, shell: document.documentElement.hasAttribute("data-ledger-shell"), active: [...document.querySelectorAll("#railNav .nav-item.is-active")].map((b) => b.textContent.trim()).join(","), page: (document.querySelector("#pane-admin iframe") || {}).contentDocument ? document.querySelector("#pane-admin iframe").contentDocument.querySelector(".page").dataset.page : null, nested: !!document.querySelector("#pane-admin iframe") && document.querySelector("#pane-admin iframe").contentDocument.documentElement.hasAttribute("data-ledger-shell"), hash: location.hash })`);
  check("入口：直接打开 /admin-v2?view=tokens → 工作台的「导入令牌」，没有套娃，地址栏 #/admin-v2?view=tokens 不带 embed=1", entry.shell && entry.active === "导入令牌" && entry.page === "tokens" && entry.hash === "#/admin-v2?view=tokens" && !entry.nested && !entry.path.includes("embed"), entry);
  await A.go(base + "/admin-v2?demo=1", 4000);
  const demo = await A.ev(`({ demo: !!document.querySelector(".demo-ribbon"), rail: getComputedStyle(document.querySelector(".rail")).display, shell: document.documentElement.hasAttribute("data-ledger-shell"), standalone: !IN_CONSOLE })`);
  check("演示模式：/admin-v2?demo=1 仍是独立的一页（有自己的侧栏）", demo.demo && demo.rail !== "none" && !demo.shell, demo);
  // 11. 独立打开的管理页：自己的外观面板、导航轨、业务板块、命令面板 改了 → 存进共用设置，重开还在
  const ADMIN_ST = `({ stored: JSON.parse(localStorage.getItem("ledger.v2.appearance") || "null"), theme: document.documentElement.dataset.theme, density: document.documentElement.dataset.density, collapsed: document.getElementById("frame").classList.contains("is-collapsed"), bizOpen: document.getElementById("bizGroup").classList.contains("is-open"), dialog: !!document.querySelector(".pref-row") })`;
  await A.ev(`V2_APPEARANCE.set({ theme: "light", density: "regular", railCollapsed: false, bizOpen: false }); openAppearanceDialog()`);
  await sleep(500);
  await A.clickEl(`[...document.querySelectorAll('.segmented[aria-label="主题"] button')].find((b) => b.dataset.seg === "dark")`);
  await A.clickEl(`[...document.querySelectorAll('.segmented[aria-label="表格密度"] button')].find((b) => b.dataset.seg === "compact")`);
  await A.clickEl(`document.querySelector(".pref-row .switch")`);
  await sleep(400);
  let a1 = await A.ev(ADMIN_ST);
  check("管理页外观面板：点「深色」「紧凑」和「折叠导航轨」→ 本页变了并存进共用设置", a1.theme === "dark" && a1.density === "compact" && a1.collapsed && a1.stored.theme === "dark" && a1.stored.density === "compact" && a1.stored.railCollapsed === true, a1);
  await A.clickEl(`document.querySelector('[data-close="1"]')`);
  await sleep(300);
  await A.clickEl(`document.querySelector('[data-act="toggle-rail"]')`);
  await A.clickEl(`document.getElementById("bizToggle")`);
  await sleep(400);
  let a2 = await A.ev(ADMIN_ST);
  check("管理页导航轨按钮、业务板块开关：改了存进共用设置（外观不变）", !a2.collapsed && a2.bizOpen && a2.stored.railCollapsed === false && a2.stored.bizOpen === true && a2.stored.theme === "dark" && !a2.dialog, a2);
  await A.ev(`openPalette()`);
  await sleep(400);
  await A.ev(`(() => { const i = document.querySelector(".cmd-input input"); i.value = "切换到浅色"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  await sleep(300);
  await A.clickEl(`document.querySelector(".cmd-results .cmd-item")`);
  await sleep(500);
  let a3 = await A.ev(ADMIN_ST);
  check("管理页命令面板：「切换到浅色」生效并存进共用设置", a3.theme === "light" && a3.stored.theme === "light" && a3.density === "compact" && a3.bizOpen, a3);
  await A.go(base + "/admin-v2?demo=1", 4000);
  let a4 = await A.ev(ADMIN_ST);
  check("管理页重开：深浅、密度、业务板块展开都还是刚才的", a4.theme === "light" && a4.density === "compact" && a4.bizOpen && !a4.collapsed, a4);
  await A.ev(`V2_APPEARANCE.set({ theme: "light", density: "regular", railCollapsed: false, bizOpen: false })`);
  // 10. 登录过期：管理页标签还没打开时点「系统管理」→ 去登录页并带上回新版
  await A.go(base + "/console-v2", 5500);
  await A.ev(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);
  await A.ev(`openModule("/admin-v2?view=users")`);
  await sleep(3500);
  const lost = await A.ev(`({ path: location.pathname, search: decodeURIComponent(location.search) })`);
  check("登录过期：回到登录页，并带上「登录后回新版工作台的系统管理」", lost.path === "/login" && /next=\/console-v2#\/admin-v2/.test(lost.search), lost);
  console.log("THEME_FUNC " + nPass + " passed, " + nFail + " failed");
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
