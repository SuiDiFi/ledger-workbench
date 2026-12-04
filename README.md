# 车间台账工作台（云端版）

基于 Node 22 原生 `http` + `node:sqlite`（零外部 npm 依赖）的车间台账与考勤系统云端版。

## 特性
- **统一工作台操控台（`/`）**：可折叠分组侧栏（总览 / 物料与胶料 / 考勤与绩效 / 生产与品质 / 系统运维）+ 多标签保活工作区（同时打开多个模块秒切不重载、不丢录入状态）+ 实时指标总览首页 + `Ctrl+K` 全局快速搜索 + 专注全屏模式 + 浏览器后退/前进在标签间往返 + 手机端抽屉导航；经典卡片入口页保留在 `/classic`。
- **零侵入桥接层（`assets/shell-bridge.js`）**：由服务端在响应时注入各业务子页（不改动任何业务 HTML 源文件，剥离注入标签后与源文件逐字节一致）。在操控台内：隐藏子页重复的返回链接与页脚、把站内跳转转为标签切换（防止 iframe 套娃）、转发 `Ctrl+K` / `Esc`、统一提示会话过期与只读权限；独立 URL 直接打开子页时，左边缘出现「返回操控台」签条。
- **二级视图条**：自带侧栏的子页（半制品报废与脱节）、二合一页面以及「工时核对 · 加班管控」在操控台内不再显示自己的侧栏 / 切换条，其内部视图改为由标签栏下方的视图条承接（分组用细分隔线隔开，宽屏时显示分组名，窄窗口自动折行或横向滑动），点击即切换子页视图，子页内部切换时视图条同步高亮；这些页面独立打开或被其他页面内嵌时侧栏照旧。
- **二合一页面（`combo.html`）**：把两个原本独立的业务页面装进同一个页面，顶部一个按钮即可来回切换，两个子页面同时保持打开，切换不丢已填内容。目前有一组：`/kaoqin-gangxiao`（考勤统计系统 + 半制品岗效报表）。被合并的原页面地址保持可用；在操控台里通过旧地址打开（首页卡片、地址直达、子页互跳）会自动落到合并页的对应视图。新增一组只需在 `combo.html` 的 `COMBOS`、`server.js` 的 `PAGE`、`console.html` 的 `GROUPS`（及旧地址映射 `MERGED_INTO`）各加一条，并在 `assets/shell-bridge.js` 的 `SUBNAV_PAGES` / `KNOWN_ROUTES` 登记。
- **工时核对 · 加班管控（`workhour.html`，`/kaoqin-warn-kpi`，2026-12）**：原「加班预警看板」「工序班次KPI汇总」合并成的一个统一页面，同一份每日出勤名单、三个页签：**标准工时核对**（工序 × 班次汇总；标准工时 = 定员 × 班次时长 × 排班天数，超工时 = 逐日 max(0, 实际人数 − 定员) × 班次时长，带上期对比，定员原地编辑）、**超工时明细**（班次超定员清单、人员连班逐日记录、数据待核实，另含沿用原版式的每日出勤名单）、**加班管控**（人员 × 日期考勤矩阵 + 待处理名单）。管控口径默认：连续出勤第 5 天提醒、第 6 天安排休息、第 7 天仍有出勤即「超限上班」，可在页面「口径设置」里改。旧地址 `/kaoqin-warn`、`/kpi` 由服务端 302 到统一页的对应页签。接口：`GET /api/workhour/data`（清洗后的出勤记录 + 每人连续天数与状态）、`POST /api/workhour/settings`、`POST /api/workhour/action`（安排休息 / 已知晓 / 撤销，写审计日志）；数据来源不变（`kaoqinwarn_data_v1`，有 `kpi_raw_v1` 时取日期更新的一份；定员仍存 `kpi_quota_v1`）。
- **已下线的侧栏入口（2026-12）**：`/yywb`（压出产量工作台）页面与路由已删除，旧地址由服务端 302 到 `/badge`；`/prodembed`（产量统计系统）不再出现在侧栏，但页面与路由必须保留——半制品报废与脱节系统内嵌它（`/prodembed?embed=1&view=…`）出产量报表，其数据键 `prod_stat_v1` 还镜像到 `prod_records` 等表供综合录入看板与首页指标使用。操控台里通过旧地址（`/#/yywb`、`/#/prodembed`）打开会落到报废系统的产量日报（见 `console.html` 的 `MERGED_INTO`）。
- **页面数据云同步**：物料、称重、产量、报废等页面的数据写入浏览器本地后几秒内自动上传云端（`/api/ls/*`），启动与轮询时拉取云端版本；页面启动时的自动数据整理若与云端不同，会以整理结果回写云端而不是反复刷新。右下角状态胶囊的「云端已同步 / 已同步 时间」表示本页数据与云端一致。
- **AI 数据导入（导入令牌 + 按行合并，`tools/ledger-import.js`）**：给 AI 助手 / 脚本用的写入通道。页面是整包覆盖写 `ls_store` 的，外部程序若也整包写，会和开着的页面互相抹掉数据，所以导入只传「新增或修改的行」，服务端在一个事务里把它们合并进整包并刷新 `updated_at`（页面照常在 30 秒轮询里自动刷新）。流程：`schema` 看字段与业务键 → 把整理结果写成 JSON 文件 → `preview` 只预览（逐行列出新增 / 修改了什么；胶料收进按页面口径算出平均差异与应补金额）→ 用户确认后 `commit --yes` 写入 → 提取错了可 `undo` 整批撤销。可导入的模块登记在 `server.js` 的 `IMPORT_MODULES`（原料称重：胶料收进 / 回丝 / 称重明细 / 原料登记表；物料收发存：收发存流水；考勤在岗天数；每日出勤名单；考勤统计月表），新增一类数据只需加一条，并在 `IMPORT_GROUPS` 里归入一个板块（令牌的可导入范围按操控台左侧栏的板块勾选，名称与板块一致）。凭据是管理后台「账号与角色 → AI 导入令牌」生成的令牌（请求头 `Authorization: Bearer ldg_…`；库里只存哈希，可限定板块与有效期，随时吊销，且只能调用 `/api/import/*`）。**接口文档**：`/api-docs`，免登录只读，写给 AI 助手和脚本看——各板块的写入规则、字段格式、行示例、接口一览（正文是 `api-docs.html`；板块对照、字段表、行示例由服务端按 `IMPORT_GROUPS` / `IMPORT_MODULES` 登记表生成后填进占位块，新增数据集后文档自动带上，不会与代码脱节）。同一份文档另有纯文本版 `/api-docs.md`；导入工具本身也在 `/api-docs/ledger-import.js` 免登录提供下载（与接口同一个版本，AI 助手不需要拿到仓库），工具的 `guide` 命令打印的就是纯文本版文档，没读过文档、文档随线上版本更新、工具文件和线上不一致时都会在命令结尾提醒。管理后台生成令牌时给出一段「发给 AI 助手的接入说明」（文档地址、下载工具的命令、保存令牌的命令、固定工作方式），整段复制给能操作电脑的 AI 助手即可完成接入。每次导入记成一个批次，「备份与审计 → AI 导入批次」可查明细并撤销（导入之后又在页面上改过的行保留不动）。接口：`GET /api/import/schema`、`POST /api/import/<模块>`（`dryRun` 不写 false 一律只预览；提交时带预览返回的 `expectBase`，预览后数据有变则 409；`batchKey` 保证同一份文件重复提交不重复写入）、`GET /api/import/batches[?module=]`、`GET /api/import/batches/:id`、`POST /api/import/batches/:id/undo`；管理接口 `GET|POST /api/admin/tokens`、`POST /api/admin/tokens/revoke`。同一份镜像表的归属也一并理顺：`weigh_sys_v1` 只镜像称重 / 收进 / 回丝等明细表，`wms_inout_v3` 只镜像收发存流水表，不再互相清掉对方的数据。
- **新版管理后台（`/admin-v2`，独立界面）**：与 `/admin` 并行的另一套管理界面（珍珠玻璃风格），**只调用现有的管理接口**，现有页面里只在旧后台 `/admin` 的正文顶部加了一个「打开新版」入口（独立打开和嵌在操控台里都可见，新标签页打开）。包含登录页、工作台、账号管理（表格 / 看板两种视图）、导入令牌、在线更新（六步进度与回滚）、数据备份、导入批次、登录日志与操作日志；支持浅色 / 深色外观、表格密度、`Ctrl+K` 命令面板与 CSV 导出，右上角账号菜单可回到操控台或旧版后台。地址带 `?demo=1` 时进入演示模式（示例数据，所有操作不写入服务器）。路由在 `server.js` 的公开区：页面本身是静态文件、不含数据，未登录时由页面自己显示登录界面；带导入令牌的请求照旧 302 到登录页。
- **多账号三级角色权限**：`admin`（管理员）、`editor`（录入员）、`viewer`（只读查看员），密码使用 `scrypt` 随机盐哈希存储，会话采用 `HttpOnly + Secure` 签名 Cookie；操控台对非管理员自动隐藏「系统运维」入口。
- **代码与数据物理隔离**：代码通过 GitHub 管理，数据库存放于独立路径 `DB_PATH`（默认 `/opt/ledger/data/ledger_local.db`），已停用旧版 `PAGE_SYNC` 覆写机制。
- **版本号规则 `v年.月.日-时分`**：由发布流程自动产生，无需人工维护。取自发布目录名里的发布时间（`20261203_191247_b91d549` → `v2026.12.03-1912`），提交哈希作为「构建号」附带展示（侧栏底部悬停可见更新说明）；本地开发没有发布目录时显示「开发版」。显示位置：操控台侧栏底部与首页「云端版本」、管理后台「当前线上版本」、历史版本列表。接口字段：`/api/health` 的 `versionLabel`，`/api/auth/me` / `/api/admin/system` / `/api/admin/update/log` 的 `version.label`。
- **双仓库更新线路（GitHub 主 / Gitee 备）**：`git push origin main` 后，GitHub Actions（`.github/workflows/mirror-gitee.yml`）自动把 `main` 强制推送到 Gitee 仓库，Gitee 只作为只读镜像（以 GitHub 为准，请勿直接在 Gitee 上提交）。服务器同时登记两个远端：`origin`（GitHub，SSH 只读部署密钥）和 `gitee`（Gitee，SSH 只读部署密钥，走 `ssh.gitee.com:443`），服务器上不保存任何令牌。
  - **选路规则**：更新与检查时两路都尝试，取「能连通且提交最新」的一路；两路提交相同取 GitHub。因此 Gitee 同步有几十秒延迟时不会误判「已是最新」，GitHub 连不上时自动改用 Gitee；两路都连不上时报错且不改动线上。
  - **服务器配置**：`/opt/ledger/ssh/id_ed25519_gitee`（部署私钥，公钥登记为 Gitee 仓库的只读「部署公钥」）、`/opt/ledger/ssh/config` 里的 `Host gitee.com` 段、`env.conf` 里的 `GITEE_REPO=git@gitee.com:<用户名>/<仓库>.git`（配置后 `deploy.sh` 会自动登记 `gitee` 远端）。可用 `bash /opt/ledger/bin/deploy.sh --fetch-only` 只拉取并打印所选线路，用于验证线路而不更新。
  - **GitHub 配置**：仓库 Settings → Secrets and variables → Actions 里的 `GITEE_TOKEN`（Gitee 私人令牌，勾选 `projects` 权限；注意不是「企业令牌」）。未配置时镜像步骤自动跳过。
