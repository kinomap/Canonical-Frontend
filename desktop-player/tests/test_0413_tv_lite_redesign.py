"""0.4.13 (TZ tv-lite-redesign-0413): the TV portal (tv-lite) redesign for Samsung Orsay / LG NetCast and the
«Продолжить просмотр» shelf.

Covered here (TZ §3): the two new bundled assets and their MIME types, the read-only account history the bridge
proxies with the PC session, strict ES5 / Orsay-safe CSS for the new code, the two-section details card (screen 1
+ section 2 under the double chevron, scrolled by the sheet), the search on top of the rail and the
[KINOSOTA | Торренты] switch, the top-right tools (real buttons only), and the «Продолжить просмотр» logic with the
resume point (resumeAt) handed to the unchanged player core.
"""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest

from kinosota_player import __version__
from kinosota_player import tv_bridge as tvb
from test_tv_bridge import _js_function, call, rig  # noqa: F401  (rig is a fixture)

ASSETS = Path(__file__).resolve().parents[1] / 'kinosota_player' / 'assets' / 'tv_lite'
NODE = shutil.which('node')
needs_node = pytest.mark.skipif(NODE is None, reason='node is not installed')


def _read(name):
    return (ASSETS / name).read_text(encoding='utf-8')


def _bare_css():
    return re.sub(r'/\*.*?\*/', '', _read('tv-lite.css'), flags=re.S)


def _run(tmp_path, name, source):
    script = tmp_path / name
    script.write_text('"use strict";\n' + source, encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout.strip().splitlines()[-1])


# ------------------------------------------------------------------ version / assets ---------------------------
def test_version_is_0413_and_the_tv_lite_cache_busters_move():
    assert __version__ == '0.4.17'
    html = _read('index.html')
    assert 'tv-lite.js?v=47' in html and 'tv-lite.css?v=47' in html and 'v=46' not in html and 'v=45' not in html and 'v=44' not in html


def test_mascot_and_honeycomb_background_are_bundled_and_typed():
    assert tvb.ASSET_TYPES['mascot.png'] == 'image/png'
    assert tvb.ASSET_TYPES['bg-soti.jpg'] == 'image/jpeg'
    png = (ASSETS / 'mascot.png').read_bytes()
    jpg = (ASSETS / 'bg-soti.jpg').read_bytes()
    assert png[:8] == b'\x89PNG\r\n\x1a\n' and jpg[:3] == b'\xff\xd8\xff'
    # small enough for the Orsay memory budget (the TV keeps both decoded for the whole session)
    assert len(png) < 200 * 1024 and len(jpg) < 400 * 1024
    css = _read('tv-lite.css')
    assert 'url("bg-soti.jpg?v=47")' in css and 'url("mascot.png?v=47")' in css
    assert 'src="mascot.png?v=47"' in _read('index.html')
    for name in ('index.html', 'tv-lite.css', 'tv-lite.js'):
        assert '.webp' not in _read(name), name


def test_the_bridge_serves_the_new_assets_byte_for_byte(rig):
    bridge, _ = rig('')
    bridge.start()
    for name, mime in (('mascot.png', 'image/png'), ('bg-soti.jpg', 'image/jpeg')):
        status, headers, body = call(bridge, 'GET', '/tv/%s/lite/%s' % (bridge.key, name))
        assert status == 200, name
        assert headers.get('content-type', '').split(';')[0] == mime
        assert body == (ASSETS / name).read_bytes()


# ------------------------------------------------------------------ account/history -----------------------------
def test_account_history_is_an_allowed_read_only_api():
    assert 'account/history' in tvb.ALLOWED_API
    js = _read('tv-lite.js')
    request = "'/account/history?page=1&page_size=' + CONTINUE_LIMIT"
    history = js[js.index('history: function'):js.index('history: function') + 240]
    assert request in history
    # read only: the TV never writes the history back, it is only merged in memory
    code = re.sub(r'/\*.*?\*/', '', js, flags=re.S)
    assert code.count('account/history') == 1 and code.count(request) == 1


