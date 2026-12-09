// 真浏览器（无头 Edge + 临时配置目录）里给「单页切换的新工作台」拍一整套截图。只打本地测试服务。
// 用法：node shell-shots.js <browser.exe> <base> <user> <pass> <outDir> <light|dark> [editor-pass] [editor-user]
//   最后两个参数可选：给了录入员密码就用录入员账号另拍一组（左侧栏只有工作台和业务板块）；录入员账号不写 = testeditor
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass, outDir, theme = "light", editorPass, editorUser = "testeditor"] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-shell-"));
fs.mkdirSync(outDir, { recursive: true });
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { shots: [], errors: [] };
let ws;
(async () => {
  let ver;
  for (let i = 0; i < 80; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); } }
  if (!ver) throw new Error("browser did not start");
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); return; }
    if (d.method === "Runtime.exceptionThrown") out.errors.push((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description || d.params.exceptionDetails.text || "").slice(0, 200));
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { targetId } = await send("Target.createTarget", { url: base + "/login" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `(function(){function add(){if(!document.documentElement||document.getElementById("__noanim"))return;var s=document.createElement("style");s.id="__noanim";s.textContent="*,*::before,*::after{transition:none!important;animation:none!important}";(document.head||document.documentElement).appendChild(s);}if(document.documentElement)add();new MutationObserver(add).observe(document,{childList:true,subtree:true});})()` }, sessionId);
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const click = async (x, y) => { for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 }, sessionId); };
  const clickEl = async (selectorExpr) => { const b = await evaluate(`(() => { const el = ${selectorExpr}; if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`); if (!b) return false; await sleep(120); await click(b.x, b.y); return true; };
  const key = async (k, mods, code, vk) => { await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, modifiers: mods, code, windowsVirtualKeyCode: vk }, sessionId); await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mods, code, windowsVirtualKeyCode: vk }, sessionId); };
  const shot = async (name) => { await sleep(250); const r = await send("Page.captureScreenshot", { format: "png" }, sessionId); fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(r.data, "base64")); out.shots.push(name); return name; };
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(700); };
  const go = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
  for (let i = 0; i < 50 && (await evaluate(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  await viewport(1440, 900);
  // PGSync 页面（收发存、称重、报废……）新设备第一次打开会自动刷新一次，先让它们在这台「新设备」上都开一遍
  out.login = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(pass)} }) }).then((r) => r.status)`);
  if (out.login !== 200) throw new Error("管理员登录失败（状态码 " + out.login + "）：检查账号和密码，以及这个地址是不是本地测试服务");
  await go(base + "/console-v2", 5500);
  for (const p of ["/wms-v2?mod=compound", "/weigh", "/badge", "/kaoqin-warn-kpi", "/kaoqin-gangxiao", "/huisi", "/huisi-fhj", "/glm", "/panel"]) {
    await evaluate(`openModule(${JSON.stringify(p)})`); await sleep(3500);
  }
  await evaluate(`V2_APPEARANCE.set(${JSON.stringify({ theme: theme, density: "regular", railCollapsed: false, navBizOpen: true })})`);
  await go(base + "/console-v2", 5500);
  await shot("home-1440");
  await evaluate(`document.querySelector("#pane-home .dash").scrollTop = 9999`); await sleep(500);
  await shot("home-1440-bottom");
  await evaluate(`document.querySelector("#pane-home .dash").scrollTop = 0`);
  await evaluate(`document.getElementById("userTrigger").click()`); await sleep(500);
  await shot("menu-1440");
  await evaluate(`document.body.click()`); await sleep(200);
  await click(820, 520); await sleep(200);
  await key("k", 2, "KeyK", 75); await sleep(700);
  await shot("palette-1440");
  await key("Escape", 0, "Escape", 27); await sleep(300);
  const adminViews = ["dashboard", "users", "tokens", "update", "backups", "batches", "loginlog", "operlog"];
  for (const v of adminViews) { await evaluate(`openModule("/admin-v2?view=${v}")`); await sleep(v === "dashboard" || v === "update" ? 4500 : 2500); await shot("admin-" + v + "-1440"); }
  out.admin = await evaluate(`({ hash: location.hash, crumbs: document.getElementById("crumbGroup").textContent + " / " + document.getElementById("crumbTitle").textContent, active: [...document.querySelectorAll("#railNav .nav-item.is-active")].map((b) => b.textContent.trim()).join(","), thumb: document.getElementById("navThumb").style.transform, loaded: openTabs.map((t) => t.id).join(",") })`);
  for (const [id, p, wait] of [["wms", "/wms-v2?mod=compound", 2500], ["weigh", "/weigh", 3000], ["badge", "/badge", 3000], ["kaoqin-warn-kpi", "/kaoqin-warn-kpi", 3000], ["huisi", "/huisi", 3000]]) {
    await evaluate(`openModule(${JSON.stringify(p)})`); await sleep(wait); await shot("biz-" + id + "-1440");
  }
  out.biz = await evaluate(`({ hash: location.hash, crumbs: document.getElementById("crumbGroup").textContent + " / " + document.getElementById("crumbTitle").textContent, active: [...document.querySelectorAll("#railNav .nav-item.is-active")].map((b) => b.textContent.trim()).join(","), thumb: document.getElementById("navThumb").style.transform, railScroll: [document.getElementById("railNav").scrollTop, document.getElementById("railNav").scrollHeight, document.getElementById("railNav").clientHeight] })`);
  // 折叠导航轨
  await clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`); await sleep(900);
  await shot("rail-collapsed-1440");
  out.collapsed = await evaluate(`document.getElementById("frame").className`);
  await clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`); await sleep(600);
  // 回工作台 + 收起「业务板块」
  await evaluate(`activateHome()`); await sleep(500);
  await clickEl(`document.getElementById("bizToggle")`); await sleep(600);
  await shot("home-biz-closed-1440");
  out.bizClosed = await evaluate(`document.getElementById("bizGroup").className`);
  await clickEl(`document.getElementById("bizToggle")`); await sleep(400);
  for (const [w, h] of [[1366, 768], [1100, 800], [768, 1024], [390, 844]]) {
    await evaluate(`activateHome()`); await sleep(400);
    await viewport(w, h); await sleep(400);
    await shot("home-" + w);
    await evaluate(`openModule("/admin-v2?view=users")`); await sleep(1500); await shot("admin-users-" + w);
    await evaluate(`openModule("/wms-v2?mod=compound")`); await sleep(2500); await shot("biz-wms-" + w);
    out["w" + w] = await evaluate(`({ docScrollW: document.documentElement.scrollWidth, vw: innerWidth, frame: document.getElementById("frame").getBoundingClientRect().width })`);
  }
  // 手机宽度的抽屉
  await evaluate(`activateHome()`); await sleep(400);
  await clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`); await sleep(900);
  await shot("home-drawer-390");
  out.drawer = await evaluate(`({ frame: document.getElementById("frame").className, rail: getComputedStyle(document.querySelector(".rail")).translate, scrim: !!document.querySelector(".rail-scrim") })`);
  await evaluate(`closeMobileMenu()`); await sleep(300);
  await viewport(1440, 900); await sleep(300);
  // 录入员账号：左侧栏只有工作台和业务板块
  if (editorPass) {
    await evaluate(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);
    const editorLogin = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(editorUser)}, password: ${JSON.stringify(editorPass)} }) }).then((r) => r.status)`);
    if (editorLogin !== 200) throw new Error("录入员登录失败（状态码 " + editorLogin + "）：账号 " + editorUser + " 在这个测试库里没有，或密码不对");
    await go(base + "/console-v2", 5500);
    await shot("editor-home-1440");
    out.editor = await evaluate(`({ role: currentUser && currentUser.role, user: currentUser && currentUser.username, groups: [...document.querySelectorAll("#railNav .nav-group-title")].map((b) => b.textContent.trim()), items: [...document.querySelectorAll("#railNav .nav-item")].map((b) => b.textContent.trim()) })`);
  }
  console.log(JSON.stringify(out, null, 1));
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
