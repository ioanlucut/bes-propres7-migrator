#!/usr/bin/env python3
"""Stages ProPresenter .pro files from synced Google Drive deployment folders into a pending folder.

The source (Google Drive) is never changed. Each run copies the newest version of every song into OUT_DIR, keeps an
archive copy in STATE_DIR/staged/, and, when a ProPresenter 22 workspace database is configured, reads it (read-only)
to remove a song from OUT_DIR once LIBRARY holds the staged version of it.

Python 3 standard library only; runs on the macOS system Python (3.9).
"""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unicodedata

DEFAULT_LIBRARY = 'Cantece (nu modifica manual)'
DEPLOYMENT_FORMAT = '%Y-%m-%d-%H:%M:%S'
# Zero-padded, so name order is chronological order; strptime alone accepts "2024-9-01-00:00:00"
DEPLOYMENT_PATTERN = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{2}:[0-9]{2}:[0-9]{2}')
WORKSPACE_DB_GLOB = '*/DocumentStore/workspace-v1.sqlite3'
STATE_VERSION = 1
VERIFY_CMD_TIMEOUT_SECONDS = 60
UUID_PATTERN = re.compile(rb'[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}')
# The converter gives every slide, group and arrangement a new UUID on each conversion. An imported version holds
# 94-100% of its file's UUIDs (snapshots are compressed, so a few are split); another version holds at most 5%,
# because all songs share the UUID of the macro they trigger.
MIN_UUID_SHARE = 0.5
CLOSED_NOTICE = 'workspace:closed'

VERIFIED = 'VERIFIED'
DUPLICATE = 'DUPLICATE'
OUTDATED = 'OUTDATED'
MISSING = 'MISSING'
REJECTED = 'REJECTED'
EXIT_CODES = {VERIFIED: 0, DUPLICATE: 10, OUTDATED: 11, MISSING: 12}


class SyncError(Exception):
    pass


class WorkspaceClosed(Exception):
    """ProPresenter is not running, so its database cannot be read; the check waits for the next run."""


# --- Keys --------------------------------------------------------------------------------------------------------------


def normalize_key(value):
    """NFC + lowercase: the rule ProPresenter 22 uses for `core_path_key` and the converter uses for output names."""
    return unicodedata.normalize('NFC', value).lower()


def strip_extension(file_name, extension):
    return re.sub(re.escape(extension) + '$', '', file_name, flags=re.IGNORECASE)


def now_ms():
    return int(time.time() * 1000)


def timestamp():
    return datetime.datetime.now().strftime('%Y%m%d-%H%M%S')


# --- Log ---------------------------------------------------------------------------------------------------------------


class Log:
    def __init__(self, path):
        self.path = path
        self.errors = 0

    def write(self, message):
        if self.path is None:
            return
        with open(self.path, 'a', encoding='utf-8') as handle:
            handle.write('%s\n' % message)

    def info(self, message):
        self.write('%s [%s]' % (message, timestamp()))

    def warning(self, message):
        self.info('Warning: %s' % message)

    def error(self, message):
        self.errors += 1
        line = 'Error: %s [%s]' % (message, timestamp())
        sys.stderr.write(line + '\n')
        try:
            self.write(line)
        except OSError:
            pass


# --- Files -------------------------------------------------------------------------------------------------------------


def atomic_write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_path = tempfile.mkstemp(dir=str(path.parent), prefix='.tmp-')
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as temp_file:
            json.dump(data, temp_file, ensure_ascii=False, indent=1, sort_keys=True)
            temp_file.flush()
            os.fsync(temp_file.fileno())
        os.replace(temp_path, str(path))
    except BaseException:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
        raise


def atomic_copy(source, target):
    """Copies source to target through a hidden temporary file in the target folder."""
    handle, temp_path = tempfile.mkstemp(dir=str(target.parent), prefix='.tmp-')
    os.close(handle)
    try:
        shutil.copyfile(str(source), temp_path)
        os.replace(temp_path, str(target))
    except BaseException:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
        raise


def fingerprint(stat):
    return {'size': stat.st_size, 'mtime_ns': stat.st_mtime_ns, 'ctime_ns': stat.st_ctime_ns, 'ino': stat.st_ino}


def stable_snapshot(source, temp_dir):
    """Copies source into temp_dir while hashing it. Returns (temp_path, sha256), or None when the file changed."""
    temp_dir.mkdir(parents=True, exist_ok=True)
    before = source.stat()
    handle, temp_path = tempfile.mkstemp(dir=str(temp_dir), prefix='snapshot.')
    digest = hashlib.sha256()
    size = 0
    try:
        with open(str(source), 'rb') as reader, os.fdopen(handle, 'wb') as writer:
            for chunk in iter(lambda: reader.read(1024 * 1024), b''):
                digest.update(chunk)
                writer.write(chunk)
                size += len(chunk)
        after = source.stat()
    except BaseException:
        os.unlink(temp_path)
        raise
    if size == 0 or fingerprint(before) != fingerprint(after):
        os.unlink(temp_path)
        return None
    return pathlib.Path(temp_path), digest.hexdigest()


