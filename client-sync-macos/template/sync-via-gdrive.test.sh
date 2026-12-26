#!/bin/bash
#
# Runs sync-via-gdrive.sh (and its sync-via-gdrive.py engine) against throwaway folders and synthetic ProPresenter 22
# workspace databases, and exits non-zero when a check fails. Bash 3.2 compatible, so it runs under macOS /bin/bash.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SYNC_SCRIPT="$SCRIPT_DIR/sync-via-gdrive.sh"
BES_WRAPPER="$SCRIPT_DIR/../bes/bes_run_sync_every_minute.sh"
PYTHON="${PYTHON_BIN:-python3}"

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/sync-via-gdrive-test.XXXXXX") || exit 1
HOLDER_PID=
cleanup() {
    if [ -n "$HOLDER_PID" ]; then
        kill "$HOLDER_PID" 2> /dev/null
    fi
    chmod -R u+rwx "$WORK_DIR" 2> /dev/null
    rm -rf "$WORK_DIR"
}
trap cleanup EXIT

FAILURES=0
IS_ROOT=false
if [ "$(id -u)" -eq 0 ]; then
    IS_ROOT=true
fi

check() {
    local description="$1"
    shift

    if "$@"; then
        echo "ok   - $description"
    else
        echo "FAIL - $description"
        FAILURES=$((FAILURES + 1))
    fi
}

section() {
    echo "# $1"
}

# --- Helpers -----------------------------------------------------------------------------------------------------------

# Starts a fresh case: SOURCE, OUT (pending), STATE, LOG, DB under a new folder
new_case() {
    CASE_DIR="$WORK_DIR/$1"
    SOURCE="$CASE_DIR/source"
    OUT="$CASE_DIR/pending"
    STATE="$CASE_DIR/state"
    LOG="$CASE_DIR/sync-log.txt"
    DB="$CASE_DIR/workspace/DocumentStore/workspace-v1.sqlite3"
    mkdir -p "$SOURCE" "$OUT"
}

# Runs the sync for the current case; extra arguments are appended
sync_run() {
    "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" --state-dir "$STATE" -l "$LOG" "$@" > "$CASE_DIR/stdout.txt" 2> "$CASE_DIR/stderr.txt"
}

sync_with_db() {
    sync_run --workspace-db "$DB" --library "$LIBRARY" "$@"
}

# verify_only <db> <title> <content of the .pro file>
verify_only() {
    printf '%s' "$3" > "$CASE_DIR/check.pro"
    "$SYNC_SCRIPT" --verify-only --workspace-db "$1" --library "$LIBRARY" --song "$2" --pro-file "$CASE_DIR/check.pro" \
        > /dev/null 2>&1
    echo $?
}

# version <name>: the content of one converted version of a song. Like real files, each version has its own UUIDs and
# shares one macro UUID with every other song.
version() {
    "$PYTHON" -c '
import sys, uuid
ids = ["3FFD01B7-104F-499F-AAC9-A13135006D0E"]
ids += [str(uuid.uuid5(uuid.NAMESPACE_OID, "%s %d" % (sys.argv[1], index))).upper() for index in range(20)]
print(sys.argv[1], *ids)' "$1"
}

# deploy <deployment> <file name> <content> [song id]: writes a .pro file, and a manifest entry when an ID is given
deploy() {
    mkdir -p "$SOURCE/$1"
    printf '%s' "$3" > "$SOURCE/$1/$2"
    if [ -n "$4" ]; then
        add_manifest_entry "$1" "$2" "$4"
    fi
}

add_manifest_entry() {
    "$PYTHON" - "$SOURCE/$1/manifest.json" "$2" "$3" << 'EOF'
import json, os, re, sys
path, file_name, song_id = sys.argv[1:]
data = json.load(open(path)) if os.path.exists(path) else {'inventory': []}
data['inventory'].append({'id': song_id, 'fileName': re.sub(r'\.pro$', '.txt', file_name), 'contentHash': 'x'})
json.dump(data, open(path, 'w'))
EOF
}

count_files() {
    find "$1" -type f -name "${2:-*.pro}" | wc -l | tr -d ' '
}

count_log_lines() {
    grep -c -- "$1" "$LOG" 2> /dev/null || true
}

log_has() {
    grep -q -F -- "$1" "$LOG"
}

now_ms() {
    "$PYTHON" -c 'import time; print(int(time.time() * 1000))'
}

file_fingerprint() {
    "$PYTHON" -c 'import hashlib, os, sys; s = os.stat(sys.argv[1]); print(s.st_mtime_ns, hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$1"
}

# Creates a workspace database with the real ProPresenter 22 `workspace_streams` schema
db_create() {
    mkdir -p "$(dirname "$1")"
    "$PYTHON" - "$1" "${2:-delete}" << 'EOF'
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute('PRAGMA journal_mode = %s' % sys.argv[2])
connection.executescript('''
CREATE TABLE workspace_streams (
    document_id BLOB NOT NULL CHECK(length(document_id) = 16),
    scope INTEGER NOT NULL CHECK(scope IN (0, 1)),
    location_type INTEGER NOT NULL CHECK(location_type IN (0, 1)),
    kind TEXT NOT NULL,
    core_path TEXT,
    availability INTEGER NOT NULL CHECK(availability IN (0, 1)),
    snapshot BLOB,
    version_vector BLOB,
    sha256 BLOB CHECK(sha256 IS NULL OR length(sha256) = 32),
    byte_count INTEGER NOT NULL CHECK(byte_count >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    last_shared_version_vector BLOB,
    last_shared_version_vector_absence_reason INTEGER,
    core_path_key TEXT,
    PRIMARY KEY(document_id, scope)
);
CREATE UNIQUE INDEX workspace_collection_location ON workspace_streams(kind, core_path_key) WHERE location_type = 1;
CREATE TABLE presentation_search (path TEXT);
''')
connection.commit()
EOF
}

# db_put <db> <core path> <updated_at_ms> [content]: inserts or replaces a presentation row like ProPresenter does
db_put() {
    "$PYTHON" - "$@" << 'EOF'
import hashlib, sqlite3, sys, unicodedata, uuid
db, core_path, updated_at_ms = sys.argv[1:4]
content = (sys.argv[4] if len(sys.argv) > 4 else core_path + updated_at_ms).encode('utf-8')
key = unicodedata.normalize('NFC', core_path).lower()
connection = sqlite3.connect(db)
connection.execute("DELETE FROM workspace_streams WHERE kind = 'Presentation' AND core_path_key = ?", (key,))
connection.execute(
    "INSERT INTO workspace_streams (document_id, scope, location_type, kind, core_path, availability, snapshot, "
    "version_vector, sha256, byte_count, updated_at_ms, core_path_key) VALUES (?, 0, 1, 'Presentation', ?, 0, ?, ?, "
    "?, ?, ?, ?)",
    (uuid.uuid4().bytes, core_path, content, b'vv', hashlib.sha256(content).digest(), len(content),
     int(updated_at_ms), key))
connection.commit()
EOF
}

