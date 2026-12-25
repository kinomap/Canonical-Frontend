"""0.4.9 (TZ playback-resilience-all-players): a film never closes silently in the middle.

Pure logic shared by the app window (``app.py``) and the site launch player (``direct.py``) for every source
(KINOSOTA Telegram film and series episode, torrent, site deeplink) and both engines (in-window cinema surface,
external mpv window):

- ``PlaybackMonitor`` samples the engine while the film plays (position, duration, pause, cache, tracks) and
  notices a stall: the clock stands still although the viewer did not pause it.
- ``end_kind`` tells the real end of a film from an early end-of-file, an error or a stall. mpv reports a dropped
  media connection as an ordinary end-of-file (exit code 0 / ``END_EOF``), so the last known position against the
  known duration decides; the age of the launch no longer matters (the old 120 s window is gone).
- ``RecoveryBudget`` bounds the reconnects: exponential backoff, at most ``MAX_ATTEMPTS`` inside ``WINDOW_S``,
  and a fresh budget once the film played ``HEALTHY_S`` without trouble, so a long film survives every drop.
- ``ResumePoint`` reopens the film at the same second with the same audio and subtitle track. A damaged spot
  (the same second fails again and again, e.g. a broken ``.ts`` packet) is stepped over instead of looping on it.
- 0.4.11 (playback-recovery-061, DESK-1a/1c): a seek is one ``SeekOperation`` bounded by ``SEEK_LIMIT_S`` from the
  command (no separate 22 s kill, a single ``time-pos`` change never moves the deadline, no endless wait); its
  target is reopened exactly (no -3 s / +10 s) and the viewer's pause and volume come back before the film plays.
- ``log_close`` writes why playback closed at WARNING level; never a URL, a token or a stream id.
"""
import logging
import math
import re
import time
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from .api import ApiError

log = logging.getLogger('kinosota.playback')

EARLY_EOF_MARGIN_S = 45.0   # An end-of-file earlier than this before the known duration is a broken stream.
MIN_PLAYED_S = 1.0          # Unknown duration: a stream that played at least this long and stops was cut.
RESUME_PROGRESS_S = 3.0     # Unknown duration: a reopened stream that ends again without this progress has ended.
STALL_S = 75.0              # Not paused, clock frozen this long -> reconnect (beyond mpv's own 60 s network timeout).
# 0.4.11 (DESK-1a): 0.4.10 reopened a seek that had not landed after 22 s, earlier than the 40 s of the stream node
# and the 60 s of mpv, and so cut seeks the server would still have delivered (26/39/41 s); 0.4.9 waited forever. A
# seek is now one operation from the viewer's command: it ends when it lands, when an answer is final, or at
# SEEK_LIMIT_S with a managed exit. Reconnects inside it (mpv's own 60 s network timeout, a cut stream) keep its
# original deadline; only a new viewer target (a jump of more than SEEK_NEW_TARGET_S while seeking) is a new command.
SEEK_LIMIT_S = 75.0
SEEK_NEW_TARGET_S = 2.0
SAMPLE_S = 2.0              # How often the monitor reads the engine while a film plays.
# 0.4.11: Window (check_process) and Direct (_watch) ask the monitor on a 1 s QTimer tick. seek_expired() answers on
# the last tick before the deadline, so the managed exit is never up to a tick after it (06b on 5c9d63f: 75.23 s and
# 75.55 s after the command).
WATCH_S = 1.0
MAX_ATTEMPTS = 6            # Reconnects inside WINDOW_S before the viewer gets an error.
WINDOW_S = 900.0
HEALTHY_S = 120.0           # Played this long after a reconnect: earlier failures are forgotten.
BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
RESUME_REWIND_S = 3.0       # Reopen a little before the last known second: nothing is skipped.
STUCK_TOLERANCE_S = 5.0     # A failure this close to the previous resume point did not get past the spot.
SKIP_STEP_S = 10.0          # ...after two such failures the film continues this much further on.
VIEWER_QUIT_EXIT_CODE = 10  # External mpv: «q» / window ✕ quit with this code, never mistaken for an end-of-file.
REFRESH_FROM_ATTEMPT = 2    # A reused stream URL failed once: later reconnects ask for a fresh ticket / lease.

