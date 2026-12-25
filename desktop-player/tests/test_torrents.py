"""«Торренты» in the desktop app: same choices as the website, language → mpv --alang."""
import os
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
import copy, json
import httpx
import pytest
from PySide6.QtCore import QEvent, Qt
from PySide6.QtGui import QKeyEvent, QPixmap
from PySide6.QtWidgets import QApplication
from kinosota_player.api import Api, ApiError
from kinosota_player.app import Window
from kinosota_player.direct import DirectPlayer, launch_args, stream_of
from kinosota_player.torrents import (BACKGROUND_POLL_MS, POLL_MS, TorrentPage, audio_args, best_source, in_flight,
    media_title_args, poll_delay, progress_state, progress_text, size_text)
from kinosota_player.preferences import translate
from kinosota_player.suggest import highlight_parts

A = '11111111-1111-4111-8111-111111111111'
B = '22222222-2222-4222-8222-222222222222'
C = '33333333-3333-4333-8333-333333333333'
LAUNCH = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e'
GB = 1024 ** 3


def source(source_id, quality, languages, state='ready', seeders=10, default=False, episodes=(), size=8 * GB, kind='WEB-DL'):
    return {'source_id': source_id, 'title': f'Fixture.{quality}.{kind}', 'quality': quality, 'source_type': kind,
            'languages': list(languages), 'seeders': seeders, 'size_bytes': size, 'state': state,
            'progress': 100 if state == 'ready' else 0, 'start_ms': 1234 if state == 'ready' else None,
            'default': default, 'episodes': [{'season': s, 'episode': e} for s, e in episodes], 'file_count': 1}


def movie_view():
    return {'allowed': True, 'status': {'status': 'playable', 'playable': True, 'progress': 100, 'start_ms': 1234},
            'discovering': False, 'in_library': True, 'selected_source_id': A,
            'sources': [source(A, '2160p', ['ru', 'en'], seeders=50, default=True, size=20 * GB),
                        source(B, '1080p', ['ru', 'uk'], state='candidate', seeders=120, kind='BDRip'),
                        source(C, '720p', ['ru'], state='failed')],
            'qualities': ['2160p', '1080p', '720p'], 'languages': ['ru', 'uk', 'en'], 'episodes': []}


def tv_view():
    return {'allowed': True, 'status': {'status': 'playable', 'progress': 100, 'start_ms': 900}, 'discovering': False,
            'in_library': True, 'selected_source_id': A,
            'sources': [source(A, '1080p', ['ru'], default=True, episodes=[(1, 1), (1, 2)]),
                        source(B, '1080p', ['ru'], seeders=5, episodes=[(1, 3), (2, 1)])],
            'qualities': ['1080p'], 'languages': ['ru'],  # Union of ready releases, as the server sends it.
            'episodes': [{'season': s, 'episode': e} for s, e in ((1, 1), (1, 2), (1, 3), (2, 1))]}


def sync(fn, done=None, fail=None):
    try:
        value = fn()
    except Exception as error:  # Same contract as Window.work, without threads.
        if fail:
            fail(error)
        return
    if done:
        done(value)


class FakeApi:
    origin = 'https://watch.scenrix.com'
    token = ''

    def __init__(self, view=None, launch=None, launch_error=None):
        self.views = [view or movie_view()]
        self.launch, self.launch_error = launch, launch_error
        self.calls = []

    def close(self):
        pass

    def search(self, query='', page=1):
        return {'items': [], 'total': 0, 'total_pages': 1}

    def library(self, page=1):
        self.calls.append(('library', page))
        return {'items': [{'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None}],
                'total': 1, 'total_pages': 1}

    def torrent_catalog(self, kind, query='', page=1):
        self.calls.append(('catalog', kind, query, page))
        return {'items': [], 'total': 0, 'total_pages': 1}

    def torrent_sources(self, kind, tmdb_id):
        self.calls.append(('sources', kind, tmdb_id))
        return copy.deepcopy(self.views[0] if len(self.views) == 1 else self.views.pop(0))

    def prepare_source(self, source_id):
        self.calls.append(('prepare', source_id))
        return {'state': 'queued'}

    def discover_sources(self, kind, tmdb_id):
        self.calls.append(('discover', kind, tmdb_id))
        return {'result': 'queued'}

    def add_to_library(self, kind, tmdb_id):
        self.calls.append(('library_add', kind, tmdb_id))
        return {'saved': True}

    def open_launch(self, launch_id):
        self.calls.append(('open', launch_id))
        if self.launch_error:
            raise self.launch_error
        return self.launch

    def torrent_ticket(self, kind, tmdb_id, source_id=None, season=None, episode=None):
        self.calls.append(('ticket', kind, tmdb_id, source_id, season, episode))
        return {'stream_url': 'https://torrent-01.scenrix.com/stream/opaque-ticket', 'expires_at': 'x'}


class FakeEngine:
    def __init__(self):
        self.started = []

    def alive(self):
        return bool(self.started)

    def exit_code(self):
        return 0

    def stop(self):
        pass

    def start(self, url, *, extra_args=()):
        self.started.append((url, list(extra_args)))


class Vault:
    backend = None

    def load(self):
        return ''

    def save(self, token):
        return False

    def clear(self):
        pass


def page_for(api):
    app = QApplication.instance() or QApplication([])
    notes, errors = [], []
    page = TorrentPage(api, sync, errors.append, notes.append)
    page.resize(900, 700)
    page.show()
    app.processEvents()
    return page, notes, errors


def window_for(api, engine):
    w = Window(api=api, engine=engine, vault=Vault(), restore=False)
    w.work = sync
    w.torrents.work = sync
    return w


def test_helpers_match_the_website_progress_and_mpv_audio_contract():
    assert audio_args('ru') == ['--alang=rus,ru'] and audio_args('uk') == ['--alang=ukr,uk']
    assert audio_args('en') == ['--alang=eng,en'] and audio_args('de') == [] and audio_args(None) == []
    assert media_title_args('Фильм ${path} \\ x') == ['--force-media-title=Фильм {path}  x']
    assert media_title_args('\n') == []
    assert progress_text(('queued', 10, None, None)) == 'В очереди 10%'
    assert progress_text(('searching', 35, None, None)) == 'Поиск раздач 35%'
    assert progress_text(('loading', 75, None, None)) == 'Проверка и буферизация 75%'
    assert progress_text(('playable', 100, 1234, None)) == 'Готово · старт 1\u00a0234 мс'
    assert progress_text(('playable', 100, None, None)) == 'Готово'
    assert progress_text(('queued', 10, None, None), 'en') == 'Queued 10%'
    assert progress_text(('unavailable', 0, None, 'Раздача не отвечает')) == 'Раздача не отвечает'
    assert size_text(20 * GB) == '20,0 ГБ' and size_text(500 * 1024 ** 2) == '500 МБ' and size_text(None) == ''
    view = movie_view()
    assert progress_state(view, view['sources'][0]) == ('playable', 100, 1234, None)
    assert progress_state(view, view['sources'][1]) == ('queued', 0, None, 'Раздача не подготовлена')
    assert progress_state(view, view['sources'][2]) == ('unavailable', 0, None, 'Раздача не отвечает')
    assert progress_state({**view, 'allowed': False}, None) is None
    assert not in_flight(view) and in_flight({**view, 'discovering': True})
    # Failed sources lose; then matching quality/voice; then prepared; then seeders.
    assert best_source(view['sources'])['source_id'] == A
    assert best_source(view['sources'], quality='1080p')['source_id'] == B
    assert best_source(view['sources'], language='uk')['source_id'] == B
    assert best_source(view['sources'][2:]) == view['sources'][2] and best_source([]) is None


def test_detail_page_shows_selection_progress_and_white_watch_button():
    api = FakeApi()
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008})
    assert api.calls == [('sources', 'movie', 155)] and not errors
    assert page.stack.currentIndex() == 1 and page.title_label.plain == 'Тёмный рыцарь'
    assert page.meta_label.text() == '2008' and page.back.text() == 'Назад'
    assert page.status_label.text() == 'Готово: старт 1\u00a0234 мс' and page.status_label.property('tone') == 'ready'
    assert not page.progress_box.isVisibleTo(page)  # Only while a release is being prepared.
    assert page.selected_label.text() == '✓ Выбрано: 2160p WEB-DL · ▲ 50 сидов · 20,0 ГБ'
    q = page.quality_buttons
    assert q['2160p'].isEnabled() and q['2160p'].isChecked() and q['1080p'].isEnabled() and not q['1080p'].isChecked()
    assert q['2160p'].text() == '2160p WEB-DL' and q['1080p'].text() == '1080p BDRip'
    assert not q['720p'].isEnabled() and not q['480p'].isEnabled()  # Only a failed 720p, no 480p at all.
    assert not q['720p'].isVisibleTo(page) and not q['480p'].isVisibleTo(page)
    lang = page.language_buttons
    assert lang['ru'].isChecked() and lang['en'].isEnabled() and lang['uk'].isEnabled() and not lang['en'].isChecked()
    assert [lang[k].text() for k in ('ru', 'uk', 'en')] == ['RU', 'UA', 'EN'] and not lang['uk'].icon().isNull()
    assert lang['uk'].toolTip() == 'Украинская озвучка'
    assert page.action_button.text() == 'Смотреть' and page.action_button.objectName() == 'watch'
    assert page.action_button.isEnabled() and not page.action_button.icon().isNull()
    assert not page.episode_box.isVisibleTo(page) and not hasattr(page, 'voice_buttons')  # The voice is picked in mpv.
    assert page.library_button.isChecked() and page.library_button.toolTip() == 'Убрать из кинотеки'
    played = []
    page.playRequested.connect(played.append)
    page.pick_language('en')  # The 2160p release has an English track: keep it, switch the audio.
    assert page.selected()['source_id'] == A and lang['en'].isChecked() and not lang['ru'].isChecked()
    page.action_button.click()
    assert played == [{'kind': 'movie', 'tmdb_id': 155, 'source_id': A, 'season': None, 'episode': None,
                       'audio_lang': 'en', 'title': 'Тёмный рыцарь'}]
    page.retranslate('en')
    assert page.back.text() == 'Back' and page.status_label.text() == 'Ready: start 1,234 ms'
    assert page.selected_label.text() == '✓ Selected: 2160p WEB-DL · ▲ 50 seeds · 20.0 GB'
    assert page.action_button.text() == 'Watch' and page.library_button.toolTip() == 'Remove from library'
    page.close()


