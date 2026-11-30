"""0.2.9: the buffering line never over a playing clip, and the splash text scales with the window."""
import time

import pytest
from PySide6.QtWidgets import QApplication

from kinosota_player import cinema
from kinosota_player.direct import BUFFERING, LONG_WAIT_MS, DirectLaunchSplash
from test_cinema import first_film_frame, make_surface

URL = 'https://media.example/film.mkv'


def presented_splash():
    surface, events = make_surface()
    splash = DirectLaunchSplash(cinema=surface)
    splash.present()
    splash.set_status(BUFFERING)
    return surface, splash


def intro_over(surface):
    """The intro minimum is over, the film was not ready at the mark and the clip has played out."""
    surface.presented_at = time.monotonic() - cinema.MIN_INTRO_MS / 1000 - 1
    surface.intro_frame_at = surface.presented_at
    surface._decide_intro_gate()
    surface.handles['intro'].props['eof-reached'] = True


def test_the_buffering_line_is_never_said_while_the_intro_clip_plays():
    surface, splash = presented_splash()
    for _ in range(6):
        splash._wait_tick()  # Long past LONG_WAIT_MS of wall time would not matter: the clip is on screen.
    splash._clips_done_at = time.monotonic() - 3600
    splash._wait_tick()
    assert surface.prestart_clip_active() and not splash.long_wait
    assert not splash.status_label.isVisible() and not splash.hint_label.isVisible()
    splash._long_wait()  # Even a forced flag cannot show it over the clip.
    assert not splash.status_label.isVisible()
    splash.dismiss()


def test_the_intro_minimum_and_a_full_clip_both_count_as_a_playing_clip():
    surface, splash = presented_splash()
    surface.load_film(URL)
    surface.presented_at = time.monotonic() - cinema.MIN_INTRO_MS / 1000 - 0.05  # 5 s over, film not ready
    surface.intro_frame_at = surface.presented_at
    surface._decide_intro_gate()
    assert surface.intro_full_clip and surface.prestart_clip_active()  # Held to the end of its clip.
    surface.handles['intro'].props['eof-reached'] = True
    assert not surface.prestart_clip_active()
    splash.dismiss()


@pytest.mark.parametrize('state', ['pending', 'queued', 'playing'])
def test_a_preroll_that_is_awaited_queued_or_playing_keeps_the_line_away(state):
    surface, splash = presented_splash()
    surface.load_film(URL)
    intro_over(surface)
    assert not surface.prestart_clip_active()
    surface._ad = {'state': state, 'token': 'x'}
    assert surface.prestart_clip_active()
    splash._clips_done_at = time.monotonic() - 3600
    splash._wait_tick()
    assert not splash.long_wait and not splash.status_label.isVisible()
    surface._ad['state'] = 'done'
    splash._wait_tick()  # The counting starts only now ...
    assert not splash.long_wait
    splash._clips_done_at = time.monotonic() - LONG_WAIT_MS / 1000 - 0.1
    splash._wait_tick()  # ... and the film is still not on screen.
    assert splash.long_wait and splash.status_label.isVisible() and splash.status_label.text() == BUFFERING
    surface._ad = None
    splash.dismiss()


def test_the_line_is_said_after_the_intro_and_goes_away_when_the_film_takes_over():
    surface, splash = presented_splash()
    surface.load_film(URL)
    intro_over(surface)
    splash._wait_tick()
    assert not splash.long_wait  # The short grace: a film that dissolves in at once never flashes the line.
    splash._clips_done_at = time.monotonic() - LONG_WAIT_MS / 1000 - 0.1
    splash._wait_tick()
    assert splash.long_wait and splash.status_label.isVisible() and splash.hint_label.isVisible()
    first_film_frame(surface, cached=5)
    assert splash.film_mode and not splash.status_label.isVisible() and not splash.long_wait_timer.isActive()
    splash.dismiss()


def test_a_new_clip_hides_the_line_again_and_errors_are_always_said():
    surface, splash = presented_splash()
    surface.load_film(URL)
    intro_over(surface)
    splash._clips_done_at = time.monotonic() - 10
    splash._wait_tick()
    assert splash.status_label.isVisible()
    surface._ad = {'state': 'queued', 'token': 'x'}  # A Pre-roll arrives late and takes the screen.
    splash._wait_tick()
    assert not splash.long_wait and not splash.status_label.isVisible()
    splash.set_status('Ссылка устарела', error=True)
    assert splash.status_label.isVisible()  # An explicit error is never delayed.
    surface._ad = None
    splash.dismiss()


def test_without_a_cinema_surface_the_status_line_stays_as_it_was():
    splash = DirectLaunchSplash()
    splash.present()
    splash.set_status(BUFFERING)
    assert splash.status_label.isVisible()
    splash.dismiss()


SIZES = [(1920, 1080), (960, 540), (640, 360), (420, 240), (300, 180)]


def laid_out(splash, width, height):
    if splash.isFullScreen():
        splash.showNormal()  # A fullscreen window ignores resize().
    splash.resize(width, height)
    QApplication.instance().processEvents()
    splash.layout().activate()
    QApplication.instance().processEvents()


@pytest.mark.parametrize('with_cinema', [True, False])
def test_the_status_plate_always_fits_inside_the_window_and_shrinks_with_it(with_cinema):
    surface, _ = make_surface()
    splash = DirectLaunchSplash(cinema=surface if with_cinema else None)
    splash.present()
    splash.set_status('Подключаем медиапоток, это может занять немного времени…', error=True)
    fonts = []
    for width, height in SIZES:
        laid_out(splash, width, height)
        assert splash.width() == width and splash.height() == height
        box = splash.status_label.geometry()
        assert splash.rect().contains(box), (width, height, box, splash.rect())
        assert box.width() <= splash.width() and box.height() <= splash.height()
        assert splash.rect().contains(splash.hint_label.geometry()), (width, height)
        assert splash.status_label.maximumWidth() <= max(1, splash.width() - 8)  # The old 240 px floor is gone.
        fonts.append(splash.status_label.font().pixelSize())
    assert fonts == sorted(fonts, reverse=True) and fonts[0] > fonts[-1], fonts  # Really smaller, never clipped.
    splash.dismiss()


def test_plate_padding_margins_and_radius_scale_with_the_window():
    surface, _ = make_surface()
    splash = DirectLaunchSplash(cinema=surface)
    splash.present()
    splash.set_status('Буферизация видео…', error=True)
    laid_out(splash, 1280, 720)
    big_margin, big_style = splash.layout().contentsMargins().left(), splash.status_label.styleSheet()
    laid_out(splash, 320, 180)
    small_margin, small_style = splash.layout().contentsMargins().left(), splash.status_label.styleSheet()
    assert small_margin < big_margin and small_style != big_style
    assert 'padding: 10px 18px' in big_style and 'border-radius: 12px' in big_style
    assert 'padding: 2px 4px' in small_style or 'padding: 3px 4px' in small_style
    splash.dismiss()


def test_a_tall_narrow_window_is_limited_by_its_width_too():
    surface, _ = make_surface()
    splash = DirectLaunchSplash(cinema=surface)
    splash.present()
    splash.set_status('Подключаем медиапоток, это может занять немного времени…', error=True)
    laid_out(splash, 240, 900)
    assert splash.rect().contains(splash.status_label.geometry())
    assert splash.status_label.font().pixelSize() <= 9  # min(w / 1280, h / 720) rules both axes.
    splash.dismiss()
