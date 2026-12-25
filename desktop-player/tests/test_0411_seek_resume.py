"""0.4.11 (playback-recovery-061, stage 2): a reachable seek is never cut, a reconnect is one resume path.

T06 / DESK-1a, DESK-1b, DESK-1c and T07 / DESK-2 of TZ-playback-recovery-061 (§6 P0.3, §7):

- DESK-1a: a seek is one bounded operation of ``SEEK_LIMIT_S`` (75 s) from the command. The separate 22 s seek
  kill of 0.4.10 is gone, a single ``time-pos`` change never moves the deadline, and 75 s without a result end in a
  managed exit instead of the endless wait of 0.4.9.
- DESK-1b: Window and Direct reconnect through one resume path with an explicit mode down to
  ``cinema.load_film``: no ``stop()`` -> ``present()``, so neither the intro nor the Pre-roll comes back, and a rebuilt
  surface does not change the fact that the prestart was shown.
- DESK-1c: an explicit seek target reopens exactly there (no -3 s, no +10 s), the viewer's pause is set before the
  film plays (never play, then a late pause), and the tracks and the volume are kept.
- DESK-2: the OSC seekbar records the latest position before comparing it with the last sent one: 25 -> 70 -> 25
  ends on 25, the timer and the release give the same result, and nothing is sent after the release or a close.
"""
import ctypes
import ctypes.util
import os
import time
from pathlib import Path

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

import pytest

from kinosota_player import libmpv, resilience
from kinosota_player.resilience import PlaybackMonitor, ResumePoint, Snapshot

from test_cinema import URL, first_film_frame, make_surface, push
from test_playback_resilience_049 import (LeaseApi, STREAM, TrackingEngine, _play_to_middle, _playing_cinema_film,
                                          _window)
from test_cinema import cinema_player

OSC = Path(__file__).resolve().parents[1] / 'kinosota_player' / 'assets' / 'mpv' / 'osc.lua'
HOLDS_S = (21, 23, 26, 39, 41, 61)  # Delivered seeks of the audit (evidence 24/24b), all under 75 s.


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


def sample(monitor, clock, step=None, **values):
    base = {'time-pos': 600.0, 'duration': 7200.0, 'pause': False, 'paused-for-cache': False,
            'aid': 2, 'sid': 3, 'idle-active': False, 'seeking': False, 'volume': 100.0}
    base.update(values)
    clock.now += monitor.sample_s if step is None else step
    return monitor.update(base)


# ---------------------------------------------------------------- DESK-1a: one bounded seek operation
def test_t06_the_separate_22s_seek_kill_is_gone_and_the_limit_is_75s_from_the_command():
    assert not hasattr(resilience, 'SEEK_STALL_S')
    assert resilience.SEEK_LIMIT_S == 75.0


@pytest.mark.parametrize('hold', HOLDS_S)
def test_t06_a_delivered_seek_lands_after_its_hold_without_a_stall_or_a_reconnect(hold):
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    for t in range(3):
        sample(monitor, clock, **{'time-pos': 600.0 + 2 * t})
    sample(monitor, clock, step=0.1, **{'time-pos': 3000.0, 'seeking': True})  # the command
    started = clock.now
    for _ in range(hold):
        sample(monitor, clock, step=1.0, **{'time-pos': 3000.0, 'seeking': True})
        assert not monitor.stalled() and not monitor.seek_expired(), clock.now - started
    sample(monitor, clock, step=0.5, **{'time-pos': 3000.0, 'paused-for-cache': True})  # demuxer at the target
    sample(monitor, clock, step=0.5, **{'time-pos': 3000.4})                             # landed, plays on
    sample(monitor, clock, **{'time-pos': 3002.4})
    assert monitor.snapshot.seek_target is None and monitor.operation is None
    assert not monitor.stalled() and not monitor.seek_expired()


