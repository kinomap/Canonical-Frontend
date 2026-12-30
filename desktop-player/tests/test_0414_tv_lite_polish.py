"""0.4.14 (TZ tv-lite-polish-0414): polish of the tv-lite portal for Samsung Orsay / LG NetCast.

Seasons pager, the sidebar that stays open on the KINOSOTA / Torrents switch, two-line audio items,
ten quick tiles with SVG icons, the search view (keyboard icons, header, scroll), cleanTvTitle and the
intro start under the veil.
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TV = ROOT / 'kinosota_player' / 'assets' / 'tv_lite'
JS = (TV / 'tv-lite.js').read_text(encoding='utf-8')
CSS = (TV / 'tv-lite.css').read_text(encoding='utf-8')
HTML = (TV / 'index.html').read_text(encoding='utf-8')
INIT = (ROOT / 'kinosota_player' / '__init__.py').read_text(encoding='utf-8')


def _function(name):
    start = JS.index('    function ' + name + '(')
    end = JS.index('\n    }\n', start)
    return JS[start:end + 6]


def _rule(selector):
    match = re.search(r'(?m)^' + re.escape(selector) + r' \{([^}]*)\}', CSS)
    assert match, selector
    return match.group(1)


def _px(body, prop):
    match = re.search(r'(?m)(?:^|;|\{)\s*' + re.escape(prop) + r':\s*(-?\d+)px', body)
    assert match, prop
    return int(match.group(1))


def test_version_and_cache_buster():
    assert '__version__ = "0.4.17"' in INIT
    assert 'tv-lite.js?v=47' in HTML and 'tv-lite.css?v=47' in HTML
    assert 'v=46' not in HTML and 'v=46' not in CSS and 'v=45' not in HTML and 'v=45' not in CSS


def test_seasons_page_like_episodes():
    assert re.search(r'var SEASON_WINDOW = (\d+);', JS)
    assert "id: 'ss:prev'" in JS and "id: 'ss:next'" in JS
    assert 'sStart + SEASON_WINDOW < seasons.length' in JS and 'i < Math.min(seasons.length, sStart + SEASON_WINDOW)' in JS
    assert "else if (id === 'ss:prev') pageSeasons(-1);" in JS and "else if (id === 'ss:next') pageSeasons(1);" in JS
    page = _function('pageSeasons')
    assert 'det.ssStart = Math.max(0' in page and "renderWatchCard(delta < 0 ? 'ss:prev' : 'ss:next')" in page
    assert 'ssStart: -1' in JS and JS.count('det.ssStart = -1;') >= 3


def test_portal_switch_keeps_the_sidebar_open():
    toggle = _function('togglePortal')
    assert 'switchView(view, true);' in toggle
    assert toggle.index("state.mode = 'menu';") < toggle.index('switchView(view, true);')
    view = JS[JS.index('    function switchView(viewName, keepMenu) {'):JS.index('    function applyFocus(skipScroll) {')]
    assert "var nextMode = keepMenu ? 'menu' : 'browse';" in view
    assert "state.mode = 'browse';" not in view and view.count('state.mode = nextMode;') == 6
    assert 'openSearchView(keepMenu);' in view
    assert "state.mode = keepMenu ? 'menu' : 'search';" in _function('openSearchView')
    # async loaders never close the sidebar the viewer has open
    assert JS.count("if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */") == 4
    # the view rebuilt behind the open sidebar still loads its on-screen posters
    focus = _function('applyFocus')
    menu = focus[focus.index("if (state.mode === 'menu') {"):focus.index('return;')]
    assert 'renderMenu();' in menu and 'scheduleLazy();' in menu


def test_audio_items_are_two_lines_without_float():
    assert "(options[i].active ? '\u2713 ' : '')" not in JS
    assert "head.appendChild(iconNode('check', 18));" in JS
    assert "el('div', 'lite-audio-name')" in JS and "el('div', 'lite-audio-meta', options[i].meta)" in JS
    meta = _rule('.lite-audio-item .lite-audio-meta')
    assert 'float' not in meta and _px(meta, 'height') == 20
    item = _rule('.lite-audio-item')
    assert _px(item, 'height') + 2 * 8 == 60
    assert 'position: relative;' in _rule('.lite-audio-list')
    focus = _function('applyAudioFocus')
    assert 'node.offsetTop' in focus and 'list.clientHeight' in focus and '* 56' not in focus


def test_quick_tiles_are_ten_equal_svg_tiles_of_1112px():
    tile = _rule('.lite-quick-tile')
    width, gap = _px(tile, 'width'), _px(tile, 'margin-right')
    assert width * 10 + gap * 9 == 1112
    assert 'margin-right: 0;' in _rule('.lite-quick-tile.is-last')
    quick = _rule('.lite-quick')
    assert _px(quick, 'height') == 104 and 'var QUICK_ROW_H = 108;' in JS
    ids = set()
    for name in ('QUICK_CATEGORIES', 'TORRENT_QUICK_CATEGORIES'):
        block = JS[JS.index('    var ' + name + ' = ['):]
        block = block[:block.index('];')]
        found = re.findall(r"id: '([a-z]+)'", block)
        assert len(found) == 10, name
        ids.update(found)
    icons = JS[JS.index('    var QUICK_ICONS = {'):]
    icons = icons[:icons.index('};')]
    shapes = JS[JS.index('    var ICON_SHAPES = {'):]
    shapes = shapes[:shapes.index('\n    };\n')]
    for qid in ids:
        icon = re.search(r"(?:'%s'|\b%s): '([a-z-]+)'" % (qid, qid), icons)
        assert icon, qid
        assert ("'%s': '<" % icon.group(1)) in shapes, icon.group(1)
    row = _function('renderQuickRow')
    assert "iconNode(QUICK_ICONS[chips[i].id] || 'q-genres', 30)" in row and "'lite-quick-label'" in row
    assert "hasClass(node, 'lite-quick-tile')" in JS


def test_search_keyboard_header_cards_and_scroll():
    key = _function('kbKeyNode')
    assert 'KB_SERVICE[keyChar]' in key and 'iconNode(spec.icon' in key
    service = JS[JS.index('    var KB_SERVICE = {'):JS.index('    function kbKeyNode(')]
    for code, icon in (('LANG_RU', 'globe'), ('CLEAR', 'trash'), ('SPACE', 'space'), ('BKSP', 'backspace'), ('FIND', 'search')):
        assert "%s: { icon: '%s'" % (code, icon) in service, code
    assert 'var keyEl = kbKeyNode(keyChar);' in JS
    for name in ('backspace', 'space', 'trash', 'globe', 'check', 'search'):
        assert ("        %s: '<" % name) in JS, name
    head = _function('renderSearchHead')
    assert "'Результаты поиска: '" in head and "'Найдено: ' + count" in head
    search = _function('performSearch')
    assert 'renderSearchHead(q, cards.length);' in search
    assert "i % SEARCH_COLS === SEARCH_COLS - 1 ? 'lite-card is-row-end' : 'lite-card'" in search
    assert 'margin-right: 0;' in _rule('#lite-search-results .lite-card.is-row-end')
    assert 'text-align: center;' in _rule('.lite-keyboard')
    scroll = _function('scrollSearchView')
    assert "setTransform(scroller, 0, -y);" in scroll and 'row >= 1' in scroll
    # the lead above the row before the focused one = the results header + its margin + 2px of air:
    # on row 2 the header stands whole under the 60px topbar, and two full rows still fit 660px
    lead = int(re.search(r'var SEARCH_ROW_LEAD = (\d+);', JS).group(1))
    head_rule = _rule('.lite-search-head')
    assert lead == _px(head_rule, 'height') + 6 + 2 and 'margin: 0 48px 6px 48px;' in head_rule
    assert lead + 282 + 52 + 282 <= 660
    assert 'results.scrollTop' not in JS
    assert 'scrollSearchView();' in _function('applySearchResultFocus')
    assert "setTransform($('lite-scroll'), 0, 0);" in _function('openSearchView')


def test_series_cards_take_the_poster_of_lists_and_of_search():
    card = _function('seriesCard')
    assert "var art = series.poster_url || series.poster || '';" in card
    assert "poster: tmdbSize(art, 'w185')," in card and "posterHd: tmdbSize(art, 'w500')," in card


def test_find_key_focus_is_clearly_brighter_than_its_rest_state():
    rest, focus = _rule('.lite-kb-key.is-find'), _rule('.lite-kb-key.is-find.is-focused')
    assert 'background: #c8961a;' in rest
    assert 'background: #ffffff;' in focus and 'box-shadow: 0 0 0 3px #ffce21' in focus
    assert '-webkit-transform: scale(1.08);' in focus and 'transform: scale(1.08);' in focus


def test_intro_starts_under_the_veil_without_a_still_frame():
    assert 'showIntroPoster(cachedIntro.poster_url || cachedIntro.still_url, false)' not in JS
    assert 'showIntroPoster(intro.poster_url || intro.still_url, false)' not in JS
    note = '0.4.14: no static still frame at Play: the dark veil holds until RENDERING_START'
    assert JS.count(note) == 2
    for at in [m.start() for m in re.finditer(re.escape(note), JS)]:
        tail = JS[at:at + 400]
        assert 'hideIntroPoster();' in tail and 'setVeil(true, false, true);' in tail
    first = JS[JS.index("if (player.phase === 'intro') {", JS.index('RENDERING_START') if 'RENDERING_START' in JS else 0):]
    assert 'setVeil(false, false, false);' in first[:1500]


def test_no_pictographs_in_tv_lite_sources():
    for text in (JS, CSS, HTML):
        assert not re.search('[\U0001F000-\U0001FFFF\uFE0F\u25A1]', text)


def test_clean_tv_title_in_node():
    if not shutil.which('node'):
        pytest.skip('node is not available')
    block = JS[JS.index('    var TV_TITLE_STRIP'):JS.index('    function movieCard(')]
    cases = ['Ёлки \U0001F384 2026', '\u2B50 Звёздные войны \u2B50\uFE0F', 'Титаник', 'Мама - \U0001F385', 'Dune: Part Two', '']
    script = block + '\nprocess.stdout.write(JSON.stringify(%s.map(cleanTvTitle)));' % json.dumps(cases, ensure_ascii=False)
    out = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=30, check=True).stdout
    assert json.loads(out) == ['Ёлки 2026', 'Звёздные войны', 'Титаник', 'Мама', 'Dune: Part Two', '']
    for line in ('title: cleanTvTitle(movie.title),', 'title: cleanTvTitle(series.title),', 'title: cleanTvTitle(item.title),',
                 "el('div', 'lite-cw-title', cleanTvTitle(entry.title) || 'Без названия')"):
        assert line in JS, line


def _node(script):
    if not shutil.which('node'):
        pytest.skip('node is not available')
    out = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_season_pager_logic_in_node():
    window = re.search(r'var SEASON_WINDOW = \d+;', JS).group(0)
    script = window + '\n' + _function('seasonPageStart') + '\n' + _function('pageSeasons') + '''
var seasons = []; for (var n = 1; n <= 12; n++) seasons.push(n);
var det = { ssStart: -1 }; var focus = [];
function seasonNumbers() { return seasons; }
function renderWatchCard(id) { focus.push(id); }
var out = { size: SEASON_WINDOW, pick8: seasonPageStart(seasons, 8, -1), pick1: seasonPageStart(seasons, 1, -1), keep: seasonPageStart(seasons, 8, 0) };
det.ssStart = out.pick1; pageSeasons(1); out.next1 = det.ssStart; pageSeasons(1); out.next2 = det.ssStart; pageSeasons(1); out.next3 = det.ssStart;
pageSeasons(-1); out.prev1 = det.ssStart; pageSeasons(-1); pageSeasons(-1); out.prev3 = det.ssStart; out.focus = focus;
process.stdout.write(JSON.stringify(out));
'''
    r = _node(script)
    w = r['size']
    assert 4 <= w <= 6
    assert r['pick8'] == (7 // w) * w and r['pick1'] == 0 and r['keep'] == 0
    last = (11 // w) * w
    assert r['next1'] == w and r['next2'] == min(2 * w, last) and r['next3'] == last
    assert r['prev1'] == max(0, last - w) and r['prev3'] == 0
    assert r['focus'][:3] == ['ss:next'] * 3 and r['focus'][3:] == ['ss:prev'] * 3


def test_portal_switch_never_collapses_the_sidebar_in_node():
    names = ('hasClass', 'addClass', 'removeClass', 'renderMenu', 'togglePortal')
    body = '\n'.join(_function(n) for n in names)
    view = JS[JS.index('    function switchView(viewName, keepMenu) {'):JS.index('    function applyFocus(skipScroll) {')]
    guard = "if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */"
    called = set(re.findall(r'\b([A-Za-z_$][\w$]*)\(', view + body)) - set(names) - {'switchView', 'function', 'if', 'for', 'while', 'return', 'switch'}
    called.add('$')
    stubs = '\n'.join('function %s() { return stub(\'%s\', arguments); }' % (n, n) for n in sorted(called))
    script = '''
function node(cls) { return { className: cls, children: [], querySelectorAll: function () { return []; } }; }
var dom = { 'lite-sidebar': node('lite-sidebar is-expanded'), 'lite-menu': node('') };
var log = []; var late = [];
var state = { mode: 'menu', view: 'home', menuIndex: 0, backTo: '' };
var portal = { mode: 'tg' };
var MENU_ITEMS = ['home'];
var api = new Proxy({}, { get: function () { return function () {}; } });
var movieCard, seriesCard, torrentCard;
function stub(name, args) {
    if (name === '$') return dom[args[0]] || node('');
    if (name === 'setPortalMode') { portal.mode = args[0]; return; }
    if (/^load/.test(name)) { late.push(function () { GUARD applyFocus(); }); return; }
    if (name === 'applyFocus') { if (state.mode === 'menu') renderMenu(); return; }
    if (name === 'openSearchView') { state.mode = args[0] ? 'menu' : 'search'; return; }
    return null;
}
'''.replace('GUARD', guard) + stubs.replace('function applyFocus() { return stub(\'applyFocus\', arguments); }', '') + '''
function applyFocus() { return stub('applyFocus', []); }
''' + view + body + '''
var _render = renderMenu;
renderMenu = function () { _render(); log.push(hasClass(dom['lite-sidebar'], 'is-expanded')); };
var runs = [];
['home', 'movies', 'series', 'genres', 'library', 'search'].forEach(function (v) {
    state.view = v; state.mode = 'menu'; log = []; late = [];
    togglePortal();
    var sync = log.slice();
    while (late.length) late.shift()();
    runs.push({ view: v, sync: sync, after: log.slice(sync.length), mode: state.mode, portal: portal.mode });
});
process.stdout.write(JSON.stringify(runs));
'''
    runs = _node(script)
    assert len(runs) == 6
    for run in runs:
        assert run['sync'] and all(run['sync']), run
        assert all(run['after']), run
        assert run['mode'] == 'menu', run
