"""Desktop Player 0.4.10 (TZ player-occlusion-seek-smoothness).

1. A window the compositor stops painting (minimised, covered, screen off) never pauses mpv's video output: the
   background drain consumes frames with SKIP_RENDERING; framedrop=decoder+vo; a film keeps the PC awake.
2. A seek that never lands is a stall on its own clock and reopens exactly at its target; the OSC coalesces drags.
3. 50 / 60 fps: frames are paced to their display time, the playback monitor never blocks the UI thread.
"""
import ctypes
import math
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from kinosota_player import cinema, libmpv, power, resilience
from kinosota_player.cinema import CinemaEngine, CinemaView
from kinosota_player.resilience import PlaybackMonitor, ResumePoint, read_engine

from test_cinema import URL, make_surface, playing_film, push, qt_app

OSC = Path(cinema.__file__).parent / 'assets' / 'mpv' / 'osc.lua'


# 1. libmpv: SKIP_RENDERING and NEXT_FRAME_INFO ------------------------------------------------------------------
class RenderLib:
    def __init__(self, target=0, now=0, flags=libmpv.RENDER_FRAME_INFO_PRESENT, code=0):
        self.calls, self.target, self.now, self.flags, self.code = [], target, now, flags, code

    def mpv_render_context_render(self, ctx, params):
        seen, i = {}, 0
        while params[i].type != libmpv.RENDER_INVALID:
            seen[params[i].type] = params[i].data
            i += 1
        skip = ctypes.cast(seen[libmpv.RENDER_SKIP_RENDERING], ctypes.POINTER(ctypes.c_int)).contents.value
        block = ctypes.cast(seen[libmpv.RENDER_BLOCK_FOR_TARGET_TIME], ctypes.POINTER(ctypes.c_int)).contents.value
        self.calls.append({'skip': skip, 'block': block, 'advanced': libmpv.RENDER_ADVANCED_CONTROL in seen})

    def mpv_render_context_get_info(self, ctx, param):
        info = ctypes.cast(param.data, ctypes.POINTER(libmpv.mpv_render_frame_info)).contents
        info.flags, info.target_time = self.flags, self.target
        return self.code

    def mpv_get_time_us(self, handle):
        return self.now


def bare_player(lib):
    player = libmpv.Mpv.__new__(libmpv.Mpv)
    player.lib, player.handle, player.render_context = lib, 1, 1
    return player


def test_render_can_consume_a_frame_without_drawing_it_and_never_blocks():
    lib = RenderLib()
    player = bare_player(lib)
    player.render(0, 640, 360)
    player.render(0, 640, 360, skip_rendering=True)
    assert lib.calls == [{'skip': 0, 'block': 0, 'advanced': False}, {'skip': 1, 'block': 0, 'advanced': False}]
    assert (libmpv.RENDER_SKIP_RENDERING, libmpv.RENDER_NEXT_FRAME_INFO) == (13, 11)


def test_frame_delay_follows_next_frame_info_in_microseconds_or_nanoseconds():
    present, redraw = libmpv.RENDER_FRAME_INFO_PRESENT, libmpv.RENDER_FRAME_INFO_PRESENT | libmpv.RENDER_FRAME_INFO_REDRAW
    assert bare_player(RenderLib(target=1_020_000, now=1_000_000)).frame_delay_ms() == pytest.approx(20.0)
    assert bare_player(RenderLib(target=1_020_000_000, now=1_000_000)).frame_delay_ms() == pytest.approx(20.0)
    assert bare_player(RenderLib(target=990_000, now=1_000_000)).frame_delay_ms() == 0.0      # already due
    assert bare_player(RenderLib(target=1_020_000, now=1_000_000, flags=redraw)).frame_delay_ms() == 0.0
    assert bare_player(RenderLib(target=1_020_000, now=1_000_000, flags=0)).frame_delay_ms() is None  # nothing queued
    assert bare_player(RenderLib(target=1_020_000, now=1_000_000, code=-1)).frame_delay_ms() is None
    old = bare_player(object())                                                              # libmpv without get_info
    assert old.next_frame_info() is None and old.frame_delay_ms() is None and present


