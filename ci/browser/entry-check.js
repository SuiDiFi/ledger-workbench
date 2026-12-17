// 入口切换（2026-12-17）：默认入口是新版工作台。在真浏览器里把「人会怎么进来」的每条路走一遍——
//   没登录打开 / → 登录页 → 登录后回到工作台首页；登录页不带地址 → 工作台首页；带业务页 / 管理页地址 → 工作台里打开那一页；
//   旧链接 /#/模块（旧书签、首页工作流、别处写死的链接）→ 新版工作台里的同一页（两个外壳的地址格式本来就相同）；
//   原来的地址 /console-v2 → 同一页，地址自己换回 /；
//   新版的账号菜单里不再有回旧版的入口；收发存新版页的「返回操控台」也回到 /；
//   旧版操控台在备用地址 /console-v1：要登录、登录后回到它、地址留在 /console-v1、带着地址重新打开还在、它的「回到工作台」回新版。
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑。
// 用法：node entry-check.js <browser.exe> <base> <adminUser> <adminPass> <outDir>
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass, outDir] = process.argv.slice(2);
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9500 + Math.floor(Math.random() * 90);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-entry-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws; let pass_n = 0, fail_n = 0;
const dialogs = [];
const check = (name, ok, extra) => { console.log((ok ? "ok   " : "FAIL ") + name + (extra !== undefined ? "  → " + JSON.stringify(extra) : "")); ok ? pass_n++ : fail_n++; };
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
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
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
  const goto = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
  // 整页重新打开（像书签一样）：先离开再回来。只在地址栏改 # 的话浏览器不会重新加载，量不到「第一次打开」的样子
  const fresh = async (u, wait) => { await goto("about:blank", 150); await goto(u, wait); };
  const here = () => evaluate(`location.pathname + location.search + location.hash`);
  const ST = `({ path: location.pathname, hash: location.hash,
    v2: !!document.querySelector(".rail.m-rail"), v1: !!document.querySelector(".tabbar") && !!document.querySelector(".sidebar"),
    active: [...document.querySelectorAll(".stage .pane.active")].map((p) => p.id).join(","),
    src: (document.querySelector(".stage .pane.active iframe") || { getAttribute() { return null; } }).getAttribute("src") })`;
  // 等标签页真到了登录页、表单画好了（停在空白页时相对地址解析不了），再等它把跳转做完、工作台启动完
  const settledLogin = async () => { for (let i = 0; i < 60; i++) { if (await evaluate(`location.pathname === "/login" && !!document.getElementById("submitBtn")`).catch(() => false)) break; await sleep(200); } await sleep(400); };
  const submitLogin = async () => {
    await settledLogin();
    await evaluate(`(() => { document.getElementById("username").value = ${JSON.stringify(user)}; document.getElementById("password").value = ${JSON.stringify(pass)}; })()`);
    const b = await evaluate(`(() => { const r = document.getElementById("submitBtn").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await mouseClick(b.x, b.y);
    for (let i = 0; i < 60; i++) { if ((await evaluate(`location.pathname`).catch(() => "")) !== "/login") break; await sleep(150); }
    await sleep(4500);
  };
  const logout = () => evaluate(`fetch("/api/auth/logout", { method: "POST" }).then((r) => r.status)`);

  await viewport(1440, 900);

  /* ================= 1. 没登录打开 / ================= */
  await goto(base + "/", 3500);
  const o1 = await here();
  check("没登录打开 / → 登录页，带上「登录后回 /」", o1 === "/login?next=%2F", o1);
  await shot("entry-login");
  await submitLogin();
  let st = await evaluate(ST);
  check("登录后落在工作台首页（新版外观：导航轨在、没有旧版的多标签栏）", st.path === "/" && st.hash === "" && st.v2 && !st.v1 && st.active === "pane-home", st);
  await evaluate(`V2_APPEARANCE.set({ theme: "light", density: "regular", railCollapsed: false, navBizOpen: true })`); await sleep(700);
  await shot("entry-home-light");
  await evaluate(`V2_APPEARANCE.set({ theme: "dark" })`); await sleep(1000);
  await shot("entry-home-dark");
  await evaluate(`V2_APPEARANCE.set({ theme: "light" })`); await sleep(500);

  /* ================= 2. 登录页：不带地址 / 带业务页地址 / 带管理页地址 ================= */
  await logout();
  await fresh(base + "/login", 2500);
  await submitLogin();
  st = await evaluate(ST);
  check("登录页不带地址：登录后进工作台首页（/）", st.path === "/" && st.hash === "" && st.v2 && st.active === "pane-home", st);
  await logout();
  await fresh(base + "/login?next=%2Fbadge", 2500);
  await submitLogin();
  st = await evaluate(ST);
  check("登录页带业务页地址（next=/badge）：登录后在工作台里打开报废脱节", st.path === "/" && st.hash === "#/badge" && st.active === "pane-badge" && st.src === "/badge", st);
  await logout();
  await fresh(base + "/login?next=%2Fadmin-v2", 2500);
  await submitLogin();
  st = await evaluate(ST);
  check("登录页带管理页地址（next=/admin-v2）：登录后落在工作台的「在线更新」", st.path === "/" && st.hash === "#/admin-v2?view=update" && st.active === "pane-admin", st);

  /* ================= 3. 旧链接 /#/模块（旧书签、首页工作流、别处写死的链接） ================= */
  const LINKS = [
    ["/#/weigh?view=registry", "pane-weigh", "#/weigh?view=registry", "/weigh?view=registry"],
    ["/#/wms", "pane-wms", "#/wms-v2?mod=compound", "/wms-v2?mod=compound"],
    ["/#/glm", "pane-glm", "#/glm", "/glm"],
    ["/#/kaoqin", "pane-kaoqin-gangxiao", "#/kaoqin-gangxiao", "/kaoqin-gangxiao"],
    ["/#/kaoqin-warn?view=kpi", "pane-kaoqin-warn-kpi", "#/kaoqin-warn-kpi", "/kaoqin-warn-kpi"],
    ["/#/admin", "pane-admin", "#/admin-v2?view=update", "/admin-v2?embed=1&view=update"],
    ["/#/admin?tab=users", "pane-admin", "#/admin-v2?view=users", "/admin-v2?embed=1&view=users"],
    ["/#/prodembed?view=daily", "pane-prod", "#/prod", "/prod"],
  ];
  for (const [u, pane, hash, src] of LINKS) {
    await fresh(base + u, 4200);
    st = await evaluate(ST);
    check("旧链接 " + u + " → 工作台里的 " + pane.replace("pane-", "") + "（地址 " + hash + "）", st.path === "/" && st.v2 && st.active === pane && st.hash === hash && st.src === src, st);
  }

  /* ================= 4. 原来的地址 /console-v2 ================= */
  await fresh(base + "/console-v2#/glm", 4200);
  st = await evaluate(ST);
  check("原来的地址 /console-v2#/glm（旧书签）→ 同一页，地址自己换回 /#/glm", st.path === "/" && st.hash === "#/glm" && st.active === "pane-glm" && st.v2, st);
  await fresh(base + "/console-v2", 4200);
  st = await evaluate(ST);
  check("原来的地址 /console-v2（不带 #）→ 工作台首页，地址自己换回 /", st.path === "/" && st.hash === "" && st.active === "pane-home" && st.v2, st);

  /* ================= 5. 账号菜单：没有回旧版的入口 ================= */
  const menu = await evaluate(`(() => { document.getElementById("userTrigger").click(); const m = document.getElementById("userMenu");
    return { open: m.classList.contains("open"), text: m.textContent.replace(/\\s+/g, " ").trim(), links: [...m.querySelectorAll("a")].map((a) => a.getAttribute("href") + "|" + a.textContent.trim()), brand: (document.querySelector(".brand-ver") || { textContent: "" }).textContent }; })()`);
  await sleep(400);
  await shot("entry-user-menu");
  await evaluate(`document.body.click()`);
  check("账号菜单：外观 / 表格密度 / 系统管理 / 修改登录密码 / 退出登录都在，没有「回到当前版工作台 V1.0」，也没有别的链接；品牌区仍标 V2.0",
    menu.open && ["外观", "表格密度", "系统管理", "修改登录密码", "退出登录"].every((t) => menu.text.includes(t)) && !/V1\.0|回到当前版|旧版/.test(menu.text) && menu.links.length === 0 && menu.brand === "V2.0", menu);

  /* ================= 6. 收发存新版页独立打开时的「返回操控台」 ================= */
  await fresh(base + "/wms-v2", 5000);
  const brand = await evaluate(`(() => { const b = document.querySelector(".wv-brand"); if (!b) return null; const r = b.getBoundingClientRect(); return { role: b.getAttribute("role"), x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (brand) { await mouseClick(brand.x, brand.y); await sleep(5000); }
  st = await evaluate(ST);
  check("收发存新版页独立打开：点左上角「返回操控台」→ 工作台里的收发存（/#/wms-v2）", !!brand && brand.role === "link" && st.path === "/" && st.v2 && st.active === "pane-wms", { brand, st });

  /* ================= 7. 旧版操控台在备用地址 /console-v1 ================= */
  await logout();
  await fresh(base + "/console-v1", 3000);
  const o7 = await here();
  check("备用地址 /console-v1：没登录也要先登录，登录后回到它", o7 === "/login?next=%2Fconsole-v1", o7);
  await submitLogin();
  st = await evaluate(ST);
  check("登录后回到 /console-v1：是旧版外壳（多标签栏在、没有新版的导航轨）", st.path === "/console-v1" && st.v1 && !st.v2 && st.active === "pane-home", st);
  const v1menu = await evaluate(`(() => { const m = document.getElementById("userMenu"); return { links: [...m.querySelectorAll("a")].map((a) => a.getAttribute("href") + "|" + a.textContent.trim()), text: m.textContent.replace(/\\s+/g, " ").trim() }; })()`);
  check("旧版的账号菜单：只有「回到工作台」一个链接（指向 /），没有「新版工作台 V2.0」那种标签", v1menu.links.length === 1 && v1menu.links[0] === "/|回到工作台" && !/V2\.0/.test(v1menu.text), v1menu);
  await evaluate(`openModule("/badge")`); await sleep(3500);
  const u7 = await here();
  check("旧版里打开板块：地址是 /console-v1#/badge（不会写回 /）", u7 === "/console-v1#/badge", u7);
  await fresh(base + u7, 5000);
  st = await evaluate(ST);
  check("带着 /console-v1#/badge 重新打开：还是旧版外壳，直接开出报废脱节", st.path === "/console-v1" && st.v1 && !st.v2 && st.active === "pane-badge", st);
  await shot("entry-v1-badge");
  await evaluate(`(() => { const m = document.getElementById("userMenu"); m.classList.add("open"); })()`); await sleep(400);
  const lb = await evaluate(`(() => { const a = document.querySelector("#userMenu a"); const r = a.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: a.textContent.trim() }; })()`);
  await mouseClick(lb.x, lb.y); await sleep(5000);
  st = await evaluate(ST);
  check("旧版账号菜单里点「" + lb.text + "」→ 新版工作台首页（/）", st.path === "/" && st.v2 && !st.v1 && st.active === "pane-home", st);

  check("全程没有多余的弹窗（alert）", dialogs.length === 0, dialogs);
  console.log(`ENTRY ${pass_n} passed, ${fail_n} failed`);
  if (fail_n) process.exitCode = 1;
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