def test_account_history_goes_out_with_the_pc_session_only(rig):
    bridge, up = rig('SESSION-SECRET')
    up.routes.append((lambda r: r.url.path == '/api/v1/account/history',
                      httpx.Response(200, json={'items': [], 'access_token': 'LEAK'})))
    bridge.start()
    status, _, body = call(bridge, 'GET', '/tv/%s/api/v1/account/history?page=1&page_size=20' % bridge.key,
                           headers={'Authorization': 'Bearer FROM-TV'})
    assert status == 200
    sent = up.requests[-1]
    assert sent.method == 'GET' and sent.url.path == '/api/v1/account/history'
    assert sent.url.params.get('page_size') == '20'
    assert sent.headers['authorization'] == 'Bearer SESSION-SECRET'   # never what the TV sent
    text = body.decode('utf-8')
    assert 'SESSION-SECRET' not in text and 'LEAK' not in text


def test_account_history_without_a_pc_session_is_refused_locally(rig):
    bridge, up = rig('')
    bridge.start()
    status, _, body = call(bridge, 'GET', '/tv/%s/api/v1/account/history?page=1&page_size=20' % bridge.key,
                           headers={'Authorization': 'Bearer forged'})
    assert status == 401 and 'detail' in json.loads(body)
    assert up.requests == []
    for method in ('POST', 'PUT', 'DELETE'):                            # read only: no writes through the bridge
        status = call(bridge, method, '/tv/%s/api/v1/account/history' % bridge.key, body={'x': 1})[0]
        assert status in (401, 403, 404, 405), method
    assert up.requests == []


# ------------------------------------------------------------------ ES5 / Orsay CSS -----------------------------
ES6_PATTERNS = (r'=>', r'(?<![\w$.])(?:let|const|class)\s', r'`', r'\.\.\.[A-Za-z_$\[]', r'\bfor\s*\([^;)]*\bof\b',
                r'\bPromise\.(?:all|race|allSettled|any)\b', r'\.(?:includes|startsWith|endsWith|padStart|find|findIndex)\(',
                r'\bObject\.(?:assign|entries|values)\b', r'\basync\s+function\b', r'\bawait\s')


def _code_only(js):
    js = re.sub(r'/\*.*?\*/', '', js, flags=re.S)
    js = re.sub(r'(?m)^\s*//.*$', '', js)
    return re.sub(r"'(?:\\.|[^'\\\n])*'", "''", js)


def test_tv_lite_js_has_no_es6_syntax_or_api():
    code = _code_only(_read('tv-lite.js'))
    for pattern in ES6_PATTERNS:
        assert not re.search(pattern, code), pattern


@needs_node
def test_tv_lite_js_parses_as_strict_es5_when_acorn_is_available(tmp_path):
    """Optional full parse (acorn, ecmaVersion 5). CI has no acorn: then the regex guard above is the check."""
    paths = [p for p in (os.environ.get('KINOSOTA_ACORN_DIR'), ) if p]
    probe = subprocess.run([NODE, '-e', 'require.resolve("acorn")'], capture_output=True, text=True,
                           env=dict(os.environ, NODE_PATH=os.pathsep.join(paths)))
    if probe.returncode != 0:
        pytest.skip('acorn is not available (set KINOSOTA_ACORN_DIR to a node_modules dir with acorn)')
    script = tmp_path / 'es5.js'
    script.write_text('var acorn = require("acorn"); var fs = require("fs");'
                      'acorn.parse(fs.readFileSync(process.argv[2], "utf8"), { ecmaVersion: 5 }); console.log("ES5_PARSE_OK");')
    out = subprocess.run([NODE, str(script), str(ASSETS / 'tv-lite.js')], capture_output=True, text=True, timeout=60,
                         env=dict(os.environ, NODE_PATH=os.pathsep.join(paths)))
    assert out.returncode == 0 and 'ES5_PARSE_OK' in out.stdout, out.stderr


