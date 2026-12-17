/* ============================================================
   车间台账工作台 · 板块登记表（全站只有这一份）
   ------------------------------------------------------------
   每个板块固定三个名字，各管一件事：
     name  简称 —— 左侧栏显示的、平时口头说的（4–5 个字；首字互不相同，说一个字就能定位）
     full  全称 —— 原来的名称，不变：浏览器标签、悬停提示、文档、接口说明里用它
     id    代码名 —— 一直没变：地址（path）、左侧栏条目（data-nav）、意见反馈的「板块」都挂在它上面
   别的叫法（从全称里截出来的词，如 报废 / 岗效报表 / 后台）都写在 kw 里：页面上搜索、对 AI 说，都认。

   给 AI 助手：用户说「改一下 报废脱节 页的 …」，就在这张表里按 name / full / kw 对上那一行，
   再去改 files 里的文件，不要按文件名或地址去猜（文件名还是旧的全称）。拿不准是哪个板块就问，别猜。
   同一个板块在代码里不止一个键，这张表把它们钉在同一行：
     id         左侧栏条目、两个工作台里的标签页
     path       旧版工作台（冻结保留，备用地址 /console-v1）打开的地址；v2path 是新版工作台（/，2026-12-17 起的默认入口）打开的地址（不写 = 同 path）
     importKey  导入令牌「可导入板块」的键（令牌 scopes 里存的、/api/import/<module> 归在哪个板块下）
     files      这个板块用到的页面文件

   规则（服务启动和冒烟测试都会查）：
     · 简称不能重复，也不能是另一个板块简称的一部分；首字不能相同；不超过 6 个字
     · 两个工作台的侧栏、导入令牌的可导入板块、意见反馈的「板块」、接口文档都从这里取名字，别处不写死
   新增一个板块：在这里加一行 → server.js 的 PAGE 加地址 → 两个工作台的分组里挂上 id（能导入的再写 importKey）。
   ============================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();   // server.js（Node）
  else root.LedgerModules = factory();                                              // 两个工作台（浏览器）
})(typeof self !== "undefined" ? self : this, function () {
  /* biz = 左侧栏「业务板块」里的条目（意见反馈页的「板块」下拉取 biz 里除意见反馈自己以外的） */
  const MODULES = [
    // ---- 十二点半前完成：带 step 序号，照着从上往下做 ----
    {
      id: "weigh", path: "/weigh", importKey: "weigh",
      name: "原料称重", full: "原料称重管理系统",
      desc: "原料登记表、称重与收紧记录", icon: "scale", step: 1, biz: true,
      kw: "weigh chengzhong 原料称重管理系统 原料 称重 称重页 登记 称重数据 差异重量",
      files: ["sys/原料称重管理系统.html"],
    },
    {
      id: "huisi-fhj", path: "/huisi-fhj",
      name: "返回胶汇总", full: "回丝与返回胶汇总",
      desc: "架数汇总、回丝与返回胶库存", icon: "layers", step: 2, biz: true,
      kw: "huisi fhj 回丝与返回胶汇总 返回胶 返回胶汇总 回丝汇总 库存 汇总",
      files: ["huisi-fhj.html"],
    },
    {
      id: "wms", path: "/wms", v2path: "/wms-v2", importKey: "wms",
      name: "物料收发存", full: "物料收发存系统",
      desc: "计划 / 进仓 / 领用 / 结存台账", icon: "box", step: 3, biz: true,
      kw: "wms wuliao 物料收发存系统 物料 收发存 进仓 领用 异常胶料 原材料单 胶料看板",
      files: ["sys/物料收发存系统.html", "wms-v2.html"],
    },
    {
      id: "glm", path: "/glm",
      name: "隔离膜台账", full: "隔离膜台账看板",
      desc: "隔离膜消耗与月度指标看板", icon: "film", step: 4, biz: true,
      kw: "glm gelimo 隔离膜台账看板 隔离膜 月度",
      files: ["sys/隔离膜台账看板.html"],
    },
    {
      id: "badge", path: "/badge", importKey: "badge",
      name: "报废脱节", full: "半制品报废与脱节",
      desc: "报废记录、脱节管理与报废日报", icon: "shield", step: 5, biz: true,
      kw: "badge baofei 半制品报废与脱节 报废系统 报废 脱节 半制品 日激励 核对报废 脱节报表",
      files: ["sys/半制品报废与脱节系统.html"],
    },
    {
      // 回丝的收进 / 发出自 2026-12-05 起在本页「数据录入」里录（原在物料收发存「每日录入 › 回丝」），关键词里留「每日录入」方便搜
      id: "huisi", path: "/huisi",
      name: "回丝率看板", full: "回丝率分析看板",
      desc: "回丝率趋势分析、当班回丝率与每日回丝收发录入", icon: "trend", step: 6, biz: true,
      kw: "huisi 回丝率分析看板 回丝率 回丝率分析 看板 每日录入 回丝录入 收发 当班 更新回丝率 回丝单",
      files: ["sys/回丝率分析看板.html"],
    },
    {
      id: "kaoqin-warn-kpi", path: "/kaoqin-warn-kpi", importKey: "kaoqinwarn",
      name: "工时核对", full: "工时核对 · 加班管控",
      desc: "标准工时核对、超工时明细与在岗人员连班管控", icon: "alert", step: 7, biz: true,
      kw: "kaoqin-warn-kpi gongshi 工时核对 加班管控 工时核对 · 加班管控 chaogongshi 超工时 定员 warn jiaban 加班 预警 加班预警看板 连班 连续 kpi 工序班次KPI汇总 工序 班次 排休 休息 kaoqin-warn 当班人员 考勤核对 出勤名单",
      files: ["workhour.html"],
    },
    // ---- 按需查看 ----
    {
      // 二合一页面：combo.html 里装着考勤统计和岗效报表两个子页
      id: "kaoqin-gangxiao", path: "/kaoqin-gangxiao", importKey: "kaoqin",
      name: "考勤统计", full: "考勤统计 · 岗效报表",
      desc: "班组考勤录入与岗效工时、人员产出分析（二合一）", icon: "calendar", biz: true,
      kw: "kaoqin kq 考勤统计 考勤统计 · 岗效报表 考勤统计系统 考勤 统计 班次 岗效报表 岗效 半制品岗效报表 gangxiao gx 报表 二合一",
      files: ["combo.html", "kaoqin.html", "sys/半制品岗效报表.html"],
    },
    {
      id: "panel", path: "/panel",
      name: "综合录入", full: "综合录入看板",
      desc: "五模块统一录入、明细查询与趋势", icon: "grid", biz: true,
      kw: "panel zonghe 综合录入看板 综合录入 综合看板 综合 录入 看板 趋势",
      files: ["index.html"],
    },
    {
      // 意见反馈：提想法、报问题；口头说的需求在这里记成文字（提的人确认、上线后验收），见 server.js「意见反馈」一节
      id: "feedback", path: "/feedback",
      name: "意见反馈", full: "意见反馈",
      desc: "提想法、报问题、看处理进度", icon: "message", biz: true,
      kw: "feedback yijian fankui 意见 反馈 建议 需求 问题 想法 bug",
      files: ["feedback.html"],
    },
    {
      // 智能助手：现在只有「考勤识别」——上传手写考勤表的照片，自动认出来写进考勤统计（见 lib/ocr.js）；工作台里的提醒猫也是它的入口
      id: "assistant", path: "/assistant",
      name: "智能助手", full: "智能助手",
      desc: "考勤表照片自动识别并写入考勤统计", icon: "target", biz: true,
      kw: "assistant zhineng zhushou 智能助手 智能 助手 考勤识别 扫描件 照片 识别 智能体 对话",
      files: ["assistant.html"],
    },
    // 半制品产量统计独立板块（只读查看；产量数据在「报废脱节 › 今日填报」录入并单向同步到 prod_stat_v1）。
    // 2026-12-12：压出产量工作台（/yywb，误按备份恢复的那套）并入本板块「产量明细 › 压出产量工作台」只读视图，
    // 旧地址 /yywb 由 server.js 302 到 /prod?view=detail；关键词保留，搜索「压出产量」仍能到这里。
    {
      id: "prod", path: "/prod",
      name: "产量统计", full: "半制品产量统计",
      desc: "产量日报、机台产能、人员能力、人员产量评估、人机对照、周/月/组长汇总与明细", icon: "chart", biz: true,
      kw: "prod prodembed yywb yachu 半制品产量统计 产量统计 产量统计系统 产量日报 机台产能 人员能力 人员产量评估 产量评估 各工序产量 人机对照 产量周汇总 产量月汇总 组长产量汇总 产量明细 产量 压出产量 压出车间 产量自动汇总 自动汇总 产量工作台 压出产量工作台 每日产量 周汇总",
      files: ["sys/产量统计系统.html"],
    },
    // ---- 系统运维（仅管理员）：说明和搜索词两个工作台各写各的（新版里各管理页是单独的条目）----
    {
      id: "admin", path: "/admin", v2path: "/admin-v2",
      name: "系统管理", full: "系统管理与在线更新",
      icon: "settings", adminOnly: true,
      files: ["admin.html", "admin-v2.html"],
    },
  ];

  /* 按代码名取一条（给的是副本，调用方可以随意改）。shell 传 "v2" 时 path 换成新版工作台的地址 */
  function byId(id, shell) {
    const m = MODULES.find((x) => x.id === id);
    if (!m) throw new Error("板块登记表 assets/modules.js 里没有「" + id + "」");
    return Object.assign({}, m, { path: shell === "v2" && m.v2path ? m.v2path : m.path });
  }

  /* 登记表自检：返回问题清单（空数组 = 没问题） */
  function check() {
    const bad = [];
    const ids = new Set();
    for (const m of MODULES) {
      for (const k of ["id", "path", "name", "full"]) if (!m[k]) bad.push(m.id + "：缺 " + k);
      if (ids.has(m.id)) bad.push("代码名重复：" + m.id);
      ids.add(m.id);
      if (m.path[0] !== "/" || (m.v2path && m.v2path[0] !== "/")) bad.push(m.id + "：地址要以 / 开头");
    }
    const named = MODULES.filter((m) => m.name);
    for (const a of named) {
      if (a.name.length > 6) bad.push(a.id + "：简称「" + a.name + "」超过 6 个字");
      for (const b of named) {
        if (a !== b && b.name.includes(a.name)) bad.push("简称「" + a.name + "」是「" + b.name + "」的一部分，说的时候会分不清");
      }
      const same = named.filter((b) => b !== a && b.name[0] === a.name[0]);
      if (same.length) bad.push("简称「" + a.name + "」和「" + same[0].name + "」首字相同");
    }
    const keys = named.filter((m) => m.importKey).map((m) => m.importKey);
    for (const k of keys) if (keys.indexOf(k) !== keys.lastIndexOf(k)) bad.push("importKey 重复：" + k);
    return bad;
  }

  return { MODULES, byId, check };
});
