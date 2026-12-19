#!/bin/bash

# Stages the .pro files of every deployment folder in the synced Google Drive folder into a pending folder for a
# manual ProPresenter import, and clears them once the ProPresenter workspace shows the import. The work happens in
# the sibling sync-via-gdrive.py; this wrapper finds a working python3 (cron has a minimal PATH) and runs it.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Prints the -l/--log-file value, so a missing python3 is reported in the log too
find_log_file() {
    while [ $# -gt 0 ]; do
        case "$1" in
            -l|--log-file)
            echo "$2"
            return
            ;;
        esac
        shift
    done
}

# Python 3.6+ with sqlite3; the /usr/bin/python3 shim fails until the Command Line Tools are installed
is_usable_python() {
    [ -n "$1" ] && "$1" -c 'import sqlite3, sys; sys.exit(sys.version_info < (3, 6))' > /dev/null 2>&1
}

if [ -n "$PYTHON_BIN" ]; then
    CANDIDATES=("$PYTHON_BIN")
else
    CANDIDATES=("$(command -v python3)" /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3)
fi

SELECTED_PYTHON=
for CANDIDATE in "${CANDIDATES[@]}"; do
    if is_usable_python "$CANDIDATE"; then
        SELECTED_PYTHON="$CANDIDATE"
        break
    fi
done

if [ -z "$SELECTED_PYTHON" ]; then
    MESSAGE="Error: no working python3 with sqlite3 found; install the Xcode Command Line Tools or set PYTHON_BIN [$(date +"%Y%m%d-%H%M%S")]"
    echo "$MESSAGE" >&2
    LOG_FILE=$(find_log_file "$@")
    if [ -n "$LOG_FILE" ]; then
        echo "$MESSAGE" >> "$LOG_FILE"
    fi
    exit 1
fi

exec "$SELECTED_PYTHON" "$SCRIPT_DIR/sync-via-gdrive.py" "$@"