# wait_for_file <file> <pid>: waits up to 10 seconds for a background helper; fails fast when it died
wait_for_file() {
    local attempts=0
    while [ ! -e "$1" ]; do
        if ! kill -0 "$2" 2> /dev/null || [ "$attempts" -ge 100 ]; then
            echo "FAIL - background helper did not create $1"
            FAILURES=$((FAILURES + 1))
            return 1
        fi
        sleep 0.1
        attempts=$((attempts + 1))
    done
}

state_has_key() {
    "$PYTHON" -c 'import json, sys; sys.exit(sys.argv[2] not in json.load(open(sys.argv[1]))["songs"])' \
        "$STATE/state.json" "$1"
}

state_field_by_key() {
    "$PYTHON" -c 'import json, sys; print(json.load(open(sys.argv[1]))["songs"][sys.argv[2]][sys.argv[3]])' \
        "$STATE/state.json" "$1" "$2"
}

state_field() {
    "$PYTHON" - "$STATE/state.json" "$1" "$2" << 'EOF'
import json, sys
songs = json.load(open(sys.argv[1]))['songs'].values()
print([song for song in songs if song['file_name'] == sys.argv[2]][0][sys.argv[3]])
EOF
}

LIBRARY="Cantece (nu modifica manual)"
D1="2024-04-09-17:18:05"
D2="2024-04-09-17:19:05"
D3="2024-04-10-08:02:11"

# --- 1. CLI validation -------------------------------------------------------------------------------------------------

section "CLI validation"
new_case cli

prints_usage_for_help() {
    "$SYNC_SCRIPT" --help | grep -q "Usage:"
}
check "prints the usage for --help and exits successfully" prints_usage_for_help

exit_code_of() {
    "$@" > /dev/null 2>&1
    echo $?
}
check "fails when a required argument is missing" \
    test "$(exit_code_of "$SYNC_SCRIPT" -s "$SOURCE")" -eq 1
check "fails when the last flag has no value" \
    test "$(exit_code_of "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l)" -eq 1
check "fails on an unknown option" \
    test "$(exit_code_of "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l "$LOG" --bogus)" -eq 1

missing_source_fails() {
    ! "$SYNC_SCRIPT" -s "$CASE_DIR/nope" -o "$OUT" -l "$LOG" 2> "$CASE_DIR/stderr.txt" &&
        grep -q "Error: source directory" "$CASE_DIR/stderr.txt" && log_has "Error: source directory"
}
check "fails and logs when the source folder is missing" missing_source_fails

missing_out_fails() {
    ! "$SYNC_SCRIPT" -s "$SOURCE" -o "$CASE_DIR/nope" -l "$LOG" 2> /dev/null && log_has "Error: out directory does not exist"
}
check "fails and logs when the out folder is missing" missing_out_fails

if [ "$IS_ROOT" = false ]; then
    unwritable_out_fails() {
        mkdir -p "$CASE_DIR/readonly-out"
        chmod 555 "$CASE_DIR/readonly-out"
        ! "$SYNC_SCRIPT" -s "$SOURCE" -o "$CASE_DIR/readonly-out" -l "$LOG" 2> /dev/null &&
            log_has "Error: out directory is not writable"
    }
    check "fails and logs when the out folder is not writable" unwritable_out_fails
fi

state_inside_out_fails() {
    ! "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" --state-dir "$OUT/state" -l "$LOG" 2> /dev/null &&
        log_has "out directory and state directory must not overlap"
}
check "refuses a state folder inside the out folder" state_inside_out_fails

# overlap_fails <description> <source> <out> <state>: the run fails and writes nothing into the folders
overlap_fails() {
    mkdir -p "$1" "$2"
    printf 'drive' > "$1/keep.pro"
    local log="$CASE_DIR/overlap.log"
    : > "$log"
    ! "$SYNC_SCRIPT" -s "$1" -o "$2" --state-dir "$3" -l "$log" 2> /dev/null &&
        grep -q "must not overlap" "$log" && test ! -e "$3" && test "$(cat "$1/keep.pro")" = "drive"
}
check "refuses an out folder inside the source folder" \
    overlap_fails "$CASE_DIR/o1/source" "$CASE_DIR/o1/source/pending" "$CASE_DIR/o1/state"
check "refuses a source folder inside the out folder" \
    overlap_fails "$CASE_DIR/o2/pending/source" "$CASE_DIR/o2/pending" "$CASE_DIR/o2/state"
check "refuses a state folder inside the source folder" \
    overlap_fails "$CASE_DIR/o3/source" "$CASE_DIR/o3/pending" "$CASE_DIR/o3/source/state"

mkdir -p "$CASE_DIR/o4/source/pending"
ln -s "$CASE_DIR/o4/source" "$CASE_DIR/o4/alias"
check "refuses an out folder reached through a symlink to the source folder" \
    overlap_fails "$CASE_DIR/o4/source" "$CASE_DIR/o4/alias/pending" "$CASE_DIR/o4/state"

mkdir -p "$CASE_DIR/o8/source/sub" "$CASE_DIR/o8/work"
ln -s "$CASE_DIR/o8/source/sub" "$CASE_DIR/o8/work/link"
check "resolves symlinks before .. when checking overlap" \
    overlap_fails "$CASE_DIR/o8/source" "$CASE_DIR/o8/work/link/.." "$CASE_DIR/o8/state"

ack_overlap_fails() {
    mkdir -p "$CASE_DIR/o5/pending/source"
    ! "$SYNC_SCRIPT" -s "$CASE_DIR/o5/pending/source" -o "$CASE_DIR/o5/pending" --state-dir "$CASE_DIR/o5/state" \
        -l "$CASE_DIR/o5.log" --ack Song 2> /dev/null &&
        grep -q "source directory and out directory must not overlap" "$CASE_DIR/o5.log"
}
check "refuses overlapping folders with --ack too" ack_overlap_fails

# Case-variant aliases exist only on a case-insensitive disk, such as the default APFS volume of a Mac
touch "$CASE_DIR/case-probe"
if [ -e "$CASE_DIR/CASE-PROBE" ]; then
    check "refuses an out folder inside the source folder written in another case" \
        overlap_fails "$CASE_DIR/o6/source" "$CASE_DIR/o6/SOURCE/pending" "$CASE_DIR/o6/state"
    check "refuses a new state folder inside the source folder written in another case" \
        overlap_fails "$CASE_DIR/o7/source" "$CASE_DIR/o7/pending" "$CASE_DIR/o7/Source/state"
fi

broken_python_fails() {
    local before=$(file_fingerprint "$LOG")
    PYTHON_BIN="$CASE_DIR/no-python3" "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l "$LOG" 2> "$CASE_DIR/stderr.txt"
    [ $? -eq 1 ] && grep -q "Error: no working python3" "$CASE_DIR/stderr.txt" &&
        test "$(file_fingerprint "$LOG")" = "$before"
}
check "reports missing python3 only to stderr" broken_python_fails

