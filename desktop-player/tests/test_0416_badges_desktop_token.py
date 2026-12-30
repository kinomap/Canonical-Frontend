"""0.4.16 (tv-lite-desktop-badges-token-0416): unified honest short poster quality badges (4K / FHD / HD / SD)
across tv-lite (Telegram + Torrents) and the Desktop Qt PosterGrid (grid + list mode), plus the expired
stream-token & broken-duration safeguard in tv-lite StreamRecovery and tv_bridge upstream 401/403 reporting.
"""
import json
import os
import re
import shutil
import socket
import subprocess
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from PySide6.QtCore import QSize, Qt
from PySide6.QtGui import QImage, QPixmap
from PySide6.QtWidgets import QApplication, QListWidgetItem

from kinosota_player import __version__, tv_bridge
from kinosota_player.catalog import QUALITY_BADGES, PosterGrid, TileDelegate, meta_text, quality_badge

ROOT = Path(__file__).resolve().parents[1]
TV = ROOT / 'kinosota_player' / 'assets' / 'tv_lite'
JS = (TV / 'tv-lite.js').read_text(encoding='utf-8')
CSS = (TV / 'tv-lite.css').read_text(encoding='utf-8')
HTML = (TV / 'index.html').read_text(encoding='utf-8')
INIT = (ROOT / 'kinosota_player' / '__init__.py').read_text(encoding='utf-8')
NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not available')


def _between(start, end):
    a = JS.index(start)
    return JS[a:JS.index(end, a)]