def test_css_stays_orsay_safe():
    bare = _bare_css()
    assert not re.search(r'(?<![\w-])(?:var|clamp|min|max|calc)\(', bare)
    assert 'clip-path' not in bare and not re.search(r'display\s*:\s*(?:-\w+-)?grid', bare)
    assert not re.search(r'(?<![\w-])(?:row-|column-)?gap\s*:', bare)
    assert '.webp' not in bare
    # backdrop-filter only inside @supports (WebKit 537 skips the whole block)
    outside = re.sub(r'@supports[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}', '', bare)
    assert 'backdrop-filter' not in outside


def test_no_decorative_bell_and_only_real_buttons_on_the_top_right():
    html = _read('index.html')
    tools = html[html.index('id="lite-topbar-tools"'):]
    tools = tools[:tools.index('</div>')]
    assert re.findall(r'id="(lite-top-[a-z]+)"', tools) == ['lite-top-search', 'lite-top-library']
    assert 'title="Поиск"' in tools and 'title="Кинотека"' in tools
    for name in ('index.html', 'tv-lite.css', 'tv-lite.js'):
        code = re.sub(r'/\*.*?\*/|<!--.*?-->', '', _read(name), flags=re.S).lower()   # comments may say «no bell»
        assert 'bell' not in code and 'notif' not in code and 'колокол' not in code, name


# ------------------------------------------------------------------ rail: search on top + portal switch ---------
def test_rail_has_search_on_top_then_the_portal_switch():
    js = _read('tv-lite.js')
    html = _read('index.html')
    assert "var MENU_ITEMS = ['search', 'portal', 'home', 'movies', 'series', 'genres', 'library', 'auth', 'exit'];" in js
    assert html.index('data-id="search"') < html.index('data-id="portal"') < html.index('data-id="home"')
    assert 'lite-menu-search' in html and 'data-id="torrents"' not in html
    assert '<span id="lite-portal-tg" class="lite-portal-seg is-on">KINOSOTA</span>' in html
    assert '<span id="lite-portal-tor" class="lite-portal-seg">Торренты</span>' in html
    switch = _js_function(js, 'renderPortalSwitch')
    assert "portal.mode === 'torrents'" in switch and "'lite-portal-tor'" in switch and "'lite-portal-tg'" in switch
    toggle = _js_function(js, 'togglePortal')
    assert 'setPortalMode(' in toggle
    # the mascot + KINOSOTA logo stays in the expanded rail
    assert 'src="mascot.png?v=47"' in html


# ------------------------------------------------------------------ details: two sections ----------------------
def test_details_card_has_two_sections_and_a_gold_framed_poster():
    html = _read('index.html')
    css = _read('tv-lite.css')
    frame = html[html.index('class="lite-details-frame"'):html.index('id="lite-act-more"')]
    for part in ('id="lite-details-bg"', 'class="lite-details-shade"', 'id="lite-act-back"', 'id="lite-details-poster"',
                 'id="lite-details-title"', 'class="lite-watch-actions"', 'id="lite-details-prep"'):
        assert part in frame, part
    assert html.index('id="lite-act-more"') < html.index('id="lite-details-more"') < html.index('id="lite-details-overview"')
    assert html.index('id="lite-details-more"') < html.index('id="lite-details-facts"') < html.index('id="lite-details-ready"')
    sheet = css[css.index('.lite-details-sheet {'):]
    assert '-webkit-transition: -webkit-transform' in sheet[:400]
    poster = css[css.index('.lite-details-poster-box {'):]
    poster = poster[:poster.index('}')]
    assert '#ffce21' in poster or 'rgba(255, 206, 33' in poster
    # the three action buttons share one row: «Продолжить с 1:24:16», «В Кинотеку», «Пересобрать источник»
    actions = css[css.index('.lite-watch-actions {'):]
    assert 'white-space: nowrap' in actions[:200]
    # the art lives inside the frame, top right, faded to the left and down
    backdrop = css[css.index('.lite-details-backdrop {'):]
    assert 'left: 452px' in backdrop[:300] and 'height: 430px' in backdrop[:300]
    assert '.lite-details-shade:after' in css


DETAILS_FNS = ('detailsRowIndex', 'openMoreSection', 'closeMoreSection', 'detailsFocusId', 'detailsMaxScroll',
               'applyDetailsScroll', 'scrollOverview', 'followDetailsFocus', 'onDetailsKey')