def sha256_of(path):
    digest = hashlib.sha256()
    with open(str(path), 'rb') as reader:
        for chunk in iter(lambda: reader.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def warn_pending_conflict(pending, state, log):
    log_once(log, state, 'pending:%s' % normalize_key(pending.name),
             'keeping %s: pending file conflicts with the staged SHA-256' % pending.name)


def unlink_pending(pending, record, state, log):
    if not pending.exists():
        return False
    if not pending.is_file() or sha256_of(pending) != record['sha256']:
        warn_pending_conflict(pending, state, log)
        return False
    pending.unlink()
    return True


# --- ProPresenter 22 workspace (read-only) -----------------------------------------------------------------------------


def resolve_workspace_db(workspace_db, workspaces_root):
    if workspace_db:
        path = pathlib.Path(workspace_db)
        if not path.is_file():
            raise SyncError('workspace database not found: %s' % path)
        return path
    root = pathlib.Path(workspaces_root)
    candidates = sorted(root.glob(WORKSPACE_DB_GLOB))
    if not candidates:
        raise SyncError('no ProPresenter workspace database (%s) found in %s' % (WORKSPACE_DB_GLOB, root))
    if len(candidates) > 1:
        raise SyncError(
            'several ProPresenter workspace databases found; pin one with --workspace-db (PP7_WORKSPACE_DB): %s'
            % ', '.join(str(candidate) for candidate in candidates)
        )
    return candidates[0]


class Workspace:
    """Reads `workspace_streams` of a ProPresenter 22 workspace. Never writes; never reads `presentation_search`."""

    PRESENTATION_FILTER = "kind = 'Presentation' AND scope = 0 AND location_type = 1 AND availability = 0"

    def __init__(self, db_path):
        self.db_path = db_path
        if self.is_closed():
            raise WorkspaceClosed()
        uri = db_path.resolve().as_uri() + '?mode=ro'
        self.connection = sqlite3.connect(uri, uri=True, timeout=2.0)
        self.connection.execute('PRAGMA busy_timeout = 2000')
        self.connection.execute('PRAGMA query_only = ON')

    def is_closed(self):
        """True for a WAL database without its -wal file: ProPresenter removes it on quit, and SQLite cannot open the
        database read-only until ProPresenter creates it again."""
        with open(str(self.db_path), 'rb') as handle:
            header = handle.read(20)
        return header[18:20] == b'\x02\x02' and not os.path.exists('%s-wal' % self.db_path)

    def close(self):
        self.connection.close()

    def find(self, library, stem):
        """Returns (exact_row, numbered_copy_rows); a row is (core_path_key, updated_at_ms, snapshot)."""
        expected_key = normalize_key(library) + '/' + normalize_key(stem)
        with self.connection:
            self.connection.execute('BEGIN')
            exact = self.connection.execute(
                'SELECT core_path_key, updated_at_ms, snapshot FROM workspace_streams '
                'WHERE %s AND core_path_key = ?' % self.PRESENTATION_FILTER,
                (expected_key,),
            ).fetchone()
            # Every key starting with "<expected>-" sorts in ["<expected>-", "<expected>."), so the index serves it.
            candidates = self.connection.execute(
                'SELECT core_path_key, updated_at_ms, snapshot FROM workspace_streams '
                'WHERE %s AND core_path_key >= ? AND core_path_key < ?' % self.PRESENTATION_FILTER,
                (expected_key + '-', expected_key + '.'),
            ).fetchall()
        copy_pattern = re.compile(re.escape(expected_key) + r'(?:-[0-9]+)+')
        return exact, [row for row in candidates if copy_pattern.fullmatch(row[0])]

    def stems(self, library):
        """Returns the normalized title of every presentation in the library."""
        prefix = normalize_key(library) + '/'
        rows = self.connection.execute(
            'SELECT core_path_key FROM workspace_streams WHERE %s AND core_path_key >= ? AND core_path_key < ?'
            % self.PRESENTATION_FILTER, (prefix, prefix[:-1] + '0'))  # '0' follows '/'
        return {key[len(prefix):] for key, in rows}


def uuids_in(content):
    return {value.upper() for value in UUID_PATTERN.findall(content or b'')}


def holds_version(snapshot, staged_uuids):
    return len(staged_uuids & uuids_in(snapshot)) >= MIN_UUID_SHARE * len(staged_uuids)


def classify(workspace, library, stem, staged_file, known_stems=()):
    """Returns (status, detail, workspace_updated_at_ms). VERIFIED means the library title holds the staged version.

    The time of the last save proves nothing: applying a theme saves every song in the library.
    """
    staged_uuids = uuids_in(staged_file.read_bytes())
    if not staged_uuids:
        return REJECTED, 'the staged file has no UUIDs to compare; check it in ProPresenter, then use --ack', None
    exact, numbered = workspace.find(library, stem)
    copies = [row for row in numbered if row[0].rsplit('/', 1)[-1] not in known_stems]
    copy_names = ', '.join('"%s"' % row[0].rsplit('/', 1)[-1] for row in copies)
    if exact is not None and holds_version(exact[2], staged_uuids):
        return VERIFIED, 'numbered copies left to delete: %s' % copy_names if copies else '', exact[1]
    if any(holds_version(row[2], staged_uuids) for row in copies):
        return DUPLICATE, ('ProPresenter imported the new version as a numbered copy (%s), and the original title and '
                           'its playlists still have the old one; keep the copy until the original is replaced'
                           % copy_names), None
    if exact is None:
        return MISSING, 'not in library "%s"' % library, None
    return OUTDATED, 'the library still has another version', exact[1]


# --- State -------------------------------------------------------------------------------------------------------------


class State:
    def __init__(self, state_dir, out_dir):
        self.path = state_dir / 'state.json'
        self.staged_dir = state_dir / 'staged'
        self.temp_dir = self.staged_dir / '.tmp'
        if self.path.exists():
            with open(str(self.path), encoding='utf-8') as handle:
                data = json.load(handle)
        else:
            data = {}
        self.out_dir = str(out_dir.resolve())
        if data.get('out_dir', self.out_dir) != self.out_dir:
            raise SyncError('state belongs to a different out directory: %s' % data['out_dir'])
        self.latest_manifest = data.get('latest_manifest')
        self.manifest_cache = data.get('manifest_cache', {})
        if self.manifest_cache and 'latest_manifest' not in data:
            # Older state cached every full inventory by ID, even for folders now missing from Drive.
            newest = max(self.manifest_cache)
            self.remember_manifest(newest, self.manifest_cache[newest])
            for deployment, inventory in self.manifest_cache.items():
                self.manifest_cache[deployment] = {stem: song_id for song_id, stem in inventory.items()}
        self.songs = data.get('songs', {})
        self.scan_cache = data.get('scan_cache', {})
        self.notices = set(data.get('notices', []))
        self.old_titles = data.get('old_titles', [])
        self.titles_by_deployment = {}  # {deployment: {song ID: title}}, read again on every run
        self.keys_by_stem = {}
        for key, record in self.songs.items():
            self.keys_by_stem.setdefault(record['normalized_stem'], set()).add(key)
        self.saved = self.snapshot() if 'latest_manifest' in data else None

    def remember_manifest(self, deployment, stems_by_id):
        if not self.latest_manifest or deployment >= self.latest_manifest['deployment']:
            self.latest_manifest = {'deployment': deployment, 'ids': sorted(stems_by_id),
                                    'stems': sorted(set(stems_by_id.values()))}

    def serialize(self):
        return {
            'version': STATE_VERSION,
            'out_dir': self.out_dir,
            'latest_manifest': self.latest_manifest,
            'manifest_cache': self.manifest_cache,
            'old_titles': self.old_titles,
            'songs': self.songs,
            'scan_cache': self.scan_cache,
            'notices': sorted(self.notices),
        }

    def save(self):
        """Writes the state when it changed since it was loaded or last saved."""
        data = self.serialize()
        if data == self.saved:
            return
        atomic_write_json(self.path, data)
        self.saved = self.snapshot()

    def snapshot(self):
        # A deep copy, so later changes to the records show up as a difference
        return json.loads(json.dumps(self.serialize()))

    def archive_path(self, record):
        if 'archive_relpath' in record:
            return self.staged_dir / record['archive_relpath']
        return self.staged_dir / record['deployment'] / record['file_name']

    def owners(self, normalized_stem, except_key):
        """Records of other songs that still own the title (and so the pending file name)."""
        return [(key, self.songs[key]) for key in sorted(self.keys_by_stem.get(normalized_stem, ()))
                if key != except_key and self.songs[key]['status'] != 'retired']

    def remove(self, song_key):
        record = self.songs.pop(song_key)
        self.keys_by_stem.get(record['normalized_stem'], set()).discard(song_key)
        return record

    def owns_file_name(self, file_name, except_keys=()):
        wanted = normalize_key(file_name)
        return any(normalize_key(record['file_name']) == wanted
                   for key, record in self.songs.items() if record['status'] != 'retired' and key not in except_keys)

    def put(self, song_key, record, previous_key=None):
        for key in (previous_key, song_key):
            previous = self.songs.pop(key, None) if key else None
            if previous is not None:
                self.keys_by_stem.get(previous['normalized_stem'], set()).discard(key)
        self.songs[song_key] = record
        self.keys_by_stem.setdefault(record['normalized_stem'], set()).add(song_key)


# --- Sync --------------------------------------------------------------------------------------------------------------


def read_manifest_ids(deployment_dir, log, state):
    manifest_path = deployment_dir / 'manifest.json'
    deployment = deployment_dir.name
    try:
        with open(str(manifest_path), encoding='utf-8') as handle:
            inventory = json.load(handle)['inventory']
        if not isinstance(inventory, list):
            raise ValueError('expected an inventory list')
        stems_by_id = {}
        titles_by_id = {}
        for entry in inventory:
            song_id, file_name = entry['id'], entry['fileName']
            if not isinstance(song_id, str) or not song_id or not isinstance(file_name, str) or not file_name:
                raise ValueError('expected a song ID and file name')
            titles_by_id[song_id] = strip_extension(file_name, '.txt')
            stems_by_id[song_id] = normalize_key(titles_by_id[song_id])
        state.titles_by_deployment[deployment] = titles_by_id
        state.remember_manifest(deployment, stems_by_id)
        return {stem: song_id for song_id, stem in stems_by_id.items()}
    except FileNotFoundError:
        pass
    except (OSError, ValueError, KeyError, TypeError) as error:
        fallback = 'using cached inventory' if deployment in state.manifest_cache else 'matching songs by file name'
        log_once(log, state, 'manifest:%s' % deployment,
                 'ignoring unreadable %s (%s); %s' % (manifest_path, error, fallback))
    return state.manifest_cache.get(deployment, {})


def log_once(log, state, key, message):
    if key not in state.notices:
        state.notices.add(key)
        log.warning(message)


def list_deployments(source_dir, log, state):
    deployments = []
    for entry in sorted(os.listdir(str(source_dir))):
        path = source_dir / entry
        if not path.is_dir() or entry.startswith('.'):
            continue
        try:
            if not DEPLOYMENT_PATTERN.fullmatch(entry):
                raise ValueError(entry)
            datetime.datetime.strptime(entry, DEPLOYMENT_FORMAT)
        except ValueError:
            log_once(log, state, 'folder:%s' % entry,
                     'ignoring folder "%s": not a deployment folder (YYYY-MM-DD-HH:MM:SS)' % entry)
            continue
        deployments.append(path)
    return deployments


class Syncer:
    def __init__(self, args, log, state, workspace):
        self.source_dir = pathlib.Path(args.source_dir)
        self.out_dir = pathlib.Path(args.out_dir)
        self.library = args.library
        self.verify_cmd = args.verify_cmd
        self.log = log
        self.state = state
        self.workspace = workspace
        self.blocked_stems = set()

    def pending_path(self, record):
        return self.out_dir / record['file_name']

    def stage_all(self):
        self.resolve_duplicate_owners()
        candidates, found = self.discover()
        winners = self.select_winners(candidates)
        staged = 0
        for deployment in sorted({candidate['deployment'] for candidate in winners}):
            for candidate in winners:
                if candidate['deployment'] == deployment and self.stage_file(candidate):
                    staged += 1
            self.state.save()
        # After staging, so an ID first seen in this run is known
        self.retire_orphaned_name_records(candidates)
        for record in self.state.songs.values():
            if (record['status'] == 'staged' and record['normalized_stem'] not in self.blocked_stems
                    and self.deleted_in_latest_manifest(record)):
                record.update({'status': 'retired', 'retired_at_ms': now_ms()})
                self.remove_pending(record)
                self.log.info('Retired %s: absent from %s' % (record['file_name'], self.latest_manifest_deployment))
        seen_cache_keys = {candidate['cache_key'] for candidate in candidates}
        for cache_key in set(self.state.scan_cache) - seen_cache_keys:
            del self.state.scan_cache[cache_key]
        self.state.save()
        if found == 0:
            self.log.info('No .pro files found in any folder.')
        elif staged == 0:
            self.log.info('No new or updated .pro files to stage.')

    def discover(self):
        """Lists the non-empty .pro files of every deployment folder, oldest deployment first."""
        candidates = []
        manifest_cache = {}
        found = 0
        for deployment_dir in list_deployments(self.source_dir, self.log, self.state):
            deployment = deployment_dir.name
            manifest_ids = read_manifest_ids(deployment_dir, self.log, self.state)
            for file_name in sorted(os.listdir(str(deployment_dir))):
                if not file_name.lower().endswith('.pro') or file_name.startswith('.'):
                    continue
                source = deployment_dir / file_name
                if not source.is_file():
                    continue
                found += 1
                normalized_stem = normalize_key(strip_extension(file_name, '.pro'))
                song_id = manifest_ids.get(normalized_stem)
                if song_id:
                    manifest_cache.setdefault(deployment, {})[normalized_stem] = song_id
                cache_key = '%s/%s' % (deployment, file_name)
                stat = source.stat()
                if stat.st_size == 0:
                    log_once(self.log, self.state, 'empty:%s' % cache_key,
                             'skipping empty %s from %s; retrying next run' % (file_name, deployment))
                    continue
                candidates.append({
                    'deployment': deployment,
                    'source': source,
                    'file_name': file_name,
                    'normalized_stem': normalized_stem,
                    'song_id': song_id,
                    'song_key': 'id:%s' % song_id if song_id else 'name:%s' % normalized_stem,
                    'stat': stat,
                    'cache_key': cache_key,
                })
        self.state.manifest_cache = manifest_cache
        latest = self.state.latest_manifest or {}
        self.latest_manifest_deployment = latest.get('deployment')
        self.latest_manifest_ids = set(latest.get('ids', []))
        self.latest_manifest_stems = set(latest.get('stems', []))
        return candidates, found

    def deleted_in_latest_manifest(self, item):
        if self.latest_manifest_deployment is None or item['deployment'] >= self.latest_manifest_deployment:
            return False
        if item.get('song_id'):
            return item['song_id'] not in self.latest_manifest_ids
        return item['normalized_stem'] not in self.latest_manifest_stems

    def retire_orphaned_name_records(self, candidates):
        """Drops a song first seen without a manifest once a manifest shows it is an older name of a known song."""
        for candidate in candidates:
            name_key = 'name:%s' % candidate['normalized_stem']
            id_record = self.state.songs.get(candidate['song_key'])
            orphan = self.state.songs.get(name_key)
            if not candidate['song_id'] or id_record is None or orphan is None or orphan['status'] == 'retired':
                continue
            # Only the very file the manifest describes; another deployment's file may be another song
            if orphan['deployment'] != candidate['deployment'] or orphan['deployment'] > id_record['deployment']:
                continue
            self.state.remove(name_key)
            self.remove_pending(orphan)
            self.log.info('Retired %s from %s: it is an older name of %s' % (
                orphan['file_name'], orphan['deployment'], id_record['file_name']))

    def select_winners(self, candidates):
        """Keeps the newest candidate per song and per title, so an older revision never reaches the pending folder."""
        def newest(groups):
            return {key: max(group, key=lambda item: (item['deployment'], item['file_name']))
                    for key, group in groups.items()}

        by_song = {}
        for candidate in candidates:
            if not self.deleted_in_latest_manifest(candidate):
                by_song.setdefault(candidate['song_key'], []).append(candidate)
        by_stem = {}
        for candidate in newest(by_song).values():
            by_stem.setdefault(candidate['normalized_stem'], []).append(candidate)
        winners = newest(by_stem).values()
        winner_keys = {candidate['cache_key'] for candidate in winners}
        for candidate in candidates:
            if candidate['cache_key'] not in winner_keys:
                self.skip_superseded(candidate)
        return sorted(winners, key=lambda item: (item['deployment'], item['file_name']))

    def newest_known_deployment(self, candidate):
        record = self.state.songs.get(candidate['song_key'])
        deployments = [owner['deployment'] for _, owner in self.state.owners(candidate['normalized_stem'],
                                                                             candidate['song_key'])]
        if record is not None:
            deployments.append(record['deployment'])
        return max(deployments) if deployments else None

    def skip_superseded(self, candidate):
        """Remembers an older revision; warns only when it arrived after a newer one was already staged."""
        cache_key = candidate['cache_key']
        if cache_key in self.state.scan_cache:
            return
        stat = candidate['stat']
        self.state.scan_cache[cache_key] = dict(fingerprint(stat), sha256=None)
        newest = self.newest_known_deployment(candidate)
        if newest is not None and candidate['deployment'] < newest:
            self.log.warning('skipping %s from %s: deployment %s is newer' % (
                candidate['file_name'], candidate['deployment'], newest))

    def remove_pending(self, record, keep=None, except_keys=()):
        """Removes the pending file of a replaced record, unless it is `keep` (case-only rename) or still owned."""
        pending = self.pending_path(record)
        if not pending.exists():
            return
        if keep is not None and keep.exists() and os.path.samefile(str(pending), str(keep)):
            return
        if self.state.owns_file_name(record['file_name'], except_keys):
            return
        unlink_pending(pending, record, self.state, self.log)

    def can_publish(self, target, records):
        if not target.exists():
            return True
        digest = sha256_of(target)
        if any(record['sha256'] == digest for record in records):
            return True
        self.blocked_stems.add(normalize_key(strip_extension(target.name, '.pro')))
        warn_pending_conflict(target, self.state, self.log)
        return False

    def resolve_duplicate_owners(self):
        """Repairs a state where several songs own one title: the newest keeps it, the others retire."""
        for keys in list(self.state.keys_by_stem.values()):
            active = [(key, self.state.songs[key]) for key in sorted(keys)
                      if self.state.songs[key]['status'] != 'retired']
            if len(active) < 2:
                continue
            winner_key, winner = max(active, key=lambda item: (item[1]['deployment'], item[1]['staged_at_ms']))
            losers = [(key, record) for key, record in active if key != winner_key]
            pending = self.pending_path(winner)
            if winner['status'] == 'staged':
                archive = self.state.archive_path(winner)
                if archive.exists() and (not pending.exists() or sha256_of(pending) != winner['sha256']):
                    if not self.can_publish(pending, (record for _, record in active)):
                        continue
                    atomic_copy(archive, pending)
                    self.log.info('Restored %s to %s from %s' % (winner['file_name'], self.out_dir, archive))
            for _, loser in losers:
                loser.update({'status': 'retired', 'retired_at_ms': now_ms()})
                self.remove_pending(loser, pending, except_keys=())
                self.log.warning('%s from %s and %s from %s owned one title; kept the newer one' % (
                    loser['file_name'], loser['deployment'], winner['file_name'], winner['deployment']))

    def claim_record(self, candidate):
        """Returns (song_key, record). A file staged before its manifest arrived becomes the manifest's song."""
        song_key = candidate['song_key']
        record = self.state.songs.get(song_key)
        if not candidate['song_id']:
            return song_key, record
        name_key = 'name:%s' % candidate['normalized_stem']
        orphan = self.state.songs.get(name_key)
        if orphan is None or orphan['status'] == 'retired' or orphan['deployment'] != candidate['deployment']:
            return song_key, record
        if record is not None and record['deployment'] >= orphan['deployment']:
            return song_key, record
        adopted = dict(orphan, song_key=song_key, song_id=candidate['song_id'])
        if record is not None and record['status'] != 'retired':
            if record['file_name'] != adopted['file_name']:
                self.remove_pending(record, self.pending_path(adopted), except_keys=(song_key, name_key))
        self.state.put(song_key, adopted, previous_key=name_key)
        self.log.info('Matched %s from %s to song ID %s' % (
            adopted['file_name'], adopted['deployment'], candidate['song_id']))
        return song_key, adopted

    def stage_file(self, candidate):
        deployment = candidate['deployment']
        source = candidate['source']
        file_name = candidate['file_name']
        normalized_stem = candidate['normalized_stem']
        song_id = candidate['song_id']
        song_key = candidate['song_key']
        stat = candidate['stat']
        cache_key = candidate['cache_key']
        cached = self.state.scan_cache.get(cache_key)

        song_key, record = self.claim_record(candidate)

        if record is not None:
            if deployment < record['deployment']:
                if cached is None:
                    self.state.scan_cache[cache_key] = dict(fingerprint(stat), sha256=None)
                    self.log.warning('skipping %s from %s: deployment %s is newer' % (
                        file_name, deployment, record['deployment']))
                return False
            if deployment == record['deployment'] and file_name == record['file_name']:
                expected = dict(fingerprint(stat), sha256=record['sha256'])
                if cached == expected:
                    return False
                if sha256_of(source) == record['sha256']:
                    self.state.scan_cache[cache_key] = expected
                    return False

        # Another song owns this title, and so the pending file name: only a newer deployment may take it over.
        owners = self.state.owners(normalized_stem, song_key)
        newer_owners = [owner for _, owner in owners if owner['deployment'] >= deployment]
        if newer_owners:
            if cached is None:
                self.state.scan_cache[cache_key] = dict(fingerprint(stat), sha256=None)
                self.log.warning('skipping %s from %s: another song with this title is in deployment %s' % (
                    file_name, deployment, newer_owners[0]['deployment']))
            return False

        snapshot = stable_snapshot(source, self.state.temp_dir)
        if snapshot is None:
            self.log.warning('%s from %s changed while copying; retrying next run' % (file_name, deployment))
            return False
        temp_path, sha256 = snapshot
        try:
            archive_relpath = pathlib.Path(deployment) / sha256 / file_name
            archive = self.state.staged_dir / archive_relpath
            archive.parent.mkdir(parents=True, exist_ok=True)
            os.replace(str(temp_path), str(archive))
        except BaseException:
            if temp_path.exists():
                temp_path.unlink()
            raise

        target = self.out_dir / file_name
        replaced = [owner for _, owner in owners] + ([record] if record is not None else [])
        if not self.can_publish(target, replaced):
            return False
        if record is not None and record['file_name'] != file_name:
            previous = self.pending_path(record)
            # A case-only rename on a case-insensitive disk: give the existing entry the new case first
            if previous.exists() and target.exists() and os.path.samefile(str(previous), str(target)):
                os.rename(str(previous), str(target))
        atomic_copy(archive, target)

        # Only once the new file is published, let go of what it replaces
        for _, owner in owners:
            owner.update({'status': 'retired', 'retired_at_ms': now_ms()})
            self.remove_pending(owner, target, except_keys=(song_key,))
            self.log.info('Retired %s from %s: %s from %s takes over its title' % (
                owner['file_name'], owner['deployment'], file_name, deployment))
        if record is not None and record['file_name'] != file_name:
            self.remove_pending(record, target, except_keys=(song_key,))

        self.state.put(song_key, {
            'song_key': song_key,
            'song_id': song_id or (record or {}).get('song_id'),
            'file_name': file_name,
            'normalized_stem': normalized_stem,
            'deployment': deployment,
            'sha256': sha256,
            'archive_relpath': str(archive_relpath),
            'source_size': stat.st_size,
            'source_mtime_ns': stat.st_mtime_ns,
            'status': 'staged',
            'staged_at_ms': now_ms(),
            'verified_at_ms': None,
            'workspace_updated_at_ms': None,
            'last_status': None,
        })
        self.state.scan_cache[cache_key] = dict(fingerprint(stat), sha256=sha256)
        self.log.info('Staged %s from %s to %s' % (file_name, deployment, self.out_dir))
        return True

    def reconcile(self):
        pending_names = {normalize_key(record['file_name'])
                         for record in self.state.songs.values() if record['status'] == 'staged'}
        for record in self.state.songs.values():
            pending = self.pending_path(record)
            if record['status'] == 'staged' and not pending.exists():
                archive = self.state.archive_path(record)
                if archive.exists():
                    atomic_copy(archive, pending)
                    self.log.info('Restored %s to %s from %s' % (record['file_name'], self.out_dir, archive))
                else:
                    self.log.warning('cannot restore %s: archive %s is missing' % (record['file_name'], archive))
            elif (record['status'] == 'verified' and normalize_key(record['file_name']) not in pending_names
                  and unlink_pending(pending, record, self.state, self.log)):
                self.log.info('Removed verified %s from %s' % (record['file_name'], self.out_dir))

    def verify_all(self):
        known_stems = self.latest_manifest_stems | {
            record['normalized_stem'] for record in self.state.songs.values() if record['status'] != 'retired'
        }
        verified = []
        for record in sorted(self.state.songs.values(), key=lambda item: item['file_name']):
            if record['status'] != 'staged' or record['normalized_stem'] in self.blocked_stems:
                continue
            stem = strip_extension(record['file_name'], '.pro')
            archive = self.state.archive_path(record)
            if not archive.exists():
                continue  # reconcile() has warned about it
            status, detail, updated_at_ms = classify(self.workspace, self.library, stem, archive, known_stems)
            if status == VERIFIED and self.verify_cmd:
                accepted, reason = self.run_verify_cmd(record, stem)
                if accepted != VERIFIED:
                    status, detail = accepted, reason
            if status == VERIFIED:
                record.update({
                    'status': 'verified',
                    'verified_at_ms': now_ms(),
                    'workspace_updated_at_ms': updated_at_ms,
                    'last_status': VERIFIED,
                })
                verified.append((record, detail))
            elif record.get('last_status') != status:
                record['last_status'] = status
                message = '%s %s: %s' % (status, record['file_name'], detail)
                if status in (DUPLICATE, REJECTED):
                    self.log.warning(message)
                else:
                    self.log.info('Pending: ' + message)
        # Save before unlinking: after a crash in between, reconcile() removes the leftover pending files.
        self.state.save()
        for record, detail in verified:
            unlink_pending(self.pending_path(record), record, self.state, self.log)
            self.log.info('Verified: %s (workspace_updated_at_ms=%d)%s' % (
                record['file_name'], record['workspace_updated_at_ms'], '; ' + detail if detail else ''))

    def report_old_titles(self):
        """Logs the titles that a rename or a removal left in the library, whenever that list changes."""
        latest_titles = self.state.titles_by_deployment.get(self.latest_manifest_deployment)
        if latest_titles is None:
            return
        library_stems = self.workspace.stems(self.library)
        old_titles = {}
        for deployment in sorted(self.state.titles_by_deployment):
            for song_id, title in self.state.titles_by_deployment[deployment].items():
                stem = normalize_key(title)
                if stem in library_stems and stem not in self.latest_manifest_stems:
                    old_titles[stem] = [title, latest_titles.get(song_id)]
        old_titles = [old_titles[stem] for stem in sorted(old_titles)]
        for title, new_title in old_titles:
            if [title, new_title] not in self.state.old_titles:
                self.log.info('Old title: "%s" %s' % (
                    title, 'is now "%s"' % new_title if new_title else 'was removed from the song library'))
        self.state.old_titles = old_titles

    def run_verify_cmd(self, record, stem):
        command = [self.verify_cmd, str(self.state.archive_path(record)), str(self.workspace.db_path), self.library,
                   stem]
        try:
            result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    timeout=VERIFY_CMD_TIMEOUT_SECONDS)
        except (OSError, subprocess.TimeoutExpired) as error:
            return REJECTED, '--verify-cmd failed to run (%s)' % error
        if result.returncode == 0:
            return VERIFIED, ''
        output = result.stdout.decode('utf-8', 'replace').strip()
        return REJECTED, '--verify-cmd exited %d%s' % (result.returncode, (': ' + output) if output else '')


