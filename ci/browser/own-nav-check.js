// 检查「带自己导航的页面」在两种外壳里的表现（修复 PR #50 带进去的回退：新版工作台没有视图条，却把页面自己的导航藏了）：
//   工作台 /（新版外观，2026-12-17 起的默认入口）—— 报废页 / 产量页的顶部视图条、工时核对页签条、二合一页切换条照常显示，真实鼠标能点、能切换视图；
//                            从旧地址 / 首页工作流直达某个视图仍然生效（桥接脚本去点页面自己的导航按钮）；
//   旧版操控台 /console-v1（冻结保留的备用外壳）—— 照旧隐藏页面自己的导航、由视图条接管（行为没变）；
//   独立打开              —— 页面自己的导航照旧。
//   （报废 / 产量两页 2026-12-14 起页内导航是顶部视图条 #nav，不再是左侧栏 aside.side）
// 用法：node own-nav-check.js <browser.exe> <base> <user> <pass> <outDir>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, password, outDir] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9600 + Math.floor(Math.random() * 90);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-ownnav-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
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
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(600); };
  const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }, sessionId); fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(r.data, "base64")); };
  const mouseClick = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
  };
  for (let i = 0; i < 50 && (await evaluate(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  const loginStatus = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(password)} }) }).then((r) => r.status)`);
  if (loginStatus !== 200) throw new Error("login status " + loginStatus);
  await viewport(1440, 900);
  await send("Page.navigate", { url: base + "/" }, sessionId); await sleep(5000);
  await evaluate(`V2_APPEARANCE.set({ theme: "light", density: "regular", railCollapsed: false, navBizOpen: true })`); await sleep(500);

  // 新版工作台里某个内嵌页面自己导航的状态
  const NAV = (pane, boxSel) => `(() => { const f = document.querySelector("#pane-${pane} iframe"); const w = f && f.contentWindow, d = f && f.contentDocument; if (!d) return { err: "no doc" };
    const box = d.querySelector(${JSON.stringify(boxSel)}); if (!box) return { err: "no " + ${JSON.stringify(boxSel)} };
    const r = box.getBoundingClientRect(), cs = w.getComputedStyle(box);
    const btns = Array.from(d.querySelectorAll("#nav button[data-v]"));
    return { display: cs.display, vis: cs.visibility, w: Math.round(r.width), h: Math.round(r.height), vs: btns.map((b) => b.getAttribute("data-v")), active: (btns.find((b) => b.classList.contains("on")) || { getAttribute() { return ""; } }).getAttribute("data-v"),
      labels: btns.map((b) => b.textContent.trim().split(/[ \\t\\n]+/).join(" ").slice(0, 14)) }; })()`;
  const pointOf = (pane, btnIndex) => evaluate(`(() => { const f = document.querySelector("#pane-${pane} iframe"); const d = f.contentDocument; const fr = f.getBoundingClientRect(); const b = d.querySelectorAll("#nav button[data-v]")[${btnIndex}]; const r = b.getBoundingClientRect(); return { x: Math.round(fr.left + r.left + r.width / 2), y: Math.round(fr.top + r.top + r.height / 2), vw: fr.width, vh: fr.height }; })()`);
  const openIn = async (url, wait) => { await evaluate(`openModule(${JSON.stringify(url)})`); await sleep(wait); };
  const visible = (s) => !s.err && s.display !== "none" && s.vis !== "hidden" && s.w > 40 && s.h > 20;

  const PAGES = [
    { pane: "badge", name: "半制品报废与脱节", box: "#nav", wait: 7000 },
    { pane: "prod", name: "半制品产量统计", box: "#nav", wait: 4500 },
    { pane: "kaoqin-warn-kpi", name: "工时核对 · 加班管控", box: "#tabsBar", wait: 4500 },
    { pane: "kaoqin-gangxiao", name: "考勤统计 · 岗效报表", box: "#comboBar", wait: 5500 },
  ];
  for (const p of PAGES) {
    await openIn("/" + p.pane, p.wait);
    const s = await evaluate(NAV(p.pane, p.box));
    check(`新版工作台 · ${p.name}：页面自己的导航看得见，${s.vs ? s.vs.length : 0} 个视图`, visible(s) && s.vs.length >= 2, s);
    if (!visible(s) || s.vs.length < 2) continue;
    await shot(`v2-${p.pane}-before`);
    const target = s.vs[0] === s.active ? 1 : 0;             // 点一个不是当前项的
    const pt = await pointOf(p.pane, target);
    const inView = pt.x > 0 && pt.y > 0 && pt.x < 1440 && pt.y < 900;
    await mouseClick(pt.x, pt.y); await sleep(2000);
    const after = await evaluate(NAV(p.pane, p.box));
    check(`新版工作台 · ${p.name}：真实鼠标点「${s.labels[target]}」→ 切到它（${s.active || "(无)"} → ${after.active}），导航还在`, inView && visible(after) && after.active === s.vs[target], { point: pt, before: s.active, after: after.active });
    await shot(`v2-${p.pane}-after`);
    const backIdx = s.vs.indexOf(s.active);
    if (backIdx >= 0 && backIdx !== target) {
      const p0 = await pointOf(p.pane, backIdx);
      await mouseClick(p0.x, p0.y); await sleep(1800);
      const back = await evaluate(NAV(p.pane, p.box));
      check(`新版工作台 · ${p.name}：再点回「${s.labels[backIdx]}」`, visible(back) && back.active === s.active, { active: back.active });
    }
  }

  // 直达某个视图（外壳发「切视图」消息，桥接脚本去点页面自己的导航按钮）：旧地址、首页工作流走的都是这条路
  await openIn("/gangxiao", 3000);
  const wantG = await evaluate(`MERGED_INTO["/gangxiao"][1]`);
  let g = await evaluate(NAV("kaoqin-gangxiao", "#comboBar"));
  check(`新版工作台 · 旧地址 /gangxiao → 落在「${(g.labels || [])[g.vs ? g.vs.indexOf(wantG) : -1] || wantG}」那一页`, g.active === wantG && visible(g), { want: wantG, active: g.active });
  await openIn("/kaoqin", 3000);
  const wantK = await evaluate(`MERGED_INTO["/kaoqin"][1]`);
  g = await evaluate(NAV("kaoqin-gangxiao", "#comboBar"));
  check(`新版工作台 · 旧地址 /kaoqin → 落在「${(g.labels || [])[g.vs ? g.vs.indexOf(wantK) : -1] || wantK}」那一页`, g.active === wantK && visible(g), { want: wantK, active: g.active });
  await openIn("/kaoqin-warn-kpi", 2500);
  const w0 = await evaluate(NAV("kaoqin-warn-kpi", "#tabsBar"));
  const third = w0.vs.findIndex((v) => v !== w0.active);
  await evaluate(`showModuleView(openTabs.find(t => t.id === "kaoqin-warn-kpi"), ${JSON.stringify(w0.vs[third])})`); await sleep(2500);
  const w1 = await evaluate(NAV("kaoqin-warn-kpi", "#tabsBar"));
  check(`新版工作台 · 发「切视图」消息给工时核对页 → 切到「${w0.labels[third]}」`, w1.active === w0.vs[third] && visible(w1), { before: w0.active, after: w1.active });
  await evaluate(`activateHome()`); await sleep(600);
  await evaluate(`openFlowStep("f9")`); await sleep(4500);
  const f9 = await evaluate(NAV("kaoqin-warn-kpi", "#tabsBar"));
  const paneOn = await evaluate(`document.querySelector("#pane-kaoqin-warn-kpi").classList.contains("active")`);
  check("新版工作台 · 首页工作流「当班人员考勤核对」→ 工时核对页的「超工时明细」，页签条还在", paneOn && visible(f9) && f9.active === "detail", { active: f9.active });
  await evaluate(`activateHome()`); await sleep(600);
  await evaluate(`openFlowStep("f12")`); await sleep(3500);
  const f12 = await evaluate(NAV("badge", "#nav"));
  const paneOn2 = await evaluate(`document.querySelector("#pane-badge").classList.contains("active")`);
  check("新版工作台 · 首页工作流「脱节报表」→ 报废页的「脱节汇报」，视图条还在", paneOn2 && visible(f12) && f12.active === "dqrep", { active: f12.active });
  await shot("v2-badge-after-flow");

  // 独立打开：页面自己的导航照旧
  await send("Page.navigate", { url: base + "/badge" }, sessionId); await sleep(5500);
  const alone = await evaluate(`(() => { const b = document.querySelector("#nav"); const r = b.getBoundingClientRect(); return { display: getComputedStyle(b).display, w: Math.round(r.width), h: Math.round(r.height), n: document.querySelectorAll("#nav button[data-v]").length }; })()`);
  check("独立打开 /badge：页面自己的视图条照旧", alone.display !== "none" && alone.w > 40 && alone.h > 20 && alone.n >= 2, alone);

  // 旧版操控台（备用地址 /console-v1）：照旧隐藏页面导航、由视图条接管
  const V1 = (pathname) => `(() => { const f = Array.from(document.querySelectorAll("iframe")).find((x) => { try { return x.contentWindow.location.pathname === ${JSON.stringify(pathname)}; } catch (e) { return false; } }); if (!f) return { err: "no iframe" };
    const d = f.contentDocument, w = f.contentWindow; const bar = document.getElementById("subnavBar"); const items = Array.from(document.querySelectorAll("#subnavList .sn-item"));
    const own = d.querySelector(${JSON.stringify(pathname === "/badge" ? "#nav" : "#tabsBar")});
    return { own: own ? w.getComputedStyle(own).display : "missing", bar: getComputedStyle(bar).display, n: items.length, on: items.findIndex((b) => b.classList.contains("active")), labels: items.map((b) => b.textContent.trim().slice(0, 10)) }; })()`;
  await send("Page.navigate", { url: base + "/console-v1" }, sessionId); await sleep(4500);
  const v1Shell = await evaluate(`({ tabbar: !!document.querySelector(".tabbar"), rail: !!document.querySelector(".rail.m-rail"), path: location.pathname, hash: location.hash })`);
  check("旧版操控台 /console-v1：打开的是旧版外壳（多标签栏在、没有新版的导航轨），地址留在 /console-v1", v1Shell.tabbar && !v1Shell.rail && v1Shell.path === "/console-v1" && v1Shell.hash === "", v1Shell);
  await evaluate(`openModule("/badge")`); await sleep(6500);
  const v1 = await evaluate(V1("/badge"));
  const v1Url = await evaluate(`location.pathname + location.hash`);
  check("旧版操控台 /console-v1 · /badge：页面视图条仍被隐藏，外壳的视图条仍在（行为没变），地址是 /console-v1#/badge（不会写回 /）", v1.own === "none" && v1.bar !== "none" && v1.n >= 2 && v1.on >= 0 && v1Url === "/console-v1#/badge", Object.assign({ url: v1Url }, v1));
  await shot("v1-badge");
  if (!v1.err && v1.n >= 2 && v1.on >= 0) {
    const t = v1.on === 0 ? 1 : 0;
    await evaluate(`document.querySelectorAll("#subnavList .sn-item")[${t}].click()`); await sleep(2200);
    const v1b = await evaluate(V1("/badge"));
    check(`旧版操控台 /console-v1 · 点视图条「${v1.labels[t]}」→ 切过去`, v1b.on === t, { on: v1b.on });
  }
  await evaluate(`openModule("/kaoqin-warn-kpi")`); await sleep(5000);
  const v1w = await evaluate(V1("/kaoqin-warn-kpi"));
  check("旧版操控台 /console-v1 · 工时核对：页签条仍被隐藏、由视图条接管", v1w.own === "none" && v1w.bar !== "none" && v1w.n >= 2, v1w);

  console.log(`OWN_NAV ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