def _node(script):
    out = subprocess.run([NODE, '-e', script], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


# ------------------------------------------------------------------ 1. version & hygiene -----------------------
def test_version_and_cache_buster_0416():
    assert '__version__ = "0.4.16"' in INIT and __version__ == '0.4.16'
    assert 'tv-lite.js?v=47' in HTML and 'tv-lite.css?v=47' in HTML and 'mascot.png?v=47' in HTML
    assert 'bg-soti.jpg?v=47' in CSS and 'mascot.png?v=47' in CSS
    assert 'v=46' not in HTML and 'v=46' not in CSS


def test_tv_lite_new_code_is_es5_and_emoji_free():
    # Samsung Orsay WebKit 537 has no emoji font and requires strict ES5.
    assert not re.search(r'[\U0001F000-\U0001FFFF\uFE0F\u25A1]', JS + HTML + CSS)
    new_js = _between('    var STREAM_RECOVERY_MARGIN_S', '    function restartFilmAt(') + _between('    function parseIsoUtcMs(', '    function endSession(')
    for pattern in (r'\blet\s', r'\bconst\s', r'=>', r'`', r'\.includes\(', r'\.startsWith\(', r'\.endsWith\(', r'Object\.assign'):
        assert not re.search(pattern, new_js), pattern


# ------------------------------------------------------------------ 2. tv-lite unified short badges ------------
@needs_node
def test_tv_lite_unified_short_badges_and_tg_movie_max_quality_priority():
    block = _between('    var TV_TITLE_STRIP', '    function mapList(')
    script = '''
function ratingOf(v) { return v || 0; }
function tmdbSize(p) { return p || ''; }
function catalogRefOf() { return null; }
function libraryRefOf() { return null; }
function genreNamesFromIds() { return []; }
''' + block + '''
var out = {
    table: ['2160p', '4k', 'UHD', '1080p', 'fhd', '720p', 'HD', '480p', 'sd', null, '', 'camrip'].map(qualityBadgeOf),
    tgMovies: [
        { id: 1, title: 'M1', quality: 'HD', max_quality: '1080p' },
        { id: 2, title: 'M2', quality: 'HD', max_quality: '2160p' },
        { id: 3, title: 'M3', quality: 'HD', max_quality: '480p' },
        { id: 4, title: 'M4', quality: 'HD', max_quality: null },
        { id: 5, title: 'M5', quality: null, max_quality: null }
    ].map(function (m) { return movieCard(m).quality; }),
    tgSeries: [
        { id: 1, title: 'S1', quality: 'HD', max_quality: '1080p' },
        { id: 2, title: 'S2', quality: '720p', max_quality: null }
    ].map(function (s) { return seriesCard(s).quality; }),
    torrents: [
        { kind: 'movie', tmdb_id: 1, title: 'T1', max_quality: '2160p' },
        { kind: 'movie', tmdb_id: 2, title: 'T2', max_quality: '1080p' },
        { kind: 'tv',    tmdb_id: 3, title: 'T3', max_quality: '720p' },
        { kind: 'movie', tmdb_id: 4, title: 'T4', max_quality: '480p' },
        { kind: 'movie', tmdb_id: 5, title: 'T5', max_quality: null, quality: '2160p' }
    ].map(function (t) { return torrentCard(t).quality; })
};
process.stdout.write(JSON.stringify(out));
'''
    r = _node(script)
    assert r['table'] == ['4K', '4K', '4K', 'FHD', 'FHD', 'HD', 'HD', 'SD', 'SD', '', '', '']
    assert r['tgMovies'] == ['FHD', '4K', 'SD', 'HD', '']
    assert r['tgSeries'] == ['FHD', 'HD']
    assert r['torrents'] == ['4K', 'FHD', 'HD', 'SD', '']
    # Detail-screen quality picker keeps explicit resolutions (2160p / 1080p / 720p / 480p).
    assert "'2160p'" in JS and "'1080p'" in JS and "'720p'" in JS and "'480p'" in JS


# ------------------------------------------------------------------ 3. Desktop Qt PosterGrid badges ------------
def test_desktop_quality_badge_mapping_and_honesty():
    assert QUALITY_BADGES['2160p'] == '4K' and QUALITY_BADGES['1080p'] == 'FHD'
    assert QUALITY_BADGES['720p'] == 'HD' and QUALITY_BADGES['480p'] == 'SD'
    # Torrents: strictly max_quality, never guesses or reads unrelated quality field.
    assert quality_badge({'_source': 'tmdb', 'max_quality': '2160p'}) == '4K'
    assert quality_badge({'_source': 'tmdb', 'max_quality': '1080p'}) == 'FHD'
    assert quality_badge({'_source': 'tmdb', 'max_quality': '720p'}) == 'HD'
    assert quality_badge({'_source': 'tmdb', 'max_quality': '480p'}) == 'SD'
    assert quality_badge({'_source': 'tmdb', 'max_quality': None, 'quality': '1080p'}) == ''
    assert quality_badge({'_source': 'tmdb'}) == ''
    # Telegram movies & series: measured max_quality wins over legacy 'HD'.
    assert quality_badge({'_source': 'site', 'quality': 'HD', 'max_quality': '1080p'}) == 'FHD'
    assert quality_badge({'_source': 'site', 'quality': 'HD', 'max_quality': '480p'}) == 'SD'
    assert quality_badge({'_source': 'site', 'quality': 'HD', 'max_quality': None}) == 'HD'
    assert quality_badge({'_source': 'site', '_series': True, 'max_quality': '2160p'}) == '4K'
    assert quality_badge({'_source': 'site', 'max_quality': '  1080P '}) == 'FHD'
    assert quality_badge({'_source': 'site', 'max_quality': 'unknown'}) == ''
    assert quality_badge(None) == ''
    # meta_text reflects honest measured quality (and keeps backward-compat when only legacy quality is present).
    assert meta_text({'year': 2025, 'quality': 'HD', 'max_quality': '1080p', '_source': 'site'}) == '2025 · FHD'
    assert meta_text({'year': 2026, 'quality': 'SD', '_source': 'site'}, 'en') == '2026 · SD'


def _region_bytes(img: QImage, x: int, y: int, w: int, h: int) -> bytes:
    sub = img.copy(x, y, w, h).convertToFormat(QImage.Format.Format_RGBA8888)
    ptr = sub.constBits()
    return bytes(ptr[:sub.sizeInBytes()])


def test_desktop_poster_grid_renders_quality_badge_in_grid_and_list_modes():
    app = QApplication.instance() or QApplication([])
    assert app is not None

    def render_card(movie, list_mode=False, width=1000, height=620):
        grid = PosterGrid('https://watch.scenrix.com')
        grid.resize(width, height)
        if list_mode:
            grid.set_list_mode(True)
        item = QListWidgetItem(movie['title'])
        item.setData(Qt.ItemDataRole.UserRole, movie)
        grid.addItem(item)
        grid.show()
        app.processEvents()
        pm = grid.viewport().grab()
        rect = grid.visualItemRect(item)
        grid.close()
        return pm.toImage(), rect

    base_movie = {'id': 1, 'title': 'Солнцестояние', 'year': 2019, 'rating': 7.6, 'tmdb_id': 530385,
                  'kind': 'movie', '_source': 'tmdb', '_saved': False}
    img_none, rect_none = render_card({**base_movie, 'max_quality': None})
    for raw in ('2160p', '1080p', '720p', '480p'):
        img_q, rect_q = render_card({**base_movie, 'max_quality': raw})
        # Bottom-left inside the poster artwork differs when a pill is drawn vs absent.
        poster_w = rect_q.width() - 18
        poster_h = round(poster_w * 1.5)
        bx = rect_q.left() + 9 + 6
        by = rect_q.top() + 8 + poster_h - 32
        assert _region_bytes(img_q, bx, by, 50, 26) != _region_bytes(img_none, bx, by, 50, 26), raw

    # Narrow tile mode (< 120 px) paints cleanly without exceptions.
    img_small, _ = render_card({**base_movie, 'max_quality': '1080p'}, width=240, height=340)
    assert not img_small.isNull()

    # List mode paints quality pill next to rating on the right side.
    img_list_none, r_ln = render_card({**base_movie, 'max_quality': None}, list_mode=True)
    img_list_fhd, r_lf = render_card({**base_movie, 'max_quality': '1080p'}, list_mode=True)
    rx = max(0, r_lf.right() - 130)
    ry = r_lf.top() + 10
    assert _region_bytes(img_list_fhd, rx, ry, 75, r_lf.height() - 20) != _region_bytes(
        img_list_none, rx, ry, 75, r_ln.height() - 20
    )


# ------------------------------------------------------------------ 4. tv-lite expired token & duration guard --
@needs_node
def test_tv_lite_parse_iso_utc_and_resolve_stream_expires_at():
    parsers_and_resolver = _between('    function parseIsoUtcMs(', '    function endSession(')
    script = parsers_and_resolver + '''
function firstSeriesEpisode(d) { return d.seasons[0].episodes[0]; }
function noStream() { return new Error('no_stream'); }
var api = {
    torrentTicket: function () { return Promise.resolve({ stream_url: 'https://n/stream/t1', expires_at: '2026-12-30T18:30:00.123456+00:00' }); },
    torrentSources: function () { return Promise.resolve({ episodes: [{ season: 1, episode: 2 }] }); },
    seriesDetail: function () { return Promise.resolve({ seasons: [{ episodes: [{ id: 'ep1', is_playable: true }] }] }); },
    startSeriesPlayback: function () { return Promise.resolve({ media_url: 'https://n/stream/s1', session_id: 'ss1', heartbeat_interval_seconds: 25, expires_in: 600 }); },
    startPlayback: function () { return Promise.resolve({ media_url: 'https://n/stream/m1', session_id: 'ms1', heartbeat_interval_seconds: 30, expires_at: '2026-12-30T20:00:00Z' }); }
};
var out = {
    isoMicro: parseIsoUtcMs('2026-12-30T18:30:00.123456+00:00'),
    isoZ: parseIsoUtcMs('2026-12-30T18:30:00Z'),
    isoPlus3: parseIsoUtcMs('2026-12-30T21:30:00+03:00'),
    isoMinus5: parseIsoUtcMs('2026-12-30T13:30:00-05:00'),
    numSec: parseIsoUtcMs(1798655400),
    garbage: parseIsoUtcMs('not-a-date')
};
Promise.all([
    resolveStream({ src: 'torrent', kind: 'movie', id: '530385' }),
    resolveStream({ src: 'torrent', kind: 'tv', id: '1399' }),
    resolveStream({ src: 'catalog', kind: 'series', id: '9' }),
    resolveStream({ src: 'catalog', kind: 'movie', id: '7' })
]).then(function (arr) {
    out.tMovie = arr[0]; out.tTv = arr[1]; out.tgSeries = arr[2]; out.tgMovie = arr[3];
    process.stdout.write(JSON.stringify(out));
});
'''
    r = _node(script)
    assert r['isoMicro'] == r['isoZ'] + 123
    assert r['isoPlus3'] == r['isoZ']
    assert r['isoMinus5'] == r['isoZ']
    assert r['numSec'] == r['isoZ']
    assert r['garbage'] == 0
    assert r['tMovie']['expiresAt'] == r['isoMicro']
    assert r['tTv']['expiresAt'] == r['isoMicro']
    assert r['tgSeries']['expiresAt'] > 0 and r['tgSeries']['sessionId'] == 'ss1'
    assert r['tgMovie']['expiresAt'] == r['isoZ'] + 90 * 60 * 1000


@needs_node
def test_stream_recovery_refreshes_immediately_on_expired_token_or_bridge_401_and_guards_broken_duration():
    block = _between('    var STREAM_RECOVERY_MARGIN_S', '    function restartFilmAt(')
    script = '''
var vm = require('vm');
var block = %s;
function runCase(cfg) {
    var nowMs = 10000000;
    function FakeDate() { this.t = nowMs; }
    FakeDate.prototype.getTime = function () { return this.t; };
    var timers = [], log = [];
    function thenable(v, fail) {
        return { then: function (ok, bad) { if (fail) { if (bad) bad(v); } else if (ok) ok(v); return thenable(v, fail); }, 'catch': function () { return this; } };
    }
    var ctx = {
        Date: FakeDate, Math: Math, Number: Number, String: String, Error: Error, isFinite: isFinite,
        setTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
        clearTimeout: function () {}, setInterval: function () { return 1; }, clearInterval: function () {},
        BRIDGE: !!cfg.bridge,
        player: {
            card: { runtime: cfg.runtime || 0, play: { src: 'torrent', kind: 'movie', id: '530385' } },
            phase: 'film', firstFrame: true, loadId: 1,
            currentTime: cfg.currentTime, engineTime: cfg.currentTime, duration: cfg.duration,
            paused: false, audioSwitching: false,
            stream: { url: cfg.url || '/tv/k/media/mid12345678', sessionId: cfg.sessionId || null, expiresAt: cfg.expiresAt || 0 },
            sessionId: cfg.sessionId || null, audioOrdinal: cfg.audioOrdinal || 0
        },
        seekCtl: { busy: false, holdTarget: -1, holdUntil: 0 },
        api: {
            stopPlayback: function (sid) { log.push('stop:' + sid); return thenable({ ok: true }); },
            bridgeMediaVariant: function (mid, ord) { log.push('variant:' + mid + ':' + ord); return thenable({ video_url: '/tv/k/media/var99999999' }); },
            bridgeWarmStatus: function (mid) { log.push('warmStatus:' + mid); return thenable(cfg.warmStatus || { upstream_status: 206, status: 206 }); }
        },
        resolveStream: function () { log.push('resolve'); return thenable({ url: '/tv/k/media/fresh876543', sessionId: null, expiresAt: nowMs + 43200000 }); },
        adoptStreamSession: function () {},
        audioVariantCapable: function () { return true; },
        bridgeMediaId: function (u) { var m = /\\/media\\/([A-Za-z0-9_\\-]+)/.exec(String(u || '')); return m ? m[1] : ''; },
        withAudioParam: function (u, n) { return u + '?a=' + n; },
        restartFilmAt: function (stream, at) { log.push('restart:' + stream.url + '@' + at + '|exp=' + (stream.expiresAt || 0)); },
        playerProblem: function (k) { log.push('problem:' + k); },
        stageMessage: function () { return true; },
        reportTvDiag: function (tag, detail) { log.push('diag:' + tag + ':' + detail); }
    };
    vm.createContext(ctx);
    vm.runInContext(block + '\\nthis.SR = StreamRecovery;', ctx);
    var res = { endedEarly: ctx.SR.endedEarly(), endedHandled: ctx.SR.ended() };
    while (timers.length) timers.shift().fn();
    res.log = log;
    return res;
}
var out = {
    expiredAttempt1: runCase({ bridge: true, currentTime: 4800, duration: 7200, runtime: 120, expiresAt: 10000000 + 30000, audioOrdinal: 2 }),
    bridge401Attempt1: runCase({ bridge: true, currentTime: 4800, duration: 7200, runtime: 120, expiresAt: 10000000 + 3600000, warmStatus: { upstream_status: 401, status: 0 } }),
    bridge403Attempt1: runCase({ bridge: true, currentTime: 4800, duration: 7200, runtime: 120, expiresAt: 0, warmStatus: { upstream_status: 403, status: 0 } }),
    healthyReuseAttempt1: runCase({ bridge: true, currentTime: 4800, duration: 7200, runtime: 120, expiresAt: 10000000 + 3600000, warmStatus: { upstream_status: 206, status: 206 } }),
    staleAdDuration10s: runCase({ bridge: false, currentTime: 4800, duration: 10, runtime: 120 }),
    zeroDurationMidMovie: runCase({ bridge: false, currentTime: 4800, duration: 0, runtime: 120 }),
    zeroDurationCreditsEnd: runCase({ bridge: false, currentTime: 7160, duration: 0, runtime: 120 }),
    brokenSmallerDuration: runCase({ bridge: false, currentTime: 2400, duration: 1800, runtime: 0 }),
    shortEpisodeRealEnd: runCase({ bridge: false, currentTime: 1195, duration: 1200, runtime: 60 }),
    movieCreditsRealEnd: runCase({ bridge: false, currentTime: 7160, duration: 7180, runtime: 120 })
};
process.stdout.write(JSON.stringify(out));
''' % json.dumps(block)
    r = _node(script)
    # 1) Expired token (within 60s margin) refreshes on attempt #1 and keeps fresh expiresAt across voice()!
    assert r['expiredAttempt1']['endedHandled'] is True
    assert 'resolve' in r['expiredAttempt1']['log']
    assert any(x.startswith('restart:/tv/k/media/var99999999@4797|exp=53200000') for x in r['expiredAttempt1']['log'])
    assert any('|fresh|exp' in x for x in r['expiredAttempt1']['log'])
    # 2) Skewed TV clock (expiresAt in future or 0) + Media Node 401/403 triggers immediate refresh on attempt #1!
    assert 'resolve' in r['bridge401Attempt1']['log']
    assert 'diag:rec_auth:http_401' in r['bridge401Attempt1']['log']
    assert any(x.startswith('restart:/tv/k/media/fresh876543@4797') for x in r['bridge401Attempt1']['log'])
    assert 'resolve' in r['bridge403Attempt1']['log']
    assert 'diag:rec_auth:http_403' in r['bridge403Attempt1']['log']
    # 3) Fresh token + healthy 206 reuses existing URL on attempt #1 (no unnecessary ticket churn).
    assert 'resolve' not in r['healthyReuseAttempt1']['log']
    assert any(x.startswith('restart:/tv/k/media/mid12345678@4797') for x in r['healthyReuseAttempt1']['log'])
    # 4) Broken / stale / zero durations guard mid-movie drops while letting real endings close cleanly!
    assert r['staleAdDuration10s']['endedEarly'] is True and r['staleAdDuration10s']['endedHandled'] is True
    assert r['zeroDurationMidMovie']['endedEarly'] is True and r['zeroDurationMidMovie']['endedHandled'] is True
    assert r['zeroDurationCreditsEnd']['endedEarly'] is False and r['zeroDurationCreditsEnd']['endedHandled'] is False
    assert r['brokenSmallerDuration']['endedEarly'] is True and r['brokenSmallerDuration']['endedHandled'] is True
    assert r['shortEpisodeRealEnd']['endedEarly'] is False and r['shortEpisodeRealEnd']['endedHandled'] is False
    assert r['movieCreditsRealEnd']['endedEarly'] is False and r['movieCreditsRealEnd']['endedHandled'] is False


# ------------------------------------------------------------------ 5. tv_bridge upstream 401/403 reporting ----
def test_bridge_records_upstream_401_and_403_on_warm_status():
    upstream_code = [401]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == 'node.example.com':
            return httpx.Response(upstream_code[0], text='expired token')
        return httpx.Response(404)

    api = SimpleNamespace(origin='https://watch.scenrix.com', token='SESSION-SECRET')
    bridge = tv_bridge.TvBridge(
        api,
        transport=httpx.MockTransport(handler),
        resolver=lambda host: ['93.184.216.34'],
    )
    port = bridge.start()
    try:
        mid = bridge.registry.register('https://node.example.com/stream/tok-secret-123')
        assert mid
        tv_headers = {'X-TV-Token': 'tv-device-token-12345678901234567890'}
        with httpx.Client(base_url=f'http://127.0.0.1:{port}', trust_env=False) as client:
            r_media = client.get(f'/tv/{bridge.key}/media/{mid}', headers={'Range': 'bytes=0-1023'})
            assert r_media.status_code == 401
            r_status = client.get(f'/tv/{bridge.key}/api/v1/bridge/warm/status?media_id={mid}', headers=tv_headers)
            assert r_status.status_code == 200
            data = r_status.json()
            assert data['upstream_status'] == 401
            assert 'tok-secret-123' not in r_status.text and 'node.example.com' not in r_status.text

            upstream_code[0] = 403
            assert client.get(f'/tv/{bridge.key}/media/{mid}').status_code == 403
            assert client.get(
                f'/tv/{bridge.key}/api/v1/bridge/warm/status?media_id={mid}', headers=tv_headers
            ).json()['upstream_status'] == 403

            bridge.drop_streams()
            assert client.get(
                f'/tv/{bridge.key}/api/v1/bridge/warm/status?media_id={mid}', headers=tv_headers
            ).json()['upstream_status'] == 0
    finally:
        bridge.stop()