def acknowledge(state, out_dir, log, song, sha256, deployment):
    wanted_stem = normalize_key(strip_extension(song, '.pro'))
    matches = [record for record in state.songs.values() if record['status'] == 'staged' and (
        record.get('song_id') == song or record['normalized_stem'] == wanted_stem)]
    if not matches:
        raise SyncError('no pending song matches "%s"' % song)
    if len(matches) > 1:
        raise SyncError('"%s" matches several pending songs: %s' % (
            song, ', '.join(record['file_name'] for record in matches)))
    record = matches[0]
    if ((sha256 is not None and (not sha256 or not record['sha256'].startswith(sha256.lower())))
            or (deployment is not None and deployment != record['deployment'])):
        raise SyncError('a newer revision was staged for %s; check it before acknowledging' % record['file_name'])
    record.update({'status': 'verified', 'verified_at_ms': now_ms(),
                   'last_status': 'ACKNOWLEDGED'})
    state.save()
    unlink_pending(out_dir / record['file_name'], record, state, log)
    state.save()
    log.info('Acknowledged: %s' % record['file_name'])


# --- CLI ---------------------------------------------------------------------------------------------------------------


class UsageFormatter(argparse.HelpFormatter):
    def add_usage(self, usage, actions, groups, prefix=None):
        return super(UsageFormatter, self).add_usage(usage, actions, groups, 'Usage: ')


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        sys.stderr.write('Error: %s\n' % message)
        sys.exit(1)


