# 车间台账工作台（云端版）

基于 Node 22 原生 `http` + `node:sqlite`（零外部 npm 依赖）的车间台账与考勤系统云端版。

## 特性
- **统一工作台操控台（`/`）**：可折叠分组侧栏（总览 / 物料与胶料 / 考勤与绩效 / 生产与品质 / 系统运维）+ 多标签保活工作区（同时打开多个模块秒切不重载、不丢录入状态）+ 实时指标总览首页 + `Ctrl+K` 全局快速搜索 + 专注全屏模式 + 浏览器后退/前进在标签间往返 + 手机端抽屉导航；经典卡片入口页保留在 `/classic`。
- **零侵入桥接层（`assets/shell-bridge.js`）**：由服务端在响应时注入各业务子页（不改动任何业务 HTML 源文件，剥离注入标签后与源文件逐字节一致）。在操控台内：隐藏子页重复的返回链接与页脚、把站内跳转转为标签切换（防止 iframe 套娃）、转发 `Ctrl+K` / `Esc`、统一提示会话过期与只读权限；独立 URL 直接打开子页时，左边缘出现「返回操控台」签条。
- **多账号三级角色权限**：`admin`（管理员）、`editor`（录入员）、`viewer`（只读查看员），密码使用 `scrypt` 随机盐哈希存储，会话采用 `HttpOnly + Secure` 签名 Cookie；操控台对非管理员自动隐藏「系统运维」入口。
- **代码与数据物理隔离**：代码通过 GitHub 管理，数据库存放于独立路径 `DB_PATH`（默认 `/opt/ledger/data/ledger_local.db`），已停用旧版 `PAGE_SYNC` 覆写机制。
- **蓝绿零停机在线更新**：管理员在 `/admin` 页面点击“拉取 GitHub 最新版并无缝更新”（或服务器执行 `/opt/ledger/bin/deploy.sh`），自动完成 GitHub 拉取 → 语法预检 → 备用端口健康检查 → 数据库快照热备 → Nginx 热重载切流 → 优雅停止旧端口，支持秒级回滚。

## 本地调试启动
```bash
node server.js
```
默认监听 `http://127.0.0.1:3777`（进入统一操控台），首次启动会自动创建默认管理员账号并把初始密码写入 `data/initial_admin.txt`。

## 目录速览
- `console.html`：统一工作台操控台（外壳、侧栏、多标签、总览首页、快速搜索）
- `assets/shell-bridge.js`：注入到各业务子页的零侵入桥接脚本
- `login.html` / `admin.html`：登录页、管理员后台（账号权限 / GitHub 在线更新与回滚 / 备份与审计）
- `launcher.html`：经典卡片入口页（`/classic`）
- `sys/` 与根目录其余 `*.html`：各业务子系统页面（原有功能与 URL 保持不变）
- `deploy/`：蓝绿零停机发布 / 回滚 / 热备脚本与 systemd、Nginx 模板

## 日常更新流程
1. 本地修改代码并测试通过；
2. `git add . && git commit -m "说明" && git push origin main`；
3. 打开云端管理后台 `/admin` → 「GitHub 在线更新与回滚」 → 点击「拉取 GitHub 最新版并无缝更新」（或配置 GitHub Actions Secrets 后自动触发）。
