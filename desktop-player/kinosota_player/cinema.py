"""Seamless motion-design prestart: intro -> warm-up -> cross-dissolve -> film in one OpenGL surface.

The «Смотреть» click shows the KINOSOTA intro at once (first-frame poster on the very
first paint, the intro video right after). The film is loaded paused and muted in a
second libmpv core under the intro. As soon as its first frame is decoded and a few
seconds are buffered, the film starts and a cross-dissolve with a light fade-shadow
replaces the intro while an equal-power curve fades the intro sound out and the film
sound in. There is never a black frame, an emblem or a pause in between.

``CinemaEngine`` exposes the surface through the ``engine.Mpv`` interface so the
existing launch logic (retries, leases, first-frame waits) drives it unchanged.

Which intro plays is decided per launch by an ``intro_source.IntroSource`` (admin CMS): the
cached custom clip, the bundled one, or none at all. The decision is local and instant; the
server is asked in the background, so the film is never delayed by the network.
"""
from __future__ import annotations

import ctypes
import logging
import math
import os
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from PySide6.QtCore import (QEasingCurve, QObject, QPointF, QRect, QRectF, QSize, Qt, QThread, QTimer, QVariantAnimation,
                            Signal, Slot)
from PySide6.QtGui import QColor, QGuiApplication, QImage, QOpenGLContext
from PySide6.QtOpenGL import QOpenGLFramebufferObject, QOpenGLTexture, QOpenGLTextureBlitter
from PySide6.QtOpenGLWidgets import QOpenGLWidget

from . import libmpv
from .film_input import FilmInput
from . import intro_source
from .engine import WHEEL_VOLUME_STEP
from .intro_source import BUNDLED, BUNDLED_FIRST_FRAME, BUNDLED_STILL, BUNDLED_VIDEO, DISABLED, PLAYER_TARGETS, IntroChoice

log = logging.getLogger('kinosota.cinema')

ASSETS = intro_source.BUNDLED_DIR
INTRO_VIDEO = BUNDLED_VIDEO          # Always shipped: the graceful fallback for every custom-intro problem.
INTRO_FIRST_FRAME = BUNDLED_FIRST_FRAME
INTRO_STILL = BUNDLED_STILL

DISSOLVE_MS = 1200          # Cross-dissolve length once the film's first frame is ready.
SHADOW_DEPTH = 0.18         # Fade-shadow: the intro dims by up to 18 % mid-dissolve.
# 0.2.8: the 5 s minimum counts only when the film's bytes are already buffered at that mark (a decoded first frame
# plus PRESTART_CACHE_SECONDS of cache, or an idle cache). A film that is not ready then never cuts the intro short,
# neither for the film nor for a Pre-roll: the intro plays to the end of its clip (see CinemaSurface._intro_holds).
MIN_INTRO_MS = 5000         # The intro runs at least 5 s when the film is ready at that mark; otherwise to its end.
NO_INTRO_MAX_HOLD_MS = 0      # Intro switched off in the admin: the film starts on its first decoded frame.
# 0.2.9: a film that is decoded and visibly filling its cache (>= INTRO_GATE_PROGRESS_S) at the 5 s mark gets one short
# grace before the gate latches the full clip: it is seconds from ready, not a cold stream.
INTRO_GATE_GRACE_MS = 800
INTRO_GATE_PROGRESS_S = 1.0
PRESTART_CACHE_SECONDS = 2.5  # Buffered film seconds wanted before it is shown...
PRESTART_MAX_HOLD_MS = 4000   # ...but a decoded first frame never waits longer than this.
READY_POLL_MS = 100
# 0.2.4: a shown surface without an OpenGL context falls back to the external player only after this long. 2 s was
# shorter than a cold Wayland (GNOME Mutter) map of a fullscreen frameless window right after an auto-restart.
GL_WATCHDOG_MS = 5000
# A window the compositor has not exposed yet is waited for (re-armed watchdog) up to this long after present().
GL_EXPOSE_LIMIT_MS = 15000
# Window / DirectPlayer rebuild a failed surface before the next launch; after this many failures in a row without
# a single composited frame (a really broken driver) only once per CINEMA_REBUILD_COOLDOWN_S.
CINEMA_REBUILD_LIMIT = 3
CINEMA_REBUILD_COOLDOWN_S = 300.0
# 0.2.5: an OpenGL context alone proves nothing: a decoded frame (playback-restart, layer armed) must also reach the
# screen. Wayland compositors withhold wl_surface.frame callbacks from a window nobody can see (locked or blanked
# screen, minimized, another workspace); Qt then marks the window unexposed and QOpenGLWidget stops calling paintGL,
# so the prestart, which advances on composited frames only, holds in intro / warmup. Watched every FRAME_WATCH_MS:
# after FRAME_STALL_MS without the frame a repaint is requested again; a hidden, minimized or unpresented window just
# waits (the frame is drawn as soon as the compositor shows the window again); a visible, exposed window that still
# shows nothing FRAME_PRESENT_LIMIT_MS after it became presentable is a broken surface: the same fallback as a missing
# OpenGL context (external player for this launch, rebuilt before the next one, CINEMA_REBUILD_LIMIT applies).
FRAME_WATCH_MS = 1000
FRAME_STALL_MS = 2000
FRAME_PRESENT_LIMIT_MS = GL_EXPOSE_LIMIT_MS
# 0.4.10 background drain. mpv's video output (vo_libmpv) waits up to 200 ms per frame for a render: while the
# compositor stops painting the window (minimised, covered by another window, screen off; on Wayland isExposed() may
# stay True) audio kept playing at 1.0x, video fell behind and raced to catch up once the window came back. A frame
# that no paintGL picked up DRAIN_GAP_MS after it was due starts the drain: every DRAIN_INTERVAL_MS the cores are
# updated, their queued frame is consumed with SKIP_RENDERING and the swap is reported, so playback never falls
# behind. The first real paint ends it; DRAIN_IDLE_MS without a wake (paused, ended) stops the timer.
DRAIN_GAP_MS = 70
DRAIN_INTERVAL_MS = 16
DRAIN_IDLE_MS = 500
# 0.4.10: a drain that could not run (no usable GL context) for RESYNC_GAP_S, or a drift above RESYNC_AVSYNC_S when the
# window comes back, re-aligns the film with one exact seek to its current second instead of a fast-forward race.
RESYNC_GAP_S = 1.0
RESYNC_AVSYNC_S = 0.30
# 0.4.10 frame pacing (50 / 59.94 / 60 fps): mpv hands a frame over ahead of its display time (MPV_RENDER_PARAM_
# NEXT_FRAME_INFO target_time). Painting it at once let frames bunch up on one vsync and skip the next; the paint is
# deferred to PACE_LEAD_MS before the target instead (never more than PACE_MAX_MS), without blocking the UI thread
# the way BLOCK_FOR_TARGET_TIME would.
FRAME_PACING = True
PACE_LEAD_MS = 4.0
PACE_MAX_MS = 60.0
INTRO_VOLUME = 100
FILM_VOLUME = 100
BACKGROUND = QColor('#070b0e')
FIRST_FRAME_TIMEOUT = 30
# Pre-roll (Ad Studio surfaces player_telegram / player_torrents): Intro -> Pre-roll -> film. The ad plays in its own
# 'ad' core under the intro layer: it is loaded (paused, first frame decoded) while the intro runs, so the hand-over
# never re-initialises a demuxer on screen (no `loadfile replace` of the intro). At the hand-over the ad is unpaused
# WITH sound (INTRO_VOLUME) and the intro cross-fades away over the moving ad; the film later dissolves in over it.
AD_WAIT_MS = 5000           # A ready film waits this long for a Pre-roll that is still being prepared, never longer.
AD_LOAD_TIMEOUT_S = 10.0    # The ad clip must start playing within this time.
AD_GRACE_S = 15.0           # ...and end within its declared duration plus this (stalls never block the film).
AD_DEFAULT_MAX_S = 120.0
AD_CROSSFADE_MS = 900       # Intro -> Pre-roll: the intro dissolves over the already moving ad.
# The Pre-roll starts once the intro is released: at MIN_INTRO_MS when the film was ready by then, else at the end
# of the intro clip. The Pre-roll itself always plays in full (completion or its declared duration).

def default_audio_options(platform_name=None):
    """0.2.4: skip ao=sdl on Linux so concurrent libmpv cores never hit SDL2's non-reentrant ALSA/audio init."""
    if (platform_name or sys.platform).startswith('linux'):
        return [('ao', 'pipewire,pulse,alsa,jack,null')]
    return []


COMMON_OPTIONS = [
    ('vo', 'libmpv'), ('hwdec', 'auto-safe'), ('terminal', 'no'), ('config', 'no'), ('idle', 'yes'),
    ('ytdl', 'no'), ('load-scripts', 'no'), ('input-vo-keyboard', 'no'), ('audio-client-name', 'KINOSOTA Player'),
    ('sub-auto', 'no'), ('audio-display', 'no'), *default_audio_options(),
    # 0.4.10: a decoder that falls behind (60 fps sports, a busy CPU, a window coming back) drops non-reference frames
    # in the decoder as well as late frames at the output: audio never waits and video never races to catch up.
    ('framedrop', 'decoder+vo'),
    # 0.4.10: interlaced broadcasts (1080i50 sports / UFC TS) are deinterlaced, progressive films are left untouched.
    # libmpv 0.35 (the Linux bundle) has no «auto»: CinemaSurface._auto_deinterlace does the same per film.
    ('deinterlace', 'auto'),
]
# The film core's OSC and track menu are mpv scripts drawn by mpv's own OSD (no widget over the film). The bundled
# libmpv 0.35 has no select.lua and its OSC cannot rebind the track buttons, so the film core runs a copy of the
# 0.35 osc.lua whose right click on the audio (💬) / subtitle button opens kinosota_tracks.lua: the
# «Select an audio track:» / «Select a subtitle track:» menu of select.lua. The menu tells us when it is on screen
# (script-message kinosota-menu open|closed), so the mouse wheel scrolls it instead of changing the volume.
MPV_SCRIPTS = Path(__file__).resolve().parent / 'assets' / 'mpv'
OSC_SCRIPT = MPV_SCRIPTS / 'osc.lua'
TRACK_MENU_SCRIPT = MPV_SCRIPTS / 'kinosota_tracks.lua'
MENU_STATE_MESSAGE = 'kinosota-menu'
FILM_SCRIPTS = os.pathsep.join(str(path) for path in (OSC_SCRIPT, TRACK_MENU_SCRIPT))
# The OSC bar and the window's ✕ (direct.DirectLaunchSplash) hide together this long after the last mouse move.
CHROME_HIDE_MS = 2500
# Shown once the intro is gone (_dissolve_done).
FILM_SCRIPT_OPTS = f'osc-visibility=never,osc-idlescreen=no,osc-hidetimeout={CHROME_HIDE_MS}'
# A fast wheel spin can report several notches in one event: the open menu gets at most this many steps per
# event, so a flick never floods mpv's input queue and the highlight runs line by line.
MENU_WHEEL_MAX_STEPS = 3
# The intro fills the window (panscan crops instead of letterboxing) and holds its last frame.
INTRO_OPTIONS = [*COMMON_OPTIONS, ('keep-open', 'always'), ('panscan', '1.0'), ('osd-level', '0'), ('osc', 'no'),
                 ('input-default-bindings', 'no'), ('pause', 'no'), ('volume', str(INTRO_VOLUME)),
                 ('background', '#070b0e'), ('background-color', '#070b0e')]
# The Pre-roll core: loaded paused under the intro (first frame decoded in advance), letterboxed, with full sound.
AD_OPTIONS = [*COMMON_OPTIONS, ('keep-open', 'always'), ('panscan', '0'), ('osd-level', '0'), ('osc', 'no'),
              ('input-default-bindings', 'no'), ('pause', 'yes'), ('volume', str(INTRO_VOLUME)), ('mute', 'no'),
              ('cache', 'yes'), ('background', '#070b0e'), ('background-color', '#070b0e')]