def parse_args(argv):
    parser = Parser(
        prog='sync-via-gdrive.sh', formatter_class=UsageFormatter, allow_abbrev=False,
        description='Stages .pro files from SOURCE_DIR deployment folders into OUT_DIR for a manual ProPresenter '
                    'import, and clears them once the workspace database shows the import.')
    parser.add_argument('-s', '--source-dir', help='synced Google Drive folder with YYYY-MM-DD-HH:MM:SS folders')
    parser.add_argument('-o', '--out-dir', '--pending-dir', dest='out_dir', help='pending folder to import from')
    parser.add_argument('-l', '--log-file', help='log file to append to')
    parser.add_argument('--state-dir', help='state folder (default: OUT_DIR sibling "<name>-state")')
    parser.add_argument('--workspace-db', help='ProPresenter 22 workspace-v1.sqlite3, opened read-only')
    parser.add_argument('--workspaces-root', help='folder with exactly one */DocumentStore/workspace-v1.sqlite3')
    parser.add_argument('--library', default=DEFAULT_LIBRARY, help='ProPresenter library (default: %(default)s)')
    parser.add_argument('--verify-cmd', help='extra check: VERIFY_CMD <staged.pro> <db> <library> <title>; 0 = ok')
    parser.add_argument('--ack', metavar='SONG_OR_ID', help='mark a pending song as imported after checking it')
    parser.add_argument('--sha256', help='with --ack: expected staged SHA-256 or prefix')
    parser.add_argument('--deployment', help='with --ack: expected deployment timestamp')
    parser.add_argument('--verify-only', action='store_true',
                        help='check one song; exit 0 VERIFIED, 10 DUPLICATE, 11 OUTDATED, 12 MISSING, '
                             '1 error')
    parser.add_argument('--song', help='with --verify-only: the song title (default: name of --pro-file)')
    parser.add_argument('--pro-file', help='with --verify-only: the .pro file the library should hold')
    args = parser.parse_args(argv)
    if not args.ack and (args.sha256 is not None or args.deployment is not None):
        parser.error('--sha256 and --deployment require --ack')
    return parser, args