- **新版本提醒**：服务端用与发布脚本相同的只读部署密钥并行 `git fetch` 各远端，取提交最新的一路与线上提交比对（结果缓存 5 分钟；更新进行中或全部线路失败属临时状态，不入缓存）。有新提交时：管理后台「在线更新」页首屏显示「发现新版本 · N 个新提交」及提交列表，导航「在线更新」上出现「新」角标；操控台侧栏「系统管理与在线更新」出现「新」角标、右上角用户菜单的「管理后台」旁出现「有新版本」提示（仅管理员可见，打开后台或每 30 分钟自动刷新一次）。接口：`GET /api/admin/update/check[?force=1]`（仅管理员；返回 `supported / hasUpdate / ahead / commits[] / remote / current / checkedAt / source / sourceLabel / error`，以及 `lines[]`＝每路远端的 `name / label / ok / ms / short / error`）。管理后台用状态条显示每条线路是否可用与耗时；主线路不通而由 Gitee 提供结果时会提示「GitHub 线路当前不通，本次经由 Gitee 线路更新」，更新完成的结果条上标记「经 Gitee 线路」。
- **蓝绿零停机在线更新**：管理后台 `/admin` 分为「在线更新 / 账号与角色 / 备份与审计」三页。在「在线更新」点击「更新到最新版本」（或服务器执行 `/opt/ledger/bin/deploy.sh`），页面按「拉取代码 → 构建发布目录 → 语法预检 → 启动新版本 → 健康检查 → 备份并切换」六步实时显示进度，完成后给出 `旧版本 → 新版本` 与用时；新版本健康检查失败时线上版本保持不变，页面显示失败原因。更新任务在别处（另一位管理员或服务器命令行）启动时，已打开的页面会自动跟随显示进度与结果。「历史版本」列出服务器保留的最近发布，可一键「回滚到此版本」（只切换程序版本、不动数据，同样零停机）。

