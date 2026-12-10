/* 姓名输入框的自动补全候选：带 data-nc 属性的输入框打字时，列出考勤名册里的人名（/api/names/people，登录即可用）。
   页面还可以用 data-nc-extra="函数名" 在 window 上挂一份自己的候选（字符串数组）：以查询开头的紧跟在名册同前缀的候选后面，其余排在最后。
   · data-nc（空值）= 一个框一个姓名；data-nc="multi" = 一个框里可以打几个名字（分隔符与工时核对页 mgSplitNames 相同）
   · 输入框是动态生成的（有的还会整块重画），所以事件全部委托在 document 上，不给单个框绑
   · 下拉画在页面自己的文档里、position:fixed、层级压过页面里所有弹窗（工作台里各板块是 iframe，这样才盖得住）
   · ↓/↑ 选行（刚出来时不默认选中）；回车 / Tab 只在选中了某一行时才把名字填进去、而且不拦按键——
     页面自己的回车处理（加名单、保存等）看到的是已经填好的完整名字；没有选中行时什么都不做
   · 点击 / 手指点行在 mousedown 就填（preventDefault，输入框不失焦——改名框是失焦就保存的）
   · 名单第一次有姓名框拿到焦点时才去取，缓存 10 分钟；取失败静默（控制台警告一句），不影响打字
   · 输入法：拼音组词过程中不出候选，上屏以后才出（Chrome / Edge 里上屏那一下的 input 事件 isComposing 还是 true，靠 compositionend 补）
   本脚本不含任何业务数据；工时核对 / 考勤统计 / 综合录入三个页面引入。 */
