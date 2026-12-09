// 打开一个业务页面（直接打开，不在工作台里），收集 12 秒内的脚本报错。用来判断「某条报错是不是页面原来就有」。
// 退出码：0 = 都没报错；3 = 有页面报错（只列出来，不算检查失败）；1 = 脚本自己出错（比如登录失败）。
// 用法：node page-errors.js <browser.exe> <base> <user> <pass> <path> [<path> …]
const { spawn } = require("child_process");
const { closeBrowser } = require("./close-browser");
const fs = require("fs"), path = require("path"), os = require("os");
const [exe, base, user, pass, ...paths] = process.argv.slice(2);
// 这些检查会登录、点按钮、打开业务页面（报废页一打开就会写数据），只许对本地测试服务跑
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base || "")) {
  console.error("这些检查只能对本地测试服务跑（收到的是 " + base + "）。要跑：node ci/browser/run.js（自动起本地服务）");
  process.exit(2);
}
const port = 9700 + Math.floor(Math.random() * 200);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-perr-"));
const child = spawn(exe, ["--headless=new", "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
(async () => {
  let ver;
  for (let i = 0; i < 80; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); } }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const { res, rej } = pending.get(d.id); pending.delete(d.id); d.error ? rej(new Error(d.error.message)) : res(d.result); return; }
    if (d.method === "Runtime.exceptionThrown") { const x = d.params.exceptionDetails; errors.push(((x.exception && x.exception.description) || x.text || "").split("\n")[0].slice(0, 160) + " @ " + String(x.url || "").replace(base, "").slice(0, 40) + ":" + (x.lineNumber + 1)); }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++seq; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { targetId } = await send("Target.createTarget", { url: base + "/login" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId); await send("Runtime.enable", {}, sessionId);
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  for (let i = 0; i < 50 && (await evaluate(`location.pathname`).catch(() => "")) !== "/login"; i++) await sleep(200);   // 等标签页真到了登录页（停在空白页时相对地址解析不了）
  const loginStatus = await evaluate(`fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: ${JSON.stringify(user)}, password: ${JSON.stringify(pass)} }) }).then((r) => r.status)`);
  if (loginStatus !== 200) { console.error("管理员登录失败（状态码 " + loginStatus + "）：检查账号和密码，以及这个地址是不是本地测试服务"); process.exitCode = 1; return; }
  let bad = 0;   // 有脚本报错的页面数；这个模式只负责列出来，所以不算失败，但退出码用 3 告诉 run.js「有报错」
  for (const p of paths) {
    errors.length = 0;
    await send("Page.navigate", { url: base + p }, sessionId); await sleep(12000);
    if (errors.length) bad++;
    console.log(p + " → " + (errors.length ? "\n   " + errors.join("\n   ") : "没有报错"));
  }
  console.log("PAGERRO " + bad + " / " + paths.length + " 个页面有脚本报错");
  if (bad) process.exitCode = 3;
})().catch((e) => { console.error("FAIL", e && e.stack || e); process.exitCode = 1; }
).finally(() => { try { ws && ws.close(); } catch (e) {} closeBrowser(port, child).finally(() => setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }, 800)); });   // 先按进程号把浏览器连子进程结束掉（child.kill() 关不掉，见 close-browser.js），再删临时目录