def default_state_dir(out_dir):
    return out_dir.parent / ('%s-state' % out_dir.name)


def nearest_existing(path):
    """Returns (nearest existing ancestor, names of the missing folders below it) of a path."""
    current = os.path.realpath(str(path))
    missing = []
    while not os.path.exists(current):
        parent = os.path.dirname(current)
        if parent == current:
            break
        missing.insert(0, os.path.basename(current))
        current = parent
    return current, missing


def is_inside(path, folder):
    """True when path is folder or inside it, by file system identity: symlinks alias, and APFS ignores case."""
    path_base, path_missing = nearest_existing(path)
    folder_base, folder_missing = nearest_existing(folder)
    if not folder_missing:
        current = os.path.realpath(path_base)
        while True:
            if os.path.samefile(current, folder_base):
                return True
            parent = os.path.dirname(current)
            if parent == current:
                return False
            current = parent
    # The folder does not exist yet, so path can only be inside it through the same missing names
    if not os.path.samefile(path_base, folder_base):
        return False
    return [normalize_key(name) for name in path_missing[:len(folder_missing)]] == [
        normalize_key(name) for name in folder_missing]


def validate_log_file(args):
    if not args.log_file:
        return
    log_file = pathlib.Path(args.log_file)
    protected = (args.source_dir, args.out_dir, args.state_dir, args.workspace_db, args.workspaces_root)
    for path in protected:
        if path and (is_inside(log_file, path) or is_inside(log_file.parent, path)):
            raise SyncError('--log-file must be outside %s' % path)