# 1. CinemaView background drain -----------------------------------------------------------------------------------
class DrainPlayer:
    def __init__(self, delay=None):
        self.render_context, self.frames, self.rendered, self.swaps, self.delay = True, 0, [], 0, delay

    def update_flags(self):
        if self.frames:
            self.frames -= 1
            return libmpv.RENDER_UPDATE_FRAME
        return 0

    def render(self, fbo, width, height, flip=True, skip_rendering=False):
        self.rendered.append(skip_rendering)

    def report_swap(self):
        self.swaps += 1

    def frame_delay_ms(self):
        return self.delay

    def set_update_callback(self, fn):
        self.wake = fn

    def free_render_context(self):
        self.render_context = None


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def drain_view(monkeypatch, player, current=True):
    qt_app()
    clock = Clock()
    monkeypatch.setattr(cinema.time, 'monotonic', clock)
    view = CinemaView()
    view.attach('film', player)
    view.initialized = True
    monkeypatch.setattr(view, '_make_current', lambda: current)
    monkeypatch.setattr(view, 'doneCurrent', lambda: None)
    monkeypatch.setattr(view, '_restore_state', lambda gl: None)

    class Ctx:
        def functions(self):
            return None
    monkeypatch.setattr(view, 'context', lambda: Ctx())
    return view, clock


def test_unpainted_frames_are_drained_off_screen_and_never_stall_mpv(monkeypatch):
    film = DrainPlayer()
    view, clock = drain_view(monkeypatch, film)
    resumed = []
    view.paintResumed.connect(lambda gap, drained: resumed.append((gap, drained)))
    film.frames = 1
    view._woken()
    assert view.drain_timer.isActive() and view.drain_timer.interval() == cinema.DRAIN_INTERVAL_MS
    clock.now += (cinema.DRAIN_GAP_MS - 10) / 1000
    view._drain_tick()
    assert not view.draining and film.rendered == []          # paintGL may still come
    clock.now += 0.02
    view._drain_tick()
    assert view.draining and view.drain_episodes == 1
    assert film.rendered == [True] and film.swaps == 1        # consumed with SKIP_RENDERING, swap reported
    assert view.layers['film'].stale                          # the FBO must be redrawn on the next real paint
    for _ in range(120):                                      # two seconds of 60 fps behind a covered window
        film.frames += 1
        view._woken()
        clock.now += cinema.DRAIN_INTERVAL_MS / 1000
        view._drain_tick()
    assert view.drain_frames == 121 and film.rendered == [True] * 121 and film.swaps == 121
    clock.now += cinema.DRAIN_IDLE_MS / 1000                  # paused: the timer stops by itself
    view._drain_tick()
    assert not view.drain_timer.isActive() and view.draining
    view._end_drain(resumed=True)                             # what the first real paintGL does
    qt_app().processEvents()
    assert not view.draining and resumed and resumed[0][1] is True
    view.stop_drain()


def test_a_drain_without_gl_context_is_reported_blind(monkeypatch):
    film = DrainPlayer()
    view, clock = drain_view(monkeypatch, film, current=False)
    resumed = []
    view.paintResumed.connect(lambda gap, drained: resumed.append(drained))
    film.frames = 3
    view._woken()
    clock.now += 0.5
    view._drain_tick()
    assert view.draining and view.drain_failures == 1 and film.rendered == []
    clock.now += 2.0
    view._end_drain(resumed=True)
    qt_app().processEvents()
    assert resumed == [False]


def test_a_painted_window_never_drains(monkeypatch):
    film = DrainPlayer()
    view, clock = drain_view(monkeypatch, film)
    for _ in range(30):
        film.frames += 1
        view._woken()
        clock.now += 0.016
        view._wake_at = None                                  # paintGL answered the wake
        view._drain_tick()
    assert not view.draining and view.drain_frames == 0 and film.frames == 30


def test_frames_are_paced_to_their_display_time(monkeypatch):
    film = DrainPlayer(delay=30.0)
    view, clock = drain_view(monkeypatch, film)
    view._woken()
    assert view.pace_timer.isActive() and view.paced_paints == 1
    assert view.pace_timer.remainingTime() <= int(30 - cinema.PACE_LEAD_MS)
    assert view._wake_at == pytest.approx(clock.now + (30 - cinema.PACE_LEAD_MS) / 1000)  # drain gap from the paint
    film.delay = 0.0
    view._woken()                                              # a frame already due paints at once
    assert not view.pace_timer.isActive()
    film.delay = 500.0
    assert view._pace_delay() == cinema.PACE_MAX_MS
    film.delay = None
    assert view._pace_delay() is None
    monkeypatch.setattr(cinema, 'FRAME_PACING', False)
    film.delay = 30.0
    assert view._pace_delay() is None
    view.stop_drain()