def test_choosing_an_unprepared_quality_queues_it_and_shows_live_progress():
    queued = movie_view()
    queued['sources'][1].update(state='queued', progress=10)
    api = FakeApi()
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь'})
    api.views = [queued]
    page.pick_quality('1080p')
    assert ('prepare', B) in api.calls and api.calls[-1] == ('sources', 'movie', 155)
    assert page.selected()['source_id'] == B and page.quality_buttons['1080p'].isChecked()
    assert page.progress_box.isVisibleTo(page) and page.status_label.isHidden()
    assert (page.progress_caption.text(), page.progress_value.text(), page.progress.value()) == ('В очереди', '10%', 10)
    assert page.action_button.text() == 'Готовим раздачу…' and not page.action_button.isEnabled()
    assert page.action_button.objectName() == 'primary'
    assert page.hint_label.text() == 'Раздача поставлена в очередь на проверку'
    assert page.language_buttons['uk'].isEnabled() and page.audio_language() == 'ru'
    assert page.poll.isActive()  # Keeps polling while the release is checked.
    page.close()


def test_title_outside_library_offers_add_then_discovery_without_infohash():
    empty = {'allowed': True, 'status': {'status': 'not_queued'}, 'discovering': False, 'in_library': False,
             'selected_source_id': None, 'sources': [], 'qualities': [], 'languages': [], 'episodes': []}
    added = {**empty, 'in_library': True, 'status': {'status': 'searching', 'progress': 35}, 'discovering': True}
    api = FakeApi(view=empty)
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 680, 'title': 'Криминальное чтиво'})
    assert page.action_button.text() == 'Добавить в кинотеку' and page.action_button.isEnabled()
    assert not page.quality_buttons['1080p'].isVisibleTo(page) and not page.progress_box.isVisibleTo(page)
    assert not page.pickers.isVisibleTo(page) and page.selected_label.isHidden()
    assert not page.library_button.isChecked() and page.library_button.toolTip() == 'Добавить в кинотеку'
    api.views = [added]
    page.action_button.click()
    assert ('library_add', 'movie', 680) in api.calls
    assert (page.progress_caption.text(), page.progress_value.text()) == ('Поиск раздач', '35%')
    assert page.action_button.text() == 'Готовим раздачу…' and page.library_button.isChecked()
    assert page.hint_label.text() == 'Добавлено в кинотеку — ищем раздачи'
    locked = FakeApi(view={**empty, 'allowed': False})
    page2, _, _ = page_for(locked)
    page2.open_title({'kind': 'movie', 'tmdb_id': 680, 'title': 'Криминальное чтиво'})
    # The PRO button stays clickable: it opens the PRO checkout in the browser.
    assert page2.action_button.text() == 'Нужна подписка PRO' and page2.action_button.isEnabled()
    page.close()
    page2.close()


class LibraryApi(FakeApi):
    def add_to_library(self, kind, tmdb_id):
        self.views = [{**self.views[0], 'in_library': True}]
        return super().add_to_library(kind, tmdb_id)

    def remove_from_library(self, kind, tmdb_id):
        self.calls.append(('library_remove', kind, tmdb_id))
        self.views = [{**self.views[0], 'in_library': False}]
        return {'saved': False}


def test_bookmark_next_to_watch_adds_and_removes_the_title_from_the_library():
    api = LibraryApi()
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008})
    assert page.library_button.isChecked() and page.library_button.isVisibleTo(page)
    page.library_button.click()
    assert ('library_remove', 'movie', 155) in api.calls and errors == []
    assert not page.library_button.isChecked() and page.library_button.toolTip() == 'Добавить в кинотеку'
    assert page.hint_label.text() == 'Удалено из кинотеки' and page.action_button.text() == 'Смотреть'
    page.library_button.click()
    assert ('library_add', 'movie', 155) in api.calls and page.library_button.isChecked()
    assert page.library_button.accessibleName() == 'Убрать из кинотеки'
    page.close()