def check_writable_dir(path, label):
    if not path.is_dir():
        raise SyncError('%s does not exist: %s' % (label, path))
    if not os.access(str(path), os.W_OK | os.X_OK):
        raise SyncError('%s is not writable: %s' % (label, path))


def run_verify_only(args, log):
    if args.verify_cmd is not None:
        raise SyncError('--verify-only cannot be combined with --verify-cmd')
    if not args.pro_file or not os.path.isfile(args.pro_file):
        raise SyncError('--verify-only needs an existing --pro-file')
    if not (args.workspace_db or args.workspaces_root):
        raise SyncError('--verify-only needs --workspace-db or --workspaces-root')
    try:
        workspace = Workspace(resolve_workspace_db(args.workspace_db, args.workspaces_root))
    except WorkspaceClosed:
        raise SyncError('ProPresenter is closed; open it and try again')
    pro_file = pathlib.Path(args.pro_file)
    try:
        status, detail, updated_at_ms = classify(
            workspace, args.library, args.song or strip_extension(pro_file.name, '.pro'), pro_file)
    finally:
        workspace.close()
    suffix = ' (workspace_updated_at_ms=%d)' % updated_at_ms if updated_at_ms is not None else ''
    print('%s%s%s' % (status, suffix, (': ' + detail) if detail else ''))
    return EXIT_CODES.get(status, 1)


