"""RAM pre-fetch for the TV bridge (Samsung Orsay seamless prestart).

ZERO MEDIA ON VPS1/VPS2 stays intact: the bytes travel Media Node -> this PC (RAM only, never written to disk) -> LAN -> TV.

The Orsay AVPlay has its own HTTP stack with no cache shared with the page, so warming from the TV page is wasted. Here the
PC downloads the head of the pre-roll and of the film in the background; when AVPlay asks for it the bridge answers
from RAM at LAN speed and continues from the node right after the buffered head.

0.3.6: a stage is "ready" only when AVPlay can really start without buffering: at least ``WARM_READY_BYTES`` (8 MiB, or
the whole head of a smaller file) are in RAM AND, for a file longer than the head, its last ``WARM_TAIL_BYTES`` (the MP4
``moov`` / MKV ``Cues`` that AVPlay seeks to right after opening) are in RAM too. ``HEAD`` requests and ranges inside the
head or the tail are answered from RAM without a round trip to the node.

Hard limits: at most one buffer per role, ``ad`` <= 16 MiB, ``film`` <= 16 MiB (+ <= 512 KiB tail each), 32 MiB of heads in
total; every buffer is freed on a new warm of the same role, ``clear``, ``drop_streams``, key reset and ``stop``.
"""
import logging
import re
import threading
import time
from collections import deque

import httpx

MIB = 1024 * 1024
KIB = 1024
WARM_LIMITS = {'ad': 16 * MIB, 'film': 16 * MIB}
WARM_TOTAL_LIMIT = 32 * MIB
WARM_READY_BYTES = 8 * MIB          # the TV may start when this much (or the whole head of a smaller file) is in RAM
WARM_TAIL_BYTES = 512 * KIB         # the end of a long file (MP4 moov / MKV Cues + SeekHead) is kept in RAM as well
WARM_TAIL_AFTER = 256 * KIB         # the tail is asked for once this much of the head arrived (in parallel with the head)
WARM_WAIT_LIMIT = 120.0             # a cold torrent is retried for this long
WARM_RETRY_DELAY = 2.0
WARM_SERVE_WAIT = 4.0               # AVPlay waits this long for bytes that are still arriving
WARM_CHUNK = 64 * 1024
DIAG_LIMIT = 600
DIAG_LOG = logging.getLogger('kinosota.tv_diag')
MEDIA_ID_RE = re.compile(r'^[A-Za-z0-9_\-]{8,40}$')
RANGE_ONE_RE = re.compile(r'^bytes=(\d+)-(\d*)$')
EVENT_RE = re.compile(r'^[a-z0-9_]{1,40}$')


class WarmEntry:
    def __init__(self, media_id, role, limit):
        self.media_id = media_id
        self.role = role
        self.limit = limit
        self.cond = threading.Condition()
        self.data = bytearray()
        self.status = 0
        self.total = None
        self.content_type = 'video/mp4'
        self.etag = ''
        self.last_modified = ''
        self.error = None
        self.done = False
        self.cancelled = threading.Event()
        self.response = None
        self.thread = None
        # the last bytes of a file longer than the head (moov / Cues), fetched by a second, short request
        self.tail = bytearray()
        self.tail_start = None
        self.tail_done = False
        self.tail_error = None
        self.tail_response = None
        self.tail_thread = None

    @property
    def target(self):
        """How many head bytes this entry is going to hold when it is done."""
        return min(self.limit, self.total) if self.total else self.limit

    @property
    def tail_wanted(self):
        """A ranged file longer than the head: AVPlay will seek to its end right after opening it."""
        return bool(self.total) and self.status == 206 and self.total > self.limit

    def _ready_locked(self):
        size = len(self.data)
        total = self.total
        if not total or self.status not in (200, 206) or size <= 0:
            return False
        if size < min(WARM_READY_BYTES, self.target):
            return False
        # the tail is part of "ready" while it is being fetched; a tail that could not be fetched is served by the node
        return not self.tail_wanted or self.tail_done

    def snapshot(self):
        with self.cond:
            size = len(self.data)
            ready = self._ready_locked()
            error = None if ready else self.error
            tail = len(self.tail) if self.tail_done and self.tail_error is None else 0
            return {'bytes': size, 'total': self.total, 'ready': ready, 'done': self.done, 'error': error, 'status': self.status,
                    'tail': tail}


