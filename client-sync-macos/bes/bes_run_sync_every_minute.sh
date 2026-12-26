#!/bin/bash

# Cron starts in $HOME; run from this folder so ./sync-via-gdrive.sh resolves
cd "$(dirname "$0")" || exit 1

SYNC_DIR="$HOME/Documents/pp7/sync"
LOG_DIR="$SYNC_DIR/log"
# Songs waiting for the manual ProPresenter import (File → Import → File…, overwrite)
PENDING_DIR="$SYNC_DIR/pending"
STATE_DIR="$SYNC_DIR/state"
LIBRARY="Cantece (nu modifica manual)"

mkdir -p "$LOG_DIR" || exit 1
mkdir -p "$PENDING_DIR" || exit 1
mkdir -p "$STATE_DIR" || exit 1

# Generate a log file name based on the current year and month
LOG_FILE_NAME=$(date +"%Y-%m")-sync-log.txt
LOG_FILE_PATH="$LOG_DIR/$LOG_FILE_NAME"

# Set PP7_WORKSPACE_DB to pin the workspace database when ProPresenter has several workspaces
if [ -n "$PP7_WORKSPACE_DB" ]; then
    WORKSPACE_ARGS=(--workspace-db "$PP7_WORKSPACE_DB")
else
    WORKSPACE_ARGS=(--workspaces-root "$HOME/Library/Application Support/RenewedVision/ProPresenter/Workspaces")
fi

exec ./sync-via-gdrive.sh \
    -s "$HOME/My Drive/PP7 Generated songs" \
    -o "$PENDING_DIR" \
    --state-dir "$STATE_DIR" \
    "${WORKSPACE_ARGS[@]}" \
    --library "$LIBRARY" \
    -l "$LOG_FILE_PATH"
