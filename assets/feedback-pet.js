/* 意见反馈的提醒宠物（两个工作台共用这一份；工作台在页面最后引入它）
   有「等我验收」或「等我确认」的意见时，一只猫从屏幕角落探出头来，用气泡提醒一句；点「去看看」在工作台里打开意见页，直接落到那一条。
   玩法参考桌面宠物 KuroCat（kurocat.org，MIT）。动作系统照它的原理在这里自己写，没有用它的代码和素材，形象是自己画的（文件后半段的 SVG）：
   · 每个部位都是「这一帧想去哪 + 阻尼弹簧」，带一点重量感和回弹，没有一处是循环播放的固定动画
   · 视线分四层依次跟鼠标：瞳孔 → 脸 → 头 → 身体，各慢半拍
   · 闲着每 3–7 秒随机做一个小动作：歪头、抖耳朵、慢眨眼、张望、甩尾、舔爪洗脸、踩奶、打哈欠、伸懒腰

   什么时候冒出来（不出声、不挡操作，只有猫和气泡自己身上能点）
   · 打开工作台后 6–15 秒第一次；之后每 8–15 分钟一次，位置随机（右下 / 左下 / 右边探头 / 左边探头），不连着两次同一处
   · 待办变多了：20–60 秒内再来一次；从别的标签页切回来、离下次只剩 2 分钟以内：8–20 秒内来一次
   · 正开着意见反馈页、标签页在后台时不冒
   · 气泡 18 秒后自己收起，猫再待 20 秒就走；鼠标停在上面、拖着它的时候不计时，逗它一下多留 12 秒，一次最多两分半
   · 同一个人开着几个工作台标签页：一处冒过之后一分钟内，别的标签页不重复冒
   · 「稍后」= 20–30 分钟后再来；「今天不提醒」= 当天不再出现；意见页页头的「喵提醒」开关 = 彻底关掉
   · 这些都记在本机浏览器里、按账号分开（ledger.feedbackPet:<用户名>:off / :day / :shown）

   2026-12-16 起这只猫也是「智能助手」的入口（用户定：悬浮图标就用这只猫）：猫没出场的时候，内容区右下角一直有一个猫头小按钮，
   点一下在工作台里打开 /assistant（考勤表照片识别）；有识别任务要人处理时带红点数字，正在认的时候外圈转一个小环。
   猫出场提醒的那段时间猫头收起，气泡右上角另有一个同样的入口。见下面「智能助手的入口」。
   2026-12-18 起猫头能拖（它写死在右下角，会挡住智能助手页里的「确定」按钮）：按住拖到内容区里别的地方，松手就待在那儿，
   位置记在本机、按账号分开（ledger.feedbackPet:<用户名>:dock）；拖不出内容区（不盖左侧栏 / 顶栏），拖过之后那一下不算点。

   能怎么逗它
   · 拖：按住猫拖到内容区任何地方，松手掉到地上弹一下、冒两团灰；拎着来回晃会晕
   · 摸：鼠标在头上或下巴上来回蹭，它会眯眼、冒爱心；点下巴也一样
   · 点：鼻子 = 斗鸡眼 + 打喷嚏；头 = 跳一下喵一声；身子 = 压扁一下；尾巴 = 缩起来瞪你，6 秒内点 3 下会生气（飞机耳 + 尾巴拍地）
   · 鼠标在它旁边晃快了：好奇（瞳孔放大、耳朵竖起、盯着看）

   工作台要提供的（window.LedgerFeedbackPetHost，在本脚本之前定义）
   · open(url)           在工作台里打开意见页（带地址参数）
   · feedbackActive()   现在开着的就是意见反馈页
   · insets()           内容区离窗口上、左、右、下的距离 { top, left, right, bottom }（像素）：猫只出现在内容区里（top 只管猫头往上拖到哪，可以不给）
   · lastCount()        上一次拿到的待办数（本脚本比工作台第一次取数晚到，向它要回来）
   待办数由工作台转交：LedgerFeedbackPet.count(/api/feedback/count 的返回)。
   真要冒出来时再问一次 /api/feedback?scope=mine&status=wait,live 拿标题，并且只算真的等人处理的：「待验收」，和写了需求确认卡的
   「待确认」（刚提交、管理员还没写确认卡的，提出人暂时不用做什么，就不打扰）。

   检查脚本可以用：LedgerFeedbackPet.popNow(位置) 立刻冒出来一次（返回是否冒了）、hide()、state()；
   LedgerFeedbackPet.debug：freeze(开/关) 冻结自动播放、step(毫秒) 手动推进、act(小动作名)、boop() / grumpy() / dizzy() / pet() / curious() 直接触发反应 */