def test_detach_and_lost_context_stop_every_drain_timer(monkeypatch):
    film = DrainPlayer()
    view, clock = drain_view(monkeypatch, film)
    film.frames = 1
    view._woken()
    assert view.drain_timer.isActive()
    view.detach('film')
    assert not view.drain_timer.isActive() and not view.pace_timer.isActive() and not view.draining


# 1. back on screen: resync only when needed ---------------------------------------------------------------------
def test_back_on_screen_resyncs_only_a_blind_gap_or_a_real_drift():
    surface, _ = make_surface()
    film = playing_film(surface)
    surface.film_props.update({'time-pos': 1234.5, 'pause': False})
    film.props['avsync'] = 0.01
    surface._paint_resumed(30.0, True)                        # drained all along, in sync: nothing to do
    assert not [c for c in film.commands if c[0] == 'seek'] and surface.resyncs == 0
    film.props['avsync'] = 0.8
    surface._paint_resumed(30.0, True)                        # drained but drifted: one exact seek
    assert film.commands[-1] == ('seek', '1234.500', 'absolute+exact') and surface.resyncs == 1
    surface._paint_resumed(0.5, False)                        # a short blind gap: nothing
    assert surface.resyncs == 1
    surface._paint_resumed(5.0, False)                        # a blind gap: re-aligned without a race
    assert surface.resyncs == 2
    surface.film_props['pause'] = True
    surface._paint_resumed(60.0, False)                       # the viewer paused: never touched
    assert surface.resyncs == 2
    surface.shutdown()


def test_common_options_drop_frames_in_decoder_and_output_and_deinterlace_auto():
    options = dict(cinema.COMMON_OPTIONS)
    assert options['framedrop'] == 'decoder+vo'
    assert options['deinterlace'] == 'auto'


def test_libmpv_without_deinterlace_auto_deinterlaces_interlaced_films_only():
    surface, _ = make_surface()
    film = playing_film(surface)
    film.rejected = ['deinterlace']
    surface._deinterlace_checked = False
    film.props['video-frame-info/interlaced'] = True
    surface._auto_deinterlace(film)
    assert film.props['deinterlace'] == 'yes'
    surface._deinterlace_checked = False
    film.props.update({'video-frame-info/interlaced': False, 'deinterlace': 'no'})
    surface._auto_deinterlace(film)
    assert film.props['deinterlace'] == 'no'
    surface._auto_deinterlace(film)                           # once per load
    film.rejected = []
    surface._deinterlace_checked = False
    film.props['video-frame-info/interlaced'] = True
    surface._auto_deinterlace(film)                           # mpv's own «auto» does it
    assert film.props['deinterlace'] == 'no'
    surface.shutdown()


# 3. the monitor reads pushed values, never the core -------------------------------------------------------------
def test_film_core_pushes_monitored_properties_and_the_monitor_never_blocks():
    surface, _ = make_surface()
    film = playing_film(surface)
    assert set(resilience.PROPERTIES) <= set(cinema.FILM_OBSERVED) <= set(film.observed)
    for name, value in {'time-pos': 61.5, 'duration': 5400.0, 'pause': False, 'paused-for-cache': False,
                        'aid': 2, 'sid': False, 'idle-active': False, 'seeking': False,
                        'volume': 100.0}.items():  # 0.4.11: the volume is monitored (a reconnect keeps it)
        push(surface, 'film', libmpv.EVENT_PROPERTY_CHANGE, name=name, value=value)
    calls = []
    film.get = lambda name: calls.append(name)
    engine = CinemaEngine(surface)
    assert engine.samples_inline
    values = read_engine(engine)
    assert values['time-pos'] == 61.5 and values['aid'] == 2 and values['seeking'] is False
    assert engine.property('duration') == 5400.0
    assert calls == []                                        # not a single synchronous mpv_get_property
    surface.shutdown()