def test_series_episode_choice_follows_a_release_that_contains_the_episode():
    api = FakeApi(view=tv_view())
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 1399, 'title': 'Игра престолов'})
    assert page.episode_box.isVisibleTo(page) and (page.season, page.episode) == (1, 1)
    assert [page.season_combo.itemText(i) for i in range(page.season_combo.count())] == ['Сезон 1', 'Сезон 2']
    assert [page.episode_combo.itemData(i) for i in range(page.episode_combo.count())] == [1, 2, 3]
    page.pick_episode(2)  # Episode 3 exists only in release B.
    assert page.episode == 3 and page.selected()['source_id'] == B
    played = []
    page.playRequested.connect(played.append)
    page.act()
    assert played[-1]['season'] == 1 and played[-1]['episode'] == 3 and played[-1]['source_id'] == B
    page.pick_season(1)
    assert (page.season, page.episode) == (2, 1)
    page.close()


def test_direct_launch_helpers_validate_stream_and_build_selected_track_args():
    url = 'https://torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888'
    assert stream_of({'stream_url': url}) == url
    for bad in ('http://torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888',
                'https://user@torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888',
                'https://torrent-01.scenrix.com/elsewhere/88888888-8888-4888-8888-888888888888',
                'https://torrent-01.scenrix.com/stream/not-a-token'):
        assert stream_of({'stream_url': bad}) == ''
    assert launch_args({'audio_lang': 'uk', 'audio_track': 11, 'title': 'Фильм'}) == [
        '--alang=ukr,uk', '--aid=11', '--force-media-title=Фильм']


def test_window_direct_stream_does_not_sign_in_open_a_page_or_request_another_ticket():
    app = QApplication.instance() or QApplication([])
    meta = {'launch_id': LAUNCH, 'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь',
            'audio_lang': 'uk', 'audio_track': 11,
            'stream_url': 'https://torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888',
            'access_token': 'must-not-be-adopted'}
    api, engine = FakeApi(launch=meta), FakeEngine()
    w = window_for(api, engine)
    w.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert api.token == '' and w.pages.currentIndex() == 0
    assert ('ticket', 'movie', 155, None, None, None) not in api.calls
    assert len(engine.started) == 1
    url, args = engine.started[0]
    assert url == meta['stream_url']
    # The splash always opens now; launch_args come first, then splash geometry.
    expected = launch_args(meta)
    assert args[:len(expected)] == expected
    assert w.direct_meta == meta and w.torrent_playing
    w.close()
    app.processEvents()


def test_direct_player_redeems_without_a_saved_token_and_starts_mpv():
    meta = {'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'audio_lang': 'uk', 'audio_track': 11,
            'stream_url': 'https://torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888'}
    api, engine = FakeApi(launch=meta), FakeEngine()
    api.token = 'stale-saved-token'
    direct = DirectPlayer(api_factory=lambda: api, engine=engine, worker=sync, show_splash=False)
    assert direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert ('open', LAUNCH) in api.calls and api.token == ''
    assert engine.started == [(meta['stream_url'], launch_args(meta))]
    direct.shutdown()