PROPERTIES = ('time-pos', 'duration', 'pause', 'paused-for-cache', 'aid', 'sid', 'idle-active', 'seeking', 'volume')
NORMAL_ENDS = frozenset({'finished', 'quit', 'stopped', 'signal'})
SEEK_TIMEOUT = 'seek_timeout'  # 0.4.11: a seek without a result after SEEK_LIMIT_S: managed exit, never a silent loop.
RECOVERABLE = frozenset({'early_eof', 'error', 'stall', 'idle', 'lease_lost'})
# A reconnect attempt that could not start (network, node, 5xx, 429, a slot still held: 409) counts and the next
# one follows; these answers end it at once (bad request, signed out, no PRO, the title / link is gone).
FINAL_RECOVERY_STATUSES = frozenset({400, 401, 403, 404, 410, 422})
STREAM_EXPIRY_MARGIN_S = 60.0


def recovery_retryable(error):
    if isinstance(error, RuntimeError) and str(error) == 'Cancelled':
        return False
    if isinstance(error, ApiError):
        return error.status not in FINAL_RECOVERY_STATUSES
    return True


def engine_end_reason(engine):
    """The engine's own end reason ('eof' / 'quit' / 'error' / 'signal'), None when it cannot tell."""
    reason = getattr(engine, 'end_reason', None)
    try:
        return reason() if callable(reason) else None
    except Exception:
        return None


def read_engine(engine):
    """Every monitored mpv property of the engine (None for each one it cannot answer).

    0.4.10: an engine whose core pushes these values (``observed_values``, the in-window cinema) is read from that
    cache: not a single synchronous mpv call on the thread that paints the picture."""
    observed = getattr(engine, 'observed_values', None)
    if callable(observed):
        try:
            cached = observed(PROPERTIES)
        except Exception:
            cached = None
        if isinstance(cached, dict):
            return {name: cached.get(name) for name in PROPERTIES}
    values = {}
    for name in PROPERTIES:
        try:
            values[name] = engine.property(name)
        except Exception:  # A closing engine / IPC timeout: no value this time.
            values[name] = None
    return values


def stream_expired(meta, now=None, margin=STREAM_EXPIRY_MARGIN_S):
    """A launch's stream ticket (``stream_expires_at``, ISO 8601) is over or about to be: ask for a fresh one."""
    raw = meta.get('stream_expires_at') if isinstance(meta, dict) else None
    if not isinstance(raw, str) or not raw.strip():
        return False
    try:
        expires = datetime.fromisoformat(raw.strip().replace('Z', '+00:00'))
    except ValueError:
        return False
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    now = now or datetime.now(timezone.utc)
    return (expires - now).total_seconds() <= margin


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return value if math.isfinite(value) and value >= 0 else None


def _track(value):
    """mpv ``aid`` / ``sid``: a track number, ``'no'`` (switched off) or None (unknown / auto)."""
    if value is False or value == 'no':
        return 'no'
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and 0 < value < 1000:
        return value
    if isinstance(value, str) and value.isdigit() and 0 < int(value) < 1000:
        return int(value)
    return None


@dataclass(frozen=True)
class Snapshot:
    """What the engine last said about the film; positions in seconds."""
    position: float | None = None
    duration: float | None = None
    paused: bool = False
    buffering: bool = False
    aid: object = None
    sid: object = None
    idle: bool = False
    seeking: bool = False
    sampled_at: float = 0.0
    seek_target: float | None = None  # 0.4.10: a seek is still waiting to land at this second.
    volume: float | None = None       # 0.4.11: the viewer's volume, restored by a reconnect.

    def ended_early(self, margin=EARLY_EOF_MARGIN_S):
        """True when the film stopped well before its end (or played without a known length and stopped)."""
        if self.position is None:
            return False  # Nothing ever played: no evidence, the launch logic keeps its own start handling.
        if self.duration and self.duration > 0:
            return self.position < self.duration - margin
        return self.position >= MIN_PLAYED_S


