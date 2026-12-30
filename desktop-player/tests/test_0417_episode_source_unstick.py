"""0.4.17: Desktop Player episode source unsticking (torrents.py follow_episode + version 0.4.17)."""
import os
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
from pathlib import Path
from kinosota_player import __version__
from test_torrents import FakeApi, page_for

ROOT = Path(__file__).resolve().parents[1] / 'kinosota_player'
INIT = (ROOT / '__init__.py').read_text(encoding='utf-8')

S1 = '32718d0c-8194-4e93-a1af-ec5016b66eef'
S2_18 = '5b7af491-8480-4ff2-93a2-ffe138a5276b'
S2_19 = '68e6d437-4edd-416e-9629-29fa64ed5a2c'
S2_4K = '3b136c2c-b72d-47ce-8480-c30c6134242f'
KEROB = '7dd53210-f812-4d2d-b2d8-df9a68232b1d'


def _eps(season, count):
    return [{'season': season, 'episode': i} for i in range(1, count + 1)]


def dexter_view(with_webdl_9=True, extra_sources=()):
    sources = [
        {'source_id': S1, 'rank': 0, 'default': True, 'state': 'ready', 'quality': '1080p', 'source_type': 'WEB-DL',
         'languages': ['ru', 'uk', 'en'], 'seeders': 21, 'size_bytes': 49 * 1024**3, 'episodes': _eps(1, 10),
         'title': 'Dexter S1 1080p WEB-DL',
         'audio_tracks': [{'index': 1, 'language': 'ru', 'title': 'MVO [HDrezka Studio]'}]},
        {'source_id': S2_18, 'rank': 1, 'default': False, 'state': 'ready', 'quality': '1080p', 'source_type': 'WEB-DL',
         'languages': ['ru', 'en'], 'seeders': 115, 'size_bytes': 32 * 1024**3, 'episodes': _eps(2, 8),
         'title': 'Dexter S2E01-08 1080p WEB-DL',
         'audio_tracks': [{'index': 1, 'language': 'ru', 'title': 'HDRezka Studio'},
                          {'index': 2, 'language': 'ru', 'title': 'HDRezka Studio 18'}]},
    ]
    if with_webdl_9:
        sources.append(
            {'source_id': S2_19, 'rank': 2, 'default': False, 'state': 'ready', 'quality': '1080p', 'source_type': 'WEB-DL',
             'languages': ['ru', 'en'], 'seeders': 69, 'size_bytes': 36 * 1024**3, 'episodes': _eps(2, 9),
             'title': 'Dexter S2E01-09 1080p WEB-DL',
             'audio_tracks': [{'index': 1, 'language': 'ru', 'title': 'HDRezka Studio'},
                              {'index': 2, 'language': 'ru', 'title': 'HDRezka Studio 18'}]}
        )
    sources.extend([
        {'source_id': S2_4K, 'rank': 3, 'default': False, 'state': 'ready', 'quality': '2160p', 'source_type': 'WEB-DL',
         'languages': ['ru', 'en'], 'seeders': 23, 'size_bytes': 66 * 1024**3, 'episodes': _eps(2, 9),
         'title': 'Dexter S2E01-09 2160p WEB-DL',
         'audio_tracks': [{'index': 1, 'language': 'ru', 'title': 'Novamedia'},
                          {'index': 2, 'language': 'ru', 'title': 'HDrezka 18'}]},
        {'source_id': KEROB, 'rank': 4, 'default': False, 'state': 'ready', 'quality': '1080p', 'source_type': 'WEBRip',
         'languages': ['ru'], 'seeders': 34, 'size_bytes': 21 * 1024**3, 'episodes': _eps(2, 10),
         'title': 'Dexter S2 1080p WEBRip Kerob',
         'audio_tracks': [{'index': 1, 'language': 'und', 'title': 'Аудио 1'}]},
    ])
    sources.extend(extra_sources)
    return {
        'allowed': True, 'in_library': True, 'discovering': False, 'rebuilding': False,
        'selected_source_id': S1,
        'status': {'status': 'playable', 'progress': 100, 'start_ms': 1500, 'playable': True},
        'sources': sources,
        'episodes': _eps(1, 10) + _eps(2, 10),
    }


def _idx(combo, data):
    for i in range(combo.count()):
        if combo.itemData(i) == data:
            return i
    raise AssertionError(f'{data!r} not in combo')


def test_version_is_0417():
    assert '__version__ = "0.4.17"' in INIT and __version__ == '0.4.17'