@needs_node
def test_down_from_the_last_picker_opens_section_two_and_up_or_back_return_to_the_same_control(tmp_path):
    js = _read('tv-lite.js')
    fns = '\n'.join(_js_function(js, n) for n in DETAILS_FNS)
    res = _run(tmp_path, 'details_keys.js', r'''
var DETAILS_VIEW_H = 720, DETAILS_MORE_TOP = 720, DETAILS_SCROLL_STEP = 280;
var sheet = { style: {} };
var more = { offsetTop: 744, offsetHeight: 1100, className: 'lite-details-more' };
var document = { getElementById: function (id) { return id === 'lite-details-sheet' ? sheet : null; } };
function $(id) { return id === 'lite-details-more' ? more : null; }
function hasClass(node, c) { return (' ' + node.className + ' ').indexOf(' ' + c + ' ') >= 0; }
var audioModal = { open: false }, closed = 0, activated = [];
function toggleFavorite() {} function closeDetailsModal() { closed += 1; } function onAudioModalKey() { return true; }
function activateDetails(id) { activated.push(id); if (id === 'more') openMoreSection(); }
function applyDetailsFocus() { followDetailsFocus(); }
var det = { rows: [[{ id: 'back' }], [{ id: 'play' }, { id: 'fav' }, { id: 'rebuild' }], [{ id: 's1' }, { id: 's2' }],
                   [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }], [{ id: 'q1' }], [{ id: 'ru' }, { id: 'en' }],
                   [{ id: 'more' }], [{ id: 'overview' }]], row: 5, col: 1, scrollY: 0, moreFrom: null };
''' + fns + r'''
var log = [];
function snap(tag) { log.push([tag, det.rows[det.row][det.col].id, det.scrollY]); }
onDetailsKey('down'); snap('down-from-lang');
onDetailsKey('down'); snap('scroll-1');
onDetailsKey('down'); snap('scroll-2');
onDetailsKey('down'); snap('at-end');
onDetailsKey('up'); onDetailsKey('up'); snap('back-at-top');   /* 1124 -> 844 -> 720 */
onDetailsKey('up'); snap('up-closes');
onDetailsKey('down'); onDetailsKey('back'); snap('back-closes');
det.row = 1; det.col = 2; det.scrollY = 0; onDetailsKey('select'); snap('chevron-from-actions?');
det.row = 6; det.col = 0; onDetailsKey('select'); snap('chevron-ok'); onDetailsKey('back'); snap('back-from-chevron');
onDetailsKey('back'); snap('back-on-screen-1');
console.log(JSON.stringify({ log: log, closed: closed }));
''')
    log = {tag: (focus, y) for tag, focus, y in res['log']}
    assert log['down-from-lang'] == ('overview', 720)            # section 2 from its first line
    assert log['scroll-1'] == ('overview', 1000) and log['scroll-2'] == ('overview', 1124)
    assert log['at-end'] == ('overview', 1124)                     # 744 + 1100 - 720: the last line, no further
    assert log['back-at-top'] == ('overview', 720)
    assert log['up-closes'] == ('en', 0)                            # back on the language row, same pill
    assert log['back-closes'] == ('en', 0)                          # Back from section 2 does not leave the card
    assert log['chevron-ok'] == ('overview', 720)                   # OK on the chevron = ↓
    assert log['back-from-chevron'][1] == 0 and log['back-from-chevron'][0] in ('ru', 'en')
    assert res['closed'] == 1                                       # only Back on screen 1 closes the card


# ------------------------------------------------------------------ «Продолжить просмотр» ----------------------
def _continue_block(js):
    start = js.index("    var CONTINUE_KEY = 'kinosota:tv-continue:v1';")
    end = js.index('    var CONTINUE_VISIBLE')
    # 0.4.14: the continue records use cleanTvTitle (defined right before the card mappers)
    clean = js[js.index('    var TV_TITLE_STRIP'):js.index('    function movieCard(')]
    return clean + js[start:end]


