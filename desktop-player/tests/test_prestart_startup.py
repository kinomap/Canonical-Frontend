"""0.2.9: the film is handed to libmpv at once under the cinema surface; the 5 s mark gets a short grace; stage logs."""
import logging
import time

from kinosota_player import cinema, libmpv
from kinosota_player.cinema import CinemaEngine
from kinosota_player.direct import DirectPlayer
from test_cinema import first_film_frame, make_surface, push
from test_deeplink import LAUNCH, SPLASH_META, Deferred, SplashApi, qt_app

URL = SPLASH_META['stream_url']


def film_commands(surface):
    return [c for c in surface.handles['film'].commands if c[:1] == ('loadfile',)]


def test_warm_in_surface_only_for_the_first_start_under_a_live_surface():
    surface, _ = make_surface()
    engine = CinemaEngine(surface)
    assert engine.warm_in_surface(0) is True
    assert engine.warm_in_surface(1) is False  # A retry wakes a cold stream first (the blocking warm-up).
    engine._external = object()
    assert engine.warm_in_surface(0) is False  # The external mpv window keeps the old order.
    engine._external = None
    surface.phase = 'unavailable'
    assert engine.warm_in_surface(0) is False
    surface.phase = 'idle'
    surface.shutdown()


def launch_with_cinema():
    qt_app()
    surface, _ = make_surface()
    api, worker = SplashApi(), Deferred()
    direct = DirectPlayer(api_factory=lambda: api, engine=CinemaEngine(surface), worker=worker, cinema=surface)
    return direct, worker, api, surface


def test_the_first_start_opens_the_stream_in_libmpv_without_a_warm_up_get_before_it():
    direct, worker, api, surface = launch_with_cinema()
    assert direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    worker.run()  # open_launch
    assert ('open', LAUNCH) in api.calls
    worker.run()  # the start: no separate warm-up connection, the film core gets the URL at once
    assert not [c for c in api.calls if c[0] == 'warm']
    assert [c[1] for c in film_commands(surface)] == [URL]
    assert 'film' in surface.handles and surface.phase == 'warmup'
    direct.splash.hide_now()


def test_a_retry_wakes_a_cold_stream_with_the_blocking_warm_up_first():
    direct, worker, api, surface = launch_with_cinema()
    direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    worker.run()
    worker.run()
    del api.calls[:]
    worker.jobs.clear()  # The first start's wait-for-the-first-frame job is not part of this retry.
    direct._start_attempt(direct.generation, 1)
    worker.run()
    assert [c[0] for c in api.calls] == ['warm']  # attempt > 0: the warm-up runs before libmpv gets the URL.
    direct.splash.hide_now()


def ready_decoded(surface, cached):
    surface.load_film(URL)
    surface.presented_at = time.monotonic() - cinema.MIN_INTRO_MS / 1000 - 0.02
    surface.intro_frame_at = surface.presented_at
    surface.handles['film'].props['demuxer-cache-duration'] = cached
    push(surface, 'film', libmpv.EVENT_PLAYBACK_RESTART)
    surface._frame_ready('film')


def test_a_decoded_film_that_is_filling_its_cache_gets_one_short_grace_at_the_mark():
    surface, _ = make_surface()
    surface.present()
    ready_decoded(surface, cached=1.6)  # Decoded, 1.6 s of 2.5 s buffered at the 5 s mark (decided on the way).
    assert not surface._intro_decided and surface.intro_mark.isActive()  # One more look in a moment...
    assert surface.intro_mark.interval() == cinema.INTRO_GATE_GRACE_MS
    assert surface._intro_holds(time.monotonic())  # ...and the intro stays meanwhile.
    surface.handles['film'].props['demuxer-cache-duration'] = 3.0  # It got there within the grace.
    surface._decide_intro_gate()
    assert surface._intro_decided and not surface.intro_full_clip
    assert surface.prestart_stages().get('gate_min_intro') is not None
    surface.shutdown()


def test_the_grace_is_used_once_and_a_film_that_did_not_get_there_plays_the_intro_to_its_end():
    surface, _ = make_surface()
    surface.present()
    ready_decoded(surface, cached=1.6)  # The mark: grace started.
    assert not surface._intro_decided
    surface._decide_intro_gate()  # The grace is over, still 1.6 s: honest answer, the clip plays to its end.
    assert surface._intro_decided and surface.intro_full_clip
    surface.shutdown()


def test_a_cold_film_gets_no_grace():
    surface, _ = make_surface()
    surface.present()
    surface.load_film(URL)
    surface.presented_at = time.monotonic() - cinema.MIN_INTRO_MS / 1000 - 0.02
    surface._decide_intro_gate()  # Nothing decoded at the mark.
    assert surface._intro_decided and surface.intro_full_clip and not surface.intro_mark.isActive()
    surface.shutdown()


def test_every_prestart_stage_is_logged_in_order_without_a_url_or_a_token(caplog):
    surface, _ = make_surface()
    surface.present()
    with caplog.at_level(logging.INFO, logger='kinosota.cinema'):
        surface.load_film(URL + '?token=secret-token')
        first_film_frame(surface, cached=5)
    stages = surface.prestart_stages()
    assert {'load_film', 'first_frame', 'buffered', 'dissolve'} <= set(stages)
    assert stages['load_film'] <= stages['first_frame'] <= stages['buffered'] <= stages['dissolve']
    text = '\n'.join(r.getMessage() for r in caplog.records)
    assert 'prestart load_film' in text and 'prestart dissolve' in text
    assert 'secret-token' not in text and 'https://' not in text
    surface.shutdown()