def test_direct_player_explains_expired_launch_without_playing_and_falls_back_for_old_backend():
    expired_api, engine = FakeApi(launch_error=ApiError(410)), FakeEngine()
    direct = DirectPlayer(api_factory=lambda: expired_api, engine=engine, worker=sync, show_splash=False)
    direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert 'устарела' in direct.last_error and engine.started == []
    direct.shutdown()

    legacy = {'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'access_token': 'site-token'}
    api = FakeApi(launch=legacy)
    engine = FakeEngine(); direct = DirectPlayer(api_factory=lambda: api, engine=engine, worker=sync, show_splash=False)
    received = []; direct.fallback.connect(received.append)
    direct.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert received == [legacy] and engine.started == [] and api.token == ''
    direct.shutdown()


def test_direct_player_ignores_forged_deeplink_without_network_or_playback():
    made, engines = [], []
    def factory():
        made.append(True)
        return FakeApi()
    engine = FakeEngine(); engines.append(engine)
    direct = DirectPlayer(api_factory=factory, engine=engine, worker=sync, show_splash=False)
    assert direct.open_link('kinosota://watch?launch=../../account&token=secret') is False
    assert made == [] and engines[0].started == []
    direct.shutdown()


def test_website_launch_authenticates_and_autoplays_with_selected_track():
    app = QApplication.instance() or QApplication([])
    meta = {'launch_id': LAUNCH, 'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'original_title': 'The Dark Knight',
            'year': 2008, 'poster': None, 'source_id': B, 'quality': '1080p', 'source_type': 'BDRip',
            'languages': ['ru', 'uk'], 'season': None, 'episode': None, 'audio_lang': 'uk',
            'audio_track': 11, 'access_token': 'site-issued-token'}
    ready = movie_view()
    ready['sources'][1].update(state='ready', progress=100, start_ms=800)
    api, engine = FakeApi(view=ready, launch=meta), FakeEngine()
    w = window_for(api, engine)
    assert w.pages.currentIndex() == 0 and not w.nav_torrents.isVisibleTo(w)
    w.open_link('kinosota://watch?launch=' + LAUNCH.upper())
    assert ('open', LAUNCH) in api.calls and w.pending_launch == ''
    assert api.token == 'site-issued-token'
    assert w.pages.currentIndex() == 2 and w.nav_torrents.isChecked() and w.nav_torrents.isVisibleTo(w)
    assert ('ticket', 'movie', 155, B, None, None) in api.calls
    assert engine.started == [('https://torrent-01.scenrix.com/stream/opaque-ticket',
                               ['--alang=ukr,uk', '--aid=11', '--force-media-title=Тёмный рыцарь', *w.splash.mpv_args()])]
    assert w.torrent_playing and w.message.text() == 'Воспроизводится: Тёмный рыцарь'
    assert w.torrents.selected()['source_id'] == B and w.torrents.language_buttons['uk'].isChecked()
    w.close()
    app.processEvents()


@pytest.mark.parametrize('status,text', [(404, 'другим аккаунтом'), (410, 'Ссылка устарела')])
def test_foreign_or_expired_launch_is_explained_without_playing(status, text):
    app = QApplication.instance() or QApplication([])
    api, engine = FakeApi(launch_error=ApiError(status)), FakeEngine()
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    w.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert text in w.message.text() and engine.started == [] and w.pending_launch == ''
    w.close()
    app.processEvents()


def test_forged_link_is_ignored_and_expired_session_keeps_the_launch():
    app = QApplication.instance() or QApplication([])
    api, engine = FakeApi(launch_error=ApiError(401)), FakeEngine()
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    w.open_link('kinosota://watch?launch=../../account&token=x')
    assert 'не распознана' in w.message.text() and not any(c[0] == 'open' for c in api.calls)
    w.open_link(f'kinosota://watch?launch={LAUNCH}')
    assert w.pages.currentIndex() == 0 and w.pending_launch == LAUNCH  # Re-login resumes the same launch.
    w.close()
    app.processEvents()


def test_open_launch_can_redeem_without_a_local_session():
    seen=[]

    def serve(request):
        seen.append(request)
        return httpx.Response(200, json={'access_token':'site-token','audio_track':11})

    api=Api(transport=httpx.MockTransport(serve))
    meta=api.open_launch(LAUNCH)
    assert meta['access_token']=='site-token' and meta['audio_track']==11
    assert seen[0].url.path==f'/api/v1/torrents/desktop-launch/{LAUNCH}/open'
    assert 'authorization' not in seen[0].headers
    api.close()


def test_stale_401_does_not_clear_a_new_launch_token():
    api = None

    def serve(_request):
        api.token = 'fresh-launch-token'
        return httpx.Response(401, json={'detail': 'expired'})

    api = Api(transport=httpx.MockTransport(serve))
    api.token = 'stale-token'
    with pytest.raises(ApiError):
        api.request('GET', '/account')
    assert api.token == 'fresh-launch-token'
    api.close()


def test_torrent_api_contract_and_server_messages():
    seen = []

    def serve(request):
        seen.append(request)
        path = request.url.path
        assert request.headers['Authorization'] == 'Bearer opaque-session'
        if path.endswith('/playback-ticket'):
            body = json.loads(request.content)
            if body['tmdb_id'] == 2:
                return httpx.Response(409, json={'detail': 'Раздача не готова'})
            return httpx.Response(200, json={'stream_url': 'https://torrent-01.scenrix.com/stream/t', 'body': body})
        if path.startswith('/api/v1/account/library/'):
            return httpx.Response(409, json={'detail': 'В кинотеке уже 5000 записей. Удалите ненужные перед добавлением.'})
        if path.endswith('/discover'):
            return httpx.Response(429, json={'detail': 'too many'})
        return httpx.Response(200, json={'ok': True})

    api = Api(transport=httpx.MockTransport(serve))
    api.token = 'opaque-session'
    body = api.torrent_ticket('tv', 1399, A.upper(), 1, 2)['body']
    assert body == {'kind': 'tv', 'tmdb_id': 1399, 'source_id': A, 'season': 1, 'episode': 2}
    assert api.torrent_ticket('movie', 155, None, 1, 2)['body'] == {'kind': 'movie', 'tmdb_id': 155}
    with pytest.raises(ApiError) as error:
        api.torrent_ticket('movie', 2)
    assert error.value.status == 409 and str(error.value) == 'Раздача ещё готовится. Попробуйте через минуту.'
    with pytest.raises(ApiError) as error:
        api.add_to_library('movie', 155)
    assert str(error.value).startswith('В кинотеке уже 5000 записей') and seen[-1].method == 'PUT'
    with pytest.raises(ApiError) as error:
        api.discover_sources('tv', 1399)
    assert str(error.value) == 'Слишком много попыток. Подождите и повторите.'
    api.torrent_sources('movie', 155)
    api.prepare_source(B)
    api.open_launch(LAUNCH.upper())
    api.library(2)
    api.torrent_catalog('tv', 'Игра & престолов', 3)
    paths = [r.url.path for r in seen[-5:]]
    assert paths == ['/api/v1/torrents/sources/movie/155', f'/api/v1/torrents/sources/{B}/prepare',
                     f'/api/v1/torrents/desktop-launch/{LAUNCH}/open', '/api/v1/account/library',
                     '/api/v1/torrents/catalog']
    assert seen[-2].url.params['page'] == '2' and seen[-2].url.params['size'] == '48'
    assert dict(seen[-1].url.params) == {'kind': 'tv', 'page': '3', 'q': 'Игра & престолов'}
    count = len(seen)
    for bad in (lambda: api.torrent_sources('music', 1), lambda: api.torrent_sources('movie', 0),
                lambda: api.torrent_sources('movie', True), lambda: api.prepare_source('../admin'),
                lambda: api.open_launch('x'), lambda: api.torrent_ticket('movie', 155, 'not-a-uuid')):
        with pytest.raises(ValueError):
            bad()
    assert len(seen) == count  # Invalid identifiers never reach the network.
    api.close()


# 0.1.8: title page as on the website, search suggestions, cold-stream warm-up and reconnects.
STREAM = 'https://torrent-01.scenrix.com/stream/opaque-ticket'
HOUSE = {'kind': 'tv', 'tmdb_id': 1408, 'title': 'Доктор Хаус', 'original_title': 'House', 'year': 2004, 'end_year': 2012,
         'tagline': 'Уже лучше?', 'overview': 'Блестящий диагност Грегори Хаус берётся за самые сложные случаи.',
         'rating': 8.6, 'seasons': 8, 'episodes': 176, 'poster': None,
         'genres': [{'id': 18, 'name': 'Драма'}, {'id': 9648, 'name': 'Детектив'}, {'id': 35, 'name': 'Комедия'}],
         'directors': ['Дэвид Шор'], 'studios': ['Heel & Toe Films', 'Shore Z Productions', 'Bad Hat Harry'],
         'countries': ['США'], 'country_codes': ['US'],
         'cast': [{'name': 'Хью Лори', 'character': 'Грегори Хаус', 'photo': None},
                  {'name': 'Лиза Эдельштейн', 'character': 'Лиза Кадди', 'photo': None},
                  {'name': 'Омар Эппс', 'character': '', 'photo': None}]}


class DetailApi(FakeApi):
    def __init__(self, *args, detail=None, detail_error=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.detail, self.detail_error = detail, detail_error

    def torrent_detail(self, kind, tmdb_id):
        self.calls.append(('detail', kind, tmdb_id))
        if self.detail_error:
            raise self.detail_error
        return copy.deepcopy(self.detail)


class WarmApi(FakeApi):
    window = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.warmed = []

    def warm_stream(self, url, cancelled=lambda: False):
        self.warmed.append((url, self.window.message.text() if self.window else ''))
        return 65536


class DroppedEngine(FakeEngine):
    """mpv that loses a cold torrent stream right after the start (exit code 2)."""

    def alive(self):
        return False

    def exit_code(self):
        return 2


def test_warm_stream_waits_for_a_cold_torrent_without_the_session_token():
    replies, seen, slept = [503, 503, 206], [], []

    def serve(request):
        seen.append(request)
        status = replies.pop(0) if replies else 206
        return httpx.Response(status, content=b'\0' * 70000 if status == 206 else b'')

    api = Api(transport=httpx.MockTransport(serve))
    api.token = 'opaque-session'
    assert api.warm_stream(STREAM, sleep=slept.append) >= 65536
    assert slept == [1.0, 1.6] and len(seen) == 3 and seen[0].url == STREAM
    assert all('authorization' not in r.headers and r.headers['Range'] == 'bytes=0-262143' for r in seen)
    seen.clear()
    assert api.warm_stream(STREAM, cancelled=lambda: True) == 0 and seen == []
    with pytest.raises(ValueError):
        api.warm_stream('http://torrent-01.scenrix.com/stream/opaque-ticket')
    with pytest.raises(ApiError, match='устарела'):
        Api(transport=httpx.MockTransport(lambda request: httpx.Response(410))).warm_stream(STREAM, sleep=slept.append)
    now, busy, pauses = [0.0], [], []

    def wait(seconds):
        pauses.append(seconds)
        now[0] += 2

    def unavailable(request):
        busy.append(request)
        return httpx.Response(503)

    with pytest.raises(ApiError, match='не отдаёт видео'):
        Api(transport=httpx.MockTransport(unavailable)).warm_stream(STREAM, budget=5, sleep=wait, clock=lambda: now[0])
    assert len(busy) == 3 and pauses == [1.0, 1.6, 1.0]


def _fire_recovery(w):
    """The reconnect waits its backoff on a single-shot timer; tests fire it at once."""
    assert w.recovery_timer.isActive()
    w.recovery_timer.stop()
    w._run_recovery()


def test_cold_stream_is_warmed_and_reconnected_with_backoff_until_the_budget_is_spent():
    from kinosota_player.resilience import BACKOFF_S, MAX_ATTEMPTS
    app = QApplication.instance() or QApplication([])
    api, engine = WarmApi(), DroppedEngine()
    w = window_for(api, engine)
    api.window = w
    w.signed_in({'username': 'viewer'})
    choice = {'kind': 'movie', 'tmdb_id': 155, 'source_id': A, 'title': 'Тёмный рыцарь', 'audio_lang': 'ru',
              'season': None, 'episode': None}
    w.play_torrent(choice)
    assert len(engine.started) == 1 and w.torrent_playing and w.message.text() == 'Воспроизводится: Тёмный рыцарь'
    for attempt in range(1, MAX_ATTEMPTS + 1):
        w.check_process()
        # 0.4.9: never closed: the reconnect waits its exponential backoff under the splash.
        assert not w.torrent_playing and w.recovery_timer.interval() == int(BACKOFF_S[attempt - 1] * 1000)
        assert w.message.text().startswith('Связь с медиапотоком прервалась')
        _fire_recovery(w)
        assert len(engine.started) == attempt + 1 and w.torrent_attempt == attempt and w.torrent_playing
    assert [text for _, text in api.warmed] == ['Открываем фильм…'] + ['Переподключаемся…'] * MAX_ATTEMPTS
    assert all(url == STREAM for url, _ in api.warmed)
    # 0.4.11 (P0.3): the first reconnect keeps the valid ticket; from attempt 2 a fresh ticket each time.
    assert api.calls.count(('ticket', 'movie', 155, A, None, None)) == MAX_ATTEMPTS
    w.check_process()
    assert len(engine.started) == MAX_ATTEMPTS + 1 and not w.torrent_playing and not w.recovery_timer.isActive()
    assert w.message.text().startswith('Не удалось воспроизвести видео')
    # 0.4.9: no «120 s since the start» window anymore: a film that broke after an hour is reconnected too,
    # with a fresh budget for the viewer's new launch.
    w.play_torrent(choice)
    w.torrent_started -= 3600
    w.check_process()
    assert w.recovery_timer.isActive() and w.recovery_timer.interval() == int(BACKOFF_S[0] * 1000)
    _fire_recovery(w)
    assert len(engine.started) == MAX_ATTEMPTS + 3 and w.torrent_playing
    w.close()
    app.processEvents()


def test_direct_window_stream_reconnects_the_same_stream_without_requesting_a_ticket():
    from kinosota_player.resilience import MAX_ATTEMPTS
    app = QApplication.instance() or QApplication([])
    api, engine = FakeApi(), DroppedEngine()
    w = window_for(api, engine)
    meta = {'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'audio_lang': 'uk', 'audio_track': 11,
            'stream_url': 'https://torrent-01.scenrix.com/stream/88888888-8888-4888-8888-888888888888'}
    w.launch_opened(meta)
    assert len(engine.started) == 1 and w.torrent_playing
    for attempt in range(1, MAX_ATTEMPTS + 1):
        w.check_process();_fire_recovery(w)
        assert len(engine.started) == attempt + 1 and w.torrent_attempt == attempt and w.torrent_playing
    assert all(url == meta['stream_url'] for url, _ in engine.started)
    assert not any(call[0] == 'ticket' for call in api.calls)  # Not signed in: the launch ticket is all it has.
    w.check_process()
    assert not w.torrent_playing and w.message.text().startswith('Не удалось воспроизвести видео')
    w.close();app.processEvents()


def test_search_suggestions_under_the_header_search_follow_the_keyboard():
    app = QApplication.instance() or QApplication([])
    api, engine = FakeApi(), FakeEngine()
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    assert w.pages.currentIndex() == 1
    found = {'items': [{'_source': 'tmdb', 'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008,
                        'rating': 8.5, 'poster': None},
                       {'_source': 'tmdb', 'kind': 'tv', 'tmdb_id': 1408, 'title': 'Доктор Хаус', 'year': 2004,
                        'rating': 8.6, 'poster': None}],
             'total': 2, 'total_pages': 1, 'interpreted_as': 'тёмный рыцарь'}
    state = {'query': 'temniy rycar', 'page': 1}
    w.search.setText('temniy rycar')
    w.search.hasFocus = lambda: False
    w.fill_results(found, state)
    assert w.suggest.isHidden()  # Only while the viewer is typing in the field.
    w.search.hasFocus = lambda: True
    w.fill_results(found, state)
    s = w.suggest
    assert not s.isHidden() and [m['tmdb_id'] for m in s.items] == [155, 1408]
    assert not s.hint.isHidden() and s.hint.text().startswith('Ищем ') and '«тёмный рыцарь»' in s.hint.text()
    assert s.rows[0].title.text() == '<span style="color:#ffd24d;font-weight:800">Тёмный рыцарь</span>'
    assert s.rows[1].title.text() == 'Доктор Хаус'
    assert [s.rows[0].meta.text(), s.rows[1].meta.text()] == ['Фильм · 2008 · ★ 8.5', 'Сериал · 2004 · ★ 8.6']
    assert not s.rows[1].isHidden() and s.rows[2].isHidden()

    def key(code):
        return w.eventFilter(w.search, QKeyEvent(QEvent.Type.KeyPress, code, Qt.KeyboardModifier.NoModifier))

    assert key(Qt.Key.Key_Up) and s.active == 1
    assert key(Qt.Key.Key_Down) and s.active == 0 and s.rows[0].property('active') is True
    assert key(Qt.Key.Key_Escape) and s.isHidden()
    assert not key(Qt.Key.Key_Down)  # Closed popup: the field handles keys again.
    w.fill_results(found, state)
    assert key(Qt.Key.Key_Down) and key(Qt.Key.Key_Return)
    assert s.isHidden() and w.pages.currentIndex() == 2 and w.torrents.item['tmdb_id'] == 155
    assert ('sources', 'movie', 155) in api.calls and w.torrents.back.text() == 'Назад'
    assert w.torrents.back.toolTip() == 'Главная'
    assert highlight_parts('Тёмного рыцаря', ['тёмный рыцарь']) == [('Тёмного рыцаря', True)]
    assert highlight_parts('Рыцарь дорог', ['ntvysq']) == [('Рыцарь дорог', False)]
    w.close()
    app.processEvents()


def test_title_page_shows_facts_credits_and_cast_like_the_website():
    detail = {**HOUSE, 'status': 'Ended', 'release_date': '2004-11-16'}
    api = DetailApi(view=tv_view(), detail=detail)
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 1408, 'title': 'Доктор Хаус', 'original_title': 'House', 'year': 2004,
                     'poster': None})
    assert ('detail', 'tv', 1408) in api.calls and errors == []
    assert page.meta_label.text() == '2004–2012, США' and page.title_label.plain == 'Доктор Хаус'
    assert page.title_label.toolTip() == 'House'  # The original title on hover.
    # 0.2.0: as on the website, the original title and the tagline under the Russian heading.
    assert page.tagline_label.plain == 'House • «Уже лучше?»' and not page.tagline_label.isHidden()
    assert (page.rating_value.text(), page.rating_source.text(), page.status_badge.text()) == ('8.6', 'TMDB', 'Завершён')
    assert page.duration_label.text() == '8 сезонов · 176 серий • Драма | Детектив | Комедия'
    assert page.about_caption.text() == 'О СЕРИАЛЕ' and page.overview_label.plain.startswith('Блестящий диагност')
    assert page.chip_items == ['Релиз: 16.11.2004', 'Heel & Toe Films', 'Shore Z Productions', 'Bad Hat Harry']
    assert page.directors_caption.text() == 'СОЗДАТЕЛЬ' and not page.directors_section.isHidden()
    assert [(c.name.text(), c.role.text(), c.photo.text()) for c in page.director_strip.cards] == [
        ('Дэвид Шор', 'Создатель', 'ДШ')]
    assert [(c.name.text(), c.role.text()) for c in page.cast_cards] == [
        ('Хью Лори', 'Грегори Хаус'), ('Лиза Эдельштейн', 'Лиза Кадди'), ('Омар Эппс', '')]
    assert page.cast_cards[2].role.isHidden() and not page.cast_section.isHidden() and not page.about.isHidden()
    assert page.cast_caption.text() == 'В РОЛЯХ' and page.cast_cards[0].toolTip() == 'Хью Лори — Грегори Хаус'
    page.retranslate('en')
    assert page.meta_label.text() == '2004–2012, USA' and page.status_badge.text() == 'Ended'
    assert page.about_caption.text() == 'ABOUT THE SERIES' and page.cast_caption.text() == 'CAST'
    assert page.duration_label.text().startswith('8 seasons · 176 episodes • ')
    assert page.chip_items[0] == 'Release: 2004-11-16' and page.directors_caption.text() == 'CREATOR'
    assert page.director_strip.cards[0].role.text() == 'Creator'
    # Without the extras the page still offers the releases and the watch button.
    plain = DetailApi(view=movie_view(), detail_error=ApiError(503))
    page, notes, errors = page_for(plain)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    assert ('detail', 'movie', 155) in plain.calls and errors == []
    assert page.meta_label.text() == '2008' and page.tagline_label.isHidden() and page.badges.isHidden()
    assert page.about.isHidden() and page.cast_section.isHidden() and page.directors_section.isHidden()
    assert page.duration_label.isHidden() and page.action_button.isEnabled()


