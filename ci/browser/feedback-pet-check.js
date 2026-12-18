// 真浏览器（无头 Edge + 临时配置目录）里复核「意见反馈的提醒宠物」：有待我验收 / 确认的意见时猫冒出来、气泡说得对、点「去看看」落到那一条，
// 能拖着走、能逗（摸头、戳鼻子、挠下巴、戳尾巴、晃晕），各种「不该冒的时候不冒」。先用管理员账号给测试录入员名下灌几条样例意见，再用录入员账号打开两个工作台。
// 2026-12-18 起还查右下角的猫头（智能助手的入口，#fcpDock）：点一下打开智能助手、按住能拖走、拖了不算点、位置记在本机、拖不出内容区。
// 只打本地测试服务。用法：node feedback-pet-check.js <browser.exe> <base> <管理员账号> <管理员密码> <录入员账号> <录入员密码> [截图输出目录]
// 服务要用 FEEDBACK_THROTTLE_MS=0 启动（ci/browser/run.js 就是这么起的），不然同一个人连着提交会被节流挡住。
// 「自己按时冒出来」要按真实时间等；其余的检查把猫的动画冻住（LedgerFeedbackPet.debug.freeze），用 debug.step 一毫秒一毫秒推，所以每次结果都一样。
// 跑完会把灌进去的意见都删掉，留给后面的检查一个干净的库（不然录入员账号一打开工作台猫就冒出来）。
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, adminUser, adminPass, editorUser, editorPass, outDir] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js pet（自动起本地服务）");
  process.exit(2);
}
if (outDir) fs.mkdirSync(outDir, { recursive: true });
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-pet-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nPass = 0, nFail = 0;
const check = (name, ok, detail) => { if (ok) nPass++; else nFail++; console.log((ok ? "ok   " : "FAIL ") + name + (ok || detail === undefined ? "" : " :: " + JSON.stringify(detail)).slice(0, 900)); };
const dialogs = [];
let ws, send;

/* ---------- 灌样例意见（管理员替录入员提，走的是正式接口） ---------- */
const ITEMS = [
  { title: "报废脱节页：人员名单要跟出勤名单一致", module: "badge", spec: "" },                                           // 刚提交，管理员还没写确认卡：提出人暂时不用做什么
  { title: "工时核对：加一列跟上期的差异", module: "kaoqin-warn-kpi", spec: "在标准工时核对表里加一列「跟上期比」。" },          // 待确认
  { title: "考勤统计：异常出勤按请假单核对", module: "kaoqin-gangxiao", spec: "异常出勤查询加「核对」「备注」两栏。", liveNote: "多了「核对」「备注」两栏。" },   // 待验收
  { title: "胶料看板：各类别按固定顺序排", module: "wms", spec: "「各类别进仓数」按固定的十类顺序排。", liveNote: "「各类别进仓数」按固定的十类顺序排。" },   // 待验收
];
async function api(cookie, method, p, body) {
  const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", Cookie: cookie || "" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch (e) {}
  return { status: r.status, data, text };
}
async function login(u, p) {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: p }) });
  if (r.status !== 200) throw new Error("登录失败（" + u + "，状态码 " + r.status + "）：检查账号和密码，以及这个地址是不是本地测试服务");
  return (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie")]).map((c) => c.split(";")[0]).join("; ");
}
let adminCookie = "", editorCookie = "", ids = [];
async function seed() {
  adminCookie = await login(adminUser, adminPass); editorCookie = await login(editorUser, editorPass);
  await cleanup();                                // 先清场：库里留着别的意见（比如上一次没跑完）会让「待验收 2、待确认 2」对不上
  for (const it of ITEMS) {
    const r = await api(adminCookie, "POST", "/api/feedback", { kind: "improve", module: it.module, title: it.title, body: "提醒宠物检查用的样例意见。", hope: "week", forUser: editorUser });
    if (r.status !== 200) throw new Error("提交样例意见失败：" + r.status + " " + r.text.slice(0, 200));
    ids.push(r.data.id);
  }
  for (let i = 0; i < ITEMS.length; i++) if (ITEMS[i].spec) {
    const r = await api(adminCookie, "POST", "/api/feedback/" + ids[i] + "/spec", { spec: ITEMS[i].spec });
    if (r.status !== 200) throw new Error("写确认卡失败：" + r.status + " " + r.text.slice(0, 200));
  }
  for (let i = 0; i < ITEMS.length; i++) if (ITEMS[i].liveNote) {
    let r = await api(editorCookie, "POST", "/api/feedback/" + ids[i] + "/status", { to: "agreed" });
    if (r.status !== 200) throw new Error("确认失败：" + r.status + " " + r.text.slice(0, 200));
    r = await api(adminCookie, "POST", "/api/feedback/" + ids[i] + "/status", { to: "live", liveNote: ITEMS[i].liveNote });
    if (r.status !== 200) throw new Error("上线失败：" + r.status + " " + r.text.slice(0, 200));
  }
}
async function cleanup() {   // 管理员随时能删：把样例意见清掉
  if (!adminCookie) return;
  const l = await api(adminCookie, "GET", "/api/feedback");
  for (const it of (l.data && l.data.items) || []) await api(adminCookie, "DELETE", "/api/feedback/" + it.id);
}