def test_t06_a_seek_without_a_result_has_a_managed_exit_at_75s_and_not_before():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, **{'time-pos': 600.0})
    sample(monitor, clock, step=0.1, **{'time-pos': 3000.0, 'seeking': True})
    started = clock.now
    for _ in range(73):
        sample(monitor, clock, step=1.0, **{'time-pos': 3000.0, 'seeking': True})
        assert not monitor.seek_expired()
    clock.now = started + 73.8
    assert not monitor.seek_expired()
    clock.now = started + 74.0  # the last 1 s watch tick before the deadline exits, never the tick after it
    assert monitor.seek_expired() and monitor.operation.target == 3000.0
    # Counted from the sample before the command: never later than 75 s after it.
    assert started + 75.0 - monitor.sample_s <= monitor.operation.deadline <= started + 75.0


@pytest.mark.parametrize('read_s', (0.0, 0.02, 0.2))
def test_t06_on_the_1s_watch_tick_the_managed_exit_is_never_after_75s_from_the_command(read_s):
    # Window (check_process) and Direct (_watch) ask seek_expired() first on every 1 s QTimer tick and sample the
    # engine after reading its properties (read_s later). 5c9d63f exited up to one tick after the deadline: 75.23 s
    # and 75.55 s after the command in the real libmpv matrix (evidence 06b, Window, hold 76 s).
    exits = []
    for k in range(31):
        clock = Clock()
        monitor = PlaybackMonitor(clock=clock)
        monitor.arm()
        command = clock.now + 10.0 + k / 10.0
        tick, exit_at = clock.now, None
        while exit_at is None and tick < command + 90.0:
            clock.now = tick
            if monitor.seek_expired():
                exit_at = tick
            elif monitor.due():
                clock.now = tick + read_s
                seeking = clock.now >= command
                monitor.update({'time-pos': 3000.0 if seeking else 600.0, 'pause': False, 'seeking': seeking,
                                'paused-for-cache': False})
            tick += resilience.WATCH_S
        assert exit_at is not None
        exits.append(exit_at - command)
    assert resilience.WATCH_S == 1.0
    assert max(exits) <= resilience.SEEK_LIMIT_S
    assert min(exits) >= resilience.SEEK_LIMIT_S - 2 * resilience.SAMPLE_S - resilience.WATCH_S


def test_t06_window_and_direct_ask_the_monitor_on_the_watch_tick():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    assert w.process_timer.interval() == int(resilience.WATCH_S * 1000)
    w.close()
    app.processEvents()
    direct, surface, worker, api, codes = cinema_player()
    assert direct.timer.interval() == int(resilience.WATCH_S * 1000)
    direct.shutdown()


def test_t06_a_single_time_pos_change_never_moves_the_deadline():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, step=0.1, **{'time-pos': 3000.0, 'seeking': True})
    started = clock.now
    sample(monitor, clock, step=30.0, **{'time-pos': 3001.0, 'seeking': True})         # one jitter of time-pos
    sample(monitor, clock, step=10.0, **{'time-pos': 3001.0, 'paused-for-cache': True})  # demuxer done, no data
    sample(monitor, clock, step=10.0, **{'time-pos': 3001.6, 'paused-for-cache': True})  # one frame, underrun again
    sample(monitor, clock, step=23.5, **{'time-pos': 3001.6, 'paused-for-cache': True})
    assert clock.now - started == pytest.approx(73.5)
    assert not monitor.seek_expired()
    clock.now = started + 74.0  # the last 1 s watch tick before the deadline
    assert monitor.seek_expired()


def test_t06_a_new_viewer_target_is_a_new_command_and_a_pause_alone_never_stalls():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, step=0.1, **{'time-pos': 3000.0, 'seeking': True})
    sample(monitor, clock, step=50.0, **{'time-pos': 5000.0, 'seeking': True})  # the viewer seeks elsewhere
    second = clock.now
    clock.now = second + 73.5
    assert not monitor.seek_expired() and monitor.operation.target == 5000.0
    clock.now = second + 74.0  # the last 1 s watch tick before the deadline
    assert monitor.seek_expired()
    paused = PlaybackMonitor(clock=clock)
    paused.arm()
    for _ in range(100):
        sample(paused, clock, **{'time-pos': 1234.0, 'pause': True})
    assert not paused.stalled() and not paused.seek_expired()


