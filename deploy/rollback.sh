#!/usr/bin/env bash
# 蓝绿双端口零停机一键回滚脚本
set -euo pipefail

BASE="/opt/ledger"
LOG_FILE="$BASE/logs/deploy.log"
LOCK_FILE="$BASE/deploy.lock"
UPSTREAM_INC="$BASE/nginx-upstream.inc"
RELEASES_DIR="$BASE/releases"

mkdir -p "$BASE/logs"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date '+%F %T')] 已有更新/回滚任务运行中，跳过" | tee -a "$LOG_FILE"
  exit 0
fi
trap 'rm -f "$LOCK_FILE"' EXIT

exec >>"$LOG_FILE" 2>&1
echo ""
echo "============================================================"
echo "[$(date '+%F %T')] 开始执行蓝绿零停机回滚"

CUR_REAL=$(readlink -f "$BASE/current" 2>/dev/null || true)
TARGET_NAME="${1:-}"
if [ -n "$TARGET_NAME" ]; then
  TARGET_DIR="$RELEASES_DIR/$TARGET_NAME"
else
  TARGET_DIR=$(ls -1dt "$RELEASES_DIR"/* 2>/dev/null | grep -Fxv "$CUR_REAL" | head -n1 || true)
fi

if [ -z "$TARGET_DIR" ] || [ ! -d "$TARGET_DIR" ]; then
  echo "[错误] 未找到可回滚的历史版本目录"
  exit 1
fi

echo "      目标回滚版本: $(basename "$TARGET_DIR")"

ACTIVE_PORT=$(grep -oE '1377[78]' "$UPSTREAM_INC" 2>/dev/null | head -n1 || true)
if [ "$ACTIVE_PORT" = "13777" ]; then
  NEXT_PORT="13778"; OLD_PORT="13777"
else
  NEXT_PORT="13777"; OLD_PORT="13778"
fi

ln -sfn "$TARGET_DIR" "$BASE/slot-$NEXT_PORT"
systemctl restart "ledger-web@$NEXT_PORT"

HEALTHY=0
for i in $(seq 1 20); do
  BODY=$(curl -fsS --max-time 2 "http://127.0.0.1:$NEXT_PORT/api/health" 2>/dev/null || true)
  if echo "$BODY" | grep -q '"ok":true'; then
    HEALTHY=1
    echo "      回滚实例健康检查通过: $BODY"
    break
  fi
  sleep 0.5
done

if [ "$HEALTHY" != "1" ]; then
  echo "[错误] 回滚目标实例启动失败，保持原端口 $ACTIVE_PORT 运行！"
  systemctl stop "ledger-web@$NEXT_PORT" || true
  exit 1
fi

echo "server 127.0.0.1:$NEXT_PORT max_fails=3 fail_timeout=5s;" > "$UPSTREAM_INC.tmp"
mv -f "$UPSTREAM_INC.tmp" "$UPSTREAM_INC"
nginx -t
systemctl reload nginx
ln -sfn "$TARGET_DIR" "$BASE/current"
systemctl enable "ledger-web@$NEXT_PORT" >/dev/null 2>&1 || true

if [ -n "$ACTIVE_PORT" ] && [ "$OLD_PORT" != "$NEXT_PORT" ]; then
  sleep 3
  systemctl stop "ledger-web@$OLD_PORT" || true
  systemctl disable "ledger-web@$OLD_PORT" >/dev/null 2>&1 || true
fi

echo "[$(date '+%F %T')] 回滚完成！当前线上版本: $(basename "$TARGET_DIR") (端口 $NEXT_PORT)"