/* ---------- 浏览器 ---------- */
const attach = async (url) => {
  const { targetId } = await send("Target.createTarget", { url });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  // buttons = 1 表示左键按着移动（拖）
  const mouse = (type, x, y, buttons) => send("Input.dispatchMouseEvent", { type, x: Math.round(x), y: Math.round(y), button: type === "mouseMoved" ? (buttons ? "left" : "none") : "left", buttons: buttons || 0, clickCount: type === "mouseMoved" ? 0 : 1 }, sessionId);
  const click = async (x, y) => { await mouse("mouseMoved", x, y); await sleep(60); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y); };
  const box = (selectorExpr) => ev(`(() => { const el = ${selectorExpr}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; })()`);
  // 气泡是带着缩放弹出来的（0.3 秒，从 86% 到原大）：等它落定再量位置，按下去之前再量一次，不然会点到隔壁按钮
  const clickEl = async (selectorExpr) => {
    await sleep(380);
    let b = await box(selectorExpr); if (!b || !b.w) return false;
    await mouse("mouseMoved", b.x, b.y); await sleep(60);
    b = await box(selectorExpr); if (!b || !b.w) return false;
    await mouse("mousePressed", b.x, b.y); await mouse("mouseReleased", b.x, b.y); return true;
  };
  const go = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
  const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(500); };
  const motion = (value) => send("Emulation.setEmulatedMedia", value ? { features: [{ name: "prefers-reduced-motion", value: "reduce" }] } : { media: "" }, sessionId).catch(() => {});   // 取消模拟的方式各版本浏览器不太一样，取消不成也不影响后面的检查（后面不再看动画）
  const shot = async (name) => { if (!outDir) return; const r = await send("Page.captureScreenshot", { format: "png" }, sessionId); fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(r.data, "base64")); };
  const close = async () => { const t = await send("Target.getTargetInfo", {}, sessionId).catch(() => null); if (t) await send("Target.closeTarget", { targetId: t.targetInfo.targetId }).catch(() => {}); };
  // 冻住之后的工具：st 读状态、sim 推进动画、point 是猫图上的点（图是 200 × 182）换到页面上、untilStep 一步步推到位为止
  const st = () => ev(`LedgerFeedbackPet.state()`);
  const sim = (ms) => ev(`LedgerFeedbackPet.debug.step(${ms})`);
  const point = (ux, uy) => ev(`LedgerFeedbackPet.debug.point(${ux}, ${uy})`);
  const untilStep = async (pred, maxMs, slice) => { for (let t = 0; t < maxMs; t += slice || 16) { const s = await st(); if (pred(s)) return s; await sim(slice || 16); } return null; };
  return { sessionId, ev, mouse, click, box, clickEl, go, viewport, motion, shot, close, st, sim, point, untilStep };
};
const STATE = `LedgerFeedbackPet.state()`;
const BUBBLE = `(() => { const b = document.querySelector("#fbPet .fcp-bubble"); if (!b) return null; const t = (s) => { const e = b.querySelector(s); return e ? e.textContent.trim() : null; }, fs = (s) => Math.min(...[...b.querySelectorAll(s)].map((e) => parseFloat(getComputedStyle(e).fontSize))); return { title: t(".fcp-title"), line: t(".fcp-line"), item: t(".fcp-item"), btns: [...b.querySelectorAll(".fcp-acts button")].map((e) => e.textContent.trim()).join(","), fonts: [fs(".fcp-title"), fs(".fcp-line"), fs(".fcp-item"), fs(".fcp-acts button")] }; })()`;
// 猫和气泡的位置，对照内容区的边界（工作台交给宠物的 insets）
const GEO = `(() => { const c = document.querySelector("#fbPet .fcp-cat"), b = document.querySelector("#fbPet .fcp-bubble"); if (!c || !b) return null; const r = c.getBoundingClientRect(), q = b.getBoundingClientRect(); const i = window.LedgerFeedbackPetHost.insets(); return { spot: document.getElementById("fbPet").dataset.spot, bside: document.getElementById("fbPet").dataset.bside, cat: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, bubble: { left: q.left, right: q.right, top: q.top, bottom: q.bottom, w: q.width }, vw: innerWidth, vh: innerHeight, il: i.left, ir: i.right, ib: i.bottom, overX: document.documentElement.scrollWidth > innerWidth }; })()`;
const geoOk = (g) => {
  if (!g) return false;
  const { cat, bubble, vw, vh, il, ir, ib } = g, tol = 1.5, hide = 0.2 * 170;   // 探头的两个位置：猫有一成多在内容区外，被裁掉
  const catIn = g.spot !== "r" ? cat.left >= il - hide - tol : cat.left >= il - tol;   // 左边探头：探出去的是左边；右边探头：探出去的是右边
  const catIn2 = g.spot !== "l" ? cat.right <= vw - ir + hide + tol : cat.right <= vw - ir + tol;
  const catIn3 = cat.bottom <= vh - ib + tol && cat.top >= 40;
  const flush = g.spot === "br" || g.spot === "bl" ? Math.abs(cat.bottom - (vh - ib)) <= tol : true;
  const bubIn = bubble.left >= il - tol && bubble.right <= vw - ir + tol && bubble.top >= 56 && bubble.bottom <= vh - ib + tol && bubble.w >= 190;
  return catIn && catIn2 && catIn3 && flush && bubIn && !g.overX;
};
// 右下角的猫头（#fcpDock）的位置，对照内容区的边界。鼠标停在它身上时它会往上浮 2 像素，量之前先把鼠标挪开
const DOCKGEO = `(() => { const d = document.getElementById("fcpDock"); if (!d) return null; const r = d.getBoundingClientRect(), i = window.LedgerFeedbackPetHost.insets(), s = LedgerFeedbackPet.state(), p = document.querySelector("#pane-assistant"), f = p && p.querySelector("iframe");
  return { on: d.classList.contains("is-on"), dragCls: d.classList.contains("is-drag"), left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight,
    il: i.left, ir: i.right, ib: i.bottom, it: i.top || 0, pos: s.dockPos, dragging: s.dockDrag, saved: localStorage.getItem("ledger.feedbackPet:" + s.user + ":dock"),
    assistant: !!(p && p.classList.contains("active") && f && String(f.getAttribute("src") || "").indexOf("/assistant") === 0) }; })()`;
const dockIn = (g) => g && g.on && g.left >= g.il + 13 && g.right <= g.vw - g.ir - 13 && g.top >= g.it + 13 && g.bottom <= g.vh - g.ib + 1.5;   // 整个在内容区里，四边都至少留 14 像素
const dockMid = (g) => ({ x: (g.left + g.right) / 2, y: (g.top + g.bottom) / 2 });
const FEEDBACK_PAGE = `(() => { const f = document.querySelector("#pane-feedback iframe"); if (!f || !f.contentDocument) return null; const d = f.contentDocument; const on = d.querySelector("#tabs button[aria-selected=\\"true\\"]"); const t = d.querySelector(".fb-d-title"); return { src: f.getAttribute("src"), tab: on ? on.textContent.trim() : null, detail: t ? t.textContent.trim() : null, pet: (d.querySelector("#petToggle") || {}).textContent }; })()`;
const HINT = "摸摸头、拖着我走都行，戳戳鼻子试试", TAPLINE = "喵～点「去看看」就能看到啦。";
const ACTS = ["tilt", "ear", "slowBlink", "look", "tail", "groom", "knead", "yawn", "stretch"];
const BOOP_LINES = ["鼻头不是按钮啦。", "阿……阿嚏！", "喵？"];
// 等猫自己按时间冒出来（打开工作台后 6–15 秒），最多等 sec 秒
async function waitNatural(A, sec) { for (let i = 0; i < sec * 2; i++) { if (await A.ev(STATE).then((s) => s.showing)) return true; await sleep(500); } return false; }
const between = (v, a, b) => typeof v === "number" && v >= a && v <= b;
// 冻住之后用：冒出来并推进到站稳、气泡出来
async function pop(A, where) {
  const ok = await A.ev(`LedgerFeedbackPet.popNow(${where ? '"' + where + '"' : ""})`);
  await A.sim(2600);
  return ok;
}