def test_movie_page_shows_budget_release_and_director_cards():
    detail = {'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'original_title': 'The Dark Knight',
              'year': 2008, 'runtime': 152, 'rating': 8.5, 'status': 'Released', 'release_date': '2008-07-16',
              'budget': 185_000_000, 'tagline': '«Добро пожаловать в мир Хаоса!»',
              'genres': [{'id': 18, 'name': 'драма'}, {'id': 28, 'name': 'боевик'}],
              'directors': ['Кристофер Нолан'], 'studios': ['Warner Bros. Pictures', 'Legendary Pictures',
                                                            'Syncopy', 'DC Comics'],
              'countries': ['США', 'Великобритания', 'Канада'], 'country_codes': ['US', 'GB', 'CA'],
              'cast': [{'name': 'Кристиан Бейл', 'character': 'Брюс Уэйн', 'photo': None}]}
    page, notes, errors = page_for(DetailApi(view=movie_view(), detail=detail))
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    assert errors == [] and page.meta_label.text() == '2008, США, ВЕЛИКОБРИТАНИЯ'
    assert page.tagline_label.plain == 'The Dark Knight • «Добро пожаловать в мир Хаоса!»'  # No doubled quotes.
    assert page.status_badge.isHidden() and not page.badges.isHidden()  # «Released» says nothing new.
    assert page.duration_label.text() == '02:32 • Драма | Боевик' and page.about_caption.text() == 'О ФИЛЬМЕ'
    assert page.chip_items == ['Релиз: 16.07.2008', 'Warner Bros. Pictures', 'Legendary Pictures', 'Syncopy',
                               'Бюджет: $185M']
    assert page.directors_caption.text() == 'РЕЖИССЁР'
    assert [(c.name.text(), c.role.text(), c.photo.text()) for c in page.director_strip.cards] == [
        ('Кристофер Нолан', 'Режиссёр', 'КН')]
    # The server's director cards (with photos) win over the plain names.
    page2, _, _ = page_for(DetailApi(view=movie_view(), detail={
        **detail, 'director_list': [{'name': 'Лана Вачовски', 'photo': None}, {'name': 'Лилли Вачовски', 'photo': None}]}))
    page2.open_title({'kind': 'movie', 'tmdb_id': 603, 'title': 'Матрица', 'year': 1999, 'poster': None})
    assert page2.directors_caption.text() == 'РЕЖИССЁРЫ'
    assert [c.name.text() for c in page2.director_strip.cards] == ['Лана Вачовски', 'Лилли Вачовски']
    page.close()
    page2.close()


