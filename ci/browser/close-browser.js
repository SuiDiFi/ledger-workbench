// 浏览器检查脚本收尾用的一件小事（ci/browser 里各套检查共用这一份）：
//   closeBrowser(port, child)：把这一轮起的无头浏览器连子进程一起结束，返回浏览器的进程号（没问到返回 0）。
//     spawn 拿到的是 Edge 的启动器：它把真正的浏览器拉起来以后自己就退出了（child.exitCode === 0），所以 child.kill() 关不掉任何东西——
//     2026-12-09 这台机器上就是这样积了 133 个带十几个子进程的无头浏览器；协议层的 Browser.close 在这台机器上也没关掉。
//     做法：另开一条到浏览器调试端口的连接，问 SystemInfo.getProcessInfo 要浏览器自己的进程号，再按进程号连子进程一起结束。
//   开标签页后别固定等 0.5 秒就登录（机器忙的时候页面还停在空白页，相对地址解析不了）：各脚本用自己那条页面连接看真实的地址，
//     写法见 feedback-file-check.js 的 settled。
const { spawnSync } = require("child_process");

async function closeBrowser(port, child) {
  let pid = 0;
  try {
    const ver = await (await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(4000) })).json();
    pid = await new Promise((resolve) => {
      const ws = new WebSocket(ver.webSocketDebuggerUrl);
      const done = (v) => { try { ws.close(); } catch (e) {} resolve(v); };
      const timer = setTimeout(() => done(0), 4000);   // 连不上、或者问了不答：就当没问到
      ws.onerror = () => { clearTimeout(timer); done(0); };
      ws.onmessage = (m) => {
        let d = null;
        try { d = JSON.parse(m.data); } catch (e) { return; }
        if (d.id !== 1) return;
        clearTimeout(timer);
        const b = ((d.result || {}).processInfo || []).find((p) => p.type === "browser");
        done(b ? Number(b.id) : 0);
      };
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "SystemInfo.getProcessInfo" }));
    });
  } catch (e) { pid = 0; }
  if (pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(pid, "SIGKILL"); } catch (e) {} }
    return pid;
  }
  try { child && child.kill(); } catch (e) {}   // 没问到进程号（浏览器已经不在了，或者还没起来）：退回老办法，至少不比原来差
  return 0;
}

module.exports = { closeBrowser };