(async () => {
  let ver;
  for (let i = 0; i < 80; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); } }
  if (!ver) throw new Error("browser did not start");
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const { res, rej, method } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message + "（" + method + "）")) : res(d.result); return; }
    if (d.method === "Page.javascriptDialogOpening") { dialogs.push(d.params.message); send("Page.handleJavaScriptDialog", { accept: true }, d.sessionId).catch(() => {}); }
  };
  send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej, method }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const loginIn = (A, u, p) => A.ev(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(u)}, password: ${JSON.stringify(p)} }) }).then((r) => r.status)`);
  // 在猫图上的两点之间来回蹭（摸）
  const rub = async (A, ux, uy, times) => { for (let i = 0; i < times; i++) { const p = await A.point(ux + (i % 2 ? 6 : -6), uy); await A.mouse("mouseMoved", p.x, p.y); await A.sim(30); } };
  const dragTo = async (A, from, dx, dy, steps, ms) => { for (let i = 1; i <= steps; i++) { await A.mouse("mouseMoved", from.x + dx * i / steps, from.y + dy * i / steps, 1); await A.sim(ms); } };
  try {
    await seed();
    const firstLive = ids[3];   // 待验收里排第一的是 #4（同状态下编号大的在前）

    /* ================= 工作台 /（新版外观，2026-12-17 起的默认入口；录入员 = 提意见的人） ================= */
    let A = await attach(base + "/login");
    for (let i = 0; i < 50 && (await A.ev(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
    await A.viewport(1440, 900);
    check("新版：录入员登录", (await loginIn(A, editorUser, editorPass)) === 200);
    const t0 = Date.now();
    await A.go(base + "/", 5500);
    let st = await A.ev(STATE);
    check("新版：脚本已加载，拿到了待办数（待验收 2、待确认 2），第一次的时间排在打开后 6–15 秒（此刻还剩 " + (Math.round(st.dueIn / 100) / 10) + " 秒），还没冒出来", typeof st === "object" && st.counts.wait === 2 && st.counts.live === 2 && st.showing === false && between(st.dueIn, 500, 16000), st);
    const shown = await waitNatural(A, 25);
    st = await A.ev(STATE);
    check("新版：打开工作台后猫自己按时冒出来（" + ((Date.now() - t0) / 1000).toFixed(1) + " 秒后，位置 " + st.spot + "）", shown && st.showing === true && ["br", "bl", "r", "l"].includes(st.spot), st);
    const shownAt = await A.ev(`Number(localStorage.getItem("ledger.feedbackPet:" + LedgerFeedbackPet.state().user + ":shown"))`);
    check("冒出来之后在本机记下时间——同一个人的别的标签页一分钟内不重复冒", Math.abs(Date.now() - shownAt) < 30e3, shownAt);
    for (let i = 0; i < 40 && !(await A.ev(STATE)).bubble; i++) await sleep(100);   // 等进场动作演完、气泡出来
    await sleep(400);
    const bub = await A.ev(BUBBLE);
    check("新版：气泡说的数对得上——2 条已上线等验收、1 条确认卡等点头，带着排第一的那条和上线说明，三个按钮", bub && bub.title === "2 条已上线等你验收，1 条确认卡等你点头" && bub.item.indexOf("「胶料看板：各类别按固定顺序排」：「各类别进仓数」按固定的十类顺序排。") === 0 && bub.btns === "去看看,稍后,今天不提醒" && Boolean(bub.line), bub);
    check("新版：气泡里的字都不小于 12 号", bub && bub.fonts.every((x) => x >= 12), bub && bub.fonts);

    // 从这里起把动画冻住，一毫秒一毫秒推
    await A.ev("LedgerFeedbackPet.debug.freeze(true)");
    check("冻住动画之后还能手动推进（检查脚本用）", (await pop(A, "br")) === true && (await A.st()).bubble === true, await A.st());
    for (const s of ["br", "bl", "r", "l"]) {
      await pop(A, s);
      await sleep(350);                                   // 气泡的淡入是真实时间
      const g = await A.ev(GEO);
      const side = { br: "left", bl: "right", r: "left", l: "right" }[s];
      check("新版：位置 " + { br: "右下", bl: "左下", r: "右边探头", l: "左边探头" }[s] + "——猫落在内容区里、气泡在猫的" + (side === "left" ? "左" : "右") + "边完整在窗口内、页面没有被撑出横向滚动条", geoOk(g) && g.bside === side, g && { bside: g.bside, cat: [g.cat.left, g.cat.right, g.cat.bottom].map(Math.round), bubble: [g.bubble.left, g.bubble.right, g.bubble.bottom].map(Math.round), vw: g.vw, vh: g.vh, il: g.il, ir: g.ir, ib: g.ib, overX: g.overX });
      await A.shot("pet-v2-" + s);
    }
    await pop(A, "r");
    {
      const tp = await A.ev(`LedgerFeedbackPet.debug.tailPoint()`), g = await A.ev(GEO);
      check("右边探头时猫左右翻过来：尾巴留在画面里（不是伸到窗口外）", g.spot === "l" || tp.x <= g.vw - g.ir - 2, { tail: Math.round(tp.x), edge: Math.round(g.vw - g.ir) });
    }
    const seqSpots = [];
    for (let i = 0; i < 6; i++) { await A.ev("LedgerFeedbackPet.popNow()"); seqSpots.push((await A.st()).spot); await A.sim(100); }
    check("新版：随机换位置，不连着两次同一处", new Set(seqSpots).size >= 2 && seqSpots.every((s, i) => i === 0 || s !== seqSpots[i - 1]), seqSpots.join(" → "));

    // 进场
    await A.ev(`LedgerFeedbackPet.popNow("br")`); await A.sim(250);
    let e1 = await A.st();
    await A.sim(350); let e2 = await A.st();
    check("进场（右下）：0.25 秒时先露出耳朵、0.6 秒时露出眼睛（都还有 80 像素以上在画面外）", e1.mode === "enter" && e1.y - e1.h >= 110 && e2.mode === "enter" && between(e2.y - e2.h, 80, 92), [e1.y - e1.h, e2.y - e2.h]);
    const land = await A.untilStep((s) => s.y <= s.h && s.mode === "enter", 1500);
    await A.sim(50); const sL = await A.st();
    check("跳上来落地那一下：压扁、轻轻弹起、地上冒灰", Boolean(land) && sL.y <= sL.h + 1 && (sL.sq > 0.04 || sL.hop < -0.5) && sL.fx >= 2, { land: land && land.y - land.h, sq: sL.sq, hop: sL.hop, fx: sL.fx });
    await A.sim(1300);
    check("站稳后气泡弹出来", (await A.st()).bubble === true, await A.st());

    // 闲着：小动作、眨眼。小动作之间隔 1.8–4.4 秒是随机的，气泡挂满 9 秒还会插一次「拍气泡」（不算数），所以最多看 16 秒
    {
      const seen = new Set(), b0 = (await A.st()).blinks; let s = null;
      for (let i = 0; i < 960; i++) { await A.sim(16); s = await A.st(); if (s.act && ACTS.includes(s.act)) seen.add(s.act); if (seen.size >= 2 && s.blinks >= b0 + 2) break; }
      check("闲着的时候：十几秒里做小动作（看到 " + seen.size + " 种）、隔几秒眨一次眼（眨完 " + (s.blinks - b0) + " 次）", seen.size >= 2 && s.blinks - b0 >= 2, { acts: [...seen], blinks: s.blinks - b0, bubble: s.bubble });
    }
    // 视线分层（刚冒出来、还没开始做小动作的时候看，不然「张望」会盖住跟鼠标）
    {
      await A.ev(`LedgerFeedbackPet.popNow("br")`); await A.sim(1500);
      const head = await A.point(100, 84);
      await A.mouse("mouseMoved", head.x - 340, head.y);
      await A.sim(70); const g1 = await A.st();
      await A.sim(420); const g2 = await A.st();
      check("视线跟着鼠标、分层依次跟：70 毫秒时瞳孔已经转过去大半、脸才动一点；半秒后脸也转过去", g1.gx < -0.5 && Math.abs(g1.face) < Math.abs(g1.gx) * 4 && g2.gx < -0.8 && g2.face < -4, { "70ms": [g1.gx, g1.face], "490ms": [g2.gx, g2.face] });
      await A.sim(900);                                   // 等气泡出来（提示只在气泡挂着时才换）
      const far = await A.point(100, 84);
      await A.mouse("mouseMoved", far.x, far.y); await sleep(120);
      check("鼠标停在猫身上：气泡里换成「摸摸头、拖着我走…」", (await A.ev(BUBBLE)).line === HINT, await A.ev(BUBBLE));
      await A.mouse("mouseMoved", far.x - 340, far.y); await sleep(120);
      const back = await A.ev(BUBBLE);
      check("移开之后：换回原来那句提醒", back.line !== HINT && Boolean(back.line), back);
    }
    // 反应
    {
      const nose = await A.point(100, 103);
      await A.click(nose.x, nose.y); await A.sim(110); const b1 = await A.st();
      await A.sim(340); const b2 = await A.st();
      check("点鼻子：先斗鸡眼，0.4 秒后打个喷嚏（冒白点），气泡里换一句", b1.boop > 0.6 && b2.fx >= 3 && b2.boop > 0.5 && BOOP_LINES.includes((await A.ev(BUBBLE)).line), { b1: b1.boop, fx: b2.fx, line: (await A.ev(BUBBLE)).line });
      await A.sim(2200); const b3 = await A.st();
      check("喷嚏打完缓过来", b3.boop === 0 && b3.fx === 0, b3);
      await A.shot("pet-v2-boop");
      await rub(A, 100, 113, 10); await A.sim(350); const c1 = await A.st();
      check("挠下巴（鼠标在下巴上来回蹭）：抬起下巴眯眼、冒爱心", (c1.chin > 0.5 || c1.squint > 0.5) && c1.fx >= 1, { chin: c1.chin, squint: c1.squint, fx: c1.fx });
      await A.shot("pet-v2-chin");
      await A.sim(5000);
      await rub(A, 100, 72, 10); await A.sim(350); const c2 = await A.st();
      check("摸头（鼠标在头上来回蹭）：眯眼笑、冒爱心", c2.squint > 0.5 && c2.fx >= 1, { squint: c2.squint, fx: c2.fx });
      await A.shot("pet-v2-pet");
      await A.mouse("mouseMoved", 5, 5);
      const tailOf = () => A.ev(`LedgerFeedbackPet.debug.tailPoint()`);
      let tp = await tailOf();
      await A.click(tp.x, tp.y); await A.sim(160); const t1 = await A.st();
      check("点尾巴：尾巴缩到身边、斜眼瞄它", t1.recoil > 0.25 || t1.glance > 0.5, { recoil: t1.recoil, glance: t1.glance });
      await A.sim(500); tp = await tailOf(); await A.click(tp.x, tp.y); await A.sim(500);
      tp = await tailOf(); await A.click(tp.x, tp.y); await A.sim(500); const t2 = await A.st();
      check("6 秒内点了 3 下尾巴：生气（飞机耳、尾巴拍地）、气泡里警告", t2.cross > 0.5 && (await A.ev(BUBBLE)).line === "别戳尾巴啦！再戳要生气了。", { cross: t2.cross, line: (await A.ev(BUBBLE)).line });
      await A.shot("pet-v2-grumpy");
      await A.mouse("mouseMoved", 5, 5);
      await A.sim(6500); const t3 = await A.st();
      check("生一会儿气自己消了", t3.cross < 0.1, t3.cross);
      await A.ev("LedgerFeedbackPet.debug.curious()"); await A.sim(450); const c3 = await A.st();
      check("鼠标在旁边晃得快：好奇（瞳孔放大、耳朵竖起）", c3.curious > 0.6, c3.curious);
    }
    // 拖
    {
      await pop(A, "br");
      const body = await A.point(100, 140), before = await A.st();
      await A.mouse("mouseMoved", body.x, body.y); await A.mouse("mousePressed", body.x, body.y); await A.sim(250);
      const d0 = await A.st();
      check("按住猫：是被拎起来的样子，但还没动", d0.held === true && d0.drag === false && d0.scruff > 0.2 && d0.x === before.x, { held: d0.held, scruff: d0.scruff });
      await dragTo(A, body, -230, -190, 14, 25); await A.sim(300);
      const d1 = await A.st();
      check("拖着走：猫跟着指针到了新位置、后颈被拎着（爪子垂下来），气泡先收起来", d1.drag && d1.scruff > 0.9 && Math.abs(d1.x - before.x) > 170 && d1.y < before.y - 150 && d1.bubble === false, { x: [before.x, d1.x], y: [before.y, d1.y], scruff: d1.scruff, bubble: d1.bubble });
      await A.shot("pet-v2-drag");
      for (const k of [1, 2, 3, 4, 5, 6]) { await A.mouse("mouseMoved", body.x - 230 + (k % 2 ? 90 : -90), body.y - 190, 1); await A.sim(45); }
      await A.mouse("mouseMoved", body.x - 230, body.y - 190, 1); await A.sim(450);
      const dz = await A.st();
      check("拎着来回晃：晃晕了（眼睛转圈、头上绕星星）", dz.dizzy > 0.5 && dz.drag === true, { dizzy: dz.dizzy });
      await A.shot("pet-v2-dizzy");
      await A.mouse("mouseReleased", body.x - 230, body.y - 190); await A.sim(50);
      const f1 = await A.st();
      check("松手：脱手往下掉", f1.mode === "fall" && f1.drag === false && f1.y < f1.h, { mode: f1.mode, y: f1.y, h: f1.h });
      const landed = await A.untilStep((s) => s.mode === "ground", 2500);
      await sleep(350);
      const g = await A.ev(GEO);
      check("掉到地上站稳：留在松手的地方附近（不弹回原来的角）、气泡重新摆出来并且完整在窗口内", Boolean(landed) && landed.y === landed.h && Math.abs(landed.x - f1.x) <= 170 && Math.abs(landed.x - before.x) > 40 && landed.bubble === true && geoOk(g) && g.bubble.w >= 190, landed && { x: [before.x, f1.x, landed.x], y: landed.y, h: landed.h, bubble: landed.bubble, bside: g && g.bside });
      await A.shot("pet-v2-after-drag");
    }
    {
      await A.mouse("mouseMoved", 5, 5);
      await pop(A, "l");
      const pk = await A.point(150, 150);                 // 贴左边探头时猫有一半在左侧栏后面点不到：按露出来的这半边身子
      await A.mouse("mouseMoved", pk.x, pk.y); await A.mouse("mousePressed", pk.x, pk.y);
      await dragTo(A, pk, 420, 150, 12, 25);
      const d2 = await A.st();
      check("贴着左边探头的也能拖出来", d2.drag === true && d2.x > 330, { x: d2.x, drag: d2.drag });
      await A.mouse("mouseReleased", pk.x + 420, pk.y + 150);
      const landed2 = await A.untilStep((s) => s.mode === "ground", 3000);
      check("松手后掉到地上", Boolean(landed2) && landed2.y === landed2.h, landed2);
    }
    // 气泡挂着没人理：伸爪子拍
    {
      await A.mouse("mouseMoved", 5, 5);
      await A.ev(`LedgerFeedbackPet.popNow("br")`); await A.sim(2300);
      const t0s = (await A.st()).clock;
      const tapAt = await A.untilStep((s) => s.act === "tap", 14000, 16);
      check("气泡挂着 9 秒没人理：伸爪子拍气泡（" + (tapAt ? ((tapAt.clock - t0s) / 1000).toFixed(1) : ">14") + " 秒时）", Boolean(tapAt) && tapAt.clock - t0s >= 6000 && tapAt.clock - t0s <= 13000, tapAt && tapAt.clock - t0s);
      await A.shot("pet-v2-tap");
    }
    // 计时
    {
      const hd = await A.point(100, 84);
      await A.ev(`LedgerFeedbackPet.popNow("br")`); await A.sim(2300);
      await A.mouse("mouseMoved", hd.x, hd.y);
      for (let i = 0; i < 40; i++) await A.sim(500);            // 20 秒
      let s = await A.st();
      check("鼠标停在猫身上：20 秒过去气泡和猫都还在（不计时）", s.showing === true && s.bubble === true && s.hover === true, s);
      await A.mouse("mouseMoved", 5, 5);
      await A.sim(6600); s = await A.st();
      check("移开之后：气泡 6 秒内收起来，猫再留一会儿", s.showing === true && s.bubble === false && s.phase === "loaf", s);
      await A.sim(21500); s = await A.st();
      check("再过 20 秒左右猫自己走掉，排好下一次（8–15 分钟后）", s.showing === false && between(s.dueIn, 7.9 * 60e3, 15.1 * 60e3), s);
    }
    {
      await pop(A, "bl"); await A.sim(1600);
      await A.sim(17000); let s = await A.st();
      check("没人理它：气泡 18 秒左右收起来（猫还在）", s.bubble === false && s.showing === true, s);
      await A.sim(21500); s = await A.st();
      await A.sim(2000);                                 // 走的时候还有一段退场动作
      check("猫再待 20 秒左右自己走掉、从页面上收掉", s.showing === false && (await A.ev(`!document.getElementById("fbPet").classList.contains("is-on")`)) === true, s);
    }
    {
      await pop(A, "br");
      await A.sim(34000);                                       // 气泡 18 秒已收，再留的 20 秒只剩 4 秒左右
      const body = await A.point(100, 140);
      await A.click(body.x, body.y); await A.sim(500);
      let s = await A.st();
      check("气泡收了之后点它：气泡再弹出来 8 秒，带着「喵～点「去看看」就能看到啦。」", s.bubble === true && s.line === TAPLINE, s);
      await A.mouse("mouseMoved", 5, 5);
      await A.sim(8600); s = await A.st();
      check("这 8 秒过去气泡再收起来，猫还在", s.bubble === false && s.showing === true, s);
      await A.sim(7000); s = await A.st();
      check("逗过它多留一会儿（一共多留十几秒），然后走掉", s.showing === false, s);
    }
    // 稍后
    await pop(A, "br");
    check("新版：点「稍后」", await A.clickEl(`document.querySelector("#fbPet .fcp-later")`));
    await A.sim(1900);
    st = await A.st();
    check("「稍后」：走掉，20–30 分钟后再来", st.showing === false && between(st.dueIn, 19.5 * 60e3, 30.5 * 60e3) && (await A.ev(`!document.getElementById("fbPet").classList.contains("is-on")`)) === true, st);
    // 待办变多：很快再来一次
    await A.ev(`LedgerFeedbackPet.count({ mine: { wait: 2, live: 3 } })`);
    st = await A.st();
    check("待办变多了：改成 20–60 秒内再来一次", between(st.dueIn, 19e3, 61e3), st.dueIn);
    await A.ev(`LedgerFeedbackPet.count({ mine: { wait: 2, live: 2 } })`);   // 数字改回去（变少了：已排的时间不动）
    // 今天不提醒
    await pop(A, "br");
    check("新版：点「今天不提醒」", await A.clickEl(`document.querySelector("#fbPet .fcp-day")`));
    await A.sim(1700);
    st = await A.st();
    const forced = await A.ev(`LedgerFeedbackPet.popNow("br")`);
    check("「今天不提醒」：走掉，当天硬叫也不出来", st.showing === false && st.dayOff === true && forced === false, st);
    await A.ev(`localStorage.removeItem("ledger.feedbackPet:" + LedgerFeedbackPet.state().user + ":day")`);   // 相当于过了一天
    check("过了一天（这里直接清掉记录）：又能冒出来", (await pop(A, "br")) === true);
    // 页头开关：从意见页里关掉
    check("新版：真实鼠标点左侧栏「意见反馈」", await A.clickEl(`document.querySelector('#railNav .nav-item[data-nav="feedback"]')`));
    await sleep(5500);
    const petBtn = async () => A.ev(`(() => { const f = document.querySelector("#pane-feedback iframe"), b = f.contentDocument.querySelector("#petToggle"); if (!b) return null; const fr = f.getBoundingClientRect(), br = b.getBoundingClientRect(); return { x: fr.left + br.left + br.width / 2, y: fr.top + br.top + br.height / 2, pressed: b.getAttribute("aria-pressed"), text: b.textContent.trim() }; })()`);
    let pb = await petBtn();
    check("意见页页头有「喵提醒：开」", pb && pb.pressed === "true" && pb.text === "喵提醒：开", pb);
    await A.click(pb.x, pb.y);
    await sleep(900);
    st = await A.st();
    pb = await petBtn();
    check("在意见页里关掉「喵提醒」：工作台里的猫收起来、不再冒（硬叫也不出来）", pb && pb.pressed === "false" && st.off === true && st.showing === false && (await A.ev(`LedgerFeedbackPet.popNow()`)) === false, { pb, st });
    await A.click(pb.x, pb.y);
    await sleep(900);
    st = await A.st();
    check("重新打开「喵提醒」：又能冒", (await petBtn()).pressed === "true" && st.off === false && (await A.ev(`LedgerFeedbackPet.popNow("br")`)) === true, st);
    // 正开着意见页：到点了也不冒
    await A.ev(`LedgerFeedbackPet.hide()`);
    await A.ev("LedgerFeedbackPet.tick()");
    st = await A.st();
    check("正开着意见反馈页：到点了也不冒，过 3–5 分钟再看", st.showing === false && between(st.dueIn, 2.9 * 60e3, 5.1 * 60e3), st.dueIn);
    await A.ev(`LedgerFeedbackPet.hide()`);
    // 去看看
    await pop(A, "br");
    check("新版：点「去看看」", await A.clickEl(`document.querySelector("#fbPet .fcp-go")`));
    await sleep(5500);
    const fp = await A.ev(FEEDBACK_PAGE);
    st = await A.st();
    check("点「去看看」：工作台里打开意见页，地址带着页签和那一条，页面落在「待我验收」并选中它，猫收起来", fp && fp.src === "/feedback?tab=accept&id=" + firstLive && /^待我验收/.test(fp.tab || "") && fp.detail === ITEMS[3].title && st.showing === false, { fp, st });
    await A.shot("pet-v2-after-go");
    check("新版：真实鼠标点左侧栏「工作台」回去", await A.clickEl(`document.querySelector('#railNav .nav-item[data-nav="home"]')`));
    await sleep(1500);
    // 这个人的另一个标签页一分钟内刚冒过：这边不重复冒
    await A.ev(`LedgerFeedbackPet.hide()`);
    await A.ev(`localStorage.setItem("ledger.feedbackPet:" + LedgerFeedbackPet.state().user + ":shown", String(Date.now()))`);
    await A.ev("LedgerFeedbackPet.tick()");
    st = await A.st();
    check("同一个人的另一个标签页一分钟内刚冒过：这边到点了也不重复冒（8–15 分钟后再看）", st.showing === false && between(st.dueIn, 7.9 * 60e3, 15.1 * 60e3), st);
    await A.ev(`localStorage.removeItem("ledger.feedbackPet:" + LedgerFeedbackPet.state().user + ":shown")`);
    // 窄屏：只从右下角冒出来，气泡架在猫上头、不压着它
    await A.viewport(390, 800);
    await pop(A);
    await sleep(350);
    const g390 = await A.ev(GEO);
    check("窄屏（390 宽）：只从右下角冒出来，猫在右下角，气泡完整在窗口内、不压着猫", g390 && g390.spot === "br" && geoOk(g390) && (g390.bubble.bottom <= g390.cat.top + 1.5 || g390.bubble.right <= g390.cat.left + 1.5), g390 && { bside: g390.bside, cat: [g390.cat.left, g390.cat.right, g390.cat.top, g390.cat.bottom].map(Math.round), bubble: [g390.bubble.left, g390.bubble.right, g390.bubble.top, g390.bubble.bottom].map(Math.round), vw: g390.vw, vh: g390.vh });
    await A.shot("pet-v2-390");
    await A.viewport(1440, 900);
    // 系统设了「减少动态效果」：不演动画，直接是冒出来之后的样子；拖着走松手直接落地
    await A.motion(true);
    await A.ev(`LedgerFeedbackPet.popNow("br")`); await A.sim(600); await sleep(300);
    const rm = await A.ev(`(() => { const b = document.querySelector("#fbPet .fcp-bubble"), c = document.querySelector("#fbPet .fcp-cat").getBoundingClientRect(); return { op: getComputedStyle(b).opacity, catBottom: Math.round(c.bottom), vh: innerHeight, sq: LedgerFeedbackPet.state().sq }; })()`);
    const rb = await A.point(100, 140);
    await A.mouse("mouseMoved", rb.x, rb.y); await A.mouse("mousePressed", rb.x, rb.y);
    await dragTo(A, rb, -200, -150, 6, 30);
    await A.mouse("mouseReleased", rb.x - 200, rb.y - 150); await A.sim(200);
    const rm2 = await A.st();
    await A.motion(false);
    check("系统设了「减少动态效果」：气泡直接出现、猫直接到位、不压扁不弹", rm.op === "1" && Math.abs(rm.catBottom - (rm.vh - (await A.ev(`LedgerFeedbackPetHost.insets()`)).bottom)) <= 1.5 && Math.abs(rm.sq) < 0.01, rm);
    check("「减少动态效果」下也能拖：松手直接落到地上", rm2.drag === false && rm2.mode === "ground" && rm2.y === rm2.h, rm2);
    await A.mouse("mouseMoved", 5, 5);

    /* ================= 猫头（智能助手的入口）：猫没出场时在右下角，挡住东西时按住能拖走（2026-12-18） ================= */
    const dockAway = async (P) => { await P.mouse("mouseMoved", 5, 5); await sleep(300); };
    const dockFar = async (P, g, dx, dy) => {           // 从猫头中间按住，往 dx / dy 方向狠拖（拖出内容区的那一截会被拦住）
      const c = dockMid(g);
      await P.mouse("mouseMoved", c.x, c.y); await sleep(80); await P.mouse("mousePressed", c.x, c.y);
      for (let i = 1; i <= 12; i++) { await P.mouse("mouseMoved", c.x + dx * i / 12, c.y + dy * i / 12, 1); await sleep(16); }
      await P.mouse("mouseReleased", c.x + dx, c.y + dy); await sleep(300); await dockAway(P);
    };
    let dockSaved = [14, 14];                          // 在新版里最后拖到的地方：旧版工作台那一段要看到猫头还在这儿
    await A.ev("LedgerFeedbackPet.hide()"); await sleep(400);
    await dockAway(A);
    let dg = await A.ev(DOCKGEO);
    check("猫头（智能助手的入口）：猫收走后在内容区右下角——离右边、下边各 14 像素，54 × 54", dg && dg.on && dg.dragging === false && Math.abs(dg.right - (dg.vw - dg.ir - 14)) <= 1.5 && Math.abs(dg.bottom - (dg.vh - dg.ib - 14)) <= 1.5 && dg.w === 54 && dg.h === 54, dg);
    await A.shot("pet-v2-dock");
    {
      const c = dockMid(dg);
      await A.mouse("mouseMoved", c.x, c.y); await sleep(80); await A.mouse("mousePressed", c.x, c.y); await A.mouse("mouseReleased", c.x, c.y); await sleep(3000);
      const d1 = await A.ev(DOCKGEO);
      check("点一下猫头：在工作台里打开智能助手，猫头不动", d1 && d1.assistant === true && d1.dragging === false && d1.pos[0] === 14 && d1.pos[1] === 14, d1);
      await A.ev(`document.querySelector('#railNav .nav-item[data-nav="home"]').click()`); await sleep(1000);
      await dockAway(A);
    }
    {
      dg = await A.ev(DOCKGEO);
      const c = dockMid(dg), x0 = dg.pos[0], y0 = dg.pos[1], DX = 522, DY = 431;   // 这一段一共往左上挪这么多（先挪 3 像素，再 20 步）
      await A.mouse("mouseMoved", c.x, c.y); await sleep(80); await A.mouse("mousePressed", c.x, c.y); await A.mouse("mouseMoved", c.x - 2, c.y - 1, 1); await sleep(80);
      const d2 = await A.ev(DOCKGEO);
      check("按住只挪 3 像素：不算拖（位置不动、不是拎起来的样子）", d2 && d2.dragging === false && d2.dragCls === false && d2.pos[0] === x0 && d2.pos[1] === y0, d2);
      for (let i = 1; i <= 20; i++) { await A.mouse("mouseMoved", c.x - 2 - 26 * i, c.y - 1 - 21.5 * i, 1); await sleep(16); }   // 中间扫过里面的页面
      const d3 = await A.ev(DOCKGEO);
      check("按着挪开就是拖：猫头跟着指针走（扫过里面的页面也不丢）、是拎起来的样子", d3 && d3.dragging === true && d3.dragCls === true && Math.abs((d3.left + d3.right) / 2 - (c.x - DX)) <= 2 && Math.abs((d3.top + d3.bottom) / 2 - (c.y - DY)) <= 2, d3 && { pos: d3.pos, dragging: d3.dragging, dragCls: d3.dragCls });
      await A.shot("pet-v2-dock-drag");
      await A.mouse("mouseReleased", c.x - DX, c.y - DY); await sleep(400);
      await dockAway(A);
      const d4 = await A.ev(DOCKGEO);
      check("松手：猫头留在松手的地方、没有打开智能助手（拖过不算点）、位置记到本机", d4 && d4.dragging === false && d4.dragCls === false && d4.assistant === false && Math.abs((d4.left + d4.right) / 2 - (c.x - DX)) <= 2 && Math.abs((d4.top + d4.bottom) / 2 - (c.y - DY)) <= 2 && d4.saved === (x0 + DX) + "," + (y0 + DY), d4);
    }
    {   // 拖过的猫头每秒对一次范围：第二次拖到一半停住一秒多，不能弹回这次拖之前的位置
      const c = dockMid(await A.ev(DOCKGEO));
      await A.mouse("mouseMoved", c.x, c.y); await sleep(80); await A.mouse("mousePressed", c.x, c.y);
      for (let i = 1; i <= 8; i++) { await A.mouse("mouseMoved", c.x + 12 * i, c.y - 9 * i, 1); await sleep(16); }   // 往右上挪 96 / 72
      await sleep(1400);
      const h1 = await A.ev(DOCKGEO);
      check("再拖、拖到一半停了一秒多：猫头停在指针下（不弹回这次拖之前的位置）", h1 && h1.dragging === true && Math.abs((h1.left + h1.right) / 2 - (c.x + 96)) <= 2 && Math.abs((h1.top + h1.bottom) / 2 - (c.y - 72)) <= 2, h1 && { pos: h1.pos, dragging: h1.dragging });
      await A.mouse("mouseReleased", c.x + 96, c.y - 72); await sleep(400); await dockAway(A);
    }
    await dockFar(A, await A.ev(DOCKGEO), -3000, -3000);
    const d5 = await A.ev(DOCKGEO);
    check("往左上角狠拖：贴着内容区的边停住（离导航轨、顶栏各 14 像素，拖不出去）", d5 && dockIn(d5) && Math.abs(d5.left - (d5.il + 14)) <= 1.5 && Math.abs(d5.top - (d5.it + 14)) <= 1.5 && d5.saved === d5.pos[0] + "," + d5.pos[1], d5);
    await A.shot("pet-v2-dock-corner");
    {
      const corner = d5.pos;
      await A.viewport(1000, 700); await sleep(300);
      const d6 = await A.ev(DOCKGEO);
      await A.shot("pet-v2-dock-small");
      await A.viewport(1440, 900); await sleep(300);
      const d7 = await A.ev(DOCKGEO);
      check("拖过去之后窗口变小：猫头先贴着边留在内容区里；窗口变回来，回到拖到的地方（记下的位置没被改掉）", d6 && dockIn(d6) && (d6.pos[0] < corner[0] || d6.pos[1] < corner[1]) && d7 && d7.pos[0] === corner[0] && d7.pos[1] === corner[1] && d7.saved === corner[0] + "," + corner[1], { small: d6 && d6.pos, back: d7 && d7.pos, corner });
    }
    await dockFar(A, await A.ev(DOCKGEO), 520, 200);   // 再拖到内容区中间，留给旧版工作台那一段
    dockSaved = (await A.ev(DOCKGEO)).pos;

    /* ================= 旧版工作台 /console-v1（2026-12-17 起冻结保留的备用外壳；提醒猫在这里也要照常工作） ================= */
    const B = await attach(base + "/login");
    for (let i = 0; i < 50 && (await B.ev(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 同上：等标签页真到了登录页
    await B.viewport(1440, 900);
    check("旧版工作台：录入员登录", (await loginIn(B, editorUser, editorPass)) === 200);
    // 这个标签页一打开（已经登录）旧版工作台就已经加载了，猫可能已经先冒过一次；同一个人一分钟内不重复冒，
    // 所以先把「刚冒过」的记录清掉，再看重新打开工作台后它能不能按时冒
    await B.ev(`localStorage.removeItem("ledger.feedbackPet:" + LedgerFeedbackPet.state().user + ":shown")`);
    const t1 = Date.now();
    await B.go(base + "/console-v1", 5500);
    const shown1 = await waitNatural(B, 25);
    const st1 = await B.ev(STATE);
    check("旧版工作台：打开工作台后猫自己按时冒出来（" + ((Date.now() - t1) / 1000).toFixed(1) + " 秒后，位置 " + st1.spot + "）", shown1 && st1.showing === true && ["br", "bl", "r", "l"].includes(st1.spot), st1);
    for (let i = 0; i < 40 && !(await B.ev(STATE)).bubble; i++) await sleep(100);
    await sleep(400);
    const bub1 = await B.ev(BUBBLE);
    check("旧版工作台：气泡内容和新版一样", bub1 && bub1.title === "2 条已上线等你验收，1 条确认卡等你点头" && bub1.btns === "去看看,稍后,今天不提醒", bub1);
    for (const s of ["br", "bl"]) {
      const ok = await B.ev(`LedgerFeedbackPet.popNow("${s}")`); await sleep(2800);
      const g = await B.ev(GEO);
      check("旧版工作台：位置 " + (s === "br" ? "右下" : "左下") + "——猫贴着窗口底边，左下的从左侧栏右边算起，气泡完整在窗口内", ok === true && geoOk(g) && (s === "br" || g.il > 150), g && { cat: [g.cat.left, g.cat.right, g.cat.bottom].map(Math.round), bubble: [g.bubble.left, g.bubble.right].map(Math.round), il: g.il, vw: g.vw, vh: g.vh });
      await B.shot("pet-v1-" + s);
    }
    {
      const ok = await B.ev(`LedgerFeedbackPet.popNow("br")`); await sleep(2800);
      const body = await B.ev(`LedgerFeedbackPet.debug.point(100, 140)`), before = await B.ev(STATE);
      await B.mouse("mouseMoved", body.x, body.y); await B.mouse("mousePressed", body.x, body.y); await sleep(120);
      for (let i = 1; i <= 12; i++) { await B.mouse("mouseMoved", body.x - i * 18, body.y - i * 14, 1); await sleep(25); }
      await sleep(400);
      const d = await B.ev(STATE);
      check("旧版工作台：同样能拖着走（按真实时间）", ok === true && d.drag === true && d.scruff > 0.8 && Math.abs(d.x - before.x) > 150, { x: [before.x, d.x], scruff: d.scruff });
      await B.mouse("mouseReleased", body.x - 216, body.y - 168);
      for (let i = 0; i < 40 && (await B.ev(STATE)).mode !== "ground"; i++) await sleep(100);
      await sleep(300);
      const e = await B.ev(STATE);
      check("旧版工作台：松手后掉到地上、气泡重新摆出来", e.mode === "ground" && e.y === e.h && e.bubble === true, e);
    }
    await B.ev(`LedgerFeedbackPet.popNow("br")`); await sleep(2800);
    check("旧版工作台：点「去看看」", await B.clickEl(`document.querySelector("#fbPet .fcp-go")`));
    await sleep(5500);
    const fp1 = await B.ev(FEEDBACK_PAGE);
    check("旧版工作台：点「去看看」同样落到「待我验收」的那一条", fp1 && fp1.src === "/feedback?tab=accept&id=" + firstLive && /^待我验收/.test(fp1.tab || "") && fp1.detail === ITEMS[3].title, fp1);
    await B.shot("pet-v1-after-go");

    // 猫头在新版里拖到过的地方，这里一打开就该在那儿（位置记在本机，两个工作台共用）；点一下、拖回右下角、拖不出内容区也都查一遍
    await B.ev("LedgerFeedbackPet.hide()"); await sleep(400); await dockAway(B);
    let bg = await B.ev(DOCKGEO);
    check("旧版工作台：猫头停在上一个工作台里拖到的地方（位置记在本机，换个页面打开还在），整个在自己的内容区里", bg && bg.on && bg.pos[0] === dockSaved[0] && bg.pos[1] === dockSaved[1] && bg.saved === dockSaved.join(",") && dockIn(bg), bg && { pos: bg.pos, saved: bg.saved, expect: dockSaved });
    {
      const c = dockMid(bg);
      await B.mouse("mouseMoved", c.x, c.y); await sleep(80); await B.mouse("mousePressed", c.x, c.y); await B.mouse("mouseReleased", c.x, c.y); await sleep(3000);
      const b1 = await B.ev(DOCKGEO);
      check("旧版工作台：点一下猫头同样打开智能助手，猫头不动", b1 && b1.assistant === true && b1.pos[0] === dockSaved[0] && b1.pos[1] === dockSaved[1], b1 && { assistant: b1.assistant, pos: b1.pos });
    }
    await dockFar(B, await B.ev(DOCKGEO), 3000, 3000);
    const bg2 = await B.ev(DOCKGEO);
    check("拖回右下角：回到默认的位置，本机记下的位置清掉（当它没拖过）", bg2 && bg2.pos[0] === 14 && bg2.pos[1] === 14 && bg2.saved === null && Math.abs(bg2.right - (bg2.vw - bg2.ir - 14)) <= 1.5 && Math.abs(bg2.bottom - (bg2.vh - bg2.ib - 14)) <= 1.5, bg2);
    await dockFar(B, await B.ev(DOCKGEO), -3000, -3000);
    const bg3 = await B.ev(DOCKGEO);
    check("旧版工作台：同样拖不出内容区（贴着左侧栏、标签栏的边停住）", bg3 && dockIn(bg3) && Math.abs(bg3.left - (bg3.il + 14)) <= 1.5 && Math.abs(bg3.top - (bg3.it + 14)) <= 1.5, bg3);
    await B.ev("LedgerFeedbackPet.debug.dockHome()");   // 收尾：放回右下角，不留给后面的检查
    await B.close();

    /* ================= 只剩「还没写确认卡」的意见、待办清零（在新版那个标签页里） ================= */
    await A.ev("LedgerFeedbackPet.hide()");
    await A.ev(`document.querySelector('#railNav .nav-item[data-nav="home"]').click()`);
    for (const i of [2, 3]) await api(editorCookie, "POST", "/api/feedback/" + ids[i] + "/status", { to: "done" });     // 两条都验收通过
    await api(editorCookie, "POST", "/api/feedback/" + ids[1] + "/status", { to: "agreed" });                           // 确认卡点头
    await A.ev("refreshFeedbackCount()");
    await A.ev("LedgerFeedbackPet.tick()");
    st = await A.st();
    check("只剩刚提交、还没写确认卡的意见：提出人暂时不用做什么，不冒（8–15 分钟后再看一眼）", st.counts.wait === 1 && st.counts.live === 0 && st.showing === false && between(st.dueIn, 7.9 * 60e3, 15.1 * 60e3), st);
    await cleanup();
    ids = [];
    await A.ev("refreshFeedbackCount()");
    st = await A.st();
    check("待办清零：不再计时，硬叫也不出来", st.counts.wait === 0 && st.counts.live === 0 && st.dueIn === null && (await A.ev(`LedgerFeedbackPet.popNow()`)) === false, st);
    await A.close();

    /* ================= 管理员：自己名下没有等处理的意见 ================= */
    const C = await attach(base + "/login");
    for (let i = 0; i < 50 && (await C.ev(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 同上：等标签页真到了登录页
    await C.viewport(1440, 900);
    check("管理员登录", (await loginIn(C, adminUser, adminPass)) === 200);
    // 按线上的网速打开（每次请求 150 毫秒延迟、下载 40 KB/秒）：工作台启动时转交的「待办数 = 0」会比猫头建出来先到，猫头要照样自己出来
    await send("Network.enable", {}, C.sessionId);
    await send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 40 * 1024, uploadThroughput: 40 * 1024 }, C.sessionId);
    await C.go(base + "/", 5500);
    for (let i = 0; i < 60 && !(await C.ev(`!!document.getElementById("fcpDock")`).catch(() => false)); i++) await sleep(250);   // 等猫头建出来（网速慢，要 5 秒上下）
    await sleep(600);
    const st2 = await C.ev(STATE);
    check("管理员名下没有等处理的意见：不冒、不排时间（管理员自己的待办走左侧栏角标，不归猫管）", st2.counts.wait === 0 && st2.counts.live === 0 && st2.dueIn === null && (await C.ev(`LedgerFeedbackPet.popNow()`)) === false && (await C.ev(`!document.getElementById("fbPet")`)) === true, st2);
    const cd = await C.ev(DOCKGEO);
    check("名下没有待办的人：猫头照样在右下角（建出来就定显示与否，不用等猫冒一轮、也不用等 5 分钟后的下一次取数）", cd && cd.on === true && cd.pos[0] === 14 && cd.pos[1] === 14, cd);
    await C.close();
  } finally {
    try { await cleanup(); } catch (e) {}
  }
  check("全程没有多余的弹窗", dialogs.length === 0, dialogs);
  console.log(`\n提醒宠物检查：${nPass} 项通过，${nFail} 项没通过`);
  await closeBrowser(port, child);   // 按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js）
  await sleep(800);   // 等浏览器放开配置目录里的文件
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  process.exit(nFail ? 1 : 0);
})().catch(async (e) => { console.error("FAIL", (e && e.stack) || e); try { await closeBrowser(port, child); } catch (x) {} process.exit(1); });