def end_kind(code, reason, snapshot, *, progress=None, stalled=False, margin=EARLY_EOF_MARGIN_S, operation=None):
    """How playback ended: 'finished', 'quit', 'stopped', 'signal' (normal) or 'early_eof', 'error', 'stall'.

    ``code``: the engine exit code (None: stopped by the app / the viewer's ✕; 0: end-of-file or quit).
    ``reason``: the engine's end reason ('eof', 'quit', 'error', 'signal' or None).
    ``progress``: seconds played since the last reconnect armed the monitor (None when unknown).
    ``operation``: 0.4.11, a seek still waiting (``PlaybackMonitor.operation``): an EOF before it landed is early,
    even when the reopened stream died before it reported a position."""
    if stalled:
        return 'stall'
    if reason == 'quit':
        return 'quit'
    if code is None:
        return 'stopped'
    if code == 4 or reason == 'signal':
        return 'signal'
    if code == 0:
        target = getattr(operation, 'target', None)
        if target is not None and (not snapshot.duration or target < snapshot.duration - margin):
            return 'early_eof'
        if not snapshot.ended_early(margin):
            return 'finished'
        if not snapshot.duration and progress is not None and progress < RESUME_PROGRESS_S:
            return 'finished'  # Unknown length, reopened at the end and nothing more came: that was the end.
        return 'early_eof'
    return 'error'


@dataclass(frozen=True)
class SeekOperation:
    """0.4.11 (DESK-1a): one viewer seek, from the command to its landing; bounded by ``deadline`` (monotonic)."""
    target: float
    started_at: float
    deadline: float

    def expired(self, now):
        return now >= self.deadline


class PlaybackMonitor:
    """Samples a playing engine; ``stalled()`` once the film clock stands still while not paused, ``seek_expired()``
    once a seek did not land within ``seek_limit_s`` of the viewer's command."""

    def __init__(self, *, stall_s=STALL_S, sample_s=SAMPLE_S, clock=time.monotonic, seek_limit_s=SEEK_LIMIT_S,
                 watch_s=WATCH_S):
        self.stall_s, self.sample_s, self.clock = float(stall_s), float(sample_s), clock
        self.seek_limit_s, self.watch_s = float(seek_limit_s), float(watch_s)
        self.busy = False
        self.reset()

    def reset(self):
        self.snapshot = Snapshot()
        self.armed = False
        self.resumed_from = None
        self.armed_at = None
        self._moved_at = None
        self._last_pos = None
        self.operation = None
        self._last_sample = -math.inf

    def carry(self, operation):
        """0.4.11: a reconnect inside a seek keeps the operation (and its deadline) while the stream reopens."""
        self.operation = operation if isinstance(operation, SeekOperation) else None

    def arm(self, resumed_from=None, operation=None):
        """The film is on screen (first frame): stall detection starts. ``resumed_from``: a reconnect's start second;
        ``operation``: a seek still waiting from before the reconnect (its deadline does not move)."""
        now = self.clock()
        self.armed, self.armed_at, self._moved_at = True, now, now
        self.resumed_from = _number(resumed_from)
        if operation is not None:
            self.carry(operation)

    def disarm(self):
        self.armed = False

    def watching(self):
        """0.4.10: a film is on screen and not paused by the viewer: the PC and the screen stay awake."""
        return bool(self.armed and not self.snapshot.paused)

    def due(self):
        return not self.busy and self.clock() - self._last_sample >= self.sample_s

    def sample(self, read):
        """Read every property with ``read(name)`` (an exception or None: no value) and update the snapshot."""
        values = {}
        for name in PROPERTIES:
            try:
                values[name] = read(name)
            except Exception:  # A closing engine / IPC: simply no value this time.
                values[name] = None
        return self.update(values)

    def update(self, values):
        now = self.clock()
        previous_sample, self._last_sample = self._last_sample, now
        old = self.snapshot
        pos, duration = _number(values.get('time-pos')), _number(values.get('duration'))
        aid, sid, volume = values.get('aid'), values.get('sid'), _number(values.get('volume'))
        snap = Snapshot(position=pos if pos is not None else old.position,
                        duration=duration if duration else old.duration,
                        paused=values.get('pause') is True, buffering=values.get('paused-for-cache') is True,
                        aid=_track(aid) if aid is not None else old.aid,
                        sid=_track(sid) if sid is not None else old.sid,
                        idle=values.get('idle-active') is True, seeking=values.get('seeking') is True,
                        sampled_at=now, volume=volume if volume is not None else old.volume)
        if pos is not None and (self._last_pos is None or abs(pos - self._last_pos) > 0.5):
            self._moved_at = now  # Played on (or the viewer seeked).
        if pos is not None:
            self._last_pos = pos
        op = self.operation
        if snap.seeking:
            target = snap.position if snap.position is not None else (op.target if op else None)
            if target is not None and (op is None or abs(target - op.target) > SEEK_NEW_TARGET_S):
                # The command came after the previous sample: count from there, so the managed exit is at most
                # seek_limit_s after the command (never seek_limit_s plus a sampling interval).
                started = previous_sample if 0.0 <= now - previous_sample <= 2 * self.sample_s else now
                op = SeekOperation(target=target, started_at=started, deadline=started + self.seek_limit_s)
        elif op is not None and not snap.buffering:
            op = None  # Landed: playing on at the new second, or paused there with its frame decoded.
        # A time-pos change while the seek still waits (seeking, or the cache not yet filled) never moves the deadline.
        self.operation = op
        if op is not None:
            self._moved_at = now  # A waiting seek is bounded by its own deadline, not by the frozen-clock rule.
            snap = replace(snap, seek_target=op.target)
        elif snap.paused:
            self._moved_at = now  # The viewer paused: never a stall.
        self.snapshot = snap
        return snap

    def seek_expired(self):
        """0.4.11: the seek did not land within ``seek_limit_s`` of the viewer's command: managed exit. The UIs ask
        once per watch tick (``watch_s``): the deadline falls before the next tick, so this tick already exits."""
        return bool(self.operation is not None and self.operation.expired(self.clock() + self.watch_s))

    def stalled(self):
        """Frozen clock while playing (no seek waiting: a waiting seek ends by ``seek_expired`` instead)."""
        if self.operation is not None:
            return False
        return bool(self.armed and self._moved_at is not None and self.clock() - self._moved_at >= self.stall_s)

    def progress(self):
        """Seconds of film played since the last (re)start armed the monitor; None when unknown."""
        if not self.armed or self.snapshot.position is None:
            return None
        return self.snapshot.position - (self.resumed_from or 0.0)

    def played_for(self):
        """Wall seconds since the film (re)appeared on screen."""
        return 0.0 if self.armed_at is None else max(0.0, self.clock() - self.armed_at)