def test_title_helpers_format_status_length_money_and_dates():
    from kinosota_player.torrents import clock_text, date_text, money_text, status_text
    assert status_text(('playable', 100, 1234, None)) == 'Готово: старт 1\u00a0234 мс'
    assert status_text(('playable', 100, 1234, None), 'en') == 'Ready: start 1,234 ms'
    assert status_text(('playable', 100, None, None)) == 'Готово' and status_text(None) == ''
    assert status_text(('queued', 10, None, None)) == ''  # The progress bar tells it instead.
    assert status_text(('unavailable', 0, None, 'Раздача не отвечает')) == 'Раздача не отвечает'
    assert clock_text(92) == '01:32' and clock_text(152) == '02:32' and clock_text(0) == '' and clock_text(None) == ''
    assert money_text(120_000_000) == '$120M' and money_text(5_500_000) == '$5.5M'
    assert money_text(1_200_000_000) == '$1.2B' and money_text(950_000) == '$950K'
    assert money_text(0) == '' and money_text(None) == '' and money_text(True) == ''
    assert date_text('2005-09-19') == '19.09.2005' and date_text('2005-09-19', 'en') == '2005-09-19'
    assert date_text('19/09/2005') == '' and date_text(None) == '' and date_text('2005-13-40') == ''


def test_server_rank_preselects_the_release_and_the_voice_stays_in_the_player():
    view = movie_view()
    view['sources'][0].update(rank=2, voices=['Дубляж', 'LostFilm'])
    view['sources'][1].update(state='ready', progress=100, start_ms=800, seeders=5, rank=1,
                              voices=['Дубляж', 'Кубик в Кубе'])
    view['sources'][2].update(voices=['Гоблин'])  # A failed release is not offered.
    view['selected_source_id'] = B
    view['voices'] = [{'value': 'Дубляж'}, {'value': 'TVShows'}]
    assert best_source(view['sources'])['source_id'] == B  # The server rank beats seeders and size.
    api = FakeApi(view=view)
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    assert page.selected()['source_id'] == B and errors == []
    assert page.quality_buttons['1080p'].isChecked() and page.quality_buttons['1080p'].text() == '1080p BDRip'
    assert page.selected_label.text() == '✓ Выбрано: 1080p BDRip · ▲ 5 сидов · 8,0 ГБ'
    assert page.status_label.text() == 'Готово: старт 800 мс'
    assert not hasattr(page, 'pick_voice')  # 0.1.9: the voice-over is switched in mpv, not on the title page.
    page.pick_quality('2160p')
    assert page.selected()['source_id'] == A and not any(call[0] == 'prepare' for call in api.calls)
    page.close()


