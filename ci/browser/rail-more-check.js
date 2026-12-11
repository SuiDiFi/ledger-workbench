// 检查新版工作台导航轨的「下面还有」淡出条：条目比轨高时底边有淡出、滚到底收掉、往下滚过之后顶边有淡出；
// 轨里放得下的时候两个都没有。顺带把导航轨区域截几张图。
// 用法：node rail-more-check.js <browser.exe> <base> <user> <pass> <outDir>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, password, outDir] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9900 + Math.floor(Math.random() * 90);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-railmore-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1920,1200", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws; let pass = 0, fail = 0;
const check = (name, ok, extra) => { console.log((ok ? "ok   " : "FAIL ") + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); ok ? pass++ : fail++; };
(async () => {
  let ver;
  for (let i = 0; i < 80; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); } }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); } };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { targetId } = await send("Target.createTarget", { url: base + "/login" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId); await send("Runtime.enable", {}, sessionId);
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
  const evaluate = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text)); return r.result.value; };
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(700); };
  const shot = async (name, clip) => { const r = await send("Page.captureScreenshot", Object.assign({ format: "png" }, clip ? { clip: Object.assign({ scale: 2 }, clip) } : {}), sessionId); fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(r.data, "base64")); };
  for (let i = 0; i < 50 && (await evaluate(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  const loginStatus = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(password)} }) }).then((r) => r.status)`);
  if (loginStatus !== 200) throw new Error("login status " + loginStatus);
  await send("Page.navigate", { url: base + "/console-v2" }, sessionId); await sleep(5000);
  await evaluate(`V2_APPEARANCE.set({ theme: "light", density: "regular", railCollapsed: false, navBizOpen: true })`); await sleep(600);
  const STATE = `(() => { const n = document.getElementById("railNav"); const r = n.getBoundingClientRect(); return { hasMore: n.classList.contains("has-more"), scrolled: n.classList.contains("is-scrolled"), top: Math.round(n.scrollTop), max: n.scrollHeight - n.clientHeight, navH: Math.round(r.height), railRight: Math.round(document.querySelector(".rail").getBoundingClientRect().right),
    fadeAfter: (() => { const cs = getComputedStyle(n, "::after"); return { content: cs.content, h: n.classList.contains("has-more") ? Math.round(parseFloat(cs.height)) : 0 }; })() }; })()`;
  // 先把两个管理页装进来（页面自己会 reload 一次），避免检查中途被重载打断
  await evaluate(`openModule("/admin-v2?view=users")`); await sleep(3500);
  await evaluate(`openModule("/admin-v2?view=operlog")`); await sleep(2500);

  await viewport(1366, 768);
  await evaluate(`activateHome()`); await sleep(800);
  let s = await evaluate(STATE);
  check("1366×768 工作台：条目比轨高，底边有淡出条", s.hasMore && !s.scrolled && s.max > 2 && s.fadeAfter.h === 36, s);
  await shot("rail-1366-home", { x: 0, y: 580, width: 260, height: 183 });
  await evaluate(`document.getElementById("railNav").scrollTop = 0`); await sleep(200);
  // 用真实滚轮往下滚 120px
  await send("Input.synthesizeScrollGesture", { x: 110, y: 500, xDistance: 0, yDistance: -120, speed: 1200, gestureSourceType: "mouse" }, sessionId); await sleep(600);
  s = await evaluate(STATE);
  check("1366×768 滚轮往下滚 120：顶边和底边都有淡出条", s.hasMore && s.scrolled && s.top > 0, s);
  await shot("rail-1366-scrolled", { x: 0, y: 0, width: 260, height: 763 });
  await evaluate(`document.getElementById("railNav").scrollTop = 99999`); await sleep(500);
  s = await evaluate(STATE);
  check("1366×768 滚到底：底边淡出条收掉，顶边淡出条还在", !s.hasMore && s.scrolled && Math.abs(s.top - s.max) <= 1, s);
  await shot("rail-1366-bottom", { x: 0, y: 580, width: 260, height: 183 });
  await evaluate(`openModule("/admin-v2?view=operlog")`); await sleep(1500);
  s = await evaluate(STATE);
  check("1366×768 打开靠下的「操作日志」：导航轨自己滚到它、当前项完整看得见", await evaluate(`(() => { const a = document.querySelector("#railNav .nav-item.is-active"), n = document.getElementById("railNav"); const x = a.getBoundingClientRect(), y = n.getBoundingClientRect(); return a.textContent.trim() === "操作日志" && x.top >= y.top && x.bottom <= y.bottom + 1; })()`), s);

  await viewport(1440, 900);
  await evaluate(`activateHome()`); await sleep(800);
  s = await evaluate(STATE);
  check("1440×900 工作台：条目仍比轨高，底边有淡出条", s.hasMore && !s.scrolled && s.fadeAfter.h === 36, s);
  await shot("rail-1440-home", { x: 0, y: 700, width: 260, height: 195 });
  await evaluate(`V2_APPEARANCE.set({ theme: "dark" })`); await sleep(700);
  s = await evaluate(STATE);
  check("1440×900 深色：淡出条跟着在", s.hasMore && !s.scrolled, s);
  await shot("rail-1440-home-dark", { x: 0, y: 700, width: 260, height: 195 });
  await evaluate(`V2_APPEARANCE.set({ theme: "light", railCollapsed: true })`); await sleep(900);
  s = await evaluate(STATE);
  check("1440×900 导航轨收成图标：淡出条还在（条目数没变）", s.hasMore && await evaluate(`document.getElementById("frame").classList.contains("is-collapsed")`), s);
  await shot("rail-1440-collapsed", { x: 0, y: 700, width: 110, height: 195 });
  await evaluate(`V2_APPEARANCE.set({ railCollapsed: false, navBizOpen: false })`); await sleep(900);
  s = await evaluate(STATE);
  check("1440×900 「业务板块」收起：放得下了，淡出条收掉", !s.hasMore && !s.scrolled && s.max <= 2, s);
  await evaluate(`V2_APPEARANCE.set({ navBizOpen: true })`); await sleep(900);

  // 2026-12-07 左侧栏「业务板块」多了「意见反馈」（19px），2026-12-09 又多了「产量统计」（再多 40px → 合计约 59px），
  // 2026-12-12 再加「压出产量」（再多 40px → 合计约 99px）。
  // 「窗口够高时全部放得下」改用 1920×1200 验证；1080 下现在的样子单独记一条，别让它变成没人知道的回归。
  // （真实浏览器里视口不到 1080 高，管理员这一列在此之前就要滚动；只读/录入账号没有下面三组管理页面，放得下。）
  await viewport(1920, 1080);
  await evaluate(`activateHome()`); await sleep(800);
  s = await evaluate(STATE);
  check("1920×1080 工作台：条目比轨高约 99px（多了「意见反馈」「产量统计」「压出产量」），底边有淡出条、顶边没有", s.hasMore && !s.scrolled && s.max > 0 && s.max <= 120, s);

  await viewport(1920, 1200);
  await evaluate(`activateHome()`); await sleep(800);
  s = await evaluate(STATE);
  check("1920×1200 工作台：全部放得下，两个淡出条都没有", !s.hasMore && !s.scrolled && s.max <= 2, s);

  await viewport(1366, 768);
  await evaluate(`openModule("/admin-v2?view=operlog")`); await sleep(1200);
  await viewport(1920, 1200); await sleep(900);
  s = await evaluate(STATE);
  check("窗口从矮拉到高：淡出条跟着收掉", !s.hasMore && !s.scrolled, s);
  await viewport(1366, 768); await sleep(900);
  s = await evaluate(STATE);
  check("窗口从高拉回矮：底边淡出条回来", s.hasMore, s);

  console.log(`RAIL_MORE ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