class MediaBuffer:
    """Owns the warm entries of one bridge. Thread safe."""

    def __init__(self, bridge, clock=time.monotonic, sleep=time.sleep):
        self.bridge = bridge
        self.clock = clock
        self.sleep = sleep
        self._lock = threading.RLock()
        self._entries = {}   # role -> WarmEntry

    # ----- control -----
    def start(self, media_id, role):
        """Begin (or keep) the pre-fetch of a registered media id. Returns the entry, or None when refused."""
        limit = WARM_LIMITS.get(role)
        if not limit or not isinstance(media_id, str) or not MEDIA_ID_RE.match(media_id):
            return None
        url = self.bridge.registry.lookup(media_id)   # only ids the bridge itself registered: no SSRF
        if not url or self.bridge._http is None:
            return None
        with self._lock:
            current = self._entries.get(role)
            if current is not None and current.media_id == media_id and not current.cancelled.is_set() and not (current.error and current.done):
                return current
            if current is not None:
                self._entries.pop(role, None)
                self._cancel(current)
            others = sum(e.limit for r, e in self._entries.items() if r != role)
            if others + limit > WARM_TOTAL_LIMIT:
                return None
            entry = WarmEntry(media_id, role, limit)
            self._entries[role] = entry
            entry.thread = threading.Thread(target=self._run, args=(entry, url), name='kinosota-tv-warm-' + role, daemon=True)
            entry.thread.start()
            return entry

    def status(self, media_id):
        entry = self.get(media_id)
        if entry is None:
            return {'bytes': 0, 'total': None, 'ready': False, 'done': False, 'error': 'not_warming', 'status': 0}
        return entry.snapshot()

    def get(self, media_id):
        with self._lock:
            for entry in self._entries.values():
                if entry.media_id == media_id and not entry.cancelled.is_set():
                    return entry
        return None

    def clear(self, role=None):
        with self._lock:
            roles = [role] if role else list(self._entries)
            for name in roles:
                entry = self._entries.pop(name, None)
                if entry is not None:
                    self._cancel(entry)

    @property
    def held_bytes(self):
        with self._lock:
            entries = list(self._entries.values())
        total = 0
        for entry in entries:
            with entry.cond:
                total += len(entry.data) + len(entry.tail)
        return total

    @staticmethod
    def _cancel(entry):
        entry.cancelled.set()
        for response in (entry.response, entry.tail_response):
            if response is not None:
                try:
                    response.close()
                except Exception:
                    pass
        with entry.cond:
            entry.data = bytearray()   # the RAM goes back at once
            entry.tail = bytearray()
            entry.done = True
            entry.tail_done = True
            entry.cond.notify_all()

    # ----- download thread -----
    def _run(self, entry, url):
        deadline = self.clock() + WARM_WAIT_LIMIT
        while not entry.cancelled.is_set():
            outcome = self._attempt(entry, url)
            if outcome == 'ok' or entry.cancelled.is_set():
                break
            if outcome == 'fatal' or self.clock() >= deadline:
                break
            self.sleep(WARM_RETRY_DELAY)   # a cold torrent answers 5xx while the node is still preparing it
        with entry.cond:
            if entry.error is None and not entry.data and not entry.cancelled.is_set():
                entry.error = 'no_data'
            entry.done = True
            entry.cond.notify_all()

    def _attempt(self, entry, url):
        http = self.bridge._http
        if http is None:
            return 'fatal'
        headers = {'Accept-Encoding': 'identity', 'Range': 'bytes=0-%d' % (entry.limit - 1)}
        try:
            response = http.send(http.build_request('GET', url, headers=headers), stream=True)
        except httpx.HTTPError:
            with entry.cond:
                entry.error = 'upstream_unavailable'
            return 'retry'
        entry.response = response
        try:
            status = response.status_code
            if status not in (200, 206):
                with entry.cond:
                    entry.status = status
                    entry.error = 'http_%d' % status
                return 'fatal' if 400 <= status < 500 and status not in (408, 425, 429) else 'retry'
            total = None
            if status == 206:
                match = re.match(r'^bytes (\d+)-(\d+)/(\d+)$', response.headers.get('content-range', ''))
                if not match or int(match.group(1)) != 0:
                    with entry.cond:
                        entry.status = status
                        entry.error = 'bad_range'
                    return 'fatal'
                total = int(match.group(3))
            elif response.headers.get('content-length', '').isdigit():
                total = int(response.headers['content-length'])
            if not total:
                with entry.cond:
                    entry.status = status
                    entry.error = 'size_unknown'
                return 'fatal'
            with entry.cond:
                entry.status = status
                entry.total = total
                entry.error = None
                entry.content_type = response.headers.get('content-type') or 'video/mp4'
                entry.etag = response.headers.get('etag', '')
                entry.last_modified = response.headers.get('last-modified', '')
                entry.data = bytearray()
                entry.cond.notify_all()
            want = min(entry.limit, total)
            for chunk in self._chunks(response):
                if entry.cancelled.is_set():
                    return 'ok'
                with entry.cond:
                    room = want - len(entry.data)
                    if room <= 0:
                        break
                    entry.data += chunk[:room]
                    entry.cond.notify_all()
                    have = len(entry.data)
                if have >= min(WARM_TAIL_AFTER, want):
                    self._start_tail(entry, url)
                if have >= want:
                    break
            with entry.cond:
                if len(entry.data) < want and not entry.cancelled.is_set():
                    entry.error = 'short'
                    return 'retry'
            self._start_tail(entry, url)
            return 'ok'
        except (httpx.HTTPError, httpx.StreamError, OSError):
            with entry.cond:
                entry.error = 'interrupted'
            return 'retry'
        finally:
            entry.response = None
            try:
                response.close()
            except Exception:
                pass

    # ----- tail (moov / Cues) -----
    def _start_tail(self, entry, url):
        """Once per entry: fetch the last WARM_TAIL_BYTES of a ranged file longer than the head, next to the head."""
        with entry.cond:
            if entry.tail_thread is not None or entry.cancelled.is_set() or not entry.tail_wanted:
                return
            entry.tail_start = max(entry.limit, entry.total - WARM_TAIL_BYTES)
            entry.tail_thread = threading.Thread(target=self._run_tail, args=(entry, url), name='kinosota-tv-tail-' + entry.role, daemon=True)
        entry.tail_thread.start()

    def _run_tail(self, entry, url):
        deadline = self.clock() + WARM_WAIT_LIMIT
        try:
            while not entry.cancelled.is_set():
                outcome = self._attempt_tail(entry, url)
                if outcome in ('ok', 'fatal') or entry.cancelled.is_set() or self.clock() >= deadline:
                    break
                self.sleep(WARM_RETRY_DELAY)
        finally:
            with entry.cond:
                if len(entry.tail) < entry.total - entry.tail_start:
                    entry.tail = bytearray()          # a partial tail is never served
                    entry.tail_error = entry.tail_error or 'no_data'
                entry.tail_done = True
                entry.cond.notify_all()

    def _attempt_tail(self, entry, url):
        http = self.bridge._http
        if http is None:
            return 'fatal'
        start, last = entry.tail_start, entry.total - 1
        headers = {'Accept-Encoding': 'identity', 'Range': 'bytes=%d-%d' % (start, last)}
        try:
            response = http.send(http.build_request('GET', url, headers=headers), stream=True)
        except httpx.HTTPError:
            with entry.cond:
                entry.tail_error = 'upstream_unavailable'
            return 'retry'
        entry.tail_response = response
        try:
            status = response.status_code
            if status != 206:
                with entry.cond:
                    entry.tail_error = 'http_%d' % status
                transient = status >= 500 or status in (408, 425, 429)
                return 'retry' if transient else 'fatal'
            match = re.match(r'^bytes (\d+)-(\d+)/(\d+)$', response.headers.get('content-range', ''))
            if not match or int(match.group(1)) != start or int(match.group(3)) != entry.total:
                with entry.cond:
                    entry.tail_error = 'bad_range'
                return 'fatal'
            want = entry.total - start
            buf = bytearray()
            for chunk in self._chunks(response):
                if entry.cancelled.is_set():
                    return 'fatal'
                buf += chunk[:want - len(buf)]
                if len(buf) >= want:
                    break
            if len(buf) < want:
                with entry.cond:
                    entry.tail_error = 'short'
                return 'retry'
            with entry.cond:
                if entry.cancelled.is_set():
                    return 'fatal'
                entry.tail = buf
                entry.tail_error = None
                entry.cond.notify_all()
            return 'ok'
        except (httpx.HTTPError, httpx.StreamError, OSError):
            with entry.cond:
                entry.tail_error = 'interrupted'
            return 'retry'
        finally:
            entry.tail_response = None
            try:
                response.close()
            except Exception:
                pass

    @staticmethod
    def _chunks(response):
        if response.is_stream_consumed:   # a transport that already buffered the answer (tests)
            data = response.content
            for start in range(0, len(data), WARM_CHUNK):
                yield data[start:start + WARM_CHUNK]
            return
        yield from response.iter_raw(WARM_CHUNK)

    # ----- serving -----
    @staticmethod
    def describe(entry, range_header):
        """(status, start, end) for any valid single range of a warmed file (``HEAD`` answers), else None."""
        total = entry.total
        if not total or entry.status not in (200, 206) or entry.cancelled.is_set():
            return None
        if not range_header:
            return 200, 0, total - 1
        match = RANGE_ONE_RE.match(range_header.strip())
        if not match:
            return None
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else total - 1
        if start >= total:
            return 416, start, end
        end = min(end, total - 1)
        if end < start:
            return None
        return 206, start, end

    @staticmethod
    def plan(entry, range_header):
        """(status, start, end) of a request that can start from RAM (inside the head or the tail), else None."""
        described = MediaBuffer.describe(entry, range_header)
        if described is None or described[0] == 416:
            return described
        start = described[1]
        if start < entry.target or MediaBuffer.in_tail(entry, start):
            return described
        return None   # between the head and the tail: the plain proxy serves it

    @staticmethod
    def in_tail(entry, position):
        """The tail covers ``position`` (it may still be arriving)."""
        with entry.cond:
            if entry.tail_start is None or position < entry.tail_start or position >= (entry.total or 0):
                return False
            return not (entry.tail_done and entry.tail_error is not None)

    @staticmethod
    def wait_for(entry, position, limit=WARM_SERVE_WAIT):
        """True when RAM holds the byte at ``position`` (waiting for the download if it is still running)."""
        end = time.monotonic() + limit
        with entry.cond:
            if position >= entry.target and entry.tail_start is not None and position >= entry.tail_start:
                while not entry.tail_done and not entry.cancelled.is_set():
                    left = end - time.monotonic()
                    if left <= 0:
                        break
                    entry.cond.wait(left)
                return entry.tail_error is None and position - entry.tail_start < len(entry.tail)
            while len(entry.data) <= position and not entry.done and not entry.cancelled.is_set():
                left = end - time.monotonic()
                if left <= 0:
                    break
                entry.cond.wait(left)
            return len(entry.data) > position

    @staticmethod
    def read(entry, position, wanted):
        with entry.cond:
            if position >= len(entry.data) and entry.tail_start is not None and position >= entry.tail_start:
                offset = position - entry.tail_start
                return bytes(entry.tail[offset:offset + wanted])
            return bytes(entry.data[position:position + wanted])