## 本地调试启动
```bash
node server.js
```
默认监听 `http://127.0.0.1:3777`（进入统一操控台），首次启动会自动创建默认管理员账号并把初始密码写入 `data/initial_admin.txt`。

## 目录速览
- `console.html`：统一工作台操控台（外壳、侧栏、多标签、总览首页、快速搜索）
- `combo.html`：二合一页面容器（一个页面内用按钮切换两个业务子页）
- `workhour.html`：工时核对 · 加班管控（原加班预警看板 + 工序班次KPI汇总合并成的统一页面）
- `assets/shell-bridge.js`：注入到各业务子页的零侵入桥接脚本
- `login.html` / `admin.html`：登录页、管理员后台（在线更新 / 账号与角色 / 备份与审计，URL 用 `?tab=update|users|backup` 定位到对应页；正文顶部有「打开新版」入口）
- `admin-v2.html`：新版管理后台（`/admin-v2`，独立界面；地址用 `#/users`、`#/update` 这类哈希定位到对应页）
- `launcher.html`：经典卡片入口页（`/classic`）
- `sys/` 与根目录其余 `*.html`：各业务子系统页面（原有功能与 URL 保持不变）
- `deploy/`：蓝绿零停机发布 / 回滚 / 热备脚本与 systemd、Nginx 模板
- `ci/`：提交前与 CI 共用的自动检查脚本（`check-syntax.js` 语法检查、`smoke.js` 启动冒烟测试）
- `api-docs.html`：AI 数据导入接口文档（`/api-docs`，免登录只读；字段表、板块对照、行示例由服务端按导入登记表生成后填进 `<!-- gen:名字 -->` 占位块；同一份内容另输出纯文本版 `/api-docs.md`）
- `tools/ledger-import.js`：AI 数据导入命令行工具（`setup` 保存令牌 → `guide` 读规则 → `schema` → `preview` → `commit --yes` → `batches` / `undo`；令牌默认存 `~/.ledger/import.json`，不要放进仓库；单文件零依赖，线上 `/api-docs/ledger-import.js` 免登录提供下载，AI 助手不需要拿到仓库）
- `.github/workflows/`：`ci.yml`（PR 与 main 的自动检查）、`auto-merge.yml`（白名单 PR 通过 CI 后自动合并并串联镜像与部署）、`mirror-gitee.yml`（自动镜像到 Gitee）、`deploy.yml`（蓝绿零停机自动部署到服务器）