unsafe_log_fails() {
    local before=$(file_fingerprint "$1")
    sync_with_db -l "$1"
    [ $? -eq 1 ] && grep -q -- '--log-file' "$CASE_DIR/stderr.txt" && test "$(file_fingerprint "$1")" = "$before"
}
db_create "$DB"
mkdir -p "$STATE"
touch "$SOURCE/drive" "$OUT/song" "$STATE/file"
ln -s "$SOURCE/drive" "$CASE_DIR/log-link"
check "never appends a log to Drive" unsafe_log_fails "$SOURCE/drive"
check "never appends a log through a symlink to Drive" unsafe_log_fails "$CASE_DIR/log-link"
check "never appends a log to pending" unsafe_log_fails "$OUT/song"
check "never appends a log to state" unsafe_log_fails "$STATE/file"
check "never appends a log to the workspace database" unsafe_log_fails "$DB"

printf '#!/bin/bash\nexit 1\n' > "$CASE_DIR/shim-python3"
chmod +x "$CASE_DIR/shim-python3"
check "rejects a python3 shim that cannot run Python" \
    test "$(PYTHON_BIN="$CASE_DIR/shim-python3" exit_code_of "$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l "$LOG")" -eq 1

# --- 2. Staging and ordering -------------------------------------------------------------------------------------------

section "Staging and ordering"
new_case staging

# The newer folder is created first, so the check only passes when folders are ordered by name
deploy "$D2" "Shared song.pro" "newer"
deploy "$D1" "Shared song.pro" "older"
deploy "$D2" "Newer only.pro" "n"
deploy "$D1" "Older only.pro" "o"
echo "{}" > "$SOURCE/$D2/manifest.json"

"$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l "$LOG" > /dev/null
DEFAULT_STATE="$CASE_DIR/pending-state"

check "stages every song into the pending folder" test "$(count_files "$OUT")" -eq 3
check "keeps the newest deployment's version of a song" test "$(cat "$OUT/Shared song.pro")" = "newer"
check "leaves every .pro file in Google Drive" test "$(count_files "$SOURCE")" -eq 4
check "leaves manifest.json in its deployment folder" test -f "$SOURCE/$D2/manifest.json"
check "keeps a recoverable archive copy" test "$(cat "$DEFAULT_STATE/staged/$D2/"*/'Shared song.pro')" = "newer"
check "puts the default state folder next to the pending folder" test -f "$DEFAULT_STATE/state.json"
check "keeps only .pro files in the pending folder" test "$(find "$OUT" -mindepth 1 | wc -l | tr -d ' ')" -eq 3
check "writes the run to the log file" test "$(count_log_lines "Script started")" -eq 1
check "stages only the newest revision of each song" test "$(count_log_lines "^Staged ")" -eq 3
check "never stages the older revision" test "$(count_files "$DEFAULT_STATE/staged/$D1" 'Shared song.pro')" -eq 0

STATE_BEFORE=$(file_fingerprint "$DEFAULT_STATE/state.json")
"$SYNC_SCRIPT" -s "$SOURCE" -o "$OUT" -l "$LOG" > /dev/null

check "does not rewrite the state file when nothing changed" test "$(file_fingerprint "$DEFAULT_STATE/state.json")" = "$STATE_BEFORE"
check "appends a second run instead of overwriting the log" test "$(count_log_lines "Script started")" -eq 2
check "logs a finish line for every run" test "$(count_log_lines "Script finished")" -eq 2
check "logs when nothing changed" test "$(count_log_lines "No new or updated .pro files to stage")" -eq 1
check "does not stage unchanged songs again" test "$(count_log_lines "^Staged ")" -eq 3

new_case empty-source
sync_run
check "logs when the source has no .pro files" test "$(count_log_lines "No .pro files found")" -eq 1

new_case same-deployment-update
deploy "$D1" "Song.pro" "first"
sync_run
sleep 1
deploy "$D1" "Song.pro" "second, rewritten by Google Drive"
sync_run
check "stages a song rewritten in the same deployment folder" test "$(cat "$OUT/Song.pro")" = "second, rewritten by Google Drive"

new_case preserved-mtime
deploy "$D1" "Song.pro" "first"
sync_run
printf 'other' > "$CASE_DIR/replacement"
touch -r "$SOURCE/$D1/Song.pro" "$CASE_DIR/replacement"
mv "$CASE_DIR/replacement" "$SOURCE/$D1/Song.pro"
sync_run
check "detects replacement with the same size and mtime" test "$(cat "$OUT/Song.pro")" = "other"

new_case failed-rewrite
deploy "$D1" "Song.pro" "original"
sync_run
rm "$OUT/Song.pro"
mkdir "$OUT/Song.pro"
deploy "$D1" "Song.pro" "unpublished"
check "fails to publish the same-deployment rewrite" test "$(exit_code_of sync_run)" -eq 1
rmdir "$OUT/Song.pro"
rm "$SOURCE/$D1/Song.pro"
sync_run
check "restores the original archive after a failed rewrite" test "$(cat "$OUT/Song.pro")" = "original"

new_case long-name
LONG_NAME=$(printf '%0250d.pro' 1)
deploy "$D1" "$LONG_NAME" "content"
sync_run
check "stages a song close to the file name length limit" test -f "$OUT/$LONG_NAME"

new_case deletion-only
deploy "$D1" "Song.pro" "content" "X"
deploy "$D1" "Unlisted.pro" "other"
sync_run
mkdir "$SOURCE/$D2"
printf '{"inventory":[]}' > "$SOURCE/$D2/manifest.json"
sync_run
check "retires a song missing from a deletion-only deployment" test "$(state_field_by_key id:X status)" = retired
check "clears deleted pending songs with and without IDs" test "$(count_files "$OUT")" -eq 0
printf '{' > "$SOURCE/$D2/manifest.json"
deploy "$D1" "Late.pro" "also deleted" "Y"
sync_run
check "keeps the last valid empty inventory when Drive returns partial JSON" test "$(count_files "$OUT")" -eq 0
printf '{"inventory":[]}' > "$SOURCE/$D2/manifest.json"
mkdir "$CASE_DIR/fresh"
check "syncs a fresh Mac after a deletion" sync_run -o "$CASE_DIR/fresh" --state-dir "$CASE_DIR/fresh-state"
check "never resurrects deleted songs on a fresh Mac" test "$(count_files "$CASE_DIR/fresh")" -eq 0
rm -rf "$SOURCE/$D2"
sync_run -o "$CASE_DIR/fresh" --state-dir "$CASE_DIR/fresh-state"
check "keeps deletions when the latest folder disappears" test "$(count_files "$CASE_DIR/fresh")" -eq 0

new_case compact-manifests
deploy "$D1" "Song1.pro" "one"
deploy "$D2" "Song2.pro" "two"
"$PYTHON" - "$SOURCE/$D1" "$SOURCE/$D2" << 'EOF'
import json, sys
inventory = [{'id': str(i), 'fileName': 'Song%d.txt' % i} for i in range(50)]
for folder in sys.argv[1:]:
    json.dump({'inventory': inventory}, open(folder + '/manifest.json', 'w'))