PC_EVENTS_PER_SESSION = 200   # http_media lines per Play: the ring stays the TV's


class DiagLog:
    """Ring buffer of TV-side player events (no URLs, no tokens) for the live Orsay diagnostics."""

    def __init__(self, limit=DIAG_LIMIT, clock=time.monotonic):
        self._lock = threading.Lock()
        self._events = deque(maxlen=limit)
        self._clock = clock
        self._offset = None    # PC ms - TV ms of the last batch: PC-side events (http_media) land on the TV's timeline
        self._last_t = 0
        self._pc_count = 0

    def add(self, raw):
        if not isinstance(raw, list):
            return 0
        added = 0
        accepted = []
        with self._lock:
            for item in raw[:100]:
                if not isinstance(item, dict):
                    continue
                name = item.get('e')
                at = item.get('t')
                if not isinstance(name, str) or not EVENT_RE.match(name) or isinstance(at, bool) or not isinstance(at, (int, float)):
                    continue
                detail = item.get('d')
                detail = _clean_detail(detail) if detail is not None else ''
                event = {'t': int(at), 'e': name, 'd': detail}
                self._events.append(event)
                accepted.append(event)
                added += 1
                if name == 'click_play':
                    self._pc_count = 0
            if accepted:
                self._last_t = accepted[-1]['t']
                self._offset = int(self._clock() * 1000) - self._last_t
        if accepted:
            DIAG_LOG.info('tv +%d: %s', len(accepted), ' '.join(_compact(e) for e in accepted)[:1500])
        return added

    def note(self, name, detail=''):
        """A PC-side event (0.3.7: ``http_media``) on the TV's timeline, mapped through the last batch's clock offset."""
        if not isinstance(name, str) or not EVENT_RE.match(name):
            return False
        with self._lock:
            if self._pc_count >= PC_EVENTS_PER_SESSION:
                return False
            self._pc_count += 1
            at = int(self._clock() * 1000) - self._offset if self._offset is not None else self._last_t
            event = {'t': int(at), 'e': name, 'd': _clean_detail(detail), 'pc': True}
            self._events.append(event)
        DIAG_LOG.info('pc: %s', _compact(event))
        return True

    def events(self):
        with self._lock:
            return [{k: v for k, v in e.items() if k != 'pc'} for e in self._events]

    @staticmethod
    def sessions(events):
        """0.3.7: the timeline split at every ``click_play`` (the TV's clock restarts there); PC events sorted in."""
        groups = [[]]
        for event in events:
            if event['e'] == 'click_play' and groups[-1]:
                groups.append([])
            groups[-1].append(event)
        return [sorted(g, key=lambda e: e['t']) for g in groups if g]

    def text(self, header=''):
        """The timeline as plain text for the clipboard / the PC log: one event per line, ms relative to the start of its
        session (the ``click_play`` that opened it; the first event before any), one separator line per Play."""
        events = self.events()
        lines = [header] if header else []
        if not events:
            lines.append('(no TV events yet: start a film on the TV, then copy again)')
            return '\n'.join(lines)
        groups = self.sessions(events)
        for number, group in enumerate(groups, 1):
            if group[0]['e'] == 'click_play':
                lines.append('--- #%d %s ---' % (number, group[0].get('d') or 'click_play'))
            base = group[0]['t']
            previous = base
            for event in group:
                lines.append('%8d  %+7d  %-22s %s' % (event['t'] - base, event['t'] - previous, event['e'], event['d']))
                previous = event['t']
        return '\n'.join(lines)

    def clear(self):
        with self._lock:
            self._events.clear()
            self._pc_count = 0


_SECRET_RE = re.compile(r'(?i)(token|key|sig|signature|auth|password|session)=[^&\s|]+')
_LONG_ID_RE = re.compile(r'[A-Za-z0-9_\-.]{32,}')


def _clean_detail(detail):
    """No URLs, no tokens, no opaque ids in the diagnostics (they are copied to the clipboard and written to the log)."""
    text = re.sub(r'https?://\S+', '[url]', str(detail))
    text = re.sub(r'/tv/[^\s|]+', '[url]', text)
    text = _SECRET_RE.sub(lambda m: m.group(1) + '=[x]', text)
    text = _LONG_ID_RE.sub('[id]', text)
    return text[:120]


def _compact(event):
    return '%s@%d%s' % (event['e'], event['t'], ('[' + event['d'] + ']') if event['d'] else '')
