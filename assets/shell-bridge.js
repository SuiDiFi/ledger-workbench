(function () {
  if (window.__LEDGER_SHELL_BRIDGE__) return;
  window.__LEDGER_SHELL_BRIDGE__ = true;

  const IN_SHELL = (function () {
    try { return window.self !== window.top && window.top.location.origin === window.location.origin; }
    catch (e) { return false; }
  })();
  // 父窗口是否就是统一操控台：以操控台根节点上的标记为准（同源可同步读取、无闪烁）。
  // 不能只用“父窗口 === 顶层窗口”判断——业务页被别的业务页内嵌时（如报废页内再嵌产量页），其父窗口也可能就是顶层。
  const IN_CONSOLE = (function () {
    try {
      return window.self !== window.top && window.parent.document.documentElement.hasAttribute("data-ledger-shell");
    } catch (e) { return false; }
  })();

  // 带自身导航的页面（侧栏 / 切换条）：在旧版操控台（有「二级视图条」）里由外壳的视图条承接其导航，并隐藏页面自己的导航，
  // 避免“控制台里还有一个控制台”的套娃观感；独立打开时页面导航照旧。
  // nav = 导航容器选择器（默认 #nav）；items = 导航按钮；label = 按钮内文字的选择器（缺省取按钮文字）；hide = 在操控台内要隐藏的元素。
  const SUBNAV_PAGES = {
    // 2026-12-14 起报废 / 产量两页去掉页内左侧栏，换成页头 + 顶部视图条（#nav）：旧操控台里照样由视图条接管（隐藏 #nav），
    // 新版工作台里页面自己的视图条照常显示和使用（data-ledger-page-nav，不隐藏）。
    "/badge": { items: "#nav button[data-v]", label: ".tx", hide: "#nav" },
    "/prod": { items: "#nav button[data-v]", label: null, hide: "#nav" },
    // 2026-12-18 起二合一页的切换条换成「页头 #comboBar + 视图条 #nav」（与产量 / 报废同版式）：旧操控台里两条都由视图条接管
    "/kaoqin-gangxiao": { items: "#nav button[data-v]", label: ".tx", hide: "#comboBar, #nav" },
    "/kaoqin-warn-kpi": { items: "#nav button[data-v]", label: null, hide: "#tabsBar" },
    "/admin": { nav: "#adminNav", items: "#adminNav button[data-v]", label: ".nl", hide: "#adminNav" }
  };
  // 本页在上面表里的配置（切视图时要点它的导航按钮，两种外壳都用得到）
  const SUBCONF = IN_CONSOLE ? SUBNAV_PAGES[window.location.pathname] : null;
  // 页面自己的导航由谁显示：旧版操控台有「二级视图条」，由它接管并隐藏页面自己的导航；外壳根节点带 data-ledger-page-nav 的
  // （新版工作台，没有视图条）不隐藏，页面自己的侧栏 / 页签条 / 切换条照常显示和使用。两种外壳都响应 ledger:subnav-set
  // （见下面第 6 步），所以从首页工作流、旧地址进去仍能直接落到指定的视图。
  const STRIP_TAKES_NAV = (function () {
    try { return !window.parent.document.documentElement.hasAttribute("data-ledger-page-nav"); }
    catch (e) { return true; }
  })();
  const subnav = STRIP_TAKES_NAV ? SUBCONF : null;   // 需要上报给外壳视图条、并隐藏自身导航的页面
  let subnavRaf = 0;
  let subnavSig = "";

  // 读取页面自身导航（分组 + 视图 + 当前项），有变化才上报给操控台
  function reportSubnav() {
    subnavRaf = 0;
    const nav = subnav && document.querySelector(subnav.nav || "#nav");
    if (!nav) return;
    const groups = [];
    let cur = null;
    Array.prototype.forEach.call(nav.children, function (node) {
      const isTitle = node.tagName === "DIV" && node.classList.contains("g");
      if (isTitle) { cur = { title: node.textContent.trim().replace(/\s+/g, ""), items: [] }; groups.push(cur); return; }
      if (node.tagName !== "BUTTON" || !node.hasAttribute("data-v")) return;
      if (!cur) { cur = { title: "", items: [] }; groups.push(cur); }
      let label = node.textContent.trim();
      if (subnav.label) {
        const lab = node.querySelector(subnav.label);
        if (lab) label = lab.textContent.trim();
      } else {
        const clone = node.cloneNode(true);
        Array.prototype.forEach.call(clone.querySelectorAll(".ic"), function (x) { x.remove(); });
        label = clone.textContent.trim();
      }
      cur.items.push({ v: node.getAttribute("data-v"), label: label, on: node.classList.contains("on") });
    });
    const sig = JSON.stringify(groups);
    if (sig === subnavSig) return;
    subnavSig = sig;
    let current = "";
    groups.forEach(function (g) { g.items.forEach(function (it) { if (it.on && !current) current = it.v; }); });
    try {
      window.parent.postMessage({
        type: "ledger:subnav",
        path: window.location.pathname,
        groups: groups.map(function (g) {
          return { title: g.title, items: g.items.map(function (it) { return { v: it.v, label: it.label }; }) };
        }),
        current: current
      }, window.location.origin);
    } catch (e) {}
  }
  function scheduleSubnav() { if (!subnavRaf) subnavRaf = requestAnimationFrame(reportSubnav); }

  // /prod 为独立「产量统计」板块；/prodembed 保留用于兼容旧链接与 ?embed=1 内嵌
  const KNOWN_ROUTES = new Set([
    "/", "/panel", "/weigh", "/wms", "/prod", "/prodembed", "/badge", "/gangxiao",
    "/huisi", "/glm", "/kaoqin", "/kaoqin-warn", "/kpi", "/huisi-fhj", "/admin",
    "/kaoqin-gangxiao", "/kaoqin-warn-kpi", "/feedback"
  ]);

  function showNotice(msg, isErr) {
    let el = document.getElementById("__ledger_bridge_toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "__ledger_bridge_toast";
      el.style.cssText = [
        "position:fixed;right:20px;bottom:22px;z-index:2147483647",
        "padding:10px 16px;border-radius:9px;font-size:13px;font-weight:500",
        "font-family:'Microsoft YaHei','PingFang SC',system-ui,sans-serif",
        "box-shadow:0 8px 24px rgba(15,23,42,.24);transition:opacity .25s",
        "pointer-events:none;opacity:0;max-width:380px;line-height:1.5"
      ].join(";");
      document.body.appendChild(el);
    }
    el.style.background = isErr ? "#b91c1c" : "#0f172a";
    el.style.color = "#fff";
    el.textContent = msg;
    el.style.opacity = "1";
    clearTimeout(el.__t);
    el.__t = setTimeout(function () { el.style.opacity = "0"; }, 2800);
  }

  // 统一拦截 fetch 的 401（会话过期）与 403（只读账号拦截），确保良好反馈
  if (typeof window.fetch === "function") {
    const rawFetch = window.fetch.bind(window);
    window.fetch = function () {
      return rawFetch.apply(null, arguments).then(function (resp) {
        if (resp.status === 401) {
          if (IN_SHELL) {
            window.parent.postMessage({ type: "ledger:auth-expired" }, window.location.origin);
          } else {
            window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search);
          }
        } else if (resp.status === 403) {
          resp.clone().json().then(function (d) {
            if (d && d.error) showNotice(d.error, true);
          }).catch(function () {});
        }
        return resp;
      });
    };
  }

  function onReady(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
    else fn();
  }

  if (IN_SHELL) {
    // 1. 告知操控台当前子页已就绪与标题
    try {
      window.parent.postMessage({
        type: "ledger:ready",
        path: window.location.pathname + window.location.search,
        title: document.title || ""
      }, window.location.origin);
    } catch (e) {}

    // 2. 注入极简嵌入式样式优化：隐藏子页重复的“返回入口”链接、冗余外跳 footer 与 admin 重复头栏。
    //    桥接脚本由服务端注入在 </head> 前并在 head 阶段同步执行，这里必须立即注入样式（不等 DOMContentLoaded），
    //    让“操控台内需隐藏的页面自身导航”（如 /badge 的 aside.side）在首帧绘制前就不可见，彻底消除侧栏闪烁。
    const style = document.createElement("style");
    style.textContent = [
      "header a[href='/'], nav a[href='/'] { display:none !important; }",
      "body > footer { display:none !important; }",
      window.location.pathname === "/admin" ? "body > header { display:none !important; } body > main { margin-top:14px !important; }" : "",
      subnav ? subnav.hide + " { display:none !important; }" : ""
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);

    // 带侧栏的页面：隐藏自身侧栏后，把它的导航结构上报给操控台的二级视图条，并持续跟踪当前视图变化
    onReady(function () {
      if (subnav) {
        const nav = document.querySelector(subnav.nav || "#nav");
        if (nav) {
          new MutationObserver(scheduleSubnav).observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
          reportSubnav();
        }
      }
    });

    // 3. 拦截站内跨模块链接点击，转为操控台标签切换（防止 iframe 套娃）
    document.addEventListener("click", function (e) {
      const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!a) return;
      const href = a.getAttribute("href") || "";
      if (!href || href.startsWith("#") || href.startsWith("javascript:") || a.hasAttribute("download")) return;
      try {
        const u = new URL(href, window.location.origin);
        if (u.origin !== window.location.origin) return;
        if (u.pathname.startsWith("/api/")) return;
        if (u.pathname === "/login") {
          e.preventDefault();
          window.parent.postMessage({ type: "ledger:logout" }, window.location.origin);
          return;
        }
        if (KNOWN_ROUTES.has(u.pathname) || u.pathname === "/wrms") {
          e.preventDefault();
          const target = u.pathname === "/wrms" ? "/weigh?view=registry" : (u.pathname + u.search);
          window.parent.postMessage({ type: "ledger:navigate", url: target }, window.location.origin);
        }
      } catch (err) {}
    }, true);

    // 4. 转发 Ctrl+K / Cmd+K 到操控台快速搜索，ESC 关闭面板
    document.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "k") {
        e.preventDefault();
        window.parent.postMessage({ type: "ledger:open-palette" }, window.location.origin);
      } else if (e.key === "Escape") {
        window.parent.postMessage({ type: "ledger:escape" }, window.location.origin);
      }
    });

    // 5. 覆盖 admin.html 里的 logout 跳转，防止 iframe 内跳到 /login
    if (window.location.pathname === "/admin") {
      onReady(function () {
        if (typeof window.logout === "function") {
          window.logout = async function () {
            await fetch("/api/auth/logout", { method: "POST" });
            window.parent.postMessage({ type: "ledger:logout" }, window.location.origin);
          };
        }
      });
    }

    // 6. 响应外壳的切视图请求（点外壳里的视图条、从首页工作流或旧地址直达某个视图）：等价于点击页面自身侧栏里的对应按钮。
    //    页面导航由外壳视图条显示的（旧版操控台）和由页面自己显示的（新版工作台）都走这里。
    //    子页一加载就上报了就绪，所以这个请求可能在页面还在加载时就到达：此时导航按钮要么还没渲染出来，
    //    要么页面自己的脚本还没给按钮绑定点击处理，立即点击都会落空 —— 加载期间一律先记下，等 DOM 就绪后再点
    let pendingSubnav = "";
    function clickSubnav(v) {
      const btn = Array.prototype.find.call(document.querySelectorAll(SUBCONF.items), function (b) { return b.getAttribute("data-v") === v; });
      if (btn) btn.click();
    }
    if (SUBCONF) {
      window.addEventListener("message", function (e) {
        if (e.source !== window.parent || !e.data || e.data.type !== "ledger:subnav-set") return;
        const v = String(e.data.v || "");
        if (!v) return;
        if (document.readyState === "loading") pendingSubnav = v;
        else clickSubnav(v);
      });
      onReady(function () {
        if (!pendingSubnav) return;
        const v = pendingSubnav;
        pendingSubnav = "";
        clickSubnav(v);
      });
    }
  } else {
    // 独立 URL 直接访问时，自动补一个精致统一的“返回统一操控台”悬浮胶囊
    onReady(function () {
      if (window.location.pathname === "/" || window.location.pathname === "/login") return;
      const wrap = document.createElement("div");
      wrap.id = "__ledger_floating_home";
      // 贴左边缘、垂直居中的窄书签签条：只占表格最左侧约 22px，不遮挡编号/姓名等关键列
      wrap.style.cssText = [
        "position:fixed;left:0;top:46%;z-index:2147483640",
        "transform:translateY(-50%)"
      ].join(";");
      const targetHash = "#" + window.location.pathname + window.location.search;
      wrap.innerHTML =
        '<a href="/' + targetHash + '" title="返回统一工作台操控台" ' +
        'style="display:flex;flex-direction:column;align-items:center;gap:8px;padding:11px 4px 13px;border-radius:0 10px 10px 0;' +
        'background:rgba(15,23,42,.78);backdrop-filter:blur(6px);color:#f8fafc;text-decoration:none;' +
        'box-shadow:4px 8px 24px rgba(15,23,42,.22);border:1px solid rgba(255,255,255,.14);border-left:none;' +
        'transition:padding .15s ease,background .15s ease">' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none">' +
        '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/>' +
        '<rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>' +
        '<span style="writing-mode:vertical-rl;letter-spacing:3px;font-size:12px;font-weight:600;line-height:1">返回操控台</span></a>';
      const link = wrap.querySelector("a");
      link.addEventListener("mouseenter", function () { link.style.background = "#0f172a"; link.style.paddingLeft = "9px"; });
      link.addEventListener("mouseleave", function () { link.style.background = "rgba(15,23,42,.78)"; link.style.paddingLeft = "4px"; });
      document.body.appendChild(wrap);
    });
  }

  // 7. 级联转发：本页里再嵌入的业务子页（二合一页面等）发给本页的操控台消息，继续上报给真正的操控台；
  //    本页自己就是顶层页面时，按独立页面的方式处理（站内跳转 / 回登录页）
  window.addEventListener("message", function (e) {
    let d = e.data;
    if (e.origin !== window.location.origin || e.source === window.parent || !d || typeof d.type !== "string" || d.type.indexOf("ledger:") !== 0) return;
    // 页面可以接管“切到本页另一个视图”这类跳转（二合一页面的两个子页之间互跳）：返回 true 表示已就地处理，
    // 返回字符串表示改用该地址继续跳转，返回 false 表示不接管
    if (d.type === "ledger:navigate" && d.url && typeof window.__ledgerNavigateHook === "function") {
      try {
        const r = window.__ledgerNavigateHook(d.url);
        if (r === true) return;
        if (typeof r === "string" && r) d = Object.assign({}, d, { url: r });
      } catch (err) {}
    }
    if (IN_CONSOLE) {
      try { window.parent.postMessage(d, window.location.origin); } catch (err) {}
      return;
    }
    if (window.self !== window.top) return;   // 被别的业务页内嵌、且不在操控台里：交给嵌入它的页面处理
    if (d.type === "ledger:navigate" && d.url) window.top.location.href = d.url;
    else if (d.type === "ledger:auth-expired" || d.type === "ledger:logout") window.top.location.replace("/login");
  });
})();