EOF
sync_run
check "caches only deployed titles and one full inventory" "$PYTHON" - "$STATE/state.json" "$D1" "$D2" << 'EOF'
import json, sys
state = json.load(open(sys.argv[1]))
assert state['manifest_cache'] == {sys.argv[2]: {'song1': '1'}, sys.argv[3]: {'song2': '2'}}
assert state['latest_manifest']['deployment'] == sys.argv[3]
assert len(state['latest_manifest']['ids']) == len(state['latest_manifest']['stems']) == 50
EOF
rm -rf "$SOURCE/$D2"
sync_run
check "prunes missing folders from the title cache" "$PYTHON" -c \
    'import json, sys; assert list(json.load(open(sys.argv[1]))["manifest_cache"]) == [sys.argv[2]]' "$STATE/state.json" "$D1"

new_case cached-manifest
deploy "$D1" "Song.pro" "old" "X"
sync_run
printf '{' > "$SOURCE/$D1/manifest.json"
deploy "$D1" "Song.pro" "rewritten"
sync_run
check "reuses the cached song ID during a manifest read failure" test "$(cat "$OUT/Song.pro")" = "rewritten"
mkdir "$SOURCE/$D2"
printf '{"inventory":[{}]}' > "$SOURCE/$D2/manifest.json"
sync_run
check "does not treat a malformed inventory as a deletion" test -f "$OUT/Song.pro"

# --- 3. Robustness and safety ------------------------------------------------------------------------------------------

section "Robustness and safety"
new_case invalid-folder
deploy "$D1" "Song.pro" "real"
deploy "backup" "Song.pro" "backup"
deploy "zzz-not-a-date" "Song.pro" "zzz"
sync_run
check "ignores folders that are not deployment folders" test "$(cat "$OUT/Song.pro")" = "real"
check "warns about ignored folders" log_has "ignoring folder \"backup\""

new_case unpadded-folder
deploy "2024-10-01-00:00:00" "Song.pro" "october"
deploy "2024-9-01-00:00:00" "Song.pro" "september, unpadded"
sync_run
check "ignores deployment folders without zero-padded dates" test "$(cat "$OUT/Song.pro")" = "october"
check "warns about the unpadded folder" log_has "ignoring folder \"2024-9-01-00:00:00\""

new_case empty-file
deploy "$D1" "Song.pro" ""
sync_run
check "skips an empty .pro file" test ! -e "$OUT/Song.pro"
check "warns about the empty .pro file" log_has "skipping empty Song.pro"
printf 'filled' > "$SOURCE/$D1/Song.pro"
sync_run
check "stages the file once Google Drive has filled it" test "$(cat "$OUT/Song.pro")" = "filled"

new_case late-arrival
deploy "$D2" "Song.pro" "newer"
sync_run
deploy "$D1" "Song.pro" "older, arrived late"
sync_run
check "skips an older deployment that arrives late" test "$(cat "$OUT/Song.pro")" = "newer"
check "warns about the late deployment" log_has "skipping Song.pro from $D1"

new_case late-arrival-rename
deploy "$D2" "New name.pro" "newer" "SONG-ID"
sync_run
deploy "$D1" "Old name.pro" "older, arrived late" "SONG-ID"
sync_run
check "skips a late older revision of a renamed song" test ! -e "$OUT/Old name.pro"
check "keeps the renamed song pending" test "$(cat "$OUT/New name.pro")" = "newer"

new_case late-arrival-other-song
deploy "$D2" "Song.pro" "song B" "B"
sync_run
deploy "$D1" "Song.pro" "song A" "A"
sync_run
check "never lets an older deployment of another song replace a pending file" test "$(cat "$OUT/Song.pro")" = "song B"
check "warns about the older song with the same title" log_has "skipping Song.pro from $D1"
check "does not record the older song" test "$(state_has_key id:A; echo $?)" -eq 1
rm -rf "$SOURCE/$D2"
sync_run
check "keeps the newer song pending after its deployment folder left Google Drive" test "$(cat "$OUT/Song.pro")" = "song B"

new_case newer-other-song
deploy "$D1" "Song.pro" "song A" "A"
sync_run
deploy "$D2" "Song.pro" "song B" "B"
sync_run
check "stages a newer song that took over a title" test "$(cat "$OUT/Song.pro")" = "song B"
check "retires the older owner of the title" test "$(state_field_by_key id:A status)" = "retired"
rm "$OUT/Song.pro"
sync_run
check "restores only the new owner's file" test "$(cat "$OUT/Song.pro")" = "song B"

new_case late-manifest
deploy "$D2" "New.pro" "new name" "X"
add_manifest_entry "$D2" "Old.pro" "Y"
sync_run
deploy "$D1" "Old.pro" "old name"
sync_run
check "stages a song without a manifest by its name" test -e "$OUT/Old.pro"
deploy "$D1" "Old.pro" "old name" "X"
sync_run
check "retires the name record once a manifest maps it to a known song" test "$(state_has_key name:old; echo $?)" -eq 1
check "removes the stale pending file" test ! -e "$OUT/Old.pro"
check "keeps the newer pending file" test "$(cat "$OUT/New.pro")" = "new name"
sync_run
check "never restores the retired pending file" test ! -e "$OUT/Old.pro"

new_case late-manifest-with-newer-deployment
deploy "$D1" "Old.pro" "old name"
sync_run
deploy "$D1" "Old.pro" "old name" "X"
deploy "$D2" "New.pro" "new name" "X"
sync_run
check "retires the name record when its manifest and a newer revision arrive together" \
    test "$(state_has_key name:old; echo $?)" -eq 1
check "removes the stale pending file in the same run" test ! -e "$OUT/Old.pro"
check "stages the newer revision" test "$(cat "$OUT/New.pro")" = "new name"

new_case unrelated-unmanifested-song
deploy "$D1" "Old.pro" "song X, old name" "X"
deploy "$D2" "Old.pro" "another song without a manifest"
deploy "$D3" "New.pro" "song X, new name" "X"
add_manifest_entry "$D3" "Old.pro" "Y"
sync_run
rm -rf "$SOURCE/$D2"
sync_run
check "keeps another song's record when an older manifest names the same title" \
    test "$(state_has_key name:old; echo $?)" -eq 0
check "keeps another song's pending file" test "$(cat "$OUT/Old.pro")" = "another song without a manifest"

new_case manifest-after-file
deploy "$D1" "Song.pro" "song A" "A"
sync_run
deploy "$D2" "Song.pro" "song B, manifest late"
sync_run
deploy "$D2" "Song.pro" "song B, manifest late" "B"
sync_run
check "gives a file staged before its manifest to the manifest's song" \
    test "$(state_field_by_key id:B deployment)" = "$D2"
check "keeps the earlier song's history" test "$(state_field_by_key id:A deployment)" = "$D1"
check "acknowledges the song by the ID from the late manifest" \
    test "$(exit_code_of "$SYNC_SCRIPT" -o "$OUT" --state-dir "$STATE" -l "$LOG" --ack B)" -eq 0
check "clears the acknowledged song" test ! -e "$OUT/Song.pro"

