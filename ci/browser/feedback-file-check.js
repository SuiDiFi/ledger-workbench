// 真浏览器（无头 Edge + 临时配置目录）里复核「意见反馈的附件」：提意见、留言时除了截图还能带参考文件（Excel、CSV、Word、PDF、PPT、网页、文本、压缩包）。
// 真的从文件选框里选文件 → 看它变成带类型标签的小条、能去掉 → 提交后详情里是点一下就下载的链接 → 下载下来的和原来的文件一字不差；
// 太大的、类型不对的、内容和扩展名对不上的各自被挡；带文件的提交走能看到上传进度的那条路；在新版工作台里也能下载。只打本地测试服务。
// 用法：node feedback-file-check.js <browser.exe> <base> <管理员账号> <管理员密码> <录入员账号> <录入员密码> [截图输出目录]
// 服务要用 FEEDBACK_THROTTLE_MS=0 启动（ci/browser/run.js 就是这么起的），不然连着提交会被节流挡住。跑完会把测试意见删掉。
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto");
const [exe, base, adminUser, adminPass, editorUser, editorPass, outDir] = process.argv.slice(2);
// 这些检查会登录、点按钮、提交意见，只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js feedback（自动起本地服务）");
  process.exit(2);
}
if (outDir) fs.mkdirSync(outDir, { recursive: true });
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-fbfile-"));
const fileDir = fs.mkdtempSync(path.join(os.tmpdir(), "fbfiles-"));     // 现做的测试文件
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "fbdl-"));          // 浏览器把文件下载到这里
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nPass = 0, nFail = 0;
const check = (name, ok, detail) => { if (ok) nPass++; else nFail++; console.log((ok ? "ok   " : "FAIL ") + name + (ok || detail === undefined ? "" : " :: " + JSON.stringify(detail)).slice(0, 900)); };
const dialogs = [], chooser = [];   // chooser：浏览器弹出文件选框的记录（点投放区 / 按钮时记下是哪个选框）
let ws, send;