def _cw_vm(tmp_path, body):
    js = _read('tv-lite.js')
    return _run(tmp_path, 'continue.js', r'''
var BRIDGE = { basePath: '/tv/K' };
var store = {};
var window = { localStorage: {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem: function (k, v) { store[k] = String(v); }, removeItem: function (k) { delete store[k]; } } };
var player = { card: null, phase: 'film', currentTime: 0, duration: 0, resumeAt: -1 };
var portal = { mode: 'tg' };
var NEXT = null; function nextEpisodeOf(card) { return NEXT; }
var logs = []; function debugLog(level, text) { logs.push(level + ': ' + text); }
function tmdbSize(u) { return u; }
function catalogRefOf(kind, id) { return 'cat:' + kind + ':' + id; }
function libraryRefOf(kind, id) { return 'lib:' + kind + ':' + id; }
var TOKEN = ''; function readToken() { return TOKEN; }
var historyCalls = 0;
var api = { history: function () { historyCalls += 1; return { then: function (ok) { ok(HISTORY); } }; } };
var HISTORY = { items: [] };
''' + _js_function(js, 'formatTime') + '\n' + _continue_block(js) + '\n' + body)


@needs_node
def test_continue_is_written_while_a_film_plays_throttled_and_without_secrets(tmp_path):
    res = _cw_vm(tmp_path, r'''
var film = { title: 'Начало', year: 2010, poster: '/tv/K/media/p/1.jpg', backdrop: '/tv/K/media/b/1.jpg',
             play: { src: 'catalog', kind: 'movie', id: 'm1' } };
player.card = film; player.duration = 6000;
player.currentTime = 10; continueNote('pause'); var early = readContinue().length;
continueState.savedAt = 0;                   /* a pause restarts the 10 s tick window: start a fresh one */
player.currentTime = 600.7; continueNote('tick'); var first = readContinue()[0];
player.currentTime = 700; continueNote('tick'); var throttled = readContinue()[0].position;
continueNote('pause'); var paused = readContinue()[0].position;
player.phase = 'intro'; player.currentTime = 900; continueNote('pause'); var intro = readContinue()[0].position;
player.phase = 'film';
var card = continueCardOf(readContinue()[0]);
console.log(JSON.stringify({ early: early, first: first, throttled: throttled, paused: paused, intro: intro,
  raw: store['kinosota:tv-continue:v1'], card: { poster: card.poster, backdrop: card.backdrop, resumeAt: card.resumeAt,
  fromContinue: card.fromContinue, pick: card.play.pick || null, kind: card.play.kind }, resume: continueResumeFor(film, null) }));
''')
    assert res['early'] == 0                                        # 10 s from the start is not «started»
    first = res['first']
    assert first['key'] == 'catalog:movie:m1' and first['position'] == 600 and first['duration'] == 6000
    assert first['poster'] == '@/media/p/1.jpg' and first['backdrop'] == '@/media/b/1.jpg'  # relative to the bridge
    assert res['throttled'] == 600 and res['paused'] == 700 and res['intro'] == 700  # 10 s tick; pause at once; intro ignored
    raw = res['raw'].lower()
    assert 'token' not in raw and 'bearer' not in raw and 'session' not in raw and 'http' not in raw
    assert res['card'] == {'poster': '/tv/K/media/p/1.jpg', 'backdrop': '/tv/K/media/b/1.jpg', 'resumeAt': 700,
                           'fromContinue': True, 'pick': None, 'kind': 'movie'}
    assert res['resume'] == 700