FILM_CACHE_AHEAD, FILM_CACHE_BACK, FILM_READAHEAD_S = '400MiB', '64MiB', '120'
# The film starts paused and silent; mpv's own key bindings and OSC take over once it plays.
FILM_OPTIONS = [*COMMON_OPTIONS, ('keep-open', 'no'), ('pause', 'yes'), ('volume', '0'), ('osd-level', '0'), ('osc', 'no'),
                # 0.4.4 continuous buffer: the held film keeps reading ahead under the intro / ad and
                # through swarm dips (2 min / 400 MiB ahead, 64 MiB back for short seeks).
                ('input-default-bindings', 'yes'), ('cache', 'yes'), ('demuxer-max-bytes', FILM_CACHE_AHEAD),
                ('demuxer-max-back-bytes', FILM_CACHE_BACK), ('demuxer-readahead-secs', FILM_READAHEAD_S),
                ('cache-secs', FILM_READAHEAD_S), ('cache-pause-wait', '1'), ('cache-pause-initial', 'no'),
                # 0.4.12: Qt owns the cursor. mpv's own auto-hide only made its core wait for the video output (vo_control)
                # on the first pointer move after a pause.
                ('cursor-autohide', 'no'),
                ('network-timeout', '60'), ('stream-lavf-o', 'reconnect=1,reconnect_streamed=1,reconnect_delay_max=3'),
                ('scripts', FILM_SCRIPTS), ('script-opts', FILM_SCRIPT_OPTS)]
# engine.Mpv window flags have no meaning here: the surface is the window.
WINDOW_OPTIONS = {'geometry', 'fullscreen', 'fs', 'native-fs', 'autofit', 'autofit-larger', 'force-window', 'title',
                  'input-ipc-server', 'idle', 'keep-open', 'vo', 'no-config', 'config', 'terminal', 'osd-level', 'osc'}
# 0.4.9: per-launch options a reconnect sets (resume second, audio / subtitle track) start from mpv's defaults.
FILM_LOAD_DEFAULTS = (('start', 'none'), ('aid', 'auto'), ('sid', 'auto'))
# 0.4.10: the film core pushes these to us (mpv_observe_property) instead of being asked: the playback monitor, the
# prestart and the resync read the last pushed value, so no synchronous mpv_get_property (which waits for the core's
# lock, tens of ms during a seek or a 60 fps decode) ever runs on the UI thread that also paints the picture.
FILM_OBSERVED = ('time-pos', 'duration', 'pause', 'paused-for-cache', 'aid', 'sid', 'idle-active', 'seeking',
                 'demuxer-cache-duration', 'demuxer-cache-idle', 'volume')

_GL_ORPHANS = []  # See CinemaView._orphan_gl.

GL_FRAMEBUFFER, GL_BLEND, GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA = 0x8D40, 0x0BE2, 0x0302, 0x0303
GL_COLOR_BUFFER_BIT, GL_SCISSOR_TEST, GL_DEPTH_TEST, GL_STENCIL_TEST, GL_CULL_FACE = 0x4000, 0x0C11, 0x0B71, 0x0B90, 0x0B44
GL_ARRAY_BUFFER, GL_ELEMENT_ARRAY_BUFFER, GL_PIXEL_PACK_BUFFER, GL_PIXEL_UNPACK_BUFFER = 0x8892, 0x8893, 0x88EB, 0x88EC
GL_TEXTURE0, GL_TEXTURE_2D = 0x84C0, 0x0DE1
GL_UNPACK_ALIGNMENT, GL_PACK_ALIGNMENT, GL_UNPACK_ROW_LENGTH, GL_PACK_ROW_LENGTH = 0x0CF5, 0x0D05, 0x0CF2, 0x0D02


def disabled_by_environment():
    return os.environ.get('KINOSOTA_CINEMA', '1').strip().lower() in ('0', 'no', 'false', 'off')


def unavailable_reason():
    """None when the in-window cinema can run here, otherwise why not."""
    if disabled_by_environment():
        return 'disabled by KINOSOTA_CINEMA'
    platform = QGuiApplication.platformName() if QGuiApplication.instance() else ''
    if platform in ('offscreen', 'minimal', 'vnc'):
        return f'no OpenGL window on the {platform} platform'
    if not INTRO_VIDEO.is_file():
        return 'intro video is missing'
    return libmpv.load_error()


def create_surface(parent=None, intro=None, *, bundled_only=False):
    """A CinemaSurface, or None (logged) when libmpv / OpenGL cannot be used.

    bundled_only: the shipped intro only, no admin intro from the server (packaged-app QA)."""
    reason = unavailable_reason()
    if reason:
        log.warning('Cinema prestart unavailable, using the external mpv window: %s', reason)
        return None
    if bundled_only:
        return CinemaSurface(parent, intro=None)
    return CinemaSurface(parent, intro=intro if intro is not None else intro_source.shared())


