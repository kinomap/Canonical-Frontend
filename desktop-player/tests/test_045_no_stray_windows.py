"""0.4.5 (TZ 045): no stray top-level windows.

GNOME Wayland diagnosis (WAYLAND_DEBUG on the owner's session): a widget made
visible before it had a parent was mapped as its own top-level window for a
millisecond (title "KINOSOTA Player"), on start (the TV section's page stack)
and on every «Аудио» (the track dialog's caption label). Qt 6.10 asks GNOME
for an xdg-activation token for each such window; the window is gone before
the token arrives, so the "application start" never completes and GNOME shows
the busy (spinner) cursor until it times out. Only real windows may be shown.
"""
import pytest
from PySide6.QtCore import QEvent, QObject
from PySide6.QtWidgets import QApplication, QWidget

from test_filters import CatalogApi, window
from test_torrents import FakeApi, movie_view, page_for


class TopLevelShows(QObject):
    def __init__(self):
        super().__init__()
        self.shown = []

    def eventFilter(self, obj, event):
        if event.type() == QEvent.Type.Show and isinstance(obj, QWidget) and obj.isWindow():
            self.shown.append(obj)
        return False


@pytest.fixture
def shows():
    probe = TopLevelShows()
    app = QApplication.instance() or QApplication([])
    app.installEventFilter(probe)
    yield probe
    app.removeEventFilter(probe)


def test_main_window_start_shows_only_the_main_window(shows):
    w = window(CatalogApi())
    w.show()
    QApplication.processEvents()
    assert [type(obj).__name__ for obj in shows.shown] == [type(w).__name__]
    w.close()


def test_audio_dialog_shows_only_the_dialog_without_activation_request(shows):
    from kinosota_player.torrents import AudioTrackDialog
    from PySide6.QtCore import Qt
    view = movie_view()
    view['sources'][0].update(voices=['Дубляж', 'MVO Позитив-мультимедиа'])
    page, notes, errors = page_for(FakeApi(view=view))
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    shows.shown.clear()
    for _ in range(3):
        page.audio_button.click()
        dialog = page.audio_dialog
        assert isinstance(dialog, AudioTrackDialog) and dialog.isVisible()
        assert dialog.testAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        dialog.reject()
        QApplication.processEvents()
    assert [type(obj).__name__ for obj in shows.shown] == ['AudioTrackDialog'] * 3
    page.close()
