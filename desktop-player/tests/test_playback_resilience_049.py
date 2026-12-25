"""0.4.9 (TZ playback-resilience-all-players): a film never closes silently in the middle.

Covers the shared logic (kinosota_player.resilience), both engines (external mpv exit codes, in-window cinema
end reasons and per-load defaults), the site launch player (DirectPlayer) and the app window (Window) for torrent
and KINOSOTA Telegram films: early end-of-file, error, stall, lease loss, viewer quit, budget and resume point.
"""
import os

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

import logging
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from PySide6.QtWidgets import QApplication

from kinosota_player import engine as engine_module
from kinosota_player import libmpv, resilience
from kinosota_player.api import ApiError
from kinosota_player.resilience import (BACKOFF_S, EARLY_EOF_MARGIN_S, MAX_ATTEMPTS, PlaybackMonitor, RecoveryBudget,
                                        ResumePoint, Snapshot, end_kind, log_close, recovery_retryable, safe,
                                        stream_expired)

from test_cinema import DISSOLVE_MS, cinema_player, first_film_frame, push
from test_deeplink import LAUNCH
from test_torrents import FakeApi, window_for

STREAM = 'https://torrent-01.scenrix.com/stream/99999999-9999-4999-8999-999999999999'
TOKEN_LIKE = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2aWV3ZXIifQ.c2lnbmF0dXJlLXZhbHVl'


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


# ---------------------------------------------------------------- shared logic

def test_a_dropped_stream_reported_as_eof_is_told_apart_from_the_real_end():
    middle = Snapshot(position=1800.0, duration=7200.0)
    assert end_kind(0, 'eof', middle) == 'early_eof'  # mpv says EOF, the film is at 30 min of 2 h.
    assert end_kind(0, 'eof', Snapshot(position=7190.0, duration=7200.0)) == 'finished'
    assert end_kind(0, 'eof', Snapshot(position=7200.0 - EARLY_EOF_MARGIN_S + 1, duration=7200.0)) == 'finished'
    assert end_kind(0, 'quit', middle) == 'quit'  # The viewer's own «q» is never reconnected.
    assert end_kind(None, None, middle) == 'stopped'  # The player / the viewer's ✕ stopped it.
    assert end_kind(4, 'signal', middle) == 'signal'
    assert end_kind(2, 'error', middle) == 'error'
    assert end_kind(None, None, middle, stalled=True) == 'stall'
    # Nothing ever played: no evidence, the launch keeps its normal end handling.
    assert end_kind(0, 'eof', Snapshot()) == 'finished'
    # Unknown duration: a played stream that stops was cut, unless a reconnect at that spot brought nothing more.
    assert end_kind(0, 'eof', Snapshot(position=600.0)) == 'early_eof'
    assert end_kind(0, 'eof', Snapshot(position=600.0), progress=1.0) == 'finished'
    assert end_kind(0, 'eof', Snapshot(position=600.0), progress=120.0) == 'early_eof'


def test_monitor_notices_a_frozen_clock_but_never_a_viewer_pause():
    clock = Clock()
    monitor = PlaybackMonitor(stall_s=75, sample_s=2, clock=clock)
    monitor.update({'time-pos': 10.0, 'duration': 7200.0})
    assert not monitor.stalled()  # Not armed before the first frame.
    monitor.arm()
    for _ in range(40):
        clock.now += 2
        monitor.update({'time-pos': 10.0, 'paused-for-cache': True})
    assert monitor.stalled() and monitor.snapshot.buffering and monitor.snapshot.duration == 7200.0
    monitor.update({'time-pos': 11.0})
    assert not monitor.stalled()
    for _ in range(60):
        clock.now += 2
        monitor.update({'time-pos': 11.0, 'pause': True})  # Paused by the viewer for two minutes.
    assert not monitor.stalled()
    monitor.update({'time-pos': None, 'aid': 3, 'sid': 'no'})
    assert monitor.snapshot.position == 11.0 and monitor.snapshot.aid == 3 and monitor.snapshot.sid == 'no'
    monitor.arm(resumed_from=11.0)
    monitor.update({'time-pos': 41.0})
    assert monitor.progress() == 30.0
    values = []
    monitor.sample(lambda name: values.append(name) or (_ for _ in ()).throw(OSError('closed')))
    assert values == list(resilience.PROPERTIES)  # Every property tried, failures are just «no value».


