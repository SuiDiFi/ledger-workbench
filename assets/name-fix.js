/* ============================================================
   人名更正（意见 #7 追加，2026-12）—— 工时核对页、报废页共用的弹窗
   ------------------------------------------------------------
   群里报错、AI 认错的名字：管理员在这里把「错的名字」改成「正确的名字」，改一次各处都跟着对。
   规则都在服务端（server.js 的 nfPlan / nfApply）：先预览会动哪些地方、各多少条，确认了才改。

   用法：<script src="/assets/name-fix.js"></script>，然后
     NameFix.open(错的名字, 改成谁)   打开弹窗（两个参数都可以省）
     NameFix.openLog()                打开弹窗并展开「更正记录」
   页面可以定义 window.NameFixAfterApply(结果)：更正做完以后页面怎么刷新（不定义就什么都不做）。
   ============================================================ */
(function () {
  "use strict";
  var API = "/api/names/fix/";
  var META = null, PLAN = null, overlay = null, lastFocus = null, applied = 0;

  var CSS = [
    ".nfx-mask{position:fixed;inset:0;z-index:2147482000;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center;padding:16px}",
    ".nfx{--bg:#fff;--tx:#1f2937;--mut:#6b7a90;--bd:#dbe3ee;--soft:#f3f6fa;--pri:#2563eb;--warn:#b45309;--warnbg:#fff7e6;--ok:#0e7c66;--okbg:#e8f6f3;",
    "font:13.5px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;color:var(--tx);background:var(--bg);width:min(640px,100%);max-height:calc(100vh - 32px);display:flex;flex-direction:column;border-radius:14px;box-shadow:0 18px 50px rgba(15,23,42,.28);overflow:hidden}",
    "html[data-theme='dark'] .nfx{--bg:#1b2430;--tx:#e6edf5;--mut:#93a1b5;--bd:#334155;--soft:#223041;--pri:#5b8def;--warn:#f5c26b;--warnbg:#3a2f14;--ok:#5fd0b8;--okbg:#14322c}",
    ".nfx *{box-sizing:border-box}.nfx-h{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--bd);font-size:15px}.nfx-h b{font-size:15px}",
    ".nfx-mut{color:var(--mut);font-size:12px}.nfx-sp{flex:1}.nfx-x{margin-left:auto;border:0;background:transparent;color:var(--mut);font-size:20px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:6px}.nfx-x:hover{background:var(--soft);color:var(--tx)}",
    ".nfx-b{padding:12px 16px 4px;overflow:auto}.nfx-row{margin-bottom:10px}.nfx-row label{display:block;font-weight:600;margin-bottom:4px}",
    ".nfx input{width:100%;font:inherit;padding:6px 10px;border:1px solid var(--bd);border-radius:8px;background:var(--bg);color:var(--tx);outline:none}.nfx input:focus{border-color:var(--pri);box-shadow:0 0 0 3px rgba(37,99,235,.15)}",
    ".nfx-hint{margin:6px 0 4px}.nfx-chips{display:flex;flex-wrap:wrap;gap:6px;max-height:96px;overflow:auto}.nfx-chip{border:1px solid var(--bd);background:var(--bg);color:var(--tx);border-radius:999px;padding:2px 10px;font:inherit;font-size:12.5px;cursor:pointer}.nfx-chip:hover{border-color:var(--pri)}.nfx-chip.on{background:var(--pri);border-color:var(--pri);color:#fff}.nfx-chip i{font-style:normal;color:var(--mut);margin-left:4px}.nfx-chip.on i{color:rgba(255,255,255,.8)}",
    ".nfx-note{font-size:12.5px;color:var(--warn);background:var(--warnbg);border-radius:8px;padding:6px 10px;margin:4px 0 8px}.nfx-note:empty{display:none}",
    ".nfx-prev{margin:0 16px 10px;border:1px solid var(--bd);border-radius:10px;background:var(--soft);padding:8px 12px;font-size:13px}.nfx-prev:empty{display:none}.nfx-prev b{font-weight:600}.nfx-prev .bad{color:#b91c1c}.nfx-prev .ok{color:var(--ok);font-weight:600}.nfx-prev li{margin:2px 0}.nfx-prev ul{margin:4px 0 2px;padding-left:18px}",
    ".nfx-f{display:flex;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid var(--bd);flex-wrap:wrap}.nfx-btn{font:inherit;font-size:13px;padding:5px 14px;border-radius:8px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);cursor:pointer}.nfx-btn:hover{border-color:var(--pri)}.nfx-btn[disabled]{opacity:.45;cursor:not-allowed}.nfx-btn.pri{background:var(--pri);border-color:var(--pri);color:#fff}.nfx-btn.pri:hover{filter:brightness(1.08)}",
    ".nfx a{color:var(--pri);cursor:pointer;text-decoration:none;font-size:12.5px}.nfx-log{border-top:1px solid var(--bd);padding:8px 16px 12px;overflow:auto;font-size:12.5px}.nfx-log h4{margin:4px 0 6px;font-size:13px}.nfx-log table{width:100%;border-collapse:collapse}.nfx-log td{padding:3px 6px;border-top:1px solid var(--bd);vertical-align:top}.nfx-log td.mut{color:var(--mut);white-space:nowrap}.nfx-del{border:0;background:transparent;color:var(--mut);cursor:pointer;font-size:14px;padding:0 4px}.nfx-del:hover{color:#b91c1c}",
    ".nfx-msg{color:var(--ok);font-weight:600}.nfx-msg.bad{color:#b91c1c}"
  ].join("\n");

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function api(method, sub, body) {
    return fetch(API + sub, { method: method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, cache: "no-store", credentials: "same-origin" })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: "服务器没响应" }; }); });
  }
  function meta() { return META ? Promise.resolve(META) : api("GET", "meta").then(function (m) { META = m; return m; }); }
  function fmtTs(ts) {
    var d = new Date(Number(ts) || 0), p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function injectCss() { if (document.getElementById("nfxCss")) return; var st = document.createElement("style"); st.id = "nfxCss"; st.textContent = CSS; document.head.appendChild(st); }

  function close() {
    if (!overlay) return;
    document.removeEventListener("keydown", onKey, true);
    try { overlay.remove(); } catch (e) {}
    overlay = null;
    try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (e) {}
    /* 这次打开期间更正过：告诉页面一声（有的页面要等弹窗关了再刷新） */
    try { window.dispatchEvent(new CustomEvent("nfx:closed", { detail: { applied: applied } })); } catch (e) {}
    applied = 0;
  }
  function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); close(); } }
  function q(id) { return overlay.querySelector("#" + id); }
  function msg(text, bad) { var m = q("nfxMsg"); m.textContent = text || ""; m.className = "nfx-msg" + (bad ? " bad" : ""); }

  /* ---- 「错的名字」下面：出勤名单里对不上的写法；「改成谁」下面：考勤名册里的人 ---- */
  function chip(label, tip, onPick) {
    var b = document.createElement("button");
    b.type = "button"; b.className = "nfx-chip"; b.title = tip || ""; b.innerHTML = label;
    b.onclick = function () { onPick(b); };
    return b;
  }
  function renderSus() {
    var box = q("nfxSus"), kw = q("nfxRaw").value.trim(), list = (META && META.suspects) || [];
    box.innerHTML = "";
    var hit = kw ? list.filter(function (s) { return s.raw.indexOf(kw) >= 0 || s.alias.indexOf(kw) >= 0 || (s.near || []).some(function (n) { return n.indexOf(kw) >= 0; }); }) : list;
    hit.slice(0, 40).forEach(function (s) {
      var tip = "出勤名单里 " + s.days + " 天 " + s.n + " 次" + (s.first === s.last ? "（" + s.first + "）" : "（" + s.first + " ~ " + s.last + "）") + (s.near.length ? "；名单里相近的：" + s.near.join("、") : "") + (s.alias ? "；现在在对照表里是「" + s.alias + "」" : "");
      box.appendChild(chip(esc(s.raw) + "<i>" + s.days + " 天</i>", tip, function (b) {
        q("nfxRaw").value = s.raw;
        reset(false);
        if (!q("nfxName").value && s.near.length === 1) q("nfxName").value = s.near[0];
        if (s.alias) q("nfxName").value = s.alias;
        mark(box, b); renderCand();
      }));
    });
    if (!hit.length) box.innerHTML = '<span class="nfx-mut">' + (kw ? "没有相近的写法，直接用你打的这个" : (list.length ? "" : "出勤名单里的写法都能在考勤名单里对上")) + "</span>";
  }
  function renderCand() {
    var box = q("nfxCand"), kw = q("nfxName").value.trim(), list = (META && META.people) || [];
    box.innerHTML = "";
    var hit = kw ? list.filter(function (p) { return p.name.indexOf(kw) >= 0 || (p.grp || "").indexOf(kw) >= 0 || (p.gw || "").indexOf(kw) >= 0; }) : [];
    hit.slice(0, 30).forEach(function (p) {
      box.appendChild(chip(esc(p.name) + "<i>" + esc(p.grp || "") + (p.gw ? " · " + esc(p.gw) : "") + "</i>", "考勤名册：队伍 " + (p.grp || "—") + "，工程 " + (p.gc || "—") + "，岗位 " + (p.gw || "—"), function (b) {
        q("nfxName").value = p.name; reset(false); mark(box, b);
      }));
    });
    if (kw && !hit.length) box.innerHTML = '<span class="nfx-mut">考勤名册里没有「' + esc(kw) + '」，会直接用这个写法（这个人不会自动加进考勤名册）</span>';
    else if (!kw) box.innerHTML = '<span class="nfx-mut">想好改成谁以后点上面的「看会改哪些」</span>';
  }
  function mark(box, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); if (b) b.classList.add("on"); }

  function reset(clearPlan) {
    PLAN = null;
    q("nfxApply").disabled = true;
    if (clearPlan) { q("nfxPrev").innerHTML = ""; q("nfxNote").textContent = ""; msg(""); }
    Array.prototype.forEach.call(q("nfxSus").children, function (x) { if (x.textContent.replace(/\s?\d+ 天$/, "") === q("nfxRaw").value.trim()) x.classList.add("on"); else x.classList.remove("on"); });
  }

  /* ---- 预览：把会动的地方写成人话 ---- */
  function renderPlan(p, done) {
    var Y = "「" + esc(p.name) + "」", X = "「" + esc(p.raw) + "」", li = [];
    li.push(p.roster.days
      ? "<li><b>出勤名单</b>：" + X + " 出现在 <b>" + p.roster.days + " 天</b>（" + esc(p.roster.first) + (p.roster.first !== p.roster.last ? " ~ " + esc(p.roster.last) : "") + "）→ 记进姓名对照表，以后都按 " + Y + " 读</li>"
      : "<li><b>出勤名单</b>：没有 " + X + "（记进对照表，以后报成这个写法也会按 " + Y + " 读）</li>");
    li.push(p.badge ? "<li><b>今日填报</b>：" + p.badge + " 个姓名格 → 改成 " + Y + "</li>" : "<li><b>今日填报</b>：没有要改的</li>");
    var pr = "<li><b>产量记录</b>：";
    if (!p.prod.recs && !p.prod.people) pr += "没有要改的";
    else {
      pr += p.prod.recs ? p.prod.recs + " 条 → 记到 " + Y + " 名下" : "没有记录";
      if (p.prod.people) pr += "；人员表里 " + X + " 那一条 → " + (p.prod.dup ? "并到 " + Y : "改名为 " + Y);
    }
    li.push(pr + "</li>");
    if (p.mgmt) li.push("<li><b>管理岗名单</b>：" + p.mgmt + " 处 → " + Y + "</li>");
    if (p.simatt) li.push("<li><b>模拟考勤</b>（改过的格子 + 修改明细）：" + p.simatt + " 处 → " + Y + "</li>");
    li.push(p.kaoqin.length
      ? "<li><b>考勤名册</b>：" + p.kaoqin.map(function (k) {
          var from = esc(k.month) + " " + esc(k.grp) + (k.name !== p.raw ? "（" + esc(k.name) + "）" : "") + "，考勤 " + k.cells + " 格";
          return from + " → " + (k.to ? "并到 " + esc(k.to.grp) + " 里已有的 " + Y + "（" + Y + " 那边已有的格子不动）" : "改名为 " + Y);
        }).join("；") + "</li>"
      : "<li><b>考勤名册</b>：名册里没有 " + X + "，不动</li>");
    if (p.enroll) li.push("<li><b>新员工自动录入</b>：" + X + " 有 " + p.enroll + " 条记录 → 不再按这个写法自动录入</li>");
    q("nfxPrev").innerHTML = "<ul>" + li.join("") + "</ul><div class='nfx-mut'>" + (done ? "已经改好了。" : "确定以后马上生效，没有一键撤销。") + "</div>";
    var note = [];
    if (!p.inKq) note.push(Y + " 不在考勤名册里：新进来的 " + X + " 要等 " + Y + " 进了考勤名册才会自动改正；这次只改已经记下的");
    if (p.aliasNow && p.aliasNow !== p.name) note.push(X + " 现在在对照表里是「" + esc(p.aliasNow) + "」，这次会改成 " + Y);
    if (!p.roster.days && !p.badge && !p.prod.recs && !p.prod.people && !p.kaoqin.length && !p.mgmt && !p.simatt) note.push("各处都没有找到 " + X + "：这次只是把它记进对照表");
    q("nfxNote").innerHTML = note.map(esc).join("；");
  }

  function renderLog() {
    var box = q("nfxLog"), log = (META && META.log) || [], alias = (META && META.alias) || [], pend = (META && META.pending) || [], h = "";
    if (pend.length) {
      h += "<h4>对照表里指定过、以前记下的还没改（" + pend.length + " 条）</h4><table>" + pend.map(function (p) {
        return "<tr><td>「" + esc(p.raw) + "」= " + esc(p.name) + "</td><td class='mut'>产量记录 " + p.prod + " 条 · 今日填报 " + p.badge + " 格" + (p.kq ? " · 考勤名册里有" : "") + "</td><td class='mut' style='text-align:right;white-space:nowrap'><button type='button' class='nfx-btn nfx-pend' data-raw='" + esc(p.raw) + "' data-name='" + esc(p.name) + "' title='带着这两个名字重新打开，看过会改哪些再确认'>改掉以前记下的</button></td></tr>";
      }).join("") + "</table>";
    }
    h += "<h4>更正记录（最近 " + Math.min(log.length, 30) + " 条）</h4>";
    h += log.length ? "<table>" + log.slice(0, 30).map(function (e) {
      var what = e.kind === "del" ? "删掉对照表里的「" + esc(e.raw) + "」= " + esc(e.name) : "「" + esc(e.raw) + "」→「" + esc(e.name) + "」"
        + (e.kind === "del" ? "" : "：今日填报 " + (e.badge || 0) + " 格、产量 " + (e.prod || 0) + " 条、考勤名册 " + (e.kq || 0) + " 行、出勤名单 " + (e.roster || 0) + " 天");
      return "<tr><td class='mut'>" + fmtTs(e.ts) + "</td><td class='mut'>" + esc(e.by || "") + "</td><td>" + what + "</td></tr>";
    }).join("") + "</table>" : '<div class="nfx-mut">还没有更正过</div>';
    h += "<h4>姓名对照表（" + alias.length + " 条；岗效报表、每日出勤名单、今日填报都按它认）</h4>";
    h += alias.length ? "<table>" + alias.map(function (a) {
      return "<tr><td>「" + esc(a.raw) + "」= " + esc(a.name) + "</td><td class='mut' style='text-align:right'><button type='button' class='nfx-del' data-raw='" + esc(a.raw) + "' title='删掉这条（只影响以后，已更正的记录不回退）'>删掉</button></td></tr>";
    }).join("") + "</table>" : '<div class="nfx-mut">对照表是空的</div>';
    box.innerHTML = h;
    /* 对照表里指定过、以前记下的还没改的：点一下带着两个名字重新打开，看过预览再确认 */
    Array.prototype.forEach.call(box.querySelectorAll(".nfx-pend"), function (b) { b.onclick = function () { open(b.dataset.raw, b.dataset.name, true); }; });
    Array.prototype.forEach.call(box.querySelectorAll(".nfx-del"), function (b) {
      b.onclick = function () {
        if (!window.confirm("删掉对照表里的「" + b.dataset.raw + "」？只影响以后，已经更正过的记录不会回退。")) return;
        api("POST", "alias-del", { raw: b.dataset.raw }).then(function (r) {
          if (!r || !r.ok) { msg((r && r.error) || "删除失败", true); return; }
          META = null;
          meta().then(function () { renderLog(); msg("已删掉"); });
        });
      };
    });
  }

  function open(raw, name, showLog) {
    close();
    injectCss();
    lastFocus = document.activeElement;
    overlay = document.createElement("div");
    overlay.className = "nfx-mask";
    overlay.innerHTML = ""
      + "<div class='nfx' role='dialog' aria-modal='true' aria-labelledby='nfxTitle'>"
      + "<div class='nfx-h'><b id='nfxTitle'>人名更正</b><span class='nfx-mut'>群里报错、认错的名字，改一次各处都跟着对</span><button type='button' class='nfx-x' aria-label='关闭'>×</button></div>"
      + "<div class='nfx-b'>"
      + "<div class='nfx-row'><label for='nfxRaw'>① 错的名字</label><input id='nfxRaw' autocomplete='off' placeholder='打字，或者从下面点一个'><div class='nfx-hint nfx-mut'>出勤名单里在考勤名单对不上的写法：</div><div class='nfx-chips' id='nfxSus'></div></div>"
      + "<div class='nfx-row'><label for='nfxName'>② 改成谁</label><input id='nfxName' autocomplete='off' placeholder='从考勤名单里搜着选，也可以直接打字'><div class='nfx-chips' id='nfxCand'></div></div>"
      + "<div class='nfx-note' id='nfxNote'></div></div>"
      + "<div class='nfx-prev' id='nfxPrev'></div>"
      + "<div class='nfx-f'><button type='button' class='nfx-btn' id='nfxPreview'>看会改哪些</button><button type='button' class='nfx-btn pri' id='nfxApply' disabled>确定更正</button><span class='nfx-msg' id='nfxMsg'></span><span class='nfx-sp'></span><a id='nfxLogLink'>更正记录</a><button type='button' class='nfx-btn' id='nfxClose'>关闭</button></div>"
      + "<div class='nfx-log' id='nfxLog' style='display:none'></div>"
      + "</div>";
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onKey, true);
    overlay.querySelector(".nfx-x").onclick = close;
    q("nfxClose").onclick = close;
    overlay.onmousedown = function (e) { if (e.target === overlay) close(); };
    var showLogEl = function (on) { var b = q("nfxLog"); b.style.display = on ? "" : "none"; if (on) renderLog(); };
    q("nfxLogLink").onclick = function () { showLogEl(q("nfxLog").style.display === "none"); if (q("nfxLog").style.display !== "none") q("nfxLog").scrollIntoView({ block: "nearest" }); };
    showLogEl(false);
    q("nfxRaw").oninput = function () { reset(true); renderSus(); };
    q("nfxName").oninput = function () { reset(true); renderCand(); };
    q("nfxRaw").onkeydown = q("nfxName").onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); doPreview(); } };
    q("nfxPreview").onclick = doPreview;
    q("nfxApply").onclick = doApply;
    q("nfxRaw").value = raw || "";
    q("nfxName").value = name || "";
    renderSus(); renderCand(); reset(false);
    if (showLog) q("nfxLogLink").click();
    meta().then(function () {
      if (!overlay) return;
      renderSus(); renderCand();
      /* 「更正记录」的入口上带上还有几条没补改；一打开就有、又没带名字进来的，直接展开让人看到 */
      var pend = (META && META.pending) || [];
      q("nfxLogLink").textContent = pend.length ? "更正记录（" + pend.length + " 条待补改）" : "更正记录";
      if (raw && name) { doPreview(); showLogEl(true); }
      else if (showLog || (!raw && pend.length)) { showLogEl(true); q("nfxLog").scrollIntoView({ block: "nearest" }); }
      (raw ? q("nfxName") : q("nfxRaw")).focus();
    }).catch(function () { if (overlay) msg("读不到名单，稍后再试", true); });
  }

  function args() {
    var raw = q("nfxRaw").value.replace(/\s+/g, ""), name = q("nfxName").value.replace(/\s+/g, "");
    if (!raw) { msg("先填「错的名字」", true); q("nfxRaw").focus(); return null; }
    if (!name) { msg("先选「改成谁」", true); q("nfxName").focus(); return null; }
    return { raw: raw, name: name };
  }
  function doPreview() {
    var a = args();
    if (!a) return;
    if (PLAN && PLAN.raw === a.raw && PLAN.name === a.name) return;
    msg("正在看…");
    api("POST", "preview", a).then(function (p) {
      if (!overlay) return;
      if (!p || !p.ok) { q("nfxPrev").innerHTML = ""; q("nfxNote").textContent = ""; msg((p && p.error) || "服务器没响应", true); return; }
      PLAN = p;
      renderPlan(p);
      q("nfxApply").disabled = false;
      msg("");
    });
  }
  function doApply() {
    if (!PLAN) return;
    var a = { raw: PLAN.raw, name: PLAN.name };
    q("nfxApply").disabled = true;
    q("nfxPreview").disabled = true;
    msg("正在更正…");
    api("POST", "apply", a).then(function (r) {
      if (!overlay) return;
      q("nfxPreview").disabled = false;
      if (!r || !r.ok) { msg((r && r.error) || "服务器没响应", true); q("nfxApply").disabled = false; return; }
      PLAN = null;
      META = null;
      applied++;
      renderPlan(r.plan, true);
      msg("已更正：" + a.raw + " → " + a.name);
      q("nfxRaw").value = ""; q("nfxName").value = "";
      meta().then(function () {
        if (!overlay) return;
        renderSus(); renderCand();
        var pend = (META && META.pending) || [];
        q("nfxLogLink").textContent = pend.length ? "更正记录（" + pend.length + " 条待补改）" : "更正记录";
        if (q("nfxLog").style.display !== "none") renderLog();
      });
      try { if (typeof window.NameFixAfterApply === "function") window.NameFixAfterApply(r); } catch (e) {}
    });
  }

  window.NameFix = { open: function (raw, name) { open(raw, name, false); }, openLog: function () { open("", "", true); }, close: close };
})();