def test_prestart_buffer_checks_read_the_pushed_cache():
    surface, _ = make_surface()
    surface.present()
    surface.load_film(URL)
    film = surface.handles['film']
    push(surface, 'film', libmpv.EVENT_PROPERTY_CHANGE, name='demuxer-cache-duration', value=12.0)
    film.props['demuxer-cache-duration'] = 0.0               # a blocking read would see this
    assert surface.film_prop('demuxer-cache-duration') == 12.0
    assert surface.film_prop('volume') == film.props['volume']  # not observed: asked directly
    surface.shutdown()


# 2. seek stall ---------------------------------------------------------------------------------------------------
def sample(monitor, clock, **values):
    base = {'time-pos': 600.0, 'duration': 5400.0, 'pause': False, 'paused-for-cache': False,
            'aid': 1, 'sid': False, 'idle-active': False, 'seeking': False, 'volume': 100.0}
    base.update(values)
    clock.now += monitor.sample_s
    return monitor.update(base)


def test_a_seek_that_never_lands_ends_at_seek_limit_s_and_resumes_at_its_target():
    # 0.4.11 (DESK-1a): the 0.4.10 SEEK_STALL_S (22 s) cut seeks the server still delivered; one operation of
    # SEEK_LIMIT_S (75 s) from the command replaces it, never a frozen-clock stall while the seek waits.
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    for t in range(5):
        sample(monitor, clock, **{'time-pos': 600.0 + 2 * t})
    assert not monitor.stalled()
    sample(monitor, clock, **{'time-pos': 3000.0, 'seeking': True})   # time-pos is the target while seeking
    started = clock.now
    # Counted from the sample before the command; the last 1 s watch tick before the deadline already exits.
    for _ in range(int(resilience.SEEK_LIMIT_S / monitor.sample_s) - 2):
        sample(monitor, clock, **{'time-pos': 3000.0, 'seeking': True})
        assert not monitor.stalled() and not monitor.seek_expired()
    clock.now = started + resilience.SEEK_LIMIT_S
    assert monitor.seek_expired() and not monitor.stalled()
    assert resilience.SEEK_LIMIT_S == resilience.STALL_S == 75.0
    assert monitor.snapshot.seek_target == 3000.0
    point = ResumePoint.after(monitor.snapshot, None, operation=monitor.operation)
    assert point.position == 3000.0                            # exactly the target, no RESUME_REWIND_S


def test_a_seek_that_lands_or_a_new_target_never_stalls():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, **{'time-pos': 3000.0, 'seeking': True})
    for _ in range(5):
        sample(monitor, clock, **{'time-pos': 3000.0, 'seeking': True})
    sample(monitor, clock, **{'time-pos': 3000.0, 'paused-for-cache': True})  # landed, filling the cache
    sample(monitor, clock, **{'time-pos': 3001.0})                            # plays on
    assert monitor.snapshot.seek_target is None
    for _ in range(int(resilience.SEEK_LIMIT_S / monitor.sample_s) + 2):
        sample(monitor, clock, **{'time-pos': monitor.snapshot.position + 2})
    assert not monitor.stalled() and not monitor.seek_expired()
    for target in (100.0, 900.0, 2000.0, 4000.0, 4500.0, 4900.0, 5000.0, 5100.0, 5200.0, 5300.0, 5350.0, 5390.0):
        sample(monitor, clock, **{'time-pos': target, 'seeking': True})        # a long drag: each move restarts
        assert not monitor.stalled()
    sample(monitor, clock, **{'time-pos': 5390.0, 'pause': True})             # paused there: no seek waits
    for _ in range(60):
        sample(monitor, clock, **{'time-pos': 5390.0, 'pause': True})
    assert not monitor.stalled()


def test_a_cache_that_never_fills_after_a_seek_counts_on_the_seek_operation():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, **{'time-pos': 2500.0, 'seeking': True})
    for _ in range(int(resilience.SEEK_LIMIT_S / monitor.sample_s) + 1):
        sample(monitor, clock, **{'time-pos': 2500.0, 'paused-for-cache': True})
    assert monitor.seek_expired() and not monitor.stalled()
    assert monitor.snapshot.seek_target == 2500.0


def test_monitor_reset_forgets_a_waiting_seek():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, **{'time-pos': 3000.0, 'seeking': True})
    monitor.reset()
    monitor.arm()
    clock.now += 60
    assert not monitor.stalled() and not monitor.seek_expired()


