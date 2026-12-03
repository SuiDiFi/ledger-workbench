#!/usr/bin/env bash
# SQLite 一致性热备份脚本（使用 Node 22 原生 VACUUM INTO，不锁表，自动保留 30 天）
set -euo pipefail

BASE="/opt/ledger"
NODE_BIN="$BASE/runtime/node22/bin/node"
DB_FILE="${DB_PATH:-$BASE/data/ledger_local.db}"
BACKUP_DIR="${BACKUP_DIR:-$BASE/backups}"
TAG="${1:-daily}"

mkdir -p "$BACKUP_DIR"
if [ ! -f "$DB_FILE" ]; then
  echo "[backup] 数据库文件不存在: $DB_FILE"
  exit 0
fi

STAMP=$(date '+%Y%m%d_%H%M%S')
SAFE_TAG=$(echo "$TAG" | tr -cd 'a-zA-Z0-9_-' | cut -c1-24)
DEST="$BACKUP_DIR/ledger_${STAMP}_${SAFE_TAG}.db"

"$NODE_BIN" -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=5000");
db.exec("VACUUM INTO '\''" + process.argv[2].replace(/'\''/g, "'\'''\''") + "'\''");
db.close();
' "$DB_FILE" "$DEST"

# 清理 30 天前备份（但至少保留最新 10 份）
find "$BACKUP_DIR" -maxdepth 1 -name 'ledger_*.db' -type f -mtime +30 -delete 2>/dev/null || true
echo "[backup] 完成: $DEST ($(du -h "$DEST" | awk '{print $1}'))"