new_case failed-takeover
deploy "$D1" "Song.pro" "song A" "A"
sync_run
rm "$OUT/Song.pro"
mkdir "$OUT/Song.pro"
deploy "$D2" "Song.pro" "song B" "B"
sync_run
check "fails when the new owner of a title cannot be published" test "$(count_log_lines "Error: staging stopped")" -eq 1
check "keeps the old owner staged when the takeover failed" test "$(state_field_by_key id:A status)" = "staged"
check "does not record the unpublished song" test "$(state_has_key id:B; echo $?)" -eq 1
rmdir "$OUT/Song.pro"
sync_run
check "takes over the title on retry" test "$(cat "$OUT/Song.pro")" = "song B"

new_case duplicate-owners
deploy "$D1" "Song.pro" "song A" "A"
sync_run
deploy "$D2" "Song.pro" "song B" "B"
mkdir -p "$STATE/staged/$D2"
cp "$SOURCE/$D2/Song.pro" "$STATE/staged/$D2/Song.pro"
# A state written by an older engine: two active songs own one title, and pending/ holds the older one
"$PYTHON" -c '
import hashlib, json, os, sys
path, source, deployment = sys.argv[1:]
data = json.load(open(path))
stat = os.stat(source)
sha256 = hashlib.sha256(open(source, "rb").read()).hexdigest()
data["songs"]["id:B"] = dict(data["songs"]["id:A"], song_key="id:B", song_id="B", deployment=deployment,
                             sha256=sha256, source_size=stat.st_size, source_mtime_ns=stat.st_mtime_ns)
data["songs"]["id:B"].pop("archive_relpath", None)
data["scan_cache"]["%s/Song.pro" % deployment] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns,
                                                  "sha256": sha256}
json.dump(data, open(path, "w"))
' "$STATE/state.json" "$SOURCE/$D2/Song.pro" "$D2"
sync_run
check "retires the older of two songs that own one title" test "$(state_field_by_key id:A status)" = "retired"
check "puts the newer owner's file in the pending folder" test "$(cat "$OUT/Song.pro")" = "song B"

new_case rename
deploy "$D1" "Old name.pro" "v1" "SONG-ID"
sync_run
deploy "$D2" "old NAME.pro" "v2" "SONG-ID"
sync_run
check "replaces the pending file of a renamed song" test "$(ls "$OUT")" = "old NAME.pro"

new_case reconcile
deploy "$D1" "Song.pro" "content"
sync_run
rm "$OUT/Song.pro"
sync_run
check "restores a deleted pending file from the archive" test "$(cat "$OUT/Song.pro")" = "content"
check "logs the restore" log_has "Restored Song.pro"

new_case wrong-out
deploy "$D1" "Song.pro" "content"
sync_run
mkdir "$CASE_DIR/other"
STATE_BEFORE=$(file_fingerprint "$STATE/state.json")
check "rejects a state folder bound to another pending folder" test "$(exit_code_of sync_run -o "$CASE_DIR/other")" -eq 1
check "does not restore into the wrong folder" test ! -e "$CASE_DIR/other/Song.pro"
check "does not change state on a pending folder mismatch" test "$(file_fingerprint "$STATE/state.json")" = "$STATE_BEFORE"
ln -s "$OUT" "$CASE_DIR/alias"
check "accepts the same pending folder via a symlink" sync_run -o "$CASE_DIR/alias"

new_case changed-ack
deploy "$D1" "Song.pro" "content"
sync_run
printf 'unrelated' > "$OUT/Song.pro"
sync_run --ack Song
check "acknowledgement leaves unrelated bytes untouched" test "$(cat "$OUT/Song.pro")" = unrelated
check "warns about the changed pending file on acknowledgement" log_has "Warning: keeping Song.pro"
sync_run
check "reconciliation leaves unrelated bytes untouched" test "$(cat "$OUT/Song.pro")" = unrelated
check "warns only once about the changed pending file" test "$(count_log_lines 'Warning: keeping Song.pro')" -eq 1

new_case publish-conflict
deploy "$D1" "Song.pro" "first" "X"
sync_run
printf 'unrelated' > "$OUT/Song.pro"
deploy "$D2" "Song.pro" "second" "Y"
sync_run
sync_run
check "never publishes over an unrelated pending file" test "$(cat "$OUT/Song.pro")" = unrelated
check "logs a publish conflict only once" test "$(count_log_lines 'Warning: keeping Song.pro')" -eq 1
check "keeps the previous owner staged until publication" test "$(state_field_by_key id:X status)" = staged
rm "$OUT/Song.pro"
sync_run
check "retries the publication when the conflict clears" test "$(cat "$OUT/Song.pro")" = second

new_case lock
deploy "$D1" "Song.pro" "content"
mkdir -p "$STATE"
"$PYTHON" -c '
import fcntl, sys, time
handle = open(sys.argv[1], "a")
# A shared lock: only an exclusive lock in the sync conflicts with it, so a shared-lock sync would fail this test
fcntl.flock(handle.fileno(), fcntl.LOCK_SH)
open(sys.argv[2], "w").close()
time.sleep(60)
' "$STATE/sync.lock" "$CASE_DIR/locked" &
HOLDER_PID=$!
wait_for_file "$CASE_DIR/locked" "$HOLDER_PID"
sync_run
LOCKED_EXIT=$?
check "exits successfully while another run holds the lock" test "$LOCKED_EXIT" -eq 0
check "logs the skipped run" log_has "Skipped: another sync run is active"
check "leaves the state untouched while locked" test ! -e "$STATE/state.json"
check "stages nothing while locked" test ! -e "$OUT/Song.pro"
ack_while_locked() {
    ! "$SYNC_SCRIPT" -o "$OUT" --state-dir "$STATE" -l "$LOG" --ack Song 2> /dev/null &&
        log_has "Error: another sync run is active"
}
check "fails --ack while another run holds the lock" ack_while_locked
kill -9 "$HOLDER_PID" 2> /dev/null
wait "$HOLDER_PID" 2> /dev/null
HOLDER_PID=
sync_run
check "runs again once the lock holder was killed" test "$(cat "$OUT/Song.pro")" = "content"

new_case failed-copy
deploy "$D1" "Song.pro" "content"
mkdir "$OUT/Song.pro"
sync_run
FAILED_EXIT=$?
check "fails when a song cannot be copied into the pending folder" test "$FAILED_EXIT" -eq 1
check "does not log a song it could not stage" test "$(count_log_lines "^Staged ")" -eq 0
check "logs the staging error" log_has "Error: staging stopped"
rmdir "$OUT/Song.pro"
deploy "$D2" "Song.pro" "newer"
sync_run
check "stages the newest version on retry" test "$(cat "$OUT/Song.pro")" = "newer"

new_case performance
mkdir -p "$SOURCE/$D1"
"$PYTHON" -c '
import sys
for index in range(2000):
    open("%s/Song %04d.pro" % (sys.argv[1], index), "w").write("content %d" % index)