# 2. OSC seekbar ---------------------------------------------------------------------------------------------------
def test_osc_coalesces_seekbar_drags_and_clicks_with_keyframe_seeks():
    source = OSC.read_text(encoding='utf-8')
    assert 'kinosota_seek_coalesce_s = 0.25' in source
    seekbar = source.split('ne.eventresponder["mouse_move"] = --coalesced keyframe seeking')[1].split('ne.eventresponder["reset"]')[0]
    assert 'mp.add_timeout(' in seekbar and 'kinosota_flush_seek(element)' in seekbar
    click = seekbar.split('ne.eventresponder["mbtn_left_down"]')[1]
    assert '"absolute-percent+keyframes"' in click and '"exact"' not in click
    reset = source.split('ne.eventresponder["reset"] =')[1].split('end\n')[0:6]
    assert 'kinosota_flush_seek(element)' in ''.join(reset)  # the last drag position always lands


def test_hidden_osc_does_not_rerender_on_every_frame():
    source = OSC.read_text(encoding='utf-8')
    observer = source.split('mp.observe_property("playback-time", "number", function(name, val)')[1].split('end)')[0]
    assert 'state.osc_visible' in observer and 'request_tick()' in observer


def test_osc_lua_still_parses():
    # shutil.which, not `which`: on the Windows runner Git's `which` names tools subprocess cannot start.
    found = ((name, shutil.which(name)) for name in ('luac5.1', 'luac5.2', 'luac5.4', 'luac', 'luajit'))
    name, luac = next(((n, p) for n, p in found if p), (None, None))
    if luac is None:
        pytest.skip('no Lua compiler on this machine (the real-libmpv test loads the script)')
    args = [luac, '-p', str(OSC)] if name.startswith('luac') else [luac, '-bl', str(OSC)]
    assert subprocess.run(args, capture_output=True).returncode == 0


# 1. the PC and the screen stay awake while a desktop film plays ---------------------------------------------------
class FakeProcess:
    def __init__(self, argv, **kw):
        self.argv, self.terminated, self.stdin = argv, False, None

    def terminate(self):
        self.terminated = True

    def wait(self, timeout=None):
        return 0


def test_display_hold_on_windows_mac_and_linux():
    states = []
    win = power.SleepInhibitor(platform='win32', execution_state=states.append)
    win.set_active(True, display=True)
    assert states[-1] == power.ES_CONTINUOUS | power.ES_SYSTEM_REQUIRED | power.ES_DISPLAY_REQUIRED and win.display
    win.set_active(True, display=False)
    assert states[-1] == power.ES_CONTINUOUS | power.ES_SYSTEM_REQUIRED and not win.display
    win.set_active(False)
    assert states[-1] == power.ES_CONTINUOUS and not win.active

    spawned = []
    mac = power.SleepInhibitor(platform='darwin', popen=lambda argv, **kw: spawned.append(FakeProcess(argv)) or spawned[-1])
    mac.set_active(True, display=True)
    assert spawned[-1].argv[:3] == ['caffeinate', '-i', '-d']
    mac.set_active(True, display=False)
    assert spawned[0].terminated and '-d' not in spawned[-1].argv
    mac.release()
    assert spawned[-1].terminated

    screen = []
    linux = power.SleepInhibitor(platform='linux', popen=FakeProcess, screensaver=lambda on: screen.append(on) or True)
    linux.set_active(True, display=True)
    assert linux.process.argv[:3] == ['systemd-inhibit', '--what=idle:sleep', '--mode=block'] and screen == [True]
    linux.set_active(False)
    assert screen == [True, False] and linux.process is None and not linux.active and not linux.display
    linux.set_active(True)                                    # the TV bridge alone never holds the screen
    assert screen == [True, False] and linux.active and not linux.display
    linux.release()


def test_a_broken_screensaver_never_breaks_the_sleep_lock():
    def broken(on):
        raise RuntimeError('no session bus')
    linux = power.SleepInhibitor(platform='linux', popen=FakeProcess, screensaver=broken)
    assert linux.acquire(display=True) and linux.active
    linux.release()
    assert not linux.active


def test_monitor_watching_means_playing_not_paused():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    assert not monitor.watching()
    monitor.arm()
    sample(monitor, clock)
    assert monitor.watching()
    sample(monitor, clock, pause=True)
    assert not monitor.watching()
    monitor.reset()
    assert not monitor.watching()
