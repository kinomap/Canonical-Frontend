"""RAM pre-fetch for the TV bridge (Samsung Orsay seamless prestart).

ZERO MEDIA ON VPS1/VPS2 stays intact: the bytes travel Media Node -> this PC (RAM only, never written to disk) -> LAN -> TV.

The Orsay AVPlay has its own HTTP stack with no cache shared with the page, so warming from the TV page is wasted. Here the
PC downloads the head of the pre-roll and of the film in the background; when AVPlay asks for it the bridge answers
from RAM at LAN speed and continues from the node right after the buffered head.

Hard limits: at most one buffer per role, ``ad`` <= 16 MiB, ``film`` <= 8 MiB, 24 MiB in total; every buffer is freed on
a new warm of the same role, ``clear``, ``drop_streams``, key reset and ``stop``.
"""
import re
import threading
import time
from collections import deque

import httpx

MIB = 1024 * 1024
WARM_LIMITS = {'ad': 16 * MIB, 'film': 8 * MIB}
WARM_TOTAL_LIMIT = 24 * MIB
WARM_READY_BYTES = 3 * MIB          # the TV may start when this much (or the whole file) is in RAM
WARM_WAIT_LIMIT = 120.0             # a cold torrent is retried for this long
WARM_RETRY_DELAY = 2.0
WARM_SERVE_WAIT = 4.0               # AVPlay waits this long for bytes that are still arriving
WARM_CHUNK = 64 * 1024
DIAG_LIMIT = 600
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

    @property
    def target(self):
        """How many head bytes this entry is going to hold when it is done."""
        return min(self.limit, self.total) if self.total else self.limit

    def snapshot(self):
        with self.cond:
            size = len(self.data)
            total = self.total
            ready = bool(total) and self.status in (200, 206) and size >= min(WARM_READY_BYTES, total) and size > 0
            error = None if ready else self.error
            return {'bytes': size, 'total': total, 'ready': ready, 'done': self.done, 'error': error, 'status': self.status}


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
                total += len(entry.data)
        return total

    @staticmethod
    def _cancel(entry):
        entry.cancelled.set()
        response = entry.response
        if response is not None:
            try:
                response.close()
            except Exception:
                pass
        with entry.cond:
            entry.data = bytearray()   # the RAM goes back at once
            entry.done = True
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
                    if len(entry.data) >= want:
                        break
            with entry.cond:
                if len(entry.data) < want and not entry.cancelled.is_set():
                    entry.error = 'short'
                    return 'retry'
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
    def plan(entry, range_header):
        """(status, start, end) of a request that can start from RAM, else None."""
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
        if end < start or start >= entry.target:
            return None   # beyond the warmed head: the plain proxy serves it
        return 206, start, end

    @staticmethod
    def wait_for(entry, position, limit=WARM_SERVE_WAIT):
        """True when RAM holds the byte at ``position`` (waiting for the download if it is still running)."""
        end = time.monotonic() + limit
        with entry.cond:
            while len(entry.data) <= position and not entry.done and not entry.cancelled.is_set():
                left = end - time.monotonic()
                if left <= 0:
                    break
                entry.cond.wait(left)
            return len(entry.data) > position

    @staticmethod
    def read(entry, position, wanted):
        with entry.cond:
            return bytes(entry.data[position:position + wanted])


class DiagLog:
    """Ring buffer of TV-side player events (no URLs, no tokens) for the live Orsay diagnostics."""

    def __init__(self, limit=DIAG_LIMIT):
        self._lock = threading.Lock()
        self._events = deque(maxlen=limit)

    def add(self, raw):
        if not isinstance(raw, list):
            return 0
        added = 0
        with self._lock:
            for item in raw[:100]:
                if not isinstance(item, dict):
                    continue
                name = item.get('e')
                at = item.get('t')
                if not isinstance(name, str) or not EVENT_RE.match(name) or isinstance(at, bool) or not isinstance(at, (int, float)):
                    continue
                detail = item.get('d')
                detail = re.sub(r'https?://\S+', '[url]', str(detail))[:120] if detail is not None else ''
                self._events.append({'t': int(at), 'e': name, 'd': detail})
                added += 1
        return added

    def events(self):
        with self._lock:
            return list(self._events)

    def clear(self):
        with self._lock:
            self._events.clear()