def test_t06_the_operation_survives_a_reconnect_with_its_original_deadline():
    clock = Clock()
    monitor = PlaybackMonitor(clock=clock)
    monitor.arm()
    sample(monitor, clock, step=0.1, **{'time-pos': 3000.0, 'seeking': True})
    started = clock.now
    sample(monitor, clock, step=40.0, **{'time-pos': 3000.0, 'seeking': True})
    point = ResumePoint.after(monitor.snapshot, None, operation=monitor.operation)
    assert point.position == 3000.0 and point.operation.deadline == pytest.approx(started + 75.0)
    monitor.reset()
    monitor.arm(resumed_from=point.position, operation=point.operation)  # the reopened stream waits again
    sample(monitor, clock, step=20.0, **{'time-pos': 3000.0, 'paused-for-cache': True})
    assert not monitor.seek_expired()
    clock.now = started + 75.0
    assert monitor.seek_expired()


# ---------------------------------------------------------------- DESK-1c: exact target, pause, tracks, volume
def test_t06_an_explicit_seek_target_never_drifts_by_minus_3_or_plus_10():
    snap = Snapshot(position=3000.0, duration=7200.0, aid=2, sid=3, seek_target=3000.0)
    first = ResumePoint.after(snap, None)
    second = ResumePoint.after(snap, first)
    third = ResumePoint.after(Snapshot(), second)  # the reopened stream died before it said anything
    fourth = ResumePoint.after(snap, third)
    assert [p.position for p in (first, second, third, fourth)] == [3000.0] * 4
    plain = ResumePoint.after(Snapshot(position=1800.0, duration=7200.0), None)
    assert plain.position == 1797.0  # A failure while playing still reopens a little earlier.


def test_t06_resume_flags_carry_pause_volume_and_tracks_before_play():
    point = ResumePoint.after(Snapshot(position=3000.0, duration=7200.0, aid=2, sid='no', paused=True, volume=55.0,
                                       seek_target=3000.0), None)
    assert point.args() == ['--start=3000.0', '--aid=2', '--sid=no', '--pause=yes', '--volume=55']
    assert '--pause=yes' not in ResumePoint(position=10.0).args()


# ---------------------------------------------------------------- DESK-1b: cinema surface resume mode
def _surface_playing_film():
    surface, events = make_surface()
    surface.present()
    surface.load_film(URL, [])
    first_film_frame(surface, cached=5)
    surface.dissolve.setCurrentTime(surface.dissolve.duration())
    assert surface.phase == 'film' and 'intro' not in surface.handles
    return surface, events


def test_t06_a_resume_load_never_opens_the_intro_and_keeps_pause_and_volume():
    surface, events = _surface_playing_film()
    film = surface.handles['film']
    history = []
    original = film.set
    film.set = lambda name, value: (history.append((name, value)), original(name, value))
    presented = surface.presented_at
    point = ResumePoint(position=3000.0, aid=2, sid=3, paused=True, volume=55.0)
    surface.load_film(URL, [('start', '3000.0'), ('aid', '2'), ('sid', '3')], resume=point)
    assert 'intro' not in surface.handles and 'ad' not in surface.handles and surface.phase == 'warmup'
    assert surface.presented_at == presented
    surface.present()  # e.g. the splash shown again while the reconnect runs: still no intro
    assert 'intro' not in surface.handles
    first_film_frame(surface, cached=5)
    assert surface.phase in ('dissolve', 'film')
    surface.dissolve.setCurrentTime(surface.dissolve.duration())
    assert film.props['pause'] is True and ('pause', False) not in history
    assert film.props['volume'] == 55.0
    assert 'intro' not in surface.handles


def test_t06_a_fresh_launch_after_a_resume_plays_the_intro_again():
    surface, events = _surface_playing_film()
    surface.load_film(URL, [], resume=ResumePoint(position=100.0))
    surface.stop_film()
    surface.present()  # the next film: a normal fresh start
    assert 'intro' in surface.handles


# ---------------------------------------------------------------- DESK-1b/1c: Direct (site launch) in the cinema
def _watch_n(direct, clock, seconds, step=1.0, **props):
    film = direct.engine.surface.handles['film']
    end = clock.now + seconds
    while clock.now < end - 1e-9 and not direct.splash.error:  # after a managed exit the watch timer is stopped
        clock.now += step
        film.props.update(props)
        direct._watch()