class CinemaRecovery:
    """0.2.4: when a failed CinemaSurface may be rebuilt.

    A transient OpenGL / libmpv failure (a slow Wayland map after an auto-restart, a driver hiccup) must never cost
    the intro and the Pre-roll for the rest of the session: the next launch gets a fresh surface. Only a surface that
    keeps failing without ever compositing a frame is retried less often (CINEMA_REBUILD_LIMIT / _COOLDOWN_S)."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.failures = 0          # In a row, without a composited frame in between.
        self.pending = False       # The current surface failed: rebuild before the next launch.
        self.last_failure = None
        self.last_reason = ''
        self.rebuilds = 0

    def failed(self, reason=''):
        self.failures += 1
        self.pending = True
        self.last_failure = self.clock()
        self.last_reason = str(reason or 'unknown')

    def healthy(self):
        """The surface composited a real frame: the driver works."""
        self.failures = 0

    def may_rebuild(self):
        if not self.pending:
            return False
        if self.failures < CINEMA_REBUILD_LIMIT:
            return True
        return self.last_failure is None or self.clock() - self.last_failure >= CINEMA_REBUILD_COOLDOWN_S

    def rebuilt(self):
        self.pending = False
        self.rebuilds += 1


def retire_surface(surface):
    """Free a failed surface for good (GL objects with a current context, cores, the view) once nothing uses it."""
    if surface is None:
        return
    try:
        surface.shutdown()
    except Exception as error:  # Never let a broken surface stop the next launch.
        log.warning('Retired cinema surface did not shut down cleanly: %s', error)
    for obj in (surface.view, surface):
        try:
            if obj is surface.view:
                obj.hide()
            obj.deleteLater()
        except (RuntimeError, AttributeError):
            pass


# Timeline -------------------------------------------------------------------------------------------------------
class Timeline:
    """Pure dissolve math for progress p in [0, 1]."""

    def __init__(self, shadow=SHADOW_DEPTH):
        self.shadow = shadow
        self.progress = 0.0

    def set_progress(self, value):
        self.progress = min(max(float(value), 0.0), 1.0)

    @staticmethod
    def ease(p):
        return p * p * (3.0 - 2.0 * p)  # smoothstep: no visible start/stop jerk.

    @property
    def film_alpha(self):
        return self.ease(self.progress)

    @property
    def intro_alpha(self):
        """The intro under the film dims slightly mid-way (fade-shadow) and is fully covered at the end."""
        return 1.0 - self.shadow * math.sin(math.pi * self.progress)

    @property
    def intro_volume(self):
        return math.cos(self.progress * math.pi / 2.0)  # Equal-power crossfade.

    @property
    def film_volume(self):
        return math.sin(self.progress * math.pi / 2.0)


# Input ----------------------------------------------------------------------------------------------------------
_SPECIAL_KEYS = {
    Qt.Key.Key_Space: 'SPACE', Qt.Key.Key_Return: 'ENTER', Qt.Key.Key_Enter: 'KP_ENTER', Qt.Key.Key_Escape: 'ESC',
    Qt.Key.Key_Tab: 'TAB', Qt.Key.Key_Backspace: 'BS', Qt.Key.Key_Delete: 'DEL', Qt.Key.Key_Insert: 'INS',
    Qt.Key.Key_Home: 'HOME', Qt.Key.Key_End: 'END', Qt.Key.Key_PageUp: 'PGUP', Qt.Key.Key_PageDown: 'PGDWN',
    Qt.Key.Key_Left: 'LEFT', Qt.Key.Key_Right: 'RIGHT', Qt.Key.Key_Up: 'UP', Qt.Key.Key_Down: 'DOWN',
    Qt.Key.Key_MediaPlay: 'PLAY', Qt.Key.Key_MediaPause: 'PAUSE', Qt.Key.Key_MediaTogglePlayPause: 'PLAYPAUSE',
    Qt.Key.Key_MediaStop: 'STOP', Qt.Key.Key_MediaNext: 'NEXT', Qt.Key.Key_MediaPrevious: 'PREV',
    Qt.Key.Key_VolumeUp: 'VOLUME_UP', Qt.Key.Key_VolumeDown: 'VOLUME_DOWN', Qt.Key.Key_VolumeMute: 'MUTE',
    **{getattr(Qt.Key, f'Key_F{n}'): f'F{n}' for n in range(1, 13)},
}
_TEXT_NAMES = {'#': 'SHARP'}


def mpv_key_name(key, text='', modifiers=Qt.KeyboardModifier.NoModifier):
    """Qt key event -> mpv input name ('SPACE', 'Ctrl+LEFT', 'f', 'Shift+F1'), or None."""
    key = int(getattr(key, 'value', key))
    modifiers = Qt.KeyboardModifier(modifiers)
    prefix = [name for flag, name in ((Qt.KeyboardModifier.ControlModifier, 'Ctrl'), (Qt.KeyboardModifier.AltModifier, 'Alt'),
                                      (Qt.KeyboardModifier.MetaModifier, 'Meta')) if modifiers & flag]
    special = {int(k.value): v for k, v in _SPECIAL_KEYS.items()}.get(key)
    if special:
        if modifiers & Qt.KeyboardModifier.ShiftModifier:
            prefix.append('Shift')
        return '+'.join([*prefix, special])
    if text and len(text) == 1 and text.isprintable() and not text.isspace():
        return '+'.join([*prefix, _TEXT_NAMES.get(text, text)])
    if int(Qt.Key.Key_A.value) <= key <= int(Qt.Key.Key_Z.value):
        letter = chr(key)
        return '+'.join([*prefix, letter if modifiers & Qt.KeyboardModifier.ShiftModifier else letter.lower()])
    if 0x20 < key < 0x7f:
        return '+'.join([*prefix, _TEXT_NAMES.get(chr(key), chr(key))])
    return None


_BUTTONS = {Qt.MouseButton.LeftButton: 'MBTN_LEFT', Qt.MouseButton.RightButton: 'MBTN_RIGHT',
            Qt.MouseButton.MiddleButton: 'MBTN_MID', Qt.MouseButton.BackButton: 'MBTN_BACK',
            Qt.MouseButton.ForwardButton: 'MBTN_FORWARD'}


def wheel_volume_notches(angle_delta, inverted=False):
    """Signed volume notches of a wheel event (+1.0: one notch louder), 0.0 when it is not a volume gesture.

    Only the vertical wheel is a volume control. A tilt wheel or a sideways touchpad swipe does nothing,
    so no wheel movement can seek the film. High-resolution wheels and touchpads give fractions of a
    notch, which makes the volume glide. Natural (inverted) scrolling is undone: turning the wheel
    away from the hand always makes the film louder.
    """
    notches = angle_delta.y() / 120.0
    return -notches if inverted else notches


# View -----------------------------------------------------------------------------------------------------------
class _Layer:
    __slots__ = ('name', 'player', 'fbo', 'alpha', 'armed', 'armed_at', 'has_frame', 'stale', 'swap_due')

    def __init__(self, name, player, alpha):
        self.name, self.player, self.alpha = name, player, alpha
        self.fbo = None
        self.armed = False
        self.armed_at = None    # 0.2.5: monotonic time of arm(), for the composited-frame watch.
        self.has_frame = False
        self.stale = False      # 0.4.10: the drain consumed frames the FBO never got: redraw on the next paint.
        self.swap_due = False   # 0.4.12: rendered since the last swap: the next frameSwapped is this layer's.


class CinemaView(QOpenGLWidget):
    """Renders every attached libmpv core into its own FBO and composites them with per-layer opacity."""

    frameReady = Signal(str)      # The first real frame of a layer has been composited.
    glFailed = Signal(str)
    activity = Signal()           # Pointer moved over the picture.
    mouseMoved = Signal(QPointF)  # Device pixels.
    mouseButton = Signal(str, bool)
    mouseDouble = Signal(str)
    volumeWheel = Signal(float)   # Signed wheel notches: the wheel is the volume control...
    menuWheel = Signal(str)       # ...except while the track menu is open: WHEEL_UP / WHEEL_DOWN scroll its list.
    paintResumed = Signal(float, bool)  # 0.4.10: paints are back after a drain (seconds without paint, drained all along).
    _wake = Signal()

    ORDER = ('ad', 'intro', 'film')  # The intro dissolves over the ad, the film over both.

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setObjectName('cinemaView')
        self.setMouseTracking(True)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.layers = {}
        self.seen = set()
        self.initialized = False
        self.failure = ''
        self.background = QColor(BACKGROUND)
        self.poster = None
        self._poster_texture = None
        self._poster_dirty = False
        self._blitter = None
        self._bind_vao = None
        self._bind_sampler = None
        self.first_paint_at = None
        self.last_paint_at = None
        self.paint_count = 0
        self.menu_open = False
        self._menu_wheel = 0
        # 0.4.10 background drain (see DRAIN_GAP_MS) and frame pacing (FRAME_PACING).
        self.draining = False
        self.drain_frames = 0      # Frames consumed off-screen (diagnostics and tests).
        self.drain_episodes = 0
        self.drain_failures = 0    # Drain ticks without a usable GL context.
        self.paced_paints = 0      # Paints deferred to their frame's display time.
        self._wake_at = None       # When the paint for the first unanswered mpv wake was due (monotonic).
        self._last_wake = None
        self._frame_requested = False  # 0.4.12: the coming paint is for a due video frame, not a Qt repaint.
        self._drain_started = None
        self._drain_blind = False  # This drain episode could not consume frames (context not current).
        self.drain_timer = QTimer(self)
        self.drain_timer.setTimerType(Qt.TimerType.PreciseTimer)
        self.drain_timer.setInterval(DRAIN_INTERVAL_MS)
        self.drain_timer.timeout.connect(self._drain_tick)
        self.pace_timer = QTimer(self)
        self.pace_timer.setTimerType(Qt.TimerType.PreciseTimer)
        self.pace_timer.setSingleShot(True)
        self.pace_timer.timeout.connect(self._paint_frame)
        # libmpv calls the update callback on its own threads: emitting a signal there posts a queued call to the
        # UI thread (thread-safe, coalesced by update()); a callback that arrives while a paint is pending is not lost
        # either, because paintGL asks every core for update_flags() on each paint.
        self._wake.connect(self._woken, Qt.ConnectionType.QueuedConnection)
        self.frameSwapped.connect(self._swapped)

    # Layers -------------------------------------------------------------------------------------------------
    def attach(self, name, player, alpha=1.0):
        self.detach(name)
        layer = _Layer(name, player, alpha)
        self.layers[name] = layer
        player.set_update_callback(self._wake.emit)  # mpv thread -> queued repaint on the UI thread.
        if self.initialized and self._make_current():
            try:
                self._create_render_context(layer)
            finally:
                self.doneCurrent()
        self.update()
        return layer

    def detach(self, name):
        layer = self.layers.pop(name, None)
        self.seen.discard(name)
        if layer is None:
            return None
        if self._make_current():
            try:
                layer.player.free_render_context()
                layer.fbo = None
            finally:
                self.doneCurrent()
        elif layer.fbo is not None:
            self._orphan_gl(layer.fbo)
        layer.fbo = None
        if not self.layers:
            self.stop_drain()
        self.update()
        return layer.player

    def arm(self, name):
        """The core reported a decoded frame (playback-restart): show it from the next paint on."""
        layer = self.layers.get(name)
        if layer is not None and not layer.armed:
            layer.armed = True
            layer.armed_at = time.monotonic()
            self.update()

    def disarm(self, name):
        layer = self.layers.get(name)
        if layer is not None:
            layer.armed = layer.has_frame = False
            layer.armed_at = None
            self.seen.discard(name)
            self.update()

    def set_alpha(self, name, alpha):
        layer = self.layers.get(name)
        if layer is not None:
            layer.alpha = min(max(float(alpha), 0.0), 1.0)
            self.update()

    def alpha(self, name):
        layer = self.layers.get(name)
        return layer.alpha if layer is not None else 0.0

    # Presentation (0.2.5) -----------------------------------------------------------------------------------
    def pending_frames(self, now=None):
        """{layer: seconds} for layers whose decoded first frame has not been composited yet."""
        now = time.monotonic() if now is None else now
        return {name: max(0.0, now - layer.armed_at) for name, layer in self.layers.items()
                if layer.armed and not layer.has_frame and layer.armed_at is not None}

    def presentation(self):
        """Can a paint reach the screen now? visible / minimized / exposed (Wayland: frame callbacks) + paints."""
        visible = minimized = exposed = False
        try:
            visible = self.isVisible()
            window = self.window()
            handle = window.windowHandle() if window is not None else None
            minimized = bool(window is not None and window.isMinimized())
            exposed = bool(handle is not None and handle.isExposed())
        except RuntimeError:  # The window is being destroyed.
            pass
        last = self.last_paint_at
        return {'visible': visible, 'minimized': minimized, 'exposed': exposed, 'paints': self.paint_count,
                'last_paint_ms': None if last is None else round((time.monotonic() - last) * 1000)}

    def kick(self):
        """Ask for a repaint again: the widget's own update() and the window's frame-paced update request."""
        self.update()
        try:
            window = self.window()
            handle = window.windowHandle() if window is not None else None
            if handle is not None:
                handle.requestUpdate()
        except RuntimeError:
            pass

    def set_poster(self, image):
        """QImage (or path) painted under the layers until a fully opaque frame covers it."""
        if isinstance(image, (str, Path)):
            image = QImage(str(image))
        self.poster = image if image is not None and not image.isNull() else None
        self._poster_dirty = True
        self.update()

    # GL -----------------------------------------------------------------------------------------------------
    def _make_current(self):
        """True only when our context really is current: GL objects are never freed without it."""
        context = self.context()
        if not self.initialized or context is None or not context.isValid():
            return False
        self.makeCurrent()
        if QOpenGLContext.currentContext() is not context:
            log.warning('Cinema OpenGL context could not be made current')
            return False
        return True

    def _orphan_gl(self, *objects):
        """GL objects whose context cannot be made current: never destroy them without it (Wayland segfault 139,
        «QOpenGLTexturePrivate::destroy() called without a current context»). They go with the context."""
        for obj in objects:
            if obj is not None:
                _GL_ORPHANS.append(obj)

    @staticmethod
    def _proc(name):
        context = QOpenGLContext.currentContext()
        if context is None:
            return None
        address = context.getProcAddress(name)
        try:
            return int(address) if address else None
        except TypeError:
            return None

    def _create_render_context(self, layer):
        layer.player.create_render_context(self._proc)

    def initializeGL(self):
        try:
            context = self.context()
            context.aboutToBeDestroyed.connect(self._context_lost, Qt.ConnectionType.DirectConnection)
            self._blitter = QOpenGLTextureBlitter()
            if not self._blitter.create():
                raise RuntimeError('QOpenGLTextureBlitter could not be created')
            vao = self._proc(b'glBindVertexArray')
            sampler = self._proc(b'glBindSampler')
            self._bind_vao = ctypes.CFUNCTYPE(None, ctypes.c_uint)(vao) if vao else None
            self._bind_sampler = ctypes.CFUNCTYPE(None, ctypes.c_uint, ctypes.c_uint)(sampler) if sampler else None
            self.initialized = True
            for layer in self.layers.values():
                self._create_render_context(layer)
            self._poster_dirty = True
        except Exception as error:  # A driver without the needed GL: the caller falls back.
            self.initialized = False
            self.failure = str(error) or type(error).__name__
            log.warning('Cinema OpenGL initialisation failed: %s', self.failure)
            QTimer.singleShot(0, lambda: self.glFailed.emit(self.failure))

    def _context_lost(self):
        """The native window is being recreated: free GL objects; initializeGL rebuilds them."""
        if not self.initialized:
            return
        context = self.context()
        current = False
        if context is not None and context.isValid():
            self.makeCurrent()
            current = QOpenGLContext.currentContext() is context
        try:
            for layer in self.layers.values():
                layer.player.free_render_context()  # libmpv needs it before the core is destroyed.
                if not current:
                    self._orphan_gl(layer.fbo)
                layer.fbo = None
                layer.has_frame = False
            if current:
                if self._poster_texture is not None:
                    self._poster_texture.destroy()
                if self._blitter is not None:
                    self._blitter.destroy()
            else:
                log.warning('Cinema OpenGL objects released without a current context; leaving them to the driver')
                self._orphan_gl(self._poster_texture, self._blitter)
            self._poster_texture = None
            self._blitter = None
            self._poster_dirty = True
        finally:
            self.initialized = False
            self.stop_drain()
            if current:
                self.doneCurrent()

    def release(self):
        """Free every GL object while the context still exists (application shutdown)."""
        self._context_lost()

    def _restore_state(self, gl):
        """libmpv leaves its own GL bindings behind; reset them before the next core or Qt draws."""
        for target in (GL_ARRAY_BUFFER, GL_ELEMENT_ARRAY_BUFFER, GL_PIXEL_PACK_BUFFER, GL_PIXEL_UNPACK_BUFFER):
            gl.glBindBuffer(target, 0)
        for unit in range(4):
            gl.glActiveTexture(GL_TEXTURE0 + unit)
            gl.glBindTexture(GL_TEXTURE_2D, 0)
            if self._bind_sampler is not None:
                self._bind_sampler(unit, 0)
        gl.glActiveTexture(GL_TEXTURE0)
        gl.glUseProgram(0)
        if self._bind_vao is not None:
            self._bind_vao(0)
        for name, value in ((GL_UNPACK_ALIGNMENT, 4), (GL_PACK_ALIGNMENT, 4), (GL_UNPACK_ROW_LENGTH, 0), (GL_PACK_ROW_LENGTH, 0)):
            gl.glPixelStorei(name, value)
        for capability in (GL_SCISSOR_TEST, GL_DEPTH_TEST, GL_STENCIL_TEST, GL_CULL_FACE):
            gl.glDisable(capability)

    def _device_size(self):
        ratio = self.devicePixelRatioF()
        return max(1, round(self.width() * ratio)), max(1, round(self.height() * ratio))

    def paintGL(self):
        """Render the video frames that are due, then composite every layer.

        Qt also paints for its own reasons (✕ fading, focus, an expose). 0.4.12: such a paint shows the current picture
        again; a frame waiting for its display time keeps waiting for it (pace_timer)."""
        if not self.initialized:
            return
        requested, self._frame_requested = self._frame_requested, False
        if self.draining:
            self._end_drain(resumed=True)
        gl = self.context().functions()
        width, height = self._device_size()
        fresh, waiting = [], None
        for name in self.ORDER:
            layer = self.layers.get(name)
            if layer is None or not layer.player.render_context:
                continue
            flags = layer.player.update_flags()
            resized = layer.fbo is None or layer.fbo.size() != QSize(width, height)
            if resized:
                layer.fbo = QOpenGLFramebufferObject(QSize(width, height))
            redraw = resized or layer.stale or (layer.armed and not layer.has_frame)
            if not redraw and not flags & libmpv.RENDER_UPDATE_FRAME:
                continue
            if not redraw and not requested:
                ahead = self._not_due_ms(layer)
                if ahead:
                    waiting = ahead if waiting is None else min(waiting, ahead)
                    continue
            layer.player.render(layer.fbo.handle(), width, height, flip=True)
            layer.stale = False
            layer.swap_due = True
            self._restore_state(gl)
            if layer.armed and not layer.has_frame:
                layer.has_frame = True
                fresh.append(name)
        if waiting is None:
            self.pace_timer.stop()
            self._wake_at = None
        else:
            self._pace(waiting)
        gl.glBindFramebuffer(GL_FRAMEBUFFER, self.defaultFramebufferObject())
        gl.glViewport(0, 0, width, height)
        gl.glClearColor(self.background.redF(), self.background.greenF(), self.background.blueF(), 1.0)
        gl.glClear(GL_COLOR_BUFFER_BIT)
        gl.glEnable(GL_BLEND)
        gl.glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA)
        self._blitter.bind()
        viewport = QRect(0, 0, width, height)
        covered = any(l.has_frame and l.alpha >= 0.999 for l in self.layers.values())
        if not covered:
            self._draw_poster(viewport)
        full = QOpenGLTextureBlitter.targetTransform(QRectF(viewport), viewport)
        for name in self.ORDER:
            layer = self.layers.get(name)
            if layer is None or not layer.has_frame or layer.alpha <= 0.0 or layer.fbo is None:
                continue
            self._blitter.setOpacity(layer.alpha)
            self._blitter.blit(layer.fbo.texture(), full, QOpenGLTextureBlitter.Origin.OriginBottomLeft)
        self._blitter.setOpacity(1.0)
        self._blitter.release()
        gl.glDisable(GL_BLEND)
        now = time.monotonic()
        if self.first_paint_at is None:
            self.first_paint_at = now
        self.last_paint_at = now
        self.paint_count += 1
        for name in fresh:
            self.seen.add(name)
            QTimer.singleShot(0, lambda name=name: self.frameReady.emit(name))

    def _draw_poster(self, viewport):
        if self._poster_dirty:
            if self._poster_texture is not None:
                self._poster_texture.destroy()
            self._poster_texture = QOpenGLTexture(self.poster.convertToFormat(QImage.Format.Format_RGBA8888)) if self.poster else None
            if self._poster_texture is not None:
                self._poster_texture.setMinMagFilters(QOpenGLTexture.Filter.Linear, QOpenGLTexture.Filter.Linear)
            self._poster_dirty = False
        if self._poster_texture is None:
            return
        image_w, image_h = self.poster.width(), self.poster.height()
        scale = max(viewport.width() / image_w, viewport.height() / image_h)  # Cover, like the intro's panscan.
        w, h = image_w * scale, image_h * scale
        target = QRectF((viewport.width() - w) / 2.0, (viewport.height() - h) / 2.0, w, h)
        self._blitter.setOpacity(1.0)
        self._blitter.blit(self._poster_texture.textureId(), QOpenGLTextureBlitter.targetTransform(target, viewport),
                           QOpenGLTextureBlitter.Origin.OriginTopLeft)

    def _swapped(self):
        """render.h: a swap is reported for a frame that was rendered. Qt also swaps for overlay and focus repaints."""
        for layer in self.layers.values():
            if layer.swap_due:
                layer.swap_due = False
                layer.player.report_swap()

    # 0.4.10: frame pacing and the background drain ------------------------------------------------------------
    def _woken(self):
        """An mpv core queued a frame (or wants a redraw): paint it at its display time, drain it when unpainted."""
        now = time.monotonic()
        self._last_wake = now
        if not self.drain_timer.isActive():
            self.drain_timer.start()
        delay = None if self.draining else self._pace_delay()
        if delay is None or delay < 1.0:
            if self._wake_at is None:
                self._wake_at = now
            self.pace_timer.stop()
            self._paint_frame()  # Also while draining: the compositor may come back at any moment.
            return
        self._pace(delay)

    def _paint_frame(self):
        self._frame_requested = True
        self.update()

    def _pace(self, delay):
        """Paint the queued frame in ``delay`` ms (or earlier, when that is already planned)."""
        delay = min(delay, PACE_MAX_MS)
        if self._wake_at is None:
            self._wake_at = time.monotonic() + delay / 1000.0  # The drain gap counts from the paint we asked for.
        if not self.pace_timer.isActive() or self.pace_timer.remainingTime() > delay:
            self.paced_paints += 1
            self.pace_timer.start(int(delay))

    def _not_due_ms(self, layer):
        """Milliseconds until this layer's queued frame should be painted; 0.0: now."""
        if not FRAME_PACING:
            return 0.0
        try:
            ahead = layer.player.frame_delay_ms()
        except Exception:  # A core going away: just paint.
            return 0.0
        ahead = (ahead or 0.0) - PACE_LEAD_MS
        return ahead if ahead >= 1.0 else 0.0

    def _pace_delay(self):
        """Milliseconds to wait before painting (None: paint now)."""
        if not FRAME_PACING:
            return None
        delay = None
        for layer in self.layers.values():
            if not layer.player.render_context or (layer.armed and not layer.has_frame):
                continue
            try:
                ahead = layer.player.frame_delay_ms()
            except Exception:  # A core going away: just paint.
                return None
            if ahead is None:
                continue  # Nothing queued on this core.
            delay = ahead if delay is None else min(delay, ahead)
        if delay is None:
            return None
        return min(max(0.0, delay - PACE_LEAD_MS), PACE_MAX_MS)

    def _drain_tick(self):
        """Runs while mpv wakes us: when no paint followed a due frame for DRAIN_GAP_MS, consume it off-screen."""
        now = time.monotonic()
        if not self.layers:
            self.stop_drain()
            return
        if self._wake_at is None:
            if self._last_wake is None or (now - self._last_wake) * 1000.0 >= DRAIN_IDLE_MS:
                self.drain_timer.stop()  # Paused / ended: the next wake starts it again (draining stays as it is).
            return
        if not self.draining:
            if (now - self._wake_at) * 1000.0 < DRAIN_GAP_MS:
                return  # paintGL may still come.
            self.draining, self._drain_started, self._drain_blind = True, now, False
            self.drain_episodes += 1
            log.info('Cinema window is not being painted: video frames are consumed in the background')
        live = [self.layers[name] for name in self.ORDER
                if name in self.layers and self.layers[name].player.render_context]
        if not live or not self._make_current():
            self.drain_failures += 1
            self._drain_blind = True
            return
        consumed = False
        try:
            for layer in live:
                if not layer.player.update_flags() & libmpv.RENDER_UPDATE_FRAME:
                    continue
                fbo = layer.fbo
                if fbo is not None:
                    layer.player.render(fbo.handle(), fbo.width(), fbo.height(), flip=True, skip_rendering=True)
                else:
                    layer.player.render(0, 0, 0, flip=True, skip_rendering=True)
                layer.player.report_swap()
                layer.swap_due = False
                layer.stale = consumed = True
                self.drain_frames += 1
            if consumed:
                self._restore_state(self.context().functions())
        finally:
            self.doneCurrent()
        self._wake_at = None

    def _end_drain(self, resumed=False):
        if not self.draining:
            return
        gap = max(0.0, time.monotonic() - (self._drain_started or time.monotonic()))
        drained = not self._drain_blind
        self.draining, self._drain_started, self._drain_blind = False, None, False
        log.info('Cinema window is painted again after %.1f s (frames drained: %s)', gap, drained)
        if resumed:
            QTimer.singleShot(0, lambda: self.paintResumed.emit(gap, drained))

    def stop_drain(self):
        """reset() / release() / a lost context / the last layer gone: no timer may keep running."""
        self.drain_timer.stop()
        self.pace_timer.stop()
        self.draining, self._drain_started, self._drain_blind = False, None, False
        self._wake_at = None

    # Pointer ------------------------------------------------------------------------------------------------
    def _device_point(self, position):
        ratio = self.devicePixelRatioF()
        return QPointF(position.x() * ratio, position.y() * ratio)

    def mouseMoveEvent(self, event):
        self.activity.emit()
        self.mouseMoved.emit(self._device_point(event.position()))
        super().mouseMoveEvent(event)

    def mousePressEvent(self, event):
        name = _BUTTONS.get(event.button())
        if name:
            self.mouseMoved.emit(self._device_point(event.position()))
            self.mouseButton.emit(name, True)
        super().mousePressEvent(event)

    def mouseReleaseEvent(self, event):
        name = _BUTTONS.get(event.button())
        if name:
            self.mouseMoved.emit(self._device_point(event.position()))
            self.mouseButton.emit(name, False)
        super().mouseReleaseEvent(event)

    def mouseDoubleClickEvent(self, event):
        name = _BUTTONS.get(event.button())
        if name:
            self.mouseDouble.emit(name + '_DBL')
        super().mouseDoubleClickEvent(event)

    def wheelEvent(self, event):
        if self.menu_open:
            for name in self._menu_wheel_steps(event.angleDelta().y()):
                self.menuWheel.emit(name)
            event.accept()
            return
        self._menu_wheel = 0
        notches = wheel_volume_notches(event.angleDelta(), event.inverted())
        if notches:
            self.volumeWheel.emit(notches)
        event.accept()


    def _menu_wheel_steps(self, delta):
        """One WHEEL_UP / WHEEL_DOWN per wheel notch; touchpad fractions add up to whole steps.

        A turn the other way starts afresh (an opposite remainder never cancels or delays it), and one event
        gives at most MENU_WHEEL_MAX_STEPS steps, all in the same direction."""
        delta = int(delta)
        if delta and self._menu_wheel and (delta > 0) != (self._menu_wheel > 0):
            self._menu_wheel = 0
        self._menu_wheel += delta
        steps = []
        while self._menu_wheel >= 120 and len(steps) < MENU_WHEEL_MAX_STEPS:
            steps.append('WHEEL_UP')
            self._menu_wheel -= 120
        while self._menu_wheel <= -120 and len(steps) < MENU_WHEEL_MAX_STEPS:
            steps.append('WHEEL_DOWN')
            self._menu_wheel += 120
        if abs(self._menu_wheel) >= 120:
            self._menu_wheel = 0  # Notches beyond the cap are dropped, never replayed later.
        return steps