def test_budget_backs_off_exponentially_resets_after_healthy_play_and_forgets_old_failures():
    clock = Clock()
    budget = RecoveryBudget(clock=clock)
    delays = [budget.next_delay() for _ in range(MAX_ATTEMPTS)]
    assert delays == list(BACKOFF_S) and budget.next_delay() is None
    budget.healthy(resilience.HEALTHY_S - 1)
    assert budget.next_delay() is None
    budget.healthy(resilience.HEALTHY_S)
    assert budget.used == 0 and budget.next_delay() == BACKOFF_S[0] and not budget.refresh()
    assert budget.next_delay() == BACKOFF_S[1] and budget.refresh()  # From the 2nd attempt: a fresh ticket.
    clock.now += resilience.WINDOW_S + 1
    assert budget.next_delay() == BACKOFF_S[0]  # Failures older than the window no longer count.


def test_resume_point_keeps_second_and_tracks_and_steps_over_a_damaged_spot():
    snap = Snapshot(position=1800.0, duration=7200.0, aid=2, sid='no', paused=True)
    first = ResumePoint.after(snap)
    # 0.4.11 (DESK-1c): the viewer's pause is a start flag (set before the film plays).
    assert first.position == 1797.0 and first.args() == ['--start=1797.0', '--aid=2', '--sid=no', '--pause=yes']
    assert first.paused
    second = ResumePoint.after(Snapshot(position=1799.0, duration=7200.0), first)  # Failed at the same spot again.
    assert second.stuck == 1 and second.position == 1796.0 and second.aid == 2 and second.sid == 'no'
    third = ResumePoint.after(Snapshot(position=1797.0, duration=7200.0), second)
    assert third.stuck == 2 and third.position == second.position + resilience.SKIP_STEP_S  # Stepped over.
    moved = ResumePoint.after(Snapshot(position=2500.0, duration=7200.0), third)
    assert moved.stuck == 0 and moved.position == 2497.0
    assert ResumePoint.after(Snapshot()).args() == []  # Nothing played yet: open from the start.
    assert ResumePoint.after(Snapshot(position=7300.0, duration=7200.0)).position == 7199.0


def test_close_reasons_are_logged_at_warning_without_urls_or_tokens(caplog):
    caplog.set_level(logging.WARNING, logger='kinosota.playback')
    log_close('stream', 'early_eof', code=0, reason='eof', snapshot=Snapshot(position=1800, duration=7200),
              attempt=1, action='reconnect', detail=f'{STREAM}?token={TOKEN_LIKE}')
    record = caplog.records[-1]
    assert record.levelno == logging.WARNING
    text = record.getMessage()
    assert 'kind=early_eof' in text and 'pos=1800' in text and 'dur=7200' in text and 'attempt=1/6' in text
    assert 'scenrix' not in text and TOKEN_LIKE not in text and '99999999' not in text
    assert safe(TOKEN_LIKE) == '<redacted>' and safe('session 11111111-1111-4111-8111-111111111111') == 'session <redacted>'


def test_retryable_errors_and_stream_ticket_expiry():
    assert recovery_retryable(httpx.ConnectError('down')) and recovery_retryable(ApiError(503))
    assert recovery_retryable(ApiError(409, 'CONCURRENT_STREAM_LIMIT')) and recovery_retryable(ApiError(429))
    assert not recovery_retryable(ApiError(401)) and not recovery_retryable(ApiError(404))
    assert not recovery_retryable(RuntimeError('Cancelled'))
    now = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)
    soon = (now + timedelta(seconds=30)).isoformat().replace('+00:00', 'Z')
    later = (now + timedelta(hours=1)).isoformat()
    assert stream_expired({'stream_expires_at': soon}, now) and not stream_expired({'stream_expires_at': later}, now)
    assert not stream_expired({}, now) and not stream_expired({'stream_expires_at': 'soon'}, now)


# ---------------------------------------------------------------- engines

class ExitedProcess:
    def __init__(self, code):
        self.code = code

    def poll(self):
        return self.code