def test_t06_direct_seek_hold_of_26s_lands_without_a_reconnect():
    direct, surface, worker, api, codes = cinema_player()
    film = _playing_cinema_film(direct, surface, worker)
    clock = Clock(time.monotonic() + 1.0)  # continues the real clock the monitor sampled with
    direct.monitor.clock = clock
    loads = sum(1 for c in film.commands if c[0] == 'loadfile')
    _watch_n(direct, clock, 26.0, **{'time-pos': 3000.0, 'seeking': True})
    assert not direct.recovery_timer.isActive() and codes == []
    _watch_n(direct, clock, 4.0, **{'time-pos': 3002.0, 'seeking': False})
    assert not direct.recovery_timer.isActive() and codes == []
    assert sum(1 for c in film.commands if c[0] == 'loadfile') == loads
    direct.shutdown()


def test_t06_direct_seek_without_a_result_exits_visibly_at_75s():
    direct, surface, worker, api, codes = cinema_player()
    _playing_cinema_film(direct, surface, worker)
    clock = Clock(time.monotonic() + 1.0)  # continues the real clock the monitor sampled with
    direct.monitor.clock = clock
    _watch_n(direct, clock, 72.0, **{'time-pos': 3000.0, 'seeking': True})  # deadline: <= 75 s from the command
    assert not direct.recovery_timer.isActive() and not direct.splash.error
    _watch_n(direct, clock, 3.0, **{'time-pos': 3000.0, 'seeking': True})
    assert not direct.recovery_timer.isActive() and codes == []
    assert direct.splash.error and 'Не удалось' in direct.splash.status_label.text()
    direct.shutdown()


def test_t06_direct_reconnect_resumes_in_place_without_intro_or_ad_and_keeps_pause_volume_tracks():
    direct, surface, worker, api, codes = cinema_player()
    film = _playing_cinema_film(direct, surface, worker)
    film.props.update({'time-pos': 1800.0, 'pause': True, 'volume': 55.0, 'aid': 2, 'sid': 3})
    direct.monitor._last_sample = -1e9
    direct._watch()
    presents = []
    original_present = surface.present
    surface.present = lambda: (presents.append(1), original_present())[1]
    history = []
    original_set = film.set
    film.set = lambda name, value: (history.append((name, value)), original_set(name, value))
    push(surface, 'film', libmpv.EVENT_END_FILE, reason=libmpv.END_EOF)  # mpv: «EOF» at 30 min of 2 h
    direct._watch()
    assert direct.recovery_timer.isActive() and codes == []
    direct.recovery_timer.stop()
    direct._run_recovery()
    worker.run()
    assert surface.handles.get('film') is film  # the same core, reloaded in place
    assert 'intro' not in surface.handles and 'ad' not in surface.handles and presents == []
    assert film.commands[-1][0] == 'loadfile'
    assert film.props.get('start') == '1797.0' and film.props.get('aid') == '2' and film.props.get('sid') == '3'
    first_film_frame(surface, cached=5)
    worker.run()  # first-frame wait
    surface.dissolve.setCurrentTime(surface.dissolve.duration())
    assert ('pause', False) not in history and film.props['pause'] is True
    assert film.props['volume'] == 55.0 and 'intro' not in surface.handles and presents == []
    direct.shutdown()


def test_t06_direct_repeated_failures_at_a_seek_target_never_move_it():
    direct, surface, worker, api, codes = cinema_player()
    film = _playing_cinema_film(direct, surface, worker)
    film.props.update({'time-pos': 3000.0, 'seeking': True})
    direct.monitor._last_sample = -1e9
    direct._watch()
    targets = []
    for _ in range(3):
        push(surface, 'film', libmpv.EVENT_END_FILE, reason=libmpv.END_EOF)
        while worker.jobs:
            worker.run()  # a pending first-frame wait of the reopened stream answers 'exited'
        direct._watch()
        assert direct.recovery_timer.isActive(), targets
        targets.append(direct.resume.position)
        direct.recovery_timer.stop()
        direct._run_recovery()
        worker.run()
    assert targets == [3000.0, 3000.0, 3000.0]
    assert surface.handles['film'].props.get('start') == '3000.0'
    direct.shutdown()