class RecoveryBudget:
    """Reconnect attempts: backoff 1, 2, 4, 8, 15, 30 s; ``MAX_ATTEMPTS`` per ``WINDOW_S``; healthy play resets."""

    def __init__(self, *, max_attempts=MAX_ATTEMPTS, window_s=WINDOW_S, healthy_s=HEALTHY_S, backoff=BACKOFF_S,
                 clock=time.monotonic):
        self.max_attempts, self.window_s, self.healthy_s = int(max_attempts), float(window_s), float(healthy_s)
        self.backoff, self.clock = tuple(backoff), clock
        self.attempts = []

    def reset(self):
        self.attempts = []

    @property
    def used(self):
        return len(self.attempts)

    def healthy(self, played_s):
        """The film played ``played_s`` since its last reconnect: once long enough, old failures are forgotten."""
        if played_s >= self.healthy_s:
            self.attempts = []

    def next_delay(self):
        """Seconds to wait before the next reconnect (and count it), or None when the budget is spent."""
        now = self.clock()
        self.attempts = [at for at in self.attempts if now - at < self.window_s]
        if len(self.attempts) >= self.max_attempts:
            return None
        delay = self.backoff[min(len(self.attempts), len(self.backoff) - 1)] if self.backoff else 0.0
        self.attempts.append(now)
        return delay

    def refresh(self):
        """A reconnect after a reused URL failed once asks for a fresh ticket / lease."""
        return len(self.attempts) >= REFRESH_FROM_ATTEMPT


def _volume_flag(volume):
    return ('%.1f' % volume).rstrip('0').rstrip('.')