def test_external_mpv_viewer_quit_code_reads_as_a_normal_end_not_as_eof():
    mpv = engine_module.Mpv.__new__(engine_module.Mpv)
    for code, exit_code, reason in ((10, 0, 'quit'), (0, 0, 'eof'), (4, 4, 'signal'), (2, 2, 'error')):
        mpv.process = ExitedProcess(code)
        assert mpv.exit_code() == exit_code and mpv.end_reason() == reason
    mpv.process = None
    assert mpv.exit_code() is None and mpv.end_reason() is None
    assert 'q quit 10\n' in engine_module.QUIT_INPUT_CONF and 'CLOSE_WIN quit 10\n' in engine_module.QUIT_INPUT_CONF


def _playing_cinema_film(direct, surface, worker, position=1800.0, duration=7200.0):
    direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    worker.run()  # open_launch
    worker.run()  # warm + start: the film loads paused under the intro
    first_film_frame(surface, cached=5)
    worker.run()  # first-frame wait: 'playing'
    surface.dissolve.setCurrentTime(DISSOLVE_MS)
    film = surface.handles['film']
    film.props.update({'time-pos': position, 'duration': duration, 'aid': 2, 'sid': 3, 'pause': False})
    direct._watch()  # In-window core: sampled on the UI thread.
    return film


def test_cinema_reports_end_reasons_and_every_load_starts_from_default_position_and_tracks():
    direct, surface, worker, api, codes = cinema_player()
    film = _playing_cinema_film(direct, surface, worker)
    push(surface, 'film', libmpv.EVENT_END_FILE, reason=libmpv.END_QUIT)
    assert surface.film_exit_code() == 0 and surface.film_end_reason() == 'quit'
    assert direct.engine.end_reason() == 'quit'
    defaults = [name for name, _ in resilience_defaults()]
    assert [prop for prop in defaults if prop in film.props] == defaults
    direct.shutdown()


def resilience_defaults():
    from kinosota_player.cinema import FILM_LOAD_DEFAULTS
    return FILM_LOAD_DEFAULTS


# ---------------------------------------------------------------- site launch player (DirectPlayer)

def test_site_launch_reconnects_a_film_that_broke_in_the_middle_at_the_same_second_and_tracks():
    direct, surface, worker, api, codes = cinema_player()
    film = _playing_cinema_film(direct, surface, worker)
    assert direct.monitor.armed and direct.monitor.snapshot.position == 1800.0
    push(surface, 'film', libmpv.EVENT_END_FILE, reason=libmpv.END_EOF)  # mpv: «EOF» at 30 min of 2 h.
    direct._watch()
    assert codes == [] and direct.splash.isVisible()  # Never closed silently.
    assert direct.recovery_timer.isActive() and direct.recovery_timer.interval() == int(BACKOFF_S[0] * 1000)
    assert direct.resume.position == 1797.0 and direct.resume.aid == 2 and direct.resume.sid == 3
    direct.recovery_timer.stop()
    direct._run_recovery()
    worker.run()  # The reconnect starts the same stream again.
    film = surface.handles['film']
    assert direct.attempt == 1 and surface.film_alive()
    assert film.props.get('start') == '1797.0' and film.props.get('aid') == '2' and film.props.get('sid') == '3'
    assert film.commands[-1][0] == 'loadfile'
    direct.shutdown()


def test_site_launch_real_end_and_viewer_quit_close_normally():
    for reason, position in ((libmpv.END_EOF, 7190.0), (libmpv.END_QUIT, 1800.0)):
        direct, surface, worker, api, codes = cinema_player()
        _playing_cinema_film(direct, surface, worker, position=position)
        push(surface, 'film', libmpv.EVENT_END_FILE, reason=reason)
        direct._watch()
        assert codes == [0] and not direct.recovery_timer.isActive()
        direct.shutdown()