# ---------------------------------------------------------------- DESK-1b/1c: app window (Window)
class ResumingEngine(TrackingEngine):
    """An engine with the 0.4.11 resume entry (the in-window cinema engine has one)."""

    def __init__(self):
        super().__init__()
        self.resumes, self.stops = [], 0

    def stop(self):
        self.stops += 1
        super().stop()

    def resumes_in_place(self):
        return True  # like the in-window cinema engine: its film core is reloaded, never stopped first

    def resume(self, url, *, extra_args=(), point=None):
        self.resumes.append((url, list(extra_args), point))
        self.running, self.code, self.reason = True, None, None


def _torrent_choice():
    return {'kind': 'movie', 'tmdb_id': 155, 'source_id': None, 'title': 'Тёмный рыцарь', 'audio_lang': 'ru',
            'season': None, 'episode': None}


def test_t06_window_reconnect_goes_through_the_resume_path_not_stop_and_present():
    api, engine = LeaseApi(), ResumingEngine()
    app, w = _window(api, engine)
    w.play_torrent(_torrent_choice())
    _play_to_middle(w, engine, position=3600.0)
    engine.props.update({'time-pos': 4000.0, 'seeking': True, 'pause': True, 'volume': 55.0})
    w.playback_monitor._last_sample = -1e9
    w.check_process()
    stops_before = engine.stops
    engine.die(0, 'eof')
    w.check_process()
    assert w.recovery_timer.isActive()
    w.recovery_timer.stop()
    w._run_recovery()
    assert engine.resumes, 'the reconnect must use the resume entry'
    url, args, point = engine.resumes[-1]
    assert url == STREAM and point.position == 4000.0 and point.paused and point.volume == 55.0
    assert '--start=4000.0' in args and '--pause=yes' in args and '--volume=55' in args
    assert engine.stops == stops_before  # no stop(): the cinema surface never gets stop_film() -> present()
    assert ('command', ['set_property', 'pause', True]) not in engine.started  # no play, then a late pause
    assert api.calls.count(('ticket', 'movie', 155, None, None, None)) == 1  # the valid ticket is kept
    w.close()
    app.processEvents()


def test_t06_window_external_engine_reconnect_starts_paused_at_the_exact_target():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    w.play_torrent(_torrent_choice())
    _play_to_middle(w, engine, position=3600.0)
    engine.props.update({'time-pos': 4000.0, 'seeking': True, 'pause': True})
    w.playback_monitor._last_sample = -1e9
    w.check_process()
    engine.die(0, 'eof')
    w.check_process()
    w.recovery_timer.stop()
    w._run_recovery()
    url, args = engine.started[-1]
    assert url == STREAM and '--start=4000.0' in args and '--pause=yes' in args
    assert ('command', ['set_property', 'pause', True]) not in engine.started
    w.close()
    app.processEvents()


def test_t11_a_rebuilt_surface_does_not_replay_a_prestart_that_was_shown():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    calls = []
    w.play_torrent = lambda choice, **kw: calls.append(kw)
    w.torrent_choice = _torrent_choice()
    w._cinema_pre_film_failure = True  # the surface broke during the prestart...
    w.prestart_shown = True            # ...after the intro / Pre-roll was already on screen
    w._relaunch_externally()
    assert calls and calls[-1].get('force_commercial') is False
    w.close()
    app.processEvents()


# ---------------------------------------------------------------- DESK-2: the OSC seekbar (exact Lua, real liblua)
def _lua():
    for name in ('liblua5.2.so.0', 'liblua5.2.so', ctypes.util.find_library('lua5.2')):
        if not name:
            continue
        try:
            lib = ctypes.CDLL(name)
        except OSError:
            continue
        ptr, i, s = ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p
        for fn, ret, args in (('luaL_newstate', ptr, []), ('luaL_openlibs', None, [ptr]),
                              ('luaL_loadstring', i, [ptr, s]), ('lua_pcallk', i, [ptr, i, i, i, i, ptr]),
                              ('lua_tolstring', s, [ptr, i, ptr]), ('lua_close', None, [ptr])):
            getattr(lib, fn).argtypes, getattr(lib, fn).restype = args, ret
        return lib
    pytest.skip('liblua5.2 (the Lua mpv links) is not installed here; the installed-package check covers it')


