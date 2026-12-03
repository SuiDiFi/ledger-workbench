# 车间台账工作台（云端版）

基于 Node 22 原生 `http` + `node:sqlite`（零外部 npm 依赖）的车间台账与考勤系统云端版。

## 特性
- **多账号三级角色权限**：`admin`（管理员）、`editor`（录入员）、`viewer`（只读查看员），密码使用 `scrypt` 随机盐哈希存储，会话采用 `HttpOnly + Secure` 签名 Cookie。
- **代码与数据物理隔离**：代码通过 GitHub 管理，数据库存放于独立路径 `DB_PATH`（默认 `/opt/ledger/data/ledger_local.db`），已停用旧版 `PAGE_SYNC` 覆写机制。
- **蓝绿零停机在线更新**：管理员在 `/admin` 页面点击“拉取 GitHub 最新版并无缝更新”（或服务器执行 `/opt/ledger/bin/deploy.sh`），自动完成 GitHub 拉取 → 语法预检 → 备用端口健康检查 → 数据库快照热备 → Nginx 热重载切流 → 优雅停止旧端口，支持秒级回滚。

## 本地调试启动
```bash
node server.js
```
默认监听 `http://127.0.0.1:3777`，首次启动会自动创建默认管理员账号并把初始密码写入 `data/initial_admin.txt`。

## 日常更新流程
1. 本地修改代码并测试通过；
2. `git add . && git commit -m "说明" && git push origin main`；
3. 打开云端管理后台 `/admin` → 「GitHub 在线更新与回滚」 → 点击「拉取 GitHub 最新版并无缝更新」（或配置 GitHub Actions Secrets 后自动触发）。