def test_site_launch_stall_reconnects_and_the_budget_ends_in_a_visible_error():
    direct, surface, worker, api, codes = cinema_player()
    _playing_cinema_film(direct, surface, worker)
    direct.monitor._moved_at -= resilience.STALL_S + 1  # The clock has not moved for 76 s, not paused.
    direct._watch()
    assert direct.recovery_timer.isActive() and codes == []
    direct.budget.attempts = [direct.budget.clock()] * MAX_ATTEMPTS  # Budget spent.
    direct.recovery_timer.stop()
    direct._run_recovery()
    worker.run()
    first_film_frame(surface, cached=5)
    worker.run()
    surface.handles['film'].props.update({'time-pos': 1797.0, 'duration': 7200.0})
    direct._watch()
    push(surface, 'film', libmpv.EVENT_END_FILE, reason=libmpv.END_ERROR)
    direct._watch()
    assert not direct.recovery_timer.isActive() and codes == []
    assert 'Не удалось воспроизвести видео' in direct.splash.status_label.text() and direct.splash.error
    direct.shutdown()


# ---------------------------------------------------------------- app window (Window)

class TrackingEngine:
    """External-mpv-like engine with IPC properties, an exit code and an end reason."""

    def __init__(self):
        self.started, self.props, self.running, self.code, self.reason = [], {}, False, None, None

    def alive(self):
        return self.running

    def exit_code(self):
        return None if self.running else self.code

    def end_reason(self):
        return None if self.running else self.reason

    def stop(self):
        self.running = False

    def start(self, url, *, extra_args=()):
        self.started.append((url, list(extra_args)))
        self.running, self.code, self.reason = True, None, None

    def property(self, name):
        return self.props.get(name)

    def command(self, args):
        self.started.append(('command', list(args)))

    def die(self, code=0, reason='eof'):
        self.running, self.code, self.reason = False, code, reason


class LeaseApi(FakeApi):
    token = 'viewer-token'

    def __init__(self):
        super().__init__()
        self.sessions = 0
        self.beat = {'ok': True}

    def torrent_ticket(self, kind, tmdb_id, source_id=None, season=None, episode=None):
        self.calls.append(('ticket', kind, tmdb_id, source_id, season, episode))
        return {'stream_url': STREAM}

    def start(self, movie_id, *args, **kwargs):
        self.sessions += 1
        self.calls.append(('start', movie_id))
        return {'session_id': f'sid-{self.sessions}', 'media_url': f'https://media-01.scenrix.com/s/{self.sessions}',
                'heartbeat_interval_seconds': 20}

    def stop(self, session_id):
        self.calls.append(('stop', session_id))
        return {'ok': True}

    def heartbeat(self, session_id):
        self.calls.append(('heartbeat', session_id))
        if isinstance(self.beat, Exception):
            raise self.beat
        return self.beat


def _window(api, engine):
    app = QApplication.instance() or QApplication([])
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    return app, w


def _play_to_middle(w, engine, position=1800.0, duration=7200.0):
    engine.props.update({'time-pos': position, 'duration': duration, 'aid': 2, 'sid': 'no', 'pause': False})
    w.check_process()  # Sampled (from a worker in the app; the tests run workers inline).
    assert w.playback_monitor.snapshot.position == position


def test_app_torrent_film_breaking_after_an_hour_reconnects_at_the_same_second_with_a_fresh_ticket():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    choice = {'kind': 'movie', 'tmdb_id': 155, 'source_id': None, 'title': 'Тёмный рыцарь', 'audio_lang': 'ru',
              'season': None, 'episode': None}
    w.play_torrent(choice)
    w.torrent_started -= 3600  # The old 120 s window would have given up here.
    _play_to_middle(w, engine, position=3600.0)
    engine.die(0, 'eof')
    w.check_process()
    assert not w.torrent_playing and w.recovery_timer.isActive()
    assert w.message.text().startswith('Связь с медиапотоком прервалась')
    w.recovery_timer.stop()
    w._run_recovery()
    url, args = engine.started[-1]
    assert url == STREAM and w.torrent_playing and w.torrent_attempt == 1
    resume = args[args.index('--start=3597.0'):][:3]
    assert resume == ['--start=3597.0', '--aid=2', '--sid=no']  # Same second, same audio, subtitles stay off.
    # 0.4.11 (P0.3): the first reconnect keeps the valid ticket; a fresh one is asked for from attempt 2.
    assert api.calls.count(('ticket', 'movie', 155, None, None, None)) == 1
    w.close()
    app.processEvents()