@needs_node
def test_series_resume_the_same_episode_and_an_ended_episode_moves_to_the_next(tmp_path):
    res = _cw_vm(tmp_path, r'''
var show = { title: 'Декстер', tmdbId: '1405', play: { src: 'torrent', kind: 'tv', id: '1405', pick: { season: 1, episode: 3, id: null } } };
player.card = show; player.duration = 3180; player.currentTime = 1275; continueNote('pause');
var s1 = readContinue()[0];
var same = continueResumeFor(show, { season: 1, episode: 3 }), other = continueResumeFor(show, { season: 1, episode: 4 });
var card = continueCardOf(s1);
NEXT = { season: 1, episode: 4, id: 'e4' };
player.currentTime = 3170; continueNote('ended');
var s2 = readContinue()[0];
player.currentTime = 3175; continueNote('pause');
var stays = readContinue()[0].episode;
var film = { title: 'Начало', play: { src: 'torrent', kind: 'movie', id: '27205' } };
continueRestart(); player.card = film; player.duration = 6000; player.currentTime = 3000; continueNote('pause');
var saved = readContinue().length;
player.currentTime = 5600; continueNote('pause');
console.log(JSON.stringify({ s1: s1, same: same, other: other, pick: card.play.pick, s2: s2, stays: stays, saved: saved,
  after: readContinue().map(function (e) { return e.key; }), sub1: continueSubtitle(s1), sub2: continueSubtitle(s2),
  tg: (portal.mode = 'tg', continueForPortal().length), tor: (portal.mode = 'torrents', continueForPortal().length) }));
''')
    assert res['s1']['key'] == 'torrent:tv:1405' and res['s1']['season'] == 1 and res['s1']['episode'] == 3
    assert res['s1']['position'] == 1275 and res['same'] == 1275 and res['other'] == 0
    assert res['pick']['season'] == 1 and res['pick']['episode'] == 3
    assert res['s2']['episode'] == 4 and res['s2']['position'] == 0 and res['stays'] == 4  # next episode, from the start
    assert res['saved'] == 2 and res['after'] == ['torrent:tv:1405']   # a film watched to 92%+ leaves the shelf
    assert res['sub1'] == 'S1 · Серия 3 · осталось 31:45' and res['sub2'] == 'S1 · Серия 4 · с начала'
    assert res['tg'] == 0 and res['tor'] == 1                        # each portal shows its own titles


@needs_node
def test_continue_list_is_capped_sorted_and_survives_garbage(tmp_path):
    res = _cw_vm(tmp_path, r'''
var KEY = 'kinosota:tv-continue:v1';
store[KEY] = 'not json'; var garbage = readContinue().length;
store[KEY] = JSON.stringify([{ key: 'x' }, null, 5, { key: 'catalog:movie:1', src: 'catalog', kind: 'movie', id: '1', updatedAt: 1 }]);
var partial = readContinue().length;
var many = [];
for (var i = 0; i < 25; i++) many.push({ key: 'catalog:movie:' + i, src: 'catalog', kind: 'movie', id: String(i), title: 'T' + i,
                                          position: 100, duration: 1000, updatedAt: 1000 + i });
writeContinue(many);
var list = readContinue();
console.log(JSON.stringify({ garbage: garbage, partial: partial, n: list.length, first: list[0].key, last: list[list.length - 1].key }));
''')
    assert res['garbage'] == 0 and res['partial'] == 1
    assert res['n'] == 20 and res['first'] == 'catalog:movie:24' and res['last'] == 'catalog:movie:5'