(function () {
  "use strict";
  const HOST = window.LedgerFeedbackPetHost || {};
  const SPOTS = ["br", "bl", "r", "l"];   // 右下、左下、右边探头、左边探头
  const LINES = {
    live: ["程序员说做完了……您亲自验验？", "验收一下嘛，我的小鱼干就看这一下了。", "做好的都端上来啦，趁热尝尝。", "别忙啦，先花一分钟点个头？", "喵呜～新东西上线了，等您过目！"],
    wait: ["管理员把您的想法复述了一遍，看看是不是这个意思？", "需求确认卡写好了，您点个头就能开工啦。", "喵～这句话翻译得对不对，得您说了算。"],
    both: ["既有等您验收的，又有等您确认的，都在这儿啦。", "两件事等您拍板：先验收，还是先确认？"],
  };
  // 各个等待时间的范围（毫秒）：第一次、平时、点了「稍后」、待办变多、切回标签页、正开着意见页时先让一让；share = 同一个人的几个标签页之间，冒过之后多久内别的标签页不再冒
  // stay = 气泡挂多久，loaf = 气泡收起后猫再待多久，play = 逗它一下之后至少再待多久，max = 一次最多待多久
  const T = { first: [6e3, 15e3], again: [8 * 60e3, 15 * 60e3], later: [20 * 60e3, 30 * 60e3], fresh: [20e3, 60e3], back: [8e3, 20e3], skip: [3 * 60e3, 5 * 60e3],
    stay: 18e3, loaf: 20e3, play: 12e3, max: 150e3, share: 60e3 };
  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const cut = (s, n) => { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + "…" : s; };
  const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };

  const NS = "http://www.w3.org/2000/svg", TAU = Math.PI * 2, K = 0.85;   // K：SVG 里的 1 个单位等于多少像素（猫显示宽 170 / 画布宽 200）
  const PEEK = 58;                                // 贴边探头时猫的脚底中心离画面边多远：探出去 27 像素，露出 143
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const mix = (a, b, t) => a + (b - a) * t;
  const damp = (a, b, rate, dt) => a + (b - a) * (1 - Math.exp(-rate * dt));      // 按帧时长算的平滑逼近：帧率高低调出来一样
  const ss = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  // 阻尼弹簧（和 KuroCat 的 Spring 一样）：每秒 240 步，阻尼小于 1 就会带一点回弹；kick 是推一把
  class Spring {
    constructor(hz, damping) { this.x = 0; this.v = 0; this.hz = hz; this.d = damping; }
    step(target, dt) {
      const w = TAU * this.hz, n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
      for (let i = 0; i < n; i++) { this.v += (w * w * (target - this.x) - 2 * this.d * w * this.v) * h; this.x += this.v * h; }
      return this.x;
    }
    kick(dv) { this.v += dv; }
    set(x) { this.x = x; this.v = 0; }
  }

  let user = "";                                  // 账号名：开关按它分开记，第一次要用时去问 /api/auth/me
  let counts = { wait: 0, live: 0 };              // 工作台转交来的待办数（原样留着，用来比「是不是变多了」）
  let dueAt = 0, timer = 0;
  let dock = null;                                 // 智能助手的入口：内容区右下角的猫头小按钮（见下面「智能助手的入口」）
  // 猫头拖动。位置一律记成「它的右边、下边离内容区的右边、下边多远」：dockPos = 拖过之后记在本机的位置（没拖过 = null，就是默认的右下角），
  // dockAt = 现在实际摆的位置（窗口变小的时候会先贴着边，和 dockPos 不一样），dockDrag = 正拖着，dockDragged = 刚拖完（松手后那一下 click 不算点）
  let dockPos = null, dockAt = null, dockDrag = null, dockDragged = false;
  let showing = false, spot = "", lastSpot = "", shownAt = 0;
  let root = null, unit = null, cat = null, bubble = null, raf = 0, lastT = 0, frozen = false, hovered = false;
  const E = {};                                   // 猫身上各个部位的节点
  const still = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

  const key = (k) => "ledger.feedbackPet:" + user + ":" + k;
  const read = (k) => { try { return user ? localStorage.getItem(key(k)) : null; } catch (e) { return null; } };
  const blocked = () => read("off") === "1" || read("day") === today();

  async function ensureUser() {
    if (user) return user;
    try {
      const r = await fetch("/api/auth/me", { cache: "no-store" });
      const d = await r.json();
      user = d && d.ok && d.user ? String(d.user.username) : "";
    } catch (e) { user = ""; }
    return user;
  }
  // 等人处理的意见：待验收的，和写了需求确认卡的待确认。取不到就当没有（下一轮再看），不让一次网络失败把提醒卡死
  async function pending() {
    try {
      const r = await fetch("/api/feedback?scope=mine&status=wait,live", { cache: "no-store", headers: { Accept: "application/json" } });
      if (!r.ok) return null;
      const d = await r.json();
      const items = (d && Array.isArray(d.items)) ? d.items : [];
      return { live: items.filter((x) => x.status === "live"), wait: items.filter((x) => x.status === "wait" && x.spec) };
    } catch (e) { return null; }
  }

  /* ---------- 排时间 ---------- */
  function schedule(range) {
    clearTimeout(timer);
    dueAt = Date.now() + rand(range[0], range[1]);
    timer = setTimeout(tryPop, Math.max(600, dueAt - Date.now()));
  }
  function idle() { clearTimeout(timer); timer = 0; dueAt = 0; shownAt = 0; }   // 没有待办 / 被关掉了：不再计时
  function pickSpot() {
    const all = window.innerWidth < 720 ? ["br"] : SPOTS;                       // 窄屏只从右下角冒出来
    const c = all.filter((s) => s !== lastSpot);
    return pick(c.length ? c : all);
  }
  function insets() {
    const d = { left: 0, right: 0, bottom: 0, top: 0 };
    try { if (typeof HOST.insets === "function") Object.assign(d, HOST.insets()); } catch (e) {}
    d.left = Math.max(0, Math.min(window.innerWidth - 330, Number(d.left) || 0));
    d.right = Math.max(0, Math.min(window.innerWidth - 330, Number(d.right) || 0));
    d.bottom = Math.max(0, Math.min(window.innerHeight - 330, Number(d.bottom) || 0));
    d.top = Math.max(0, Math.min(window.innerHeight - 330, Number(d.top) || 0));       // 猫自己不用（它只从下面和两边冒）；猫头往上拖，拖不过顶栏
    return d;
  }

  // 工作台每次取回待办数都转交到这里
  function count(r) {
    const wait = Number(r && r.mine && r.mine.wait) || 0, live = Number(r && r.mine && r.mine.live) || 0;
    const grew = wait + live > counts.wait + counts.live;
    counts = { wait, live };
    if (!(wait + live)) { hide(); return idle(); }
    if (user && blocked()) { hide(); return idle(); }
    if (showing) return;                                    // 正在屏幕上：等它走的时候再排下一次
    if (grew && shownAt) return schedule(T.fresh);          // 有新的等上了：很快再来一次
    if (!timer && !dueAt) schedule(T.first);                // 已排好时间的照旧
  }

  async function tryPop() {
    timer = 0;
    if (document.hidden) { dueAt = 0; return; }             // 后台标签页里不冒；切回来时 visibilitychange 会重新排
    if (typeof HOST.feedbackActive === "function" && HOST.feedbackActive()) return schedule(T.skip);
    if (Date.now() - (Number(read("shown")) || 0) < T.share) return schedule(T.again);   // 这个人另一个标签页里一分钟内刚冒过：这边不重复冒
    await attempt(pickSpot());
    if (showing) { try { localStorage.setItem(key("shown"), String(Date.now())); } catch (e) {} }
    if (!user || blocked()) return idle();
    if (!showing) schedule(T.again);                        // 没什么等人处理的：过一阵再看一眼（管理员可能刚写完确认卡）
  }

  async function attempt(where) {
    if (!(await ensureUser()) || blocked()) return false;
    return pop(where || pickSpot());
  }

  /* ---------- 这一次出场 ---------- */
  const V = { on: false, leaving: false, phase: "", spot: "", side: false, flip: false, tx: 0, ty: 0, w: 0, h: 0, rl: 0, rt: 0, hinted: false, line0: null, short: false,
    bubbleOn: false, bubbleShown: false, bubbleLeft: 0, bubbleAge: 0, bubbleAt: 0, loafLeft: 0, visit: 0, dropped: false, thrown: false, exitSide: false, exitX: 0, taps: 0 };

  async function pop(where) {
    const p = await pending();
    if (!p || !(p.live.length + p.wait.length)) return false;
    build();
    fillBubble(p);
    start(where);
    return true;
  }
  function fillBubble(p) {
    const live = p.live.length, wait = p.wait.length, first = p.live[0] || p.wait[0];
    root.dataset.url = "/feedback?tab=" + (live ? "accept" : "mine") + "&id=" + encodeURIComponent(String(first.id));
    bubble.querySelector(".fcp-title").textContent =
      live && wait ? live + " 条已上线等你验收，" + wait + " 条确认卡等你点头"
      : live ? (live > 1 ? live + " 条意见已经上线，等你验收" : "您提的意见上线啦，等你验收")
      : (wait > 1 ? wait + " 条需求确认卡等你确认" : "需求确认卡写好了，等您确认");
    bubble.querySelector(".fcp-line").textContent = pick(live && wait ? LINES.both : live ? LINES.live : LINES.wait);
    bubble.querySelector(".fcp-item").textContent = "「" + cut(first.title, 40) + "」" + (live && first.liveNote ? "：" + cut(first.liveNote, 60) : "");
  }
  function start(where) {
    const d = insets();
    root.style.setProperty("--il", d.left + "px");
    root.style.setProperty("--ir", d.right + "px");
    root.style.setProperty("--ib", d.bottom + "px");
    root.dataset.spot = where;
    root.classList.remove("has-bubble", "is-drag", "is-nudge", "is-out");
    root.classList.add("is-on");
    V.w = root.clientWidth; V.h = root.clientHeight;
    const rr = root.getBoundingClientRect(); V.rl = rr.left; V.rt = rr.top;
    spot = where; V.spot = where;
    V.side = where === "r" || where === "l";
    V.flip = where === "r";                                             // 从右边探头时左右翻过来，尾巴留在画面里
    V.tx = V.side ? (where === "r" ? V.w - PEEK : PEEK) : (where === "br" ? V.w - 107 : 107);
    V.ty = V.side ? clamp((where === "r" ? 0.44 : 0.38) * V.h + 155, 290, V.h - 24) : V.h;
    V.on = true; V.leaving = false; V.bubbleOn = true; V.bubbleShown = false; V.bubbleLeft = T.stay; V.loafLeft = T.loaf; V.visit = 0; V.dropped = false; V.thrown = false; V.taps = 0;
    V.hinted = false; V.line0 = null; V.short = false;
    resetSim();
    S.x = V.tx; S.y = V.side ? V.ty : V.h + 150;
    if (V.side) S.posX.set(where === "r" ? V.w + 190 : -190);
    S.mode = "enter"; S.modeT = 0;
    V.phase = "enter";
    E.flip.setAttribute("transform", V.flip ? "translate(200 0) scale(-1 1)" : "");
    releaseDrag();
    clearTimeout(leaveTimer);
    clearFx();
    hovered = false;
    showing = true; lastSpot = spot; shownAt = Date.now();
    syncDock();                                                         // 猫自己出场了：右下角的猫头先收起
    clearTimeout(timer); timer = 0; dueAt = 0;                         // 走的时候再排下一次
    loop();
  }
  function arrive() {                                                   // 进场动作演完
    if (S.mode !== "enter") return;
    S.mode = V.side ? "peek" : "ground"; S.modeT = 0;
    V.phase = "visit";
    V.bubbleAt = S.clock + 260;
    S.nextAct = S.clock + 1600 + Math.random() * 2000;
    S.lastInput = S.clock;
  }
  function land(speed) {                                                // 落地：压扁一下、轻轻弹起、冒灰
    S.sq.kick(speed > 700 ? 4.6 : 1.6 + speed / 260);
    S.hop.kick(-Math.min(110, 30 + speed / 9));
    dust(speed > 500 ? 2 : 1);
  }
  function settle() {                                                   // 拖完落定了：气泡还在时间里就重新摆出来
    V.side = false; V.tx = S.x;
    if (V.bubbleOn) showBubble();
    touched();
  }
  function showBubble() {
    V.bubbleShown = true; V.bubbleAge = 0;
    if (V.phase === "loaf") V.phase = "visit";
    placeBubble();
    root.classList.add("has-bubble");
  }
  function hideBubble(keep) {                                           // keep = 只是先收起来（拖着的时候），时间没走完
    V.bubbleShown = false;
    root.classList.remove("has-bubble", "is-nudge");
    if (!keep) V.bubbleOn = false;
    if (!keep && V.on && !V.leaving) {                                   // 气泡收下了：猫撇一眼、打个哈欠，自己待着
      V.phase = "loaf"; V.loafLeft = V.short ? 6000 : T.loaf;
      if (S.mode === "ground" || S.mode === "peek") startAct(pick(["look", "yawn", "tilt", "slowBlink"]));
    }
  }
  function touched() {                                                  // 有人逗它：小动作停掉，多留一会儿
    S.lastInput = S.clock;
    S.act = null;
    if (V.on && !V.leaving) V.loafLeft = Math.max(V.loafLeft, T.play);
  }

  function leave(reason) {                                              // 走：地上的是跳起来往下掉出画面，贴边的是缩回去
    if (!V.on || V.leaving) return;
    V.leaving = true; showing = false; hovered = false;
    V.phase = "exit";                                                     // 从「气泡收了、自己待着」走的时候也要换掉，不然主循环每帧都当成「待够了」提前返回，退场动作走不了
    releaseDrag();
    hideBubble();
    root.classList.remove("is-drag");
    clearTimeout(leaveTimer);
    if (still.matches || reason === "hide") { leaveTimer = setTimeout(gone, 160); return; }
    V.exitSide = V.side && S.mode === "peek";
    V.exitX = V.exitSide ? (V.spot === "r" ? V.w + 200 : -200) : 0;
    V.thrown = false;
    S.mode = "exit"; S.modeT = 0;
    S.sq.kick(1.4);
    leaveTimer = setTimeout(gone, 1600);                                // 兜底：怎么都得走掉
    schedule(reason === "later" ? T.later : T.again);
  }
  let leaveTimer = 0;
  function gone() {
    clearTimeout(leaveTimer);
    V.on = false; V.leaving = false; showing = false; V.phase = "";
    if (root) root.classList.remove("is-on", "has-bubble", "is-drag");
    clearFx();
    syncDock();                                                         // 猫走了：右下角的猫头回来
  }
  function hide() {                                                     // 立刻收掉（待办清零、被关掉）
    releaseDrag();
    gone();
  }

  /* ---------- 猫身上会动的量 ---------- */
  const S = {
    clock: 0, elapsed: 0, breath: 0, tail: 0,
    x: 0, y: 0, vx: 0, vy: 0, mode: "ground", modeT: 0,
    sq: new Spring(3, 0.38), hop: new Spring(2.4, 0.5), tilt: new Spring(1.9, 0.72), face: new Spring(2.9, 0.9),
    gx: new Spring(9.5, 1), gy: new Spring(9.5, 1), perk: new Spring(5.2, 0.36), cur: new Spring(3.2, 0.7),
    cross: new Spring(3, 0.7), scruff: new Spring(2.4, 0.72), swing: new Spring(1.5, 0.32), recoil: new Spring(2.2, 0.5), meowS: new Spring(3.2, 0.5),
    posX: new Spring(2.6, 0.6), posY: new Spring(2.6, 0.55),
    blink: 0, blinking: false, nextBlink: 2.6, blinkVal: 0, blinks: 0, boopOn: false, shake: 0, twL: 0, twR: 0,   // blinks：眨完了几次（给检查脚本数数用）
    squint: 0, happy: 0, pet: 0, chinE: 0, chin: 0, crossEye: 0, dizzy: 0, dizzyPh: 0, glance: 0, huff: -1,
    curUntil: -1e9, boopUntil: -1e9, boopAt: 0, sneezed: false, dizzyUntil: -1e9, crossUntil: -1e9, thump: 0, slammed: 0,
    dragVX: 0, dragVY: 0, act: null, nextAct: 0, kneadPh: 0, lastInput: 0, nextHeart: 0, nextTap: 0, pokes: [], tailPts: [], stars: null,
    fx: [], stroke: 0, lastPt: null, hoverAt: 0,
  };
  const A = { flick: 0, groom: 0, lick: 0, pressL: 0, pressR: 0, groomBob: 0, yawn: 0, stretch: 0, knead: 0, slow: 0, air: 0, mouth: 0, thumpLift: 0,
    pawL: [0, 0, 0], pawR: [0, 0, 0] };                                 // 平滑过的小动作幅度
  const M = { x: 0, y: 0, gx: 0, gy: 0, samples: [], lastS: null };      // 鼠标：位置、换算成的视线目标、最近的速度样本
  const ACT = { tilt: 1900, ear: 460, slowBlink: 1450, look: 2100, tail: 1100, groom: 3400, knead: 3800, yawn: 2500, stretch: 2700, tap: 1500 };
  let drag = null, sd = { dir: 0, times: [] };

  function resetSim() {
    for (const k of ["sq", "hop", "tilt", "face", "gx", "gy", "perk", "cur", "cross", "scruff", "swing", "recoil", "meowS", "posX", "posY"]) S[k].set(0);
    Object.assign(S, { elapsed: 0, vx: 0, vy: 0, modeT: 0, blink: 0, blinking: false, nextBlink: 2.2, blinkVal: 0, blinks: 0, shake: 0, twL: 0, twR: 0, squint: 0, happy: 0, pet: 0, chinE: 0, chin: 0, crossEye: 0, dizzy: 0, glance: 0,
      curUntil: -1e9, boopUntil: -1e9, sneezed: false, dizzyUntil: -1e9, crossUntil: -1e9, thump: 0, slammed: 0, dragVX: 0, dragVY: 0, act: null, kneadPh: 0, pokes: [], stroke: 0, lastPt: null });
    for (const k of ["flick", "groom", "lick", "pressL", "pressR", "groomBob", "yawn", "stretch", "knead", "slow", "air", "mouth", "thumpLift"]) A[k] = 0;
    A.pawL = [0, 0, 0]; A.pawR = [0, 0, 0];
    sd = { dir: 0, times: [] };
    M.samples = []; M.lastS = null; M.gx = 0; M.gy = 0;
  }
  function startAct(kind) {
    const dur = ACT[kind] || 1500, a = { kind, t0: S.clock, dur, side: Math.random() < 0.5 ? -1 : 1 };
    if (kind === "ear") { if (a.side < 0) S.twL = 1; else S.twR = 1; }
    if (kind === "tap") a.beat = -1;
    S.act = a;
    S.nextAct = S.clock + dur + 1800 + Math.random() * 2600;
  }

  function move(dt) {
    const W = V.w, H = V.h, floor = H, m = S.mode;
    if (m === "enter") {
      S.modeT += dt;
      const t = S.modeT;
      if (still.matches) { S.x = V.tx; S.y = V.ty; arrive(); }
      else if (V.side) {
        S.x = S.posX.step(V.tx, dt); S.y = V.ty;
        if ((t > 0.7 && Math.abs(S.posX.v) < 40) || t > 1.6) arrive();
      } else {
        S.x = V.tx;
        if (t < 0.8) S.y = floor + (t < 0.45 ? mix(150, 84, ss(0, 1, t / 0.45)) : 84 + Math.sin((t - 0.45) * 9) * 1.5);
        else {
          if (!V.dropped) { V.dropped = true; S.posY.set(S.y); S.posY.kick(-60); }
          const before = S.y;
          S.y = S.posY.step(floor, dt);
          if (before > floor && S.y <= floor) land(900);               // 第一次碰到地面
          if (t > 1.75) arrive();
        }
      }
    } else if (m === "peek") {
      S.x = damp(S.x, V.tx + (hovered && !still.matches ? (V.spot === "r" ? -14 : 14) : 0), 10, dt); S.y = V.ty;
    } else if (m === "drag") {
      const tx = clamp(drag ? drag.tx : S.x, 30, W - 30), ty = clamp(drag ? drag.ty : S.y, 150, floor);
      const k = still.matches ? 1 : 1 - Math.exp(-30 * dt);
      const nx = mix(S.x, tx, k), ny = mix(S.y, ty, k);
      if (dt > 0) {
        const vx = clamp((nx - S.x) / dt / 900, -2.8, 2.8), vy = clamp((ny - S.y) / dt / 900, -2.8, 2.8);
        S.dragVX = S.dragVX * 0.4 + vx * 0.6; S.dragVY = S.dragVY * 0.4 + vy * 0.6;
        shake(vx, vy);
      }
      S.x = nx; S.y = ny;
    } else if (m === "fall") {
      S.vy += 2600 * dt; S.vx *= Math.exp(-1.8 * dt);                  // 横着飞的那点劲儿很快散掉，不至于滑出老远
      S.x = clamp(S.x + S.vx * dt, 30, W - 30); S.y += S.vy * dt;
      if (S.y >= floor) {
        S.y = floor;
        if (Math.abs(S.vy) > 300) { land(Math.abs(S.vy)); S.vy = -S.vy * 0.3; S.vx *= 0.4; }
        else { S.vy = 0; S.vx = 0; S.mode = "ground"; settle(); }
      }
    } else if (m === "exit") {
      S.modeT += dt;
      if (V.exitSide) { S.x = damp(S.x, V.exitX, 13, dt); S.y = V.ty; if (Math.abs(S.x - V.exitX) < 3) gone(); }
      else if (still.matches) gone();
      else if (S.modeT > 0.14) {
        if (!V.thrown) { V.thrown = true; S.vy = -470; S.vx = 0; S.y = floor; }
        S.vy += 2600 * dt; S.y += S.vy * dt;
        if (S.y > floor + 210) gone();
      } else S.y = floor;
    } else { S.x = V.tx; S.y = floor; }
  }
  // 拎着来回晃：2.4 秒内换向 3 次就晕
  function shake(vx, vy) {
    const v = Math.abs(vx) > Math.abs(vy) ? vx : vy, s = v > 0.35 ? 1 : v < -0.35 ? -1 : 0;
    if (!s) return;
    if (sd.dir && s !== sd.dir) {
      sd.times = sd.times.filter((t) => S.clock - t <= 2400); sd.times.push(S.clock);
      if (sd.times.length >= 3) { sd.times = []; S.dizzyUntil = S.clock + 3800; S.tilt.kick((Math.random() < 0.5 ? -1 : 1) * 1.45); }
    }
    sd.dir = s;
  }

  function update(dt) {
    dt = Math.min(dt, 0.05);
    if (dt <= 0 || !V.on) return;
    S.clock += dt * 1000; S.elapsed += dt;
    const now = S.clock, calm = still.matches, dragging = S.mode === "drag";
    S.breath = (S.breath + dt * (calm ? 0 : 2.1)) % TAU;
    S.tail = (S.tail + dt * (0.9 + S.squint * 1.8 + Math.min(1, S.cur.x) * 1.2)) % TAU;

    // 计时：气泡挂 18 秒收起，猫再待一会儿；鼠标停着、拖着的时候不算
    if (V.phase === "visit" || V.phase === "loaf") {
      V.visit += dt * 1000;
      if (!hovered && !dragging) {
        if (V.bubbleOn) { V.bubbleLeft -= dt * 1000; V.bubbleAge += dt * 1000; if (V.bubbleLeft <= 0) hideBubble(); }
        else if (V.phase === "loaf") { V.loafLeft -= dt * 1000; if (V.loafLeft <= 0) return leave("auto"); }
      }
      if (V.visit > T.max && !dragging) return leave("auto");
    }

    move(dt);
    const live = V.on && !V.leaving, sc0 = clamp(S.scruff.x, 0, 1);

    // 被拎起来：后颈被抓住，身体垂着晃
    S.scruff.step(dragging || drag ? 1 : 0, dt);                        // 按住没拖也是被拎起来的样子
    S.dragVX *= Math.exp(-5.5 * dt);
    S.swing.step(dragging ? clamp(-S.dragVX * 1.05 + Math.sin(S.elapsed * 3.9) * 0.44, -2, 2) : 0, dt);

    // 晕：眼睛转圈、头晃
    const dizzyOn = now < S.dizzyUntil;
    S.dizzy = damp(S.dizzy, dizzyOn ? 1 : 0, dizzyOn ? 14 : 5.5, dt);
    if (S.dizzy > 0.004) S.dizzyPh = (S.dizzyPh + dt * (7.2 + S.dizzy * 3.6)) % TAU;

    // 戳鼻子：斗鸡眼，0.42 秒时打个小喷嚏、脑袋抖一抖
    const boopOn = now < S.boopUntil && !dragging;
    S.boopOn = boopOn;
    const be = boopOn ? (now - S.boopAt) / 1000 : -1;
    S.crossEye = boopOn && be < 1.62 ? Math.sin(Math.min(1, be / 0.08) * Math.PI / 2) * (1 - Math.max(0, (be - 1.18) / 0.44)) : 0;
    let shakeAmt = 0;
    S.shake = 0;
    if (boopOn && be >= 0.42) {
      if (!S.sneezed) { S.sneezed = true; S.sq.kick(2.6); puffs(); }
      if (be < 0.84) shakeAmt = Math.sin((be - 0.42) * 44) * 0.2 * (1 - (be - 0.42) / 0.42);
      S.shake = shakeAmt;
    }

    // 生气（戳尾巴 3 下）：飞机耳 + 尾巴拍地 3 下
    const crossOn = now < S.crossUntil;
    S.cross.step(crossOn ? 1 : 0, dt);
    const cross = clamp(S.cross.x, 0, 1);
    let liftT = 0;
    if (crossOn && cross > 0.08 && S.mode === "ground") {
      const prev = S.thump;
      S.thump += dt * 2.55;
      const beat = Math.floor(S.thump), u = S.thump - beat;
      if (beat % 4 !== 3) {
        liftT = u < 0.58 ? ss(0, 0.58, u) : u < 0.72 ? 1 - Math.pow((u - 0.58) / 0.14, 2) : 0;
        const slam = beat + 0.72;
        if (prev < slam && S.thump >= slam) { S.sq.kick(2.2); dust(1); }
      }
    }
    A.thumpLift = damp(A.thumpLift, liftT, 30, dt);

    // 挠下巴：抬起下巴眯眼、冒爱心
    S.chinE = Math.max(0, S.chinE - dt * (hovered ? 0.2 : 0.95));
    const chinOn = S.chinE > 0.22 && !dragging && !crossOn;
    S.chin = damp(S.chin, chinOn ? 1 : 0, 10, dt);
    if (chinOn && S.chin > 0.42 && now >= S.nextHeart) { S.nextHeart = now + 440 + Math.random() * 240; heart(100 + (Math.random() < 0.5 ? -1 : 1) * (34 + Math.random() * 12), 56); }

    // 戳尾巴：尾巴缩到身边、斜眼瞄它
    S.recoil.step(0, dt);
    S.glance = damp(S.glance, now < S.glanceUntil && !dragging && !crossOn ? 1 : 0, 12, dt);

    // 好奇：鼠标在旁边晃得快，瞳孔放大、耳朵竖起
    const curOn = now < S.curUntil && !dragging && !boopOn && !crossOn;
    S.cur.step(curOn ? 1 : 0, dt);
    const cur = clamp(S.cur.x, 0, 1);

    // 摸：眯眼、脸红、呼噜呼噜地轻轻抖；停在上面不动也会笑，但只有蹭才冒爱心
    S.pet = Math.max(0, S.pet - dt * (hovered ? 0.22 : 1.15));
    const squintOn = (S.pet > 0.3 || S.chin > 0.25 || A.knead > 0.3) && !crossOn && !dragging && !boopOn && !dizzyOn;
    S.squint = damp(S.squint, squintOn ? 1 : 0, 12, dt);
    const happyOn = (hovered && now - S.hoverAt > 300 && !crossOn && !dragging && !boopOn) || squintOn;
    S.happy = damp(S.happy, happyOn ? 1 : 0, 10, dt);
    if (S.squint > 0.42 && S.chin < 0.2 && now >= S.nextHeart) { S.nextHeart = now + 520 + Math.random() * 260; heart(100 + (Math.random() < 0.5 ? -1 : 1) * (30 + Math.random() * 14), 50); }

    // 眨眼：一次 0.17 秒，隔 2.8–6.4 秒；盯着快动的鼠标时不眨
    if (calm) S.nextBlink = 1e9;
    else {
      if (curOn && S.elapsed >= S.nextBlink - 0.2) S.nextBlink = S.elapsed + 0.6;
      if (!S.blinking && S.elapsed >= S.nextBlink) { S.blinking = true; S.blink = 0; }
      if (S.blinking) { S.blink += dt * 12; if (S.blink >= 2) { S.blinking = false; S.blink = 0; S.blinks++; S.nextBlink = S.elapsed + (Math.random() < 0.18 ? 0.28 : 2.8 + Math.random() * 3.6); } }   // 偶尔连着眨两下
    }
    S.blinkVal = S.blinking ? 1 - Math.abs(S.blink - 1) : 0;

    // 小动作：闲一会儿随机来一个；气泡挂着 9 秒没人理，伸爪子拍拍它
    if (S.act && now > S.act.t0 + S.act.dur) S.act = null;
    if (!S.act && live && !calm && !dragging && S.pet < 0.15 && !crossOn && !curOn && (S.mode === "ground" || S.mode === "peek")
      && now >= S.nextAct && now - S.lastInput > 1500) {
      const idle = now - S.lastInput;
      const pool = idle > 7500 ? ["tilt", "ear", "slowBlink", "look", "tail", "groom", "groom", "stretch", "knead", "yawn"] : ["tilt", "tilt", "ear", "slowBlink", "look", "tail"];
      startAct(pick(pool));
    }
    // 气泡挂了 9 秒、最近也没人逗它：伸爪子拍拍气泡（一次出场最多拍两回）
    if (V.bubbleOn && V.bubbleAge > 9000 && now - S.lastInput > 3500 && !S.act && !dragging && V.taps < 2 && now >= S.nextTap && S.mode === "ground") {
      V.taps++; S.nextTap = now + 5200; startAct("tap");
    }

    // —— 这一帧各个部位想去哪（目标值；最后都过弹簧或平滑，不会跳）——
    const a = S.act, u = a ? clamp((now - a.t0) / a.dur, 0, 1) : 0, env = a ? ss(0, 0.25, u) * (1 - ss(0.7, 1, u)) : 0, s = a ? a.side : 1;
    let tiltT = 0, hyT = 0, closeT = 0, mouthT = 0, perkT = 0, flick = 0, faceT = 0;
    let gazeTX = M.gx, gazeTY = M.gy;
    if (S.mode === "enter" && !V.side && S.modeT > 0.45 && S.modeT < 0.82) {       // 从下边探头时左右张望一下
      const k = Math.sin((S.modeT - 0.45) / 0.37 * Math.PI);
      gazeTX = k * 0.9; gazeTY = -0.1;
    }
    let groom = 0, lick = 0, pressL = 0, pressR = 0, bob = 0, yawn = 0, stretch = 0, knead = 0, slow = 0, gp = null;
    let pl = [0, 0, 0], pr = [0, 0, 0];
    if (a) {
      if (a.kind === "tilt") { tiltT += s * 0.19 * env; gazeTY -= 0.1 * env; }
      else if (a.kind === "look") { gazeTX = mix(gazeTX, s * 0.85, env); gazeTY = mix(gazeTY, -0.22, env); faceT += s * 5.5 * env; tiltT += s * 0.05 * env; }
      else if (a.kind === "slowBlink") slow = 0.92 * Math.sin(u * Math.PI);
      else if (a.kind === "tail") flick = Math.sin(u * TAU) * 7.5;
      else if (a.kind === "yawn") {
        yawn = ss(0.06, 0.34, u) * (1 - ss(0.68, 0.94, u));
        closeT = Math.max(closeT, Math.min(1, yawn * 1.45)); mouthT = Math.max(mouthT, yawn); hyT -= 6 * yawn; perkT -= 0.26 * yawn;
        if (u > 0.82 && u < 0.96) tiltT += Math.sin((u - 0.82) * 58) * 0.08 * (1 - (u - 0.82) / 0.14);
      } else if (a.kind === "stretch") {
        stretch = ss(0.06, 0.28, u) * (1 - ss(0.74, 0.96, u));
        closeT = Math.max(closeT, Math.min(1, stretch * 1.25)); hyT -= 5 * stretch; perkT -= 0.22 * stretch;
      } else if (a.kind === "knead") {
        knead = ss(0, 0.14, u) * (1 - ss(0.84, 1, u));
        S.kneadPh = (S.kneadPh + dt * 4.4) % TAU;
      } else if (a.kind === "groom") {
        // 舔爪洗脸：爪子凑到嘴边舔两下，再抹两把脸（碰到耳朵把耳朵压一下），最后一颗小星星
        groom = ss(0, 0.14, u) * (1 - ss(0.86, 1, u));
        const dir = s < 0 ? 1 : -1;
        gp = [14 * dir, -44, 38 * dir];
        closeT = Math.max(closeT, 0.85 * groom);
        if (u >= 0.12 && u < 0.44) {
          const beat = Math.sin((((u - 0.12) / 0.32) * 2 % 1) * Math.PI);
          lick = beat; bob = beat * 0.45; tiltT += s * 0.13;
          gazeTX = mix(gazeTX, 0.15 * dir, groom); gazeTY = mix(gazeTY, 0.75, groom);
        } else if (u >= 0.44 && u < 0.84) {
          const frac = ((u - 0.44) / 0.40) * 2 % 1, contact = Math.sin(ss(0.18, 0.78, frac) * Math.PI);
          if (s < 0) pressL = contact; else pressR = contact;
          gp = [10 * dir + 6 * dir * frac, -64 - 8 * contact, 60 * dir];
          tiltT += s * (-0.10 + Math.sin(frac * Math.PI) * 0.18);
        } else if (u >= 0.84 && !a.spark) {
          a.spark = true;
          sparkle(100 + s * 44, 30); sparkle(100 + s * 56, 48, 0.8);
        }
      } else if (a.kind === "tap") {
        const dir = root.dataset.bside === "left" ? -1 : 1;              // 气泡在哪边就伸哪只爪
        const ph = u * 3, raise = Math.sin((ph % 1) * Math.PI) * ss(0, 0.08, u) * (1 - ss(0.92, 1, u));
        const paw = [26 * dir * raise, -30 * raise, 28 * dir * raise];
        if (dir < 0) pl = paw; else pr = paw;
        gazeTX = mix(gazeTX, 0.9 * dir, raise); gazeTY = mix(gazeTY, -0.6, raise);
        tiltT += 0.07 * dir * raise;
        if (Math.floor(ph) !== a.beat && raise > 0) {
          a.beat = Math.floor(ph);
          root.classList.remove("is-nudge"); void root.offsetWidth; root.classList.add("is-nudge");
        }
      }
    }
    A.flick = damp(A.flick, flick, 18, dt); A.groom = damp(A.groom, groom, 12, dt); A.lick = damp(A.lick, lick, 18, dt);
    A.pressL = damp(A.pressL, pressL, 16, dt); A.pressR = damp(A.pressR, pressR, 16, dt); A.groomBob = damp(A.groomBob, bob, 14, dt);
    A.yawn = damp(A.yawn, yawn, 12, dt); A.stretch = damp(A.stretch, stretch, 8, dt); A.knead = damp(A.knead, knead, 9, dt); A.slow = damp(A.slow, slow, 20, dt);
    A.mouth = damp(A.mouth, mouthT, 16, dt);
    A.air = damp(A.air, S.mode === "fall" ? 1 : 0, 10, dt);
    S.meowS.step(0, dt);
    for (let i = 0; i < 3; i++) {
      A.pawL[i] = damp(A.pawL[i], (gp && s < 0 ? gp[i] : pl[i]), 14, dt);
      A.pawR[i] = damp(A.pawR[i], (gp && s > 0 ? gp[i] : pr[i]), 14, dt);
    }

    // 视线：平时跟着鼠标；瞪尾巴、生气、被拖着的时候改看别处
    if (S.glance > 0.05) { gazeTX = mix(gazeTX, 0.92, S.glance * 0.85); gazeTY = mix(gazeTY, 0.35, S.glance * 0.6); }
    if (cross > 0.05) gazeTX = mix(gazeTX, S.huff * 0.72, cross * 0.62);
    if (dragging) { gazeTX = mix(gazeTX, clamp(S.dragVX / 1.4, -1, 1), 0.6); gazeTY = mix(gazeTY, clamp(S.dragVY / 1.4, -1, 1) - 0.2, 0.6); }
    S.gx.step(clamp(gazeTX, -1.05, 1.05), dt); S.gy.step(clamp(gazeTY, -1.05, 1.05), dt);
    S.face.step(S.gx.x * (5.2 + cur * 3.8) * (1 - cross * 0.75) + faceT, dt);       // 脸比瞳孔慢一拍
    tiltT += cur * 0.16 * S.gx.x + (S.chin > 0.05 ? Math.sin(S.elapsed * 3.4) * 0.1 * S.chin : 0)
      + (S.dizzy > 0.01 ? Math.sin(S.elapsed * 4.4) * 0.21 * S.dizzy : 0) - sc0 * S.swing.x * 0.16
      + A.knead * Math.sin(S.kneadPh) * 0.1 + (S.mode === "enter" && !V.side ? 0.1 : 0);
    S.tilt.step(tiltT, dt);                                                       // 头再慢一拍
    perkT += 0.16 * cur + 0.14 * (S.mode === "peek" ? 0.4 + 0.6 * (hovered ? 1 : 0) : 0) + (S.mode === "enter" ? 0.18 : 0)
      + 0.12 * A.air - 0.18 * S.squint - 0.58 * cross - 0.22 * sc0 - 0.28 * S.dizzy - 0.26 * A.yawn - 0.22 * A.stretch;
    if (!dragging && Math.hypot(M.x - V.rl - S.x, M.y - V.rt - (S.y - 84)) < 150) perkT += 0.12;   // 鼠标凑近：耳朵先竖起来
    S.perk.step(perkT, dt);
    if (S.twL > 0) S.twL = Math.max(0, S.twL - dt * 8);
    if (S.twR > 0) S.twR = Math.max(0, S.twR - dt * 8);
    S.sq.step((-cur * 0.1 - A.yawn * 0.08 - A.stretch * 0.12 - sc0 * 0.08 - A.air * 0.08), dt);
    S.hop.step(0, dt);

    renderFx(dt);
    if (!V.bubbleShown && V.bubbleOn && !V.leaving && now >= V.bubbleAt && S.mode !== "enter" && S.mode !== "drag" && S.mode !== "fall") showBubble();   // 松手后等落地站稳再摆出来，不跟着猫一起掉
  }

  /* ---------- 画：把上面那些量写到猫身上 ---------- */
  function draw() {
    if (!root || !V.on) return;
    unit.style.transform = "translate3d(" + S.x.toFixed(2) + "px," + S.y.toFixed(2) + "px,0)";
    const cur = clamp(S.cur.x, 0, 1), sc = clamp(S.scruff.x, 0, 1), cross = clamp(S.cross.x, 0, 1);
    const sq = clamp(S.sq.x, -0.6, 0.6), st = A.stretch, air = A.air, hop = S.hop.x, sw = S.swing.x;
    const purr = S.squint * 0.004 * Math.sin(S.elapsed * 42) + A.knead * 0.005 * Math.sin(S.kneadPh * 2);
    const b = (still.matches ? 0 : 0.011 * Math.sin(S.breath)) + purr;                 // 呼吸：身体一点点起伏
    const sx = (1 + sq * 0.55) * (1 - st * 0.06) * (1 - sc * 0.04), sy = (1 - sq * 0.5) * (1 + st * 0.13) * (1 + sc * 0.05) * (1 - air * 0.03);
    E.rig.setAttribute("transform", "translate(0 " + hop.toFixed(2) + ") translate(100 182) scale(" + sx.toFixed(4) + " " + sy.toFixed(4) + ") translate(-100 -182)");
    E.body.setAttribute("transform", "translate(100 182) scale(" + (1 - b * 0.5).toFixed(4) + " " + (1 + b).toFixed(4) + ") translate(-100 -182)");
    // 地上的影子：离地越高越小越淡
    const lift = Math.max(0, (V.h - S.y) / K - Math.min(0, hop));
    E.shadow.style.transform = "translate(-50%,-50%) scale(" + (clamp(1 - lift / 260, 0.35, 1.1) * sx).toFixed(3) + ",1)";
    E.shadow.style.opacity = (V.side ? 0 : 0.9 * clamp(1 - lift / 220, 0, 1)).toFixed(3);

    E.head.setAttribute("transform", "translate(" + (S.face.x * 0.35).toFixed(2) + " " + (-b * 75 - S.chin * 3.5 - A.yawn * 2.5 - A.groom * A.groomBob * 2.2).toFixed(2) + ") rotate(" + ((S.tilt.x + S.shake) * 57.2958).toFixed(2) + " 100 116)");
    E.face.setAttribute("transform", "translate(" + S.face.x.toFixed(2) + " " + (-S.chin * 2.5).toFixed(2) + ")");
    const pk = clamp(S.perk.x, -1, 1);
    E.earL.setAttribute("transform", "rotate(" + (pk * 14 + Math.sin(S.twL * Math.PI) * 13 - A.pressL * 34).toFixed(2) + " 75 45)");
    E.earR.setAttribute("transform", "rotate(" + (-pk * 14 - Math.sin(S.twR * Math.PI) * 13 + A.pressR * 34).toFixed(2) + " 125 45)");

    // 眼睛：睁开的大小 = 1 − 眨眼 / 眯眼 / 打哈欠 / 洗脸时的闭眼；眯眼笑和闭眼是两条弧线
    const closed = Math.max(S.blinkVal, S.squint * 0.85, A.slow, Math.min(1, A.yawn * 1.45), Math.min(1, A.stretch * 1.25), Math.min(0.85, A.groom * 0.95));
    const happy = (S.happy > 0.5 || S.squint > 0.38 || S.chin > 0.36 || A.knead > 0.4) && S.blinkVal < 0.3 && S.dizzy < 0.3 && cross < 0.5 && !S.boopOn;
    const dizzy = S.dizzy > 0.5;
    const showEye = (S.dizzy > 0.05 ? 0 : closed) < 0.86 && !happy;         // 晕的时候眼睛睁着，瞳孔换成转圈
    const eh = (1 + cur * 0.09 + sc * 0.13) * Math.max(1 - (S.dizzy > 0.05 ? 0 : closed), 0.05), ew = 1 + cur * 0.06 + sc * 0.09;
    E.eyeL.setAttribute("transform", "translate(76 83) scale(" + ew.toFixed(4) + " " + eh.toFixed(4) + ") translate(-76 -83)");
    E.eyeR.setAttribute("transform", "translate(124 83) scale(" + ew.toFixed(4) + " " + eh.toFixed(4) + ") translate(-124 -83)");
    E.eyeL.setAttribute("opacity", showEye ? "1" : "0"); E.eyeR.setAttribute("opacity", showEye ? "1" : "0");
    E.happy.setAttribute("opacity", happy ? "1" : "0");
    E.shut.setAttribute("opacity", !happy && !dizzy && closed >= 0.86 ? "1" : "0");
    E.dizzyL.setAttribute("opacity", dizzy ? "1" : "0"); E.dizzyR.setAttribute("opacity", dizzy ? "1" : "0");
    E.dizzyL.setAttribute("transform", "translate(76 84) rotate(" + (S.dizzyPh * 57.2958).toFixed(1) + ") scale(1.15)");
    E.dizzyR.setAttribute("transform", "translate(124 84) rotate(" + (-S.dizzyPh * 57.2958).toFixed(1) + ") scale(1.15)");
    // 瞳孔：好奇 / 被拎着时放大，生气时眯成一条；跟着鼠标，戳鼻子时往中间挤
    const prx = (6.2 + cur * 4.2 + sc * 3.4) * (1 - cross * 0.34) / 6, pry = (8.8 + cur * 1.9 + sc * 2.2) * (1 - cross * 0.08) / 8.8;
    const maxX = Math.max(2.4, 15.5 - 6 * prx - 1.2), maxY = Math.max(2, 17.5 * eh - 11.5 * pry - 0.8);
    const gx = (V.flip ? -1 : 1) * S.gx.x, gy = S.gy.x, ce = S.crossEye;
    const pupA = dizzy ? "0" : "1";
    E.pupL.setAttribute("opacity", pupA); E.pupR.setAttribute("opacity", pupA);
    E.pupL.setAttribute("transform", "translate(76 85) translate(" + (mix(gx, 1, ce) * maxX).toFixed(2) + " " + (mix(gy, 0.48, ce) * maxY).toFixed(2) + ") scale(" + prx.toFixed(3) + " " + pry.toFixed(3) + ") translate(-76 -85)");
    E.pupR.setAttribute("transform", "translate(124 85) translate(" + (mix(gx, -1, ce) * maxX).toFixed(2) + " " + (mix(gy, 0.48, ce) * maxY).toFixed(2) + ") scale(" + prx.toFixed(3) + " " + pry.toFixed(3) + ") translate(-124 -85)");
    const lid = showEye ? clamp(Math.max(cross, S.glance * 0.45) * 1.3, 0, 1) : 0;      // 生气 / 警惕时压下来的上眼皮
    E.lidL.setAttribute("opacity", lid.toFixed(3)); E.lidR.setAttribute("opacity", lid.toFixed(3));
    const blush = 0.3 + 0.55 * clamp(Math.max(S.squint, S.chin * 1.15, A.knead * 0.85), 0, 1);
    E.blushL.setAttribute("opacity", blush.toFixed(3)); E.blushR.setAttribute("opacity", blush.toFixed(3));
    // 嘴：平时的 w 形；喵 / 打哈欠时张开；舔爪时伸出舌头
    const mo = clamp(Math.max(A.mouth, A.yawn * 1.1, S.meowS.x, A.lick * 0.5), 0, 1);
    E.mouth.setAttribute("opacity", (1 - clamp(mo * 1.8, 0, 1)).toFixed(3));
    E.mouthOpen.setAttribute("opacity", clamp(mo * 1.5, 0, 1).toFixed(3));
    E.mouthOpen.setAttribute("transform", "translate(100 111) scale(" + (0.5 + 0.5 * mo).toFixed(3) + " " + Math.max(0.05, mo).toFixed(3) + ") translate(-100 -111)");
    E.tongue.setAttribute("opacity", clamp(A.lick * 1.2, 0, 1).toFixed(3));
    E.bell.setAttribute("transform", "rotate(" + clamp(-sw * 9 + S.hop.v * 0.25 + Math.sin(S.breath) * 2, -28, 28).toFixed(2) + " 100 132)");
    // 爪子：平时并着；被拎着垂下来晃；踩奶时交替按；洗脸 / 拍气泡时伸出去
    const dl = [sw * 5 * sc, 15 * sc + Math.sin(S.elapsed * 4.6) * 2.2 * sc], dr = [-sw * 5 * sc, 15 * sc + Math.sin(S.elapsed * 4.6 + 1.9) * 2.2 * sc];
    const kl = -7 * Math.max(0, Math.sin(S.kneadPh)) * A.knead, kr = -7 * Math.max(0, -Math.sin(S.kneadPh)) * A.knead;
    paw(E.pawL, 72, A.pawL[0] + dl[0] - st * 10 - air * 8, A.pawL[1] + dl[1] + kl - st * 14, A.pawL[2] - sw * 13 * sc - st * 14);
    paw(E.pawR, 128, A.pawR[0] + dr[0] + st * 10 + air * 8, A.pawR[1] + dr[1] + kr - st * 14, A.pawR[2] + sw * 13 * sc + st * 14);
    tail();
  }
  function paw(el, px, x, y, r) { el.setAttribute("transform", "translate(" + x.toFixed(2) + " " + y.toFixed(2) + ") rotate(" + r.toFixed(2) + " " + px + " 160)"); }
  // 尾巴：休息时的 S 形，按权重把几种姿态的控制点混进去（开心翘起、被拎着垂下、被戳缩回、半空往上飘、生气拍地、伸懒腰发抖）
  function tail() {
    const cur = clamp(S.cur.x, 0, 1), sc = clamp(S.scruff.x, 0, 1), sw = S.swing.x, drift = Math.sin(S.tail) * 1.7;
    let c1x = 182, c1y = 164 + drift * 0.25, c2x = 196, c2y = 136 + drift * 0.45, ex = 184 + drift * 0.35 + A.flick * 0.4;
    let ey = 106 + drift + A.flick + Math.sin(S.elapsed * 14.5) * 2.6 * cur;
    const blend = (k, p) => { if (k <= 0.01) return; c1x += (p[0] - c1x) * k; c1y += (p[1] - c1y) * k; c2x += (p[2] - c2x) * k; c2y += (p[3] - c2y) * k; ex += (p[4] - ex) * k; ey += (p[5] - ey) * k; };
    blend(S.squint * 0.9, [176, 146, 188, 108, 166, 82]);
    blend(sc, [166, 188, 160 + sw * 8, 206, 150 + sw * 16, 216]);
    blend(clamp(S.recoil.x, 0, 1), [158, 180, 150, 192, 134, 178]);
    blend(A.air, [178, 150, 186, 116, 176, 90]);
    blend(A.stretch * 0.8, [172, 140, 186, 100, 166 + Math.sin(S.elapsed * 20) * 3, 78]);
    const lift = A.thumpLift * clamp(S.cross.x, 0, 1);
    blend(lift, [188, 150 - lift * 8, 200, 172 - lift * 62, 204, 178 - lift * 68]);
    E.tail.setAttribute("d", "M148 166 C" + c1x.toFixed(1) + " " + c1y.toFixed(1) + " " + c2x.toFixed(1) + " " + c2y.toFixed(1) + " " + ex.toFixed(1) + " " + ey.toFixed(1));
    S.tailPts.length = 0;                                                  // 记下尾巴经过的点，点尾巴时用
    for (const t of [0.22, 0.36, 0.5, 0.64, 0.78, 0.9, 1]) { const m = 1 - t; S.tailPts.push([m * m * m * 148 + 3 * m * m * t * c1x + 3 * m * t * t * c2x + t * t * t * ex, m * m * m * 166 + 3 * m * m * t * c1y + 3 * m * t * t * c2y + t * t * t * ey]); }
  }

  /* ---------- 小特效：爱心、灰、星星、喷嚏、喵、感叹号 ---------- */
  function node(tag, attrs) { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); return n; }
  function add(n, x, y, vx, vy, life, size, dust) { S.fx.push({ n, x, y, vx, vy, t: 0, life, s: size, dust }); E.fx.appendChild(n); }
  function heart(x, y) {
    add(node("path", { d: "M0 3.4C-1.4.8-5.2-1.2-5.2-4.1-5.2-6.6-2.7-7.6-.6-6.1L0-5.5.6-6.1C2.7-7.6 5.2-6.6 5.2-4.1 5.2-1.2 1.4.8 0 3.4Z", fill: "#ff6b8b" }), x, y,
      (Math.random() < 0.5 ? -1 : 1) * 9, -34 - Math.random() * 12, 1450, 0.95 + Math.random() * 0.3);
  }
  function dust(n) {
    for (let i = 0; i < n * 2; i++) {
      const s = i % 2 ? 1 : -1;
      add(node("circle", { r: 3.4, fill: "#c9c3b6" }), 100 + s * (30 + Math.floor(i / 2) * 14), 178, s * (30 + Math.random() * 16), -18 - Math.random() * 10, 440, 1, true);
    }
  }
  function sparkle(x, y, k) {
    add(node("path", { d: "M0-7 1.6-1.6 7 0 1.6 1.6 0 7-1.6 1.6-7 0-1.6-1.6Z", fill: "#ffd84d" }), x, y, 4, -22, 640, (k || 1) * 0.9);
  }
  function puffs() {
    for (const s of [-1, 0, 1]) add(node("circle", { r: 3.4 - Math.abs(s) * 0.7, fill: "#fff", stroke: "rgba(60,70,90,.45)", "stroke-width": "1" }), 100 + s * 7 + S.face.x, 110, s * 46 + (Math.random() - 0.5) * 14, 16 + Math.random() * 14, 420, 1, true);
  }
  function meow() {
    S.meowS.kick(16);
    const t = node("text", { "font-size": "15", "font-weight": "700", "text-anchor": "middle", fill: "#fff", stroke: "#1f2430", "stroke-width": "3.4", "paint-order": "stroke", "font-family": "Microsoft YaHei,PingFang SC,Noto Sans SC,system-ui,sans-serif" });
    t.textContent = "喵";
    add(t, 100 + S.face.x + (Math.random() < 0.5 ? -30 : 30), 92, 6, -34, 900, 1);
  }
  function bang() {
    add(node("path", { d: "M-1.7-10H1.7L1 1H-1ZM0 3.4A1.9 1.9 0 1 0 0 7.2 1.9 1.9 0 1 0 0 3.4Z", fill: "#f7c948", stroke: "#7a5a00", "stroke-width": ".8" }), 100, 22, 0, -14, 900, 1);
  }
  function renderFx(dt) {
    for (let i = S.fx.length - 1; i >= 0; i--) {
      const f = S.fx[i]; f.t += dt * 1000;
      if (f.t >= f.life || !V.on) { f.n.remove(); S.fx.splice(i, 1); continue; }
      f.x += f.vx * dt; f.y += f.vy * dt;
      if (f.dust) { f.vx *= Math.exp(-2.2 * dt); f.vy *= Math.exp(-1.5 * dt); }
      f.n.setAttribute("transform", "translate(" + f.x.toFixed(2) + " " + f.y.toFixed(2) + ") scale(" + ((f.s || 1) * Math.min(1, f.t / 150)).toFixed(3) + ")");
      f.n.setAttribute("opacity", (1 - ss(0.55, 1, f.t / f.life)).toFixed(3));
    }
    if (S.dizzy > 0.4) {                                                  // 晕的时候绕着头转的三颗小星星
      if (!S.stars) { S.stars = []; for (let i = 0; i < 3; i++) { const n = node("path", { d: "M0-6 1.4-1.4 6 0 1.4 1.4 0 6-1.4 1.4-6 0-1.4-1.4Z", fill: "#f7c948" }); S.stars.push(n); E.fx.appendChild(n); } }
      S.stars.forEach((n, i) => { const a = S.dizzyPh * 0.5 + i * TAU / 3; n.setAttribute("transform", "translate(" + (100 + Math.cos(a) * 64).toFixed(1) + " " + (40 + Math.sin(a) * 14).toFixed(1) + ") scale(" + (0.55 + S.dizzy * 0.45).toFixed(2) + ")"); n.setAttribute("opacity", S.dizzy.toFixed(2)); });
    } else if (S.stars) { S.stars.forEach((n) => n.remove()); S.stars = null; }
  }
  function clearFx() { if (E.fx) E.fx.textContent = ""; S.fx.length = 0; S.stars = null; }

  /* ---------- 反应 ---------- */
  function boop() {
    const now = S.clock;
    S.boopAt = now; S.boopUntil = now + 1650; S.sneezed = false;
    S.sq.kick(-1.5); S.tilt.kick((Math.random() < 0.5 ? -1 : 1) * 1.15); S.twL = 1; S.twR = 1;
    S.pet = 0; S.squint = 0; S.chinE = 0; S.dizzyUntil = -1e9; S.act = null;
    say(pick(["鼻头不是按钮啦。", "阿……阿嚏！", "喵？"]));
  }
  function grumpy() {
    const now = S.clock;
    S.crossUntil = now + 4500; S.huff = M.gx >= 0 ? -1 : 1; S.thump = 0;
    S.curUntil = -1e9; S.act = null; S.squint = 0; S.chinE = 0;
    S.cross.kick(2.6); S.perk.kick(-1.8);
    say("别戳尾巴啦！再戳要生气了。");
  }
  function pet(zone) {
    S.pet = Math.min(1, Math.max(S.pet + 0.34, 0.72));
    if (zone === "chin") { S.chinE = Math.min(1.4, Math.max(S.chinE + 0.42, 0.92)); S.nextHeart = Math.min(S.nextHeart, S.clock + 140); }
    S.act = null; S.crossUntil = -1e9; S.lastInput = S.clock;
    if (V.on && !V.leaving) V.loafLeft = Math.max(V.loafLeft, T.play);
  }
  function say(text) { if (V.bubbleOn) bubble.querySelector(".fcp-line").textContent = text; }
  function tap(z) {
    const now = S.clock;
    touched();
    if (z === "tail") {
      S.recoil.kick(5.2); S.glanceUntil = now + 1550; S.twR = 1; S.sq.kick(-0.9);
      sparkle(S.tailPts.length ? S.tailPts[6][0] : 184, (S.tailPts.length ? S.tailPts[6][1] : 106) - 8);
      S.pokes = S.pokes.filter((t) => now - t < 6000); S.pokes.push(now);
      if (S.pokes.length >= 3) { S.pokes = []; grumpy(); }
      else say(pick(["尾巴不是用来戳的……", "喵呜！戳坏了不赔。", "再戳一下试试？"]));
    } else if (z === "nose") boop();
    else if (z === "chin") { pet("chin"); say(pick(["呼噜呼噜……", "就是这儿，再挠挠。"])); }
    else {
      if (z === "head") { S.sq.kick(1.8); S.hop.kick(-70); meow(); }
      else { S.sq.kick(1.8); }
      if (Math.random() < 0.5) S.twL = 1; else S.twR = 1;
      if (z !== "head") meow();
    }
    if (!V.bubbleOn) { V.bubbleOn = true; V.short = true; V.bubbleLeft = 8000; bubble.querySelector(".fcp-line").textContent = "喵～点「去看看」就能看到啦。"; if (S.mode === "ground" || S.mode === "peek") showBubble(); }
    else if (V.bubbleOn && !V.bubbleShown && S.mode !== "drag") showBubble();
  }

  /* ---------- 鼠标 / 手指 ---------- */
  function local(e) {
    const r = cat.getBoundingClientRect();
    let x = (e.clientX - r.left) / Math.max(1, r.width) * 200;
    const y = (e.clientY - r.top) / Math.max(1, r.height) * 182;
    return { x: V.flip ? 200 - x : x, y };
  }
  function zoneAt(p) {
    const inE = (cx, cy, rx, ry) => { const dx = (p.x - cx) / rx, dy = (p.y - cy) / ry; return dx * dx + dy * dy <= 1; };
    if (inE(100, 103, 12, 8)) return "nose";
    if (p.y < 182 && p.y > 80 && S.tailPts.length && S.tailPts.some((q) => Math.hypot(p.x - q[0], p.y - q[1]) <= 13)) return "tail";
    if (inE(100, 113, 22, 8)) return "chin";
    if (inE(100, 78, 56, 48)) return "head";
    if (p.x > 38 && p.x < 162 && p.y >= 120 && p.y <= 182) return "body";
    return null;
  }
  function trackPointer(e) {
    M.x = e.clientX; M.y = e.clientY;
    if (S.act && (S.act.kind === "look" || S.act.kind === "tilt") && M.lastS && Math.hypot(e.clientX - M.lastS.x, e.clientY - M.lastS.y) > 50) S.act = null;   // 鼠标一挪它就先看鼠标：张望、歪头先停下
    M.gx = Math.tanh((e.clientX - V.rl - S.x - S.face.x * K) / 240 * 2.15);       // 离头 100–240 像素就看到头（V.rl / V.rt = 猫的活动区离窗口左上角多远，进场和窗口变化时记下的，这里不用每次再量）
    M.gy = Math.tanh((e.clientY - V.rt - (S.y - 84)) / 200 * 2.05);
    if (drag) { M.lastS = null; return; }                                  // 拖着的时候不算「鼠标晃得快」
    const t = performance.now();
    if (M.lastS && t - M.lastS.t > 0 && t - M.lastS.t <= 140) {
      const d = Math.hypot(e.clientX - M.lastS.x, e.clientY - M.lastS.y);
      const near = Math.hypot(e.clientX - V.rl - S.x, e.clientY - V.rt - (S.y - 84)) < 430;
      if (near && d > 6 && d < 180) M.samples.push({ t, d });
    }
    M.lastS = { t, x: e.clientX, y: e.clientY };
    while (M.samples.length && t - M.samples[0].t > 220) M.samples.shift();
    if (M.samples.length >= 4 && M.samples.reduce((acc, q) => acc + q.d, 0) / 0.22 > 760) { S.curUntil = S.clock + 2200; M.samples.length = 0; }
  }
  function onDown(e) {
    if (!V.on || V.leaving || drag) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    drag = { id: e.pointerId, ox: e.clientX - V.rl - S.x, oy: e.clientY - V.rt - S.y, sx: e.clientX, sy: e.clientY, tx: S.x, ty: S.y, moved: false, trail: [[performance.now(), e.clientX, e.clientY]] };
    try { cat.setPointerCapture(e.pointerId); } catch (err) {}
    touched();
    S.scruff.kick(2.6); S.swing.kick((Math.random() < 0.5 ? -1 : 1) * 1.9);        // 一按住就是被拎起来的样子
  }
  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) > 5) {
      drag.moved = true; S.mode = "drag"; hideBubble(true); root.classList.add("is-drag");
      sd.dir = 0; sd.times = []; V.taps = 2;
    }
    if (drag.moved) {
      drag.tx = e.clientX - V.rl - drag.ox; drag.ty = e.clientY - V.rt - drag.oy;
      drag.trail.push([performance.now(), e.clientX, e.clientY]);
      if (drag.trail.length > 8) drag.trail.shift();
      touched();
    }
  }
  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    try { cat.releasePointerCapture(e.pointerId); } catch (err) {}
    root.classList.remove("is-drag");
    if (!V.on || V.leaving) return;
    touched();
    // 拖着的时候指针事件都被猫抓着，收不到「移出」：松手后按指针实际在哪重新算鼠标是不是还停在它身上
    hovered = [cat, bubble].some((el) => { const r = el.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; });
    S.hoverAt = S.clock;                                                    // 刚放下：要再停 0.3 秒才算「停下来摸它」
    if (!d.moved) { tap(zoneAt(local(e))); return; }
    V.side = false;
    // 松手：带着最后一下的速度飞出去，掉到地上
    const tr = d.trail, a = tr[0], z = tr[tr.length - 1], ms = Math.max(16, z[0] - a[0]);
    S.vx = clamp((z[1] - a[1]) / ms * 750, -1000, 1000); S.vy = clamp((z[2] - a[2]) / ms * 750, -1000, 1000);   // 带着松手那一下的速度（打个折）：轻轻放下就原地落，甩出去才飞一段
    if (still.matches || (S.y >= V.h - 1 && Math.abs(S.vx) < 120)) { S.y = V.h; S.vx = 0; S.vy = 0; S.mode = "ground"; settle(); }
    else { S.mode = "fall"; if (S.y >= V.h - 1) S.y = V.h - 1; }
  }
  function releaseDrag() {                                               // 没等到松手（窗口失焦、被收掉）：也当放下了
    if (S.mode === "drag") {
      S.mode = still.matches ? "ground" : "fall";
      if (still.matches) { S.y = V.h; S.vx = 0; S.vy = 0; settle(); }
      root.classList.remove("is-drag");
      S.hoverAt = S.clock;
    }
    if (!drag) return;
    try { cat.releasePointerCapture(drag.id); } catch (e) {}
    drag = null;
  }

  /* ---------- 每帧 ---------- */
  function loop() {
    if (raf || frozen) return;
    lastT = 0;
    const frame = (t) => {
      raf = 0;
      if (!V.on || frozen) return;
      if (!document.hidden) {
        if (!lastT) lastT = t;
        const dt = (t - lastT) / 1000; lastT = t;
        update(dt); draw();
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }
  function unfreeze() { raf = 0; loop(); }

  /* ---------- 气泡摆哪边 ---------- */
  function placeBubble() {
    if (!V.bubbleOn || !root) return;
    const W = V.w, H = V.h, st = bubble.style, gap = 18, pad = 8, half = 85;     // half：猫的半宽（猫显示宽 170）
    st.width = st.left = st.right = st.bottom = st.maxWidth = "";
    const bw = Math.min(bubble.offsetWidth, 320), bh = bubble.offsetHeight;
    let side, bottom, room;
    if (V.side) {
      side = V.spot === "r" ? "left" : "right";                                 // 气泡放在猫露出来的脸这一侧
      room = side === "left" ? S.x - half - gap - pad : W - S.x - half - gap - pad;
      bottom = clamp(84 - bh / 2, pad + bh - H, H - pad - bh);
    } else {
      const roomL = S.x - gap - pad, roomR = W - S.x - gap - pad;
      side = roomR >= Math.min(bw, 210) && roomR >= roomL ? "right" : roomL >= Math.min(bw, 210) ? "left" : "up";   // 两边都摆不下就架在头顶上
      room = side === "left" ? roomL : side === "right" ? roomR : W - pad * 2;
      bottom = side === "up" ? 128 : W < 720 ? 132 : 104;                       // 窄屏猫缩小了，气泡架在它上边、不压着它
    }
    const w = Math.min(bw, Math.max(190, room));
    st.maxWidth = Math.max(190, Math.min(320, room)).toFixed(0) + "px";
    if (side === "up") st.left = (clamp(S.x - w / 2, pad, W - pad - w) - S.x).toFixed(1) + "px";
    else if (side === "left") st.right = (V.side ? half + gap : gap) + "px";
    else st.left = (V.side ? half + gap : gap) + "px";
    st.bottom = bottom.toFixed(1) + "px";
    root.dataset.bside = side;
  }

  /* ---------- 页面上的东西（第一次冒出来时才建） ---------- */
  function build() {
    if (root) return;
    const st = document.createElement("style");
    st.id = "fcpStyle";
    st.textContent = CSS;
    document.head.appendChild(st);
    root = document.createElement("div");
    root.className = "fcp";
    root.id = "fbPet";
    root.lang = "zh-CN";
    root.innerHTML =
      '<div class="fcp-unit">' +
        '<div class="fcp-shadow"></div>' +
        '<div class="fcp-catbox">' + CAT + '</div>' +
        '<div class="fcp-bubble" role="status" aria-live="polite">' +
          '<b class="fcp-title"></b><span class="fcp-line"></span><span class="fcp-item"></span>' +
          '<span class="fcp-acts"><button type="button" class="fcp-go">去看看</button><button type="button" class="fcp-later">稍后</button><button type="button" class="fcp-day">今天不提醒</button></span>' +
          '<button type="button" class="fcp-ask" title="智能助手" aria-label="打开智能助手"></button>' +   // 气泡角上的智能助手入口（绝对定位，不占气泡的排版）
        '</div>' +
      '</div>';
    (document.body || document.documentElement).appendChild(root);
    unit = root.querySelector(".fcp-unit");
    cat = root.querySelector(".fcp-cat");
    bubble = root.querySelector(".fcp-bubble");
    root.querySelector(".fcp-ask").innerHTML = '<svg viewBox="0 0 48 40" aria-hidden="true" focusable="false">' + FACE + '</svg>';
    const q = (n) => cat.querySelector(n);
    Object.assign(E, { shadow: root.querySelector(".fcp-shadow"), flip: q(".fcp-flip"), rig: q(".fcp-rig"), body: q(".fcp-body"), head: q(".fcp-head"), face: q(".fcp-face"),
      earL: q(".fcp-ear-l"), earR: q(".fcp-ear-r"), eyeL: q(".fcp-eye-l"), eyeR: q(".fcp-eye-r"), pupL: q(".fcp-pupil-l"), pupR: q(".fcp-pupil-r"),
      happy: q(".fcp-happy"), shut: q(".fcp-shut"), dizzyL: q(".fcp-dizzy-l"), dizzyR: q(".fcp-dizzy-r"), lidL: q(".fcp-lid-l"), lidR: q(".fcp-lid-r"),
      blushL: q(".fcp-blush-l"), blushR: q(".fcp-blush-r"), mouth: q(".fcp-mouth"), mouthOpen: q(".fcp-mouth-open"), tongue: q(".fcp-tongue"), bell: q(".fcp-bell"),
      pawL: q(".fcp-paw-l"), pawR: q(".fcp-paw-r"), tail: q(".fcp-tail"), fx: q(".fcp-fx") });
    // 意见里的文字一律用 textContent 填，不拼进 innerHTML
    root.querySelector(".fcp-go").addEventListener("click", () => {
      const u = root.dataset.url;
      leave("go");
      if (!u) return;
      if (typeof HOST.open === "function") HOST.open(u); else location.href = u;
    });
    root.querySelector(".fcp-later").addEventListener("click", () => leave("later"));
    root.querySelector(".fcp-ask").addEventListener("click", () => { leave("go"); openAssistant(); });
    root.querySelector(".fcp-day").addEventListener("click", () => { try { localStorage.setItem(key("day"), today()); } catch (e) {} leave("day"); });
    root.addEventListener("keydown", (e) => { if (e.key === "Escape") leave("later"); });
    unit.addEventListener("pointerenter", (e) => { if (e.pointerType === "touch") return; hovered = true; S.hoverAt = S.clock; S.stroke = 0; S.lastPt = null; });
    unit.addEventListener("pointerleave", () => {
      if (S.mode === "drag") return;
      hovered = false; S.lastPt = null; S.stroke = 0;
      if (V.bubbleOn) V.bubbleLeft = Math.min(V.bubbleLeft, 6000);
    });
    // 第一次把鼠标停到猫身上：气泡里说一声能怎么逗它（只在碰到猫时换，碰到气泡不换，不然气泡一变高按钮会挪位）
    const lineEl = () => bubble.querySelector(".fcp-line");
    cat.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "touch" || !V.bubbleShown || V.hinted) return;
      V.hinted = true; V.line0 = lineEl().textContent; lineEl().textContent = "摸摸头、拖着我走都行，戳戳鼻子试试";
    });
    cat.addEventListener("pointerleave", () => { if (drag || S.mode === "drag") return; if (V.line0 != null) { lineEl().textContent = V.line0; V.line0 = null; } });
    cat.addEventListener("pointerdown", onDown);
    cat.addEventListener("pointermove", (e) => {
      if (drag && e.pointerId === drag.id) { onMove(e); return; }
      if (!V.on) return;
      trackPointer(e);
      const p = local(e), z = zoneAt(p);                                   // 在头上 / 下巴上来回蹭 = 摸
      if (z === "head" || z === "chin") {
        if (S.lastPt) { const d = Math.hypot(p.x - S.lastPt.x, p.y - S.lastPt.y); if (d < 60) S.stroke += d; if (S.stroke > 46) { S.stroke = 0; pet(z); } }
        S.lastPt = p;
      }
    });
    cat.addEventListener("pointerup", onUp);
    cat.addEventListener("pointercancel", onUp);
    cat.addEventListener("contextmenu", (e) => e.preventDefault());
    document.addEventListener("pointermove", (e) => { if (V.on) trackPointer(e); }, { passive: true });
    window.addEventListener("resize", () => {
      if (!V.on) return;
      const d = insets();
      root.style.setProperty("--il", d.left + "px"); root.style.setProperty("--ir", d.right + "px"); root.style.setProperty("--ib", d.bottom + "px");
      V.w = root.clientWidth; V.h = root.clientHeight;
      const rr = root.getBoundingClientRect(); V.rl = rr.left; V.rt = rr.top;
      if (S.mode === "peek") { V.tx = V.spot === "r" ? V.w - PEEK : PEEK; V.ty = clamp((V.spot === "r" ? 0.44 : 0.38) * V.h + 155, 290, V.h - 24); }
      else if (S.mode === "ground") { V.tx = clamp(V.tx, 107, V.w - 107); S.x = V.tx; S.y = V.h; }
      S.x = clamp(S.x, -30, V.w + 30); S.y = Math.min(S.y, V.h);
      if (V.bubbleShown) placeBubble();
    });
    window.addEventListener("blur", releaseDrag);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden || showing || !(counts.wait + counts.live)) return;
    if (!dueAt || dueAt - Date.now() <= 2 * 60e3) schedule(T.back);   // 切回来了：快到点了（或还没排）就很快来一次
  });
  window.addEventListener("storage", (e) => {               // 意见页页头的「喵提醒」开关是在内嵌页面里点的，从这里知道
    if (!user || (e.key !== key("off") && e.key !== key("day"))) return;
    if (blocked()) { hide(); return idle(); }
    if (counts.wait + counts.live && !showing && !timer) schedule(T.first);
    syncDock();                                                         // 「喵提醒」开关切回来了：右下角的猫头跟着回来
  });

  /* ---------- 智能助手的入口（2026-12-16，用户定：悬浮图标就用这只猫） ----------
     猫自己没出场的时候，内容区右下角一直有一个小小的猫头按钮：点一下在工作台里打开「智能助手」（考勤表照片识别，以后还有别的）。
     有识别任务要人处理（认不出月份 / 队伍、识别失败）时猫头右上角出红点数字，正在认的时候外圈转一个小环（每分钟看一次 /api/ocr/count）。
     猫冒出来提醒的那段时间猫头收起，气泡右上角另有一个同样的入口。
     意见页页头的「喵提醒」关掉 = 猫头也不要（左侧栏里还有「智能助手」）。
     猫头能拖（2026-12-18）：它原来写死在右下角，屏幕矮一点就压住智能助手页里问题卡片的「确定」按钮。
     · 按住挪 5 像素以上就是拖：拖到内容区里别的地方，松手就待在那儿；位置记在本机、按账号分开（…:dock，见上），下次打开还在那里
     · 拖不出内容区（不盖左侧栏 / 顶栏）；窗口变小了先贴着边，变大回去还回到记下的位置；拖回右下角 = 当它没拖过
     · 没挪就松手才是点一下；拖完那一下 click 不算点 */
  const DOCK = 54, DOCK_PAD = 14;                  // 猫头的边长、它离内容区边上至少留的空（默认位置 = 右下角，两边各留这么多）
  function openAssistant() {
    if (typeof HOST.open === "function") HOST.open("/assistant"); else location.href = "/assistant";
  }
  function syncDock() {
    if (!dock) return;
    dock.classList.toggle("is-on", !showing && read("off") !== "1");
  }
  async function dockCount() {
    if (!dock) return;
    try {
      const r = await fetch("/api/ocr/count", { cache: "no-store", headers: { Accept: "application/json" } });
      if (!r.ok) return;
      const d = await r.json(), n = Number(d && d.attention) || 0;
      if (n > 0) { dock.dataset.attn = "1"; dock.querySelector(".fcp-dock-badge").textContent = String(Math.min(99, n)); } else delete dock.dataset.attn;
      if (Number(d && d.running) > 0) dock.dataset.run = "1"; else delete dock.dataset.run;
    } catch (e) { /* 取不到就当没有，下一轮再看 */ }
  }
  function dockRange() {                           // 猫头的右边、下边离内容区的右边、下边最多多远（再远就压到左侧栏、顶栏了）
    const d = insets();
    return { rMax: Math.max(DOCK_PAD, window.innerWidth - d.right - d.left - DOCK - DOCK_PAD), bMax: Math.max(DOCK_PAD, window.innerHeight - d.bottom - d.top - DOCK - DOCK_PAD) };
  }
  function dockPlace(r, b) {                       // 摆到「右边离内容区右边 r、下边离内容区下边 b」的地方（超出范围就贴着边），实际摆的位置记在 dockAt
    const g = dockRange();
    dockAt = { r: clamp(r, DOCK_PAD, g.rMax), b: clamp(b, DOCK_PAD, g.bMax) };
    dock.style.setProperty("--dr", dockAt.r + "px"); dock.style.setProperty("--db", dockAt.b + "px");
  }
  function dockHome() {                            // 回到默认的右下角，并且忘掉拖过的位置
    dockPos = null;
    try { localStorage.removeItem(key("dock")); } catch (e) {}
    if (dock) dockPlace(DOCK_PAD, DOCK_PAD);
  }
  function buildDock() {
    if (dock) return;
    const st = document.createElement("style");
    st.id = "fcpDockStyle";
    st.textContent = DOCK_CSS;
    document.head.appendChild(st);
    dock = document.createElement("button");
    dock.type = "button";
    dock.className = "fcp-dock";
    dock.id = "fcpDock";
    dock.title = "智能助手 · 考勤表照片识别（按住可以拖到别处）";
    dock.setAttribute("aria-label", "智能助手");
    dock.innerHTML = '<svg viewBox="0 0 48 40" aria-hidden="true" focusable="false">' + FACE + '</svg><span class="fcp-dock-badge" aria-hidden="true"></span>';
    const saved = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(read("dock") || "");   // 上次拖到的地方
    if (saved) dockPos = { r: Number(saved[1]), b: Number(saved[2]) };
    // 点一下 = 打开智能助手；按着挪了才是拖。拖着的时候指针事件都被猫头抓着，扫过里面的页面也不丢
    dock.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      dockDragged = false;
      dockDrag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, r: dockAt.r, b: dockAt.b, moved: false };
      try { dock.setPointerCapture(e.pointerId); } catch (err) {}
    });
    dock.addEventListener("pointermove", (e) => {
      if (!dockDrag || e.pointerId !== dockDrag.id) return;
      const dx = e.clientX - dockDrag.sx, dy = e.clientY - dockDrag.sy;
      if (!dockDrag.moved) {
        if (Math.hypot(dx, dy) <= 5) return;
        dockDrag.moved = true; dock.classList.add("is-drag");
      }
      dockPlace(dockDrag.r - dx, dockDrag.b - dy);
    });
    const dockUp = (e) => {
      if (!dockDrag || (e && e.pointerId !== dockDrag.id)) return;
      const d = dockDrag; dockDrag = null;
      try { dock.releasePointerCapture(d.id); } catch (err) {}
      dock.classList.remove("is-drag");
      if (!d.moved) return;                                     // 没挪：这是点一下，照常打开智能助手
      dockDragged = true;
      dockPlace(dockAt.r, dockAt.b);                            // 拖的半路上窗口可能变了大小：按现在的范围再摆一下
      if (Math.round(dockAt.r) === DOCK_PAD && Math.round(dockAt.b) === DOCK_PAD) return dockHome();   // 拖回了右下角
      dockPos = { r: dockAt.r, b: dockAt.b };                   // 松手的地方记到本机，下次打开还在这里
      try { localStorage.setItem(key("dock"), Math.round(dockAt.r) + "," + Math.round(dockAt.b)); } catch (err) {}
    };
    dock.addEventListener("pointerup", dockUp);
    dock.addEventListener("pointercancel", dockUp);
    dock.addEventListener("lostpointercapture", dockUp);        // 没等到松手就抓不住了（猫头被收起来等）：也当放下了
    dock.addEventListener("click", () => { if (dockDragged) { dockDragged = false; return; } openAssistant(); });
    window.addEventListener("blur", () => dockUp());
    (document.body || document.documentElement).appendChild(dock);
    // 内容区的边界变了（窗口大小、导航轨收起 / 展开、标签栏出没）：边界记到猫头上；拖过的位置超出范围的先贴着边，记下的位置不动
    const set = () => {
      const d = insets();
      dock.style.setProperty("--dir", d.right + "px"); dock.style.setProperty("--dib", d.bottom + "px");
      if (dockDrag) return;                                     // 正拖着（或者刚按住）：位置听指针的，松手时再按新范围摆
      dockPlace(dockPos ? dockPos.r : DOCK_PAD, dockPos ? dockPos.b : DOCK_PAD);
    };
    set();
    window.addEventListener("resize", set);
    setInterval(() => { if (dockPos) set(); }, 1000);           // 窗口大小不变内容区也会变（收起导航轨等），工作台不会告诉这边：拖过的猫头每秒对一次范围。没拖过的只跟右下角走，不用对
    setInterval(dockCount, 60000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) dockCount(); });
    syncDock();                                                // 建出来就定一次显示与否。工作台启动时转交的「待办数 = 0」往往比这里先到（那时猫头还没建，收不到）；不定的话名下没有待办的人要等切一次标签页、或 5 分钟后的下一次取数才看得见猫头
    dockCount();
  }

  window.LedgerFeedbackPet = {
    count,
    popNow: (where) => attempt(where),
    tick: () => tryPop(),                                  // 检查脚本用：当作排好的时间到了，走一遍「到点要不要冒」的判断
    hide,
    leave: (reason) => leave(reason || "auto"),
    debug: {
      freeze: (on) => { frozen = !!on; if (!frozen) { unfreeze(); return; } cancelAnimationFrame(raf); raf = 0; },   // 冻住时把已经在跑的那一圈也停掉，不然真实时间和 step 会叠着走
      step: (ms) => { const n = Math.max(1, Math.round(ms / 16.67)); for (let i = 0; i < n; i++) { update(16.67 / 1000); draw(); } },
      act: (kind) => startAct(kind),
      boop: () => { touched(); boop(); },
      grumpy: () => { touched(); grumpy(); },
      dizzy: () => { touched(); S.dizzyUntil = S.clock + 3800; S.tilt.kick(1.45); },
      pet: (zone) => pet(zone || "head"),
      curious: () => { S.curUntil = S.clock + 3500; S.cur.kick(2.4); S.perk.kick(2.2); },
      meow: () => meow(),
      pointer: (x, y) => trackPointer({ clientX: x, clientY: y }),
      catRect: () => { const r = cat.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; },
      // 画布坐标（猫的图是 200 × 182）换成页面上的点；tail = 尾巴中段的点
      point: (ux, uy) => { const r = cat.getBoundingClientRect(); return { x: r.left + (V.flip ? 200 - ux : ux) / 200 * r.width, y: r.top + uy / 182 * r.height }; },
      tailPoint: () => { const q = S.tailPts[4] || [184, 120], r = cat.getBoundingClientRect(); return { x: r.left + (V.flip ? 200 - q[0] : q[0]) / 200 * r.width, y: r.top + q[1] / 182 * r.height }; },
      dockHome: () => dockHome(),                              // 猫头回到默认的右下角，忘掉拖过的位置（检查脚本用）
    },
    state: () => ({
      user, counts, showing, spot, dueIn: timer ? Math.max(0, dueAt - Date.now()) : null, off: read("off") === "1", dayOff: read("day") === today(),
      phase: V.phase, mode: S.mode, x: Math.round(S.x), y: Math.round(S.y), w: V.w, h: V.h,
      bubble: !!(root && root.classList.contains("has-bubble")), bubbleOn: V.bubbleOn, bubbleLeft: Math.round(V.bubbleLeft), loafLeft: Math.round(V.loafLeft), visit: Math.round(V.visit), leaving: V.leaving, act: S.act ? S.act.kind : null,
      drag: S.mode === "drag", scruff: +S.scruff.x.toFixed(2), squint: +S.squint.toFixed(2), happy: +S.happy.toFixed(2), chin: +S.chin.toFixed(2),
      curious: +clamp(S.cur.x, 0, 1).toFixed(2), boop: +S.crossEye.toFixed(2), cross: +clamp(S.cross.x, 0, 1).toFixed(2), dizzy: +S.dizzy.toFixed(2),
      glance: +S.glance.toFixed(2), recoil: +S.recoil.x.toFixed(2), fx: S.fx.length, tilt: +S.tilt.x.toFixed(3), hop: +S.hop.x.toFixed(2), sq: +S.sq.x.toFixed(3),
      clock: Math.round(S.clock), boopIn: Math.round(S.boopUntil - S.clock), pet: +S.pet.toFixed(2), hover: hovered, held: !!drag, vx: Math.round(S.vx), vy: Math.round(S.vy),
      gx: +S.gx.x.toFixed(2), gy: +S.gy.x.toFixed(2), face: +S.face.x.toFixed(2), blink: +S.blinkVal.toFixed(2), blinks: S.blinks, bside: root ? root.dataset.bside : null,
      line: root ? bubble.querySelector(".fcp-line").textContent : "",
      dock: !!(dock && dock.classList.contains("is-on")), dockAttn: !!(dock && dock.dataset.attn), dockRun: !!(dock && dock.dataset.run),
      dockPos: dockAt ? [Math.round(dockAt.r), Math.round(dockAt.b)] : null, dockDrag: !!(dockDrag && dockDrag.moved), dockMoved: !!dockPos,
    }),
  };
  if (typeof HOST.lastCount === "function") { const r = HOST.lastCount(); if (r) count(r); }
  ensureUser().then(() => { if (read("off") !== "1") buildDock(); });     // 右下角的猫头：知道是谁、没被关掉才出来

  /* ---------- 样式 ---------- */
  const CSS = `
.fcp{position:fixed;z-index:30;top:0;right:var(--ir,0px);bottom:var(--ib,0px);left:var(--il,0px);display:none;overflow:hidden;pointer-events:none;--fcp-ink:#1f2430;--fcp-soft:#4b5466;--fcp-faint:#6d7686;--fcp-blue:#2563eb;--fcp-plate:rgba(255,255,255,.97);--fcp-edge:rgba(20,28,50,.11)}
.fcp.is-on{display:block}
.fcp,.fcp *{box-sizing:border-box}
.fcp-unit{position:absolute;left:0;top:0;width:0;height:0;will-change:transform}
.fcp-shadow{position:absolute;left:0;top:-3px;width:128px;height:14px;margin-left:-64px;border-radius:50%;background:radial-gradient(closest-side,rgba(10,14,28,.3),rgba(10,14,28,0))}
.fcp-catbox{position:absolute;left:-85px;top:-155px;width:170px;height:155px}
.fcp-cat{display:block;width:170px;height:155px;overflow:visible;pointer-events:auto;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;outline:none}
.fcp.is-drag .fcp-cat{cursor:grabbing}
.fcp-bubble{position:absolute;display:flex;flex-direction:column;gap:7px;width:max-content;max-width:320px;padding:12px 14px;border-radius:14px;background:var(--fcp-plate);border:1px solid var(--fcp-edge);box-shadow:0 12px 32px rgba(15,23,42,.18),0 2px 6px rgba(15,23,42,.08);color:var(--fcp-ink);pointer-events:auto;opacity:0;transform:scale(.86) translateY(6px);transition:transform .3s cubic-bezier(.3,1.6,.5,1),opacity .16s ease;font-family:"Microsoft YaHei","PingFang SC","Noto Sans SC",system-ui,sans-serif;text-align:left;letter-spacing:0}
.fcp.has-bubble .fcp-bubble{opacity:1;transform:none}
.fcp[data-bside="left"] .fcp-bubble{transform-origin:100% 100%}
.fcp[data-bside="right"] .fcp-bubble{transform-origin:0 100%}
.fcp[data-bside="up"] .fcp-bubble{transform-origin:50% 100%}
.fcp.is-nudge .fcp-bubble{animation:fcp-nudge .42s ease}
@keyframes fcp-nudge{0%,100%{transform:none}35%{transform:scale(1.05) rotate(-1.2deg)}70%{transform:scale(.99) rotate(.5deg)}}
.fcp-bubble::after{content:"";position:absolute;width:12px;height:12px;background:var(--fcp-plate);border-right:1px solid var(--fcp-edge);border-bottom:1px solid var(--fcp-edge);transform:rotate(45deg);bottom:-6.5px}
.fcp[data-bside="left"] .fcp-bubble::after{right:14px}
.fcp[data-bside="right"] .fcp-bubble::after{left:14px}
.fcp[data-bside="up"] .fcp-bubble::after{left:50%;margin-left:-6px}
.fcp-title{font-size:14px;font-weight:700;line-height:1.5;color:var(--fcp-ink)}
.fcp-line{font-size:13px;line-height:1.55;color:var(--fcp-soft)}
.fcp-item{font-size:12.5px;line-height:1.5;color:var(--fcp-faint);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.fcp-acts{display:flex;gap:6px;margin-top:3px;flex-wrap:wrap}
.fcp-acts button{font-family:inherit;font-size:13px;line-height:1;height:30px;padding:0 12px;border-radius:9px;border:1px solid transparent;cursor:pointer;white-space:nowrap}
.fcp-go{background:var(--fcp-blue);color:#fff}
.fcp-go:hover{background:#1d4ed8}
.fcp-later,.fcp-day{background:transparent;color:var(--fcp-soft)}
.fcp-later:hover,.fcp-day:hover{background:rgba(20,28,50,.07);color:var(--fcp-ink)}
.fcp-acts button:focus-visible{outline:2px solid var(--fcp-blue);outline-offset:2px}
.fcp-ask{position:absolute;top:-13px;right:-13px;display:flex;align-items:center;justify-content:center;width:38px;height:38px;padding:0;border-radius:50%;border:1px solid var(--fcp-edge);background:var(--fcp-plate);box-shadow:0 4px 12px rgba(15,23,42,.16);cursor:pointer;transition:transform .16s ease}
.fcp-ask svg{display:block;width:24px;height:20px;overflow:visible}
.fcp-ask:hover{transform:scale(1.12)}
.fcp-ask:focus-visible{outline:2px solid var(--fcp-blue);outline-offset:2px}
@media (max-width:719px){
  .fcp-catbox{transform:scale(.82);transform-origin:50% 100%}
}
@media (prefers-reduced-motion:reduce){
  .fcp-bubble{transition:opacity .16s ease}
}`;

  /* ---------- 右下角的猫头（智能助手的入口，能拖）和小气泡角上的那一个：同一张猫脸 ---------- */
  const FACE =
    '<g class="fcp-dock-ear fcp-dock-ear-l"><path d="M9 19 L4 2 L20 10 Z" fill="#343b52"/><path d="M10.5 15.5 L8 6.5 L15.5 10.5 Z" fill="#f58aa8"/></g>' +
    '<g class="fcp-dock-ear fcp-dock-ear-r"><path d="M39 19 L44 2 L28 10 Z" fill="#343b52"/><path d="M37.5 15.5 L40 6.5 L32.5 10.5 Z" fill="#f58aa8"/></g>' +
    '<ellipse cx="24" cy="25" rx="21" ry="15" fill="#343b52" stroke="rgba(255,255,255,.3)" stroke-width="1.2"/>' +
    '<ellipse cx="16" cy="24" rx="5.4" ry="6.2" fill="#a9e63c" stroke="#0d1a04" stroke-width="1.2"/><ellipse cx="16" cy="25" rx="2.3" ry="4.2" fill="#0a0c10"/><circle cx="14.6" cy="21.8" r="1.5" fill="#fff"/>' +
    '<ellipse cx="32" cy="24" rx="5.4" ry="6.2" fill="#a9e63c" stroke="#0d1a04" stroke-width="1.2"/><ellipse cx="32" cy="25" rx="2.3" ry="4.2" fill="#0a0c10"/><circle cx="30.6" cy="21.8" r="1.5" fill="#fff"/>' +
    '<rect class="fcp-dock-lid fcp-dock-lid-l" x="10" y="17" width="12.2" height="14" fill="#282d40"/>' +
    '<rect class="fcp-dock-lid fcp-dock-lid-r" x="25.8" y="17" width="12.2" height="14" fill="#282d40"/>' +
    '<path d="M22.4 31.2 L25.6 31.2 L24 33.2 Z" fill="#ffa3bf"/>' +
    '<path d="M24 33.2 C24 35.6 22 36.6 20.4 35.4 M24 33.2 C24 35.6 26 36.6 27.6 35.4" fill="none" stroke="#0b0c10" stroke-width="1.2" stroke-linecap="round"/>';
  const DOCK_CSS = `
.fcp-dock{position:fixed;right:calc(var(--dir,0px) + var(--dr,14px));bottom:calc(var(--dib,0px) + var(--db,14px));z-index:29;display:none;align-items:center;justify-content:center;width:54px;height:54px;padding:0;border-radius:50%;border:1px solid rgba(20,28,50,.13);background:rgba(255,255,255,.86);box-shadow:0 6px 18px rgba(15,23,42,.16);cursor:grab;color:inherit;font:inherit;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;transition:transform .18s ease,box-shadow .18s ease}
.fcp-dock.is-on{display:flex}
.fcp-dock:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(15,23,42,.22)}
.fcp-dock:active{transform:scale(.94)}
.fcp-dock.is-drag{cursor:grabbing;transform:scale(1.06);box-shadow:0 12px 28px rgba(15,23,42,.28)}   /* 拖着的时候：拎起来的样子（写在 :hover / :active 后面才盖得住） */
.fcp-dock:focus-visible{outline:2px solid #2563eb;outline-offset:3px}
.fcp-dock svg{display:block;width:38px;height:32px;overflow:visible}
.fcp-dock-ear{transform-box:fill-box;transition:transform .22s cubic-bezier(.3,1.6,.5,1)}
.fcp-dock-ear-l{transform-origin:80% 90%}
.fcp-dock-ear-r{transform-origin:20% 90%}
.fcp-dock:hover .fcp-dock-ear-l{transform:rotate(-10deg)}
.fcp-dock:hover .fcp-dock-ear-r{transform:rotate(10deg)}
.fcp-dock-lid{transform-box:fill-box;transform-origin:50% 0;transform:scaleY(0);animation:fcp-blink 5.6s ease-in-out infinite}
.fcp-dock-lid-r{animation-delay:.05s}
@keyframes fcp-blink{0%,93.5%,100%{transform:scaleY(0)}95.5%,97%{transform:scaleY(1)}}
.fcp-dock-badge{position:absolute;top:-3px;right:-3px;display:none;min-width:19px;height:19px;padding:0 5px;border-radius:10px;background:#e5484d;color:#fff;font:700 11px/19px "Microsoft YaHei","PingFang SC",system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff;pointer-events:none}
.fcp-dock[data-attn] .fcp-dock-badge{display:block}
.fcp-dock[data-run]::after{content:"";position:absolute;inset:-5px;border-radius:50%;border:2px solid rgba(37,99,235,.18);border-top-color:#2563eb;animation:fcp-spin 1.1s linear infinite;pointer-events:none}
@keyframes fcp-spin{to{transform:rotate(360deg)}}
[data-theme="dark"] .fcp-dock{background:rgba(36,40,56,.86);border-color:rgba(255,255,255,.16)}
[data-theme="dark"] .fcp-dock-badge{box-shadow:0 0 0 2px #242838}
@media (prefers-reduced-motion:reduce){
  .fcp-dock{transition:none}
  .fcp-dock-lid{animation:none}
  .fcp-dock[data-run]::after{animation-duration:4s}
}`;

  /* ---------- 猫（自己画的；画布 200 × 182，脚底贴着下边缘）----------
     每个部位的 pivot：耳朵 (75,45) / (125,45)，头 (100,116)，爪子 (72,160) / (128,160)，铃铛 (100,132) */
  const CAT =
    '<svg class="fcp-cat" viewBox="0 0 200 182" aria-hidden="true" focusable="false">' +
      '<defs>' +
        '<linearGradient id="fcpFur" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#343b52"/><stop offset="1" stop-color="#171a26"/></linearGradient>' +
        '<radialGradient id="fcpIris" cx=".5" cy=".38" r=".65"><stop offset="0" stop-color="#eaff8f"/><stop offset=".55" stop-color="#a9e63c"/><stop offset="1" stop-color="#5f9f1c"/></radialGradient>' +
        '<linearGradient id="fcpEar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffb3c7"/><stop offset="1" stop-color="#f58aa8"/></linearGradient>' +
      '</defs>' +
      '<g class="fcp-flip"><g class="fcp-rig">' +
        '<path class="fcp-tail" d="M148 166 C182 164 196 136 184 106" fill="none" stroke="url(#fcpFur)" stroke-width="17" stroke-linecap="round"/>' +
        '<g class="fcp-body">' +
          '<path d="M40 182 C34 128 58 98 100 98 C142 98 166 128 160 182 Z" fill="url(#fcpFur)" stroke="rgba(255,255,255,.22)" stroke-width="1.5"/>' +
          '<ellipse cx="100" cy="154" rx="30" ry="28" fill="#2c3246"/>' +
        '</g>' +
        '<g class="fcp-ear-l"><path d="M58 54 L44 8 L92 36 Z" fill="url(#fcpFur)" stroke="rgba(255,255,255,.22)" stroke-width="1.5" stroke-linejoin="round"/><path d="M61 44 L54 19 L81 35 Z" fill="url(#fcpEar)"/></g>' +
        '<g class="fcp-ear-r"><path d="M142 54 L156 8 L108 36 Z" fill="url(#fcpFur)" stroke="rgba(255,255,255,.22)" stroke-width="1.5" stroke-linejoin="round"/><path d="M139 44 L146 19 L119 35 Z" fill="url(#fcpEar)"/></g>' +
        '<g class="fcp-head">' +
          '<ellipse cx="100" cy="80" rx="55" ry="47" fill="url(#fcpFur)" stroke="rgba(255,255,255,.22)" stroke-width="1.5"/>' +
          '<g stroke="#40485f" stroke-width="3" stroke-linecap="round"><path d="M91 35 v9"/><path d="M100 32 v12"/><path d="M109 35 v9"/></g>' +
          '<g class="fcp-face">' +
            '<ellipse class="fcp-blush-l" cx="60" cy="100" rx="10" ry="5.5" fill="#ff8fb0" opacity=".3"/><ellipse class="fcp-blush-r" cx="140" cy="100" rx="10" ry="5.5" fill="#ff8fb0" opacity=".3"/>' +
            '<g class="fcp-eye-l"><ellipse cx="76" cy="83" rx="15.5" ry="17.5" fill="url(#fcpIris)" stroke="#0d1a04" stroke-width="1.6"/>' +
              '<g class="fcp-pupil-l"><ellipse cx="76" cy="85" rx="6" ry="11.5" fill="#0a0c10"/><circle cx="71.5" cy="76.5" r="4.2" fill="#fff"/><circle cx="80.5" cy="92" r="1.9" fill="#fff" opacity=".75"/></g></g>' +
            '<g class="fcp-eye-r"><ellipse cx="124" cy="83" rx="15.5" ry="17.5" fill="url(#fcpIris)" stroke="#0d1a04" stroke-width="1.6"/>' +
              '<g class="fcp-pupil-r"><ellipse cx="124" cy="85" rx="6" ry="11.5" fill="#0a0c10"/><circle cx="119.5" cy="76.5" r="4.2" fill="#fff"/><circle cx="128.5" cy="92" r="1.9" fill="#fff" opacity=".75"/></g></g>' +
            '<g class="fcp-lid-l"><path d="M58 60 L94 60 L94 82 L58 72 Z" fill="#282d40"/></g>' +
            '<g class="fcp-lid-r"><path d="M106 60 L142 60 L142 72 L106 82 Z" fill="#282d40"/></g>' +
            '<path class="fcp-dizzy-l" d="M0 0c1.5-1.5 4-.5 4 1.5 0 2.5-3 3.5-5 2-2.6-1.8-2-5.6.6-7.2 3.2-2 7.2 0 8.2 3.4" fill="none" stroke="#0a0c10" stroke-width="2.2" stroke-linecap="round" opacity="0"/>' +
            '<path class="fcp-dizzy-r" d="M0 0c1.5-1.5 4-.5 4 1.5 0 2.5-3 3.5-5 2-2.6-1.8-2-5.6.6-7.2 3.2-2 7.2 0 8.2 3.4" fill="none" stroke="#0a0c10" stroke-width="2.2" stroke-linecap="round" opacity="0"/>' +
            '<g class="fcp-happy" fill="none" stroke="#c9f25a" stroke-width="5.5" stroke-linecap="round" opacity="0"><path d="M62 87 Q76 68 90 87"/><path d="M110 87 Q124 68 138 87"/></g>' +
            '<g class="fcp-shut" fill="none" stroke="#c9f25a" stroke-width="5" stroke-linecap="round" opacity="0"><path d="M63 83 Q76 93 89 83"/><path d="M111 83 Q124 93 137 83"/></g>' +
            '<ellipse cx="100" cy="107" rx="19" ry="11" fill="#2c3246"/>' +
            '<path d="M95.5 101.5 L104.5 101.5 L100 107 Z" fill="#ffa3bf"/>' +
            '<path class="fcp-mouth" d="M100 107 C100 113 95 116 90 113 M100 107 C100 113 105 116 110 113" fill="none" stroke="#0b0c10" stroke-width="2.3" stroke-linecap="round"/>' +
            '<g class="fcp-mouth-open" opacity="0"><path d="M90 109 Q100 129 110 109 Q100 113.5 90 109 Z" fill="#b0304e" stroke="rgba(255,255,255,.3)" stroke-width=".9" stroke-linejoin="round"/><path d="M95 117 Q100 125 105 117 Q100 120 95 117 Z" fill="#ffc2d4"/></g>' +
            '<path class="fcp-tongue" d="M95 112 Q100 121 105 112 Q100 114.5 95 112 Z" fill="#ff8fb0" opacity="0"/>' +
            '<g stroke="rgba(255,255,255,.6)" stroke-width="1.6" stroke-linecap="round"><path d="M54 97 L26 92"/><path d="M55 104 L27 105"/><path d="M54 111 L28 117"/><path d="M146 97 L174 92"/><path d="M145 104 L173 105"/><path d="M146 111 L172 117"/></g>' +
          '</g>' +
        '</g>' +
        '<path d="M66 120 Q100 150 134 120" fill="none" stroke="#e5484d" stroke-width="7" stroke-linecap="round"/>' +
        '<g class="fcp-bell"><circle cx="100" cy="139" r="7" fill="#f7c948" stroke="#c9930a" stroke-width="1.4"/><path d="M100 139 v5" stroke="#8a6203" stroke-width="1.6" stroke-linecap="round"/></g>' +
        '<g class="fcp-paw-l"><rect x="56" y="160" width="32" height="22" rx="11" fill="#2f3549" stroke="rgba(255,255,255,.25)" stroke-width="1.3"/><path d="M66 164 v7 M77 164 v7" stroke="#171a26" stroke-width="1.8" stroke-linecap="round" fill="none"/></g>' +
        '<g class="fcp-paw-r"><rect x="112" y="160" width="32" height="22" rx="11" fill="#2f3549" stroke="rgba(255,255,255,.25)" stroke-width="1.3"/><path d="M122 164 v7 M133 164 v7" stroke="#171a26" stroke-width="1.8" stroke-linecap="round" fill="none"/></g>' +
      '</g></g>' +
      '<g class="fcp-fx"></g>' +
    '</svg>';
})();
