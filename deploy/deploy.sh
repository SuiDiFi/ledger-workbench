#!/usr/bin/env bash
# 蓝绿双端口零停机在线更新脚本（从 GitHub SSH 拉取 -> 预检 -> 备用端口启新 -> 热切流 -> 停旧端口）
set -euo pipefail

BASE="/opt/ledger"
ENV_FILE="$BASE/env.conf"
LOG_FILE="$BASE/logs/deploy.log"
LOCK_FILE="$BASE/deploy.lock"
NODE_BIN="$BASE/runtime/node22/bin/node"
UPSTREAM_INC="$BASE/nginx-upstream.inc"
REPO_DIR="$BASE/repo"
RELEASES_DIR="$BASE/releases"

mkdir -p "$BASE/logs" "$RELEASES_DIR" "$BASE/backups"

# 并发锁（非阻塞，防止重复点击）
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date '+%F %T')] 已有更新任务正在运行，跳过" | tee -a "$LOG_FILE"
  exit 0
fi
trap 'rm -f "$LOCK_FILE"' EXIT

exec >>"$LOG_FILE" 2>&1
echo ""
echo "============================================================"
echo "[$(date '+%F %T')] 开始执行 GitHub 蓝绿零停机更新"

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

GIT_REPO="${GIT_REPO:?请在 /opt/ledger/env.conf 配置 GIT_REPO}"
GIT_BRANCH="${GIT_BRANCH:-main}"
export GIT_SSH_COMMAND="ssh -F $BASE/ssh/config"

# 1. 拉取 GitHub 最新代码
if [ ! -d "$REPO_DIR/.git" ]; then
  echo "[1/6] 首次克隆私有仓库 ($GIT_BRANCH)..."
  git clone --branch "$GIT_BRANCH" --single-branch "$GIT_REPO" "$REPO_DIR"
else
  echo "[1/6] 从 GitHub 拉取最新提交 ($GIT_BRANCH)..."
  git -C "$REPO_DIR" fetch origin "$GIT_BRANCH"
  git -C "$REPO_DIR" reset --hard "origin/$GIT_BRANCH"
fi

COMMIT=$(git -C "$REPO_DIR" rev-parse HEAD)
SHORT_COMMIT=$(git -C "$REPO_DIR" rev-parse --short HEAD)
COMMIT_MSG=$(git -C "$REPO_DIR" log -1 --pretty=%s)
REL_NAME="$(date '+%Y%m%d_%H%M%S')_${SHORT_COMMIT}"
REL_DIR="$RELEASES_DIR/$REL_NAME"

echo "      目标提交: $SHORT_COMMIT | $COMMIT_MSG"

# 2. 导出到不可变发布目录（绝不覆盖运行中目录，不碰 /opt/ledger/data）
echo "[2/6] 构建发布目录 $REL_NAME ..."
mkdir -p "$REL_DIR"
git -C "$REPO_DIR" archive "$COMMIT" | tar -x -C "$REL_DIR"

"$NODE_BIN" -e '
const fs = require("fs");
fs.writeFileSync(process.argv[1], JSON.stringify({
  commit: process.argv[2],
  branch: process.argv[3],
  message: process.argv[4],
  release: process.argv[5],
  deployedAt: new Date().toISOString()
}, null, 2));
' "$REL_DIR/version.json" "$COMMIT" "$GIT_BRANCH" "$COMMIT_MSG" "$REL_NAME"

# 3. 语法预检
echo "[3/6] 语法预检 server.js ..."
"$NODE_BIN" --check "$REL_DIR/server.js"

# 同步最新运维脚本（若仓库 deploy/ 下存在）
for s in deploy.sh rollback.sh backup.sh; do
  if [ -f "$REL_DIR/deploy/$s" ]; then
    install -m 755 "$REL_DIR/deploy/$s" "$BASE/bin/$s"
  fi
done

# 4. 判断当前活跃端口并启动备用槽位
ACTIVE_PORT=""
if [ -f "$UPSTREAM_INC" ]; then
  ACTIVE_PORT=$(grep -oE '1377[78]' "$UPSTREAM_INC" | head -n1 || true)
fi
if [ "$ACTIVE_PORT" = "13777" ]; then
  NEXT_PORT="13778"
  OLD_PORT="13777"
else
  NEXT_PORT="13777"
  OLD_PORT="13778"
fi
echo "[4/6] 当前端口: ${ACTIVE_PORT:-无} -> 新版本启动到备用端口: $NEXT_PORT"

ln -sfn "$REL_DIR" "$BASE/slot-$NEXT_PORT"
systemctl restart "ledger-web@$NEXT_PORT"

# 5. 健康检查新实例
echo "[5/6] 对 127.0.0.1:$NEXT_PORT 执行健康检查..."
HEALTHY=0
for i in $(seq 1 20); do
  BODY=$(curl -fsS --max-time 2 "http://127.0.0.1:$NEXT_PORT/api/health" 2>/dev/null || true)
  LOGIN_CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 "http://127.0.0.1:$NEXT_PORT/login" 2>/dev/null || true)
  if echo "$BODY" | grep -q '"ok":true' && [ "$LOGIN_CODE" = "200" ]; then
    HEALTHY=1
    echo "      健康检查通过 (第 ${i} 次): $BODY"
    break
  fi
  sleep 0.5
done

if [ "$HEALTHY" != "1" ]; then
  echo "[错误] 新版本健康检查失败，中止更新！停止备用端口 $NEXT_PORT，线上端口 ${ACTIVE_PORT:-无} 保持不变。"
  systemctl stop "ledger-web@$NEXT_PORT" || true
  rm -rf "$REL_DIR"
  exit 1
fi

# 6. 切换前热备 SQLite -> Nginx 零停机热切流 -> 优雅停止旧端口
if [ -x "$BASE/bin/backup.sh" ] && [ -f "$BASE/data/ledger_local.db" ]; then
  echo "[6/6] 执行上线前数据库快照热备..."
  "$BASE/bin/backup.sh" "pre_${SHORT_COMMIT}" || echo "[警告] 预备份跳过"
fi

echo "      切换 Nginx upstream -> 127.0.0.1:$NEXT_PORT ..."
TMP_INC="$UPSTREAM_INC.tmp"
echo "server 127.0.0.1:$NEXT_PORT max_fails=3 fail_timeout=5s;" > "$TMP_INC"
mv -f "$TMP_INC" "$UPSTREAM_INC"
nginx -t
systemctl reload nginx
ln -sfn "$REL_DIR" "$BASE/current"
systemctl enable "ledger-web@$NEXT_PORT" >/dev/null 2>&1 || true

if [ -n "$ACTIVE_PORT" ] && [ "$OLD_PORT" != "$NEXT_PORT" ]; then
  sleep 3
  echo "      优雅停止旧端口实例 ledger-web@$OLD_PORT ..."
  systemctl stop "ledger-web@$OLD_PORT" || true
  systemctl disable "ledger-web@$OLD_PORT" >/dev/null 2>&1 || true
fi

# 清理过旧发布目录（保留最新 5 个，且不删任何 slot 正在指向的目录）
KEEP_CUR=$(readlink -f "$BASE/current" 2>/dev/null || true)
ls -1dt "$RELEASES_DIR"/* 2>/dev/null | tail -n +6 | while read -r d; do
  if [ "$d" != "$KEEP_CUR" ]; then
    rm -rf "$d"
  fi
done

echo "[$(date '+%F %T')] 更新完成！当前线上版本: $REL_NAME (端口 $NEXT_PORT)"
