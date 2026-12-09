// 给新版工作台的外壳自己做体检（只看外壳自己的文字与元素，不看内嵌的业务页面）：
//   小于 12 号的文字、横向溢出、左侧栏名称被截成省略号、导航指示块是否贴着当前项、各宽度下外框尺寸。
// 明细 JSON 写在标准输出；人看的汇总写在标准错误。查出问题时退出码 1。
// 用法：node shell-audit.js <browser.exe> <base> <user> <pass> <outDir> <light|dark>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass, outDir, theme = "light"] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-shaudit-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
let ws;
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
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `(function(){function add(){if(!document.documentElement||document.getElementById("__noanim"))return;var s=document.createElement("style");s.id="__noanim";s.textContent="*,*::before,*::after{transition:none!important;animation:none!important}";(document.head||document.documentElement).appendChild(s);}if(document.documentElement)add();new MutationObserver(add).observe(document,{childList:true,subtree:true});})()` }, sessionId);
  const evaluate = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text)); return r.result.value; };
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(600); };
  for (let i = 0; i < 50 && (await evaluate(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  const loginStatus = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(pass)} }) }).then((r) => r.status)`);
  if (loginStatus !== 200) throw new Error("管理员登录失败（状态码 " + loginStatus + "）：检查账号和密码，以及这个地址是不是本地测试服务");
  await send("Page.navigate", { url: base + "/console-v2" }, sessionId); await sleep(5500);
  await evaluate(`V2_APPEARANCE.set({ theme: ${JSON.stringify(theme)}, density: "regular", railCollapsed: false, navBizOpen: true })`);
  await evaluate(`openModule("/admin-v2?view=users")`); await sleep(4000);
  const AUDIT = `(() => {
    const vw = innerWidth, root = document.querySelector("#shell");
    const vis = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0"; };
    const small = [], overflow = [], clipped = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const inScroller = (el) => { for (let p = el.parentElement; p && p !== root; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true; } return false; };
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent.trim(); if (!t) continue;
      const el = n.parentElement; if (!el || el.closest(".pane iframe, .modal-bg, script, style") || !vis(el)) continue;
      if (el.closest(".pane") && !el.closest("#pane-home")) continue;   // 内嵌页面不在这里查
      const fs = parseFloat(getComputedStyle(el).fontSize);
      if (fs < 12) small.push(t.slice(0, 16) + "@" + fs + "px");
      if (!inScroller(el)) { const r = el.getBoundingClientRect(); if (r.right > vw + 0.5 || r.left < -0.5) overflow.push(t.slice(0, 16) + "@" + Math.round(r.left) + "-" + Math.round(r.right)); }
    }
    for (const el of root.querySelectorAll("#railNav .nav-item")) {
      if (!vis(el)) continue;
      const lab = el.querySelector(".nav-label"), r = el.getBoundingClientRect();
      if (lab && lab.scrollWidth > lab.clientWidth + 1) clipped.push(lab.textContent.trim());
      if (el.querySelector(".nav-badge") && r.right > document.querySelector(".rail").getBoundingClientRect().right) clipped.push("(徽标出界)" + lab.textContent.trim());
    }
    const t = document.getElementById("navThumb"), a = document.querySelector("#railNav .nav-item.is-active");
    const fr = document.getElementById("frame").getBoundingClientRect(), rail = document.querySelector(".rail").getBoundingClientRect(), top = document.querySelector(".topbar").getBoundingClientRect(), content = document.getElementById("stage").getBoundingClientRect();
    return { vw, vh: innerHeight, small: [...new Set(small)], overflow: [...new Set(overflow)], clipped, thumb: t && a ? { dy: Math.round(t.getBoundingClientRect().top - a.getBoundingClientRect().top), op: t.style.opacity } : null,
      frame: { l: Math.round(fr.left), t: Math.round(fr.top), w: Math.round(fr.width), h: Math.round(fr.height), radius: getComputedStyle(document.getElementById("frame")).borderTopLeftRadius },
      rail: Math.round(rail.width), topbar: Math.round(top.height), content: [Math.round(content.width), Math.round(content.height)],
      railNav: (() => { const n = document.getElementById("railNav"); return { scrollH: n.scrollHeight, clientH: n.clientHeight, scrolled: n.scrollTop > 0, activeVisible: (() => { if (!a) return null; const x = a.getBoundingClientRect(), y = n.getBoundingClientRect(); return x.top >= y.top - 1 && x.bottom <= y.bottom + 1; })() }; })(),
      docScrollW: document.documentElement.scrollWidth };
  })()`;
  out[theme] = {};
  for (const [w, h] of [[1440, 900], [1366, 768], [1280, 720], [1100, 800], [768, 1024], [390, 844]]) {
    await viewport(w, h); await sleep(300);
    await evaluate(`openModule("/admin-v2?view=operlog")`); await sleep(900);
    out[theme]["admin-operlog-" + w] = await evaluate(AUDIT);
    await evaluate(`openModule("/badge")`); await sleep(2500);
    const a = await evaluate(AUDIT);
    out[theme]["badge-" + w] = { small: a.small, overflow: a.overflow, clipped: a.clipped, thumb: a.thumb, railNav: a.railNav, docScrollW: a.docScrollW, vw: a.vw };
    await evaluate(`activateHome()`); await sleep(500);
    const b = await evaluate(AUDIT);
    out[theme]["home-" + w] = { vw: b.vw, small: b.small, overflow: b.overflow, clipped: b.clipped, thumb: b.thumb, docScrollW: b.docScrollW };
    // 外壳文字的颜色对比：取几个关键位置的前景 / 背景色
    if (w === 1440 || w === 390) out[theme]["colors-" + w] = await evaluate(`(() => { const pick = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); return { fg: cs.color, bg: cs.backgroundColor, fs: cs.fontSize }; }; return { navItem: pick("#railNav .nav-item:not(.is-active)"), navActive: pick("#railNav .nav-item.is-active"), groupTitle: pick("#railNav .nav-group-title"), crumb: pick("#crumbTitle"), crumbGroup: pick("#crumbGroup"), railBg: getComputedStyle(document.querySelector(".rail")).backgroundColor, theme: document.documentElement.dataset.theme }; })()`);
  }
  console.log(JSON.stringify(out, null, 1));   // 明细在标准输出（run.js 把它写进文件）；下面是人看的汇总
  let bad = 0, pages = 0;
  for (const [name, r] of Object.entries(out[theme])) {
    if (!r || !Array.isArray(r.small)) continue;   // colors-* 只是取色记录，不判定
    pages++;
    const probs = [];
    if (r.small.length) probs.push("小于 12 号的字 " + r.small.length + " 处：" + r.small.slice(0, 4).join("、"));
    if (r.overflow.length) probs.push("横向溢出 " + r.overflow.length + " 处：" + r.overflow.slice(0, 4).join("、"));
    if (r.clipped.length) probs.push("左侧栏名称被截 " + r.clipped.length + " 个：" + r.clipped.slice(0, 4).join("、"));
    if (r.docScrollW > r.vw) probs.push("页面出现横向滚动（" + r.vw + " → " + r.docScrollW + "）");
    if (r.thumb && (r.thumb.dy !== 0 || r.thumb.op !== "1")) probs.push("导航指示块没贴着当前项：" + JSON.stringify(r.thumb));
    if (r.railNav && r.railNav.activeVisible === false) probs.push("左侧栏当前项没有完整露出");
    if (probs.length) { bad++; console.error("× " + name + "：" + probs.join("；")); }
  }
  console.error(bad ? "AUDIT " + theme + " " + bad + " / " + pages + " 个页面有问题（明细见 JSON）" : "AUDIT " + theme + " 没发现问题（" + pages + " 个页面）");
  if (bad) process.exitCode = 1;
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
