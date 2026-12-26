"""Real libmpv + OpenGL: 0.4.12, the pointer over a playing film.

Software GL: QT_QPA_PLATFORM=xcb LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a -s '-screen 0 1280x720x24' python -m pytest -s tests/test_real_pointer_0412.py
"""
import time

import pytest

import test_real_drain_0410 as real  # skips the module without a display or libmpv
from PySide6.QtCore import QPointF

app = real.app
# The seek bar of the osc.lua bottombar in a 16:9 window, as shares of the window.
BAR_LEFT, BAR_RIGHT, BAR_Y = 250 / 1280, 860 / 1280, 0.975


@pytest.fixture(scope='module')
def film24(tmp_path_factory):
    return real.make_film(tmp_path_factory.mktemp('film24'), '640x360@24', 60)


def test_the_first_pointer_move_after_a_rest_never_freezes_the_ui_thread(app, film24):
    """0.4.11: the sync «mouse» command and mpv's video output waited for each other for 200 ms on nearly every entry."""
    surface, view, film = real.start_film(app, film24)
    blocked, drops = [], real.drops(film)
    for _ in range(6):
        real.pump(app, 1.3)                                    # longer than mpv's cursor-autohide (1 s)
        for x in range(60):
            start = time.monotonic()
            view.mouseMoved.emit(QPointF(100 + x, 100))
            blocked.append((time.monotonic() - start) * 1000)
            real.pump(app, 0.004)
    real.pump(app, 0.1)
    position = film.get('mouse-pos')
    report = f'max {max(blocked):.1f} ms, over 50 ms: {sum(b > 50 for b in blocked)}, drops +{real.drops(film) - drops}, {position}'
    print(report)
    surface.shutdown()
    view.close()
    assert max(blocked) < 50, report
    assert (position['x'], position['y']) == (159, 100), report   # the last position landed


def test_a_click_on_the_seek_bar_lands_where_the_pointer_is(app, film24):
    """The position is sent before the button and the core keeps the order: the OSC seeks to the clicked place."""
    surface, view, film = real.start_film(app, film24)
    width, height = view._device_size()
    landed = []
    for share in (0.7, 0.2, 0.5):
        for x in range(40):                                    # still coalescing when the button goes down
            view.mouseMoved.emit(QPointF(width * 0.1 + x, height * 0.5))
            real.pump(app, 0.004)
        real.pump(app, 0.3)                                    # the OSC is up
        view.mouseMoved.emit(QPointF(width * 0.5, height * 0.5))
        view.mouseMoved.emit(QPointF(width * (BAR_LEFT + share * (BAR_RIGHT - BAR_LEFT)), height * BAR_Y))
        view.mouseButton.emit('MBTN_LEFT', True)
        view.mouseButton.emit('MBTN_LEFT', False)
        real.pump(app, 1.0)
        landed.append(round(film.get('time-pos') / film.get('duration'), 2))
    print('clicked 0.7, 0.2, 0.5; landed', landed)
    surface.shutdown()
    view.close()
    assert max(abs(a - b) for a, b in zip(landed, (0.7, 0.2, 0.5))) < 0.08, landed