def test_episode_switch_unsticks_from_kerob_fallback_back_to_webdl():
    api = FakeApi(view=dexter_view(with_webdl_9=True))
    page, _, _ = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 259909, 'title': 'Декстер: Воскрешение'})
    assert page.selected()['source_id'] == S1 and (page.season, page.episode) == (1, 1)

    page.pick_season(_idx(page.season_combo, 2))
    assert (page.season, page.episode) == (2, 1) and page.selected()['source_id'] == S2_18

    # Peek at episode 10 -> forced fallback to Kerob WEBRip.
    page.pick_episode(_idx(page.episode_combo, 10))
    assert (page.season, page.episode) == (2, 10) and page.selected()['source_id'] == KEROB

    # Switch back to episode 9 -> must unstick to 1080p WEB-DL (rank 2), never stay on Kerob.
    page.pick_episode(_idx(page.episode_combo, 9))
    assert (page.season, page.episode) == (2, 9) and page.selected()['source_id'] == S2_19
    assert page.choice()['source_id'] == S2_19 and page.choice()['episode'] == 9

    # Switch to episode 1 -> returns to rank-1 S02E01-08 WEB-DL.
    page.pick_episode(_idx(page.episode_combo, 1))
    assert (page.season, page.episode) == (2, 1) and page.selected()['source_id'] == S2_18
    page.close()


def test_explicit_2160p_quality_is_restored_after_episode_10_fallback():
    api = FakeApi(view=dexter_view(with_webdl_9=True))
    page, _, _ = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 259909, 'title': 'Декстер: Воскрешение'})
    page.pick_season(_idx(page.season_combo, 2))
    page.pick_quality('2160p')
    assert page.selected()['source_id'] == S2_4K

    page.pick_episode(_idx(page.episode_combo, 10))
    assert page.selected()['source_id'] == KEROB

    page.pick_episode(_idx(page.episode_combo, 9))
    assert page.selected()['source_id'] == S2_4K
    page.close()


def test_explicit_audio_track_pick_is_preserved_within_release_and_unsticks_after_e10():
    api = FakeApi(view=dexter_view(with_webdl_9=True))
    page, _, _ = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 259909, 'title': 'Декстер: Воскрешение'})
    page.pick_season(_idx(page.season_combo, 2))
    page.pick_episode(_idx(page.episode_combo, 9))
    assert page.selected()['source_id'] == S2_19

    tracks = page.offered_tracks()
    pick = next(t for t in tracks if t['label'] == 'HDRezka Studio 18')
    page.apply_audio_track(pick)
    assert page.picked_audio_track()['label'] == 'HDRezka Studio 18'

    # Switching to E8 stays on S2_19 because the viewer explicitly picked a track on it.
    page.pick_episode(_idx(page.episode_combo, 8))
    assert page.selected()['source_id'] == S2_19

    # Switching to E10 forces fallback to Kerob (track gone) -> returning to E9 unsticks back to S2_19.
    page.pick_episode(_idx(page.episode_combo, 10))
    assert page.selected()['source_id'] == KEROB and page.audio_track is None
    page.pick_episode(_idx(page.episode_combo, 9))
    assert page.selected()['source_id'] == S2_19
    page.close()


def test_refresh_auto_upgrades_open_card_from_kerob_to_newly_ready_webdl_without_hijacking_loading():
    api = FakeApi(view=dexter_view(with_webdl_9=False))
    page, _, _ = page_for(api)
    page.open_title({'kind': 'tv', 'tmdb_id': 259909, 'title': 'Декстер: Воскрешение'})
    page.pick_season(_idx(page.season_combo, 2))
    page.pick_episode(_idx(page.episode_combo, 9))
    assert page.selected()['source_id'] == KEROB

    # Backend finishes preparing S2_19 WEB-DL; card refreshes -> auto-upgrades to S2_19.
    api.views = [dexter_view(with_webdl_9=True)]
    page.refresh()
    assert page.selected()['source_id'] == S2_19

    # If the viewer explicitly asks to prepare a loading 720p release, refresh must NOT hijack it.
    loading_720 = {'source_id': 'cand-720', 'rank': 6, 'default': False, 'state': 'loading',
                   'quality': '720p', 'source_type': 'WEB-DL', 'languages': ['ru'],
                   'seeders': 10, 'size_bytes': 15 * 1024**3, 'episodes': [], 'title': 'Dexter 720p'}
    api.views = [dexter_view(with_webdl_9=True, extra_sources=[loading_720])]
    page.refresh()
    page.pick_quality('720p')
    assert page.selected()['source_id'] == 'cand-720'
    api.views = [{**dexter_view(with_webdl_9=True, extra_sources=[loading_720]), 'discovering': True}]
    page.refresh()
    assert page.selected()['source_id'] == 'cand-720'
    page.close()