def test_library_list_has_no_found_counter():
    api = FakeApi()
    page, notes, errors = page_for(api)
    page.show_library()
    assert ('library', 1) in api.calls and page.grid.count() == 1 and errors == []
    assert notes[-1] == '' and not any('Найдено' in note for note in notes)


def test_title_backdrop_is_painted_behind_the_header_only_on_the_title_page():
    app = QApplication.instance() or QApplication([])
    art = 'https://image.tmdb.org/t/p/w1280/backdrop.jpg'
    api, engine = DetailApi(view=tv_view(), detail={**HOUSE, 'backdrop': art}), FakeEngine()
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    page = w.torrents
    pixmap = QPixmap(64, 36)
    pixmap.fill(Qt.GlobalColor.darkCyan)
    page.backdrop_art.cache[page.backdrop_art.url(art)] = pixmap  # As if already downloaded: no network in tests.
    page.return_to = lambda: w.show_section('home', reload=False)
    w.pages.setCurrentIndex(2)
    page.open_title({'kind': 'tv', 'tmdb_id': 1408, 'title': 'Доктор Хаус', 'year': 2004, 'poster': None})
    assert page.backdrop_url == art and w.backdrop.art.cacheKey() == pixmap.cacheKey()
    assert not w.backdrop.grab().isNull()  # The hero mode paints without errors.
    page.show_list()
    assert w.pages.currentIndex() == 1 and w.backdrop.art.isNull()
    w.close()
    app.processEvents()


def test_country_names_follow_the_interface_language():
    from kinosota_player.torrents import country_names
    meta = {'countries': ['США', 'Южная Корея', 'СССР', 'Атлантида'], 'country_codes': ['US', 'KR', 'SU', '']}
    assert country_names(meta, 'ru', 4) == ['США', 'Южная Корея', 'СССР', 'Атлантида']
    assert country_names(meta, 'en', 4) == ['USA', 'South Korea', 'USSR', 'Атлантида']
    assert country_names(meta, 'en', 1) == ['USA']
    # An API without codes, or with codes that do not line up, keeps the Russian names.
    assert country_names({'countries': ['США']}, 'en', 4) == ['США']
    assert country_names({'countries': ['США', 'Канада'], 'country_codes': ['US']}, 'en', 4) == ['США', 'Канада']
    assert country_names({'countries': None, 'country_codes': 'US'}, 'en', 4) == []


def test_audio_tracks_group_the_release_audio_for_the_dialog():
    from kinosota_player.torrents import audio_tracks, track_count_text
    # 0.2.0: the voice-overs the release title names go under Russian, one entry for each other language.
    release = {'languages': ['ru', 'uk', 'en'], 'voices': ['Дубляж', 'LostFilm', ' дубляж ', 7]}
    assert [(t['language'], t['label'], t['index']) for t in audio_tracks(release)] == [
        ('ru', 'Дубляж', None), ('ru', 'LostFilm', None), ('uk', 'Украинская озвучка', None),
        ('en', 'Английская дорожка', None)]
    assert audio_tracks(release)[0]['id'] == 'ru:Дубляж'
    assert [t['label'] for t in audio_tracks({'languages': ['ru', 'en']})] == ['Русская озвучка', 'Английская дорожка']
    assert [t['label'] for t in audio_tracks({'languages': ['en'], 'voices': ['Дубляж']})] == ['Английская дорожка']
    assert [t['label'] for t in audio_tracks({'voices': ['MVO']})] == ['MVO']
    assert audio_tracks(None) == [] and audio_tracks({'languages': []}) == []
    # Container tracks from the server win: grouped RU, UA, EN, with the numbering mpv --aid needs.
    container = {'languages': ['ru', 'en'], 'voices': ['Дубляж'],
                 'audio_tracks': [{'language': 'eng', 'title': 'eng ac3', 'index': 3},
                                  {'language': 'rus', 'title': 'DUB BD', 'index': 1},
                                  {'language': 'ru', 'label': 'MVO Позитив-мультимедиа', 'index': 2},
                                  {'language': 'de', 'title': 'Deutsch', 'index': 4},
                                  {'language': 'ukr', 'title': 'Укр', 'index': 'x'}]}
    assert [(t['language'], t['label'], t['index']) for t in audio_tracks(container)] == [
        ('ru', 'DUB BD', 1), ('ru', 'MVO Позитив-мультимедиа', 2), ('uk', 'Укр', None), ('en', 'Английская дорожка', 3)]
    raw_tech = {
        'languages': ['ru', 'en'],
        'audio_tracks': [
            {'language': 'rus', 'title': 'LostFilm / AC3 5.1 / 448kbps / 48kHz', 'index': 1},
            {'language': 'eng', 'title': 'Dolby Atmos / DDP7.1 / 1280kbps / 48kHz (Core: DDP5.1 / 640kbps / 48kHz) ~ The.PunisheR', 'index': 2},
        ],
    }
    assert [t['label'] for t in audio_tracks(raw_tech)] == ['LostFilm', 'Английская дорожка']
    assert [track_count_text(n) for n in (1, 2, 5, 11, 21, 22)] == [
        '1 дорожка', '2 дорожки', '5 дорожек', '11 дорожек', '21 дорожка', '22 дорожки']
    assert track_count_text(1, 'en') == '1 track' and track_count_text(4, 'en') == '4 tracks'
    # mpv gets the language order always and the container track only when its number is known.
    assert audio_args('ru', 2) == ['--alang=rus,ru', '--aid=2'] and audio_args('en', 3) == ['--alang=eng,en', '--aid=3']
    assert audio_args('ru', None) == audio_args('ru', 0) == audio_args('ru', True) == audio_args('ru', '2') == [
        '--alang=rus,ru']


def test_title_heading_is_russian_with_the_original_title_under_it():
    detail = {'kind': 'movie', 'tmdb_id': 218, 'title': 'Терминатор', 'original_title': 'The Terminator',
              'year': 1984, 'tagline': 'Твоё будущее в его руках'}
    page, notes, errors = page_for(DetailApi(view=movie_view(), detail=detail))
    # 0.2.0: a catalogue row may know only the original name; the details bring the Russian heading.
    page.open_title({'kind': 'movie', 'tmdb_id': 218, 'title': 'The Terminator', 'year': 1984, 'poster': None})
    assert errors == [] and page.title_label.plain == 'Терминатор'
    assert page.tagline_label.plain == 'The Terminator • «Твоё будущее в его руках»'
    assert page.title_label.toolTip() == 'The Terminator' and page.choice()['title'] == 'Терминатор'
    page.close()