@needs_node
def test_account_history_merges_in_memory_and_the_fresher_record_wins(tmp_path):
    res = _cw_vm(tmp_path, r'''
var h = function (id, pos, at, extra) { var x = { movie: { id: id, title: 'H' + id }, position: pos, duration: 6000,
    available: true, completed: false, last_watched_at: at }; for (var k in extra) x[k] = extra[k]; return x; };
var fresh = continueFromHistory(h(7, 1200, '2026-12-28T10:00:00Z', {}));
var skipped = [continueFromHistory(h(8, 1200, '2026-12-28T10:00:00Z', { completed: true })),
               continueFromHistory(h(9, 1200, '2026-12-28T10:00:00Z', { available: false })),
               continueFromHistory(h(10, 5, '2026-12-28T10:00:00Z', {}))];
var offset = parseIsoMs('2026-12-28T12:00:00+02:00') === Date.UTC(2026, 11, 28, 10, 0, 0);
refreshContinueHistory(); var callsSignedOut = historyCalls;
writeContinue([{ key: 'catalog:movie:7', src: 'catalog', kind: 'movie', id: '7', title: 'H7', position: 300, duration: 6000,
                 updatedAt: Date.UTC(2026, 11, 27) },
               { key: 'catalog:movie:11', src: 'catalog', kind: 'movie', id: '11', title: 'H11', position: 900, duration: 6000,
                 updatedAt: Date.UTC(2026, 11, 28, 12) }]);
TOKEN = 'signed-in';
HISTORY = { items: [h(7, 1200, '2026-12-28T10:00:00Z', {}), h(11, 100, '2026-12-28T09:00:00Z', {})] };
continueState.historyAt = 0; refreshContinueHistory();
var merged = continueEntries();
var by = {}; merged.forEach(function (e) { by[e.key] = e.position; });
console.log(JSON.stringify({ fresh: fresh, skipped: skipped, offset: offset, callsSignedOut: callsSignedOut, calls: historyCalls,
  by: by, stored: JSON.parse(store['kinosota:tv-continue:v1']).length }));
''')
    assert res['fresh']['key'] == 'catalog:movie:7' and res['fresh']['position'] == 1200
    assert res['skipped'] == [None, None, None] and res['offset'] is True
    assert res['callsSignedOut'] == 0 and res['calls'] == 1          # only a signed-in viewer asks the account
    assert res['by']['catalog:movie:7'] == 1200                       # the account record is fresher
    assert res['by']['catalog:movie:11'] == 900                       # the TV record is fresher
    assert res['stored'] == 2                                         # merged in memory, nothing written back


def test_resume_point_reaches_the_unchanged_player_core_through_resumeAt():
    js = _read('tv-lite.js')
    assert 'copy.resumeAt = card.fromContinue ? continueResumeFor(card, picked) : 0;' in _js_function(js, 'playSelected')
    start = _js_function(js, 'startStream')
    assert start.index('player.resumeAt = -1;') < start.index('if (card && card.resumeAt > 0) player.resumeAt = card.resumeAt;')
    label = _js_function(js, 'renderPlayLabel')
    assert "'Продолжить с ' + formatTime(at)" in label and "'Смотреть'" in label
    # the hooks are small, guarded and non-blocking: the player core is not rewritten
    for hook in ("continueNote('tick')", "continueNote('pause')", "continueNote('ended')", "continueNote('close')"):
        assert hook in js, hook
    assert js.count("typeof continueNote === 'function'") >= 3


@needs_node
def test_ok_on_a_continue_card_plays_a_tg_film_at_once_and_opens_the_card_for_the_rest(tmp_path):
    js = _read('tv-lite.js')
    res = _run(tmp_path, 'open_continue.js', r'''
var opened = [];
function openPlayer(card) { opened.push(['player', card.play.kind, card.resumeAt]); }
function openDetailsModal(card) { opened.push(['details', card.play.kind, card.resumeAt]); }
function continueCardOf(entry) { return { play: { src: entry.src, kind: entry.kind, id: entry.id }, resumeAt: entry.position, fromContinue: true }; }
''' + _js_function(js, 'openContinueEntry') + r'''
openContinueEntry({ src: 'catalog', kind: 'movie', id: 'm1', position: 700 });
openContinueEntry({ src: 'catalog', kind: 'series', id: 's1', position: 70 });
openContinueEntry({ src: 'torrent', kind: 'movie', id: '27205', position: 5056 });
openContinueEntry({ src: 'torrent', kind: 'tv', id: '1405', position: 1275 });
console.log(JSON.stringify(opened));
''')
    assert res == [['player', 'movie', 700], ['details', 'series', 70], ['details', 'movie', 5056], ['details', 'tv', 1275]]


def test_continue_shelf_sits_above_the_newest_shelf_and_keeps_poster_proportions():
    js = _read('tv-lite.js')
    css = _bare_css()
    assert "id: 'newest', title: 'Новинки на KINOSOTA'" in js
    assert 'var CARD_STEP = 189;' in js and 'var SHELF_VISIBLE = 6;' in js        # poster shelves unchanged
    cw = css[css.index('.lite-cw-card {'):]
    assert 'width: 260px' in cw[:200] and 'height: 146px' in cw[:200]
    assert 'visible: CONTINUE_VISIBLE, step: CONTINUE_STEP' in js
