"""Player 0.4.6 (TZ 052): Orsay /tv/lite asks the Telegram catalogue for Full-HD-playable titles only.

Old Full-HD TVs fail with RENDER_ERROR 6:4 on frames above 1920x1080. The TV reaches the API with the PC
player's User-Agent, so every Telegram-catalogue list carries the explicit ceiling (tv-lite.js sends it,
tv_bridge.py enforces it); the server then hides titles without a <= 1920x1080 Telegram source.
Torrent lists are untouched.
"""
import re

from kinosota_player import __version__
from kinosota_player.tv_bridge import ASSETS, TV_CATALOG_GET_RE, TV_MAX_HEIGHT, TV_MAX_WIDTH, _frame_capped_query

JS = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')


def _api_method(name):
    """Source of one ``api.<name>`` method (single-line or multi-line)."""
    lines = JS.splitlines()
    start = next(i for i, line in enumerate(lines) if re.match(r'\s+' + name + r': function \(', line))
    if lines[start].rstrip().endswith(('},', '}')):
        return lines[start]
    end = next(i for i in range(start + 1, len(lines)) if re.match(r'\s+\},?$', lines[i]))
    return '\n'.join(lines[start:end + 1])


def test_version_is_046_and_the_ceiling_is_full_hd():
    assert __version__ == '0.4.17'
    assert (TV_MAX_WIDTH, TV_MAX_HEIGHT) == (1920, 1080)
    assert "var LITE_FRAME_QUERY = 'max_width=' + LITE_MAX_WIDTH + '&max_height=' + LITE_MAX_HEIGHT;" in JS
    assert 'var LITE_MAX_WIDTH = 1920;' in JS and 'var LITE_MAX_HEIGHT = 1080;' in JS


def test_every_telegram_catalogue_list_sends_the_ceiling():
    for name in ('home', 'movies', 'series', 'genreContent', 'search', 'seriesDetail'):
        body = _api_method(name)
        assert 'LITE_FRAME_QUERY' in body and '/torrents' not in body, name
    library = _api_method('library')
    assert "source === 'catalog' ? '&source=catalog&' + LITE_FRAME_QUERY : ''" in library


def test_torrent_requests_never_send_the_ceiling():
    # 0.4.15: the one exception is GET /torrents/sources (Backend 0.6.7): the ceiling only picks the default
    # release (selected_source_id) Watch starts on a Full-HD TV, every release stays listed. Torrent lists never get it.
    sources = 0
    for line in JS.splitlines():
        if "request('GET', '/torrents" in line or "request('POST', '/torrents" in line:
            if "torrentSources: function (kind, id) { return request('GET', '/torrents/sources/'" in line:
                sources += 1
                assert line.rstrip().endswith("+ '?' + LITE_FRAME_QUERY); },"), line
                continue
            assert 'LITE_FRAME_QUERY' not in line, line
    assert sources == 1


def test_bridge_lists_match_the_javascript_lists():
    for path in ('movies', 'movies/home', 'genres/uzhasy', 'search', 'series', 'series/home', 'series/search',
                 'series/0f9c', 'account/library'):
        assert TV_CATALOG_GET_RE.fullmatch(path), path
    for path in ('torrents/catalog', 'torrents/home', 'genres', 'movies/x/audio', 'series/x/comments',
                 'account/library/membership', 'playback/start', 'auth/me'):
        assert not TV_CATALOG_GET_RE.fullmatch(path), path
    assert _frame_capped_query('page=2&max_width=7680&max_height=4320') == 'page=2&max_width=1920&max_height=1080'
    assert _frame_capped_query('max_width=1280&max_height=720') == 'max_width=1280&max_height=720'
    assert _frame_capped_query('') == 'max_width=1920&max_height=1080'
