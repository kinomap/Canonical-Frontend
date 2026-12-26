"""0.4.12 (player-pointer-stutter): pointer input never blocks the UI thread, ✕ costs the film nothing, Qt repaints leave
the frame pacing and the swap reports of mpv alone. Real libmpv: test_real_pointer_0412.py."""
import time
from unittest.mock import MagicMock

import pytest
from PySide6.QtCore import QEvent, QObject, QPointF, QSize, Qt
from PySide6.QtGui import QMouseEvent, QPaintEvent
from PySide6.QtWidgets import QApplication, QGraphicsEffect

from kinosota_player import cinema, direct, libmpv
from kinosota_player.cinema import CinemaSurface, CinemaView
from kinosota_player.direct import DirectLaunchSplash
from test_cinema import FakePlayer, FakeView, first_film_frame, push, qt_app

REPLY = 5  # MPV_EVENT_COMMAND_REPLY


class AsyncPlayer(FakePlayer):
    """Commands sent with mpv_command_async wait for their reply; ``command`` would have blocked the UI thread."""

    def __init__(self, options):
        super().__init__(options)
        self.queued = []

    def command_async(self, *args, reply=0):
        self.queued.append((args, reply))


def pump(seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        QApplication.processEvents()
        time.sleep(0.002)


def film_surface(factory=AsyncPlayer):
    qt_app()
    surface = CinemaSurface(view=FakeView(), player_factory=factory)
    surface.present()
    surface.load_film('https://media.example/film.mkv')
    first_film_frame(surface, cached=5)
    film = surface.handles['film']
    film.commands.clear()
    return surface, film


def sent(film):
    return [args for args, _ in film.queued]


def answer(surface, film, count=1):
    for _, reply in film.queued[-count:]:
        push(surface, 'film', REPLY, reply=reply)


# Pointer input --------------------------------------------------------------------------------------------------
def test_pointer_buttons_keys_and_wheel_never_wait_for_the_core():
    surface, film = film_surface()
    for x in range(250):
        surface.view.mouseMoved.emit(QPointF(x, 40))
    surface.view.mouseButton.emit('MBTN_LEFT', True)
    surface.view.mouseButton.emit('MBTN_LEFT', False)
    surface.view.mouseDouble.emit('MBTN_LEFT_DBL')
    surface.view.volumeWheel.emit(1.0)
    surface.send_key('SPACE')
    assert film.commands == []                               # nothing synchronous
    assert sent(film) == [('mouse', 0, 40), ('mouse', 249, 40), ('keydown', 'MBTN_LEFT'), ('keyup', 'MBTN_LEFT'),
                          ('keypress', 'MBTN_LEFT_DBL'), ('osd-auto', 'add', 'volume', '5'), ('keypress', 'SPACE')]
    surface.shutdown()


def test_positions_are_coalesced_and_wait_for_the_core():
    surface, film = film_surface()
    surface.view.mouseMoved.emit(QPointF(1, 1))
    for x in range(2, 60):                                   # the core is busy: one position is on its way, not sixty
        surface.view.mouseMoved.emit(QPointF(x, 1))
        pump(0.002)
    assert sent(film) == [('mouse', 1, 1)]
    answer(surface, film)
    pump(0.05)
    assert sent(film) == [('mouse', 1, 1), ('mouse', 59, 1)]  # then the newest one, without another pointer event
    answer(surface, film)
    pump(0.05)
    assert len(film.queued) == 2                             # nothing new: silence
    surface.shutdown()


def test_a_fast_mouse_sends_no_more_positions_than_the_osc_draws():
    surface, film = film_surface()
    start = time.monotonic()
    x = 0
    while time.monotonic() - start < 0.5:
        x += 1
        surface.view.mouseMoved.emit(QPointF(x, 1))
        if film.queued:
            answer(surface, film)                             # an idle core answers at once
        pump(0.002)
    seconds = time.monotonic() - start
    pump(0.05)
    assert 5 <= len(film.queued) <= seconds * 1000 / 30 + 2
    assert sent(film)[-1] == ('mouse', x, 1)                 # the last position always lands
    surface.shutdown()


def test_nothing_pending_reaches_the_next_core():
    surface, film = film_surface()
    surface.view.mouseMoved.emit(QPointF(1, 1))
    surface.view.mouseMoved.emit(QPointF(2, 2))              # pending
    surface.reset()
    surface.present()
    surface.load_film('https://media.example/next.mkv')
    first_film_frame(surface, cached=5)
    following = surface.handles['film']
    pump(0.05)
    assert [a for a in sent(following) if a[0] == 'mouse'] == []
    surface.view.mouseMoved.emit(QPointF(3, 3))              # and the unanswered move of the old core blocks nothing
    assert sent(following)[-1] == ('mouse', 3, 3)
    surface.shutdown()


def test_a_release_carries_its_own_position():
    qt_app()
    view, seen = CinemaView(), []
    view.mouseMoved.connect(lambda p: seen.append((p.x(), p.y())))
    view.mouseButton.connect(lambda name, down: seen.append((name, down)))
    at = QPointF(30, 20)
    view.mouseReleaseEvent(QMouseEvent(QEvent.Type.MouseButtonRelease, at, at, Qt.MouseButton.LeftButton,
                                       Qt.MouseButton.NoButton, Qt.KeyboardModifier.NoModifier))
    ratio = view.devicePixelRatioF()
    assert seen == [(30 * ratio, 20 * ratio), ('MBTN_LEFT', False)]


def test_the_core_never_waits_for_the_video_output_to_hide_a_cursor_it_does_not_have():
    assert dict(cinema.FILM_OPTIONS)['cursor-autohide'] == 'no'


# ✕ over the film ------------------------------------------------------------------------------------------------
class PaintCounter(QObject):
    def __init__(self, widget):
        super().__init__(widget)
        self.count = 0
        widget.installEventFilter(self)

    def eventFilter(self, watched, event):
        self.count += event.type() == QEvent.Type.Paint
        return False


def film_window():
    surface, film = film_surface()
    splash = DirectLaunchSplash(cinema=surface)
    splash.present()
    splash.enter_film()
    splash.finish_animations()
    return splash, surface


def test_the_cross_fades_without_graphics_effects_and_in_few_repaints():
    splash, surface = film_window()
    assert not splash.close_button.isVisible()
    paints = PaintCounter(splash.close_button)
    for _ in range(100):
        surface.view.activity.emit()
        pump(0.004)
    assert splash.close_button.isVisible() and splash.close_button.graphicsEffect() is None
    assert not [e for w in (splash, surface.view) for e in w.findChildren(QGraphicsEffect) if w.isVisible() and e.parent().isVisible()]
    assert 2 <= paints.count <= 14                            # one fade, not one repaint per pointer event
    assert splash.close_button.opacity == 1.0
    splash.hide_film_chrome()
    pump(0.1)
    assert 0.0 < splash.close_button.opacity < 1.0 and splash.close_button.isVisible()  # it does fade
    pump(0.3)
    assert not splash.close_button.isVisible()
    splash.dismiss()


def test_the_cross_stays_above_the_film_without_being_raised_even_over_a_rebuilt_surface():
    """show_film_chrome() no longer calls raise_(): _install_backdrop() keeps the film view at the bottom of the stack."""
    splash, surface = film_window()

    def cross_on_top(view):
        order = splash.children()                             # Qt keeps siblings in stacking order, the lowest first
        centre = splash.close_button.geometry().center()
        return (splash.close_button.isVisible() and view.isVisible() and view.geometry().contains(centre)
                and order.index(splash.close_button) > order.index(view) and splash.childAt(centre) is splash.close_button)

    surface.view.activity.emit()
    assert cross_on_top(surface.view)
    splash.use_still_backdrop()                               # the surface failed, then a rebuilt one is adopted
    rebuilt, _ = film_surface()
    splash.set_cinema(rebuilt)
    splash.enter_film()
    splash.finish_animations()
    rebuilt.view.activity.emit()
    assert splash.film_chrome_shown() and cross_on_top(rebuilt.view)
    splash.dismiss()


def test_the_window_draws_no_background_under_the_film(monkeypatch):
    splash, surface = film_window()
    painters = []
    real = direct.QPainter
    monkeypatch.setattr(direct, 'QPainter', lambda *a: painters.append(a) or real(*a))
    splash.paintEvent(QPaintEvent(splash.rect()))
    assert painters == []
    splash.use_still_backdrop()                               # libmpv failed: the still launch screen is back
    splash.paintEvent(QPaintEvent(splash.rect()))
    assert len(painters) == 1
    splash.dismiss()


# Qt repaints and video frames -------------------------------------------------------------------------------------
class PacedPlayer:
    render_context = True

    def __init__(self):
        self.queued, self.delay, self.renders, self.swaps = False, None, 0, 0

    def update_flags(self):
        return libmpv.RENDER_UPDATE_FRAME if self.queued else 0

    def frame_delay_ms(self):
        return self.delay if self.queued else None

    def render(self, *args, **kwargs):
        self.queued, self.renders = False, self.renders + 1

    def report_swap(self):
        self.swaps += 1

    def set_update_callback(self, fn):
        pass

    def free_render_context(self):
        pass


def playing_view(monkeypatch):
    """A CinemaView in the middle of a film; GL itself is mocked."""
    qt_app()
    view, film = CinemaView(), PacedPlayer()
    view.attach('film', film)
    layer = view.layers['film']
    layer.armed = layer.has_frame = True
    layer.fbo = MagicMock()
    layer.fbo.size.return_value = QSize(*view._device_size())
    layer.fbo.texture.return_value = 1
    view.initialized, view._blitter = True, MagicMock()
    context = MagicMock()
    monkeypatch.setattr(view, 'context', lambda: context)
    monkeypatch.setattr(view, 'defaultFramebufferObject', lambda: 0)
    monkeypatch.setattr(view, '_restore_state', lambda gl: None)
    return view, film, layer


def test_a_side_repaint_keeps_the_waiting_frame_and_its_timer(monkeypatch):
    view, film, _ = playing_view(monkeypatch)
    film.queued, film.delay = True, 30.0
    view._woken()
    due = view._wake_at
    assert view.pace_timer.isActive()
    view.paintGL()                                            # ✕ fades, the window gets the focus...
    view._swapped()
    assert film.renders == 0 and film.swaps == 0              # not shown early, no swap of a frame never rendered
    assert view.pace_timer.isActive() and view._wake_at == due
    film.delay = 3.0
    view._paint_frame()                                       # what pace_timer does at the display time
    view.paintGL()
    view._swapped()
    view._swapped()                                           # a later overlay-only swap
    assert film.renders == 1 and film.swaps == 1
    assert not view.pace_timer.isActive() and view._wake_at is None
    view.stop_drain()


def test_the_pace_timer_paints_its_frame_even_when_the_clock_disagrees(monkeypatch):
    view, film, _ = playing_view(monkeypatch)
    film.queued, film.delay = True, 500.0                     # further than PACE_MAX_MS
    view._woken()
    pump(0.09)
    assert not view.pace_timer.isActive()
    view.paintGL()
    assert film.renders == 1
    view.stop_drain()


def test_a_side_repaint_before_the_wake_arrives_plans_the_frame(monkeypatch):
    view, film, _ = playing_view(monkeypatch)
    film.queued, film.delay = True, 30.0
    view.paintGL()
    assert film.renders == 0 and view.pace_timer.isActive() and view._wake_at is not None
    view.stop_drain()


@pytest.mark.parametrize('change', ['due', 'stale', 'resized', 'first', 'unpaced'])
def test_a_repaint_renders_whatever_cannot_wait(monkeypatch, change):
    view, film, layer = playing_view(monkeypatch)
    film.queued, film.delay = True, 30.0
    if change == 'due':
        film.delay = 0.0
    elif change == 'stale':
        layer.stale = True
    elif change == 'first':
        layer.has_frame = False
    elif change == 'resized':
        fbo = MagicMock()
        fbo.texture.return_value = 1
        monkeypatch.setattr(cinema, 'QOpenGLFramebufferObject', lambda size: fbo)
        layer.fbo = None
    else:
        monkeypatch.setattr(cinema, 'FRAME_PACING', False)
    view.paintGL()
    view._swapped()
    assert film.renders == 1 and film.swaps == 1 and view._wake_at is None
    view.stop_drain()