# Surface --------------------------------------------------------------------------------------------------------
class CinemaSurface(QObject):
    """Phases: idle -> intro -> warmup -> dissolve -> film (-> ended / stopped / failed)."""

    filmStarted = Signal()     # Dissolve began: the film's first frame is on screen and playing.
    filmDissolved = Signal()   # The intro is gone.
    filmEnded = Signal(int)    # 0: end of file or quit, 2: the stream failed.
    fullscreenRequested = Signal(bool)
    failed = Signal(str)       # OpenGL / libmpv cannot be used: fall back to the external mpv window.
    _events = Signal()

    PLAYING = ('dissolve', 'film')

    def __init__(self, parent=None, *, view=None, player_factory=None, timeout=FIRST_FRAME_TIMEOUT, intro=None):
        super().__init__(parent)
        self.view = view if view is not None else CinemaView()
        self.player_factory = player_factory or libmpv.Mpv
        self.timeout = timeout
        self.intro = intro              # IntroSource-like (current / refresh_async / quarantine); None: bundled only.
        self.intro_choice = BUNDLED     # What the launch on screen plays; fixed until the next present().
        self.handles = {}
        self.film_props = {}  # 0.4.10: FILM_OBSERVED values pushed by the film core.
        self.resyncs = 0      # 0.4.10: exact seeks after a window that was not painted (see _paint_resumed).
        self._deinterlace_checked = False
        self.phase = 'idle'
        self.timeline = None
        self.failure = ''
        self.presented_at = None
        self.intro_frame_at = None
        self._grace_used = False
        self._stages = {}
        self.intro_full_clip = False    # Latched at MIN_INTRO_MS: the film was not ready, the intro plays to its end.
        self._intro_decided = False
        self._intro_released_at = None
        self.film_loaded_at = None
        self.film_frame_at = None
        self.film_started_at = None
        self._film_alive = False
        self._film_exit = None
        self._film_reason = None        # 0.4.9: 'eof' / 'quit' / 'error' of the last film end (see film_end_reason).
        self._fullscreen = None
        self.menu_open = False          # The OSD track menu (kinosota_tracks.lua) is on screen.
        self.intro_target = None        # intro_source.target_for(launch): player_telegram / player_torrents.
        self._intro_pending = False     # Admin targets differ and the launch has not named its stream yet.
        self._ad = None                 # Pre-roll of the launch on screen (expect_preroll / queue_preroll).
        self._ad_token = 0
        self._loaded_core = None
        # 0.4.11 (DESK-1b): set by load_film(resume=...) for a reconnect of the film on screen. While set, present()
        # never (re)opens the intro, no Pre-roll is asked for, and the film comes back with the viewer's pause and volume.
        self.resume_point = None
        # 0.4.11 (T11): this launch's intro / Pre-roll / film reached the screen. Survives _fail()/reset() so the launch
        # continued elsewhere (external window, rebuilt surface) never replays a prestart the viewer already saw.
        self.prestart_seen = False
        self._film_fade_from = FILM_VOLUME
        self.started = threading.Event()  # Set when the film plays or ends (CinemaEngine waits on it).
        self.dissolve = QVariantAnimation(self)
        self.dissolve.setStartValue(0.0)
        self.dissolve.setEndValue(1.0)
        self.dissolve.setDuration(DISSOLVE_MS)
        self.dissolve.setEasingCurve(QEasingCurve.Type.Linear)  # Timeline applies the easing.
        self.dissolve.valueChanged.connect(self._dissolve_step)
        self.dissolve.finished.connect(self._dissolve_done)
        self.ad_fade = QVariantAnimation(self)  # Intro -> Pre-roll cross-fade (the ad already plays underneath).
        self.ad_fade.setStartValue(0.0)
        self.ad_fade.setEndValue(1.0)
        self.ad_fade.setDuration(AD_CROSSFADE_MS)
        self.ad_fade.valueChanged.connect(self._ad_fade_step)
        self.ad_fade.finished.connect(self._ad_fade_done)
        self.audio_fade = QVariantAnimation(self)
        self.audio_fade.setStartValue(1.0)
        self.audio_fade.setEndValue(0.0)
        self.audio_fade.valueChanged.connect(self._audio_fade_step)
        self.ready_timer = QTimer(self)
        self.ready_timer.setInterval(READY_POLL_MS)
        self.ready_timer.timeout.connect(self._check_ready)
        self.watchdog = QTimer(self)
        self.watchdog.setSingleShot(True)
        self.watchdog.setInterval(GL_WATCHDOG_MS)
        self.watchdog.timeout.connect(self._check_gl)
        self.frame_watch = QTimer(self)  # 0.2.5: decoded frames must reach the screen (see FRAME_WATCH_MS).
        self.frame_watch.setInterval(FRAME_WATCH_MS)
        self.frame_watch.timeout.connect(self._check_frames)
        self._presentable_since = None
        self._frame_stall = None
        self.intro_mark = QTimer(self)  # Fires at MIN_INTRO_MS after the intro was presented: decides the gate.
        self.intro_mark.setSingleShot(True)
        self.intro_mark.setInterval(MIN_INTRO_MS)
        self.intro_mark.timeout.connect(self._decide_intro_gate)
        self.ad_timer = QTimer(self)
        self.ad_timer.setInterval(READY_POLL_MS)
        self.ad_timer.timeout.connect(self._ad_tick)
        self._events.connect(self._drain, Qt.ConnectionType.QueuedConnection)
        self.film_input = FilmInput(self)  # 0.4.12: pointer, buttons, keys and wheel never wait for the core.
        self.view.frameReady.connect(self._frame_ready)
        self.view.paintResumed.connect(self._paint_resumed)
        self.view.glFailed.connect(self._fail)
        self.view.mouseMoved.connect(self._mouse_moved)
        self.view.mouseButton.connect(self._mouse_button)
        self.view.mouseDouble.connect(self.send_key)
        self.view.volumeWheel.connect(self.wheel_volume)
        self.view.menuWheel.connect(self.send_key)

    # Players ------------------------------------------------------------------------------------------------
    def _open(self, name, options):
        player = self.player_factory(list(options))
        player.set_wakeup_callback(self._events.emit)
        if name == 'film':
            player.observe('fullscreen')  # mpv's f / Esc / double-click ask the window to change mode.
            self.film_props = {}
            for prop in FILM_OBSERVED:
                player.observe(prop)
            self.film_input.bind(player)
        self.handles[name] = player
        self.view.attach(name, player, 1.0 if name == 'intro' else 0.0)
        return player

    def _close(self, name):
        if name == 'film':
            self._set_menu_open(False)
            self.film_input.bind(None)
        player = self.handles.pop(name, None)
        self.view.detach(name)
        if player is not None:
            player.terminate()

    def _open_players(self):
        """The intro starts at once; the film core is created now so loading it later costs nothing."""
        if self.intro_choice.enabled and 'intro' not in self.handles:
            intro = self._open('intro', INTRO_OPTIONS)
            intro.command('loadfile', str(self.intro_choice.video))
        if 'film' not in self.handles:
            self._open('film', FILM_OPTIONS)

    def _resolve_intro(self) -> IntroChoice:
        """Local and instant. Any problem means the bundled intro; the server is asked in the background."""
        if self.intro is None:
            return BUNDLED
        self._intro_pending = False
        try:
            choice = self._intro_for_target()
        except Exception as error:
            log.warning('Intro source failed, using the bundled intro: %s', error)
            choice = BUNDLED
        try:
            # Every launch asks the server again (no 60 s throttle): an admin switch applies to the next start.
            try:
                self.intro.refresh_async(force=True)
            except TypeError:  # An intro source without the force switch.
                self.intro.refresh_async()
        except Exception as error:
            log.info('Intro refresh could not start: %s', error)
        if not isinstance(choice, IntroChoice):
            return BUNDLED
        if choice.enabled and not Path(choice.video).is_file():
            return BUNDLED
        return choice

    def _intro_current(self, target):
        try:
            return self.intro.current(target)
        except TypeError:  # An intro source without per-target switches.
            return self.intro.current()

    def _intro_for_target(self):
        """The intro of this launch's environment. Unknown yet: play it only where every desktop target shows it."""
        if self.intro_target is not None:
            return self._intro_current(self.intro_target)
        flags = getattr(self.intro, 'player_targets', None)
        flags = flags() if callable(flags) else None
        if isinstance(flags, dict) and flags and not all(flags.values()):
            self._intro_pending = any(flags.values())  # Decided in set_intro_target once the stream is known.
            return DISABLED
        return self._intro_current(None)

    def set_intro_target(self, target):
        """Which desktop environment this launch is (``intro_source.target_for``).

        Called before ``present()`` the intro is simply resolved for it. Called while a prestart is already on
        screen (a website launch names its stream only after redeeming), a switched-off target drops the intro
        at once and the film starts on its first frame; a launch held on the still starts its intro now.
        """
        self.intro_target = target if target in PLAYER_TARGETS else None
        if self.intro is None or self.intro_target is None or self.phase not in ('intro', 'warmup') or self._ad_busy():
            return
        previous = self.intro_choice
        choice = self._resolve_intro()
        if not choice.enabled:
            self.intro_choice = choice
            if 'intro' in self.handles:
                self._close('intro')
                # Switched off for this environment: the clean splash background, never the intro's
                # final (logo) frame - it used to flash for a second before every such film.
                self.view.set_poster(None)
            if self.phase == 'warmup' and self.film_frame_at is not None:
                self._check_ready()
            return
        if previous.enabled or 'intro' in self.handles:
            return  # The intro on screen keeps playing: a clip is never swapped mid-play.
        self.intro_choice = choice
        self.presented_at, self.intro_frame_at = time.monotonic(), None
        self._arm_intro_gate()
        self.view.set_poster(choice.first_frame)
        try:
            self._open('intro', INTRO_OPTIONS).command('loadfile', str(choice.video))
        except libmpv.MpvError as error:
            log.info('Intro could not be started: %s', error)

    # Pre-roll -----------------------------------------------------------------------------------------------
    def expect_preroll(self):
        """This launch may have a Pre-roll: a ready film waits up to AD_WAIT_MS for it. Returns the launch token."""
        self._end_ad(None, notify=False)
        self._ad_token += 1
        self._ad = {'token': self._ad_token, 'state': 'pending'}
        return self._ad_token

    def queue_preroll(self, token, url, *, duration=0.0, on_start=None, on_end=None):
        """Play ``url`` after the intro and before the film. False when it came too late for this launch."""
        ad = self._ad
        if ad is None or ad['token'] != token or ad['state'] != 'pending' or self.phase not in ('intro', 'warmup', 'failed'):
            return False
        try:
            duration = float(duration or 0)
        except (TypeError, ValueError):
            duration = 0.0
        ad.update(state='queued', url=str(url), on_start=on_start, on_end=on_end, queued_at=time.monotonic(), warm=False,
                  max_s=duration + AD_GRACE_S if duration > 0 else AD_DEFAULT_MAX_S)
        if not self._warm_ad(ad):
            self._end_ad('error')
            return True
        self.ad_timer.start()
        self._ad_tick()
        return True

    def _warm_ad(self, ad):
        """Load the ad paused in its own core under the intro: its first frame is decoded before the hand-over."""
        self._close('ad')
        try:
            core = self._open('ad', AD_OPTIONS)
            self.prestart_seen = True
            core.command('loadfile', ad['url'])
        except libmpv.MpvError as error:
            log.info('Pre-roll could not be prepared: %s', error)
            self._close('ad')
            return False
        ad['core'] = core
        return True

    def _ad_warmed(self, player):
        ad = self._ad
        if ad is None or ad.get('core') is not player:
            return
        if ad['state'] == 'queued' and not ad.get('warm'):
            ad['warm'] = True
            self._ad_tick()

    def cancel_preroll(self, token=None):
        """No Pre-roll after all (none planned, PRO, offline): the film no longer waits for one."""
        ad = self._ad
        if ad is None or (token is not None and ad['token'] != token) or ad['state'] not in ('pending', 'queued'):
            return
        ad['state'] = 'done'
        self.ad_timer.stop()
        self._close('ad')
        self._resume_after_ad()

    def preroll_state(self):
        return self._ad['state'] if self._ad is not None else None

    def _ad_busy(self):
        return self._ad is not None and self._ad['state'] in ('queued', 'playing')

    # Intro gate ---------------------------------------------------------------------------------------------
    def _arm_intro_gate(self):
        self.intro_full_clip = False
        self._grace_used = False
        self._stages = {}
        self.intro_mark.setInterval(MIN_INTRO_MS)
        self._intro_released_at = None
        self._intro_decided = False
        self.intro_mark.stop()
        if self.intro_choice.enabled:
            self.intro_mark.start()

    def _film_buffered(self):
        """The film's bytes are ready to show: a decoded first frame plus a short buffer (or an idle cache)."""
        film = self.handles.get('film')
        if film is None or self.film_frame_at is None:
            return False
        cached = self.film_prop('demuxer-cache-duration')
        return (isinstance(cached, (int, float)) and cached >= PRESTART_CACHE_SECONDS) or self.film_prop('demuxer-cache-idle') is True

    def _film_progressing(self):
        """Decoded and visibly filling its cache: a film that will be ready within a moment."""
        film = self.handles.get('film')
        if film is None or self.film_frame_at is None:
            return False
        cached = self.film_prop('demuxer-cache-duration')
        return isinstance(cached, (int, float)) and cached >= INTRO_GATE_PROGRESS_S

    def _decide_intro_gate(self):
        """At the 5 s mark: a film that is not ready yet means the intro is never cut, it plays to its end."""
        self.intro_mark.stop()
        if self._intro_decided:
            return
        if (self.intro_choice.enabled and not self._grace_used and not self._film_buffered()
                and self._film_progressing()):
            # Seconds from ready: one short look again before the clip is held to its end.
            self._grace_used = True
            self.intro_mark.setInterval(INTRO_GATE_GRACE_MS)
            self.intro_mark.start()
            return
        self._intro_decided = True
        self._stage('gate_full_clip' if self.intro_choice.enabled and not self._film_buffered() else 'gate_min_intro')
        if self.intro_choice.enabled and not self._film_buffered():
            self.intro_full_clip = True

    def _stage(self, name):
        """One info line per prestart stage, in ms since present(); never a URL or a token."""
        if name in self._stages or self.presented_at is None:
            return
        self._stages[name] = elapsed = (time.monotonic() - self.presented_at) * 1000
        log.info('prestart %s +%.0f ms', name, elapsed)

    def prestart_stages(self):
        return dict(self._stages)

    def prestart_clip_active(self):
        """True while the intro clip or a Pre-roll owns the screen: the splash shows no buffering text over it."""
        if self.phase not in ('warmup', 'intro', 'failed'):
            return False
        ad = self._ad
        if ad is not None and ad['state'] in ('pending', 'queued', 'playing'):
            return True
        return bool(self.intro_choice.enabled and 'intro' in self.handles and self._intro_holds(time.monotonic()))

    def _intro_clip_ended(self):
        intro = self.handles.get('intro')
        if intro is None or self.intro_frame_at is None:
            return True  # Nothing is playing (never decoded, or already faded away): there is nothing to wait for.
        return intro.get('eof-reached') is True

    def _intro_holds(self, now):
        """True while the intro must stay on screen: its 5 s minimum, then (film not ready) to the end of its clip."""
        if not self.intro_choice.enabled or self.presented_at is None:
            return False
        if (now - self.presented_at) * 1000 < MIN_INTRO_MS:
            return True
        if not self._intro_decided:
            if self._grace_used and self.intro_mark.isActive():
                return True  # The grace look is running: its own timer decides, a poll never uses it up.
            self._decide_intro_gate()
            if not self._intro_decided:
                return True  # The grace look has just started.
        return self.intro_full_clip and not self._intro_clip_ended()

    def _intro_release_at(self, now):
        """When the intro let go of the screen: its 5 s minimum, or (full clip) the moment its end was seen."""
        if self._intro_released_at is None:
            self._intro_released_at = now if self.intro_full_clip else self.presented_at + MIN_INTRO_MS / 1000
        return self._intro_released_at

    def _ad_holds(self, now):
        ad = self._ad
        if ad is None:
            return False
        if ad['state'] in ('queued', 'playing'):
            return True
        if ad['state'] == 'pending':
            if self._intro_holds(now):
                return True  # The intro still owns the screen: AD_WAIT_MS never cancels a Pre-roll meanwhile.
            since = self.film_frame_at
            if since is not None and self.presented_at is not None and self.intro_full_clip:
                since = max(since, self._intro_release_at(now))
            if since is not None and (now - since) * 1000 >= AD_WAIT_MS:
                ad['state'] = 'done'  # The ad service is slow: the film is never held hostage by it.
                return False
            return True
        return False

    def _ad_tick(self):
        ad = self._ad
        if ad is None or ad['state'] not in ('queued', 'playing'):
            self.ad_timer.stop()
            return
        if self.phase not in ('intro', 'warmup', 'failed'):
            self._end_ad('error')
            return
        now = time.monotonic()
        core = self.handles.get('ad')
        if core is None or core is not ad.get('core'):
            self._end_ad('error')
            return
        if ad['state'] == 'queued':
            if 'intro' in self.handles and self._intro_holds(now):
                return  # The intro holds its 5 s minimum, or its whole clip when the film is not ready (ad warms up)...
            if not ad.get('warm'):
                if now - ad['queued_at'] > AD_LOAD_TIMEOUT_S:
                    self._end_ad('error')  # A creative that never decodes never blocks the film.
                return
            # ...then the warmed-up Pre-roll takes over at once. It always plays in full.
            self._start_ad(now)
            return
        if core.get('eof-reached') is True:
            self._end_ad('completion')
        elif now - ad['started_at'] > ad['max_s']:
            self._end_ad('error')

    def _start_ad(self, now):
        """The warmed-up ad starts WITH sound under the intro; the intro then cross-fades away over it."""
        ad = self._ad
        core = ad.get('core')
        try:
            core.try_set('mute', False)
            core.try_set('volume', INTRO_VOLUME)
            core.set('pause', False)
        except libmpv.MpvError as error:
            log.info('Pre-roll could not be started: %s', error)
            self._end_ad('error')
            return
        self.view.set_alpha('ad', 1.0)
        ad.update(state='playing', started_at=now, loaded=True)
        self._ad_callback(ad.get('on_start'))
        if 'intro' in self.handles:
            self.ad_fade.stop()
            self.ad_fade.start()

    def _ad_fade_step(self, value):
        intro = self.handles.get('intro')
        if intro is None:
            return
        left = 1.0 - float(value)
        self.view.set_alpha('intro', left)
        intro.try_set('volume', round(INTRO_VOLUME * left, 1))

    def _ad_fade_done(self):
        """The intro is gone for this launch: after the ad the film follows, never the intro again."""
        if self.phase in ('intro', 'warmup', 'failed') and 'ad' in self.handles:
            self._close('intro')

    def _end_ad(self, kind, *, notify=True):
        """The Pre-roll ended (completion / error): straight to the film, the intro (or its still) never returns."""
        ad = self._ad
        if ad is None or ad['state'] not in ('pending', 'queued', 'playing'):
            return
        state, ad['state'] = ad['state'], 'done'
        self.ad_timer.stop()
        if state != 'playing':
            self._close('ad')  # Warmed up but never shown: nothing of it stays on screen.
            if notify:
                self._resume_after_ad()
            return
        # Intro -> Pre-roll -> film: the film takes over from the ad's last frame. The intro still is
        # never reloaded here, so the viewer never sees the intro (or its still) a second time.
        if notify:
            self._ad_callback(ad.get('on_end'), kind)
            self._resume_after_ad()

    @staticmethod
    def _ad_callback(callback, *args):
        if callable(callback):
            try:
                callback(*args)
            except Exception as error:  # Telemetry never breaks the launch.
                log.info('Pre-roll callback failed: %s', error)

    def _resume_after_ad(self):
        if self.phase == 'warmup' and self.film_frame_at is not None:
            self.ready_timer.start()
            self._check_ready()

    def _prestart_on_screen(self):
        if 'intro' in self.handles or 'ad' in self.handles:
            return True  # The Pre-roll (or its last frame) is on screen: the intro never restarts under it.
        return not self.intro_choice.enabled and self.phase in ('intro', 'warmup', 'failed')

    def _intro_unplayable(self, player):
        """A cached custom clip mpv cannot open: switch to the bundled intro in place, drop the bad file."""
        failed = self.intro_choice
        if not failed.custom:
            return  # The bundled intro itself: keep-open holds the poster, the film still dissolves in.
        log.warning('Custom intro %s failed to play, falling back to the bundled intro', failed.version)
        self.intro_choice = BUNDLED
        if self.intro is not None:
            try:
                self.intro.quarantine(failed.version)
            except Exception as error:
                log.info('Intro quarantine failed: %s', error)
        if self.phase not in self.PLAYING:
            self.view.set_poster(BUNDLED.first_frame)
        try:
            player.command('loadfile', str(BUNDLED.video))
        except libmpv.MpvError as error:
            log.info('Bundled intro could not be loaded: %s', error)

    # Public API ---------------------------------------------------------------------------------------------
    def _rest_poster(self):
        """Picture under the layers when no intro clip is on screen.

        The intro still (its final logo frame) only when this launch really plays the intro; otherwise
        (intro off for this environment, or the environment not decided yet) nothing, so the splash
        stays its plain dark background instead of flashing the bumper's last frame.
        """
        choice = self.intro_choice
        return choice.still if choice.enabled else None

    def present(self):
        """Start (or keep) the intro; idempotent while a launch is on screen."""
        if self.phase == 'unavailable':
            return False
        if self.resume_point is not None:
            return True  # 0.4.11: a reconnect of the film is not a new launch: never the intro again.
        if self.phase in self.PLAYING or (self.phase != 'idle' and self._prestart_on_screen()):
            return True
        self.intro_choice = self._resolve_intro()
        self.presented_at = time.monotonic()
        self.intro_frame_at = None
        self.prestart_seen = False  # A new launch.
        self._arm_intro_gate()
        choice = self.intro_choice
        self.view.set_poster(choice.first_frame if choice.enabled else None)
        try:
            self._open_players()
        except libmpv.MpvError as error:
            self._fail(f'libmpv: {error}')
            return False
        if self.phase in ('idle', 'stopped', 'ended'):
            self.phase = 'intro'
        self.watchdog.start()
        self._watch_frames()
        return True

    def load_film(self, url, options=(), *, resume=None):
        """Load the film paused and muted under the intro; the dissolve starts once it is ready.

        ``resume`` (0.4.11, DESK-1b): the explicit reconnect mode (a ``ResumePoint``). The film reloads in place at its
        point: no ``present()``, so no intro and no Pre-roll come back (an intro still on screen before the first film
        frame simply continues), and the dissolve keeps the viewer's pause and volume (``_begin_dissolve``)."""
        if self.phase == 'unavailable':
            raise RuntimeError(self.failure or 'Видеоповерхность недоступна')
        self.dissolve.stop()
        self.ready_timer.stop()
        self.resume_point = resume
        if resume is None and 'intro' not in self.handles and self.phase not in self.PLAYING:
            self.present()
            if self.phase == 'unavailable':  # present() failed (libmpv): never load a film on a dead surface.
                raise RuntimeError(self.failure or 'Видеоповерхность недоступна')
        film = self.handles.get('film') or self._open('film', FILM_OPTIONS)
        reloaded = self._loaded_core is film  # This core played (or tried) a film before: a reconnect.
        self.view.disarm('film')
        self.view.set_alpha('film', 0.0)
        if 'intro' in self.handles:
            self.view.set_alpha('intro', 1.0)
        else:
            self.view.set_poster(self._rest_poster())  # A reconnect after a played intro: its logo still; no intro: plain splash.
        # 0.4.9: a reconnect resumes with --start / --aid / --sid; the core keeps options between loads, so every
        # load starts from the defaults and only this launch's own flags apply (never a previous film's position).
        for name, value in FILM_LOAD_DEFAULTS:
            film.try_set(name, value)
        for name, value in options:
            if not film.try_set(name, value):
                log.debug('mpv option %s was not accepted', name)
        film.set('pause', True)
        film.set('volume', 0)
        self._set_menu_open(False)
        if reloaded:  # A reconnect under the logo still: no menu, no controls until the film is back.
            self._film_script('kinosota_tracks', 'close')
            self._osc_visibility('never')  # A new core starts hidden by FILM_SCRIPT_OPTS.
        film.try_set('osd-level', 0)
        self._film_alive, self._film_exit, self._film_reason = True, None, None
        self.started.clear()
        self.film_loaded_at, self.film_frame_at, self.film_started_at = time.monotonic(), None, None
        self._deinterlace_checked = False
        self.phase = 'warmup'
        self._loaded_core = film
        self._watch_frames()  # Also a reconnect from a playing film: its new first frame must reach the screen.
        self._stage('load_film')
        film.command('loadfile', url, 'replace')

    def begin_resume(self, point):
        """0.4.11 (DESK-1b): a reconnect of this launch starts: from now on present() never reopens the intro (the
        reconnect status may show the splash again before load_film(resume=...) runs)."""
        if self.phase != 'unavailable':
            self.resume_point = point

    def stop_film(self):
        """Stop the film (engine.stop); the intro, if still there, keeps playing."""
        self.dissolve.stop()
        self.ready_timer.stop()
        film = self.handles.get('film')
        if film is not None and self._film_alive:
            try:
                film.command('stop')
            except libmpv.MpvError:
                pass
        self._film_alive, self._film_exit, self._film_reason = False, None, None
        self.resume_point = None  # The next load is a new launch unless it says otherwise.
        self._set_menu_open(False)
        self.started.set()
        self.view.disarm('film')
        self.view.set_alpha('film', 0.0)
        intro = self.handles.get('intro')
        if intro is not None:
            self.view.set_alpha('intro', 1.0)
            intro.try_set('volume', INTRO_VOLUME)
        if self.phase not in ('idle', 'unavailable'):
            self.phase = 'intro' if intro is not None else 'stopped'

    def reset(self):
        """The window is hidden: nothing may keep playing."""
        self.dissolve.stop()
        self.audio_fade.stop()
        self.ad_fade.stop()
        self.ready_timer.stop()
        self.intro_mark.stop()
        self.watchdog.stop()
        self.frame_watch.stop()
        self.ad_timer.stop()
        self._ad = None
        self.resume_point = None
        for name in list(self.handles):
            self._close(name)
        self._film_alive, self._film_exit, self._film_reason = False, None, None
        self.started.set()
        if self.phase != 'unavailable':
            self.phase = 'idle'

    def shutdown(self):
        self.reset()
        self.view.release()

    def fade_audio(self, duration_ms):
        """Fade every sound out (cancel while the window fades); the film from the level the viewer set."""
        self.audio_fade.stop()
        self._film_fade_from = self._film_volume_level()
        self.audio_fade.setDuration(max(1, int(duration_ms)))
        self.audio_fade.start()

    def film_state(self):
        return self.phase

    def film_alive(self):
        return self._film_alive

    def film_exit_code(self):
        return self._film_exit

    def film_end_reason(self):
        """0.4.9: why the last film ended: 'eof' (end-of-file: the end, or a dropped stream), 'quit' (the
        viewer's «q»), 'error' (the stream failed) or None (still playing / stopped by the player)."""
        return self._film_reason

    def film_player(self):
        return self.handles.get('film')

    def _auto_deinterlace(self, film):
        """0.4.10: libmpv without --deinterlace=auto (0.35): look at the first decoded frame of each load once and
        switch yadif on for an interlaced one (1080i broadcasts); progressive films keep their full resolution."""
        if self._deinterlace_checked or 'deinterlace' not in (getattr(film, 'rejected', None) or ()):
            return
        self._deinterlace_checked = True
        try:
            interlaced = film.get('video-frame-info/interlaced')
        except Exception:
            return
        if interlaced is True and film.try_set('deinterlace', 'yes'):
            log.info('Interlaced film: deinterlacing switched on')

    def film_prop(self, name):
        """0.4.10: the film core's last pushed value of an observed property (FILM_OBSERVED), never a blocking call
        once mpv pushed it; a core that never pushed it (fakes, a property mpv does not know) is asked directly."""
        film = self.handles.get('film')
        if film is None:
            return None
        if name in self.film_props:
            return self.film_props[name]
        try:
            return film.get(name)
        except Exception:
            return None

    def film_values(self, names):
        """0.4.10: the playback monitor's sample, read from the pushed values (see FILM_OBSERVED)."""
        return {name: self.film_prop(name) for name in names}

    def _paint_resumed(self, gap, drained):
        """0.4.10: the window is painted again after a background drain (CinemaView.paintResumed).

        A drain that kept consuming frames leaves nothing to catch up; a drain without GL context (or a drift
        above RESYNC_AVSYNC_S) is re-aligned with one exact seek to the current second, never a fast-forward race."""
        film = self.handles.get('film')
        if film is None or self.phase not in self.PLAYING or self.film_prop('pause') is True:
            return
        drift = None
        if drained:
            try:
                drift = film.get('avsync')
            except Exception:
                drift = None
            if not isinstance(drift, (int, float)) or abs(drift) <= RESYNC_AVSYNC_S:
                return
        elif gap < RESYNC_GAP_S:
            return
        position = self.film_prop('time-pos')
        if not isinstance(position, (int, float)) or position < 0:
            return
        try:
            film.command('seek', f'{position:.3f}', 'absolute+exact')
        except libmpv.MpvError as error:
            log.info('Film resync after %.1f s without paint failed: %s', gap, error)
            return
        self.resyncs += 1
        log.info('Film re-aligned after %.1f s without paint (drained %s, drift %s)', gap, drained, drift)

    def accepts_input(self):
        return self.phase in self.PLAYING and 'film' in self.handles

    def set_fullscreen(self, full):
        """Mirror the window mode into mpv so its f / Esc / double-click bindings toggle correctly."""
        self._fullscreen = bool(full)
        film = self.handles.get('film')
        if film is not None:
            film.try_set('fullscreen', bool(full))

    def _film_script(self, script, *args):
        """script-message-to one of the film core's scripts; quietly nothing while they are still loading."""
        film = self.handles.get('film')
        if film is None:
            return False
        try:
            film.command('script-message-to', script, *args)
        except libmpv.MpvError:
            return False
        return True

    def _osc_visibility(self, mode):
        return self._film_script('osc', 'osc-visibility', mode, 'no-osd')

    def _set_menu_open(self, value):
        self.menu_open = bool(value)
        self.view.menu_open = self.menu_open
        self.view._menu_wheel = 0

    def release_mouse(self, name='MBTN_LEFT'):
        """The window manager took the pointer (window move): mpv must not keep the button held."""
        self._mouse_button(name, False)

    def send_key(self, name):
        if name and self.accepts_input():
            self.film_input.send('keypress', name)

    def wheel_volume(self, notches):
        """The mouse wheel changes the film volume and never seeks.

        The wheel is not forwarded to mpv as WHEEL_UP / WHEEL_DOWN: the bundled libmpv binds those to
        «seek ±10 s» and its OSC seek bar reacts to them too, so the film jumped while the volume moved.
        Only the open track menu gets them (CinemaView.menuWheel): there they scroll its list.
        """
        step = round(WHEEL_VOLUME_STEP * float(notches), 2)
        if step and self.accepts_input():
            self.film_input.send('osd-auto', 'add', 'volume', f'{step:g}')  # mpv clamps it and shows its volume bar.

    def _film_volume_level(self):
        film = self.handles.get('film')
        level = film.get('volume') if film is not None and self.phase == 'film' else None
        if isinstance(level, bool) or not isinstance(level, (int, float)):
            return FILM_VOLUME
        return float(level)

    # Events -------------------------------------------------------------------------------------------------
    def _drain(self):
        for name, player in list(self.handles.items()):
            for _ in range(256):
                event = player.wait_event(0)
                if event is None:
                    break
                self._event(name, player, event)
                if self.handles.get(name) is not player:
                    break

    def _event(self, name, player, event):
        if event.id == libmpv.EVENT_COMMAND_REPLY:
            if name == 'film':
                self.film_input.replied(event.reply)
            return
        if name == 'film' and event.id == libmpv.EVENT_FILE_LOADED:
            self._stage('file_loaded')
        if event.id == libmpv.EVENT_PLAYBACK_RESTART:
            self.view.arm(name)
            if name == 'ad':
                self._ad_warmed(player)
            elif name == 'film':
                self._auto_deinterlace(player)
        elif name == 'ad' and event.id == libmpv.EVENT_SHUTDOWN:
            self._close('ad')
            if self._ad is not None and self._ad['state'] in ('queued', 'playing'):
                self._end_ad('error')
        elif name == 'ad' and event.id == libmpv.EVENT_END_FILE and event.reason == libmpv.END_ERROR:
            if self._ad is not None and self._ad['state'] in ('queued', 'playing'):
                self._end_ad('error')  # A broken creative is skipped; the film is never blocked by it.
        elif event.id == libmpv.EVENT_PROPERTY_CHANGE and name == 'film' and event.name in FILM_OBSERVED:
            self.film_props[event.name] = event.value
        elif event.id == libmpv.EVENT_PROPERTY_CHANGE and event.name == 'fullscreen' and name == 'film':
            if isinstance(event.value, bool) and event.value != self._fullscreen and self.accepts_input():
                self._fullscreen = event.value
                self.fullscreenRequested.emit(event.value)
        elif name == 'film' and event.id == libmpv.EVENT_END_FILE:
            if event.reason == libmpv.END_EOF:
                self._film_finished(0, 'eof')
            elif event.reason == libmpv.END_QUIT:
                self._film_finished(0, 'quit')
            elif event.reason == libmpv.END_ERROR:
                self._film_finished(2, 'error')
        elif name == 'film' and event.id == libmpv.EVENT_CLIENT_MESSAGE:
            self._client_message(getattr(event, 'args', None) or [])
        elif name == 'film' and event.id == libmpv.EVENT_SHUTDOWN:
            # «q» in the film: mpv's core is gone, the next launch opens a new one.
            self._close('film')
            if self._film_alive:
                self._film_finished(0, 'quit')
        elif name == 'intro' and event.id == libmpv.EVENT_SHUTDOWN:
            self._close('intro')
        elif name == 'intro' and event.id == libmpv.EVENT_END_FILE and event.reason == libmpv.END_ERROR:
            self._intro_unplayable(player)

    def _client_message(self, args):
        """«script-message kinosota-menu open|closed» from kinosota_tracks.lua."""
        if len(args) >= 2 and args[0] == MENU_STATE_MESSAGE:
            self._set_menu_open(args[1] == 'open' and self.accepts_input())

    def _film_finished(self, code, reason=None):
        if not self._film_alive:
            return
        was_playing = self.phase in self.PLAYING
        self.ready_timer.stop()
        self._film_alive, self._film_exit, self._film_reason = False, code, reason
        self.started.set()
        if was_playing:
            if self.dissolve.state() == QVariantAnimation.State.Running:
                self.dissolve.stop()
                self._dissolve_done()
            self.phase = 'ended'
        else:
            # Failed before its first frame: the intro stays (no black screen) while the caller retries.
            self.view.disarm('film')
            self.phase = 'failed' if code else 'ended'
        self.filmEnded.emit(code)

    def _frame_ready(self, name):
        now = time.monotonic()
        if name == 'intro' and self.intro_frame_at is None:
            self.intro_frame_at = now
            self.prestart_seen = True
            self.watchdog.stop()
            if self.presented_at is not None:
                log.info('Intro first frame after %.0f ms', (now - self.presented_at) * 1000)
        elif name == 'film' and self.phase == 'warmup' and self.film_frame_at is None:
            self.film_frame_at = now
            if self.film_loaded_at is not None:
                log.info('Film first frame decoded after %.0f ms', (now - self.film_loaded_at) * 1000)
            self._stage('first_frame')
            self.ready_timer.start()
            self._check_ready()

    def _check_ready(self):
        """Smart prestart: a decoded first frame plus a little buffer, or the hold limit."""
        if self.phase != 'warmup' or self.film_frame_at is None:
            self.ready_timer.stop()
            return
        film = self.handles.get('film')
        if film is None:
            return
        now = time.monotonic()
        if self._film_buffered():
            self._stage('buffered')
        resuming = self.resume_point is not None and 'intro' not in self.handles and 'ad' not in self.handles
        if resuming:
            cached = self.film_prop('demuxer-cache-duration')
            idle = self.film_prop('demuxer-cache-idle')
            held = (now - self.film_frame_at) * 1000
            if (isinstance(cached, (int, float)) and cached >= PRESTART_CACHE_SECONDS) or idle is True \
                    or held >= NO_INTRO_MAX_HOLD_MS:
                self._begin_dissolve()  # 0.4.11: a reconnect: no intro gate, no Pre-roll hold.
            return
        if self._ad_holds(now):
            return  # Intro -> Pre-roll -> film: the warmed-up film waits for the ad.
        with_intro = self.intro_choice.enabled
        if self._intro_holds(now):
            return  # Film not ready at the 5 s mark: the intro plays to its end, never a black screen.
        cached = self.film_prop('demuxer-cache-duration')
        idle = self.film_prop('demuxer-cache-idle')
        held = (now - self.film_frame_at) * 1000
        hold_limit = PRESTART_MAX_HOLD_MS if with_intro else NO_INTRO_MAX_HOLD_MS
        if (isinstance(cached, (int, float)) and cached >= PRESTART_CACHE_SECONDS) or idle is True or held >= hold_limit:
            self._begin_dissolve()

    def _begin_dissolve(self):
        film = self.handles.get('film')
        if film is None or self.phase != 'warmup':
            return
        self.ready_timer.stop()
        self.phase = 'dissolve'
        self.prestart_seen = True
        self.film_started_at = time.monotonic()
        self._stage('dissolve')
        self.timeline = Timeline()
        if self._fullscreen is not None:
            film.try_set('fullscreen', self._fullscreen)
        # 0.4.11 (DESK-1c): a reconnect of a paused film stays paused: never «play, then a late pause».
        film.set('pause', bool(self.resume_point is not None and self.resume_point.paused))
        self.started.set()
        self.filmStarted.emit()
        if 'intro' in self.handles or 'ad' in self.handles:
            self.dissolve.start()
        else:
            self._dissolve_step(1.0)
            self._dissolve_done()

    def _dissolve_step(self, value):
        if self.timeline is None:
            self.timeline = Timeline()
        self.timeline.set_progress(value)
        self.view.set_alpha('film', self.timeline.film_alpha)
        self.view.set_alpha('intro', self.timeline.intro_alpha)
        intro, film, ad = self.handles.get('intro'), self.handles.get('film'), self.handles.get('ad')
        if intro is not None:
            intro.try_set('volume', round(INTRO_VOLUME * self.timeline.intro_volume, 1))
        if ad is not None:
            ad.try_set('volume', round(INTRO_VOLUME * self.timeline.intro_volume, 1))
        if film is not None:
            film.try_set('volume', round(self._film_target_volume() * self.timeline.film_volume, 1))

    def _film_target_volume(self):
        """FILM_VOLUME for a new film; the viewer's own level for a reconnect (0.4.11)."""
        level = getattr(self.resume_point, 'volume', None)
        if isinstance(level, bool) or not isinstance(level, (int, float)):
            return FILM_VOLUME
        return max(0.0, float(level))

    def _dissolve_done(self):
        if self.phase not in self.PLAYING:
            return
        self._dissolve_step(1.0)
        self.ad_fade.stop()
        self._close('intro')
        self._close('ad')
        self.view.set_poster(self._rest_poster())
        film = self.handles.get('film')
        if film is not None:
            film.try_set('volume', self._film_target_volume())
            film.try_set('osd-level', 1)
        self.resume_point = None  # The reconnect is complete: the film plays on (or stays paused) as before.
        self._osc_visibility('auto')  # mpv's own controls appear on the film only, never over the intro.
        if self.phase == 'dissolve':
            self.phase = 'film'
        self.filmDissolved.emit()

    def _audio_fade_step(self, value):
        for name, player in self.handles.items():
            base = INTRO_VOLUME if name in ('intro', 'ad') else self._film_fade_from
            if name == 'film' and self.phase == 'dissolve' and self.timeline is not None:
                base *= self.timeline.film_volume
            player.try_set('volume', round(base * float(value), 1))

    # Input --------------------------------------------------------------------------------------------------
    def _mouse_moved(self, point):
        if self.accepts_input():
            self.film_input.move(point.x(), point.y())

    def _mouse_button(self, name, down):
        if self.accepts_input():
            self.film_input.send('keydown' if down else 'keyup', name)

    # Failure ------------------------------------------------------------------------------------------------
    def _exposed(self):
        """Has the compositor really mapped the window (Wayland configures it well after show())?"""
        try:
            window = self.view.window()
            handle = window.windowHandle() if window is not None else None
            return bool(handle is not None and handle.isExposed())
        except RuntimeError:
            return False

    def _check_gl(self):
        if self.phase in ('idle', 'unavailable') or self.view.initialized:
            return
        if not self.view.isVisible():
            log.info('Cinema GL watchdog: the window was hidden before OpenGL started; nothing to fall back from')
            return
        waited = (time.monotonic() - self.presented_at) * 1000 if self.presented_at is not None else GL_EXPOSE_LIMIT_MS
        exposed = self._exposed()
        if not self.view.failure and not exposed and waited < GL_EXPOSE_LIMIT_MS:
            log.info('Cinema GL watchdog: window not exposed by the compositor after %.0f ms, waiting', waited)
            self.watchdog.start()
            return
        platform = QGuiApplication.platformName() if QGuiApplication.instance() else ''
        self._fail(self.view.failure or f'OpenGL context was not created after {waited:.0f} ms '
                                        f'(platform {platform or "unknown"}, exposed {exposed})')

    def _watch_frames(self):
        if not self.frame_watch.isActive():
            self._presentable_since, self._frame_stall = None, None
            self.frame_watch.start()

    def _check_frames(self):
        """After initializeGL: every decoded first frame (intro, Pre-roll, film) must be composited.

        Before 0.2.5 the GL watchdog ended with initializeGL(), so a window that stopped painting (Wayland withholds
        frame callbacks from a locked / blanked screen or a minimized window) held the prestart in warmup forever
        without a word. Hidden, minimized and unpresented windows still wait (nothing is lost: the frame is drawn the
        moment the compositor shows the window); only a visible, exposed window without the frame fails over."""
        if self.phase not in ('intro', 'warmup', 'failed'):
            self.frame_watch.stop()
            return
        view = self.view
        pending, presentation = getattr(view, 'pending_frames', None), getattr(view, 'presentation', None)
        if not getattr(view, 'initialized', False) or pending is None or presentation is None:
            return  # No context yet: _check_gl (GL_WATCHDOG_MS / GL_EXPOSE_LIMIT_MS) owns that stage.
        now = time.monotonic()
        state = presentation()
        if state['visible'] and not state['minimized'] and state['exposed']:
            if self._presentable_since is None:
                self._presentable_since = now
        else:
            self._presentable_since = None
        stalled = {name: age for name, age in pending(now).items() if age * 1000 >= FRAME_STALL_MS}
        if not stalled:
            if self._frame_stall is not None:
                log.info('Cinema frames reach the screen again (%s)', self._frame_stall)
            self._frame_stall = None
            return
        names = '+'.join(sorted(stalled))
        if not state['visible'] or state['minimized']:
            reason = 'window hidden or minimized: waiting'
        elif not state['exposed']:
            reason = 'compositor is not presenting the window (locked or blanked screen?): waiting'
        else:
            waited = min(max(stalled.values()), now - self._presentable_since) * 1000
            if waited >= FRAME_PRESENT_LIMIT_MS:
                platform = QGuiApplication.platformName() if QGuiApplication.instance() else ''
                self._fail(f'no {names} frame reached the screen {waited:.0f} ms after it was decoded '
                           f'(platform {platform or "unknown"}, exposed True, paints {state["paints"]})')
                return
            reason = 'exposed window not painting: repaint requested'
        if self._frame_stall != reason:
            log.warning('Cinema %s frame decoded %.0f ms ago but not on screen: %s (paints %s, last paint %s ms ago)',
                        names, max(stalled.values()) * 1000, reason, state['paints'], state['last_paint_ms'])
            self._frame_stall = reason
        if state['visible']:
            view.kick()

    def _fail(self, reason):
        if self.phase == 'unavailable':
            return
        log.warning('Cinema prestart disabled for this surface (phase %s): %s', self.phase, reason)
        self.failure = str(reason)
        film_was_loading = self._film_alive
        self.reset()
        self.phase = 'unavailable'
        self._film_alive, self._film_exit = False, (2 if film_was_loading else None)
        self._film_reason = 'error' if film_was_loading else None
        self.failed.emit(self.failure)