(function () {
  "use strict";
  const SEP = /[\s、,，;；/|]/;                 // multi 模式下「当前这一段」的分隔符（与 mgSplitNames 的整串拆分一致）
  const MAX_ROWS = 8, NEAR_MAX = 3, CACHE_MS = 600000;
  let LIST = null, LIST_TS = 0, LIST_TRY = 0, LIST_LOADING = false;   // 名册候选 + 缓存；失败后 30 秒内不重试
  let SUPPRESS = false;                        // 自己填完名字后派发的 input 事件，别再当成用户在打字
  let LAST = null;                             // 最近在打字的姓名框：名单到得晚时给它补一次
  let drop = null;
  const OPEN = { inp: null, items: [], rows: [], sel: -1 };           // 开着的下拉：挂在哪个输入框、候选、选中行（-1 = 没选中）

  /* ---------- 候选数据 ---------- */
  function ensureList() {
    const now = Date.now();
    if (LIST && now - LIST_TS < CACHE_MS) return;
    if (LIST_LOADING || now - LIST_TRY < 30000) return;
    LIST_LOADING = true; LIST_TRY = now;
    fetch("/api/names/people").then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))).then((j) => {
      LIST = Array.isArray(j.people) ? j.people : [];
      LIST_TS = Date.now();
      if (LAST && LAST.isConnected && document.activeElement === LAST) refresh(LAST);   // 打着字的时候名单才取到：补一次
    }).catch((e) => {
      console.warn("姓名自动补全：候选名单没取到（" + ((e && e.message) || e) + "），先照常打字");
    }).then(() => { LIST_LOADING = false; });
  }

  /* 「只差一个字」：换一个字 / 多一个字 / 少一个字 */
  function nearName(name, q) {
    if (name === q || Math.abs(name.length - q.length) > 1) return false;
    if (name.length === q.length) {
      let d = 0;
      for (let i = 0; i < name.length; i++) if (name[i] !== q[i] && ++d > 1) return false;
      return d === 1;
    }
    const long = name.length > q.length ? name : q, short = name.length > q.length ? q : name;
    let i = 0, j = 0, skipped = false;
    while (i < long.length && j < short.length) {
      if (long[i] === short[j]) { i++; j++; continue; }
      if (skipped) return false;
      skipped = true; i++;
    }
    return true;
  }

  /* 同一层里：当月在册的在前 → 名册月数多的在前 → 按姓名排 */
  const cmp = (a, b) => ((b.cur ? 1 : 0) - (a.cur ? 1 : 0)) || ((b.months || 0) - (a.months || 0)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

  function buildItems(inp, q) {
    const out = [], seen = new Set();
    const add = (p) => { if (p && p.name && !seen.has(p.name)) { seen.add(p.name); out.push(p); } };
    const t1 = [], t2 = [], t3 = [], t4 = [];   // 1 完全一样 → 2 以它开头 → 3 包含它 → 4 只差一个字（最多 3 个）
    for (const p of LIST || []) {
      const n = String(p.name || "");
      if (n === q) t1.push(p);
      else if (n.startsWith(q)) t2.push(p);
      else if (n.includes(q)) t3.push(p);
      else if (q.length >= 2 && nearName(n, q)) t4.push(p);
    }
    t1.sort(cmp); t2.sort(cmp); t3.sort(cmp); t4.sort(cmp);
    /* 页面自带的候选（window 上的函数返回字符串数组），同样按查询过滤：以查询开头的紧跟在名册「以它开头」的那一层后面，
       只是包含查询的排在最后 —— 新员工、只在工作记录里出现过的写法，比名册里「只差一个字」的人更像要找的那个 */
    const fn = inp.dataset.ncExtra ? window[inp.dataset.ncExtra] : null;
    const x2 = [], x3 = [];
    if (typeof fn === "function") {
      let ex = [];
      try { ex = fn() || []; } catch (e) { ex = []; }
      for (const x of ex) {
        const s = String(x == null ? "" : x).trim();
        if (!s || seen.has(s)) continue;
        if (s.startsWith(q)) x2.push(s);
        else if (s.includes(q)) x3.push(s);
      }
    }
    const mk = (name) => ({ name, grp: "", gc: "", gw: "", months: 0, cur: false });
    t1.forEach(add); t2.forEach(add);
    x2.forEach((s) => add(mk(s)));
    t3.forEach(add); t4.slice(0, NEAR_MAX).forEach(add);
    x3.forEach((s) => add(mk(s)));
    out.length = Math.min(out.length, MAX_ROWS);
    return out;
  }

  /* ---------- 当前要补的那一段：单名字 = 整个值；multi = 最后一个分隔符之后的一段 ---------- */
  function segment(inp) {
    const v = String(inp.value || "");
    if (inp.dataset.nc !== "multi") return { start: 0, text: v };
    let idx = -1;
    for (let i = v.length - 1; i >= 0; i--) { if (SEP.test(v[i])) { idx = i; break; } }
    return { start: idx + 1, text: v.slice(idx + 1) };
  }

  /* ---------- 下拉层 ---------- */
  /* 颜色写死，不跟着主题变（深色主题下也要看得清） */
  const CSS = "#ncDrop{position:fixed;z-index:2147483000;display:none;box-sizing:border-box;min-width:220px;max-height:260px;overflow-y:auto;padding:4px;"
    + "background:#ffffff;color:#1f2430;border:1px solid #c9d2e0;border-radius:8px;box-shadow:0 6px 24px rgba(31,36,48,.2);font-size:13px;line-height:1.5}"
    + "#ncDrop .nc-it{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 9px;border-radius:6px;cursor:pointer;white-space:nowrap}"
    + "#ncDrop .nc-it b{font-weight:600}"
    + "#ncDrop .nc-it span{color:#6b7688;font-size:12px;overflow:hidden;text-overflow:ellipsis}"
    + "#ncDrop .nc-it.on,#ncDrop .nc-it:hover{background:#dbeafe}";

  function ensureDrop() {
    if (drop) return;
    drop = document.createElement("div");
    drop.id = "ncDrop";
    document.body.appendChild(drop);
    const st = document.createElement("style");
    st.textContent = CSS;
    document.head.appendChild(st);
    drop.addEventListener("mousedown", (e) => {
      const row = e.target.closest(".nc-it");
      if (!row) return;
      e.preventDefault();                        // 不让输入框失焦（改名框失焦就保存）
      pick(Number(row.dataset.i));
    });
    drop.addEventListener("mouseover", (e) => {
      const row = e.target.closest(".nc-it");
      if (row) setSel(Number(row.dataset.i));
    });
    window.addEventListener("scroll", reposition, true);   // capture：页面里任何容器滚动都跟着挪
    window.addEventListener("resize", reposition);
  }

  function buildRows() {
    drop.textContent = "";
    OPEN.rows = [];
    OPEN.items.forEach((p, i) => {
      const row = document.createElement("div");
      row.className = "nc-it";
      row.dataset.i = String(i);
      row.dataset.n = p.name;
      const b = document.createElement("b");
      b.textContent = p.name;
      row.appendChild(b);
      const sub = [p.grp, p.gc, p.gw].map((s) => String(s || "").trim()).filter(Boolean).join(" · ");
      if (sub) { const sp = document.createElement("span"); sp.textContent = sub; row.appendChild(sp); }
      drop.appendChild(row);
      OPEN.rows.push(row);
    });
  }

  function setSel(i) {
    OPEN.sel = i;
    OPEN.rows.forEach((r, k) => { r.classList.toggle("on", k === i); });
    const r = OPEN.rows[i];
    if (r && r.scrollIntoView) { try { r.scrollIntoView({ block: "nearest" }); } catch (e) {} }
  }

  function reposition() {
    if (!OPEN.inp) return;
    if (!drop || !OPEN.inp.isConnected) { hide(); return; }
    const r = OPEN.inp.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    if (r.width <= 0 || r.bottom < 0 || r.top > vh) { hide(); return; }   // 输入框滚出可视区：收起
    const w = Math.max(Math.round(r.width), 220);
    drop.style.width = w + "px";
    let left = Math.round(r.left);
    if (left + w > vw - 8) left = vw - w - 8;
    if (left < 8) left = 8;
    drop.style.left = left + "px";
    const h = drop.offsetHeight;
    let top;
    if (r.bottom + 4 + h <= vh - 8) top = r.bottom + 4;                   // 下面放得下
    else if (r.top - 4 - h >= 8) top = r.top - 4 - h;                     // 上面放得下：翻到输入框上面
    else top = (vh - 8 - h > r.top - 4 - h) ? r.bottom + 4 : Math.max(8, r.top - 4 - h);
    drop.style.top = Math.round(top) + "px";
  }

  function show(inp, items) {
    ensureDrop();
    OPEN.inp = inp; OPEN.items = items; OPEN.sel = -1;
    buildRows();
    drop.style.display = "block";
    reposition();
  }

  function hide() {
    OPEN.inp = null; OPEN.items = []; OPEN.rows = []; OPEN.sel = -1;
    if (drop) { drop.style.display = "none"; drop.textContent = ""; }
  }

  function refresh(inp) {
    const q = segment(inp).text.trim();
    if (!q || !LIST) { if (OPEN.inp === inp) hide(); return; }   // 名单还没取到时先不出，不打扰打字
    const items = buildItems(inp, q);
    if (!items.length) { if (OPEN.inp === inp) hide(); return; }
    show(inp, items);
  }

  /* 把名字填进输入框：单名字整个值换掉；multi 只换最后一段，前面打好的名字和分隔符不动。
     填完派发 input 和 change（都冒泡），页面自己的联动（带出工程岗位等）照常触发。 */
  function pick(i) {
    const it = OPEN.items[i], inp = OPEN.inp;
    if (!it || !inp) { hide(); return; }
    const seg = segment(inp);
    inp.value = (inp.dataset.nc === "multi" ? String(inp.value || "").slice(0, seg.start) : "") + it.name;
    const pos = inp.value.length;
    try { inp.setSelectionRange(pos, pos); } catch (e) {}
    hide();
    SUPPRESS = true;
    try {
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (e) {}
    SUPPRESS = false;
  }

  /* ---------- 事件全部委托在 document 上 ---------- */
  document.addEventListener("focusin", (e) => {
    const t = e.target;
    if (t && t.tagName === "INPUT" && t.hasAttribute("data-nc")) { LAST = t; ensureList(); }
  });

  document.addEventListener("input", (e) => {
    if (SUPPRESS) return;
    const t = e.target;
    if (!t || t.tagName !== "INPUT" || !t.hasAttribute("data-nc") || e.isComposing) return;
    LAST = t;
    refresh(t);
  });

  /* 输入法上屏：Chrome / Edge 里上屏那一下的 input 事件 isComposing 还是 true（compositionend 排在它后面），
     上面那个监听会把它跳过 —— 不在这里补一次的话，用拼音打字永远不出候选 */
  document.addEventListener("compositionend", (e) => {
    const t = e.target;
    if (!t || t.tagName !== "INPUT" || !t.hasAttribute("data-nc")) return;
    LAST = t;
    setTimeout(() => { if (t.isConnected) refresh(t); }, 0);
  });

  document.addEventListener("blur", (e) => {
    const t = e.target;
    if (!OPEN.inp || t !== OPEN.inp) return;
    setTimeout(() => { if (OPEN.inp === t && document.activeElement !== t) hide(); }, 120);   // 给行上的 mousedown 留时间
  }, true);

  /* 捕获阶段：页面挂在输入框上的内联 onkeydown 在目标阶段才跑，这里先看到按键 */
  document.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;   // 输入法组词中的按键是「选字」，不插手
    const t = e.target;
    if (!t || t !== OPEN.inp) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!OPEN.items.length) return;
      e.preventDefault();                              // 别让光标在输入框里跑
      let i = OPEN.sel;
      if (i < 0) i = e.key === "ArrowDown" ? 0 : OPEN.items.length - 1;
      else i = Math.min(OPEN.items.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)));
      setSel(i);
    } else if ((e.key === "Enter" || e.key === "Tab") && OPEN.sel >= 0) {
      pick(OPEN.sel);                                  // 填上名字但不拦按键：页面自己的回车 / Tab 处理接着跑
    } else if (e.key === "Escape") {
      /* 第一下 Esc 只收候选、不动页面（与考勤页快捷选码条同一条约定）；下拉没收着的时候不进这里，Esc 照旧走页面自己的处理 */
      hide();
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
})();
