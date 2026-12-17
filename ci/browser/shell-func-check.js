// 真浏览器（无头 Edge + 临时配置目录）里复核「演示模式外壳作底 + 单页切换」的新工作台。只打本地测试服务。
// 用法：node shell-func-check.js <browser.exe> <base> <adminUser> <adminPass> <editorUser> <editorPass>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass, edUser, edPass] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-shellfn-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nPass = 0, nFail = 0;
const check = (name, ok, detail) => { if (ok) nPass++; else nFail++; console.log((ok ? "ok   " : "FAIL ") + name + (ok || detail === undefined ? "" : " :: " + JSON.stringify(detail)).slice(0, 900)); };
const dialogs = [];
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
  const clickEl = async (selectorExpr) => { const b = await ev(`(() => { const el = ${selectorExpr}; if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`); if (!b) return false; await sleep(200); await click(b.x, b.y); return true; };
  const key = async (k, mods, code, vk) => { await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, modifiers: mods, code, windowsVirtualKeyCode: vk }, sessionId); await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mods, code, windowsVirtualKeyCode: vk }, sessionId); await sleep(120); };
  const go = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(500); };
  return { sessionId, ev, click, clickEl, key, go, viewport };
};
// 工作台当前状态一览
const S = `(() => { const q = (s) => document.querySelector(s), qa = (s) => [...document.querySelectorAll(s)];
  const adminDoc = (() => { const f = q("#pane-admin iframe"); try { return f && f.contentDocument || null; } catch (e) { return null; } })();
  const t = q("#navThumb"), a = q("#railNav .nav-item.is-active");
  return {
    hash: location.hash, title: document.title, active: qa(".stage .pane.active").map((p) => p.id).join(","),
    crumbs: q("#crumbGroup").textContent + "|" + q("#crumbSep").style.display + "|" + q("#crumbTitle").textContent,
    railActive: qa("#railNav .nav-item.is-active").map((b) => b.dataset.nav).join(","),
    groups: qa("#railNav .nav-group").map((g) => ((g.querySelector(".nav-group-name") || g.querySelector(".nav-group-title") || g.querySelector(".nav-item .nav-label")).textContent.trim()) + (g.classList.contains("is-open") || g.classList.contains("is-static") ? "" : "(收起)")).join(" > "),
    items: qa("#railNav .nav-item").map((b) => b.dataset.nav).join(","),
    back: q("#backHomeBtn").classList.contains("show"), frame: q("#frame").className, tabbar: !!q(".tabbar"), subnav: !!q("#subnavBar"),
    adminPage: adminDoc ? ((adminDoc.querySelector(".page") || {}).dataset || {}).page : null, adminTitle: adminDoc ? (adminDoc.querySelector(".page-title") || {}).textContent : null,
    thumb: t && a ? { op: t.style.opacity, dy: Math.round(t.getBoundingClientRect().top - a.getBoundingClientRect().top), dh: Math.round(t.getBoundingClientRect().height - a.getBoundingClientRect().height), w: Math.round(t.getBoundingClientRect().width) } : null,
    docScrollW: document.documentElement.scrollWidth, vw: innerWidth, shell: document.documentElement.hasAttribute("data-ledger-shell"),
    theme: document.documentElement.dataset.theme, bizListShown: q("#bizGroup") ? getComputedStyle(q("#bizGroup .nav-list")).display !== "none" : null }; })()`;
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
    if (d.method === "Page.javascriptDialogOpening") { dialogs.push(d.params.message); send("Page.handleJavaScriptDialog", { accept: true }, d.sessionId).catch(() => {}); }
  };
  send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const login = (T, u, p) => T.ev(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(u)}, password: ${JSON.stringify(p)} }) }).then((r) => r.status)`);
  const A = await attach(base + "/login");
  for (let i = 0; i < 50 && (await A.ev(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  await A.viewport(1440, 900);
  check("准备：登录管理员", (await login(A, user, pass)) === 200);
  await A.go(base + "/console-v2", 5500);
  // 预热：PGSync 页面在新「设备」上第一次打开会自动刷新一次，先都开一遍
  for (const p of ["/wms-v2?mod=compound", "/kaoqin-warn-kpi", "/kaoqin-gangxiao", "/glm", "/huisi", "/weigh", "/badge", "/huisi-fhj", "/panel", "/prod"]) { await A.ev(`openModule(${JSON.stringify(p)})`); await sleep(p === "/wms-v2?mod=compound" ? 9000 : 3000); }
  await A.go(base + "/console-v2", 5500);
  let s = await A.ev(S);
  // 1. 结构
  check("结构：没有标签栏、没有二级视图条，内容区一次只有一个页面（首屏是「工作台」）", !s.tabbar && !s.subnav && s.active === "pane-home" && s.hash === "" && s.railActive === "home" && s.back === false, s);
  check("结构：左侧栏分组 = 工作台 › 业务板块（默认展开）› 账号与接入 › 版本与发布 › 数据与审计", s.groups === "工作台 > 业务板块 > 账号与接入 > 版本与发布 > 数据与审计", s.groups);
  check("结构：管理页面逐项列出（8 项），业务板块 12 项（7 项带序号 + 考勤统计 / 综合录入 / 意见反馈 / 产量统计 / 智能助手，压出产量已并入产量统计）", s.items === "home,weigh,huisi-fhj,wms,glm,badge,huisi,kaoqin-warn-kpi,kaoqin-gangxiao,panel,feedback,prod,assistant,admin:users,admin:tokens,admin:update,admin:dashboard,admin:backups,admin:batches,admin:loginlog,admin:operlog", s.items);
  // 板块的名称只有登记表 assets/modules.js 一份：左侧栏显示简称、悬停提示（title）是全称。这里把 12 个业务板块的两个名字都写死对一遍
  const BIZ_NAMES = [["weigh", "原料称重", "原料称重管理系统"], ["huisi-fhj", "返回胶汇总", "回丝与返回胶汇总"], ["wms", "物料收发存", "物料收发存系统"], ["glm", "隔离膜台账", "隔离膜台账看板"], ["badge", "报废脱节", "半制品报废与脱节"], ["huisi", "回丝率看板", "回丝率分析看板"], ["kaoqin-warn-kpi", "工时核对", "工时核对 · 加班管控"], ["kaoqin-gangxiao", "考勤统计", "考勤统计 · 岗效报表"], ["panel", "综合录入", "综合录入看板"], ["feedback", "意见反馈", "意见反馈"], ["prod", "产量统计", "半制品产量统计"], ["assistant", "智能助手", "智能助手"]];
  const bizLabels = await A.ev(`[...document.querySelectorAll("#railNav .nav-item")].filter((b) => !b.dataset.nav.includes(":") && b.dataset.nav !== "home").map((b) => b.dataset.nav + "=" + b.querySelector(".nav-label").textContent + "|" + b.getAttribute("title"))`);
  check("板块名称：12 个业务板块左侧栏显示简称、悬停提示是全称（登记表 assets/modules.js）", bizLabels.join(";") === BIZ_NAMES.map(([id, n, f]) => id + "=" + n + "|" + f).join(";"), bizLabels);
  // 提醒宠物（assets/feedback-pet.js）：脚本加载了、工作台把入口交给它了。管理员名下没有等处理的意见，所以它不冒出来；完整的行为在 pet 那一套里查
  const pet = await A.ev(`({ api: typeof LedgerFeedbackPet, host: ["open", "feedbackActive", "insets", "lastCount"].map((k) => typeof (window.LedgerFeedbackPetHost || {})[k]).join(","), on: !!document.getElementById("fbPet"), due: LedgerFeedbackPet.state().dueIn })`);
  check("提醒宠物：脚本已加载，工作台交了四个入口；管理员名下没有等处理的意见，所以没有排时间、页面上没有它", pet.api === "object" && pet.host === "function,function,function,function" && pet.on === false && pet.due === null, pet);
  check("结构：舞台 → 悬浮圆角外框 → 导航轨 + 工作区（顶栏 + 内容区），与演示模式同一套类名", await A.ev(`(() => { const st = document.querySelector("body > .stage"), fr = st && st.querySelector(":scope > .app-frame#frame"), rail = fr && fr.querySelector(":scope > .rail.m-rail"), ws = fr && fr.querySelector(":scope > .workspace#workspace"); return !!(st && fr && rail && ws && ws.querySelector(":scope > .topbar") && ws.querySelector(":scope > .content#stage") && fr.querySelector(".rail-brand .brand-mark") && document.getElementById("navThumb")); })()`));
  check("首页：问候 + 今日工作流 + 4 张指标卡；没有板块卡片、最近访问、系统运行栏", await A.ev(`(() => { const h = document.getElementById("pane-home"); const n = (sel) => h.querySelectorAll(sel).length; return n("#flowCard") === 1 && n(".kpi-card") === 4 && n("#heroGreeting") === 1 && !h.querySelector("#domainGrid, #recentSection, #sysBand, #sysFrame"); })()`));
  check("首页：面包屑只有「工作台」，品牌区带 V2.0，页面无横向溢出", s.crumbs === "|none|工作台" && (await A.ev(`document.querySelector(".brand-ver").textContent`)) === "V2.0" && s.docScrollW <= s.vw, s.crumbs);
  check("导航指示块：贴着「工作台」那一项", s.thumb && s.thumb.op === "1" && Math.abs(s.thumb.dy) <= 1 && Math.abs(s.thumb.dh) <= 1 && s.thumb.w > 100, s.thumb);
  // 2. 真实鼠标点左侧栏
  check("点「3 物料收发存」", await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "wms")`));
  await sleep(2500);
  s = await A.ev(S);
  check("业务板块：内容区显示收发存，地址 #/wms-v2?mod=compound，面包屑「业务板块 / 物料收发存」（浏览器标签上写全称），左侧栏高亮、出现「返回工作台」", s.active === "pane-wms" && s.hash === "#/wms-v2?mod=compound" && s.crumbs === "业务板块||物料收发存" && s.railActive === "wms" && s.back && s.title.startsWith("物料收发存系统"), s);
  check("导航指示块：跟着移到「3 物料收发存」", s.thumb && Math.abs(s.thumb.dy) <= 1 && s.thumb.w > 100, s.thumb);
  await A.ev(`document.querySelector("#pane-wms iframe").contentWindow.__keep = 42`);
  check("点「7 工时核对」", await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "kaoqin-warn-kpi")`));
  await sleep(2500);
  s = await A.ev(S);
  check("单页切换：内容区只剩工时核对这一块；收发存那块还在文档里只是不显示，左侧栏标出「已装入」", s.active === "pane-kaoqin-warn-kpi" && (await A.ev(`(() => { const p = document.getElementById("pane-wms"); return !!p && getComputedStyle(p).display === "none" && !!document.querySelector('#railNav .nav-item[data-nav="wms"].is-loaded .open-dot'); })()`)), s.active);
  await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "wms")`);
  await sleep(800);
  check("保活：切走再切回，收发存的页面没有重载（之前做的记号还在）", (await A.ev(`document.querySelector("#pane-wms iframe").contentWindow.__keep`)) === 42);
  // 3. 管理页面
  check("点「账号管理」", await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "admin:users")`));
  await sleep(4000);
  s = await A.ev(S);
  check("管理页：直接落在账号管理（地址带 view=users 加载），面包屑「账号与接入 / 账号管理」，地址栏 #/admin-v2?view=users 不露 embed=1", s.active === "pane-admin" && s.adminPage === "users" && s.crumbs === "账号与接入||账号管理" && s.railActive === "admin:users" && s.hash === "#/admin-v2?view=users" && (await A.ev(`document.querySelector("#pane-admin iframe").getAttribute("src")`)) === "/admin-v2?embed=1&view=users", s);
  check("管理页里没有套娃（不画自己的导航轨和顶栏）", await A.ev(`(() => { const d = document.querySelector("#pane-admin iframe").contentDocument; return !d.documentElement.hasAttribute("data-ledger-shell") && getComputedStyle(d.querySelector(".rail")).display === "none" && getComputedStyle(d.querySelector(".topbar")).display === "none"; })()`));
  await A.ev(`document.querySelector("#pane-admin iframe").contentWindow.__keep = 7`);
  check("点「数据备份」", await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "admin:backups")`));
  await sleep(2000);
  s = await A.ev(S);
  check("管理页之间切换不重载：数据备份（记号还在）", s.adminPage === "backups" && s.railActive === "admin:backups" && s.crumbs === "数据与审计||数据备份" && s.hash === "#/admin-v2?view=backups" && (await A.ev(`document.querySelector("#pane-admin iframe").contentWindow.__keep`)) === 7, s);
  check("点「系统运行」", await A.clickEl(`[...document.querySelectorAll("#railNav .nav-item")].find((b) => b.dataset.nav === "admin:dashboard")`));
  await sleep(3500);
  s = await A.ev(S);
  check("「系统运行」= 原管理后台的工作台那一页，标题就叫「系统运行」，面包屑「数据与审计 / 系统运行」", s.adminPage === "dashboard" && s.adminTitle === "系统运行" && s.crumbs === "数据与审计||系统运行" && s.railActive === "admin:dashboard" && s.hash === "#/admin-v2?view=dashboard", { adminPage: s.adminPage, adminTitle: s.adminTitle, crumbs: s.crumbs, hash: s.hash });
  // 管理页里自己切页：点「账号管理 →」（嵌入的那一页自己会多一条浏览记录，和之前的标签版一样；外壳这边只替换地址）
  const pt = await A.ev(`(() => { const f = document.querySelector("#pane-admin iframe"), d = f.contentDocument; const el = [...d.querySelectorAll('[data-act="go"][data-to="users"]')].find((e) => e.getClientRects().length); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(), fr = f.getBoundingClientRect(); return { x: fr.left + r.left + r.width / 2, y: fr.top + r.top + r.height / 2 }; })()`);
  if (pt) await A.click(pt.x, pt.y);
  await sleep(1500);
  s = await A.ev(S);
  check("管理页里自己点了「账号管理 →」：左侧栏高亮、面包屑、地址栏跟着变，不重载", !!pt && s.adminPage === "users" && s.railActive === "admin:users" && s.crumbs === "账号与接入||账号管理" && s.hash === "#/admin-v2?view=users" && (await A.ev(`document.querySelector("#pane-admin iframe").contentWindow.__keep`)) === 7, { pt, adminPage: s.adminPage, railActive: s.railActive, hash: s.hash });
  await A.ev(`history.back()`); await sleep(1200);
  s = await A.ev(S);
  check("按浏览器后退：回到「系统运行」，左侧栏和地址栏跟着变", s.adminPage === "dashboard" && s.railActive === "admin:dashboard" && s.hash === "#/admin-v2?view=dashboard", { page: s.adminPage, rail: s.railActive, hash: s.hash });
  // 4. 旧地址、合并页
  await A.ev(`openModule("/admin?tab=users")`); await sleep(800);
  s = await A.ev(S);
  check("旧地址 /admin?tab=users → 账号管理", s.railActive === "admin:users" && s.active === "pane-admin", s.railActive);
  await A.ev(`openModule("/kaoqin")`); await sleep(2500);
  s = await A.ev(S);
  check("合并页 /kaoqin → 考勤统计，没有二级视图条，面包屑「业务板块 / 考勤统计」", s.active === "pane-kaoqin-gangxiao" && !s.subnav && s.crumbs === "业务板块||考勤统计" && s.railActive === "kaoqin-gangxiao", s);
  // 5. 浏览器后退 / 前进
  const hA = s.hash;
  await A.ev(`history.back()`); await sleep(1200);
  const back = await A.ev(S);
  await A.ev(`history.forward()`); await sleep(1200);
  const fwd = await A.ev(S);
  check("浏览器后退回到上一页（账号管理），前进又回到考勤统计", back.active === "pane-admin" && back.railActive === "admin:users" && fwd.active === "pane-kaoqin-gangxiao" && fwd.hash === hA, { back: back.active, backRail: back.railActive, fwd: fwd.active, fwdHash: fwd.hash });
  // 6. Ctrl+K
  await A.click(820, 520); await sleep(200);
  await A.key("k", 2, "KeyK", 75); await sleep(500);
  await A.ev(`(() => { const i = document.getElementById("palInput"); i.value = "备份"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await sleep(250);
  await A.key("Enter", 0, "Enter", 13); await sleep(1500);
  s = await A.ev(S);
  check("Ctrl+K 搜「备份」回车 → 数据备份", s.adminPage === "backups" && s.railActive === "admin:backups", [s.adminPage, s.railActive]);
  await A.key("k", 2, "KeyK", 75); await sleep(400);
  await A.ev(`(() => { const i = document.getElementById("palInput"); i.value = "系统运行"; i.dispatchEvent(new Event("input", { bubbles: true })); return palFiltered.map((m) => m.name); })()`).then((names) => check("Ctrl+K 搜「系统运行」只有这一项", names.length === 1 && names[0] === "系统运行", names));
  await A.key("Enter", 0, "Enter", 13); await sleep(1500);
  s = await A.ev(S);
  check("回车 → 系统运行", s.adminPage === "dashboard" && s.railActive === "admin:dashboard", [s.adminPage, s.railActive]);
  // 7. 今日工作流
  await A.ev(`activateHome(); localStorage.removeItem(flowKey()); loadFlowState(); renderFlow()`); await sleep(500);
  check("今日工作流：勾第一条", await A.clickEl(`document.querySelector('#flowBody input[data-fk="f1"]')`));
  await sleep(500);
  check("今日工作流：进度变「已完成 1 / 15」", (await A.ev(`document.getElementById("flowSum").textContent`)) === "已完成 1 / 15");
  check("今日工作流：点「开原材料单子」", await A.clickEl(`document.querySelector('#flowBody button.flow-go[onclick*="f4"]')`));
  await sleep(2500);
  s = await A.ev(S);
  check("→ 切到收发存这一块（页面没重载）", s.active === "pane-wms" && (await A.ev(`document.querySelector("#pane-wms iframe").contentWindow.__keep`)) === 42, s.active);
  // 8. 导航轨折叠
  check("点顶栏「收起导航」", await A.clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`)); await sleep(700);
  s = await A.ev(S);
  const collapsed = await A.ev(`({ w: Math.round(document.querySelector(".rail").getBoundingClientRect().width), stored: JSON.parse(localStorage.getItem("ledger.v2.appearance")).railCollapsed, labelShown: getComputedStyle(document.querySelector("#railNav .nav-item.is-active .nav-label")).display })`);
  check("导航轨收成只剩图标（76 宽），记进共用设置；指示块仍在当前项上", /is-collapsed/.test(s.frame) && collapsed.w === 76 && collapsed.stored === true && collapsed.labelShown === "none" && s.thumb && Math.abs(s.thumb.dy) <= 1 && s.thumb.w < 60, { frame: s.frame, collapsed, thumb: s.thumb });
  check("点顶栏「展开导航」", await A.clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`)); await sleep(700);
  s = await A.ev(S);
  check("导航轨展开回来，指示块位置对", !/is-collapsed/.test(s.frame) && s.thumb && Math.abs(s.thumb.dy) <= 1 && s.thumb.w > 100, s.thumb);
  // 9. 业务板块收起 / 自动展开
  check("点「业务板块」分组标题", await A.clickEl(`document.getElementById("bizToggle")`)); await sleep(500);
  s = await A.ev(S);
  check("业务板块收起（记进共用设置）", s.bizListShown === false && (await A.ev(`JSON.parse(localStorage.getItem("ledger.v2.appearance")).navBizOpen`)) === false, s.bizListShown);
  await A.key("k", 2, "KeyK", 75); await sleep(400);
  await A.ev(`(() => { const i = document.getElementById("palInput"); i.value = "隔离膜"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await sleep(250);
  await A.key("Enter", 0, "Enter", 13); await sleep(2500);
  s = await A.ev(S);
  check("收着的时候从搜索面板打开隔离膜看板：自动展开，看得到它在哪", s.active === "pane-glm" && s.railActive === "glm" && s.bizListShown === true && s.groups.includes("业务板块 >"), { active: s.active, rail: s.railActive, biz: s.bizListShown });
  // 10. 手机宽度
  await A.ev(`activateHome()`); await sleep(400);
  await A.viewport(390, 844); await sleep(400);
  s = await A.ev(S);
  const mob = await A.ev(`(() => { const r = document.querySelector(".rail"); return { translate: getComputedStyle(r).translate, frameW: Math.round(document.getElementById("frame").getBoundingClientRect().width), railW: Math.round(r.getBoundingClientRect().width), crumbs: getComputedStyle(document.querySelector(".crumbs")).display }; })()`);
  check("390 宽：外框贴边、导航轨是收在屏幕外的抽屉、面包屑隐藏、无横向溢出", s.docScrollW <= s.vw && /-105%/.test(mob.translate) && mob.frameW === 390 && mob.crumbs === "none", { s: [s.docScrollW, s.vw], mob });
  check("390 宽：点顶栏按钮拉开抽屉", await A.clickEl(`document.querySelector('.topbar .icon-btn[onclick="toggleRail()"]')`)); await sleep(800);
  const drawer = await A.ev(`(() => { const r = document.querySelector(".rail"), sc = document.querySelector(".rail-scrim"), hit = document.elementFromPoint(innerWidth - 20, Math.round(innerHeight / 2)); return { open: document.getElementById("frame").classList.contains("is-mobile-open"), translate: getComputedStyle(r).translate, railW: Math.round(r.getBoundingClientRect().width), scrim: !!sc, bg: sc && getComputedStyle(sc).backgroundColor, hitIsScrim: hit === sc, thumb: (() => { const t = document.getElementById("navThumb"), a = document.querySelector("#railNav .nav-item.is-active"); return Math.round(t.getBoundingClientRect().top - a.getBoundingClientRect().top); })() }; })()`);
  check("抽屉拉开：导航轨盖在内容上，后面垫着遮罩（点得到）", drawer.open && drawer.translate === "0px" && drawer.railW === 260 && drawer.scrim && drawer.hitIsScrim && Math.abs(drawer.thumb) <= 1, drawer);
  await A.click(390 - 20, 422); await sleep(600);
  check("点遮罩收起抽屉", await A.ev(`!document.getElementById("frame").classList.contains("is-mobile-open") && !document.querySelector(".rail-scrim")`));
  await A.viewport(1440, 900); await sleep(400);
  // 11. 深色
  await A.ev(`document.getElementById("userTrigger").click()`); await sleep(300);
  check("账号菜单里点「深色」", await A.clickEl(`document.querySelector('#umThemeSeg button[data-theme="dark"]')`)); await sleep(900);
  const themes = await A.ev(`(() => { const t = (f) => { const el = document.querySelector(f); try { return el && el.contentDocument ? el.contentDocument.documentElement.dataset.theme : null; } catch (e) { return null; } }; return { shell: document.documentElement.dataset.theme, admin: t("#pane-admin iframe"), wms: t("#pane-wms iframe"), menuOpen: document.getElementById("userMenu").classList.contains("open") }; })()`);
  check("深色：外壳、管理页、业务页都变深色，菜单不收起", themes.shell === "dark" && themes.admin === "dark" && themes.wms === "dark" && themes.menuOpen, themes);
  await A.ev(`document.body.click(); V2_APPEARANCE.set({ theme: "light" })`); await sleep(300);
  // 12. 录入员
  await A.ev(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);
  check("准备：切换成录入员", (await login(A, edUser, edPass)) === 200);
  await A.go(base + "/console-v2", 5500);
  s = await A.ev(S);
  check("录入员：左侧栏只有「工作台」和「业务板块」，没有管理页面（智能助手在业务板块最后）", s.groups === "工作台 > 业务板块" && s.items === "home,weigh,huisi-fhj,wms,glm,badge,huisi,kaoqin-warn-kpi,kaoqin-gangxiao,panel,feedback,prod,assistant", { groups: s.groups, items: s.items });
  await A.ev(`openModule("/admin-v2?view=users")`); await sleep(500);
  s = await A.ev(S);
  check("录入员：直接输管理页地址进不去（提示无权限，仍停在「工作台」）", s.active === "pane-home" && dialogs.length === 1 && /无权限/.test(dialogs[0]), { active: s.active, dialogs: dialogs.slice() });
  // 13. 入口
  await A.ev(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);
  check("准备：切回管理员", (await login(A, user, pass)) === 200);
  await A.go(base + "/admin-v2?view=tokens", 5500);
  s = await A.ev(S);
  check("入口：直接打开 /admin-v2?view=tokens → 工作台的「导入令牌」，没有套娃，地址栏不带 embed=1", s.shell && s.railActive === "admin:tokens" && s.adminPage === "tokens" && s.hash === "#/admin-v2?view=tokens", { rail: s.railActive, page: s.adminPage, hash: s.hash });
  await A.go(base + "/admin-v2", 5000);
  s = await A.ev(S);
  check("入口：直接打开 /admin-v2（没指定哪一页）→ 落在「在线更新」", s.railActive === "admin:update" && s.adminPage === "update" && s.hash === "#/admin-v2?view=update", { rail: s.railActive, page: s.adminPage, hash: s.hash });
  await A.go(base + "/console-v2#/admin-v2?view=dashboard", 5500);
  s = await A.ev(S);
  check("入口：地址直达 #/admin-v2?view=dashboard → 系统运行", s.railActive === "admin:dashboard" && s.adminPage === "dashboard", [s.railActive, s.adminPage]);
  await A.go(base + "/admin-v2?demo=1", 4000);
  const demo = await A.ev(`({ demo: !!document.querySelector(".demo-ribbon"), rail: getComputedStyle(document.querySelector(".rail")).display, shell: document.documentElement.hasAttribute("data-ledger-shell"), frame: !!document.querySelector(".stage > .app-frame"), title: (document.querySelector(".page-title") || {}).textContent })`);
  check("演示模式：仍是独立的一页（同一个外壳，示例数据）", demo.demo && demo.rail !== "none" && !demo.shell && demo.frame, demo);
  await A.ev(`document.getElementById("bizToggle").click()`); await sleep(300);
  await A.clickEl(`[...document.querySelectorAll('#railNav [data-act="biz"]')].find((b) => b.textContent.includes("物料收发存"))`); await sleep(500);
  check("演示模式：点业务板块提示「工作台里会在内容区打开」", /工作台里点它会在内容区打开/.test(await A.ev(`(document.querySelector(".toast-host") || document.body).textContent`)));
  // 14. 登录过期
  await A.go(base + "/console-v2", 5000);
  await A.ev(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);
  await A.ev(`openModule("/admin-v2?view=users")`); await sleep(3500);
  const lost = await A.ev(`({ path: location.pathname, search: decodeURIComponent(location.search) })`);
  check("登录过期：回到登录页，并带上「登录后回新版工作台的这一页」", lost.path === "/login" && /next=\/console-v2#\/admin-v2\?view=users/.test(lost.search), lost);
  check("全程没有多余的弹窗（alert）", dialogs.length === 1, dialogs);
  console.log("SHELL_FUNC " + nPass + " passed, " + nFail + " failed");
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