' "$SOURCE/$D1"
sync_run
# chmod changes ctime, so intercept reads without changing the source fingerprint.
START_SECONDS=$(date +%s)
"$PYTHON" - "$SCRIPT_DIR/sync-via-gdrive.py" -s "$SOURCE" -o "$OUT" --state-dir "$STATE" -l "$LOG" << 'EOF'
import builtins, runpy, sys
original_open = open
def reject_song_read(path, *args, **kwargs):
    if str(path).endswith('.pro'):
        raise AssertionError(path)
    return original_open(path, *args, **kwargs)
builtins.open = reject_song_read
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
EOF
PERF_EXIT=$?
ELAPSED_SECONDS=$(($(date +%s) - START_SECONDS))
check "stages 2,000 songs" test "$(count_files "$OUT")" -eq 2000
check "re-scans 2,000 unchanged songs without reading them" test "$PERF_EXIT" -eq 0
check "re-scans 2,000 unchanged songs in under 5 seconds (${ELAPSED_SECONDS}s)" test "$ELAPSED_SECONDS" -lt 5

# --- 4. ProPresenter 22 workspace verification -------------------------------------------------------------------------

section "ProPresenter 22 workspace verification"
V1="$(version v1)"
V2="$(version v2)"

new_case verified
deploy "$D1" "Song.pro" "$V2"
db_create "$DB"
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
sync_with_db
check "keeps a song pending while the library has another version" test -e "$OUT/Song.pro"
check "logs the song as OUTDATED" log_has "Pending: OUTDATED Song.pro"
db_put "$DB" "$LIBRARY/Song" "$(now_ms)" "$V1 theme applied"
sync_with_db
check "keeps a song pending when the old version was only saved again" test -e "$OUT/Song.pro"
db_put "$DB" "$LIBRARY/Song" 1000 "$V2 theme applied"
sync_with_db
check "removes a song from the pending folder once imported" test ! -e "$OUT/Song.pro"
check "logs the workspace timestamp of the verified song" log_has "Verified: Song.pro (workspace_updated_at_ms="
check "keeps the archive copy of a verified song" test -e "$STATE/staged/$D1/$(state_field Song.pro sha256)/Song.pro"
check "records the song as verified" test "$(state_field Song.pro status)" = "verified"
sync_with_db
check "does not stage a verified song again" test "$(count_log_lines "^Staged ")" -eq 1
check "keeps the pending folder empty on re-runs" test "$(count_files "$OUT")" -eq 0
cp "$SOURCE/$D1/Song.pro" "$OUT/Song.pro"
sync_with_db
check "removes a leftover pending file of a verified song" test ! -e "$OUT/Song.pro"

new_case uuid-share
db_create "$DB"
db_put "$DB" "$LIBRARY/Song" 1000 "$(echo "$V2" | cut -d ' ' -f 1-18)"
check "accepts a snapshot in which a few UUIDs are unreadable" test "$(verify_only "$DB" Song "$V2")" -eq 0
check "does not accept a song that only shares the macro UUID" test "$(verify_only "$DB" Song "$V1")" -eq 11
check "refuses to judge a file without UUIDs" test "$(verify_only "$DB" Song "no ids")" -eq 1

new_case no-uuids
deploy "$D1" "Song.pro" "content"
db_create "$DB"
db_put "$DB" "$LIBRARY/Song" "$(now_ms)" "content"
sync_with_db
check "keeps a file without UUIDs pending" test -e "$OUT/Song.pro"
check "explains that a file without UUIDs needs --ack" log_has "Warning: REJECTED Song.pro"

new_case changed-verification
deploy "$D1" "Song.pro" "$V1"
db_create "$DB"
sync_with_db
printf 'unrelated' > "$OUT/Song.pro"
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
sync_with_db
check "verification leaves unrelated bytes untouched" test "$(cat "$OUT/Song.pro")" = unrelated
check "warns about the changed pending file on verification" log_has "Warning: keeping Song.pro"

new_case missing
deploy "$D1" "Song.pro" "$V1"
db_create "$DB"
db_put "$DB" "Cantece auto importate (nu modifica manual)/Song" 1000 "$V1"
"$PYTHON" -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute("INSERT INTO presentation_search VALUES (?)", (sys.argv[2],)); c.commit()' \
    "$DB" "$LIBRARY/Song"
sync_with_db
check "keeps a song pending while it is missing from the library" test -e "$OUT/Song.pro"
check "logs the song as MISSING" log_has "Pending: MISSING Song.pro"
check "returns MISSING for a song only in another library or in presentation_search" \
    test "$(verify_only "$DB" "Song" "$V1")" -eq 12

new_case duplicate
DUP_TITLE="Song (live) 100%_[x]"
deploy "$D1" "$DUP_TITLE.pro" "$V2"
db_create "$DB"
db_put "$DB" "$LIBRARY/$DUP_TITLE" "$(now_ms)" "$V1"
db_put "$DB" "$LIBRARY/$DUP_TITLE-1" "$(now_ms)" "$V2"
sync_with_db
check "keeps a song pending when ProPresenter made a numbered copy" test -e "$OUT/$DUP_TITLE.pro"
check "logs the numbered copy" log_has "Warning: DUPLICATE $DUP_TITLE.pro"
check "returns DUPLICATE when only <title>-1 has the new version" test "$(verify_only "$DB" "$DUP_TITLE" "$V2")" -eq 10
"$PYTHON" -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute("DELETE FROM workspace_streams WHERE core_path LIKE ?", ("%-1",)); c.commit()' "$DB"
sync_with_db
check "keeps the song pending when the numbered copy with the new version is deleted" \
    test "$(state_field "$DUP_TITLE.pro" last_status)" = OUTDATED
db_put "$DB" "$LIBRARY/$DUP_TITLE" 1000 "$V2"
db_put "$DB" "$LIBRARY/$DUP_TITLE-1" 1000 "$V2"
sync_with_db
check "verifies an overwritten song next to its numbered copy" test ! -e "$OUT/$DUP_TITLE.pro"
check "logs the numbered copy left to delete" log_has "numbered copies left to delete: \"song (live) 100%_[x]-1\""

DUP_DB="$CASE_DIR/only-copy.sqlite3"
db_create "$DUP_DB"
db_put "$DUP_DB" "$LIBRARY/$DUP_TITLE-1-1" 2000 "$V2"
check "returns DUPLICATE for <title>-1-1 without the exact row" test "$(verify_only "$DUP_DB" "$DUP_TITLE" "$V2")" -eq 10
LIKE_DB="$CASE_DIR/like.sqlite3"
db_create "$LIKE_DB"
db_put "$LIKE_DB" "$LIBRARY/$DUP_TITLE" 2000 "$V1"
db_put "$LIKE_DB" "$LIBRARY/$DUP_TITLE-live" 2000 "$V2"
db_put "$LIKE_DB" "$LIBRARY/Song (live) 100X_[x]-1" 2000 "$V2"
check "ignores titles that only look like numbered copies" test "$(verify_only "$LIKE_DB" "$DUP_TITLE" "$V2")" -eq 11

