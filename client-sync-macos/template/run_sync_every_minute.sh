#!/bin/bash

# Cron starts in $HOME; run from this folder so ./sync-via-gdrive.sh resolves
cd "$(dirname "$0")" || exit 1

SYNC_DIR="$HOME/Documents/pp7/sync"
LOG_DIR="$SYNC_DIR/log"
# Songs waiting for the manual ProPresenter import; never a ProPresenter library folder
PENDING_DIR="$SYNC_DIR/pending"
STATE_DIR="$SYNC_DIR/state"

mkdir -p "$LOG_DIR" || exit 1
mkdir -p "$PENDING_DIR" || exit 1
mkdir -p "$STATE_DIR" || exit 1

# Generate a log file name based on the current year and month
LOG_FILE_NAME=$(date +"%Y-%m")-sync-log.txt
LOG_FILE_PATH="$LOG_DIR/$LOG_FILE_NAME"

exec ./sync-via-gdrive.sh \
    -s /path/to/source \
    -o "$PENDING_DIR" \
    --state-dir "$STATE_DIR" \
    --workspaces-root "$HOME/Library/Application Support/RenewedVision/ProPresenter/Workspaces" \
    --library "/name/of/library" \
    -l "$LOG_FILE_PATH"
