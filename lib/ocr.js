/* ============================================================
   考勤扫描件识别（lib/ocr.js）——挂在 server.js 上
   ------------------------------------------------------------
   手写考勤表的照片 → 版面定位（kq-image.py，只依赖 Pillow）→ 按行裁图送多模态大模型 → 与在职名单比对
   → 走现有的导入通道（增量合并）写进考勤统计。拿不准的格子写成「？」+ 原图裁片（kaoqin_review，接口文档 7.1 的 review 契约），
   人在考勤页上照原来的办法校准——校准那一层一行没改。

   几条规矩：
   · 这里不新开写入口：写入只调 impRun("kaoqin", …, mode: "merge")，和 AI 导入是同一段（预览规则、批次、撤销、审计都在里面）。
   · 模型只做判别：姓名先对在职名单（当月的，没有就用上个月的），代码过 kqNormCode 归到代码表；规则不在这一份里另写。
   · 两遍独立识别（分段不同、缩放不同，可以配两家接口）结果一致才直接写；不一致或任一遍标了拿不准 → 「？」+ 候选 + 原图。
   · 认不出月份 / 队伍的任务停下来问人（state = need_month / need_team），队伍选过一次记住，下个月自动带出。
   · 任务按步落库（work.json）：上线部署会重启进程，重启后接着认，已认过的段不重认。
   · 识别接口的密钥只在环境变量（线上在 env.conf）里，仓库是公开的；页面和接口只回「配没配」。

   环境变量：
     OCR_KEY_TIANYI / OCR_KEY_ALIYUN / OCR_KEY_TENCENT / OCR_KEY_VOLCENGINE   各家接口的密钥
     OCR_MODEL_<名> / OCR_BASE_<名> / OCR_CONC_<名> / OCR_EXTRA_<名>        模型名、接口地址、并发数、要并进请求体的参数（JSON）
     OCR_PRIMARY（主识别，默认 tianyi）  OCR_VERIFY（第二遍，默认同主识别）
     OCR_INK_MIN（格子里的墨点到了才算「有笔迹」、才送去认，默认 10）  OCR_INK_FAINT（墨点少于这个数的格子两遍没认成同一个记号就当空白，默认 200）
     OCR_MAX_MB（单张照片上限，默认 12）  OCR_MAX_QUEUE（最多同时排几个任务，默认 30）  OCR_TIMEOUT_MS（单次接口调用超时）
     OCR_FAKE_IMAGE=1 + OCR_PRIMARY=fake：冒烟测试用——不调 Python、不联网，按固定的假结果走完整个流程
   ============================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

/* 各家接口：都是 OpenAI 兼容的 chat/completions（图片用 dataURL 放在 image_url 里）。conc = 同时最多几个请求
   （天翼这个套餐同时只放一个请求，多了直接 429）；extra = 并进请求体的固定参数（关思考、要 JSON），可以用环境变量换、后台也能改模型和地址。
   模型名和地址是 2026-12 查各家文档、拿真实考勤表实测定的（阿里要带 compatible-mode、火山要带 /api/v3 且必须关思考、腾讯老的混元接口已下线改走 TokenHub）。 */
const PROVIDERS = {
  tianyi: { name: "天翼", base: "https://api-maas.teleai.com.cn/v1", model: "xing-vl2.0", conc: 1, extra: { chat_template_kwargs: { enable_thinking: false }, response_format: { type: "json_object" } } },
  aliyun: { name: "阿里云百炼", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3.5-omni-flash", conc: 4, extra: { enable_thinking: false, response_format: { type: "json_object" } } },   // omni-flash 是免费的；qwen3-vl-plus / qwen3.x-flash 按量计费
  volcengine: { name: "火山方舟", base: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-2-0-lite-260428", conc: 4, extra: { thinking: { type: "disabled" } } },
  // 腾讯走 TokenHub：hy-vision-2.0-instruct 认格子条又快又准（2026-12-17 实测一条 10 格的条子，2.6 秒、Y1 / Y3 全对）；hunyuan-t1-vision 是带思考的，关不掉，300 个 token 全花在思考上没答题，不要选它当默认
  tencent: { name: "腾讯云混元", base: "https://tokenhub.tencentmaas.com/v1", model: "hy-vision-2.0-instruct", conc: 4, extra: { thinking: { type: "disabled" }, response_format: { type: "json_object" } } },
  zhipu: { name: "智谱", base: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.6v-flashx", conc: 4, extra: { thinking: { type: "disabled" } } },
  // 超算互联网 MaaS（国家超算）：OpenAI 兼容网关。模型名以控制台「模型广场」为准（2026-12-27 实测：网关通，但 key 要先在
  // 超算控制台开通模型才能调，没开通一律 430「Unauthorized Model」）；平台上实测存在的：GLM-5.3-Flash / GLM-5.3 / GLM-5 / MiniMax-M2.5 / Qwen3.8-Max / Kimi-K2.5。
  // 它家另一个 /ocr/recognize 是传统印刷体 OCR（证件 / 票据那 81 类），实测认不了手写考勤记号，所以这里走 LLM 网关而不是那个接口。
  scnet: { name: "超算互联网", base: "https://api.scnet.cn/api/llm/v1", model: "GLM-5.3-Flash", conc: 4, extra: { enable_thinking: false } },
};
const FAKE = "fake";
const STOP = new Error("ocr-stop");

/* 一条格子条的识别回答里，键写的是日期还是「第几个」——纯函数，冒烟测试里单独测。
   · 键全是「第几个」（没有一个键是本条的日期）→ 按位置换算；
   · 键里混着不是日期的（模型至少用了一次「第几个」）→ 不是日期的键，位置说得通才换算（如日期 1、2、5 报成 1、2、3：3 只能是第 3 个 = 5 日）；
     这时某个日期键也能当位置、且指向别的格子（倒着排的那一遍里很常见），或换算后撞在同一天上 → mixed：分不清，整条按存疑处理；
   · 对不上任何格子的键 → extra 个：这一条认得不靠谱，整条按存疑处理。
   返回 { dayOf: { 原键: 日期 }, mixed, extra } */
function mapStripKeys(M, days) {
  const ks = Object.keys(M || {}).map(Number), n = days.length, isDay = (k) => days.includes(k);
  const byPos = ks.length > 0 && ks.every((k) => !isDay(k) && k >= 1 && k <= n);
  const keyDay = (k) => (isDay(k) ? k : k >= 1 && k <= n ? days[k - 1] : 0);
  const mapped = ks.map(keyDay), posLike = ks.some((k) => !isDay(k));
  const mixed = posLike && !byPos && (mapped.some((x, i) => isDay(ks[i]) && ks[i] >= 1 && ks[i] <= n && days[ks[i] - 1] !== ks[i]) || new Set(mapped.filter(Boolean)).size < mapped.filter(Boolean).length);
  const dayOf = {};
  ks.forEach((k, i) => { if (mapped[i]) dayOf[k] = mapped[i]; });
  return { dayOf, byPos, mixed, extra: mapped.filter((x) => !x).length };
}

/* 一行格子两遍合起来怎么定（纯函数，冒烟测试里单独测）：
   · 两遍认成同一个记号 → 直接写；
   · 墨点很少的格子（ink[d-1] < faint；多半是格线毛刺、邻格透过来的笔迹）必须两遍认成同一个记号才算数，否则当空白、不拿来问人；
   · 两遍不一样 / 任一遍给了第二可能 / 任一遍这条认得不靠谱（unknown）→ 存疑；
   · 记号在代码表里、但系统里近几个月从没出现过的（used 非空时；如 Y2、单独一个 Y）→ 存疑，多半是认错的。
   segs = j.work.segs；inkRow = j.work.ink 的这一行；返回 { 日期: { v } | { doubt, s, why } } */
function mergeRow(segs, row, inkRow, o) {
  const faint = o.faint, used = o.used || null, cells = {}, by = { A: {}, B: {} }, touched = new Set();
  for (const [k, v] of Object.entries(segs || {})) {
    if (!k.startsWith(row + "|") || !v || !v.ok) continue;
    const pass = k.split("|")[1];
    for (const [d, c] of Object.entries(v.cells)) { by[pass][d] = c; touched.add(d); }
  }
  for (const d of [...touched].map(Number).sort((a, b) => a - b)) {
    const ca = by.A[d] || null, cb = by.B[d] || null;
    const va = ca ? ca.v : "", vb = cb ? cb.v : null;
    const same = !!ca && !!cb && va === vb;
    const alts = uniq([].concat(ca ? ca.alt : [], cb ? cb.alt : [], same ? [] : [va, vb])).filter((x) => x && x !== "？");
    const unknown = (ca && ca.unknown) || (cb && cb.unknown);
    const iv = inkRow ? Number(inkRow[d - 1]) : NaN;
    if (iv < faint && !(ca && cb && va && va === vb)) continue;
    if (!same || alts.length || unknown) cells[d] = { doubt: true, s: uniq([va, vb].concat(alts)).filter(Boolean).slice(0, 4), why: unknown ? "代码表里没有这个记号" : !same ? "两遍识别不一样" : "字迹潦草或涂改" };
    else if (va && va !== "？") cells[d] = used && used.length && !used.includes(va) ? { doubt: true, s: [va], why: "系统里近几个月没用过这个记号" } : { v: va };
    else if (va === "？") cells[d] = { doubt: true, s: [], why: "模型读成「？」" };
  }
  return cells;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pj = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const uniq = (a) => a.filter((x, i) => x && a.indexOf(x) === i);
/* 两个 工程 / 班组 是不是同一个 */
const samePart = (a, b) => !!a && !!b && (a.gongcheng || "") === (b.gongcheng || "") && (a.banzu || "") === (b.banzu || "");
/* 一张表上有时分段写着两个班组的人（上面几行一个班、空几行、下面几行另一个班；26 张真实表里有 3 张是这样）：按空两行以上分段（至少两行才算一段），
   每一段看这一段里名字完全对得上的人登记在哪个分组——票数最多且领先、而且不是整张表的分组，这一段就按那个分组算
   （找「差一个字的人」只在这个分组里找、新员工也记到这个分组、名单待改也按它比）。
   names = 表上的姓名行 [{row}]，matched = 第一遍对上的 [{row, matched:"exact", gongcheng, banzu}]，team = 整张表的分组。返回 Map（行 → {grp,gongcheng,banzu}），没特别之处的行不在里面 */
function rowScopes(names, matched, team) {
  const rows = uniq((names || []).map((n) => n.row)).filter((r) => r >= 1).sort((a, b) => a - b), blocks = [];
  for (const r of rows) { const b = blocks[blocks.length - 1]; if (b && r - b[1] <= 2) b[1] = r; else blocks.push([r, r]); }
  const scope = new Map();
  for (const [r0, r1] of blocks) {
    if (r1 - r0 < 1) continue;   // 单独一行不算另一段（末尾添的一个人，按整张表的算，名单对不上就进「名单待改」）
    const votes = new Map();
    for (const x of matched) {
      if (x.matched !== "exact" || x.row < r0 || x.row > r1) continue;
      const key = (x.gongcheng || "") + "\u0001" + (x.banzu || "");
      votes.set(key, (votes.get(key) || 0) + 1);
    }
    const top = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    if (!top.length || top[0][1] <= (top[1] ? top[1][1] : 0)) continue;
    const part = { grp: team.grp, gongcheng: top[0][0].split("\u0001")[0], banzu: top[0][0].split("\u0001")[1] };
    if (samePart(part, team)) continue;
    for (let r = r0; r <= r1; r++) scope.set(r, part);
  }
  return scope;
}
/* 「名单待改」里的一个人该不该改：from = 名单里登记的，to = 这张表（这一行所在的那一段）的，r = 每日出勤名单按同机台同事推断出来的（没有就传 null），
   hist = 上个月名单里登记的（没有就传 null）。
   线上数据量过（2026-12-17）：出勤名单推断的 工程 很可靠（264 人里 261 人和登记一致），班组 大多推不出（230 人）、推得出的也常和登记不一样；
   所以下结论只看 工程：出勤名单说他是这个工程的 → fix 建议改；说他还是原来那个工程的 → keep 不改；班组对不上的、判不出的 → ask 按考勤表，让人在清单上勾 */
function fixVerdict(from, to, r, hist) {
  const same = samePart;
  if (r && r.gongcheng && to.gongcheng && r.gongcheng === to.gongcheng && from.gongcheng !== to.gongcheng) return "fix";
  if (r && r.gongcheng && from.gongcheng && r.gongcheng === from.gongcheng && from.gongcheng !== to.gongcheng) return "keep";
  if (r && r.banzu && r.banzu === to.banzu && from.banzu !== to.banzu) return "fix";
  if (hist && same(hist, to) && !same(hist, from)) return "fix";
  return "ask";
}

/* 大模型对一处存疑 / 冲突格子的判断怎么用（纯函数，冒烟里单独测）。
   判定权不变：两遍一致才写的规矩不动，大模型只做三件事——
   ① 把它的答案排进候选（人校准时第一眼看到的是大模型最认的那个）；
   ② 「系统里近几个月没用过这个记号」这种纯统计性存疑（两遍本来就一致），大模型确认是同一记号且 sure → 直接按正常格子写，不用人点；
   ③ 和系统里原有内容冲突的格子，把大模型的答案也列进候选（stepWrite 冲突分支读 c.llm）。
   cell = mergeRow 出来的这一格（{ doubt, s, why } 或 { v }）；jd = 大模型的这一格 { code, sure, why }（没有传 null）；
   old = 系统里这一格原来的值（没有传 null）。返回 { cell, used } —— used = true 表示这条判断被采纳进 cell。 */
function judgeVerdict(cell, jd, old) {
  const code = jd && typeof jd.code === "string" ? jd.code.trim().slice(0, 8) : "";
  if (!cell || !code || code === "？") return { cell, used: false };
  if (cell.doubt) {
    const onlyFresh = cell.why === "系统里近几个月没用过这个记号";
    const s = cell.s || [];
    if (onlyFresh && jd.sure && s[0] === code) {   // 两遍一致、只是没见过：大模型点头就按它写
      const next = { v: code };
      if (jd.why) next.note = "大模型确认：" + String(jd.why).slice(0, 60);
      return { cell: next, used: true };
    }
    const next = Object.assign({}, cell, { s: [code].concat(s.filter((x) => x !== code)).slice(0, 4) });
    if (jd.why) next.why = (cell.why ? cell.why + "；" : "") + "大模型：" + String(jd.why).slice(0, 40);
    return { cell: next, used: true };
  }
  if (old !== null && old !== undefined && old !== "？" && cell.v !== code) {   // 冲突格：大模型的答案和识别值不一样就有信息量（等于旧值 = 「大模型也认旧值」也值得记），stepWrite 并进候选
    const next = Object.assign({}, cell, { llm: code });
    if (jd.why) next.why = String(jd.why).slice(0, 60);
    return { cell: next, used: true };
  }
  return { cell, used: false };
}

/* ---------- 对话的数据问答（工具循环）----------
   模型不能自己写查询：能查什么由注册表定死（服务端一份），模型只能点菜。
   这里只有纯描述（模块级，冒烟可查）；每个工具的实现在 createOcr 里（CHAT_RUNS，要用 db / kqRosterSource）。
   run(args, ctx) -> { text, used }；结果封顶由 capResult 统一做（总长、段数有限），ctx = { user, isAdmin }，全部只读。 */
const CHAT_TOOLS = [
  { id: "kaoqin_month", desc: "某个月考勤统计的汇总：几个队伍、多少人、有考勤格的合计、还等着校准的存疑数", args: [{ k: "month", desc: "月份 YYYY-MM（不给就用当前月）" }] },
  { id: "kaoqin_person", desc: "查一个人某个月（默认当前月）的逐日考勤：哪天是什么记号、请了什么假、名字在哪个队伍", args: [{ k: "name", desc: "姓名（必填）" }, { k: "month", desc: "月份 YYYY-MM（不给就用当前月）" }] },
  { id: "kaoqin_review_list", desc: "某个月还没校准的存疑格清单（哪些人的哪些天还是「？」），最多列 40 条", args: [{ k: "month", desc: "月份 YYYY-MM（不给就用当前月）" }] },
  { id: "ocr_jobs_recent", desc: "最近的考勤识别任务：状态、月份、队伍、写入/存疑数，最近 10 条", args: [] },
  { id: "daily_roster", desc: "某一天（默认今天）每日出勤名单里的安排：谁在哪个机台/工序，最多 80 条", args: [{ k: "date", desc: "日期 YYYY-MM-DD（不给就用今天）" }] },
  { id: "kaoqin_moves", desc: "某个月队伍/班组和以前不一样的人（考勤页「变」标的那批），最多 30 条", args: [{ k: "month", desc: "月份 YYYY-MM（不给就用当前月）" }] },
];
/* 月份参数归一：空 = 当前月；非法 = 当前月（工具别让 400 打断对话，模型看到结果里的提示自己会纠正） */
function normMonthArg(v) {
  const s = String(v || "").trim();
  return /^\d{4}-\d{2}$/.test(s) ? s : thisMonth();
}
/* 工具结果封顶（纯函数，冒烟里单独测）：总长压到 cap 字以内、明细行最多 maxLines 行——
   整月名单一类的结果不能把 24 千字的上下文预算吃光。返回 { text, truncated } */
function capResult(text, cap, maxLines) {
  const s = String(text || "");
  if (s.length <= cap) return { text: s, truncated: false };
  const lines = s.split(/(?=[；;])/);
  let out = "";
  for (let i = 0; i < lines.length && i < maxLines; i++) { if (out.length + lines[i].length > cap) break; out += lines[i]; }
  if (!out) out = s.slice(0, cap);
  return { text: out + "…（结果太长截了 " + (lines.length > maxLines ? maxLines + " 段/" : "") + out.length + " 字，要更多就换更具体的问法）", truncated: true };
}
/* 「值得记住」的记忆长什么样（纯函数，冒烟里单独测）：去重（和已有记忆逐字相同或只是标点差异的丢掉）、
   一条 ≤120 字、最多 maxN 条；全是标点/数字的丢掉 */
function dedupeMemory(cands, existing, maxN) {
  const norm = (s) => String(s || "").replace(/[\s，。；、,.;:!？?'"「」（）()【】\u3000]/g, "");
  const seen = new Set((existing || []).map(norm));
  const out = [];
  for (const c of [].concat(cands || [])) {
    const t = String(c || "").trim().slice(0, 120);
    if (!t || t.length < 4) continue;
    const k = norm(t);
    if (!k || !/[\u4e00-\u9fa5A-Za-z]/.test(k)) continue;
    if (seen.has(k)) continue;
    seen.add(k); out.push(t);
    if (out.length >= maxN) break;
  }
  return out;
}

/* 存疑记录里的候选值：去空白、去掉空的和超过限长的，最多留 6 个（纯函数，冒烟里单独测）。
   导入通道那头格子的候选值不能超过 8 个字、姓名的不能超过 20 个字，超了整张表的写入都会被拦下；
   真表上出过：阿里那家第二遍把一句话写进了「记号」里（「有涂改可能是首或其他潦草记号」），这一张就白认了 */
function clampSuggest(list, maxLen) {
  const seen = new Set(), out = [];
  for (const s of [].concat(list || [])) {
    const t = String(s == null ? "" : s).trim();
    if (!t || t.length > maxLen || seen.has(t)) continue;
    seen.add(t); out.push(t);
    if (out.length >= 6) break;
  }
  return out;
}

/* 表上姓名列里偶尔出现的称呼 / 岗位（表尾的「值班长」一行、组长…）：不是人名，这一行跳过，不能当新员工写进去（纯函数） */
const TITLE_RE = /^(值班主任|值班长|大班长|班长|大组长|组长|助理|主管|主任|工段长|考勤员|记录员|负责人|带班长)$/;
function isTitleName(k) { return TITLE_RE.test(String(k || "")); }
/* 「测一下」的回答里取记号（纯函数，冒烟测试里单独测）：回答要的是 JSON {"code":"记号"}。取得到 code 就用它；
   取不到（有的接口不按格式答）按纯文本处理，去掉括号 / 引号 / 围栏 / 空白；什么都没剩下返回 ""（空的 {} 就是这种） */
function probeAnswer(text) {
  const s = String(text || "").trim();
  const o = extractJSON(s);
  const code = o && typeof o.code === "string" ? o.code.trim() : "";
  return (code || s.replace(/```(?:json)?/gi, "").replace(/[{}[\]"'`\s]/g, "")).slice(0, 40);
}
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");const clock = () => new Date().toTimeString().slice(0, 8);
const monthShift = (m, n) => { const y = Number(m.slice(0, 4)), mo = Number(m.slice(5)) - 1 + n; const d = new Date(y, mo, 1); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };
const thisMonth = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); };

/* 一张最小的 PNG（纯色）：假模式下的整页图 / 裁片 */
function tinyPng(w, h, rgb) {
  const crcT = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c; }
  const crc = (b) => { let c = -1; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "ascii"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => rgb[i % 3])]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", require("zlib").deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function extractJSON(text) {
  let s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try { return JSON.parse(s); } catch (e) { /* 往下找 */ }
  const a = s.indexOf("{"), b = s.lastIndexOf("}"), c = s.indexOf("["), d = s.lastIndexOf("]");
  for (const [i, k] of [[a, b], [c, d]]) {
    if (i >= 0 && k > i) { try { return JSON.parse(s.slice(i, k + 1)); } catch (e) { /* 再试下一个 */ } }
  }
  return null;
}

/* 后台填的识别接口设置：存在 <数据目录>/ocr-settings.json，密钥用 AES-256-GCM 加密后再存。
   加密的密钥：环境变量 OCR_SETTINGS_SECRET，没有就用 AUTH_SECRET 派生（换 AUTH_SECRET 会解不开，要重填），
   再没有（本地调试）就生成一个随机的存在旁边的 ocr-settings.key。文件权限 600 */
function openSettings(dataDir, env) {
  const file = path.join(dataDir, "ocr-settings.json"), keyFile = path.join(dataDir, "ocr-settings.key");
  let master = null;
  const loadMaster = () => {
    if (master) return master;
    const secret = String(env.OCR_SETTINGS_SECRET || env.AUTH_SECRET || "");
    if (secret.length >= 16) master = crypto.createHash("sha256").update("ledger-ocr-settings:" + secret).digest();
    else {
      try { if (fs.existsSync(keyFile)) master = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex"); } catch (e) { master = null; }
      if (!master || master.length !== 32) {
        master = crypto.randomBytes(32);
        fs.writeFileSync(keyFile, master.toString("hex") + "\n", { mode: 0o600 });
        try { fs.chmodSync(keyFile, 0o600); } catch (e) { /* Windows 上没有这个 */ }
      }
    }
    return master;
  };
  const enc = (text) => {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", loadMaster(), iv), d = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
    return [iv, c.getAuthTag(), d].map((b) => b.toString("base64")).join(".");
  };
  const dec = (s) => {
    try {
      const [iv, tag, d] = String(s).split("."), x = crypto.createDecipheriv("aes-256-gcm", loadMaster(), Buffer.from(iv, "base64"));
      x.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([x.update(Buffer.from(d, "base64")), x.final()]).toString("utf8");
    } catch (e) { return ""; }
  };
  const read = () => { try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j && typeof j === "object" && !Array.isArray(j) ? j : {}; } catch (e) { return {}; } };
  const write = (j) => {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(j, null, 1), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* 同上 */ }
    fs.renameSync(tmp, file);
  };
  return { file, enc, dec, read, write };
}

