#!/usr/bin/env bash
# 蓝绿双端口零停机在线更新脚本（双线路拉取 GitHub / Gitee -> 预检 -> 备用端口启新 -> 热切流 -> 停旧端口）
set -euo pipefail

BASE="${LEDGER_BASE:-/opt/ledger}"
ENV_FILE="$BASE/env.conf"
LOG_FILE="$BASE/logs/deploy.log"
LOCK_FILE="$BASE/deploy.lock"
NODE_BIN="$BASE/runtime/node22/bin/node"
UPSTREAM_INC="$BASE/nginx-upstream.inc"
REPO_DIR="$BASE/repo"
RELEASES_DIR="$BASE/releases"

# 双线路：远端名按优先级排列。origin = GitHub（代码主仓库），gitee = Gitee（只读镜像，由 GitHub Actions 自动同步）。
# 拉取时逐个尝试，取“能连通且提交最新”的一路（镜像同步有延迟时以提交更新的那路为准）；两路提交相同取排在前面的。
# 未配置的远端自动跳过；env.conf 里配置了 GITEE_REPO 时会自动登记 gitee 远端。
REMOTE_ORDER="${GIT_REMOTE_ORDER:-origin gitee}"
FETCH_TIMEOUT="${GIT_FETCH_TIMEOUT:-30}"

# --fetch-only：只执行“拉取 + 选路”并打印结果（用于验证线路），不写更新日志、不改动线上。
#   bash /opt/ledger/bin/deploy.sh --fetch-only
FETCH_ONLY=0
if [ "${1:-}" = "--fetch-only" ]; then FETCH_ONLY=1; fi

remote_label() { case "$1" in origin) echo "GitHub";; gitee) echo "Gitee";; *) echo "$1";; esac; }

mkdir -p "$BASE/logs" "$RELEASES_DIR" "$BASE/backups"

# 并发锁（非阻塞，防止重复点击）
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  MSG="[$(date '+%F %T')] 已有更新任务正在运行，跳过"
  if [ "$FETCH_ONLY" = "1" ]; then echo "$MSG"; else echo "$MSG" | tee -a "$LOG_FILE"; fi
  exit 0
fi
trap 'rm -f "$LOCK_FILE"' EXIT

if [ "$FETCH_ONLY" = "1" ]; then
  echo "[$(date '+%F %T')] 检查更新线路（仅拉取，不更新）"
else
  exec >>"$LOG_FILE" 2>&1
  echo ""
  echo "============================================================"
  echo "[$(date '+%F %T')] 开始执行在线更新（蓝绿零停机 · 双线路）"
fi

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi
GIT_BRANCH="${GIT_BRANCH:-main}"
export GIT_SSH_COMMAND="ssh -F $BASE/ssh/config -o BatchMode=yes -o ConnectTimeout=15"
export GIT_TERMINAL_PROMPT=0

# 登记备用线路远端（env.conf 配置 GITEE_REPO；仓库里还没有这个远端时补上）
if [ -d "$REPO_DIR/.git" ] && [ -n "${GITEE_REPO:-}" ] && ! git -C "$REPO_DIR" remote get-url gitee >/dev/null 2>&1; then
  git -C "$REPO_DIR" remote add gitee "$GITEE_REPO" || echo "[警告] 登记 gitee 远端失败，本次仅使用主仓库"
fi

# 1. 拉取最新代码（双线路）
echo "[1/6] 拉取最新提交（线路：$REMOTE_ORDER，自动选择可用且最新的一路）..."
if [ ! -d "$REPO_DIR/.git" ]; then
  : "${GIT_REPO:?请在 $BASE/env.conf 配置 GIT_REPO}"
  echo "      首次克隆主仓库 ($GIT_BRANCH)..."
  git clone --branch "$GIT_BRANCH" --single-branch "$GIT_REPO" "$REPO_DIR"
  if [ -n "${GITEE_REPO:-}" ]; then git -C "$REPO_DIR" remote add gitee "$GITEE_REPO" || true; fi
fi

BEST_REMOTE=""; BEST_COMMIT=""; BEST_TS=0
for r in $REMOTE_ORDER; do
  if ! git -C "$REPO_DIR" remote get-url "$r" >/dev/null 2>&1; then
    echo "      [线路] $(remote_label "$r")：未配置，跳过"
    continue
  fi
  if ! timeout "$FETCH_TIMEOUT" git -C "$REPO_DIR" fetch --quiet "$r" "$GIT_BRANCH" 2>/dev/null; then
    echo "      [线路] $(remote_label "$r")：拉取失败（无法连接），跳过"
    continue
  fi
  c=$(git -C "$REPO_DIR" rev-parse --verify --quiet "refs/remotes/$r/$GIT_BRANCH" 2>/dev/null) || c=""
  if [ -z "$c" ]; then
    echo "      [线路] $(remote_label "$r")：拉取失败（未取到 $GIT_BRANCH 分支），跳过"
    continue
  fi
  ts=$(git -C "$REPO_DIR" log -1 --format=%ct "$c" 2>/dev/null || echo 0)
  echo "      [线路] $(remote_label "$r")：可用，最新提交 ${c:0:7}"
  # 提交时间更新的一路优先；时间相同保留先遇到的一路（即优先级更高的）
  if [ -z "$BEST_REMOTE" ] || [ "${ts:-0}" -gt "$BEST_TS" ]; then
    BEST_REMOTE="$r"; BEST_COMMIT="$c"; BEST_TS="${ts:-0}"
  fi
done

if [ -z "$BEST_REMOTE" ]; then
  echo "[错误] 所有更新线路均拉取失败（$(for r in $REMOTE_ORDER; do printf '%s ' "$(remote_label "$r")"; done)），更新未执行，线上版本保持不变。请稍后重试或检查服务器网络。"
  exit 1
fi
echo "      使用线路: $BEST_REMOTE ($(remote_label "$BEST_REMOTE"))"

if [ "$FETCH_ONLY" = "1" ]; then
  echo "结果：可用线路 = $(remote_label "$BEST_REMOTE")，最新提交 ${BEST_COMMIT:0:7}"
  exit 0
fi

git -C "$REPO_DIR" reset --hard "$BEST_COMMIT"

COMMIT=$(git -C "$REPO_DIR" rev-parse HEAD)
SHORT_COMMIT=$(git -C "$REPO_DIR" rev-parse --short HEAD)
COMMIT_MSG=$(git -C "$REPO_DIR" log -1 --pretty=%s)
# 日志里的版本说明 = PR 标题：合并提交的标题是「Merge pull request #N from …」，看不出改了什么；
# GitHub 把 PR 标题写在合并提交的正文第一行。（version.json 里照旧存提交标题，页面显示时由服务端读成 PR 标题）
LOG_MSG="$COMMIT_MSG"
case "$COMMIT_MSG" in
  "Merge pull request #"*)
    PR_TITLE=$(git -C "$REPO_DIR" log -1 --pretty=%b | grep -m1 -v '^[[:space:]]*$' || true)
    if [ -n "$PR_TITLE" ]; then LOG_MSG="$PR_TITLE"; fi
    ;;
esac
REL_NAME="$(date '+%Y%m%d_%H%M%S')_${SHORT_COMMIT}"
REL_DIR="$RELEASES_DIR/$REL_NAME"

echo "      目标提交: $SHORT_COMMIT | $LOG_MSG"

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