new_case numbered-titles
deploy "$D1" "Song.pro" "$V1" "X"
add_manifest_entry "$D1" "Song-2.pro" "Z"
deploy "$D2" "Song-1.pro" "$V2"
db_create "$DB"
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
db_put "$DB" "$LIBRARY/Song-1" 1000 "$V2"
db_put "$DB" "$LIBRARY/Song-2" 1000 "other"
sync_with_db
check "ignores numbered titles in the inventory when checking for copies" \
    test "$(count_log_lines "numbered copies left")" -eq 0
check "verifies both imported songs" test "$(count_files "$OUT")" -eq 0

new_case superseded
deploy "$D1" "Song.pro" "$V1" "A"
db_create "$DB"
sync_with_db
deploy "$D2" "Song.pro" "$V2" "B"
sync_with_db
db_put "$DB" "$LIBRARY/Song" "$(now_ms)" "$V1"
sync_with_db
check "tells the replaced version from the current one" test "$(state_field_by_key id:B last_status)" = OUTDATED
db_put "$DB" "$LIBRARY/Song" "$(now_ms)" "$V2"
sync_with_db
check "verifies the current version without an acknowledgement" test ! -e "$OUT/Song.pro"

new_case revision-ack
deploy "$D1" "Song.pro" "A"
sync_run
OLD_HASH=$(state_field Song.pro sha256)
deploy "$D2" "Song.pro" "B"
sync_run
NEW_HASH=$(state_field Song.pro sha256)
check "refuses an acknowledgement for an old digest" test "$(exit_code_of sync_run --ack Song --sha256 "$OLD_HASH")" -eq 1
check "explains why the acknowledgement is stale" log_has "newer revision"
check "refuses an acknowledgement for an old deployment" test "$(exit_code_of sync_run --ack Song --deployment "$D1")" -eq 1
check "keeps the newer revision pending" test "$(cat "$OUT/Song.pro")" = B
check "accepts the matching digest prefix and deployment" sync_run --ack Song --sha256 "${NEW_HASH:0:12}" --deployment "$D2"
check "clears only the acknowledged revision" test ! -e "$OUT/Song.pro"
check "logs the acknowledgement" log_has "Acknowledged: Song.pro"
check "fails to acknowledge an unknown song" test "$(exit_code_of sync_run --ack "Nope")" -eq 1

new_case same-run-revisions
deploy "$D1" "Song.pro" "$V1"
deploy "$D2" "Song.pro" "$V2"
sync_run
check "never publishes the older revision of the same run" test ! -e "$STATE/staged/$D1"
check "never logs the older revision as staged" test "$(count_log_lines "^Staged Song.pro from $D1")" -eq 0

new_case old-state
deploy "$D1" "Song.pro" "$V1"
db_create "$DB"
sync_with_db
"$PYTHON" -c '
import json, sys
data = json.load(open(sys.argv[1]))
data.pop("old_titles")
data["unverified_stems"] = ["song"]
for song in data["songs"].values():
    song.update({"baseline_updated_at_ms": 1, "baseline_sha256": "AB", "supersedes_unverified": True})
json.dump(data, open(sys.argv[1], "w"))
' "$STATE/state.json"
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
sync_with_db
check "continues from the state of the previous engine" test "$(state_field Song.pro status)" = verified

new_case old-titles
deploy "$D1" "Old name.pro" "$V1" "X"
add_manifest_entry "$D1" "Removed.pro" "Y"
add_manifest_entry "$D1" "Moved.pro" "Z"
deploy "$D2" "New name.pro" "$V2" "X"
add_manifest_entry "$D2" "Moved.pro" "NEW-ID"
db_create "$DB"
for TITLE in "Old name" "Removed" "Moved" "Typed by hand"; do
    db_put "$DB" "$LIBRARY/$TITLE" 1000
done
sync_with_db
sync_with_db
check "logs the new name of a renamed song once" test "$(count_log_lines 'Old title: "Old name" is now "New name"')" -eq 1
check "logs a removed song" log_has 'Old title: "Removed" was removed from the song library'
check "ignores current titles and titles that were never in a manifest" test "$(count_log_lines "^Old title:")" -eq 2
"$PYTHON" -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute("DELETE FROM workspace_streams WHERE core_path LIKE ?", ("%/Old name",)); c.commit()' "$DB"
sync_with_db
check "drops an old title once it is deleted from the library" "$PYTHON" -c \
    'import json, sys; assert json.load(open(sys.argv[1]))["old_titles"] == [["Removed", None]]' "$STATE/state.json"

new_case verify-cmd
deploy "$D1" "Song.pro" "$V1"
db_create "$DB"
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
printf '#!/bin/bash\necho "slides differ for $4"\nexit 3\n' > "$CASE_DIR/reject.sh"
printf '#!/bin/bash\n[ -f "$1" ] && [ -f "$2" ] && [ "$4" = "Song" ]\n' > "$CASE_DIR/accept.sh"
chmod +x "$CASE_DIR/reject.sh" "$CASE_DIR/accept.sh"
check "rejects --verify-only with --verify-cmd" \
    test "$(exit_code_of sync_with_db --verify-only --pro-file "$SOURCE/$D1/Song.pro" --verify-cmd "$CASE_DIR/reject.sh")" -eq 1
check "takes the title from --pro-file by default" \
    test "$(exit_code_of sync_with_db --verify-only --pro-file "$SOURCE/$D1/Song.pro")" -eq 0
sync_with_db --verify-cmd "$CASE_DIR/reject.sh"
check "keeps a song pending when --verify-cmd rejects it" test -e "$OUT/Song.pro"
check "logs the --verify-cmd reason" log_has "verify-cmd exited 3: slides differ for Song"
sync_with_db --verify-cmd "$CASE_DIR/accept.sh"
check "verifies a song when --verify-cmd accepts it" test ! -e "$OUT/Song.pro"

new_case unicode
NFD_TITLE=$(printf 'B- Doar Unul e vrednic s\xcc\xa6i biruitor')
NFC_TITLE=$(printf 'B- Doar Unul e vrednic \xc8\x99i biruitor')
db_create "$DB"
db_put "$DB" "$LIBRARY/$NFD_TITLE" 2000 "$V1"
db_put "$DB" "$LIBRARY/Masse" 2000 "$V1"
check "verifies a Romanian NFD title" test "$(verify_only "$DB" "$NFD_TITLE" "$V1")" -eq 0
check "verifies the same Romanian title in NFC" test "$(verify_only "$DB" "$NFC_TITLE" "$V1")" -eq 0
check "verifies a title in another case" test "$(verify_only "$DB" "masse" "$V1")" -eq 0
check "keeps Maße apart from Masse" test "$(verify_only "$DB" "Maße" "$V1")" -eq 12
deploy "$D1" "$NFD_TITLE.pro" "$V1"
sync_with_db
check "clears a pending NFD song imported under its NFC title" test "$(count_files "$OUT")" -eq 0