LUA_PRELUDE = r'''
local user_opts = {seekbarkeyframes = true}
local ne = {eventresponder = {}, state = {}}
local seq, now, cursor, timers = {}, 1.0, 0, {}
local mp = {}
function get_slider_value(_) return cursor end
function mp.get_time() return now end
function mp.commandv(op, pos, flags) assert(op == 'seek'); table.insert(seq, pos) end
function mp.add_timeout(delay, fn)
  local t = {at = now + delay, fn = fn, dead = false}
  t.kill = function(self) self.dead = true end
  table.insert(timers, t)
  return t
end
local function fire(upto)
  for _, t in ipairs(timers) do
    if not t.dead and t.at <= upto + 1e-9 then t.dead = true; t.fn() end
  end
end
'''

LUA_TEST = r'''
local out = {}
local r = ne.eventresponder
local cases = {{25}, {25, 70}, {25, 70, 25}, {25, 70, 24}, {25, 70, 26}, {25, 70, 25, 70, 25}, {25, 70, 25, 70},
               {10, 40, 70, 40, 10}}
for _, moves in ipairs(cases) do
  for _, mode in ipairs({'early_up', 'tick_before_up', 'close'}) do
    ne.state = {}; timers = {}; now = 1.0; cursor = moves[1]; seq = {}
    r.mbtn_left_down(ne)
    for i = 2, #moves do now = now + 0.03; cursor = moves[i]; r.mouse_move(ne) end
    if mode == 'tick_before_up' then now = now + 0.3; fire(now) end
    local closed_at
    if mode == 'close' then
      kinosota_close_seeks()
      closed_at = #seq
    else
      r.reset(ne)
    end
    local at_end = #seq
    now = now + 1.0; fire(now)
    local late = #seq - at_end
    local last = seq[#seq]
    local ok
    if mode == 'close' then ok = (late == 0) else ok = (late == 0 and last == cursor) end
    table.insert(out, table.concat(moves, ',') .. ' ' .. mode .. ' commands=' .. table.concat(seq, ',') ..
                 ' late=' .. late .. ' ok=' .. tostring(ok))
  end
end
return table.concat(out, '\n')
'''


def osc_handler_source(source):
    end = source.index('-- tc_left (current pos)')
    begin = source.rindex('ne.eventresponder["mouse_move"]', 0, end)
    extra = source[source.index('kinosota_seek_coalesce_s ='):source.index('local osc_param =')]
    return extra, source[begin:end]


def run_osc_seek_cases(source):
    lib = _lua()
    extra, handlers = osc_handler_source(source)
    state = lib.luaL_newstate()
    try:
        lib.luaL_openlibs(state)
        rc = lib.luaL_loadstring(state, (LUA_PRELUDE + extra + handlers + LUA_TEST).encode())
        rc = rc or lib.lua_pcallk(state, 0, 1, 0, 0, None)
        text = lib.lua_tolstring(state, -1, None).decode()
        assert rc == 0, text
        return text.splitlines()
    finally:
        lib.lua_close(state)


def test_t07_the_final_seekbar_input_wins_and_nothing_is_sent_after_release_or_close():
    lines = run_osc_seek_cases(OSC.read_text(encoding='utf-8'))
    assert len(lines) == 24
    failed = [line for line in lines if not line.endswith('ok=true')]
    assert failed == [], '\n'.join(failed)
    assert '25,70,25 tick_before_up commands=25 late=0 ok=true' in lines
    assert '25,70,25 early_up commands=25 late=0 ok=true' in lines


def test_t07_the_coalescing_window_stays_250ms():
    source = OSC.read_text(encoding='utf-8')
    assert 'kinosota_seek_coalesce_s = 0.25' in source