@dataclass(frozen=True)
class ResumePoint:
    """Where and how a reconnect reopens the film."""
    position: float = 0.0
    aid: object = None
    sid: object = None
    paused: bool = False
    stuck: int = 0
    volume: float | None = None
    operation: SeekOperation | None = None  # 0.4.11: the seek this reconnect still serves (its deadline holds).
    exact: bool = False                     # 0.4.11: an explicit seek target: reopened exactly, never moved.

    @classmethod
    def after(cls, snapshot, previous=None, *, operation=None):
        """``operation``: the monitor's waiting seek (``PlaybackMonitor.operation``), if any."""
        operation = operation if isinstance(operation, SeekOperation) else None
        seek_target = operation.target if operation is not None else _number(getattr(snapshot, 'seek_target', None))
        sampled = snapshot.position is not None
        if seek_target is None and not sampled and previous is not None and previous.exact:
            # The reopened stream died before it said anything: the same explicit target again.
            seek_target, operation = previous.position, operation or previous.operation
        position = snapshot.position
        if position is None:
            position = previous.position if previous is not None else 0.0
        stuck = 0
        if seek_target is not None:
            target, exact = max(0.0, seek_target), True  # DESK-1c: the viewer chose that second: no -3 s, no +10 s.
        else:
            exact = False
            if previous is not None and previous.position > 0 and abs(position - previous.position) <= STUCK_TOLERANCE_S:
                stuck = previous.stuck + 1  # The last reconnect did not get past this spot.
            if stuck >= 2:
                target = previous.position + SKIP_STEP_S  # A damaged spot: step over it instead of looping.
            elif sampled:
                target = max(0.0, position - RESUME_REWIND_S)
            else:
                target = max(0.0, position)  # Nothing new was played: never drift back by another rewind.
        if snapshot.duration and snapshot.duration > 0:
            target = min(target, max(0.0, snapshot.duration - 1.0))
        aid = snapshot.aid if snapshot.aid is not None else (previous.aid if previous is not None else None)
        sid = snapshot.sid if snapshot.sid is not None else (previous.sid if previous is not None else None)
        paused = bool(snapshot.paused) if sampled or previous is None else previous.paused
        volume = _number(getattr(snapshot, 'volume', None))
        if volume is None and previous is not None:
            volume = previous.volume
        return cls(position=round(target, 1), aid=aid, sid=sid, paused=paused, stuck=stuck, volume=volume,
                   operation=operation, exact=exact)

    def args(self):
        """mpv start flags: position, the viewer's audio / subtitle choice, then pause and volume (0.4.11: set before
        the film plays, never «play, then a late pause»). They come after the launch flags."""
        args = []
        if self.position >= 1.0:
            args.append('--start=%.1f' % self.position)
        if isinstance(self.aid, int):
            args.append('--aid=%d' % self.aid)
        if isinstance(self.sid, int):
            args.append('--sid=%d' % self.sid)
        elif self.sid == 'no':
            args.append('--sid=no')
        if self.paused:
            args.append('--pause=yes')
        if self.volume is not None:
            args.append('--volume=' + _volume_flag(self.volume))
        return args


def resume_args(resume):
    return resume.args() if isinstance(resume, ResumePoint) else []


def begin_resume(engine, point):
    """0.4.11 (DESK-1b): mark the start of a reconnect on the engine (the cinema surface then never reopens the intro,
    even when the reconnect status shows the splash again)."""
    begin = getattr(engine, 'begin_resume', None)
    if callable(begin):
        begin(point)


def resumes_in_place(engine):
    """0.4.11: the engine reloads the film in place, so a stalled film is not stopped before the reconnect."""
    check = getattr(engine, 'resumes_in_place', None)
    return bool(callable(check) and check())


def resume_engine(engine, url, extra_args, point):
    """0.4.11 (DESK-1b): the one reconnect entry of Window and Direct. An engine with ``resume`` (the cinema surface)
    reloads in place in its explicit resume mode; an external window is restarted with the resume flags (position,
    tracks, pause, volume: set before the film plays)."""
    resume = getattr(engine, 'resume', None)
    if callable(resume):
        return resume(url, extra_args=list(extra_args), point=point)
    if engine.alive():
        engine.stop()
    return engine.start(url, extra_args=list(extra_args))


_SECRET = re.compile(r'[a-z][a-z0-9+.-]*://\S+'
                     r'|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
                     r'|[A-Za-z0-9_\-.=]{24,}', re.I)


def safe(value, limit=80):
    """A log field without URLs, tokens or ids."""
    text = re.sub(r'\s+', ' ', str(value if value is not None else '-'))[:limit]
    return _SECRET.sub('<redacted>', text) or '-'


def _seconds(value):
    return '-' if value is None else '%.0f' % value


def log_close(mode, kind, *, code=None, reason=None, snapshot=None, attempt=0, limit=MAX_ATTEMPTS, action='',
              detail=''):
    """WARNING line for every playback close: why, where in the film, and what the player does about it."""
    snapshot = snapshot if isinstance(snapshot, Snapshot) else Snapshot()
    log.warning('Playback closed: mode=%s kind=%s code=%s reason=%s pos=%s dur=%s attempt=%d/%d action=%s%s',
                safe(mode, 24), safe(kind, 24), safe(code, 12), safe(reason, 24), _seconds(snapshot.position),
                _seconds(snapshot.duration), int(attempt), int(limit), safe(action, 32),
                (' detail=' + safe(detail)) if detail else '')