module.exports = function createOcr(deps) {
  const { db, json, readBody, writeAudit, impTransaction, impRun, kqNameIndex, kqTeamsBefore, kqLeavesOf, kqEnrollRun, kqEnrollAudit, impRemirrorAll, kaoqinMod, kqRosterSource, kqInfer } = deps;
  const env = deps.env || process.env;
  const OCR_DIR = path.join(deps.dataDir, "ocr");
  const SCRIPT = path.join(__dirname, "..", "kq-image.py");
  const KNOWN = deps.knownCodes, normCode = deps.normCode, OT_RE = deps.otRe;
  const FAKE_IMAGE = env.OCR_FAKE_IMAGE === "1";
  const MAX_BYTES = Math.max(1, Number(env.OCR_MAX_MB || 12)) * 1024 * 1024;
  const MAX_QUEUE = Math.max(1, Number(env.OCR_MAX_QUEUE || 30));
  const isKnown = (c) => KNOWN.has(c) || (OT_RE && OT_RE.test(c));
  const VOCAB = [...KNOWN].filter((c) => c !== "？" && c !== "?" && c !== "Ø" && c !== "X" && c !== "Y11" && c !== "Y3Y" && c !== "3Y").join(" ");
  if (!fs.existsSync(OCR_DIR)) fs.mkdirSync(OCR_DIR, { recursive: true });

  db.exec(`CREATE TABLE IF NOT EXISTS ocr_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL,
    month TEXT, state TEXT NOT NULL, step TEXT NOT NULL DEFAULT '',
    p_done INTEGER NOT NULL DEFAULT 0, p_total INTEGER NOT NULL DEFAULT 0, p_text TEXT NOT NULL DEFAULT '',
    sheet TEXT, team TEXT, question TEXT, result TEXT, error TEXT, batch_id INTEGER,
    by_user TEXT NOT NULL, by_role TEXT NOT NULL DEFAULT '', at BIGINT NOT NULL, done_at BIGINT
  );
  CREATE TABLE IF NOT EXISTS ocr_sheet_map (
    key TEXT PRIMARY KEY, company TEXT NOT NULL DEFAULT '', team TEXT NOT NULL DEFAULT '',
    grp TEXT NOT NULL, banzu TEXT, gongcheng TEXT, gangwei TEXT, label TEXT,
    by_user TEXT NOT NULL, at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ocr_chat (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_memory (
    username TEXT NOT NULL, id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL, src TEXT NOT NULL DEFAULT 'auto',
    created_at BIGINT NOT NULL, deleted_at BIGINT
  );`);

  /* ---------- 识别接口 ---------- */
  /* 设置有两处：服务器环境变量（OCR_*，运维管）和后台「识别接口」里管理员填的（ocr-settings.json，密钥加密）。
     同一项后台填的优先；改了马上生效，不用重启 */
  const SET = openSettings(deps.dataDir, env);
  let settings = SET.read();
  const CONF = {};
  const ids = Object.keys(PROVIDERS).concat(FAKE_IMAGE ? [FAKE] : []);
  const confOf = (id) => {
    const base0 = PROVIDERS[id] || { name: "假接口（测试用）", base: "", model: "fake", conc: 8 };
    if (id === FAKE) return { id, name: base0.name, fake: true, key: "", keyFrom: "", base: "", model: "fake", conc: base0.conc, extra: null, timeout: 120000 };
    const U = id.toUpperCase(), s = (settings.providers || {})[id] || {};
    let extra = null;
    try { extra = JSON.parse(env["OCR_EXTRA_" + U] || "null"); } catch (e) { extra = null; }
    const key = s.keyEnc ? SET.dec(s.keyEnc) : "";
    return {
      id, name: base0.name, fake: false,
      key: key || String(env["OCR_KEY_" + U] || "").trim(), keyFrom: key ? "settings" : (env["OCR_KEY_" + U] ? "env" : ""),
      base: String(s.base || env["OCR_BASE_" + U] || base0.base).replace(/\/+$/, ""),
      model: String(s.model || env["OCR_MODEL_" + U] || base0.model),
      conc: Math.max(1, Number(env["OCR_CONC_" + U] || base0.conc || 1) || 1),
      extra: extra && typeof extra === "object" ? extra : (base0.extra || null),
      timeout: Math.max(15000, Number(env.OCR_TIMEOUT_MS || 120000) || 120000),
    };
  };
  for (const id of ids) {
    const p = Object.assign(confOf(id), { active: 0, queue: [] });
    p.gate = () => new Promise((res) => {
      const go = () => { p.active++; res(() => { p.active--; const nxt = p.queue.shift(); if (nxt) nxt(); }); };
      if (p.active < p.conc) go(); else p.queue.push(go);
    });
    CONF[id] = p;
  }
  const ready = (id) => { const p = CONF[id]; return !!(p && (p.fake || (p.key && p.base && p.model))); };
  let PRIMARY = "", VERIFY = "";
  const pickRoles = () => {
    PRIMARY = ready(settings.primary) ? settings.primary : ready(env.OCR_PRIMARY) ? env.OCR_PRIMARY : (FAKE_IMAGE ? FAKE : "tianyi");
    VERIFY = ready(settings.verify) ? settings.verify : ready(env.OCR_VERIFY) ? env.OCR_VERIFY : PRIMARY;
  };
  pickRoles();

  /* ---------- 对话大模型（智能助手「对话」页签 + 存疑格子的判断共用同一个配置） ----------
     和识别接口互相独立：设置存在 ocr-settings.json 的 chat 节（key 同样 AES 加密、后台填的优先于环境变量 CHAT_*）。
     直接填 地址 + 模型 + key：对话 / 判断要的是文本大模型，哪家 OpenAI 兼容的都行（超算网关、天翼、阿里…）。
     不配判断就不跑（识别照旧），所以配不配都不影响识别流水线本身。 */
  const chatConf = () => {
    const s = settings.chat || {};
    const key = s.keyEnc ? SET.dec(s.keyEnc) : String(env.CHAT_KEY || "").trim();
    const base = String(s.base || env.CHAT_BASE || "https://api.scnet.cn/api/llm/v1").replace(/\/+$/, "");
    const model = String(s.model || env.CHAT_MODEL || "").trim();
    const off = s.judge === false;   // 管理员可以单独关掉「存疑判断」（对话照常）
    return { key, base, model, off, ready: !!(key && base && model) };
  };
  let CHAT = chatConf();
  /* 数据问答的各工具实现（和模块级 CHAT_TOOLS 按 id 对上；都在这个作用域里拿得到 db / kqRosterSource），全部只读 */
  const CHAT_RUNS = {
    kaoqin_month: (a) => {
      const month = normMonthArg(a.month);
      const teams = db.prepare("SELECT grp, COUNT(*) AS n FROM kaoqin_people WHERE month = ? GROUP BY grp ORDER BY grp").all(month);
      const days = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT name) AS people FROM kaoqin_days WHERE month = ? AND code IS NOT NULL AND code != ''").get(month);
      const rv = db.prepare("SELECT COUNT(*) AS n FROM kaoqin_review WHERE month = ? AND state = 'pending'").get(month);
      const teamLine = teams.map((t) => t.grp + " " + t.n + "人").join("，");
      return { text: month + "：队伍 " + teams.length + " 个（" + (teamLine || "无") + "）；名单 " + teams.reduce((x, t) => x + t.n, 0) + " 人；有考勤格的 " + days.n + " 格、涉及 " + days.people + " 人；待校准存疑 " + rv.n + " 处。", used: true };
    },
    kaoqin_person: (a) => {
      const month = normMonthArg(a.month), nm = String(a.name || "").trim().slice(0, 20);
      if (!nm) return { text: "要查谁请给姓名。", used: false };
      const ppl = db.prepare("SELECT grp, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND (name = ? OR name LIKE ? || '(%')").all(month, nm, nm);
      if (!ppl.length) return { text: nm + " 在 " + month + " 的考勤名单里没有（可能还没顺延名单，或名字写法不同）。", used: true };
      const days = db.prepare("SELECT d, code, grp FROM kaoqin_days WHERE month = ? AND name = ? AND code IS NOT NULL AND code != '' ORDER BY d").all(month, nm);
      const byGrp = new Map();
      for (const r of days) { if (!byGrp.has(r.grp)) byGrp.set(r.grp, []); byGrp.get(r.grp).push(r.d + ":" + r.code); }
      const parts = [];
      for (const [grp, list] of byGrp) parts.push(grp + "：{" + list.join(" ") + "}");
      const p0 = ppl[0];
      return { text: nm + "（" + month + "，队伍 " + ppl.map((p) => p.grp).filter((x, i, a2) => a2.indexOf(x) === i).join("/") + "，" + [p0.gongcheng, p0.banzu, p0.gangwei].filter(Boolean).join("·") + "）：考勤格 " + days.length + " 个 " + (parts.join("；") || "（还没有考勤格）"), used: true };
    },
    kaoqin_review_list: (a) => {
      const month = normMonthArg(a.month);
      const rows = db.prepare("SELECT grp, name, d, note FROM kaoqin_review WHERE month = ? AND state = 'pending' AND kind = 'cell' ORDER BY grp, name, d").all(month);
      if (!rows.length) return { text: month + " 没有等着校准的存疑格。", used: true };
      const head = month + " 待校准 " + rows.length + " 处" + (rows.length > 40 ? "（列前 40）" : "") + "：";
      return { text: head + rows.slice(0, 40).map((r) => r.grp + "/" + r.name + " " + r.d + "号" + (r.note ? "（" + r.note.slice(0, 20) + "）" : "")).join("；"), used: true };
    },
    ocr_jobs_recent: () => {
      const rows = db.prepare("SELECT id, file, month, state, result, error FROM ocr_jobs ORDER BY id DESC LIMIT 10").all();
      if (!rows.length) return { text: "还没有识别任务。", used: true };
      const LABEL = { queued: "排队", running: "识别中", need_month: "等选月份", need_team: "等选队伍", failed: "失败", canceled: "已取消", done: "已写入" };
      return { text: "最近 " + rows.length + " 个识别任务：" + rows.map((r) => { let extra = ""; if (r.state === "done" && r.result) { try { const j = JSON.parse(r.result); extra = " " + (j.people || 0) + "人" + (j.cells || 0) + "格 存疑" + (j.doubt || 0); } catch (e) { /* 不带结果 */ } } if (r.state === "failed" && r.error) extra = "：" + String(r.error).slice(0, 60); return "#" + r.id + " " + LABEL[r.state] + " " + (r.month || "？月") + " " + String(r.file || "").slice(0, 24) + extra; }).join("；"), used: true };
    },
    daily_roster: (a) => {
      let d = String(a.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) d = new Date().toISOString().slice(0, 10);
      let src = null;
      try { src = kqRosterSource ? kqRosterSource() : null; } catch (e) { src = null; }
      if (!src) return { text: "暂时没有每日出勤名单数据。", used: true };
      const srcJ = typeof src === "string" ? (() => { try { return JSON.parse(src); } catch (e) { return null; } })() : src;
      const days = (srcJ && (srcJ.days || srcJ.detail || [])) || [];
      const day = days.find((x) => (x.d || x.date || x[0]) === d) || null;
      if (!day) return { text: d + " 在每日出勤名单里没有记录（名单一般只管最近的几天）。", used: true };
      const entries = day.entries || [];
      const lines = entries.slice(0, 80).map((e) => [e.name, e.process, e.machine, e.role].filter(Boolean).join("·"));
      return { text: d + " 出勤名单 " + entries.length + " 人" + (entries.length > 80 ? "（列前 80）" : "") + "：" + lines.join("；"), used: true };
    },
    kaoqin_moves: (a) => {
      const month = normMonthArg(a.month);
      const done = new Set(db.prepare("SELECT grp, name, result FROM kaoqin_cal_log WHERE month = ? AND kind = 'move'").all(month).map((l) => l.grp + "\u0001" + l.name + "\u0001" + l.result));
      const latest = new Map();
      for (const p of db.prepare("SELECT month, grp, name, banzu, gongcheng FROM kaoqin_people WHERE month < ? ORDER BY month").all(month)) {
        const key = String(p.name || "").replace(/\([^()]*\)$/, "");
        if (key) latest.set(key, p);
      }
      const out = [];
      for (const p of db.prepare("SELECT grp, name, banzu FROM kaoqin_people WHERE month = ? ORDER BY grp, rowid").all(month)) {
        const old = latest.get(String(p.name || "").replace(/\([^()]*\)$/, ""));
        if (!old || old.grp === p.grp) continue;
        if (done.has(p.grp + "\u0001" + p.name + "\u0001" + p.grp + "|" + String(p.banzu || ""))) continue;
        out.push(p.name + "：" + old.grp + " → " + p.grp);
        if (out.length >= 30) break;
      }
      return { text: month + " 队伍和以前不一样的有 " + out.length + " 人" + (out.length ? "：" + out.join("；") : "（或都已经确认过）"), used: true };
    },
  };
  const chatAdminInfo = () => ({ configured: CHAT.ready, base: CHAT.base, model: CHAT.model, judge: CHAT.ready && !CHAT.off, keyHint: CHAT.key ? CHAT.key.slice(0, 5) + "…" + CHAT.key.slice(-4) : "", from: (settings.chat || {}).keyEnc ? "settings" : (env.CHAT_KEY ? "env" : "") });
  // 文本对话（messages 里也可以带 image_url 的多模态内容，模型不支持时会报错，调用方自己兜底）
  async function chatLLM(messages, opt) {
    const o = opt || {};
    if (!CHAT.ready) throw new Error("还没有配置对话大模型：请管理员在智能助手页的设置卡里填地址、模型和 key");
    const body = { model: CHAT.model, temperature: o.temperature != null ? o.temperature : 0.2, max_tokens: o.maxTokens || 1200, messages };
    const r = await fetch(CHAT.base + "/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + CHAT.key, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(o.timeout || 120000) });
    const text = await r.text();
    if (r.status === 429 || r.status >= 500) throw retryable("对话大模型忙（HTTP " + r.status + "）", 3000);
    if (!r.ok) {
      let msg = text.slice(0, 200);
      try { const j = JSON.parse(text); msg = (j.error && (j.error.message || j.error.code)) || j.message || msg; } catch (e) { /* 不是 JSON */ }
      throw new Error("对话大模型拒绝了请求（HTTP " + r.status + "）：" + msg + (r.status === 430 ? "——这个模型可能还没有在你的超算控制台里开通" : (r.status === 401 || r.status === 403) ? "——检查 key" : r.status === 404 ? "——检查模型名" : ""));
    }
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error("对话大模型返回的不是 JSON"); }
    const c = j && j.choices && j.choices[0], content = c && c.message && c.message.content;
    return { text: typeof content === "string" ? content : Array.isArray(content) ? content.map((x) => (x && x.text) || "").join("") : "", usage: j.usage || null };
  }
  // 「测一下」（对话大模型）：纯文本 ping，不认图
  async function probeChat() {
    const t0 = Date.now();
    if (!CHAT.ready) return { id: "chat", ok: false, error: "还没填 key（或没填模型名）" };
    try {
      const r = await chatLLM([{ role: "user", content: '只把 ok 填进 JSON，像 {"code":"ok"} 这样，不要别的。' }], { maxTokens: 60, timeout: 45000, temperature: 0.01 });
      const got = probeAnswer(r.text);
      if (!got) return { id: "chat", ok: false, ms: Date.now() - t0, error: "接口通了，但回答是空的" };
      return { id: "chat", ok: true, ms: Date.now() - t0, say: got, model: CHAT.model };
    } catch (e) { return { id: "chat", ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 160) }; }
  }

  // 管理员看的那一份：每家配没配、key 从哪来（只给头尾几个字符）、用的什么模型和地址
  const adminConfig = () => ({
    providers: Object.keys(PROVIDERS).map((id) => { const p = CONF[id] || {}; return { id, name: PROVIDERS[id].name, model: p.model || PROVIDERS[id].model, base: p.base || PROVIDERS[id].base, configured: ready(id), from: p.keyFrom || "", keyHint: p.key ? p.key.slice(0, 5) + "…" + p.key.slice(-4) : "" }; }),
  });
  // 「测一下」：拿一张记号示例图问这家接口，看通不通、认不认得出（不识别考勤，就十几个 token）
  // 2026-12-18 线上代填 key 时改的（原来「测一下」对阿里直接 400、对天翼答一个空的 {}）：
  // ① 提问里要明确要 JSON：阿里要求带 response_format 时提问里必须有 json 这个词，否则 400；天翼在 JSON 模式下不问 JSON 会答空的 {}。
  // ② 和真正识别时一样把记号示例图一起给：单问一张手写的 Y1，四家都答成「丫」「YI」「不」；前面附上 Y1 / Y3 示例、再问最后一张是哪一个，四家都答 {"code":"Y1"}。
  // ③ 超时放宽到 45 秒：天翼忙的时候一次要 30 多秒，慢但能用，让它把时间显示出来
  async function probeProvider(id) {
    const p = CONF[id], t0 = Date.now();
    if (!p) return { id, ok: false, error: "没有这家接口" };
    if (!ready(id)) return { id, ok: false, error: "还没填 key" };
    try {
      const refs = REFS.slice(0, 6), ref = refs[0] || null;   // 最后一张 = 第一个示例，答对它 = 认出
      const ask = ref
        ? "前面 " + refs.length + " 张图依次是记号示例：" + refs.map((r) => r.code).join("、") + "。最后一张图里手写的记号是哪一个？只把记号本身填进 JSON，像 {\"code\":\"记号\"} 这样，不要别的。"
        : "只把 ok 填进 JSON，像 {\"code\":\"ok\"} 这样。";
      const body = { model: p.model, temperature: 0.01, max_tokens: 60, messages: [{ role: "user", content: refs.map((r) => ({ type: "image_url", image_url: { url: r.url } })).concat(ref ? [{ type: "image_url", image_url: { url: ref.url } }] : [], [{ type: "text", text: ask }]) }] };
      if (p.extra) Object.assign(body, p.extra);
      const r = await fetch(p.base + "/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + p.key, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      let say = "";
      try { say = String((((JSON.parse(text).choices || [])[0] || {}).message || {}).content || ""); } catch (e) { /* 下面按状态码报 */ }
      if (!r.ok) { let msg = ""; try { msg = (JSON.parse(text).error || {}).message || ""; } catch (e) { /* 原样 */ } return { id, ok: false, ms: Date.now() - t0, error: "HTTP " + r.status + (msg ? "：" + String(msg).slice(0, 120) : "") }; }
      const got = probeAnswer(say);
      if (!got) return { id, ok: false, ms: Date.now() - t0, error: "接口通了，但没有认出记号（回答是空的）" };
      return { id, ok: true, ms: Date.now() - t0, say: got, model: p.model, expects: ref ? ref.code : "" };
    } catch (e) { return { id, ok: false, ms: Date.now() - t0, error: String(e.message || e).slice(0, 160) }; }
  }

  const retryable = (message, wait) => { const e = new Error(message); e.retry = true; e.wait = wait; return e; };

  async function chatOnce(p, images, prompt, opt) {
    const body = {
      model: p.model, temperature: 0.01, max_tokens: (opt && opt.maxTokens) || 500,   // 温度给 0.01 而不是 0：有的接口不收 0
      messages: [{ role: "user", content: images.map((u) => ({ type: "image_url", image_url: { url: u } })).concat([{ type: "text", text: prompt }]) }],
    };
    if (p.extra) Object.assign(body, p.extra);
    let r;
    try {
      r = await fetch(p.base + "/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + p.key, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeout) });
    } catch (e) { throw retryable("连不上识别接口「" + p.name + "」：" + String(e.message || e), 3000); }
    const text = await r.text();
    if (r.status === 429) throw retryable("识别接口「" + p.name + "」忙（429）", 2500);
    if (r.status >= 500) throw retryable("识别接口「" + p.name + "」出错（HTTP " + r.status + "）", 2000);
    if (!r.ok) {
      let msg = text.slice(0, 200);
      try { const j = JSON.parse(text); msg = (j.error && (j.error.message || j.error.code)) || j.message || msg; } catch (e) { /* 不是 JSON */ }
      throw new Error("识别接口「" + p.name + "」拒绝了请求（HTTP " + r.status + "）：" + msg + ((r.status === 401 || r.status === 403) ? "——检查密钥和模型名" : r.status === 404 ? "——检查模型名" : ""));
    }
    let j;
    try { j = JSON.parse(text); } catch (e) { throw retryable("识别接口「" + p.name + "」返回的不是 JSON", 1500); }
    const c = j && j.choices && j.choices[0], content = c && c.message && c.message.content;
    return { text: typeof content === "string" ? content : Array.isArray(content) ? content.map((x) => (x && x.text) || "").join("") : "", usage: j.usage || null };
  }

  /* 假接口：不看图，按流水线递进来的 meta 给固定的回答 */
  function fakeChat(task, meta) {
    if (task === "cells") {
      const m = {};
      for (const d of meta.days || []) { if (d <= 3) m[d] = "Y1"; if (meta.row === 2 && d === 5) m[d] = meta.pass === "A" ? "Y3" : "Y1"; }   // 第 2 行 5 号：两遍不一样 → 存疑
      // 文件名带「长候选」的：第 2 行 5 号这一遍多说了一句不是记号的话（真表上阿里那家第二遍出过）→ 存疑的候选里要把它去掉，写入不能被导入通道拦下
      return JSON.stringify({ m, alt: meta.long && meta.row === 2 ? { 5: "有涂改可能是首或其他潦草记号" } : {} });
    }
    if (task === "names") {
      // 文件名带「乱名」的：第 3 行只读出一个字（考勤表上确实有只写个姓的）→ 这一行按「认不出来」跳过，不能让它挡住整张表写入
      const rows = meta.r0 === 1 ? [{ i: 0, name: "测试甲", bh: "1", sure: true }, { i: 1, name: "测试乙", bh: "2", sure: true }] : [];
      if (meta.odd && meta.r0 === 1) rows.push({ i: 2, name: "赵", bh: "", sure: false });
      // 文件名带「值班长」的：第 3 行写的是称呼（表尾的「值班长」一行）→ 这一行跳过，不能当新员工写进去
      if (meta.title && meta.r0 === 1) rows.push({ i: 2, name: "值班长", bh: "", sure: false });
      return JSON.stringify({ rows });
    }
    if (task === "header-left") return JSON.stringify({ company: "假公司", workshop: "", team: "假班组" });
    if (task === "header-right") return JSON.stringify({ year: null, month: null });
    if (task === "name-verify") return JSON.stringify({ pick: 1, read: meta.cands[0], sure: true });
    return "{}";
  }

  /* 问一次（带重试）。images = dataURL 数组；meta 只有假接口用 */
  async function chat(pid, task, images, prompt, opt, meta, j) {
    const p = CONF[pid];
    if (!p) throw new Error("没有配置识别接口「" + pid + "」");
    const release = await p.gate();
    try {
      for (let attempt = 1; ; attempt++) {
        if (p.fake) { await sleep(5); return { text: fakeChat(task, meta || {}), usage: null }; }
        try { return await chatOnce(p, images, prompt, opt); }
        catch (e) {
          if (!e.retry || attempt >= 8) throw e;
          const wait = Math.min(15000, (e.wait || 2000) * attempt);
          if (j) { j.work.usage = j.work.usage || { calls: 0, ms: 0, in: 0, out: 0, retries: 0 }; j.work.usage.retries = (j.work.usage.retries || 0) + 1; }
          console.warn("[扫描件识别] 任务 #" + (j ? j.id : "?") + "：接口「" + p.name + "」这一下没成（" + e.message + "），" + Math.round(wait / 1000) + " 秒后重试（第 " + attempt + " 次）");
          await sleep(wait);
        }
      }
    } finally { release(); }
  }

  async function askJSON(j, pid, task, images, prompt, opt, meta) {
    const t0 = Date.now();
    const r = await chat(pid, task, images, prompt, opt, meta, j);
    j.work.usage = j.work.usage || { calls: 0, ms: 0, in: 0, out: 0 };
    j.work.usage.calls++; j.work.usage.ms += Date.now() - t0;
    if (r.usage) { j.work.usage.in += Number(r.usage.prompt_tokens) || 0; j.work.usage.out += Number(r.usage.completion_tokens) || 0; }
    return extractJSON(r.text);
  }

  /* ---------- 图像处理（kq-image.py） ---------- */
  function py(args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const childEnv = Object.assign({}, process.env, { PYTHONIOENCODING: "utf-8" });
      if (childEnv.KQ_PYTHONPATH) childEnv.PYTHONPATH = childEnv.KQ_PYTHONPATH + (childEnv.PYTHONPATH ? path.delimiter + childEnv.PYTHONPATH : "");
      execFile(deps.pythonExe(), [SCRIPT].concat(args), { maxBuffer: 64e6, timeout: timeoutMs || 180000, env: childEnv, windowsHide: true, encoding: "utf8" }, (err, so, se) => {
        const line = String(so || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
        let out = null;
        try { out = JSON.parse(line); } catch (e) { /* 不是 JSON */ }
        if (out && typeof out.ok === "boolean") return resolve(out);
        reject(new Error("图像处理脚本没有正常返回：" + String(se || (err && err.message) || "").trim().slice(-300)));
      });
    });
  }
  const jobDir = (id) => path.join(OCR_DIR, String(id));
  const origPath = (j) => path.join(jobDir(j.id), "orig." + (j.work.ext || "jpg"));
  const pagePath = (j) => path.join(jobDir(j.id), "page.jpg");
  const viewPath = (j) => path.join(jobDir(j.id), "view.jpg");     // 给页面看的缩小版整页图（没有就退回 page.jpg）
  const thumbPath = (j) => path.join(jobDir(j.id), "thumb.jpg");
  const mimeOf = (j) => (FAKE_IMAGE ? "image/png" : "image/jpeg");
  const toDataURL = (file, j) => "data:" + mimeOf(j) + ";base64," + fs.readFileSync(file).toString("base64");

  /* 批量裁图：specs = [{ name, x, y, w, h, s, q }] → { name: { file, x, y, w, h } }（x y w h 是实际裁出来的位置和大小） */
  async function cropMany(j, specs) {
    const out = {};
    if (!specs.length) return out;
    const dir = path.join(jobDir(j.id), "crops");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    for (const s of specs) if (Number.isFinite(s.x)) { s.x = Math.round(s.x); s.y = Math.round(s.y); s.w = Math.max(1, Math.round(s.w)); s.h = Math.max(1, Math.round(s.h)); }   // 拼格子条的条目没有 x y w h
    if (FAKE_IMAGE) {
      for (const s of specs) { const file = path.join(dir, s.name + ".png"); fs.writeFileSync(file, tinyPng(4, 4, [200, 170, 120])); out[s.name] = { file, x: s.x, y: s.y, w: s.w, h: s.h }; }
      return out;
    }
    const specFile = path.join(dir, "spec-" + Date.now() + "-" + Math.round(Math.random() * 1e6) + ".json");
    fs.writeFileSync(specFile, JSON.stringify(specs));
    const r = await py(["cropmany", pagePath(j), specFile, dir], 180000);
    try { fs.unlink(specFile, () => {}); } catch (e) { /* 留着也无妨 */ }
    if (!r.ok || !Array.isArray(r.items)) throw new Error("裁图失败：" + ((r && r.error) || "脚本没有返回结果"));
    for (const it of r.items) if (it && it.name) out[it.name] = { file: path.join(dir, it.name + ".jpg"), x: Number(it.x), y: Number(it.y), w: Number(it.w), h: Number(it.h) };
    return out;
  }

  /* ---------- 任务：存取 ---------- */
  const JCOLS = "j.id, j.file, j.size, j.month, j.state, j.step, j.p_done, j.p_total, j.p_text, j.sheet, j.team, j.question, j.result, j.error, j.batch_id, j.by_user, j.at, j.done_at, b.undone_at";
  const getRow = (id) => db.prepare("SELECT " + JCOLS + " FROM ocr_jobs j LEFT JOIN import_batches b ON b.id = j.batch_id WHERE j.id = ?").get(Number(id));
  function view(r, full) {
    if (!r) return null;
    const o = {
      id: r.id, file: r.file, size: r.size, month: r.month, state: r.state, step: r.step,
      progress: { done: r.p_done, total: r.p_total, text: r.p_text },
      sheet: r.sheet || null, team: pj(r.team), question: pj(r.question), result: pj(r.result), error: r.error,
      by: r.by_user, at: r.at, doneAt: r.done_at,
      batch: r.batch_id ? { id: r.batch_id, module: "kaoqin", undone: !!r.undone_at } : null,
    };
    const res = pj(r.result);
    if (!full) { o.rosterFixApplied = (res && res.rosterFixApplied) || null; return o; }   // 列表里只带「名单待改的改了没有」（跟着结果存在库里，不用去读 work.json）
    const w = loadWork(r.id) || {};
    o.w = w.origW || null; o.h = w.origH || null;
    o.logs = w.logs || [];
    o.people = w.people || [];
    o.rosterFix = w.rosterFix || []; o.rosterFixApplied = w.rosterFixApplied || (res && res.rosterFixApplied) || null;
    o.grid = w.grid ? Object.assign({ rows: 20, days: 31 }, w.grid) : null;
    o.usage = w.usage || null;
    o.pageUrl = "/api/ocr/jobs/" + r.id + "/page"; o.thumbUrl = "/api/ocr/jobs/" + r.id + "/thumb";
    return o;
  }
  function loadWork(id) {
    try { return JSON.parse(fs.readFileSync(path.join(jobDir(id), "work.json"), "utf8")); } catch (e) { return null; }
  }
  let saveChain = Promise.resolve();
  function saveWork(j) {   // 并发认的时候几个段会同时要存：排成一队，后存的总是最新的那份
    const file = path.join(jobDir(j.id), "work.json"), tmp = file + ".tmp";
    const data = JSON.stringify(j.work);
    saveChain = saveChain.then(() => { fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }).catch((e) => { console.error("[扫描件识别] 存中间结果失败", e.message); });
    return saveChain;
  }
  function setJob(id, patch) {
    const keys = [], vals = [];
    for (const [k, v] of Object.entries(patch)) { keys.push(k + " = ?"); vals.push(v === undefined ? null : v); }
    db.prepare("UPDATE ocr_jobs SET " + keys.join(", ") + " WHERE id = ?").run(...vals, Number(id));
  }
  const prog = (j, step, done, total, text) => setJob(j.id, { step, p_done: done, p_total: total, p_text: text });
  function log(j, text) { j.work.logs = (j.work.logs || []); j.work.logs.push(clock() + " " + text); if (j.work.logs.length > 300) j.work.logs = j.work.logs.slice(-300); saveWork(j); }
  function stop(j, patch, text) { setJob(j.id, Object.assign({ step: "", done_at: Date.now() }, patch)); j.work.logs.push(clock() + " " + text); saveWork(j); throw STOP; }
  function fail(j, message, text) {
    setJob(j.id, { state: "failed", step: "", error: String(message).slice(0, 600), done_at: Date.now() });
    j.work.logs.push(clock() + " 没认完：" + (text || message));
    saveWork(j);
    console.error("[扫描件识别] 任务 #" + j.id + " 失败：" + message);
    throw STOP;
  }

  /* ---------- 队列：一次认一个任务（接口的并发在各家自己的闸门里） ---------- */
  const active = new Map();   // id → { cancel:false }
  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const row = db.prepare("SELECT id FROM ocr_jobs WHERE state = 'queued' ORDER BY id LIMIT 1").get();
        if (!row || active.size) break;
        await runJob(row.id);
      }
    } catch (e) { console.error("[扫描件识别] 队列出错", e); }
    finally { pumping = false; }
  }

  async function runJob(id) {
    const act = { cancel: false };
    active.set(id, act);
    const r0 = getRow(id);
    const j = { id: Number(id), work: loadWork(id) || { logs: [], segs: {} }, act };
    const cancelled = () => { if (!act.cancel) return false; stop(j, { state: "canceled", p_text: "已取消" }, "取消了"); return true; };
    try {
      setJob(id, { state: "running", error: null, done_at: null });
      log(j, "开始识别");
      await stepLocate(j);
      if (cancelled()) return;
      const header = await stepHeader(j);
      if (cancelled()) return;
      j.month = await resolveMonth(j, header);
      if (cancelled()) return;
      await stepNames(j);                             // 先读姓名：第一次见到的表拿姓名去各队名单里对，对得上就不用问人
      if (cancelled()) return;
      j.team = await resolveTeam(j, header);
      if (cancelled()) return;
      await stepCells(j);
      if (cancelled()) return;
      const final = await stepMatch(j);
      if (cancelled()) return;
      await stepJudge(j, final);
      if (cancelled()) return;
      await stepWrite(j, final);
    } catch (e) {
      if (e !== STOP) {
        const msg = String((e && e.message) || e).slice(0, 600);
        setJob(id, { state: "failed", step: "", error: msg, done_at: Date.now() });
        j.work.logs.push(clock() + " 出错：" + msg);
        saveWork(j);
        console.error("[扫描件识别] 任务 #" + id + " 出错", e);
      }
    } finally { active.delete(id); }
  }

  /* ---------- 第 1 步：版面定位 ---------- */
  async function stepLocate(j) {
    if (j.work.grid && fs.existsSync(pagePath(j))) return;
    prog(j, "locate", 1, 7, "版面定位（摆正、对齐表格线）");
    if (!fs.existsSync(jobDir(j.id))) fs.mkdirSync(jobDir(j.id), { recursive: true });
    let g;
    if (FAKE_IMAGE) {
      g = { w: 1200, h: 800, scale: 2, cw: 100, rh: 100, gx: 300, gy: 200, ix: 0, hy: 0, vlines: [0, 80, 250, 278, 300], hlines: [120, 200, 300, 400], exif_time: null, conf: { grid: 1 } };
      fs.writeFileSync(pagePath(j), tinyPng(240, 120, [255, 255, 255]));
      fs.writeFileSync(thumbPath(j), tinyPng(60, 30, [255, 255, 255]));
    } else {
      const r = await py(["rectify", origPath(j), pagePath(j)], 240000);
      if (!r.ok) return fail(j, "认不出表格线：" + String(r.error || "照片里的表格不完整或太歪").slice(0, 200) + "。换一张拍得正一点、能看全表格的照片再传", "版面定位失败");
      g = r;
      // 列表里的小缩略图、详情里看的整页图（带宽只有 3M，页面里不放原始的大图；原图和 2 倍的整页图留着裁格子用）
      await py(["thumb", origPath(j), thumbPath(j), "560"], 90000).catch(() => null);
      await py(["thumb", pagePath(j), viewPath(j), "1600"], 90000).catch(() => null);
    }
    // w h = 整页图（校正后）的尺寸，格子坐标都是它上面的像素；原图的尺寸另记在 origW / origH
    j.work.grid = { w: Number(g.pw || g.w) || Number(g.w), h: Number(g.ph || g.h) || Number(g.h), scale: Number(g.scale) || 2, cw: Number(g.cw), rh: Number(g.rh), gx: Number(g.gx), gy: Number(g.gy), ix: Number(g.ix), hy: Number(g.hy), vlines: g.vlines || [], hlines: g.hlines || [], conf: g.conf || null };
    j.work.exifTime = g.exif_time || null;
    j.work.origW = Number(g.w); j.work.origH = Number(g.h);
    if (!FAKE_IMAGE) {
      // 每一格内部有多少墨点：干干净净的格子不用问模型（只认有笔迹的格子）
      try {
        const gf = path.join(jobDir(j.id), "grid.json");
        fs.writeFileSync(gf, JSON.stringify({ gx: j.work.grid.gx, gy: j.work.grid.gy, cw: j.work.grid.cw, rh: j.work.grid.rh }));
        const ir = await py(["ink", pagePath(j), gf], 120000);
        j.work.ink = ir.ok && Array.isArray(ir.ink) ? ir.ink : null;
      } catch (e) { j.work.ink = null; }
    }
    saveWork(j);
    log(j, "版面定位完成：校正后一格 " + g.cw + "×" + g.rh + " 像素，质量 " + (g.conf ? Number(g.conf.grid).toFixed(2) : "-") + (j.work.ink ? "，有笔迹的格子 " + j.work.ink.reduce((a, r) => a + r.filter((x) => x >= INK_MIN).length, 0) + " 个" : ""));
  }

  /* ---------- 第 2 步：表头（公司 / 班组 / 年月） ---------- */
  async function stepHeader(j) {
    if (j.work.header) return j.work.header;
    prog(j, "header", 2, 7, "读表头（公司 / 班组 / 年月）");
    const g = j.work.grid, right = g.gx + 31 * g.cw + Math.round(g.cw * 1.2), mid = g.gx + Math.round(18.5 * g.cw);
    const hy = Math.max(1, g.gy - g.hy), fit = (w) => Math.min(1, 1400 / w);
    const files = await cropMany(j, [
      { name: "hdr-l", x: g.ix, y: g.hy, w: mid - g.ix, h: hy, s: fit(mid - g.ix), q: 85 },
      { name: "hdr-r", x: mid, y: g.hy, w: right - mid, h: hy, s: fit(right - mid), q: 85 },
    ]);
    const l = await askJSON(j, PRIMARY, "header-left", [toDataURL(files["hdr-l"].file, j)], P.headerLeft) || {};
    const r = await askJSON(j, PRIMARY, "header-right", [toDataURL(files["hdr-r"].file, j)], P.headerRight) || {};
    const num = (v) => { const n = Number(v); return n >= 2000 && n <= 2100 ? Math.round(n) : null; };
    const mon = (v) => { const n = Number(v); return n >= 1 && n <= 12 ? Math.round(n) : null; };
    j.work.header = { company: String(l.company || "").trim().slice(0, 40), workshop: String(l.workshop || "").trim().slice(0, 20), team: String(l.team || "").trim().slice(0, 20), year: num(r.year), month: mon(r.month), from: "header" };
    saveWork(j);
    log(j, "表头：" + [j.work.header.company, j.work.header.workshop, j.work.header.team].filter(Boolean).join(" · ") + (j.work.header.year ? " · " + j.work.header.year + " 年 " + j.work.header.month + " 月" : ""));
    return j.work.header;
  }

  /* 月份：人已经选过的 → 文件名 → 表头 → 拍照时间；都不行就问人 */
  function monthFromFile(file) {
    const s = String(file || "");
    let m = /^(20\d{2})[-_.]?(\d{2})(?:[^0-9]|$)/.exec(s);
    if (!m) m = /(20\d{2})[-_.](\d{1,2})[-_.](\d{1,2})(?![0-9])/.exec(s);
    if (!m) m = /[_-](20\d{2})(\d{2})(\d{2})(?![0-9])/.exec(s);
    if (!m) return null;
    const mo = Number(m[2]);
    return mo >= 1 && mo <= 12 ? m[1] + "-" + String(mo).padStart(2, "0") : null;
  }
  const monthOk = (m) => m >= monthShift(thisMonth(), -13) && m <= monthShift(thisMonth(), 1);

  async function resolveMonth(j, header) {
    const row = getRow(j.id);
    if (row.month) return row.month;
    const byName = monthFromFile(j.work.fileName), byHead = header.year && header.month ? header.year + "-" + String(header.month).padStart(2, "0") : null;
    const ex = /^(\d{4})[:-](\d{2})/.exec(String(j.work.exifTime || "")), byExif = ex && Number(ex[2]) >= 1 && Number(ex[2]) <= 12 ? ex[1] + "-" + ex[2] : null;
    const pick = [["文件名", byName], ["表头", byHead], ["拍照时间", byExif]].find(([, m]) => m && monthOk(m));
    if (!pick) {
      setJob(j.id, { state: "need_month", step: "", done_at: Date.now(), question: JSON.stringify({ kind: "month", text: "认不出这张表是哪个月的（文件名、表头、拍照时间都看不出来），请选一下", options: uniq([byHead, byExif, thisMonth(), monthShift(thisMonth(), -1), monthShift(thisMonth(), 1)].filter(Boolean)) }) });
      log(j, "认不出月份，等人选"); saveWork(j);
      throw STOP;
    }
    setJob(j.id, { month: pick[1] });
    log(j, "月份：" + pick[1] + "（看" + pick[0] + "）");
    return pick[1];
  }

  /* 队伍 / 工程 / 班组：一张考勤表就是考勤名单里的一个分组（队伍 × 工程 × 班组）。26 张真实表验证过：表上对得上名单的人，
     20 张全落在同一个分组里，另外 6 张只多出 1 个人。所以拿表上的姓名去名单里对，哪个分组命中最多就是哪张表——
     不靠表头（表头是手写在印刷的「分厂 / 车间 / 组」中间的，和印刷字叠在一起，模型读出来的一张一个样），表头 / 文件名里读出的
     分厂 / 车间 / 组只在几个分组打平时当加分项。顺序：人已经选过的 → 按表上的人对分组 → 上次记下的（按表上的人、文件名记）
     → 问人 */
  const normKey = (s) => String(s || "").replace(/\s+/g, "").replace(/(有限责任公司|股份有限公司|有限公司|公司|集团)$/g, "").replace(/[（）()·，,。.、\-_=:：;；'"/\\]/g, "").toUpperCase();
  const partLabel = (p) => [p.grp, p.gongcheng, p.banzu].filter(Boolean).join(" · ");
  const validNames = (j) => uniq((j.work.names || []).map((n) => normName(n.raw)).filter((k) => k && k.length >= 2 && !/[\uFFFD?？]/.test(k)));
  // 这个月（这个月还没有名单的队伍用上个月的，离职的不要）的全部名单
  function allRoster(month) {
    const prev = (db.prepare("SELECT MAX(month) AS m FROM kaoqin_people WHERE month < ?").get(month) || {}).m || "";
    return uniq(db.prepare("SELECT DISTINCT grp FROM kaoqin_people WHERE month IN (?, ?) ORDER BY grp").all(month, prev).map((r) => r.grp).filter(Boolean))
      .flatMap((grp) => rosterFor(month, grp).map((p) => Object.assign({ grp }, p)));
  }
  // 表上的姓名在各分组里各命中了几个（同名的人在库里存成「姓名(班组)」，去掉后缀算）
  function sheetParts(roster, names) {
    const parts = new Map(), byName = new Map();
    for (const p of roster) {
      const key = p.grp + "\u0001" + (p.gongcheng || "") + "\u0001" + (p.banzu || "");
      if (!parts.has(key)) parts.set(key, { key, grp: p.grp, gongcheng: p.gongcheng || "", banzu: p.banzu || "", size: 0, hit: [] });
      parts.get(key).size++;
      const b = normName(p.base);
      if (!byName.has(b)) byName.set(b, new Set());
      byName.get(b).add(key);
    }
    for (const k of names) for (const key of byName.get(k) || []) parts.get(key).hit.push(k);
    return [...parts.values()];
  }
  // 表头 / 文件名里读出来的字 → 线索：组别字母、工程（连同常见的认错写法：车厘出 / 车围延 / 车辆…）、队伍（名字去掉「劳务」后出现在分厂里）
  function headerHints(header, fileName, roster) {
    const text = normKey([header.company, header.workshop, header.team].join("")) + "|" + normKey(String(fileName || "").replace(/\.[^.]+$/, ""));
    const letter = (/[ABC]/.exec(normKey(header.team)) || [])[0] || "";
    const gcs = uniq(roster.map((p) => p.gongcheng).filter(Boolean));
    let gongcheng = gcs.find((g) => text.includes(normKey(g))) || "";
    if (!gongcheng) {
      const loose = [["帘", "帘裁"], ["圈", "钢丝圈"], ["延", "压延"], ["裁", "钢裁"], ["出", "压出"]].find(([ch, g]) => text.includes(ch) && gcs.includes(g));
      gongcheng = loose ? loose[1] : "";
    }
    const hits = uniq(roster.map((p) => p.grp)).map((g) => ({ g, core: g.replace(/劳务$/, "") })).filter((x) => x.core.length >= 2 && text.includes(normKey(x.core))).sort((a, b) => b.core.length - a.core.length);
    return { letter, gongcheng, grp: hits.length && (hits.length === 1 || hits[0].core.length > hits[1].core.length) ? hits[0].g : "" };
  }
  const fileKey = (file) => "file:" + normKey(String(file || "").replace(/\.[^.]+$/, "").replace(/^.*?(20\d{2}[-_.]?\d{2}([-_.]?\d{2})?_?)/, ""));
  // 上次记下的：同一个文件名，或表上的人和上次某张表大半相同（至少一半）
  function findRemembered(names, file) {
    const maps = db.prepare("SELECT key, grp, banzu, gongcheng, gangwei FROM ocr_sheet_map").all().filter((x) => x.grp);
    const byFile = maps.find((x) => x.key === fileKey(file));
    if (byFile) return { map: byFile, how: "文件名上次出现过" };
    const cur = new Set(names);
    let best = null;
    for (const m of maps) {
      if (!m.key.startsWith("people:")) continue;
      const old = uniq(m.key.slice(7).split(",")), inter = old.filter((n) => cur.has(n)).length;
      if (!inter) continue;
      const sim = inter / new Set(old.concat(names)).size;
      if (!best || sim > best.sim) best = { map: m, sim, inter, how: "表上有 " + inter + " 个人和上次那张表相同" };
    }
    return best && best.sim >= 0.5 ? best : null;
  }
  // 记住「这种表属于哪个队伍 / 工程 / 班组」：按表上的姓名（下个月基本还是这些人）和去掉月份的文件名各记一条；不按表头记
  function rememberSheet(j, team, byUser) {
    const w = loadWork(j.id) || {}, h = w.header || {}, names = validNames({ work: w });
    const rows = [];
    if (names.length) rows.push(["people:" + names.slice(0, 60).join(","), h.company || "", h.team || ""]);
    if (fileKey(w.fileName || getRow(j.id).file) !== "file:") rows.push([fileKey(w.fileName || getRow(j.id).file), "", ""]);
    for (const [key, company, teamText] of rows) {
      db.prepare("INSERT INTO ocr_sheet_map (key, company, team, grp, banzu, gongcheng, gangwei, label, by_user, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET company = EXCLUDED.company, team = EXCLUDED.team, grp = EXCLUDED.grp, banzu = EXCLUDED.banzu, gongcheng = EXCLUDED.gongcheng, gangwei = EXCLUDED.gangwei, label = EXCLUDED.label, by_user = EXCLUDED.by_user, at = EXCLUDED.at")
        .run(key, company, teamText, team.grp, team.banzu || "", team.gongcheng || "", team.gangwei || "", String(w.fileName || getRow(j.id).file || "").slice(0, 80), byUser, Date.now());
    }
    return rows.length;
  }
  async function resolveTeam(j, header) {
    const row = getRow(j.id);
    if (row.team) return pj(row.team);
    const roster = allRoster(j.month), names = validNames(j);
    const hints = headerHints(header, j.work.fileName || row.file, roster);
    const parts = sheetParts(roster, names)
      .map((p) => Object.assign(p, { score: p.hit.length * 2 + (hints.letter && p.banzu === hints.letter ? 1 : 0) + (hints.gongcheng && p.gongcheng === hints.gongcheng ? 1 : 0) + (hints.grp && p.grp === hints.grp ? 1 : 0) }))
      .sort((a, b) => b.hit.length - a.hit.length || b.score - a.score || b.size - a.size);
    const take = (team, why, byUser) => {
      setJob(j.id, { team: JSON.stringify(team), sheet: headOf(header) });
      rememberSheet(j, team, byUser);
      writeAudit({ username: row.by_user, role: row.by_role || "editor" }, "ocr_sheet_map", "表的归属：" + partLabel(team) + "（" + why + "；" + String(j.work.fileName || row.file).slice(0, 40) + "）", j.work.ip || "");
      log(j, "归属：" + partLabel(team) + "（" + why + "）");
      return team;
    };
    // 1. 表上的姓名在哪个分组里命中最多（命中数打平时看表头 / 文件名里的组别、工程、分厂对不对得上，还打平就不猜）
    const best = parts[0], second = parts.find((p) => p !== best && p.hit.length > 0);
    if (best && best.hit.length && (!second || best.score > second.score)) {
      const agree = [hints.letter && best.banzu === hints.letter ? "组别" : "", hints.gongcheng && best.gongcheng === hints.gongcheng ? "工程" : "", hints.grp && best.grp === hints.grp ? "分厂" : ""].filter(Boolean);
      return take({ grp: best.grp, gongcheng: best.gongcheng, banzu: best.banzu, gangwei: "" }, "表上 " + best.hit.length + " 个人在名单的这个分组里" + (agree.length ? "，表头的" + agree.join(" / ") + "也对得上" : ""), "system");
    }
    // 2. 名单里对不上（都是新员工，或几个分组打平）：上次记下的
    const rem = findRemembered(names, j.work.fileName || row.file);
    if (rem) return take({ grp: rem.map.grp, gongcheng: rem.map.gongcheng || "", banzu: rem.map.banzu || "", gangwei: rem.map.gangwei || "" }, rem.how + "，按上次记下的", "system");
    // 3. 问人：猜几个（对得上人的在前；一个都对不上就按表头 / 文件名像哪个分组）
    const like = (p) => (hints.letter && p.banzu === hints.letter ? 1 : 0) + (hints.gongcheng && p.gongcheng === hints.gongcheng ? 1 : 0) + (hints.grp && p.grp === hints.grp ? 1 : 0);
    const guess = parts.map((p) => Object.assign(p, { like: like(p) })).filter((p) => p.hit.length || p.like >= (hints.gongcheng || hints.grp ? 1 : 2))
      .sort((a, b) => b.hit.length - a.hit.length || b.like - a.like || b.size - a.size).slice(0, 5)
      .map((p) => ({ grp: p.grp, gongcheng: p.gongcheng, banzu: p.banzu, why: p.hit.length ? "表上有 " + p.hit.length + " 个人在这个分组里" : "表头 / 文件名像是这个" }));
    const g = j.work.grid;
    const q = { kind: "team", text: "认不出这张表属于哪个队伍 / 工程 / 班组：请选一下（选过一次以后自动带出）", head: headOf(header), options: uniq(roster.map((p) => p.grp)), guess, cropUrl: "/api/ocr/jobs/" + j.id + "/crop?x=" + g.ix + "&y=" + g.hy + "&w=" + (g.gx + 31 * g.cw + g.cw - g.ix) + "&h=" + Math.max(40, g.gy - g.hy) };
    setJob(j.id, { state: "need_team", step: "", done_at: Date.now(), sheet: headOf(header), question: JSON.stringify(q) });
    log(j, "认不出归属，等人选（表头：" + headOf(header) + "；名单里对得上的人：" + (best && best.hit.length ? best.hit.length + " 个，最多的是 " + partLabel(best) : "没有") + "）");
    saveWork(j);
    throw STOP;
  }
  const headOf = (header) => [header.company, header.workshop, header.team].filter(Boolean).join(" · ");

  /* ---------- 第 3 步：姓名列 ---------- */
  function nameCol(j) {
    const g = j.work.grid, infoW = g.gx - g.ix;
    const vl = (g.vlines || []).filter((x) => x >= g.ix - 3 && x <= g.gx + 3).sort((a, b) => a - b);
    // 编号 | 姓名 | 性别 | 岗位 四条内线都在：姓名 = 第 2 列；线没找全就按版式的比例（编号 20%、姓名 59%）
    if (vl.length >= 5) return [vl[1], vl[2]];
    return [g.ix + infoW * 0.2, g.ix + infoW * 0.79];
  }
  async function stepNames(j) {
    if (j.work.names) return;
    prog(j, "names", 3, 7, "读姓名列");
    const g = j.work.grid, nc = nameCol(j), out = [];
    j.work.nameCol = nc;
    const starts = [1, 6, 11, 16];
    const files = await cropMany(j, starts.map((r0) => ({ name: "names-" + r0, x: g.ix, y: g.gy + (r0 - 1) * g.rh - 4, w: nc[1] - g.ix + 6, h: 5 * g.rh + 8, s: 1, q: 88 })));
    const odd = /乱名/.test(String(getRow(j.id).file || ""));   // 只给假接口用：文件名带「乱名」的第 3 行只读出一个字
    for (const r0 of starts) {
      if (j.act.cancel) return;
      const o = await askJSON(j, PRIMARY, "names", [toDataURL(files["names-" + r0].file, j)], P.names(r0), { maxTokens: 400 }, { r0, odd, title: /值班长/.test(String(getRow(j.id).file || "")) });
      // 接口要求回答是 JSON 对象（不能是数组），所以套在 rows 里；有的模型只读到一行时会直接回那一行的对象
      const arr = Array.isArray(o) ? o : o && Array.isArray(o.rows) ? o.rows : o && o.i != null ? [o] : null;
      if (!arr) return fail(j, "姓名列没有读出来：识别接口没有按格式回答（第 " + r0 + "–" + (r0 + 4) + " 行）。点「重试」接着认", "姓名列读失败");
      for (const it of arr) {
        const i = Math.round(Number(it && it.i)), nm = String((it && it.name) || "").replace(/[\s\u3000]/g, "");
        if (!(i >= 0 && i < 5) || !nm || nm.length > 8) continue;
        out.push({ row: r0 + i, raw: nm.slice(0, 8), bh: String((it && it.bh) || "").replace(/\D/g, "").slice(0, 4), sure: !it || it.sure !== false });
      }
    }
    j.work.names = uniq(out.map((n) => n.row)).map((r) => out.find((n) => n.row === r)).sort((a, b) => a.row - b);
    saveWork(j);
    if (!j.work.names.length) return fail(j, "这张表上没有读出任何姓名（空白表，或者拍的不是这一页）", "没读出姓名");
    log(j, "姓名列读到 " + j.work.names.length + " 行");
  }

  /* ---------- 第 4 步：逐格识别（两遍） ----------
     不整行整行地让模型数格子：空格子一多它数不准（8 格数成 9 个、15 格数成 14 个都实测过），中间的记号还会报偏一格。
     改成：kq-image.py 先数每一格内部的墨点，干干净净的格子不用问；有笔迹的格子单独裁出来、上方标上日期、留白缝拼成一条，
     模型只要认「每个格子里的记号」。两遍的拼法不一样（遍 A 从小到大 8 个一条、原尺寸；遍 B 从大到小 5 个一条、放大 1.2 倍），
     同一个格子在两张图里的位置不同，认错位置不会两遍都一样。两遍一样才算认出来，不一样就存疑。 */
  const INK_MIN = Math.max(1, Number(env.OCR_INK_MIN || 10) || 10);     // 取得很低：宁可多问几格，也不能把淡淡的笔迹当成空白
  const INK_FAINT = Math.max(INK_MIN, Number(env.OCR_INK_FAINT || 200) || 200);   // 墨点少于这个数的格子，两遍没认成同一个记号就当空白
  // 记号的写法示例（assets/ocr-ref/<记号>.jpg，都是真实考勤表上核过的格子）：Y1 / Y2 / Y3 手写起来很像，
  // 实测不给示例模型会把「Y3」认成「Y2」，给了示例就对；以后要加别的记号，往那个目录里放一张 <记号>.jpg 就行
  const REFS = [];
  try {
    const dir = path.join(__dirname, "..", "assets", "ocr-ref");
    for (const f of fs.readdirSync(dir).sort()) { const m = /^([^.\/\\]+)\.jpe?g$/i.exec(f); if (m) REFS.push({ code: m[1], url: "data:image/jpeg;base64," + fs.readFileSync(path.join(dir, f)).toString("base64") }); }
  } catch (e) { /* 没有示例目录就照常认 */ }
  const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
  // 这一行哪些天有笔迹（要认的格子）；没算出墨点的（假模式、脚本出错）就每天都问
  function inkDays(j, row) {
    const ink = j.work.ink;
    if (!Array.isArray(ink) || !Array.isArray(ink[row - 1])) return null;
    const out = [];
    for (let d = 1; d <= 31; d++) if (Number(ink[row - 1][d - 1]) >= INK_MIN) out.push(d);
    return out;
  }
  const ALL_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);
  function cellTasks(j) {
    const tasks = [];
    for (const n of j.work.names) {
      const days = inkDays(j, n.row) || ALL_DAYS;
      if (!days.length) continue;
      for (const daysA of chunk(days, 8)) { const key = n.row + "|A|" + daysA[0]; if (!j.work.segs[key]) tasks.push({ r: n.row, days: daysA, pass: "A", key }); }
      for (const daysB of chunk(days.slice().reverse(), 5)) { const key = n.row + "|B|" + daysB[0]; if (!j.work.segs[key]) tasks.push({ r: n.row, days: daysB, pass: "B", key }); }
    }
    return tasks;
  }
  const P = {
    headerLeft: "这是一张考勤表表头的左半部分。读出：company（标题「＿＿出勤记录簿」里下划线上的公司名称，印刷体）、workshop（「车间」后面手写或印刷的字）、team（「组」前面手写或印刷的班组名，如「压出A」）。\n只输出一行 JSON：{\"company\":\"\",\"workshop\":\"\",\"team\":\"\"}；看不清的留空。不要解释。",
    headerRight: "这是一张考勤表表头的右半部分。读出表头里手写的年份和月份（写在「＿＿年 ＿＿月份」上）。\n只输出一行 JSON：{\"year\":2026,\"month\":12}；看不清或没写就写 null。不要解释。",
    names: (r0) => "这是考勤表左侧「编号 / 姓名」两列的一部分，共 5 行，从上到下依次是表格的第 " + r0 + " 到第 " + (r0 + 4) + " 行。请读出每一行的姓名（印刷体或手写）。\n只输出一行 JSON：{\"rows\":[{\"i\":0,\"name\":\"姓名\",\"bh\":\"编号\",\"sure\":true}]}\n- i：从上到下的序号（0–4）；bh：编号列里的数字（没有就写 \"\"）。\n- 手写的照笔划认成最可能的常用字，不要编造；连笔、涂改、看不清的 sure 写 false。\n- 这一行没有姓名的不要输出；都没有就写 {\"rows\":[]}。不要解释。",
    cells: (days) => (REFS.length ? "前 " + REFS.length + " 张图是这类考勤表上常见记号的写法示例：" + REFS.map((r, i) => "图 " + (i + 1) + " 是「" + r.code + "」").join("，") + "。" : "") +
      "最后一张图是手写考勤表里同一行的几个格子，是按日期挑出来的（只挑了有笔迹的格子），每个格子上方的数字是它的日期。对照示例，逐格认出格子里的手写记号。\n只输出一行 JSON：{\"m\":{\"" + days[0] + "\":\"记号\"},\"alt\":{}}\n- m：有记号的格子都要列，键写这一格上方的日期数字，值写记号本身，只可能是这些：" + VOCAB + "，或「班次-小时」的加班记法（如 1-1、Y3-2）；看着是空白的格子不要列，都空白就写 {\"m\":{},\"alt\":{}}。\n- alt：只列拿不准的格子（字迹潦草、涂改、两种写法分不清），键同样是日期数字，值是第二可能的记号；都清楚就写 {}。\n不要解释，不要换行。",
    verify: (cands) => "这是考勤表姓名列里的一格（手写或印刷）。下面是几个候选姓名，这一格写的是哪一个？\n0. 都不是 / 看不清\n" + cands.map((c, i) => (i + 1) + ". " + c).join("\n") + "\n只输出一行 JSON：{\"pick\":1,\"read\":\"你自己读出来的写法\",\"sure\":true}。pick 是候选前面的序号。拿不准就选 0 并把 sure 写 false。不要解释。",
  };
  const cleanCode = (x) => {
    let c = String(x == null ? "" : x).replace(/[\s`'"，,。]/g, "").replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).toUpperCase();
    if (c === "?") c = "？";
    return normCode(c);
  };
  async function readCells(j, role, imgs, t) {
    const days = t.days;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const o = await askJSON(j, attempt === 1 ? (role === "A" ? PRIMARY : VERIFY) : PRIMARY, "cells", REFS.map((r) => r.url).concat(imgs), P.cells(days), { maxTokens: 700 }, { days, row: t.r, pass: role, long: /长候选/.test(String(getRow(j.id).file || "")) });
      if (!o || typeof o !== "object" || Array.isArray(o)) continue;
      const M = o.m && typeof o.m === "object" && !Array.isArray(o.m) ? o.m : null;
      if (!M) continue;
      const AL = o.alt && typeof o.alt === "object" && !Array.isArray(o.alt) ? o.alt : {};
      // 键是日期还是「第几个」：见文件开头的 mapStripKeys
      const mk = mapStripKeys(M, days), ka = mapStripKeys(AL, days);
      const MM = {}, AA = {};
      for (const k of Object.keys(M)) if (mk.dayOf[k]) MM[mk.dayOf[k]] = M[k];
      for (const k of Object.keys(AL)) if (ka.dayOf[k]) AA[ka.dayOf[k]] = AL[k];
      const val = (s, d) => (s[d] !== undefined ? s[d] : s[String(d)] !== undefined ? s[String(d)] : undefined);
      const cells = {};
      days.forEach((d) => {
        const v = cleanCode(val(MM, d)), al = uniq([val(AA, d)].map(cleanCode)).filter(Boolean);
        cells[d] = { v, alt: al, unknown: v !== "" && v !== "？" && !isKnown(v) };
      });
      // 报了这条里没有的日期：多出来的键多半是把淡墨的空白格认错了标签（14 认成 11）——多出来的不超过淡墨格的个数时，只让淡墨的格子存疑，别的照常；
      // 否则，或者日期和「第几个」分不清，整条按存疑处理
      const inkRow = j.work.ink && j.work.ink[t.r - 1];
      const faint = (d) => !!inkRow && Number(inkRow[d - 1]) < INK_FAINT;
      if (mk.mixed || mk.extra > days.filter(faint).length) for (const d of days) cells[d].unknown = true;
      else for (const d of days) if (faint(d)) cells[d].unknown = true;
      return { ok: true, cells };
    }
    return { ok: false, err: "识别接口没有按格式回答" };
  }
  async function stepCells(j) {
    {
      // 系统里近 4 个月（到这个任务的月份为止）实际出现过的记号，每次都重新查（人校准过、别的途径写进来都会变）；记录太少（不到 200 格）就不启用这条
      try {
        const mo = getRow(j.id).month, rows = db.prepare("SELECT code, COUNT(*) AS n FROM kaoqin_days WHERE month >= ? AND month <= ? AND code IS NOT NULL AND code != '' AND code != '？' GROUP BY code").all(monthShift(mo, -3), mo);
        j.work.usedCodes = rows.reduce((x, r) => x + r.n, 0) >= 200 ? rows.map((r) => r.code) : null;
      } catch (e) { j.work.usedCodes = null; }
    }
    const tasks = cellTasks(j);
    if (!tasks.length) return finishCells(j);
    const g = j.work.grid, total = tasks.length;
    const files = await cropMany(j, tasks.map((t) => ({ name: t.r + "_" + t.pass + "_" + t.days[0], cells: t.days.map((d) => [t.r, d]), cw: g.cw, rh: g.rh, gx: g.gx, gy: g.gy, s: t.pass === "A" ? 1 : 1.2, q: 88 })));
    let done = 0;
    const conc = Math.max(CONF[PRIMARY].conc, CONF[VERIFY] ? CONF[VERIFY].conc : 1, 1);
    const worker = async () => {
      for (;;) {
        const t = tasks.shift();
        if (!t) return;
        if (j.act.cancel) return;
        let res;
        try { res = await readCells(j, t.pass, [toDataURL(files[t.r + "_" + t.pass + "_" + t.days[0]].file, j)], t); }
        catch (e) { res = { ok: false, err: String(e.message || e).slice(0, 300) }; }
        j.work.segs[t.key] = res;
        done++;
        prog(j, "cells", 3 + Math.round(3 * done / total), 7, "逐格识别 " + done + "/" + total);
        await saveWork(j);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, tasks.length) }, worker));
    const bad = Object.entries(j.work.segs).find(([k, v]) => v && v.ok === false);
    if (bad) { delete j.work.segs[bad[0]]; return fail(j, "有一段没有认出来（第 " + bad[0].split("|")[0] + " 行）：" + bad[1].err + "。点「重试」只重认这一段", "有一段识别失败"); }
    finishCells(j);
  }
  /* 两遍合起来定每一格：规则在文件开头的 mergeRow */
  function finishCells(j) {
    const cells = {};
    for (const n of j.work.names) {
      const row = mergeRow(j.work.segs, n.row, j.work.ink && j.work.ink[n.row - 1], { faint: INK_FAINT, used: j.work.usedCodes || null });
      if (Object.keys(row).length) cells[n.row] = row;
    }
    j.work.cells = cells;
    saveWork(j);
    const nd = Object.values(cells).reduce((a, r) => a + Object.values(r).filter((c) => c.doubt).length, 0);
    log(j, "识别完：" + Object.keys(cells).length + " 行有记录，其中 " + nd + " 格拿不准");
  }
  /* ---------- 第 5 步：与在职名单比对 ---------- */
  const normName = (s) => String(s || "").replace(/[\s\u3000]/g, "").replace(/[·•.\-_=~（）()\[\]【】,，。:：;；'"/\\]/g, "").toUpperCase();
  const baseOf = (n) => String(n || "").replace(/\([^()]*\)$/, "");
  function lev1(a, b) {
    if (a === b) return true;
    if (a.length < 2 || b.length < 2 || Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) { let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false; return d === 1; }
    const [s, l] = a.length < b.length ? [a, b] : [b, a];
    let i = 0, skip = false;
    for (let j = 0; j < l.length && i < s.length; j++) {
      if (s[i] === l[j]) { i++; continue; }
      if (skip) return false;
      skip = true;
    }
    return true;
  }
  function rosterFor(month, grp) {
    let rows = db.prepare("SELECT name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? ORDER BY rowid").all(month, grp);
    if (!rows.length) {
      // 这个月这个队伍还没有名单（还没顺延 / 还没导入）：用上个月的在职人员（离职清单里的不要）
      const prev = monthShift(month, -1), gone = new Set((kqLeavesOf(prev) || []).filter((x) => x.grp === grp).map((x) => x.name));
      rows = db.prepare("SELECT name, bh, banzu, gongcheng, gangwei FROM kaoqin_people WHERE month = ? AND grp = ? ORDER BY rowid").all(prev, grp).filter((p) => !gone.has(p.name));
    }
    return rows.map((p) => ({ name: p.name, base: baseOf(p.name), bh: String(p.bh || ""), banzu: p.banzu || "", gongcheng: p.gongcheng || "", gangwei: p.gangwei || "" }));
  }
  async function stepMatch(j) {
    prog(j, "match", 6, 7, "与在职名单比对");
    const team = pj(getRow(j.id).team) || {};
    // 每日出勤名单里出现满两天的新员工，系统本来就会自动录入考勤名单：先跑一遍，下面就直接对得上，不用再按「新员工」另写一个人
    if (kqEnrollRun) { try { await kqEnrollRun(); } catch (e) { console.error("[扫描件识别] 新员工自动录入失败", e.message); } }
    const roster = rosterFor(j.month, team.grp), used = new Set(), out = [];
    const teamPart = { grp: team.grp, gongcheng: team.gongcheng || "", banzu: team.banzu || "" };
    const partOf = (p) => ({ grp: team.grp, gongcheng: p.gongcheng || "", banzu: p.banzu || "" });
    const same = samePart;
    const dupName = new Set(roster.map((p) => p.base).filter((b2, i, arr) => arr.indexOf(b2) !== i));
    // 第一遍：名字和名单完全一样的直接对上（队伍里有同名的人：库里存成「姓名(班组)」，编号对得上才认，否则这一行不写）
    for (const n of j.work.names) {
      const raw = n.raw, k = normName(raw);
      const it = { row: n.row, raw, name: "", bh: n.bh || "", matched: "", cands: [] };
      if (!k || k.length < 2 || k.length > 8 || /[\uFFFD?？]/.test(k) || /[A-Za-z0-9]{3,}/.test(k)) { it.skip = "这个名字认不出来" + (k.length > 8 ? "（太长，多半是把别的东西读成了名字）" : ""); it.matched = "none"; out.push(it); continue; }
      // 表尾的「值班长」「组长」这类称呼：不是人名，这一行跳过（先于名单比对——万一名单里被自动录进过一个叫「值班长」的，也不能对上去）
      if (isTitleName(k)) { it.skip = "这一行写的是「" + raw.trim() + "」，是称呼 / 岗位，不是人名"; it.matched = "none"; out.push(it); continue; }
      const free = roster.filter((p) => !used.has(p.name));
      const exact = free.filter((p) => normName(p.base) === k);
      if (exact.length === 1) { used.add(exact[0].name); it.name = exact[0].name; it.matched = "exact"; it.gongcheng = exact[0].gongcheng || ""; it.banzu = exact[0].banzu || ""; }
      else if (exact.length > 1) {
        const byBh = n.bh && exact.find((p) => p.bh === n.bh);
        if (byBh) { used.add(byBh.name); it.name = byBh.name; it.matched = "exact"; it.gongcheng = byBh.gongcheng || ""; it.banzu = byBh.banzu || ""; }
        else { it.skip = "队伍里有同名的人（" + exact.map((p) => p.name).join(" / ") + "），分不清是哪一个"; it.matched = "none"; }
      }
      out.push(it);
    }
    const scopes = rowScopes(j.work.names, out, teamPart);
    for (const it of out) if (scopes.has(it.row)) it.scope = scopes.get(it.row);
    // 每日出勤名单（工时核对 › 超工时明细里那份）：下面三处拿它当第二份证据——这个人在名单里出现几天、和哪个 工程 / 班组的人一个机台
    // （推断规则和新员工自动录入是同一套 kqInferFields）。没有出勤名单、或里面没有这个人的，返回 null
    let src = null;
    const inferCache = new Map();
    const inferOf = async (name) => {
      if (inferCache.has(name)) return inferCache.get(name);
      if (src === null) { try { src = await (kqRosterSource ? kqRosterSource() : false); } catch (e) { src = false; } }
      const s = src && src.days && src.cal && src.cal.idx && typeof kqInfer === "function" ? src : null;
      let r = null;
      if (s) {
        let days = 0;
        const seen = new Map();
        for (const d of s.days) { let hit = false; for (const e of d.entries || []) if (normName(e.name) === name) { seen.set(e.name, (seen.get(e.name) || 0) + 1); hit = true; } if (hit) days++; }
        const top = [...seen.entries()].sort((a, b) => b[1] - a[1])[0];
        if (top) { try { const inf = kqInfer(s, s.cal.idx, top[0]) || {}; r = { days, gongcheng: inf.gongcheng || "", banzu: inf.banzu || "", gangwei: inf.gangwei || "", grp: inf.grp || "" }; } catch (e) { r = null; } }
      }
      inferCache.set(name, r);
      return r;
    };
    // 第二遍：名字和名单里的写法只差一个字的。这一行所在的那个分组里的都算候选；别的分组里的要两处都对得上才算——同姓，
    // 而且每日出勤名单里这个人就是和那个分组的人一个机台；不然的按新员工走姓名存疑、把相近的名字写给人看（「张燕」不再被当成「张喆」）
    for (const it of out) {
      if (it.matched || it.skip) continue;
      const k = normName(it.raw), sc = it.scope || teamPart, scoped = !!(sc.gongcheng || sc.banzu);
      const free = roster.filter((p) => !used.has(p.name)), lev = free.filter((p) => lev1(normName(p.base), k));
      it.cands = uniq(lev.filter((p) => (scoped ? same(partOf(p), sc) : normName(p.base)[0] === k[0])).map((p) => p.name));
      it.out = [];
      for (const p of lev) {
        if (it.cands.includes(p.name)) continue;
        const inf = scoped && normName(p.base)[0] === k[0] ? await inferOf(normName(p.base)) : null;
        if (inf && (sc.gongcheng ? inf.gongcheng === sc.gongcheng : true) && (sc.banzu ? inf.banzu === sc.banzu : true)) it.cands.push(p.name); else it.out.push(p.base);
      }
      if (!it.cands.length) { it.matched = "new"; it.name = k; it.near = uniq(it.out); }   // 两处都对不上：当新员工，带姓名存疑
    }
    // 读出来的写法和名单里的只差一个字：把姓名格裁出来问两遍（候选换顺序），两遍选的同一个人、都说有把握才认
    const g = j.work.grid, nc = j.work.nameCol || nameCol(j);
    const fuzzy = out.filter((x) => x.cands.length);
    if (fuzzy.length) {
      const files = await cropMany(j, fuzzy.map((x) => ({ name: "nm-" + x.row, x: nc[0] - 4, y: g.gy + (x.row - 1) * g.rh - 4, w: nc[1] - nc[0] + 8, h: g.rh + 8, s: 1.5, q: 88 })));
      for (const x of fuzzy) {
        if (j.act.cancel) return out;
        const img = [toDataURL(files["nm-" + x.row].file, j)], c1 = x.cands.slice(0, 6), c2 = c1.slice().reverse();
        const o1 = await askJSON(j, PRIMARY, "name-verify", img, P.verify(c1), { maxTokens: 120 }, { cands: c1 }), o2 = await askJSON(j, VERIFY, "name-verify", img, P.verify(c2), { maxTokens: 120 }, { cands: c2 });
        const pick = (o, c) => { const k = Number(o && o.pick); return k >= 1 && k <= c.length && o.sure !== false ? c[k - 1] : ""; };
        const a1 = pick(o1, c1), a2 = pick(o2, c2);
        if (a1 && a1 === a2 && !used.has(a1)) { used.add(a1); x.name = a1; x.matched = "fuzzy"; }
        else { x.matched = "new"; x.name = normName(x.raw); x.near = uniq([].concat(x.near || [], x.cands || [], x.out || [])); x.why = a1 && a2 && a1 !== a2 ? "两遍选的候选人不一样" : "对着姓名格看，不像名单里只差一个字的那几个"; }
      }
    }
    // 新员工的 班组 / 工程 / 岗位：每日出勤名单里有他的，按他的工序 / 岗位 / 同机台同事推断；名单里没有的，写入时用这一行所在分组的 工程 / 班组
    for (const it of out) if (it.matched === "new") it.infer = (await inferOf(normName(it.name))) || undefined;
    // 名单里登记的 工程 / 班组和这张表（这一段）不一样的：不悄悄改，记下来，页面上让人勾着「按这张表改名单」。三份证据并排给人看：
    //   这张表（这一段）· 每日出勤名单（出现几天、推断的 工程 / 班组）· 上个月的名单登记；怎么下结论见 fixVerdict（fix 建议改 / keep 不改 / ask 按考勤表）
    // 同名的人不动
    const histStmt = db.prepare("SELECT month, banzu, gongcheng FROM kaoqin_people WHERE name = ? AND grp = ? AND month < ? ORDER BY month DESC LIMIT 1");
    j.work.rosterFix = [];
    for (const it of out) {
      if (it.matched !== "exact" && it.matched !== "fuzzy") continue;
      const p = roster.find((x) => x.name === it.name);
      if (!p || dupName.has(p.base)) continue;
      const sc = it.scope || teamPart, from = { gongcheng: p.gongcheng || "", banzu: p.banzu || "" }, to = { gongcheng: sc.gongcheng || "", banzu: sc.banzu || "" };
      if (same(from, to)) continue;
      const inf = await inferOf(normName(p.base)), h = histStmt.get(p.name, team.grp, j.month) || null;
      const hist = h ? { month: h.month, gongcheng: h.gongcheng || "", banzu: h.banzu || "" } : null;
      j.work.rosterFix.push({ name: p.name, row: it.row, from, to, roster: inf ? { days: inf.days, gongcheng: inf.gongcheng, banzu: inf.banzu } : null, hist, verdict: fixVerdict(from, to, inf, hist) });
    }
    j.work.rosterFixApplied = null;
    if (j.work.rosterFix.length) log(j, "名单里登记的 工程 / 班组和这张表不一样的有 " + j.work.rosterFix.length + " 人：" + j.work.rosterFix.map((x) => x.name + "（名单 " + [x.from.gongcheng, x.from.banzu].filter(Boolean).join(" ") + "；出勤名单" + (x.roster ? " " + x.roster.days + " 天、" + [x.roster.gongcheng, x.roster.banzu].filter(Boolean).join(" ") : "里没有") + "）").join("、"));
    for (const x of out) if (x.matched === "new" && used.has(x.name)) { x.skip = "名单里有同名的（" + x.name + "），这一行没有写"; x.matched = "none"; }
    saveWork(j);
    log(j, "名单比对：" + out.filter((x) => x.matched === "exact").length + " 人名单里就有，" + out.filter((x) => x.matched === "fuzzy").length + " 人认字后对上，" + out.filter((x) => x.matched === "new").length + " 人名单里没有（按新员工写、带姓名存疑）" + (out.some((x) => x.skip) ? "，" + out.filter((x) => x.skip).length + " 行没写" : ""));
    return out;
  }

  /* ---------- 第 5 步半：大模型判断（可选，配了对话大模型才跑） ----------
     两遍一致才写、不一样存疑的规矩不动；大模型在这里对「要写存疑 / 冲突卡」的格子做三件事：
     ① 把它的答案排进候选第一（人校准卡上第一眼看到的就是大模型最认的那个）；
     ② 「系统里近几个月没用过这个记号」这种纯统计性存疑（两遍本来就一致），大模型确认就直接按正常格子写，不劳人点；
     ③ 和系统里原有内容冲突的格子，把大模型的答案也列进候选。
     「学习」不用另存模型权重：人的每一次校准都记在 kaoqin_cal_log 里（candidate→人定值），judgeLessons 把近三个月的
     这些记录整理成教训喂给大模型，校准越多、下一张表判断越准。 */
  const JUDGE_MAX_CELLS = 60;   // 一次判断最多带多少格（26 张真实表每张存疑 0–8 格，正常远远够）
  function judgeLessons(month) {
    // 近三个月人工校准记录里「人定的值不在识别给的候选里」的（how = manual）：这是模型认错的真实教训
    let rows = [];
    try { rows = db.prepare("SELECT month, name, d, raw, suggest, result FROM kaoqin_cal_log WHERE month >= ? AND kind = 'cell' AND how = 'manual' AND result != '' AND result != '？' ORDER BY id DESC LIMIT 300").all(monthShift(month, -3)); } catch (e) { return []; }
    const tally = new Map();
    for (const r of rows) {
      let sug = [];
      try { sug = JSON.parse(r.suggest || "[]").map((x) => String(x)); } catch (e) { sug = []; }
      if (!sug.length || sug.includes(r.result)) continue;   // 候选里本来就有、人点了它：不是教训
      const key = sug.slice().sort().join("/") + "→" + r.result;
      const it = tally.get(key) || { sug, result: r.result, n: 0, names: new Set() };
      it.n++; if (it.names.size < 3) it.names.add(r.name);
      tally.set(key, it);
    }
    return [...tally.values()].sort((a, b) => b.n - a.n).slice(0, 12);
  }
  function judgePrior(name, month) {
    // 这个人近三个月的记号分布（考勤格里的、含本月已写入的）：判断时当「这个人平时怎么写」的先验
    let rows = [];
    try { rows = db.prepare("SELECT month, code FROM kaoqin_days WHERE name = ? AND month >= ? AND code IS NOT NULL AND code != '' AND code != '？'").all(name, monthShift(month, -3)); } catch (e) { return ""; }
    const n = new Map();
    for (const r of rows) n.set(r.code, (n.get(r.code) || 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c, k]) => c + "×" + k).join("、");
  }
  function judgePrompt(items, month, lessons, priors) {
    const lines = [];
    lines.push("下面是手写考勤表扫描件识别后拿不准的格子。每个格子有两遍识别的结果（A/B 遍是两种不同的裁图拼法）、识别器给的候选和存疑原因，有的格子还有系统里已有的旧值（conflict：识别和系统不一样，要人裁定）。");
    lines.push("记号表（只可能是这些或「班次-小时」的加班记法如 1-1、Y3-2）：" + VOCAB + "。出勤：1 早/常日班、2 中班、3 夜班、Y1/Y3 十二小时白/夜班（Y2 系统里出现过）；加班 A-B（班次-小时数）、H 全天加班、H/2 半天；迟到 ø、早退 x、迟到早退 ⊕；+ 病假、A 产假、B 探亲、E 事假、0 旷工、* 工伤、公 公出、甲 调休、哺 护 婚 S M 丧 各类假；休/空 = 休息。");
    if (lessons.length) lines.push("过去人工校准的教训（识别候选 → 人最后定的值，括号里是次数）：" + lessons.map((l) => "候选[" + l.sug.join("/") + "] 其实是「" + l.result + "」(" + l.n + "次)").join("；") + "。判断时优先参考这些。");
    lines.push("要判断的格子（键 = 行号|几号）：");
    for (const t of items) {
      const bits = [t.name + "（平时多写：" + (priors.get(t.name) || "没记录") + "）", t.d + "号", "A=" + (t.a || "空"), "B=" + (t.b || "空")];
      if (t.alt && t.alt.length) bits.push("第二可能:" + t.alt.join("/"));
      if (t.ink != null && t.ink !== "") bits.push("墨点:" + t.ink);
      if (t.why) bits.push("存疑原因:" + t.why);
      if (t.old) bits.push("conflict:系统里已是「" + t.old + "」");
      lines.push("- " + t.row + "|" + t.d + "：" + bits.join("，"));
    }
    lines.push("请逐格判断这格里最可能是什么记号。只输出一行 JSON：{\"j\":[{\"k\":\"行号|几号\",\"code\":\"记号\",\"sure\":true,\"why\":\"一句理由\"}]}。code 只能是记号表里的（或加班记法）；拿不准就 sure 写 false；完全没把握的格子可以不列。不要解释，不要换行。");
    return lines.join("\n");
  }
  async function stepJudge(j, final) {
    const row = getRow(j.id), month = row.month, team = pj(row.team) || {};
    const cells = j.work.cells || {};
    // 要判断的格子：写入时会做存疑卡 / 冲突卡的（stepWrite 的同一套条件；人定过的不算冲突）
    const existing = new Map();
    for (const r of db.prepare("SELECT name, d, code FROM kaoqin_days WHERE month = ? AND grp = ?").all(month, team.grp)) existing.set(r.name + "\u0001" + r.d, r.code);
    const rvState = new Map();
    for (const r of db.prepare("SELECT name, d, state FROM kaoqin_review WHERE month = ? AND grp = ?").all(month, team.grp)) rvState.set(r.name + "\u0001" + r.d, r.state);
    const humanSet = (st) => st === "done" || st === "keep-done" || st === "keep";
    const inkOf = (r, d) => { const w = j.work.ink; return w && Array.isArray(w[r - 1]) ? Number(w[r - 1][d - 1]) : null; };
    const segOf = (r, d) => {   // 两遍各自认成什么（segs 键 = 行|遍|起始日）
      const a = { v: "", b: "" };
      for (const [k, v] of Object.entries(j.work.segs || {})) {
        if (!v || !v.ok || !k.startsWith(r + "|")) continue;
        const pass = k.split("|")[1], day = Object.keys(v.cells || {}).find((x) => Number(x) === d);
        if (day != null) a[pass.toLowerCase()] = v.cells[day].v || "";
      }
      return a;
    };
    const tasks = [];
    for (const f of final) {
      if (f.matched !== "exact" && f.matched !== "fuzzy" && f.matched !== "new") continue;
      const rc = cells[f.row] || {};
      for (const [dk, c] of Object.entries(rc)) {
        const d = Number(dk), key = f.name + "\u0001" + d, old = existing.get(key);
        const fresh = old === undefined || old === "？";
        if (c.doubt && !fresh) continue;                                   // 系统里已有内容且不是「？」：反正不写，不用判断
        const conflict = !c.doubt && c.v && old !== undefined && old !== "？" && old !== c.v && !humanSet(rvState.get(key));
        if (!c.doubt && !conflict) continue;
        if (c.doubt && humanSet(rvState.get(key))) continue;
        const sg = segOf(f.row, d);
        tasks.push({ row: f.row, d, name: f.name, a: sg.a, b: sg.b, alt: (c.s || []).slice(1), ink: inkOf(f.row, d), why: c.why || "", old: conflict ? old : null, c });
        if (tasks.length >= JUDGE_MAX_CELLS) break;
      }
      if (tasks.length >= JUDGE_MAX_CELLS) break;
    }
    if (!tasks.length) return;
    if (!CHAT.ready) { log(j, "有 " + tasks.length + " 格要判断，但还没配置对话大模型（设置卡里填了才会判断；识别照旧）"); return; }
    if (CHAT.off) { log(j, "大模型判断在设置里关着，这 " + tasks.length + " 格不判断"); return; }
    prog(j, "judge", 6, 7, "大模型判断 " + tasks.length + " 格");
    const lessons = judgeLessons(month), priors = new Map(tasks.map((t) => [t.name, judgePrior(t.name, month)]));
    const t0 = Date.now();
    let text;
    try { text = (await chatLLM([{ role: "user", content: judgePrompt(tasks, month, lessons, priors) }], { maxTokens: 1600, temperature: 0.01, timeout: 90000 })).text; }
    catch (e) { log(j, "大模型判断没有做成：" + String(e.message || e).slice(0, 160)); return; }
    const out = extractJSON(text), list = out && Array.isArray(out.j) ? out.j : [];
    if (!list.length) { log(j, "大模型判断没有给出可用的回答（" + Math.round((Date.now() - t0) / 1000) + " 秒）"); return; }
    let used = 0, resolved = 0;
    const byKey = new Map(list.map((x) => [String(x && x.k), x]));
    for (const t of tasks) {
      const jd = byKey.get(t.row + "|" + t.d) || byKey.get(String(t.row) + "|" + String(t.d));
      if (!jd) continue;
      const v = judgeVerdict(t.c, jd, t.old);
      if (!v.used) continue;
      const rowCells = j.work.cells[t.row];
      if (rowCells) rowCells[t.d] = v.cell;   // 写回：t.c 是 cells 里的引用，判断结果要落回 work.json 才会被 stepWrite 用到
      used++;
      if (t.c.doubt && !v.cell.doubt) resolved++;   // 纯统计性存疑被确认 → 直接写
    }
    j.work.usage = j.work.usage || { calls: 0, ms: 0, in: 0, out: 0 };
    j.work.usage.calls++; j.work.usage.ms += Date.now() - t0;
    j.work.judged = { asked: tasks.length, used, resolved, lessons: lessons.length, at: Date.now() };
    saveWork(j);
    log(j, "大模型判断完 " + tasks.length + " 格（" + Math.round((Date.now() - t0) / 1000) + " 秒）：" + used + " 格采纳，" + resolved + " 格确认后直接写，其余排进候选第一" + (lessons.length ? "；参考了 " + lessons.length + " 条近三个月的校准教训" : ""));
  }

  /* ---------- 第 6 步：走导入通道写入（增量合并） ---------- */
  async function stepWrite(j, final) {
    prog(j, "write", 7, 7, "写入考勤统计");
    const row = getRow(j.id), month = row.month, team = pj(row.team), g = j.work.grid, nc = j.work.nameCol || nameCol(j);
    const cells = j.work.cells || {};
    const existing = new Map();
    for (const r of db.prepare("SELECT name, d, code FROM kaoqin_days WHERE month = ? AND grp = ?").all(month, team.grp)) existing.set(r.name + "\u0001" + r.d, r.code);
    const rvState = new Map();
    for (const r of db.prepare("SELECT name, d, state FROM kaoqin_review WHERE month = ? AND grp = ?").all(month, team.grp)) rvState.set(r.name + "\u0001" + r.d, r.state);
    const humanSet = (st) => st === "done" || st === "keep-done" || st === "keep";

    // 和系统里原来的内容不一样的格子（原来的多半是上一次识别写进去的）：不悄悄盖掉，裁图、改成存疑，两个写法都列出来让人点一下
    const isConflict = (f, d, c) => {
      if (c.doubt || !c.v) return false;
      const key = f.name + "\u0001" + d, old = existing.get(key);
      return old !== undefined && old !== c.v && old !== "？" && !humanSet(rvState.get(key));
    };
    // 要带原图的格子 / 姓名：一次裁好
    const specs = [];
    for (const f of final) {
      const rc = cells[f.row] || {};
      if (f.matched !== "none") for (const [dk, c] of Object.entries(rc)) {
        const d = Number(dk);
        if ((c.doubt && existing.get(f.name + "\u0001" + d) === undefined) || isConflict(f, d, c)) specs.push({ name: "c-" + f.row + "-" + d, x: g.gx + (d - 1) * g.cw - g.cw / 2, y: g.gy + (f.row - 1) * g.rh - g.rh / 2, w: 2 * g.cw, h: 2 * g.rh, s: 1, q: 80 });
      }
      if (f.matched === "new") specs.push({ name: "n-" + f.row, x: nc[0], y: g.gy + (f.row - 1) * g.rh, w: nc[1] - nc[0], h: g.rh, s: 1.5, q: 85 });
    }
    const files = await cropMany(j, specs);
    const reviewOf = (spec, out, cx0, cy0, cx1, cy1, suggest, note, maxLen) => {
      // box = 这一部（格子）在裁片里的位置；裁片越界补白时左上角会往外挪，按实际位置换算
      const k = out.w / spec.w, x0 = (cx0 - out.x) * k, y0 = (cy0 - out.y) * k;
      const buf = fs.readFileSync(out.file);
      if (buf.length > 80 * 1024) return null;
      return { suggest: clampSuggest(suggest, maxLen), note: String(note || "").slice(0, 120), crop: "data:" + mimeOf(j) + ";base64," + buf.toString("base64"), box: [x0, y0, (cx1 - out.x) * k, (cy1 - out.y) * k].map(Math.round), page: "扫描件第 " + spec.__row + " 行" };
    };
    const people = [];
    for (const f of final) {
      if (f.matched !== "exact" && f.matched !== "fuzzy" && f.matched !== "new") continue;   // 认不出名字的行、队伍里有同名分不清的行：不写（宁可少写一行，也不能让一个空名字把整张表的写入拦下）
      const rc = cells[f.row] || {}, days = {}, review = {}, force = [];
      for (const [dk, c] of Object.entries(rc)) {
        const d = Number(dk), key = f.name + "\u0001" + d, old = existing.get(key);
        const spec = specs.find((s) => s.name === "c-" + f.row + "-" + d), out = spec ? files[spec.name] : null;
        if (spec) spec.__row = f.row;
        if (c.doubt && old === undefined) {                        // 系统里这格是空的：写「？」+ 原图，等人在考勤页校准
          const one = reviewOf(spec, out, g.gx + (d - 1) * g.cw, g.gy + (f.row - 1) * g.rh, g.gx + d * g.cw, g.gy + f.row * g.rh, c.s, c.why, 8);
          if (one) { days[d] = "？"; review[d] = one; }
          continue;
        }
        if (c.doubt) continue;                                     // 系统里已经有内容：不动，也不拿「？」盖掉
        if (!c.v) continue;
        if (isConflict(f, d, c)) {                                 // 和系统里原来的（不是人定的）不一样：改成存疑，让的人在两个写法里点一个
          c.conflict = old;
          const one = reviewOf(spec, out, g.gx + (d - 1) * g.cw, g.gy + (f.row - 1) * g.rh, g.gx + d * g.cw, g.gy + f.row * g.rh, uniq([c.v, c.llm, old]), "扫描件识别成「" + c.v + "」" + (c.llm ? "、大模型也认「" + c.llm + "」" : "") + "，系统里原来是「" + old + "」：以哪个为准？", 8);
          if (one) { days[d] = "？"; review[d] = one; force.push(d); }   // 让人在两个写法里点一个
          continue;
        }
        days[d] = c.v;
        if (old !== undefined && old !== c.v && !humanSet(rvState.get(key))) force.push(d);   // 原来是「？」等人校准的：这次认出来了就直接用
      }
      const sc = f.scope || team;   // 新员工记到这一行所在的分组（分了段的表：下面一段可能是另一个班组）
      const nf = f.matched === "new" ? { banzu: (f.infer && f.infer.banzu) || sc.banzu || "", gongcheng: (f.infer && f.infer.gongcheng) || sc.gongcheng || "", gangwei: (f.infer && f.infer.gangwei) || sc.gangwei || "" } : { banzu: "", gongcheng: "", gangwei: "" };
      const person = { name: f.name, bh: f.matched === "new" ? f.bh : "", banzu: nf.banzu, gongcheng: nf.gongcheng, gangwei: nf.gangwei, days };
      if (Object.keys(review).length) person.review = review;
      if (force.length) person.force = force;
      if (f.matched === "new") {
        const spec = specs.find((s) => s.name === "n-" + f.row), out = files[spec.name];
        spec.__row = f.row;
        // 出勤名单里他在哪、和这张表一不一样，都写在提示里，让确认的人看得到
        const infAt = f.infer ? [f.infer.gongcheng, f.infer.banzu].filter(Boolean).join("") : "", scAt = [sc.gongcheng, sc.banzu].filter(Boolean).join("");
        const infNote = !f.infer ? "" : "（出勤名单 " + f.infer.days + " 天" + (infAt ? "，在 " + infAt : "") + (f.infer.grp && f.infer.grp !== team.grp ? "，同事在 " + f.infer.grp : "") + (infAt && infAt !== scAt ? "，和这张表的 " + scAt + " 不一样" : "") + "）";
        person.nameReview = reviewOf(spec, out, nc[0], g.gy + (f.row - 1) * g.rh, nc[1], g.gy + f.row * g.rh, uniq([f.raw, f.name]), f.why || "扫描件识别：名单里没有这个名字，如果是新员工就在考勤页上确认" + (f.near && f.near.length ? "（名单里名字相近的有：" + f.near.slice(0, 4).join("、") + "）" : "") + infNote, 20);
      }
      if (Object.keys(days).length || person.nameReview) people.push(person);
    }
    const user = { username: row.by_user, role: row.by_role || "editor", token: false, tokenId: null };
    const note = "考勤扫描件识别 #" + j.id + " " + String(row.file || "").slice(0, 60);
    let out;
    try {
      const ctx = { kqIdx: await kqNameIndex().catch(() => null), kqTeams: kqTeamsBefore(month) };
      impTransaction(() => { out = impRun("kaoqin", { data: { month, teams: [{ grp: team.grp, people }] }, mode: "merge", note, batchKey: "ocr-" + j.id }, true, user, j.work.ip || "", ctx); });
    } catch (e) {
      const errs = e && e.errors && e.errors.length ? e.errors.slice(0, 3).join("；") : "";
      return fail(j, "写入没有通过：" + String((e && e.message) || e).slice(0, 300) + (errs ? "（" + errs + "）" : ""), "写入被导入通道拦下");
    }
    if (out.changed && impRemirrorAll && kaoqinMod) { try { impRemirrorAll(kaoqinMod); } catch (e) { console.error("[扫描件识别] 镜像重建失败", e.message); } }
    if (out.changed && kqEnrollRun) {
      try { const en = await kqEnrollRun(); if (kqEnrollAudit) kqEnrollAudit(user, j.work.ip || "", en, "考勤扫描件识别后自动核对"); }
      catch (e) { console.error("[扫描件识别] 新员工自动录入失败", e.message); }
    }
    const s = out.summary || {};
    const peopleList = final.map((f) => ({ row: f.row, name: f.matched === "none" ? "" : f.name, raw: f.raw, matched: f.matched, bh: f.bh, cells: f.matched === "none" ? 0 : Object.values(cells[f.row] || {}).filter((c) => !c.doubt && c.v).length, doubt: f.matched === "none" ? [] : Object.entries(cells[f.row] || {}).filter(([, c]) => c.doubt || c.conflict).map(([d]) => d), nameDoubt: f.matched === "new", skip: f.skip || "" }));
    const result = { people: peopleList.length, cells: (s.addCells || 0) + (s.updCells || 0), doubt: s.review || 0, nameDoubt: s.nameReview || 0, skipped: s.skipCells || 0, newPeople: s.addPeople || 0, matched: final.filter((f) => f.matched === "exact" || f.matched === "fuzzy").length, batchId: out.batch ? out.batch.id : null, written: !!out.changed, rosterFix: (j.work.rosterFix || []).length, peopleList };
    j.work.people = peopleList;
    setJob(j.id, { state: "done", step: "", p_done: 7, p_total: 7, p_text: "已写入考勤统计", result: JSON.stringify(result), batch_id: out.batch ? out.batch.id : null, done_at: Date.now(), question: null });
    log(j, (out.changed ? "已写入考勤统计：" : "没有要写的内容（系统里都已经有了）：") + result.people + " 人、" + result.cells + " 格" + (out.changed ? "，存疑 " + result.doubt + " 处、姓名存疑 " + result.nameDoubt + " 处" + (out.batch ? "（批次 #" + out.batch.id + "）" : "") : ""));
    saveWork(j);
    writeAudit(user, "ocr_written", "扫描件识别 #" + j.id + " " + month + " " + team.grp + "：" + result.people + " 人 " + result.cells + " 格（存疑 " + result.doubt + "，批次 " + (out.batch ? "#" + out.batch.id : "无") + "）", j.work.ip || "");
  }

  /* ---------- 接口 ---------- */
  const viewer = (user) => !user || user.role === "viewer";
  function sendFile(res, file, mime) {
    fs.readFile(file, (e, buf) => {
      if (e) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": mime, "Content-Length": buf.length, "Cache-Control": "private, max-age=86400" });
      res.end(buf);
    });
  }

  async function route(req, res, url, pathname, user, ip) {
    const isGet = req.method === "GET";
    if (isGet && pathname === "/api/ocr/config") {
      const admin = !!user && user.role === "admin";
      const role = (id) => (id === PRIMARY && id === VERIFY ? "primary+verify" : id === PRIMARY ? "primary" : id === VERIFY ? "verify" : "");
      const cfg = {
        ok: true,
        can: { upload: !viewer(user), answer: !viewer(user), chat: !viewer(user), admin, settings: admin },
        providers: Object.values(CONF).filter((p) => !p.fake || FAKE_IMAGE).map((p) => ({ id: p.id, name: p.name, model: p.model, configured: ready(p.id), role: role(p.id) })),
        primary: PRIMARY, verify: VERIFY, maxMb: Math.round(MAX_BYTES / 1048576),
        chat: { configured: CHAT.ready, model: CHAT.model },
      };
      if (admin) { cfg.admin = adminConfig(); cfg.chat.admin = chatAdminInfo(); }
      return json(res, 200, cfg);
    }
    if (isGet && pathname === "/api/ocr/count") {
      const c = db.prepare("SELECT sum(state IN ('queued','running')) AS running, sum(state IN ('need_month','need_team','failed')) AS attention FROM ocr_jobs").get();
      return json(res, 200, { ok: true, running: c.running || 0, attention: c.attention || 0 });
    }
    if (isGet && pathname === "/api/ocr/jobs") {
      const f = String(url.searchParams.get("state") || ""), lim = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const W = { running: "j.state IN ('queued','running')", attention: "j.state IN ('need_month','need_team','failed')", done: "j.state = 'done'", queued: "j.state = 'queued'", need_month: "j.state = 'need_month'", need_team: "j.state = 'need_team'", failed: "j.state = 'failed'", canceled: "j.state = 'canceled'" };
      const rows = db.prepare("SELECT " + JCOLS + " FROM ocr_jobs j LEFT JOIN import_batches b ON b.id = j.batch_id" + (W[f] ? " WHERE " + W[f] : "") + " ORDER BY j.id DESC LIMIT ?").all(lim);
      return json(res, 200, { ok: true, items: rows.map((r) => view(r, false)) });
    }
    if (req.method === "POST" && pathname === "/api/ocr/jobs") {
      if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号不能上传考勤照片" });
      const b = await readBody(req, Math.ceil(MAX_BYTES * 4 / 3) + 1e6);
      const name = String((b && b.name) || "photo.jpg").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || "photo.jpg";
      const buf = Buffer.from(String((b && b.b64) || "").replace(/\s+/g, ""), "base64");
      if (buf.length < 64) return json(res, 400, { ok: false, error: "没有收到图片" });
      if (buf.length > MAX_BYTES) return json(res, 413, { ok: false, error: "照片超过 " + Math.round(MAX_BYTES / 1048576) + " MB，请压缩一下再传" });
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff, isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47, isWebp = buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP";
      if (!isJpg && !isPng && !isWebp) return json(res, 400, { ok: false, error: "只支持 JPG / PNG / WebP 照片" });
      const sha = sha256(buf);
      const dup = db.prepare("SELECT " + JCOLS + " FROM ocr_jobs j LEFT JOIN import_batches b ON b.id = j.batch_id WHERE j.sha = ? AND j.state NOT IN ('failed','canceled') ORDER BY j.id DESC LIMIT 1").get(sha);
      if (dup) return json(res, 200, { ok: true, duplicate: true, error: "这张照片已经传过（任务 #" + dup.id + "）", job: view(dup, true) });
      const busy = db.prepare("SELECT count(*) AS n FROM ocr_jobs WHERE state IN ('queued','running')").get().n;
      if (busy >= MAX_QUEUE) return json(res, 429, { ok: false, error: "排队里的任务太多了（" + busy + " 个），等前面的认完再传" });
      if (!ready(PRIMARY)) return json(res, 400, { ok: false, error: "还没有配置识别接口：请管理员在智能助手页的「识别接口」里填 key（也可以在服务器 env.conf 里配 OCR_KEY_…）" });
      const info = db.prepare("INSERT INTO ocr_jobs (file, size, sha, state, by_user, by_role, at) VALUES (?, ?, ?, 'queued', ?, ?, ?)").run(name, buf.length, sha, user.username, user.role || "", Date.now());
      const id = Number(info.lastInsertRowid), ext = isJpg ? "jpg" : isPng ? "png" : "webp";
      fs.mkdirSync(jobDir(id), { recursive: true });
      fs.writeFileSync(path.join(jobDir(id), "orig." + ext), buf);
      const work = { logs: [clock() + " 建了任务：" + name + "（" + Math.round(buf.length / 1024) + " KB）"], segs: {}, ext, fileName: name, ip: ip || "" };
      fs.writeFileSync(path.join(jobDir(id), "work.json"), JSON.stringify(work));
      writeAudit(user, "ocr_job_new", "上传考勤照片 #" + id + " " + name, ip);
      pump();
      return json(res, 200, { ok: true, job: view(getRow(id), true) });
    }
    if (req.method === "POST" && pathname === "/api/ocr/settings") {
      if (!user || user.role !== "admin") return json(res, 403, { ok: false, error: "只有管理员能改识别接口的设置" });
      const b = await readBody(req, 64 * 1024), clean = (s, n) => String(s == null ? "" : s).trim().slice(0, n);
      const next = { v: 1, providers: Object.assign({}, settings.providers || {}), primary: settings.primary || "", verify: settings.verify || "", updatedAt: Date.now(), updatedBy: user.username };
      const touched = [];
      for (const [id, v] of Object.entries((b && b.providers) || {})) {
        if (!PROVIDERS[id] || !v || typeof v !== "object") continue;
        const cur = Object.assign({}, next.providers[id] || {});
        if (v.key === "__clear__") { delete cur.keyEnc; touched.push(PROVIDERS[id].name + " 的 key 清掉"); }
        else if (v.key != null && String(v.key) !== "") {
          const k = String(v.key).trim();
          if (k.length < 8 || /\s/.test(k)) return json(res, 400, { ok: false, error: PROVIDERS[id].name + " 的 key 不像是对的" });
          cur.keyEnc = SET.enc(k); touched.push(PROVIDERS[id].name + " 的 key");
        }
        if (v.model != null && String(v.model).trim() !== "") { cur.model = clean(v.model, 80); touched.push(PROVIDERS[id].name + " 的模型"); }
        if (v.base != null && String(v.base).trim() !== "") {
          const base = clean(v.base, 200);
          if (!/^https:\/\/[^\s]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(base)) return json(res, 400, { ok: false, error: PROVIDERS[id].name + " 的接口地址要以 https:// 开头" });
          cur.base = base.replace(/\/+$/, ""); touched.push(PROVIDERS[id].name + " 的接口地址");
        }
        if (Object.keys(cur).length) next.providers[id] = cur; else delete next.providers[id];
      }
      if (b && b.primary != null) next.primary = clean(b.primary, 20);
      if (b && b.verify != null) next.verify = clean(b.verify, 20);
      if (b && b.chat && typeof b.chat === "object") {
        const cur = Object.assign({}, next.chat || {});
        if (b.chat.key === "__clear__") { delete cur.keyEnc; touched.push("对话大模型的 key 清掉"); }
        else if (b.chat.key != null && String(b.chat.key) !== "") {
          const k = String(b.chat.key).trim();
          if (k.length < 8 || /\s/.test(k)) return json(res, 400, { ok: false, error: "对话大模型的 key 不像是对的" });
          cur.keyEnc = SET.enc(k); touched.push("对话大模型的 key");
        }
        if (b.chat.model != null && String(b.chat.model).trim() !== "") { cur.model = clean(b.chat.model, 80); touched.push("对话大模型的模型"); }
        if (b.chat.base != null && String(b.chat.base).trim() !== "") {
          const base = clean(b.chat.base, 200);
          if (!/^https:\/\/[^\s]+$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(base)) return json(res, 400, { ok: false, error: "对话大模型的接口地址要以 https:// 开头" });
          cur.base = base.replace(/\/+$/, ""); touched.push("对话大模型的接口地址");
        }
        if (b.chat.judge != null) { cur.judge = !!b.chat.judge; touched.push(cur.judge ? "大模型判断开" : "大模型判断关"); }
        if (Object.keys(cur).length) next.chat = cur; else delete next.chat;
      }
      // 先按新设置套一遍：主识别 / 第二遍得是已经配好的那几家
      const before = settings;
      settings = next;
      const again = () => { for (const id of ids) if (CONF[id]) Object.assign(CONF[id], confOf(id)); };
      again();
      if ((next.primary && !ready(next.primary)) || (next.verify && !ready(next.verify))) {
        settings = before; again();
        return json(res, 400, { ok: false, error: "主识别 / 第二遍选的那一家还没填 key" });
      }
      SET.write(next); pickRoles(); CHAT = chatConf();
      writeAudit(user, "ocr_settings", "改了识别接口的设置：" + (touched.length ? uniq(touched).join("、") : "主识别 / 第二遍") + "（主识别 " + PRIMARY + "，第二遍 " + VERIFY + "）", ip);
      return json(res, 200, { ok: true, config: adminConfig(), primary: PRIMARY, verify: VERIFY, chat: chatAdminInfo() });
    }
    if (req.method === "POST" && pathname === "/api/ocr/test") {
      if (!user || user.role !== "admin") return json(res, 403, { ok: false, error: "只有管理员能测识别接口" });
      const b = await readBody(req, 8 * 1024), want = String((b && b.provider) || "all");
      if (want === "chat") return json(res, 200, { ok: true, items: [await probeChat()] });
      if (want !== "all" && !PROVIDERS[want]) return json(res, 400, { ok: false, error: "没有这家接口" });
      const list = (want === "all" ? Object.keys(PROVIDERS) : [want]).filter((id) => ready(id));
      const items = [];
      for (const id of list) items.push(await probeProvider(id));
      return json(res, 200, { ok: true, items });
    }
    /* ---------- 智能助手「对话」页签：多轮对话，历史按人存在 ocr_chat 里（只回自己的） ----------
       系统提示里带着符号表和系统里各板块的口径，让它答考勤 / 台账的问题不跑偏；判断层不经过这里（stepJudge 自己组提示）。
       数据问答：模型可以点菜查数（CHAT_TOOLS 注册表，服务端一份、只读、结果封顶），最多 3 轮；
       长期记忆：按人存 chat_memory（自动提炼 + 「记住：…」指令 + 记忆面板管理），每轮注入系统提示。 */
    const CHAT_SYSTEM = () => "你是车间台账工作台的智能助手，回答要短、直接、可执行，最多几句话；不确定就说不确定，不要编数字。" +
      "这个系统管车间台账：考勤统计·岗效报表、工时核对·加班管控、产量统计、报废脱节、原料称重、物料收发存、回丝率、每日出勤名单、意见反馈、智能助手（考勤扫描件识别）等板块。" +
      "考勤手写记号表：1 早/常日班、2 中班、3 夜班、Y1/Y3 十二小时白/夜班（Y2 也出现过）；加班写成 班次-小时（如 1-1），H 全天加班、H/2 半天；" +
      "迟到 ø、早退 x、迟到早退 ⊕；+ 病假、A 产假、B 探亲、E 事假、0 旷工、* 工伤、公 公出、甲 调休、哺/护/婚/S/M/丧 各类假；休或空 = 休息。" +
      "今天是 " + new Date().toISOString().slice(0, 10) + "，当前月份 " + thisMonth() + "。" +
      "要查系统里的真实数据时，先回一行 JSON 让服务端帮你查：{\"tool\":\"工具id\",\"args\":{参数}}，服务端会把结果发回来你再答；" +
      "可用的工具：" + CHAT_TOOLS.map((t) => t.id + "（" + t.desc + (t.args.length ? "；参数 " + t.args.map((x) => x.k + "=" + x.desc).join("，") : "无参数") + "）").join("；") + "。" +
      "数字必须来自工具结果或用户消息，没有任何依据的数字不要写。一次最多点一个工具。";
    const chatHist = (u) => db.prepare("SELECT role, content FROM ocr_chat WHERE username = ? ORDER BY id DESC LIMIT 60").all(u).reverse();
    /* 这个人的长期记忆（没删过的）：页面要 id 好删，注入提示只用 content */
    const memoryOf = (u) => db.prepare("SELECT id, content FROM chat_memory WHERE username = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 30").all(u);
    const memoryText = (u) => { const m = memoryOf(u); return m.length ? "关于这位用户你记着这些事（之前聊过的结论和口径，回答时用上）：\n- " + m.map((r) => r.content).join("\n- ") : ""; };
    if (isGet && pathname === "/api/ocr/chat") {
      if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号不能看对话" });
      const rows = chatHist(user.username).slice(-200);
      return json(res, 200, { ok: true, configured: CHAT.ready, model: CHAT.model, items: rows, memory: memoryOf(user.username) });
    }
    if (req.method === "POST" && pathname === "/api/ocr/chat/clear") {
      if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号不能用对话" });
      db.prepare("DELETE FROM ocr_chat WHERE username = ?").run(user.username);
      writeAudit(user, "ocr_chat_clear", "清空了自己的智能助手对话", ip);
      return json(res, 200, { ok: true });
    }
    /* 记忆面板：看 / 删（删除是软删，撤销不了就算了——记错了删掉重记） */
    if (req.method === "POST" && pathname === "/api/ocr/chat/memory/delete") {
      if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号不能用对话" });
      const b = await readBody(req, 8 * 1024);
      const id = Number(b && b.id);
      const r = id > 0 ? db.prepare("UPDATE chat_memory SET deleted_at = ? WHERE username = ? AND id = ? AND deleted_at IS NULL").run(Date.now(), user.username, id) : { changes: 0 };
      if (!r.changes) return json(res, 404, { ok: false, error: "没有这条记忆（或已经删了）" });
      return json(res, 200, { ok: true, memory: memoryOf(user.username) });
    }
    if (req.method === "POST" && pathname === "/api/ocr/chat") {
      if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号不能用对话" });
      const b = await readBody(req, 64 * 1024);
      const msg = String((b && b.message) || "").trim().slice(0, 4000);
      if (!msg) return json(res, 400, { ok: false, error: "要说点什么再发" });
      if (!CHAT.ready) return json(res, 400, { ok: false, error: "还没有配置对话大模型：请管理员在设置卡里填地址、模型和 key" });
      const t0 = Date.now();
      const ins = db.prepare("INSERT INTO ocr_chat (username, role, content, at) VALUES (?, ?, ?, ?)");
      const memoryBefore = memoryOf(user.username).map((r) => r.content);
      ins.run(user.username, "user", msg, Date.now());
      /* 「记住：…」直接写成记忆（比提炼可靠），也照常进对话 */
      const rememberMatch = /^记住[：:]\s*(.+)$/i.exec(msg);
      if (rememberMatch) {
        const items = dedupeMemory(rememberMatch[1].split(/[；;\n]+/), memoryBefore, 5);
        for (const it of items) db.prepare("INSERT INTO chat_memory (username, content, src, created_at) VALUES (?, ?, 'user', ?)").run(user.username, it, Date.now());
        if (items.length) writeAudit(user, "ocr_chat_memory", "记了 " + items.length + " 条长期记忆（「记住」指令）", ip);
      }
      const hist = chatHist(user.username);
      // 上下文预算：从最新往回拿，总量压在 ~24000 字（超出丢最老的）
      const kept = [];
      let total = 0;
      for (let i = hist.length - 1; i >= 0; i--) { total += hist[i].content.length; if (total > 24000) break; kept.unshift(hist[i]); }
      const sys = CHAT_SYSTEM() + (memoryText(user.username) ? "\n" + memoryText(user.username) : "");
      const messages = [{ role: "system", content: sys }].concat(kept.map((r) => ({ role: r.role, content: r.content })));
      /* 工具循环：模型回 {"tool":…} 就执行一次注册表里的只读查询，结果塞回上下文，最多 3 轮 */
      const usedTools = [];
      let reply = null;
      try {
        for (let round = 0; round < 3; round++) {
          const r = await chatLLM(messages, { maxTokens: 1500 });
          reply = r;
          const ask = extractJSON(r.text);
          const tid = ask && typeof ask.tool === "string" ? ask.tool : "";
          const tool = tid && CHAT_TOOLS.find((t) => t.id === tid);
          if (!tool) break;   // 正常回答（或模型乱写了 tool 名）：就按这条回答收尾
          const run = CHAT_RUNS[tool.id];
          let out;
          try { out = run ? (run(ask.args || {}, { user: user.username, isAdmin: user.role === "admin" }) || { text: "", used: false }) : { text: "没有这个工具：" + tool.id, used: false }; }
          catch (e) { out = { text: "查询出错：" + String(e.message || e).slice(0, 120), used: false }; }
          const capped = capResult(out.text || "（没有结果）", 4000, 100);
          usedTools.push({ id: tool.id, args: ask.args || {}, truncated: capped.truncated });
          messages.push({ role: "assistant", content: r.text });
          messages.push({ role: "user", content: "[工具 " + tool.id + " 的结果]\n" + capped.text + "\n（用这个结果回答；还要查别的工具就再回一行 {\"tool\":…}，查完了就直接回答。）" });
        }
      } catch (e) {
        db.prepare("DELETE FROM ocr_chat WHERE id = (SELECT max(id) FROM ocr_chat WHERE username = ? AND role = 'user')").run(user.username);
        const m2 = String(e.message || e);
        return json(res, e && e.retry ? 503 : 502, { ok: false, error: "对话大模型没有答上来：" + m2.slice(0, 300) });
      }
      if (!reply) {   // 理论上到不了（循环至少跑一次），兜底别崩
        return json(res, 502, { ok: false, error: "对话大模型没有回答" });
      }
      ins.run(user.username, "assistant", reply.text, Date.now());
      // 自动沉淀记忆：每 3 轮对话提炼一次（省 token；提炼交给同一个大模型的另一条短调用）
      let memoryAdded = 0;
      const chatCount = db.prepare("SELECT COUNT(*) AS n FROM ocr_chat WHERE username = ?").get(user.username).n;
      if (chatCount % 6 === 0 && !rememberMatch) {
        try {
          const memAsk = "下面是用户和助手最近的对话。提炼「值得长期记住的」信息（口径决定、偏好、结论），" +
            '只输出一行 JSON：{"items":["一句话",…]}；最多 3 条、每条 ≤40 字；没有值得记的就 {"items":[]}。不要记录一次性的事（今天问了什么、数据多少）。\n---\n' +
            hist.slice(-6).map((r) => (r.role === "user" ? "用户：" : "助手：") + r.content.slice(0, 300)).join("\n");
          const mr = await chatLLM([{ role: "user", content: memAsk }], { maxTokens: 200, temperature: 0.1, timeout: 60000 });
          const mj = extractJSON(mr.text);
          const items = dedupeMemory(mj && mj.items, memoryOf(user.username).map((r) => r.content), 3);
          for (const it of items) db.prepare("INSERT INTO chat_memory (username, content, src, created_at) VALUES (?, ?, 'auto', ?)").run(user.username, it, Date.now());
          memoryAdded = items.length;
        } catch (e) { /* 提炼失败不影响对话本身 */ }
      }
      const au = reply.usage || {};
      return json(res, 200, { ok: true, reply: reply.text, ms: Date.now() - t0, model: CHAT.model, tools: usedTools, memoryAdded, usage: { in: Number(au.prompt_tokens) || 0, out: Number(au.completion_tokens) || 0 } });
    }
    const m = /^\/api\/ocr\/jobs\/(\d+)(?:\/(page|thumb|crop|answer|retry|cancel|roster-fix))?$/.exec(pathname);
    if (!m) return json(res, 404, { ok: false, error: "没有这个接口：" + req.method + " " + pathname });
    const id = Number(m[1]), act = m[2], row = getRow(id);
    if (!row) return json(res, 404, { ok: false, error: "没有这个识别任务" });
    if (isGet && !act) return json(res, 200, { ok: true, job: view(row, true) });
    if (isGet && (act === "page" || act === "thumb")) {
      if (act === "page" && fs.existsSync(viewPath({ id }))) return sendFile(res, viewPath({ id }), "image/jpeg");
      return sendFile(res, act === "page" ? pagePath({ id }) : thumbPath({ id }), mimeOf({}));
    }
    if (isGet && act === "crop") {
      const num = (k, d) => Math.min(20000, Math.max(0, Number(url.searchParams.get(k)) || d));
      const x = num("x", 0), y = num("y", 0), w = Math.max(1, num("w", 200)), h = Math.max(1, num("h", 100));
      const file = path.join(jobDir(id), "crops", "view-" + [x, y, w, h].join("_") + (FAKE_IMAGE ? ".png" : ".jpg"));
      if (!fs.existsSync(file)) {
        const w0 = loadWork(id) || {};
        if (FAKE_IMAGE) fs.writeFileSync(file, tinyPng(4, 4, [220, 220, 220]));
        else { const one = await cropMany({ id, work: w0 }, [{ name: path.basename(file, ".jpg"), x, y, w, h, s: Math.min(1, 1500 / w), q: 82 }]); if (!one[path.basename(file, ".jpg")]) return json(res, 500, { ok: false, error: "裁图失败" }); }
      }
      return sendFile(res, file, mimeOf({}));
    }
    if (viewer(user)) return json(res, 403, { ok: false, error: "只读账号只能看识别任务" });
    if (req.method === "POST" && act === "cancel") {
      if (!/^(queued|running)$/.test(row.state)) return json(res, 400, { ok: false, error: "这个状态的任务不能取消" });
      const a = active.get(id);
      if (a) a.cancel = true;
      else {
        const w = loadWork(id) || { logs: [] };
        w.logs.push(clock() + " 排队中取消了");
        fs.writeFileSync(path.join(jobDir(id), "work.json"), JSON.stringify(w));
        setJob(id, { state: "canceled", step: "", p_text: "已取消", done_at: Date.now() });
      }
      return json(res, 200, { ok: true, job: view(getRow(id), true) });
    }
    if (req.method === "POST" && act === "retry") {
      if (/^(queued|running|need_month|need_team)$/.test(row.state)) return json(res, 400, { ok: false, error: "这个状态的任务不能重试" });
      const w = loadWork(id) || { logs: [] };
      w.logs.push(clock() + " 重试");
      if (row.state === "done") { w.segs = {}; w.cells = null; w.people = null; }   // 重跑已完成的：从头再认一遍、再合并一次
      fs.writeFileSync(path.join(jobDir(id), "work.json"), JSON.stringify(w));
      setJob(id, { state: "queued", step: "", p_done: 0, p_total: 0, p_text: "排队中", error: null, done_at: null, question: null });
      writeAudit(user, "ocr_job_retry", "重试扫描件识别 #" + id, ip);
      pump();
      return json(res, 200, { ok: true, job: view(getRow(id), true) });
    }
    if (req.method === "POST" && act === "roster-fix") {
      // 「按这张表改名单」：名单里登记的 工程 / 班组和这张表不一样的人，改成这张表的（只改这个月、这个队伍里的这几个人；名单已经被人改过的不动）。
      // 页面上勾了谁就改谁（body.names；不传 = 全部）；每日出勤名单说他还在原工程的（keep）不改
      const w = loadWork(id) || {}, all = Array.isArray(w.rosterFix) ? w.rosterFix : [], team = pj(row.team) || {};
      if (row.state !== "done" || !all.length) return json(res, 400, { ok: false, error: "这个任务没有要改的名单" });
      const b = await readBody(req, 16 * 1024), pick = b && Array.isArray(b.names) ? new Set(b.names.map((x) => String(x))) : null;
      const list = all.filter((x) => x.verdict !== "keep" && (!pick || pick.has(x.name)));
      if (!list.length) return json(res, 400, { ok: false, error: "没有勾要改的人" });
      if (row.state !== "done" || !list.length) return json(res, 400, { ok: false, error: "这个任务没有要改的名单" });
      const changes = impTransaction(() => list.filter((x) => db.prepare("UPDATE kaoqin_people SET banzu = ?, gongcheng = ? WHERE month = ? AND grp = ? AND name = ? AND banzu IS ? AND gongcheng IS ?").run(x.to.banzu, x.to.gongcheng, row.month, team.grp, x.name, x.from.banzu, x.from.gongcheng).changes).map((x) => x.name));
      w.rosterFixApplied = { by: user.username, at: Date.now(), count: changes.length };
      const resJ = pj(row.result) || {};   // 「改了没有」也记进结果的 JSON（存在库里）：列表那一行要显示它，不用每个任务都去读 work.json
      resJ.rosterFixApplied = w.rosterFixApplied;
      setJob(id, { result: JSON.stringify(resJ) });
      w.logs.push(clock() + " 按这张表改了名单：" + (changes.length ? changes.join("、") : "没有要改的（名单已经改过）"));
      fs.writeFileSync(path.join(jobDir(id), "work.json"), JSON.stringify(w));
      if (changes.length && impRemirrorAll && kaoqinMod) { try { impRemirrorAll(kaoqinMod); } catch (e) { console.error("[扫描件识别] 镜像重建失败", e.message); } }
      writeAudit(user, "ocr_roster_fix", "扫描件识别 #" + id + " " + row.month + " " + team.grp + "：按这张表（" + partLabel(team) + "）改了名单 " + changes.length + " 人的 工程 / 班组：" + changes.join("、"), ip);
      return json(res, 200, { ok: true, changed: changes, job: view(getRow(id), true) });
    }
    if (req.method === "POST" && act === "answer") {
      const q = pj(row.question);
      if (!q || !/^(need_month|need_team)$/.test(row.state)) return json(res, 400, { ok: false, error: "这个任务现在不用人回答" });
      const b = await readBody(req, 64 * 1024);
      if (q.kind === "month") {
        const mo = String((b && b.month) || "").trim();
        if (!/^\d{4}-\d{2}$/.test(mo)) return json(res, 400, { ok: false, error: "月份格式须为 YYYY-MM" });
        setJob(id, { month: mo });
      } else {
        const grp = String((b && b.grp) || "").trim();
        if (!grp || grp.length > 40) return json(res, 400, { ok: false, error: "要选一个队伍" });
        const clean = (s) => String(s == null ? "" : s).trim().slice(0, 20);
        const team = { grp, banzu: clean(b.banzu), gongcheng: clean(b.gongcheng), gangwei: clean(b.gangwei) };
        setJob(id, { team: JSON.stringify(team) });
        if (b.remember !== false) {
          rememberSheet({ id }, team, user.username);
          writeAudit(user, "ocr_sheet_map", "记住这张考勤表属于：" + grp + (team.banzu ? " " + team.banzu : "") + (team.gongcheng ? " " + team.gongcheng : "") + "（" + String((loadWork(id) || {}).fileName || row.file).slice(0, 40) + "）", ip);
        }
      }
      const w = loadWork(id) || { logs: [] };
      w.logs.push(clock() + " 选了：" + (q.kind === "month" ? String((b && b.month) || "") : [b && b.grp, b && b.banzu, b && b.gongcheng].filter(Boolean).join(" ")));
      fs.writeFileSync(path.join(jobDir(id), "work.json"), JSON.stringify(w));
      setJob(id, { state: "queued", step: "", p_done: 0, p_total: 0, p_text: "排队中", question: null, done_at: null, error: null });
      pump();
      return json(res, 200, { ok: true, job: view(getRow(id), true) });
    }
    return json(res, 404, { ok: false, error: "没有这个接口：" + req.method + " " + pathname });
  }

  /* 名单体检（考勤统计 › 名单体检）用：这个月认完的考勤表照片有几张（done），其中记下「名单待改」的任务连改没改一起给（jobs）。只读 */
  function rosterFixOf(month) {
    let rows = [];
    try { rows = db.prepare("SELECT j.id, j.month, j.state, j.team, j.file, j.result, j.done_at, b.undone_at FROM ocr_jobs j LEFT JOIN import_batches b ON b.id = j.batch_id WHERE j.month = ? AND j.state = 'done' ORDER BY j.id").all(month); } catch (e) { return { done: 0, jobs: [] }; }
    const jobs = [];
    for (const r of rows) {
      const w = loadWork(r.id) || {}, items = Array.isArray(w.rosterFix) ? w.rosterFix : [];
      if (!items.length) continue;
      const team = pj(r.team) || {}, res = pj(r.result);
      jobs.push({ id: r.id, month: r.month, file: String(w.fileName || r.file || "").slice(0, 80), grp: team.grp || "", gongcheng: team.gongcheng || "", banzu: team.banzu || "", applied: w.rosterFixApplied || (res && res.rosterFixApplied) || null, undone: !!r.undone_at, items });
    }
    return { done: rows.length, jobs };
  }

  function count() {
    const c = db.prepare("SELECT sum(state IN ('queued','running')) AS running, sum(state IN ('need_month','need_team','failed')) AS attention FROM ocr_jobs").get();
    return { running: c.running || 0, attention: c.attention || 0 };
  }

  /* 服务启动：上次没认完的（部署时进程被换掉）接着认；很久以前的任务把占地方的整页图和裁图清掉（原图和缩略图留着） */
  function boot() {
    try {
      const r = db.prepare("UPDATE ocr_jobs SET state = 'queued', step = '', p_text = '服务重启后接着认' WHERE state = 'running'").run();
      if (r.changes) console.log("[扫描件识别] 有 " + r.changes + " 个任务上次没认完，接着认");
      const old = Date.now() - 120 * 86400e3;
      for (const j of db.prepare("SELECT id FROM ocr_jobs WHERE done_at IS NOT NULL AND done_at < ? AND state IN ('done','canceled','failed')").all(old)) {
        for (const f of [pagePath({ id: j.id }), viewPath({ id: j.id })]) { try { fs.unlinkSync(f); } catch (e) { /* 没有就算了 */ } }
        try { fs.rmSync(path.join(jobDir(j.id), "crops"), { recursive: true, force: true }); } catch (e) { /* 同上 */ }
      }
    } catch (e) { console.error("[扫描件识别] 启动整理失败", e.message); }
    pump();
  }

  return { route, boot, count, rosterFixOf };
};
module.exports.mapStripKeys = mapStripKeys;
module.exports.mergeRow = mergeRow;
module.exports.rowScopes = rowScopes;
module.exports.fixVerdict = fixVerdict;
module.exports.clampSuggest = clampSuggest;
module.exports.capResult = capResult;
module.exports.dedupeMemory = dedupeMemory;
module.exports.judgeVerdict = judgeVerdict;
module.exports.isTitleName = isTitleName;
module.exports.probeAnswer = probeAnswer;