def run_sync(args, log):
    out_dir = pathlib.Path(args.out_dir)
    state_dir = pathlib.Path(args.state_dir)
    folders = [('out directory', out_dir), ('state directory', state_dir)]
    if not args.ack:
        source_dir = pathlib.Path(args.source_dir)
        if not source_dir.is_dir() or not os.access(str(source_dir), os.R_OK | os.X_OK):
            raise SyncError('source directory does not exist or is not readable: %s' % source_dir)
    if args.source_dir:
        folders.insert(0, ('source directory', pathlib.Path(args.source_dir)))
    # Checked before anything is created: overlapping folders would stage into, or delete from, Google Drive
    for index, (label, folder) in enumerate(folders):
        for other_label, other in folders[index + 1:]:
            if is_inside(folder, other) or is_inside(other, folder):
                raise SyncError('%s and %s must not overlap: %s, %s' % (label, other_label, folder, other))
    check_writable_dir(out_dir, 'out directory')
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise SyncError('cannot create state directory %s (%s)' % (state_dir, error))
    check_writable_dir(state_dir, 'state directory')

    lock_handle = open(str(state_dir / 'sync.lock'), 'a')
    try:
        try:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError):
            if args.ack:
                raise SyncError('another sync run is active; run --ack again in a moment')
            log.info('Skipped: another sync run is active')
            return 0

        state = State(state_dir, out_dir)
        if args.ack:
            acknowledge(state, out_dir, log, args.ack, args.sha256, args.deployment)
            return 0

        workspace = None
        if args.workspace_db or args.workspaces_root:
            try:
                workspace = Workspace(resolve_workspace_db(args.workspace_db, args.workspaces_root))
                state.notices.discard(CLOSED_NOTICE)
            except WorkspaceClosed:
                if CLOSED_NOTICE not in state.notices:
                    state.notices.add(CLOSED_NOTICE)
                    log.info('Waiting: ProPresenter is closed; imports are checked once it is open')
            except (OSError, SyncError, sqlite3.Error) as error:
                log.error('workspace verification skipped: %s' % error)
        syncer = Syncer(args, log, state, workspace)
        try:
            try:
                syncer.stage_all()
            except OSError as error:
                state.save()
                log.error('staging stopped: %s' % error)
                return 1
            syncer.reconcile()
            state.save()
            if workspace is not None:
                try:
                    syncer.verify_all()
                    syncer.report_old_titles()
                    state.save()
                except sqlite3.Error as error:
                    state.save()
                    # ProPresenter may quit between opening the database and reading it; the next run waits
                    if not workspace.is_closed():
                        log.error('workspace verification failed: %s' % error)
        finally:
            if workspace is not None:
                workspace.close()
        return 1 if log.errors else 0
    finally:
        lock_handle.close()


def main(argv):
    parser, args = parse_args(argv)
    if not args.verify_only:
        missing = [flag for flag, value in (('--source-dir', args.source_dir), ('--out-dir', args.out_dir),
                                            ('--log-file', args.log_file)) if not value and not (
            args.ack and flag == '--source-dir')]
        if missing:
            parser.print_usage(sys.stderr)
            sys.stderr.write('Error: %s must be provided.\n' % ', '.join(missing))
            return 1
    if args.out_dir and not args.state_dir:
        args.state_dir = default_state_dir(pathlib.Path(args.out_dir))
    try:
        validate_log_file(args)
    except (SyncError, OSError) as error:
        sys.stderr.write('Error: %s\n' % error)
        return 1
    log = Log(args.log_file)
    try:
        log.write('Script started at %s' % timestamp())
    except OSError as error:
        sys.stderr.write('Error: cannot append to the log file %s (%s)\n' % (args.log_file, error))
        return 1
    try:
        return run_verify_only(args, log) if args.verify_only else run_sync(args, log)
    except (SyncError, OSError, sqlite3.Error, ValueError) as error:
        log.error(str(error))
        return 1
    finally:
        try:
            log.write('Script finished at %s' % timestamp())
        except OSError:
            pass


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
