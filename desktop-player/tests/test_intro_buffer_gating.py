"""0.2.8: the 5 s intro minimum counts only when the film's bytes are ready at that mark; a Pre-roll always plays in full."""
import time

from kinosota_player import cinema, libmpv
from test_cinema import make_surface, push
from test_targeting import AD_URL, URL, config, surface_for


def intro_on_screen(surface, *, seconds):
    """The intro decoded its first frame and has been on screen for `seconds`."""
    surface.presented_at = time.monotonic() - seconds
    surface.intro_frame_at = surface.presented_at


def film_first_frame(surface, cached=0.0, idle=None):
    surface.handles['film'].props['demuxer-cache-duration'] = cached
    if idle is not None:
        surface.handles['film'].props['demuxer-cache-idle'] = idle
    push(surface, 'film', libmpv.EVENT_PLAYBACK_RESTART)
    surface._frame_ready('film')


def test_a_film_that_is_ready_at_the_mark_lets_the_intro_go_after_the_minimum():
    surface, events = make_surface()
    surface.present()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=1)
    film_first_frame(surface, cached=4.0)
    assert surface.phase == 'warmup'  # 1 s: the minimum is not over.
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._check_ready()
    assert not surface.intro_full_clip and surface.phase == 'dissolve' and events[0] == ('filmStarted',)
    surface.shutdown()


def test_a_film_that_is_not_ready_at_the_mark_never_cuts_the_intro_short():
    surface, events = make_surface()
    surface.present()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._decide_intro_gate()  # The 5 s mark: no first frame yet.
    assert surface.intro_full_clip is True
    film_first_frame(surface, cached=4.0)  # The film becomes ready, but only after the mark.
    surface._check_ready()
    assert surface.phase == 'warmup' and events == []  # The intro keeps playing to the end of its clip.
    surface.film_frame_at -= cinema.PRESTART_MAX_HOLD_MS / 1000 + 1  # Not even the hold limit cuts it.
    surface._check_ready()
    assert surface.phase == 'warmup'
    surface.handles['intro'].props['eof-reached'] = True  # The clip ends: the film may take over.
    surface._check_ready()
    assert surface.phase == 'dissolve' and events[0] == ('filmStarted',)
    surface.shutdown()


def test_a_decoded_but_unbuffered_film_also_holds_the_intro_to_its_end():
    surface, _ = make_surface()
    surface.present()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=1)
    film_first_frame(surface, cached=0.3)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._decide_intro_gate()
    assert surface.intro_full_clip is True
    surface._check_ready()
    assert surface.phase == 'warmup'
    surface.shutdown()


def test_an_idle_cache_counts_as_ready_and_the_gate_is_rearmed_by_every_launch():
    surface, _ = make_surface()
    surface.present()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=1)
    film_first_frame(surface, cached=0.0, idle=True)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._decide_intro_gate()
    assert surface.intro_full_clip is False
    surface.reset()
    surface.present()
    assert surface.intro_full_clip is False and surface.intro_mark.isActive()
    surface.shutdown()
    assert not surface.intro_mark.isActive()


def test_a_preroll_waits_for_the_whole_intro_when_the_film_is_not_ready_and_then_plays_in_full(tmp_path):
    surface, events = surface_for(tmp_path, config())
    surface.set_intro_target('player_telegram')
    surface.present()
    token = surface.expect_preroll()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._decide_intro_gate()  # No film bytes at the mark.
    seen = []
    surface.queue_preroll(token, AD_URL, duration=10, on_start=lambda: seen.append('start'), on_end=seen.append)
    push(surface, 'ad', libmpv.EVENT_PLAYBACK_RESTART)
    surface._ad_tick()
    assert surface.preroll_state() == 'queued' and seen == []  # Past 5 s, but the intro plays on.
    surface.handles['intro'].props['eof-reached'] = True
    surface._ad_tick()
    assert surface.preroll_state() == 'playing' and seen == ['start']
    film_first_frame(surface, cached=6.0)  # The film is ready while the ad plays: it never cuts the ad.
    surface._check_ready()
    assert surface.phase == 'warmup' and events == []
    surface.handles['ad'].props['eof-reached'] = True
    surface._ad_tick()
    assert seen == ['start', 'completion'] and surface.phase == 'dissolve'
    surface.shutdown()


def test_a_preroll_starts_after_the_minimum_when_the_film_is_ready(tmp_path):
    surface, _ = surface_for(tmp_path, config())
    surface.set_intro_target('player_telegram')
    surface.present()
    token = surface.expect_preroll()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=1)
    film_first_frame(surface, cached=5.0)
    surface.queue_preroll(token, AD_URL, duration=10)
    push(surface, 'ad', libmpv.EVENT_PLAYBACK_RESTART)
    surface._ad_tick()
    assert surface.preroll_state() == 'queued'  # The 5 s minimum first.
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._ad_tick()
    assert surface.preroll_state() == 'playing' and not surface.intro_full_clip
    surface.shutdown()


def test_a_slow_ad_service_never_cuts_a_playing_preroll_short(tmp_path):
    surface, _ = surface_for(tmp_path, config())
    surface.set_intro_target('player_telegram')
    surface.present()
    token = surface.expect_preroll()
    surface.load_film(URL)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    film_first_frame(surface, cached=5.0)
    surface.film_frame_at -= cinema.AD_WAIT_MS / 1000 + 1  # The film has long been ready.
    surface.queue_preroll(token, AD_URL, duration=10)
    push(surface, 'ad', libmpv.EVENT_PLAYBACK_RESTART)
    surface._ad_tick()
    assert surface.preroll_state() == 'playing'
    surface._check_ready()
    assert surface.phase == 'warmup'  # The ready film waits for the ad to finish.
    surface.shutdown()


def test_ad_wait_never_cancels_a_pending_preroll_while_the_intro_still_holds_the_screen(tmp_path):
    surface, events = surface_for(tmp_path, config())
    surface.set_intro_target('player_telegram')
    surface.present()
    token = surface.expect_preroll()  # The ad service is still preparing: the Pre-roll stays pending.
    surface.load_film(URL)
    intro_on_screen(surface, seconds=cinema.MIN_INTRO_MS / 1000 + 0.05)
    surface._decide_intro_gate()  # Film not ready at 5 s: the intro plays on to its end.
    film_first_frame(surface, cached=6.0)
    surface.film_frame_at -= cinema.AD_WAIT_MS / 1000 + 1  # The frame is long past AD_WAIT_MS, still no cancel.
    surface._check_ready()
    assert surface.preroll_state() == 'pending' and surface.phase == 'warmup' and events == []
    surface.handles['intro'].props['eof-reached'] = True  # The intro lets go of the screen.
    surface._check_ready()
    assert surface.preroll_state() == 'pending' and surface.phase == 'warmup'  # The wait starts only now.
    surface._intro_released_at -= cinema.AD_WAIT_MS / 1000 + 0.1
    surface._check_ready()
    assert surface.preroll_state() == 'done' and surface.phase == 'dissolve'  # A truly slow ad never blocks.
    assert token
    surface.shutdown()