/* ---------- 现做几个测试文件 ----------
   xlsx / docx 存出来就是 zip 包：按格式拼一个不压缩的（里面只放最要紧的那个部件）；pdf、csv、png 都是各自格式的最小样子 */
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function zipStore(name, content) {
  const nb = Buffer.from(name), cb = Buffer.from(content), crc = crc32(cb), u16 = (b, v, o) => b.writeUInt16LE(v, o), u32 = (b, v, o) => b.writeUInt32LE(v, o);
  const lh = Buffer.alloc(30); u32(lh, 0x04034b50, 0); u16(lh, 20, 4); u32(lh, crc, 14); u32(lh, cb.length, 18); u32(lh, cb.length, 22); u16(lh, nb.length, 26);
  const ch = Buffer.alloc(46); u32(ch, 0x02014b50, 0); u16(ch, 20, 4); u16(ch, 20, 6); u32(ch, crc, 16); u32(ch, cb.length, 20); u32(ch, cb.length, 24); u16(ch, nb.length, 28);
  const eo = Buffer.alloc(22); u32(eo, 0x06054b50, 0); u16(eo, 1, 8); u16(eo, 1, 10); u32(eo, 46 + nb.length, 12); u32(eo, 30 + nb.length + cb.length, 16);
  return Buffer.concat([lh, nb, cb, ch, nb, eo]);
}
const F = {
  "班组统计表.xlsx": zipStore("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8"?><workbook><sheets><sheet name="回丝"/></sheets></workbook>'),
  "需求说明.docx": zipStore("word/document.xml", '<?xml version="1.0" encoding="UTF-8"?><document><body><p>做系统的时候照这张表的样子</p></body></document>'),
  "接口流程.pdf": Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
  "班组名单.csv": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("班组,姓名\n甲队,张三\n")]),
  "看板截图.png": Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"),
  "假表.xlsx": Buffer.from("这不是 zip 包，只是名字叫 xlsx"),
  "大文件.pdf": Buffer.concat([Buffer.from("%PDF-1.4\n"), crypto.randomBytes(11 * 1024 * 1024)]),
  "说明.txt": Buffer.from("纯文本，收的类型"),
  "样板文件包.zip": zipStore("说明.txt", "这个包里有一个文本文件"),
  "看板样板.html": Buffer.from("<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\"><title>看板样板</title></head><body><h1>回丝率看板样板</h1><p>照这个页面做</p></body></html>"),
  "汇报演示.pptx": zipStore("ppt/presentation.xml", '<?xml version="1.0"?><presentation/>'),
  "样板文件包.7z": Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), crypto.randomBytes(40)]),
  "样板文件包.rar": Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), crypto.randomBytes(40)]),
  "假包.zip": Buffer.from("这不是压缩包，只是名字叫 zip"),
  "程序.exe": Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
};
// 很长的文件名（服务端最多留 80 个字）：窄屏下不能把面板撑出横向滚动条
const LONG = "回丝率看板2026年12月按班组按机台按班次统计的报表样式参考终版领导改过请照这个做（1）（1）.xlsx";
F[LONG] = F["班组统计表.xlsx"];
for (const [name, buf] of Object.entries(F)) fs.writeFileSync(path.join(fileDir, name), buf);
const src = (name) => path.join(fileDir, name);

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
    if (d.method === "Page.fileChooserOpened") chooser.push({ sessionId: d.sessionId, backendNodeId: d.params.backendNodeId });
  };
  send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej, method }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  // 等页面真的到了这个地址再登录（刚开的标签页有一会儿还停在空白页上，那时相对地址解析不了；机器忙的时候固定等 0.5 秒不够）
  const settled = async (A, want) => { for (let i = 0; i < 40; i++) { if ((await A.ev(`location.pathname`).catch(() => "")) === want) return true; await sleep(250); } return false; };
  const loginIn = (A, u, p) => A.ev(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(u)}, password: ${JSON.stringify(p)} }) }).then((r) => r.status)`);
  const api = async (method, p, body) => {   // 管理员身份走接口（收尾时删测试意见用）
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", Cookie: adminCookie || "" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch (e) {} return { status: r.status, data };
  };
  const attach = async (url) => {
    const { targetId } = await send("Target.createTarget", { url });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId); await send("Runtime.enable", {}, sessionId); await send("DOM.enable", {}, sessionId);
    await send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId).catch(() => {});   // 文件选框交给这里来「选」：能确认点的是不是真的弹出了选框
    const ev = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
      return r.result.value;
    };
    // buttons = 1 表示左键按着移动（拖）
    const mouse = (type, x, y, buttons) => send("Input.dispatchMouseEvent", { type, x: Math.round(x), y: Math.round(y), button: type === "mouseMoved" ? (buttons ? "left" : "none") : "left", buttons: buttons || 0, clickCount: type === "mouseMoved" ? 0 : 1 }, sessionId);
    const click = async (x, y) => { await mouse("mouseMoved", x, y); await sleep(60); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y); };
    const box = (selectorExpr) => ev(`(() => { const el = ${selectorExpr}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; })()`);
    const clickEl = async (selectorExpr) => { await sleep(150); const b = await box(selectorExpr); if (!b || !b.w) return false; await click(b.x, b.y); return true; };
    const go = async (u, wait) => { await send("Page.navigate", { url: u }, sessionId); await sleep(wait); };
    const viewport = async (w, h) => { await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId); await sleep(600); };
    const setFiles = async (selector, paths) => {   // 等于用户在文件选框里选了这几个文件
      const { root } = await send("DOM.getDocument", { depth: 0 }, sessionId);
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector }, sessionId);
      await send("DOM.setFileInputFiles", { files: paths, nodeId }, sessionId);
      await sleep(450);
    };
    const pickVia = async (selectorExpr, paths, wantInput) => {   // 真实鼠标点这个元素 → 浏览器弹出文件选框 → 往选框里放这几个文件（等于用户在选框里选了它们）
      const before = chooser.length;
      const b = await box(selectorExpr);
      if (!b || !b.w) return { ok: false, why: "找不到要点的元素" };
      await click(b.x, b.y);
      for (let i = 0; i < 25 && chooser.length === before; i++) await sleep(100);
      const c = chooser.length > before ? chooser[chooser.length - 1] : null;
      if (!c) return { ok: false, why: "点了没有弹出文件选框" };
      await send("DOM.setFileInputFiles", { files: paths, backendNodeId: c.backendNodeId }, sessionId);
      await sleep(500);
      const node = await send("DOM.describeNode", { backendNodeId: c.backendNodeId }, sessionId).catch(() => null), at = (node && node.node && node.node.attributes) || [];
      const id = at.includes("id") ? at[at.indexOf("id") + 1] : "";   // 弹出来的是哪个选框（页面选完会把选框清空，所以不看它里面还剩几个文件）
      return { ok: id === wantInput, why: "弹出来的选框是 #" + id + "，应该是 #" + wantInput };
    };
    const shot = async (name) => { if (!outDir) return; const r = await send("Page.captureScreenshot", { format: "png" }, sessionId); fs.writeFileSync(path.join(outDir, name + ".png"), Buffer.from(r.data, "base64")); };
    const close = async () => { const t = await send("Target.getTargetInfo", {}, sessionId).catch(() => null); if (t) await send("Target.closeTarget", { targetId: t.targetInfo.targetId }).catch(() => {}); };
    return { sessionId, ev, mouse, click, box, clickEl, go, viewport, setFiles, pickVia, shot, close };
  };
  // 页面里的几样东西：提示条现在显示的字、面板里待发送的参考文件（标签、名字、大小）、面板开没开
  const TOAST = `(() => { const t = document.getElementById("toast"); return t && t.classList.contains("on") ? t.textContent : ""; })()`;
  const CHIPS = `Array.from(document.querySelectorAll("#sheet [data-docthumbs] .fb-file")).map((x) => ({ badge: x.querySelector(".fb-file-badge").textContent, name: x.querySelector(".fb-file-name").textContent, size: x.querySelector(".fb-file-size").textContent, ext: x.querySelector(".fb-file-badge").className.replace("fb-file-badge", "").trim() }))`;
  const LINKS = `Array.from(document.querySelectorAll(".fb-d-content a.fb-file")).map((a) => ({ name: a.querySelector(".fb-file-name").textContent, badge: a.querySelector(".fb-file-badge").textContent, size: a.querySelector(".fb-file-size").textContent, href: a.getAttribute("href"), download: a.hasAttribute("download"), inNote: Boolean(a.closest(".fb-ev")) }))`;
  const SHEET_OPEN = `!document.getElementById("sheet").hidden`;
  // 文字和它背后实际底色的对比度（半透明的底一层层往上叠着算；小字 4.5 才看得清）。渐变的花底算不出准数：把它每个色档各算一种可能，取最差的那个。
  // 起因：文件条第一版的底色用错了变量，浅色外观下成了深底配深字——元素都在、就是看不清，只查「在不在」的检查查不出来
  // cls 不传：量每个文件条上的文件名和大小；传了（如 "fb-file-badge"）：量那些元素本身的字和它背后的底色（半透明的底一层层往上叠着算）
  const CONTRAST = (sel, cls) => `(() => {
    const parse = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s || ""); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(parseFloat); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
    const mix = (t, u) => ({ r: t.r * t.a + u.r * (1 - t.a), g: t.g * t.a + u.g * (1 - t.a), b: t.b * t.a + u.b * (1 - t.a), a: 1 });
    const bgOf = (el) => {
      const layers = [];   // 从里往外记下每一层半透明的底；渐变的那层记它所有的色档
      for (let e = el; e; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.backgroundImage && cs.backgroundImage !== "none") { const tints = (cs.backgroundImage.match(/rgba?\\([^)]+\\)/g) || []).map(parse).filter((c) => c.a > 0); if (tints.length) layers.push(tints); }
        const c = parse(cs.backgroundColor);
        if (c && c.a > 0) { if (c.a === 1) { let bases = [c]; for (const cand of layers.reverse()) bases = bases.flatMap((b) => cand.map((t) => mix(t, b))); return bases; } layers.push([c]); }
      }
      return [];
    };
    const lum = (c) => { const f = (v) => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c.r) + .7152 * f(c.g) + .0722 * f(c.b); };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return Math.round(((Math.max(x, y) + .05) / (Math.min(x, y) + .05)) * 100) / 100; };
    const cls = ${JSON.stringify(cls || "")};
    return Array.from(document.querySelectorAll(${JSON.stringify(sel)})).map((chip) => (cls ? [cls] : ["fb-file-name", "fb-file-size"]).map((c) => {
      const t = chip.querySelector("." + c) || chip, bgs = bgOf(t);
      return { text: t.textContent, cls: t.className, ratio: bgs.length ? Math.round(Math.min(...bgs.map((b) => ratio(parse(getComputedStyle(t).color), b))) * 100) / 100 : 0 };
    }));
  })()`;
  const CHIP_SEL = "#sheet [data-docthumbs] .fb-file", LINK_SEL = ".fb-d-content a.fb-file";
  const readable = (rows) => rows.length > 0 && rows.every((r) => r.length === 2 && r.every((x) => x.ratio >= 4.5));   // ratio 0 = 底色没算出来，也算没过
  const worst = (rows) => Math.min(...rows.flat().map((x) => x.ratio));
  // 新配色标签的对比度：CONTRAST 传了 class 时，每个文件条对应一行一个对象；这里按标签的配色 class 归到 { zip/web/ppt/csv: 各文件条里最差的那个比值 }
  const badgeRatio = (rows) => { const m = {}; for (const r of rows.flat()) { const k = (String(r.cls || "").match(/\bis-[a-z]+/) || [""])[0].slice(3); if (!k) continue; if (m[k] === undefined || r.ratio < m[k]) m[k] = r.ratio; } return m; };
  const addBadge = (dest, rows) => { const m = badgeRatio(rows); for (const k of Object.keys(m)) dest[k] = dest[k] === undefined ? m[k] : Math.min(dest[k], m[k]); return dest; };
  let adminCookie = "";
  // 等下载目录里出现指定的文件（浏览器先写成 .crdownload，写完才改名）
  const waitDownload = async (name, ms) => {
    for (let i = 0; i < ms / 200; i++) {
      const names = fs.readdirSync(dlDir);
      if (names.includes(name) && !names.some((n) => /\.crdownload$/.test(n))) return fs.readFileSync(path.join(dlDir, name));
      await sleep(200);
    }
    return null;
  };
  const TITLE = "回丝率看板想按这张统计表的样子做（参考文件检查用）";
  const LIST_META = `(() => { const b = Array.from(document.querySelectorAll("#list .fb-item")).find((x) => x.textContent.indexOf(${JSON.stringify(TITLE.slice(0, 10))}) >= 0); return b ? b.querySelector(".fb-item-meta").textContent : ""; })()`;   // 列表里这条意见那一行的小字（附件数写在这儿）
  try {
    const lr = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: adminUser, password: adminPass }) });
    adminCookie = (lr.headers.getSetCookie ? lr.headers.getSetCookie() : [lr.headers.get("set-cookie")]).map((c) => c.split(";")[0]).join("; ");
    const A = await attach(base + "/login");
    await A.viewport(1440, 900);
    await settled(A, "/login");
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }, A.sessionId);
    check("录入员登录", (await loginIn(A, editorUser, editorPass)) === 200);
    await A.go(base + "/feedback", 3000);

    /* ---------- 提意见的面板 ---------- */
    check("打开意见页、点「提意见」", await A.clickEl(`document.getElementById("btnNew")`));
    await sleep(500);
    let sh = await A.ev(`(() => { const q = (s) => document.querySelector("#sheet " + s); return { open: ${SHEET_OPEN}, shot: q("[data-drop]") ? q("[data-drop]").textContent : "", doc: q("[data-dropdoc]") ? q("[data-dropdoc]").textContent : "",
      labels: Array.from(document.querySelectorAll("#sheet .fb-label")).map((x) => x.textContent).filter((t) => /截图|参考文件/.test(t)), accept: document.getElementById("docPick").getAttribute("accept") }; })()`);
    check("面板里截图、参考文件各有一个投放区，写明能传什么、最多几个、多大", sh.open && /Ctrl \+ V/.test(sh.shot) && /Excel、CSV、Word、PDF、PPT、网页、文本、压缩包/.test(sh.doc) && sh.labels.some((t) => /截图/.test(t) && /最多 6 张/.test(t)) && sh.labels.some((t) => /参考文件/.test(t) && /最多 3 个/.test(t) && /10 MB/.test(t)) && sh.accept === ".xlsx,.xls,.csv,.docx,.doc,.pdf,.pptx,.ppt,.html,.htm,.txt,.md,.json,.xml,.zip,.rar,.7z", sh);

    /* ---------- 选文件 ---------- */
    const picked = await A.pickVia(`document.querySelector("#sheet [data-dropdoc]")`, [src("班组统计表.xlsx"), src("接口流程.pdf"), src("班组名单.csv"), src("需求说明.docx")], "docPick");
    check("真实鼠标点「参考文件」投放区：弹出的是文件选框（参考文件那个），选的文件落了进去", picked.ok === true, picked);
    let chips = await A.ev(CHIPS), t1 = await A.ev(TOAST);
    check("从文件选框选 4 个：只加了前 3 个（上限），提示多出来的没有加", chips.length === 3 && /一次最多带 3 个参考文件/.test(t1), { chips, toast: t1 });
    check("每个文件一条：类型标签、文件名、大小", JSON.stringify(chips.map((c) => [c.badge, c.ext, c.name])) === JSON.stringify([["XLSX", "is-xls", "班组统计表.xlsx"], ["PDF", "is-pdf", "接口流程.pdf"], ["CSV", "is-csv", "班组名单.csv"]]) && /^[\d.]+ (B|KB|MB)$/.test(chips[0].size), chips);
    check("真实鼠标点「×」去掉中间那个", await A.clickEl(`document.querySelector("#sheet [data-docthumbs] .fb-file:nth-child(2) .fb-file-x")`));
    await sleep(250);
    chips = await A.ev(CHIPS);
    check("去掉后剩 2 个，顺序不变", chips.map((c) => c.name).join() === "班组统计表.xlsx,班组名单.csv", chips);
    await A.setFiles("#docPick", [src("程序.exe")]);
    t1 = await A.ev(TOAST); chips = await A.ev(CHIPS);
    check("选了不收的类型（.exe）：提示一句，没有加", /Excel、CSV、Word、PDF、PPT、网页、文本、压缩包/.test(t1) && chips.length === 2, { toast: t1, n: chips.length });
    await A.setFiles("#docPick", [src("大文件.pdf")]);
    t1 = await A.ev(TOAST); chips = await A.ev(CHIPS);
    check("选了超过 10 MB 的：提示超过 10 MB，没有加（还没开始传就挡下）", /大文件\.pdf」超过 10 MB/.test(t1) && chips.length === 2, { toast: t1, n: chips.length });
    const pickedImg = await A.pickVia(`document.querySelector("#sheet [data-drop]")`, [src("看板截图.png")], "filePick");
    const thumbs = await A.ev(`(() => ({ imgs: document.querySelectorAll("#sheet [data-thumbs] .fb-thumb img").length, docs: document.querySelectorAll("#sheet [data-docthumbs] .fb-file").length }))()`);
    check("真实鼠标点「截图」投放区（弹出的还是截图那个选框）选一张图：缩略图画在截图那个投放区下面，和参考文件各归各的", pickedImg.ok === true && thumbs.imgs === 1 && thumbs.docs === 2, { pickedImg, thumbs });
    await A.setFiles("#docPick", [src("需求说明.docx")]);
    chips = await A.ev(CHIPS);
    check("再选一个，补到 3 个", chips.length === 3 && chips[2].name === "需求说明.docx" && chips[2].badge === "DOCX", chips);
    await sleep(3500);   // 等提示条收掉再截图
    await A.shot("fbfile-sheet");
    let cr = await A.ev(CONTRAST(CHIP_SEL));
    check("浅色外观：面板里文件条上的文件名、大小和底色对比够，看得清（≥ 4.5）", readable(cr), { worst: cr.length ? worst(cr) : 0, rows: cr });

    /* ---------- 新收的类型（压缩包、网页、演示文稿、文本）：先清掉原来的 3 个参考文件，再选新的 ---------- */
    for (let k = 0; k < 3; k++) { await A.clickEl(`document.querySelector("#sheet [data-docthumbs] .fb-file:nth-child(1) .fb-file-x")`); await sleep(250); }
    chips = await A.ev(CHIPS);
    check("清掉原来的 3 个参考文件（真实鼠标点 ×），截图还在", chips.length === 0 && (await A.ev(`document.querySelectorAll("#sheet [data-thumbs] .fb-thumb img").length`)) === 1, chips);
    const pickedNew = await A.pickVia(`document.querySelector("#sheet [data-dropdoc]")`, [src("样板文件包.zip"), src("看板样板.html"), src("汇报演示.pptx")], "docPick");
    check("真实鼠标点投放区，选 样板文件包.zip、看板样板.html、汇报演示.pptx：弹出的是参考文件的选框，3 个都落了进去", pickedNew.ok === true, pickedNew);
    for (let i = 0; i < 20 && (await A.ev(CHIPS)).length < 3; i++) await sleep(150);
    chips = await A.ev(CHIPS);
    check("新类型的三个小条：标签和配色依次 ZIP / is-zip、HTML / is-web、PPTX / is-ppt，文件名对，大小是 B 或 KB", JSON.stringify(chips.map((c) => [c.badge, c.ext, c.name])) === JSON.stringify([["ZIP", "is-zip", "样板文件包.zip"], ["HTML", "is-web", "看板样板.html"], ["PPTX", "is-ppt", "汇报演示.pptx"]]) && chips.every((c) => /^[\d.]+ (B|KB)$/.test(c.size)), chips);
    const lightBadge = {}, darkBadge = {};
    addBadge(lightBadge, await A.ev(CONTRAST(CHIP_SEL, "fb-file-badge")));
    await A.ev(`V2_APPEARANCE.set({ theme: "dark" })`).catch(() => {});
    await sleep(700);
    addBadge(darkBadge, await A.ev(CONTRAST(CHIP_SEL, "fb-file-badge")));
    await A.ev(`V2_APPEARANCE.set({ theme: "light" })`).catch(() => {});
    await sleep(700);
    await A.shot("fbfile-sheet");
    await A.setFiles("#docPick", [src("样板文件包.7z"), src("样板文件包.rar")]);
    t1 = await A.ev(TOAST); chips = await A.ev(CHIPS);
    check("已经 3 个时再选 7z、rar：受「一次最多 3 个」限制，后选的没有加，提示一句", /一次最多带 3 个参考文件/.test(t1) && chips.length === 3 && chips.every((c) => !/\.(7z|rar)$/i.test(c.name)), { toast: t1, chips });
    check("真实鼠标点「×」去掉 PPTX 那条", await A.clickEl(`document.querySelector("#sheet [data-docthumbs] .fb-file:nth-child(3) .fb-file-x")`));
    for (let i = 0; i < 20 && (await A.ev(CHIPS)).length > 2; i++) await sleep(150);
    await A.setFiles("#docPick", [src("说明.txt")]);
    for (let i = 0; i < 20 && (await A.ev(CHIPS)).length < 3; i++) await sleep(150);
    chips = await A.ev(CHIPS);
    check("再选 说明.txt（现在收的类型）：能加进来，标签 TXT、配色 is-csv", chips.length === 3 && JSON.stringify(chips.map((c) => [c.badge, c.ext, c.name])) === JSON.stringify([["ZIP", "is-zip", "样板文件包.zip"], ["HTML", "is-web", "看板样板.html"], ["TXT", "is-csv", "说明.txt"]]), chips);
    addBadge(lightBadge, await A.ev(CONTRAST(CHIP_SEL, "fb-file-badge")));
    await A.ev(`V2_APPEARANCE.set({ theme: "dark" })`).catch(() => {});
    await sleep(700);
    addBadge(darkBadge, await A.ev(CONTRAST(CHIP_SEL, "fb-file-badge")));
    await A.ev(`V2_APPEARANCE.set({ theme: "light" })`).catch(() => {});
    await sleep(700);
    const needBadges = ["zip", "web", "ppt", "csv"];
    check("浅色外观：新配色的类型标签（ZIP / HTML / PPTX / TXT）字和标签底色对比够，看得清（≥ 4.5）", needBadges.every((k) => lightBadge[k] >= 4.5), lightBadge);
    check("深色外观：新配色的类型标签（ZIP / HTML / PPTX / TXT）字和标签底色对比够，看得清（≥ 4.5）", needBadges.every((k) => darkBadge[k] >= 4.5), darkBadge);

    /* ---------- 提交 ---------- */
    await A.ev(`(() => {
      document.getElementById("fbTitle").value = ${JSON.stringify(TITLE)};
      document.getElementById("fbBody").value = "做系统的时候要照着这几个文件做，表头、口径都以文件为准。";
      // 记一下这次提交是怎么发出去的：带参考文件时应该走 XMLHttpRequest（能看到上传进度），而不是 fetch
      window.__net = { xhr: [], fetch: [] };
      const open = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (m, u) { const rec = { m, u: String(u), prog: false }; window.__net.xhr.push(rec);
        const add = this.upload.addEventListener.bind(this.upload);
        this.upload.addEventListener = function (t, fn, o) { if (t === "progress") rec.prog = true; return add(t, fn, o); };
        return open.apply(this, arguments); };
      const f = window.fetch;
      window.fetch = function (u, opt) { window.__net.fetch.push({ u: String(u), m: (opt && opt.method) || "GET" }); return f.apply(this, arguments); };
    })()`);
    const btnBox = await A.box(`document.querySelector("#sheet [data-save]")`);
    await A.click(btnBox.x, btnBox.y);
    for (let i = 0; i < 40 && (await A.ev(SHEET_OPEN)); i++) await sleep(150);
    await sleep(600);
    const net = await A.ev(`window.__net`);
    const detail = await A.ev(`(() => ({ title: (document.querySelector(".fb-d-title") || {}).textContent || "", imgs: document.querySelectorAll(".fb-d-content .fb-imgs img").length, links: ${LINKS} }))()`);
    check("点「提交」：面板关掉，进了这条意见的详情", !(await A.ev(SHEET_OPEN)) && detail.title === TITLE, detail.title);
    check("带参考文件的提交走 XMLHttpRequest、挂着上传进度监听（fetch 拿不到进度）", net.xhr.some((r) => r.m === "POST" && r.u === "/api/feedback" && r.prog) && !net.fetch.some((r) => r.u === "/api/feedback" && r.m === "POST"), net);
    check("详情里：一行截图缩略图 + 3 个参考文件链接（点了下载），类型标签、文件名、大小都对", detail.imgs === 1 && detail.links.length === 3 &&
      JSON.stringify(detail.links.map((l) => [l.badge, l.name, l.download])) === JSON.stringify([["ZIP", "样板文件包.zip", true], ["HTML", "看板样板.html", true], ["TXT", "说明.txt", true]]) &&
      detail.links.every((l) => /^\/api\/feedback\/atts\/\d+\?p=full$/.test(l.href) && !l.inNote), detail);
    const list = await A.ev(`fetch("/api/feedback").then((r) => r.json())`);
    const item = (list.items || []).find((x) => x.title === TITLE) || null;
    check("服务端：这条意见带着 4 个附件（1 张图 + 3 个文件），类型按扩展名认", Boolean(item) && item.nAtts === 4 && item.nImgs === 1, item && { id: item.id, nAtts: item.nAtts, nImgs: item.nImgs });
    check("列表里这条意见的小字：截图和参考文件分开写（不再是「4 张截图」）", (await A.ev(LIST_META)).includes("1 张截图 · 3 个参考文件"), await A.ev(LIST_META));
    cr = await A.ev(CONTRAST(LINK_SEL));
    check("浅色外观：详情里文件链接上的文件名、大小和底色对比够，看得清（≥ 4.5）", readable(cr) && cr.length === 3, { worst: cr.length ? worst(cr) : 0, rows: cr });
    const ID = item ? item.id : 0;
    await A.shot("fbfile-detail");

    /* ---------- 「修改内容」的面板：只改文字，不给加附件（服务端那张接口不收附件，选了也不会存） ---------- */
    check("点「修改内容」", await A.clickEl(`document.querySelector('.fb-d-actions [data-act="edit"]')`));
    await sleep(600);
    const ed = await A.ev(`(() => ({ open: ${SHEET_OPEN}, title: (document.querySelector("#sheet .fb-sheet-title") || {}).textContent || "", drops: document.querySelectorAll("#sheet [data-drop], #sheet [data-dropdoc]").length, hint: (document.querySelector("#sheet .fb-edit-atts") || {}).textContent || "", val: (document.getElementById("fbTitle") || {}).value || "" }))()`);
    check("「修改内容」的面板里没有截图、参考文件的投放区（只改文字，选了也不会存），有一句提示说去留言里补；原来的文字都在", ed.open && ed.title === "修改内容" && ed.drops === 0 && /留言里可以带/.test(ed.hint) && ed.val === TITLE, ed);
    await A.shot("fbfile-edit");
    await A.ev(`document.querySelector("#sheet [data-x]").click()`); await sleep(400);

    /* ---------- 下载 ---------- */
    fs.readdirSync(dlDir).forEach((n) => fs.unlinkSync(path.join(dlDir, n)));
    check("真实鼠标点详情里的 样板文件包.zip 链接", await A.clickEl(`Array.from(document.querySelectorAll(".fb-d-content a.fb-file")).find((a) => a.querySelector(".fb-file-name").textContent === "样板文件包.zip")`));
    const got = await waitDownload("样板文件包.zip", 8000);
    check("浏览器把它当附件下载了：文件名就是 样板文件包.zip，内容和原来一字不差；页面没有跳走", got && got.equals(F["样板文件包.zip"]) && (await A.ev(`location.pathname + location.search`)) === "/feedback", { got: got && got.length, want: F["样板文件包.zip"].length, files: fs.readdirSync(dlDir) });

    /* ---------- 留言里带参考文件 ---------- */
    const pickedNote = await A.pickVia(`document.getElementById("compDoc")`, [src("接口流程.pdf")], "docPick");
    check("留言框上点「添加参考文件」按钮：弹出的是文件选框（参考文件那个），选的文件落了进去", pickedNote.ok === true, pickedNote);
    await A.ev(`(() => { const ta = document.getElementById("compText"); ta.value = "接口流程也放这儿，照第 3 步做。"; ta.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const compChip = await A.ev(`Array.from(document.querySelectorAll(".fb-comp .fb-thumbs .fb-file")).map((x) => x.querySelector(".fb-file-name").textContent)`);
    check("留言框里选一个 PDF：待发送的小条画在输入框上面", compChip.join() === "接口流程.pdf", compChip);
    check("点「发送」", await A.clickEl(`document.getElementById("compSend")`));
    await sleep(1500);
    let noteLinks = await A.ev(LINKS);
    check("发送后：这个文件跟在那条留言下面（点开就是下载）", noteLinks.filter((l) => l.inNote).length === 1 && noteLinks.find((l) => l.inNote).name === "接口流程.pdf" && noteLinks.length === 4, noteLinks);
    await A.shot("fbfile-note");
    const pickedNote2 = await A.pickVia(`document.getElementById("compDoc")`, [src("样板文件包.7z")], "docPick");
    check("留言框上点「添加参考文件」按钮：弹出的是文件选框（参考文件那个），选的 7z 落了进去", pickedNote2.ok === true, pickedNote2);
    await A.ev(`(() => { const ta = document.getElementById("compText"); ta.value = "压缩包也放这儿，里面是说明。"; ta.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const compChip2 = await A.ev(`Array.from(document.querySelectorAll(".fb-comp .fb-thumbs .fb-file")).map((x) => [x.querySelector(".fb-file-badge").textContent, x.querySelector(".fb-file-badge").className, x.querySelector(".fb-file-name").textContent])`);
    check("留言框里选一个 7z：待发送的小条画在输入框上面，标签 7Z、配色 is-zip", JSON.stringify(compChip2) === JSON.stringify([["7Z", "fb-file-badge is-zip", "样板文件包.7z"]]), compChip2);
    check("点「发送」（带 7z 的留言）", await A.clickEl(`document.getElementById("compSend")`));
    await sleep(1500);
    noteLinks = await A.ev(LINKS);
    check("发送后：这个 7z 也跟在那条留言下面（点开就是下载），详情里共 5 个文件链接", noteLinks.filter((l) => l.inNote).length === 2 && noteLinks.filter((l) => l.inNote).some((l) => l.name === "样板文件包.7z" && l.badge === "7Z") && noteLinks.length === 5, noteLinks);
    await A.shot("fbfile-note2");

    /* ---------- 内容和扩展名对不上的：服务端挡下，面板还开着 ---------- */
    await A.clickEl(`document.getElementById("btnNew")`); await sleep(500);
    await A.setFiles("#docPick", [src("假表.xlsx")]);
    await A.ev(`(() => { document.getElementById("fbTitle").value = "这条不该提交成功（假表）"; })()`);
    await A.clickEl(`document.querySelector("#sheet [data-save]")`); await sleep(900);
    const t2 = await A.ev(TOAST), open2 = await A.ev(SHEET_OPEN);
    const bad = await A.ev(`fetch("/api/feedback").then((r) => r.json()).then((d) => (d.items || []).some((x) => x.title === "这条不该提交成功（假表）"))`);
    check("选了「名字叫 xlsx、内容不是 Excel」的文件：提示内容和扩展名对不上，面板还开着、没有提交", /假表\.xlsx」的内容不是 Excel 文件/.test(t2) && open2 && bad === false, { toast: t2, open: open2, submitted: bad });
    await A.ev(`document.querySelector("#sheet [data-x]").click()`); await sleep(400);
    await A.clickEl(`document.getElementById("btnNew")`); await sleep(500);
    await A.setFiles("#docPick", [src("假包.zip")]);
    await A.ev(`(() => { document.getElementById("fbTitle").value = "这条不该提交成功（假包）"; })()`);
    await A.clickEl(`document.querySelector("#sheet [data-save]")`); await sleep(900);
    const t3 = await A.ev(TOAST), open3 = await A.ev(SHEET_OPEN);
    const badZip = await A.ev(`fetch("/api/feedback").then((r) => r.json()).then((d) => (d.items || []).some((x) => x.title === "这条不该提交成功（假包）"))`);
    check("选了「名字叫 zip、内容不是压缩包」的文件：提示假包.zip 和 压缩包，面板还开着、没有提交", /假包\.zip/.test(t3) && /压缩包/.test(t3) && open3 && badZip === false, { toast: t3, open: open3, submitted: badZip });
    await A.ev(`document.querySelector("#sheet [data-x]").click()`); await sleep(400);

    /* ---------- 窄屏 ---------- */
    await A.viewport(390, 800);
    await sleep(500);
    const narrow = await A.ev(`(() => ({ links: ${LINKS}.length, over: document.documentElement.scrollWidth > innerWidth, shown: Array.from(document.querySelectorAll(".fb-d-content a.fb-file")).filter((a) => a.getBoundingClientRect().width > 0).length }))()`);
    check("390 宽：详情里的参考文件链接都在、没有横向溢出", narrow.links === 5 && narrow.over === false && narrow.shown === 5, narrow);
    await A.shot("fbfile-390");
    check("390 宽：点「返回列表」", await A.clickEl(`document.querySelector(".fb-d-back")`));   // 窄屏看详情时「提意见」是收起的，先回列表
    await sleep(400);
    check("390 宽：点「提意见」", await A.clickEl(`document.getElementById("btnNew")`));
    await sleep(500);
    await A.setFiles("#docPick", [src(LONG)]);
    const lng = await A.ev(`(() => { const body = document.querySelector("#sheet .fb-sheet-body"), chip = document.querySelector("#sheet [data-docthumbs] .fb-file"), nm = chip && chip.querySelector(".fb-file-name");
      return { n: document.querySelectorAll("#sheet [data-docthumbs] .fb-file").length, overX: document.documentElement.scrollWidth > innerWidth, bodyOver: body.scrollWidth - body.clientWidth, chipW: chip && Math.round(chip.getBoundingClientRect().width),
        boxW: Math.round(document.querySelector("#sheet [data-docthumbs]").getBoundingClientRect().width), clipped: nm ? nm.scrollWidth > nm.clientWidth : null, title: nm && nm.title, shown: nm && nm.textContent }; })()`);
    check("390 宽：文件名很长（40 多个字）的文件条不撑出横向滚动条，名字省略显示、鼠标停上去能看全名", lng.n === 1 && !lng.overX && lng.bodyOver <= 1 && lng.chipW <= lng.boxW + 1 && lng.clipped === true && lng.title === LONG, lng);
    await A.shot("fbfile-390-sheet");
    await A.ev(`document.querySelector("#sheet [data-x]").click()`); await sleep(400);
    check("390 宽：从列表重新点开这条意见（后面的深色外观检查要用详情）", await A.clickEl(`Array.from(document.querySelectorAll("#list .fb-item")).find((x) => x.textContent.indexOf(${JSON.stringify(TITLE.slice(0, 10))}) >= 0)`));
    await sleep(700);
    await A.viewport(1440, 900);
    await A.ev(`V2_APPEARANCE.set({ theme: "dark" })`).catch(() => {});
    await sleep(700);
    await A.shot("fbfile-dark");
    cr = await A.ev(CONTRAST(LINK_SEL));
    check("深色外观：详情里文件链接上的字和底色对比够，看得清（≥ 4.5）", readable(cr) && cr.length === 5, { worst: cr.length ? worst(cr) : 0, rows: cr });
    await A.ev(`V2_APPEARANCE.set({ theme: "light" })`).catch(() => {});
    await A.close();

    /* ---------- 在新版工作台里（页面嵌在内嵌框里）：照样能下载，内嵌框不跳走 ---------- */
    const B = await attach(base + "/login");
    await B.viewport(1440, 900);
    await settled(B, "/login");
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir }, B.sessionId);
    check("新版：录入员登录", (await loginIn(B, editorUser, editorPass)) === 200);
    await B.go(base + "/", 5500);
    fs.readdirSync(dlDir).forEach((n) => fs.unlinkSync(path.join(dlDir, n)));
    check("新版：真实鼠标点左侧栏「意见反馈」", await B.clickEl(`document.querySelector('#railNav .nav-item[data-nav="feedback"]')`));
    await sleep(5500);
    // 内嵌页面里的元素：坐标要换算到外层页面上
    const inPane = async (expr) => B.ev(`(() => { const f = document.querySelector("#pane-feedback iframe"), d = f.contentDocument; const el = ${expr}; if (!el) return null; const fr = f.getBoundingClientRect(), r = el.getBoundingClientRect(); return { x: fr.left + r.left + r.width / 2, y: fr.top + r.top + r.height / 2, w: r.width }; })()`);
    const rowB = await inPane(`Array.from(d.querySelectorAll("#list .fb-item")).find((x) => x.textContent.indexOf(${JSON.stringify(TITLE.slice(0, 10))}) >= 0)`);
    check("新版：列表里有这条意见，真实鼠标点开它", Boolean(rowB) && rowB.w > 0 && (await B.click(rowB.x, rowB.y), await sleep(1200), true));
    const paneBefore = await B.ev(`document.querySelector("#pane-feedback iframe").contentWindow.location.href`);
    const linkB = await inPane(`Array.from(d.querySelectorAll(".fb-d-content a.fb-file")).find((a) => a.textContent.indexOf("样板文件包.zip") >= 0)`);
    check("新版：详情里有参考文件链接，真实鼠标点它", Boolean(linkB) && linkB.w > 0 && (await B.click(linkB.x, linkB.y), true));
    const got2 = await waitDownload("样板文件包.zip", 8000);
    const paneAfter = await B.ev(`document.querySelector("#pane-feedback iframe").contentWindow.location.href`);
    check("新版：下载下来的文件一字不差；内嵌页面没有跳走（还在意见页里）", got2 && got2.equals(F["样板文件包.zip"]) && paneBefore === paneAfter, { got: got2 && got2.length, same: paneBefore === paneAfter });
    await B.close();
  } catch (e) {
    check("检查脚本自己跑完了（没有中途出错）", false, String(e && e.message || e).slice(0, 300));
  } finally {
    try {
      const l = await api("GET", "/api/feedback");
      for (const it of (l.data && l.data.items) || []) await api("DELETE", "/api/feedback/" + it.id);
    } catch (e) {}
    await closeBrowser(port, child);   // 按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js）
    await sleep(600);   // 等浏览器把手里的文件放开，再删临时目录
    for (const d of [profile, fileDir, dlDir]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) {} }
  }
  check("全程没有多余的弹窗", dialogs.length === 0, dialogs);
  console.log("意见反馈附件检查：" + nPass + " 项通过，" + nFail + " 项没通过");
  process.exit(nFail ? 1 : 0);
})().catch(async (e) => { console.error("FAIL", (e && e.stack) || e); try { await closeBrowser(port, child); } catch (x) {} process.exit(1); });