def test_app_viewer_quit_and_real_end_close_without_reconnect():
    for code, reason, position, message in ((0, 'quit', 1800.0, 'Воспроизведение завершено.'),
                                            (0, 'eof', 7190.0, 'Воспроизведение завершено.')):
        api, engine = LeaseApi(), TrackingEngine()
        app, w = _window(api, engine)
        w.play_torrent({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь'})
        _play_to_middle(w, engine, position=position)
        engine.die(code, reason)
        w.check_process()
        assert not w.recovery_timer.isActive() and w.message.text() == message
        w.close()
        app.processEvents()


def test_app_stalled_film_is_reconnected():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    w.play_torrent({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь'})
    _play_to_middle(w, engine)
    w.playback_monitor._moved_at -= resilience.STALL_S + 1
    w.check_process()
    assert not engine.running and w.recovery_timer.isActive() and w.resume_point.position == 1797.0
    w.close()
    app.processEvents()


def test_app_telegram_film_lease_lost_is_renewed_after_finishing_the_old_one():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    movie = {'id': 'movie-1', 'title': 'Фильм'}
    w.start_movie(movie)
    assert w.session == 'sid-1' and engine.started[-1][0] == 'https://media-01.scenrix.com/s/1'
    _play_to_middle(w, engine)
    # One lost heartbeat (network) never closes the film.
    api.beat = httpx.ConnectError('down')
    w.beat()
    assert w.session == 'sid-1' and engine.running
    # The server ended the lease: renewed at the same second, never «Сессия завершена».
    api.beat = {'ok': False}
    w.beat()
    assert w.recovery_timer.isActive() and not engine.running
    w.recovery_timer.stop()
    w._run_recovery()
    assert w.session == 'sid-2' and engine.started[-1][0] == 'https://media-01.scenrix.com/s/2'
    assert '--start=1797.0' in engine.started[-1][1]
    # The old lease was finished before the new one was asked for: no false CONCURRENT_STREAM_LIMIT.
    assert api.calls.index(('stop', 'sid-1')) < api.calls.index(('start', 'movie-1'), api.calls.index(('start', 'movie-1')) + 1)
    w.close()
    app.processEvents()


def test_app_reconnect_that_cannot_start_counts_and_retries_but_final_answers_stop_it():
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    w.play_torrent({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь'})
    _play_to_middle(w, engine)
    engine.die(0, 'eof')
    w.check_process()
    api.torrent_ticket = lambda *a, **k: (_ for _ in ()).throw(ApiError(503))
    w.recovery_timer.stop()
    w._run_recovery()
    # 0.4.11 (P0.3): the first reconnect keeps the valid ticket and starts; the stream breaks again later.
    assert w.torrent_playing and not w.recovery_timer.isActive()
    _play_to_middle(w, engine)
    engine.die(0, 'eof')
    w.check_process()
    w.recovery_timer.stop()
    w._run_recovery()  # From attempt 2 a fresh ticket is asked for: 503.
    assert w.recovery_timer.isActive() and w.recovery_budget.used >= 2  # Counted, next attempt scheduled.
    api.torrent_ticket = lambda *a, **k: (_ for _ in ()).throw(ApiError(401))
    w.recovery_timer.stop()
    w._run_recovery()
    assert not w.recovery_timer.isActive() and not w.torrent_playing
    w.close()
    app.processEvents()


@pytest.mark.parametrize('kind', ['torrent', 'stream'])
def test_app_viewer_cancel_during_backoff_stops_the_reconnect(kind):
    api, engine = LeaseApi(), TrackingEngine()
    app, w = _window(api, engine)
    if kind == 'torrent':
        w.play_torrent({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь'})
    else:
        w.launch_opened({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'stream_url': STREAM})
    _play_to_middle(w, engine)
    engine.die(0, 'eof')
    w.check_process()
    assert w.recovery_timer.isActive()
    w.cancel_splash_playback()
    assert not w.recovery_timer.isActive() and w._recovery_job is None
    started = len(engine.started)
    w._run_recovery()
    assert len(engine.started) == started
    w.close()
    app.processEvents()
