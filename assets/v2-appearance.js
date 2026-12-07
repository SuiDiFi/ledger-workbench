/* ============================================================
   V2.0 外观设置（新版外观共用）
   ------------------------------------------------------------
   浅色 / 深色 / 跟随系统、表格密度。只存在本机浏览器里（localStorage），不随账号同步、不写云端。
   每个页面的 <head> 里有一小段内联脚本，先于首屏把结果写到 <html data-theme data-density> 上（不然会先闪一下浅色）；
   这里是完整的一套：读取、解析、应用、修改，以及「别处改了外观，这边跟着变」。

   同步方式：
   - 工作台外壳（/console-v2）的账号菜单是主要的修改入口；改了以后：
       · 本页面：派发 ledger:appearance 事件；
       · 直接嵌在里面的子页（同源内嵌框）：收到 ledger:appearance 消息；
       · 同一浏览器里其它标签页、更深一层的内嵌框：靠 storage 事件（浏览器只在别的文档改了同一个键时派发）。
   - 管理后台独立打开时（演示模式）自己的外观面板改了，也写同一个键，其它地方同样跟着变。
   ============================================================ */
(function () {
  const KEY = "ledger.v2.appearance";
  const OLD_KEY = "ledger.adminV2.appearance";   // 管理后台原来的键：新键还没有时把原来的选择带过来
  const THEMES = ["light", "dark", "auto"];
  const DENSITIES = ["comfy", "regular", "compact"];
  const THEME_NAMES = { light: "浅色", dark: "深色", auto: "跟随系统" };
  const DENSITY_NAMES = { comfy: "宽松", regular: "标准", compact: "紧凑" };
  const DARK = window.matchMedia("(prefers-color-scheme: dark)");
  const EVENT = "ledger:appearance";

  /* 读出本机存的外观设置（对象原样返回，不做补全） */
  function read() {
    let raw = null;
    try {
      raw = localStorage.getItem(KEY);
      if (!raw && localStorage.getItem(OLD_KEY)) { raw = localStorage.getItem(OLD_KEY); localStorage.setItem(KEY, raw); }
    } catch (e) { /* 存储不可用时按默认处理 */ }
    let a = {};
    try { a = JSON.parse(raw || "null") || {}; } catch (e) { a = {}; }
    return a && typeof a === "object" ? a : {};
  }
  /* 实际生效的外观：没存过或存的不认识 = 浅色；跟随系统时看系统当前是不是深色 */
  function resolvedTheme(a = read()) {
    const t = THEMES.includes(a.theme) ? a.theme : "light";
    return t === "auto" ? (DARK.matches ? "dark" : "light") : t;
  }
  function density(a = read()) { return DENSITIES.includes(a.density) ? a.density : "regular"; }
  /* 写到 <html> 上，样式里的深浅两套取值按 data-theme 切换 */
  function apply(root = document.documentElement) {
    root.dataset.theme = resolvedTheme();
    root.dataset.density = density();
  }
  function notify() { window.dispatchEvent(new CustomEvent(EVENT)); }
  /* 修改外观：patch 里写要改的项（theme / density，管理后台另加 railCollapsed / bizOpen），其余保留 */
  function set(patch) {
    const next = Object.assign(read(), patch || {});
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch (e) { /* 忽略 */ }
    apply();
    notify();
    document.querySelectorAll("iframe").forEach((f) => { try { f.contentWindow.postMessage({ type: EVENT }, location.origin); } catch (e) {} });
    return next;
  }

  /* 别处改了外观：跟着变 */
  window.addEventListener("storage", (e) => { if (e.key === KEY) { apply(); notify(); } });
  window.addEventListener("message", (e) => {
    if (e.origin === location.origin && e.data && e.data.type === EVENT) { apply(); notify(); }
  });
  DARK.addEventListener("change", () => { if (read().theme === "auto") { apply(); notify(); } });

  window.V2_APPEARANCE = { KEY, THEMES, DENSITIES, THEME_NAMES, DENSITY_NAMES, read, resolvedTheme, density, apply, set };
})();