new_case workspaces-root
ROOT="$CASE_DIR/Workspaces"
printf '%s' "$V1" > "$CASE_DIR/Song.pro"
db_create "$ROOT/one/DocumentStore/workspace-v1.sqlite3"
db_put "$ROOT/one/DocumentStore/workspace-v1.sqlite3" "$LIBRARY/Song" 2000 "$V1"
root_verify() {
    "$SYNC_SCRIPT" --verify-only --workspaces-root "$ROOT" --library "$LIBRARY" --pro-file "$CASE_DIR/Song.pro" \
        > /dev/null 2> "$CASE_DIR/stderr.txt"
    echo $?
}
check "uses the only workspace under --workspaces-root" test "$(root_verify)" -eq 0
db_create "$ROOT/two/DocumentStore/workspace-v1.sqlite3"
check "fails when several workspaces exist" test "$(root_verify)" -eq 1
check "lists every workspace candidate" grep -q "one/DocumentStore.*two/DocumentStore" "$CASE_DIR/stderr.txt"
EMPTY_ROOT="$CASE_DIR/EmptyWorkspaces"
mkdir -p "$EMPTY_ROOT"
check "fails when no workspace exists" test "$(exit_code_of "$SYNC_SCRIPT" --verify-only --workspaces-root "$EMPTY_ROOT" --pro-file "$CASE_DIR/Song.pro")" -eq 1

new_case wal
WAL_DB="$CASE_DIR/wal/workspace-v1.sqlite3"
db_create "$WAL_DB" wal
db_put "$WAL_DB" "$LIBRARY/Old" 2000 "$V1"
"$PYTHON" -c '
import sqlite3, sys, time
connection = sqlite3.connect(sys.argv[1])
connection.execute("PRAGMA wal_autocheckpoint = 0")
connection.execute("UPDATE workspace_streams SET core_path = ?, core_path_key = lower(?)", (sys.argv[2], sys.argv[2]))
connection.commit()
open(sys.argv[3], "w").close()
time.sleep(60)
' "$WAL_DB" "$LIBRARY/Song" "$CASE_DIR/written" &
HOLDER_PID=$!
wait_for_file "$CASE_DIR/written" "$HOLDER_PID"
WAL_BEFORE=$(file_fingerprint "$WAL_DB")
check "reads updates still in the WAL file" test "$(verify_only "$WAL_DB" "Song" "$V1")" -eq 0
check "leaves a WAL database file unchanged" test "$(file_fingerprint "$WAL_DB")" = "$WAL_BEFORE"
kill "$HOLDER_PID" 2> /dev/null
wait "$HOLDER_PID" 2> /dev/null
HOLDER_PID=

new_case closed
deploy "$D1" "Song.pro" "$V1"
db_create "$DB" wal
db_put "$DB" "$LIBRARY/Song" 1000 "$V1"
# Quitting ProPresenter removes both files; Apple's SQLite may leave them behind
rm -f "$DB-wal" "$DB-shm"
sync_with_db
check "succeeds while ProPresenter is closed" test $? -eq 0
sync_with_db
check "still stages songs while ProPresenter is closed" test -e "$OUT/Song.pro"
check "logs the wait once" test "$(count_log_lines "^Waiting: ProPresenter is closed")" -eq 1
check "logs no error while ProPresenter is closed" test "$(count_log_lines "^Error")" -eq 0
check "creates no file next to a closed database" test "$(ls "$(dirname "$DB")")" = "workspace-v1.sqlite3"
check "fails --verify-only while ProPresenter is closed" test "$(verify_only "$DB" Song "$V1")" -eq 1
"$PYTHON" -c '
import sqlite3, sys, time
connection = sqlite3.connect(sys.argv[1])
connection.execute("UPDATE workspace_streams SET updated_at_ms = 2000")
connection.commit()
open(sys.argv[2], "w").close()
time.sleep(60)
' "$DB" "$CASE_DIR/opened" &
HOLDER_PID=$!
wait_for_file "$CASE_DIR/opened" "$HOLDER_PID"
sync_with_db
check "checks the songs again once ProPresenter is open" test ! -e "$OUT/Song.pro"
kill "$HOLDER_PID" 2> /dev/null
wait "$HOLDER_PID" 2> /dev/null
HOLDER_PID=
rm -f "$DB-wal" "$DB-shm"
sync_with_db
check "logs the next wait again" test "$(count_log_lines "^Waiting: ProPresenter is closed")" -eq 2

if [ "$IS_ROOT" = false ]; then
    new_case read-only
    RO_DIR="$CASE_DIR/Work #1 ?space"
    RO_DB="$RO_DIR/workspace-v1.sqlite3"
    db_create "$RO_DB"
    db_put "$RO_DB" "$LIBRARY/Song" 2000 "$V1"
    chmod 444 "$RO_DB"
    chmod 555 "$RO_DIR"
    RO_BEFORE="$(ls -A "$RO_DIR") $(file_fingerprint "$RO_DB")"
    check "verifies a read-only database in a read-only folder with # and ? in its path" \
        test "$(verify_only "$RO_DB" "Song" "$V1")" -eq 0
    check "returns OUTDATED for another version" test "$(verify_only "$RO_DB" "Song" "$V2")" -eq 11
    check "creates no file next to the database" test "$(ls -A "$RO_DIR") $(file_fingerprint "$RO_DB")" = "$RO_BEFORE"
    chmod 755 "$RO_DIR"
fi

# --- 5. Fresh install of the BES wrapper -------------------------------------------------------------------------------

section "BES wrapper"
FAKE_HOME="$WORK_DIR/home"
INSTALL_DIR="$FAKE_HOME/Documents/pp7/sync"
mkdir -p "$INSTALL_DIR" "$FAKE_HOME/My Drive/PP7 Generated songs/$D1"
cp "$SYNC_SCRIPT" "$SCRIPT_DIR/sync-via-gdrive.py" "$INSTALL_DIR/"
cp "$BES_WRAPPER" "$INSTALL_DIR/run_sync_every_minute.sh"
version v1 > "$FAKE_HOME/My Drive/PP7 Generated songs/$D1/Song.pro"
FAKE_DB="$FAKE_HOME/Library/Application Support/RenewedVision/ProPresenter/Workspaces/ABC/DocumentStore/workspace-v1.sqlite3"
db_create "$FAKE_DB"

(cd / && HOME="$FAKE_HOME" "$INSTALL_DIR/run_sync_every_minute.sh" > /dev/null 2>&1)
BES_EXIT=$?
check "runs cleanly from cron's working folder in a fresh home" test "$BES_EXIT" -eq 0
check "creates the log folder" test "$(count_files "$INSTALL_DIR/log" "*-sync-log.txt")" -eq 1
check "creates the state folder" test -f "$INSTALL_DIR/state/state.json"
check "stages the song into the pending folder" test -f "$INSTALL_DIR/pending/Song.pro"
LOG="$(find "$INSTALL_DIR/log" -name "*-sync-log.txt")"
check "checks the song against the BES library" log_has "Pending: MISSING Song.pro: not in library \"$LIBRARY\""

if [ "$FAILURES" -ne 0 ]; then
    echo "$FAILURES check(s) failed."
    exit 1
fi

echo "All checks passed."