## 日常更新流程
1. 本地修改代码并运行自检 `node ci/check-syntax.js && node ci/smoke.js`；
2. 仓库管理员可直接 `git push origin main`（宽松模式分支保护允许管理员绕过），或建分支提 PR；
3. 合并进 `main` 后，GitHub Actions 会自动把 `main` 镜像到 Gitee，并通过受限 SSH 密钥触发服务器 `/opt/ledger/bin/deploy.sh` 蓝绿零停机上线（约 20–30 秒完成，上线前自动热备数据库；若健康检查未通过会自动中止、线上不受影响）；
4. 如需手动更新或回退，随时在管理后台 `/admin` → 「在线更新」查看历史版本并一键「回滚到此版本」。

## 多人协作：独立分支 + 自动合并 + 自动上线
代码只以 GitHub 的 `main` 分支为准，Gitee 是自动镜像，**不要直接往 Gitee 提交**。`main` 已启用分支保护（禁止普通协作者直接推送、强推或删除，必须通过 PR 且 `check` 检查通过）。

1. **一次性准备**：仓库所有者在 GitHub 仓库 → Settings → Collaborators 添加同事，对方接受邀请；并在 `.github/workflows/auto-merge.yml` 的 `ALLOWED_USERS` 白名单中登记同事账号（拒绝任何外部 Fork PR）。
2. **独立分支开发**：同事每次改动前先同步 `main` 并新建分支，不要直接修改 `main`：
   ```bash
   git checkout main && git pull
   git checkout -b feat-改动说明
   ```
3. **本地自检**：提交前运行 `node ci/check-syntax.js && node ci/smoke.js`（约 5 秒，CI 也会运行同样检查）。
4. **推送并提 PR**：`git push -u origin feat-改动说明`，在 GitHub 页面点 **Compare & pull request** 提交 PR。
5. **自动检查 → 自动合并 → 自动上线**：
   - `CI` 自动运行语法检查与启动冒烟测试（不通过则阻止合并、不影响线上）；
   - `CI` 通过后，`Auto Merge PR` 自动合并进 `main` 并删除已合并分支，随即自动镜像到 Gitee 并零停机部署上线；
   - 注：涉及 `.github/workflows/*` 的改动不会自动合并，需由仓库管理员人工确认合并；若上线后发现业务问题，在 `/admin`「历史版本」里一键回滚即可。