# Engine adapter -------------------------------------------------------------------------------------------------
class _Dispatcher(QObject):
    call = Signal(object)

    def __init__(self):
        super().__init__()
        self.call.connect(self.run_job, Qt.ConnectionType.QueuedConnection)

    @Slot(object)
    def run_job(self, job):
        job()


def options_from_args(args):
    """['--alang=ru,rus', '--aid=2', '--force-media-title=X', '--fullscreen'] -> [(name, value)] minus window flags."""
    options = []
    for arg in args or ():
        if not isinstance(arg, str) or not arg.startswith('--'):
            continue
        name, has_value, value = arg[2:].partition('=')
        if not has_value:
            name, value = (name[3:], 'no') if name.startswith('no-') else (name, 'yes')
        if name and name not in WINDOW_OPTIONS:
            options.append((name, value))
    return options


class CinemaEngine:
    """engine.Mpv-compatible facade: launch code keeps calling start/stop/alive/wait_playback_started."""

    executable = 'libmpv'
    UI_TIMEOUT = 5.0

    def __init__(self, surface):
        self.surface = surface
        self.fallback = None    # 0.2.4: the external engine.Mpv that replaces a failed surface (set by the owner).
        self._external = None   # ...once a start was handed to it: every later call goes there too.
        self._dispatcher = _Dispatcher()
        self._dispatcher.moveToThread(surface.thread())

    def _surface_failed(self):
        return getattr(self.surface, 'phase', None) == 'unavailable'

    def _ui(self, fn):
        """Run fn on the surface's (UI) thread and return its result; workers block until it ran."""
        if QThread.currentThread() is self.surface.thread():
            return fn()
        done, box = threading.Event(), {}

        def job():
            try:
                box['value'] = fn()
            except BaseException as error:  # Re-raised in the calling worker.
                box['error'] = error
            finally:
                done.set()

        self._dispatcher.call.emit(job)
        if not done.wait(self.UI_TIMEOUT):
            raise TimeoutError('Видеоповерхность не отвечает')
        if 'error' in box:
            raise box['error']
        return box.get('value')

    def prewarm(self, *, extra_args=()):
        """The intro already runs under the splash; the film core is created with it."""

    def start(self, url, *, extra_args=()):
        parts = urlsplit(url)
        if parts.scheme != 'https' or not parts.netloc or parts.username or parts.password:
            raise ValueError('Only HTTPS media URLs are supported')
        options = options_from_args(extra_args)
        if self.fallback is not None and self._surface_failed():
            return self._start_external(url, extra_args, self.surface.failure)
        try:
            self._ui(lambda: self.surface.load_film(url, options))
        except libmpv.MpvError as error:
            raise RuntimeError(f'Не удалось запустить воспроизведение ({error}).') from error
        except RuntimeError as error:
            # The surface broke while this start was on its way: the launch continues in the external window.
            if self.fallback is not None and self._surface_failed():
                return self._start_external(url, extra_args, error)
            raise
        self._external = None

    def resume(self, url, *, extra_args=(), point=None):
        """0.4.11 (DESK-1b): the one reconnect path of Window and Direct. The film core reloads in place at ``point``
        (``--start``/``--aid``/``--sid``/``--pause``/``--volume`` in ``extra_args``) with the explicit resume mode set
        before ``load_film``: no stop_film(), no present(), so the intro and the Pre-roll never come back."""
        parts = urlsplit(url)
        if parts.scheme != 'https' or not parts.netloc or parts.username or parts.password:
            raise ValueError('Only HTTPS media URLs are supported')
        if self._external is not None or (self.fallback is not None and self._surface_failed()):
            external = self._external or self.fallback
            external.stop()
            if self._external is None:
                return self._start_external(url, extra_args, self.surface.failure)
            return external.start(url, extra_args=extra_args)
        options = options_from_args(extra_args)
        try:
            self._ui(lambda: self.surface.load_film(url, options, resume=point))
        except libmpv.MpvError as error:
            raise RuntimeError(f'Не удалось возобновить воспроизведение ({error}).') from error
        except RuntimeError as error:
            if self.fallback is not None and self._surface_failed():
                return self._start_external(url, extra_args, error)
            raise

    def resumes_in_place(self):
        """0.4.11: the film core of the surface reloads in place (no stop before the reconnect)."""
        return self._external is None and not self._surface_failed()

    def begin_resume(self, point):
        """0.4.11: the explicit resume mode is set at the start of a reconnect, before any status or splash."""
        if not self.resumes_in_place():
            return
        try:
            self._ui(lambda: self.surface.begin_resume(point))
        except TimeoutError:
            pass

    def warm_in_surface(self, attempt):
        """0.2.9: the first start of a launch under the cinema surface hands the stream to libmpv at once.

        The separate warm-up GET (own TLS handshake, 64 KiB thrown away) used to run BEFORE libmpv opened the stream, so
        the film started buffering only after it, seconds into the intro. libmpv reconnects itself (FILM_OPTIONS) and a
        failed first attempt is retried by the launch with the blocking warm-up (attempt > 0). One connection per
        stream token matters too: the node answers 429 above four."""
        return attempt == 0 and self._external is None and not self._surface_failed()

    def _start_external(self, url, extra_args, reason):
        log.warning('Cinema surface unavailable (%s): this launch continues in the external mpv window', reason)
        self._external = self.fallback
        return self._external.start(url, extra_args=extra_args)

    def stop(self):
        if self._external is not None:
            self._external.stop()
            return
        try:
            self._ui(self.surface.stop_film)
        except TimeoutError:
            pass

    def alive(self):
        if self._external is not None:
            return self._external.alive()
        return self.surface.film_alive()

    def exit_code(self):
        if self._external is not None:
            return self._external.exit_code()
        return self.surface.film_exit_code()

    def end_reason(self):
        """0.4.9: 'eof' / 'quit' / 'error' / 'signal' of the film that ended (see resilience.end_kind)."""
        if self._external is not None:
            reason = getattr(self._external, 'end_reason', None)
            return reason() if callable(reason) else None
        return self.surface.film_end_reason()

    def samples_inline(self):
        """0.4.9: property reads of the in-window core are instant and must stay on the UI thread (the core may
        be destroyed there); the external window answers over IPC and is sampled from a worker."""
        return self._external is None

    def command(self, command):
        """The JSON-IPC style command list of engine.Mpv, applied to the film core."""
        if self._external is not None:
            return self._external.command(command)
        if not command:
            return None
        verb = command[0]
        if verb == 'set_property' and len(command) >= 2 and command[1] in ('fullscreen', 'geometry'):
            return None  # The splash window is the video window and handles its own mode.
        player = self.surface.film_player()
        if player is None or not self.surface.film_alive():
            raise OSError('mpv is not running')
        if verb == 'get_property' and len(command) == 2:
            return player.get(command[1])
        if verb == 'set_property' and len(command) == 3:
            player.set(command[1], command[2])
            return None
        try:
            player.command(*command)
        except libmpv.MpvError as error:
            raise RuntimeError('mpv отклонил команду воспроизведения.') from error
        return None

    def property(self, name):
        if self._external is not None:
            return self._external.property(name)
        if name in FILM_OBSERVED:
            return self.surface.film_prop(name)  # 0.4.10: pushed by the core, no blocking read on the UI thread.
        player = self.surface.film_player()
        return player.get(name) if player is not None else None

    def observed_values(self, names):
        """0.4.10: resilience.read_engine's sample without a single synchronous mpv call (None: ask property())."""
        if self._external is not None or self.surface.film_player() is None:
            return None
        return self.surface.film_values(names)

    def enable_osc(self):
        """The surface shows the OSC itself when the dissolve ends."""
        if self._external is not None:
            self._external.enable_osc()

    def wait_playback_started(self, timeout=FIRST_FRAME_TIMEOUT, *, cancelled=lambda: False, interval=0.1,
                              sleep=time.sleep, clock=time.monotonic):
        """'playing' once the dissolve starts; 'eof', 'exited', 'cancelled' or 'timeout' like engine.Mpv."""
        if self._external is not None:
            return self._external.wait_playback_started(timeout, cancelled=cancelled, interval=interval, sleep=sleep,
                                                        clock=clock)
        deadline = clock() + max(float(timeout), 0.0)
        while True:
            if cancelled():
                return 'cancelled'
            if self.surface.film_state() in CinemaSurface.PLAYING:
                return 'playing'
            if not self.surface.film_alive():
                return 'eof' if self.surface.film_exit_code() == 0 else 'exited'
            if clock() >= deadline:
                return 'timeout'
            sleep(interval)