def test_audio_button_replaces_the_voice_pills_and_opens_the_track_dialog():
    from PySide6.QtWidgets import QPushButton
    from kinosota_player.torrents import AUDIO_TIP, AudioTrackDialog
    view = movie_view()
    view['sources'][0].update(voices=['Дубляж', 'MVO Позитив-мультимедиа'])
    api = FakeApi(view=view)
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    assert page.selected()['source_id'] == A and errors == []
    # 0.2.0: no row of voice-over pills; one «Аудио» button right after the RU / UA / EN choices.
    assert not page.findChildren(QPushButton, 'voice')
    assert [page.language_row.indexOf(button) for button in page.language_buttons.values()] == [0, 1, 2]
    assert page.language_row.indexOf(page.audio_button) == 3 and page.audio_button.isVisibleTo(page)
    assert page.audio_button.text() == 'Аудио' and page.audio_button.toolTip() == 'Выбор аудиодорожки'
    page.audio_button.click()
    dialog = page.audio_dialog
    assert isinstance(dialog, AudioTrackDialog) and dialog.isVisible() and dialog.isModal()
    assert dialog.title_label.text() == 'Выбор аудиодорожки' and dialog.meta_label.text() == '2160p WEB-DL · 3 дорожки'
    assert [label.text() for label in dialog.group_labels.values()] == ['РУССКИЙ', 'АНГЛИЙСКИЙ']
    assert [button.text() for button in dialog.track_buttons.values()] == [
        'Дубляж', 'MVO Позитив-мультимедиа', 'Английская дорожка']
    assert all(button.maximumWidth() <= dialog.width() for button in dialog.track_buttons.values())
    assert dialog.track_buttons['ru:Дубляж'].isChecked()  # The start track: the first of the audio language.
    # The quick switch in the player (💬) is explained right in the dialog.
    assert dialog.tip_text.text() == AUDIO_TIP and AUDIO_TIP.startswith('Быстро переключить звуковую дорожку')
    assert '💬' in AUDIO_TIP and not dialog.tip_icon.pixmap().isNull() and not dialog.tip.isHidden()
    assert (dialog.cancel_button.text(), dialog.choose_button.text()) == ('Отмена', 'Выбрать')
    dialog.track_buttons['ru:MVO Позитив-мультимедиа'].click()
    dialog.choose_button.click()
    assert page.audio_dialog is None and not dialog.isVisible()
    assert page.audio_track['id'] == 'ru:MVO Позитив-мультимедиа'
    assert page.audio_button.text() == 'Аудио' and 'MVO Позитив-мультимедиа' in page.audio_button.toolTip()
    assert page.choice()['audio_lang'] == 'ru' and 'audio_track' not in page.choice()  # No container numbering.
    assert not any(call[0] == 'prepare' for call in api.calls)  # mpv switches tracks: nothing is prepared again.
    page.audio_button.click()
    dialog = page.audio_dialog
    assert dialog.track_buttons['ru:MVO Позитив-мультимедиа'].isChecked()  # The dialog opens on the pick.
    dialog.track_buttons['en:Английская дорожка'].click()
    dialog.confirm()
    assert page.choice()['audio_lang'] == 'en' and page.language_buttons['en'].isChecked()
    assert page.audio_button.text() == 'Аудио' and 'Английская дорожка' in page.audio_button.toolTip()
    page.pick_language('ru')  # A language click starts with that language's first track again.
    assert page.audio_track is None and page.audio_button.text() == 'Аудио' and page.audio_button.toolTip() == 'Выбор аудиодорожки'
    page.audio_button.click()
    page.audio_dialog.cancel_button.click()
    assert page.audio_dialog is None and page.audio_track is None
    page.retranslate('en')
    assert page.audio_button.text() == 'Audio' and page.audio_button.toolTip() == 'Choose an audio track'
    page.close()


def test_container_track_pick_starts_mpv_on_that_track():
    app = QApplication.instance() or QApplication([])
    view = movie_view()
    view['sources'][0]['audio_tracks'] = [{'language': 'rus', 'title': 'DUB BD', 'index': 1},
                                          {'language': 'rus', 'title': 'MVO DDV', 'index': 2},
                                          {'language': 'eng', 'title': 'eng ac3', 'index': 3}]
    api, engine = FakeApi(view=view), FakeEngine()
    w = window_for(api, engine)
    w.signed_in({'username': 'viewer'})
    page = w.torrents
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    assert page.audio_button.text() == 'Аудио' and 'audio_track' not in page.choice()
    page.apply_audio_track(page.offered_tracks()[1])  # «Выбрать» in AudioTrackDialog.
    assert page.audio_button.text() == 'Аудио' and 'MVO DDV' in page.audio_button.toolTip() and page.choice()['audio_track'] == 2
    page.act()
    assert ('ticket', 'movie', 155, A, None, None) in api.calls
    assert engine.started == [('https://torrent-01.scenrix.com/stream/opaque-ticket',
                               ['--alang=rus,ru', '--aid=2', '--force-media-title=Тёмный рыцарь', *w.splash.mpv_args()])]
    w.close()
    app.processEvents()


def test_card_of_choices_ends_on_the_poster_line_in_both_layouts():
    app = QApplication.instance() or QApplication([])
    page, notes, errors = page_for(FakeApi(view=movie_view()))
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008, 'poster': None})
    # Watch, the chosen release, quality, language and «Аудио» share one card at the foot of the info column.
    assert page.controls.parentWidget() is page.info_body and page.pickers.parentWidget() is page.controls
    assert page.poster_size == (180, 270) and page.info_body.minimumHeight() == 270  # 900 px: the narrow layout.
    page.resize(1240, 840)
    app.processEvents()
    assert page.poster_size == (340, 510) and page.info_body.minimumHeight() == 510
    page.resize(800, 700)
    app.processEvents()
    assert page.poster_size == (180, 270) and page.info_body.minimumHeight() == 270
    page.close()


def test_quiet_page_after_ready_follows_the_server_activity():
    """0.4.5: «Готово» stops the 4-second poll even while later seasons load behind it."""
    ready = tv_view()
    ready.update(activity='idle', background=False)
    assert poll_delay(ready) is None
    loading = copy.deepcopy(ready)
    loading['sources'].append(source(C, '1080p', ['ru'], state='loading', seeders=60, episodes=[(3, 1)]))
    loading['background'] = True
    assert in_flight(loading)                         # the 0.4.4 rule would poll every 4 s
    assert poll_delay(loading, loading['sources'][0]) == BACKGROUND_POLL_MS
    # A release the viewer picked themselves keeps the live poll while it loads.
    assert poll_delay(loading, loading['sources'][2]) == POLL_MS
    assert poll_delay(dict(ready, activity='preparing')) == POLL_MS
    rebuilding = dict(ready, activity='rebuilding', rebuilding=True)
    assert poll_delay(rebuilding) == POLL_MS
    legacy = copy.deepcopy(loading)
    legacy.pop('activity'), legacy.pop('background')
    assert poll_delay(legacy) == POLL_MS              # an older server keeps the 0.4.4 rule


def test_an_unchanged_answer_does_not_re_render_the_page(monkeypatch):
    view = tv_view()
    view['sources'].append(source(C, '1080p', ['ru'], state='loading', seeders=60, episodes=[(3, 1)]))
    view.update(activity='idle', background=True)
    api = FakeApi()
    api.views = [view]
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 1399, 'title': 'Игра престолов'})
    assert page.poll.isActive() and page.poll.interval() == BACKGROUND_POLL_MS
    renders = []
    monkeypatch.setattr(page, 'render', lambda: renders.append(1))
    api.views = [copy.deepcopy(view)]
    page.refresh()
    assert renders == [] and page.poll.interval() == BACKGROUND_POLL_MS
    changed = copy.deepcopy(view)
    changed['sources'][2].update(state='ready', progress=100)
    changed['background'] = False
    api.views = [changed]
    page.refresh()
    assert renders == [1] and not page.poll.isActive()
    page.close()
