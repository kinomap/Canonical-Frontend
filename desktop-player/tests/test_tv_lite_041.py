"""Orsay tv-lite 0.4.1 (TZ_TV_PORTAL_UX_SEARCH_ISOLATION_041): no emoji, readable buttons, live progress."""
import html as htmllib
import json
import re
import shutil
import subprocess

import pytest

from kinosota_player.tv_bridge import ASSETS
from test_tv_bridge import _js_function

NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not installed')


def _read(name):
    return (ASSETS / name).read_text(encoding='utf-8')


def _run_async_js(tmp_path, prelude, names, body):
    """Like test_tv_bridge._run_js, but `body` may `await` (it runs inside an async function)."""
    source = _read('tv-lite.js')
    script = tmp_path / 'tvlite041.js'
    script.write_text(
        '"use strict";\n' + prelude + '\n' + '\n'.join(_js_function(source, n) for n in names)
        + '\nvar out = {};\n(async function () {\n' + body + '\nconsole.log(JSON.stringify(out));\n})().catch(function (e) { console.error(e); process.exit(1); });\n',
        encoding='utf-8')
    result = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


# ---------------------------------------------------------------- 0 emoji ---------------------------------
@needs_node
@pytest.mark.parametrize('name', ['index.html', 'tv-lite.js', 'tv-lite.css'])
def test_no_emoji_anywhere_in_tv_lite(tmp_path, name):
    """Samsung Orsay fonts draw every emoji as an empty box: not one may be left (HTML entities are decoded first)."""
    text = _read(name)
    if name == 'index.html':
        text = htmllib.unescape(text)
    probe = tmp_path / 'probe.js'
    probe.write_text(
        'const fs = require("fs"); const t = fs.readFileSync(process.argv[2], "utf8").replace(/[\\u2605\\u275a]/g, "");'
        'const found = []; for (const m of t.matchAll(/\\p{Extended_Pictographic}|[\\u{1F1E6}-\\u{1F1FF}]/gu)) found.push(m[0] + " U+" + m[0].codePointAt(0).toString(16));'
        'console.log(JSON.stringify(found));', encoding='utf-8')
    sample = tmp_path / 'sample.txt'
    sample.write_text(text, encoding='utf-8')
    result = subprocess.run([NODE, str(probe), str(sample)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == [], name


def test_flags_are_inline_svg_for_ru_ua_en_and_und_has_none():
    js = _read('tv-lite.js')
    shapes = js[js.index('var FLAG_SHAPES = {'):js.index('function langFlagNode')]
    for code in ('ru', 'ua', 'en'):
        assert re.search(r"\b%s: '<svg class=\"lite-flag lite-flag-%s\" [^']*width=\"27\" height=\"18\"" % (code, code), shapes), code
    assert "flag: '" not in js and 'und:' not in shapes
    langs = js[js.index('var LANGS = ['):js.index('];', js.index('var LANGS = ['))]
    assert "label: 'RU'" in langs and "label: 'UA'" in langs and "label: 'EN'" in langs
    assert "label: 'UND'" in js
    pills = _js_function(js, 'renderWatchCard')
    assert 'langFlagNode(langs[l].code)' in pills and "iconNode('speaker', 18)" in pills
    css = _read('tv-lite.css')
    flag = css[css.index('.lite-flag {'):css.index('}', css.index('.lite-flag {'))]
    assert 'width: 27px' in flag and 'height: 18px' in flag


# ---------------------------------------------------------------- readable buttons -------------------------
def test_details_buttons_carry_a_visible_text_and_a_vector_icon():
    html = _read('index.html')
    for ident, text in (('lite-act-play', 'Смотреть'), ('lite-act-fav', 'В Кинотеку'), ('lite-act-rebuild', 'Пересобрать источник')):
        node = html[html.index('id="%s"' % ident):]
        node = node[:node.index('</span></span>') + len('</span></span>')]
        assert '<svg' in node and text in node, ident
    assert 'lite-btn-icon' not in html[html.index('id="lite-act-fav"'):html.index('id="lite-details-selected"')]
    js = _read('tv-lite.js')
    watch = _js_function(js, 'renderWatchCard')
    assert "'В Кинотеке' : 'В Кинотеку'" in watch
    assert "'Пересобираем…' : 'Пересобрать источник'" in watch
    assert 'Нажмите «Пересобрать источник»' in watch
    css = _read('tv-lite.css')
    assert '.lite-watch-actions .lite-btn-labeled' in css
    # WebKit 537 (Orsay): the new rules use fixed px, no var() / clamp() / min()
    block = css[css.index('/* 0.4.1: vector icons and flags'):css.index('.lite-search-input')]
    assert 'var(' not in block and 'clamp(' not in block and 'min(' not in block


# ---------------------------------------------------------------- live progress ----------------------------
PRELUDE = '''
var PREP_STATUS_STAGE = { queued: 'queued', searching: 'searching', checking: 'checking', loading: 'checking' };
var PREP_POLL_MS = 2500;
var REBUILD_TEXT = { rebuilding: 'R', cooldown: 'C', busy: 'B', no_source: 'N' };
var log = [], toasts = [];
function toast(t) { toasts.push(t); }
function renderWatchCard() { log.push('render'); }
function isTorrentCard() { return true; }
var det = { token: 7, card: { play: { kind: 'movie', id: 550 } }, tmdb: 550, tmdbKind: 'movie', busy: false, selected: null, view: null,
  sources: [], prep: { active: false, timer: null, token: -1, autoplay: false, rebuild: false, prepared: {} } };
function stopPrepPoll() { log.push('stop'); det.prep = { active: false, timer: null, token: -1, autoplay: false, rebuild: false, prepared: {} }; }
function schedulePrepPoll() { log.push('poll'); }
var answer = null;
var api = { torrentRebuild: function () { return Promise.resolve(answer); } };
function applySources(view) { det.view = view; det.sources = view.sources || []; det.selected = det.sources[0] || null; }
'''


@needs_node
@pytest.mark.parametrize('outcome', ['rebuilding', 'busy', 'cooldown'])
def test_rebuild_opens_the_bar_at_once_and_keeps_polling_while_the_server_builds(tmp_path, outcome):
    out = _run_async_js(tmp_path, PRELUDE, ['prepStageOf', 'viewIsBusy', 'rebuildSelected'], '''
answer = { rebuild: %r, rebuilding: %s, sources: [{ source_id: 'a', state: 'loading', progress: 0.3 }], status: { status: 'loading', progress: 30 } };
rebuildSelected();
out.openedAtOnce = det.prep.active && det.prep.rebuild === true && det.prep.autoplay === false;
out.busyFlag = det.busy;
await new Promise(function (r) { setTimeout(r, 5); });
out.active = det.prep.active; out.log = log; out.toasts = toasts; out.busyAfter = det.busy;
''' % (outcome, 'true' if outcome == 'rebuilding' else 'false'))
    assert out['openedAtOnce'] and out['busyFlag'] is True and out['busyAfter'] is False
    assert out['active'] is True and out['log'].count('poll') == 1 and out['log'][:2] == ['stop', 'render']
    assert 'stop' not in out['log'][1:]


@needs_node
@pytest.mark.parametrize('outcome', ['busy', 'cooldown', 'no_source'])
def test_rebuild_with_nothing_running_stops_the_bar_and_says_why(tmp_path, outcome):
    out = _run_async_js(tmp_path, PRELUDE, ['prepStageOf', 'viewIsBusy', 'rebuildSelected'], '''
answer = { rebuild: %r, rebuilding: false, sources: [{ source_id: 'a', state: 'ready' }], status: { status: 'playable', progress: 100 } };
rebuildSelected();
await new Promise(function (r) { setTimeout(r, 5); });
out.active = det.prep.active; out.log = log; out.toasts = toasts;
''' % outcome)
    assert out['active'] is False and 'poll' not in out['log']
    assert out['toasts'][-1] == {'busy': 'B', 'cooldown': 'C', 'no_source': 'N'}[outcome]


@needs_node
def test_rebuild_failure_closes_the_bar(tmp_path):
    out = _run_async_js(tmp_path, PRELUDE.replace('return Promise.resolve(answer);', 'return Promise.reject({ status: 500 });'),
                        ['prepStageOf', 'viewIsBusy', 'rebuildSelected'], '''
rebuildSelected();
await new Promise(function (r) { setTimeout(r, 5); });
out.active = det.prep.active; out.busy = det.busy; out.toast = toasts[toasts.length - 1];
''')
    assert out['active'] is False and out['busy'] is False and 'Не удалось' in out['toast']


@needs_node
@pytest.mark.parametrize('view,expected', [
    ({'sources': [{'state': 'loading'}], 'status': {'status': 'loading'}}, True),
    ({'sources': [{'state': 'queued'}]}, True),
    ({'sources': [], 'discovering': True}, True),
    ({'sources': [{'state': 'ready'}], 'rebuilding': True}, True),
    ({'sources': [{'state': 'ready'}], 'status': {'status': 'queued'}}, True),
    ({'sources': [{'state': 'ready'}], 'status': {'status': 'playable'}}, False),
    ({'sources': []}, False),
])
def test_a_title_already_being_prepared_on_the_server_is_detected(tmp_path, view, expected):
    out = _run_async_js(tmp_path, PRELUDE, ['prepStageOf', 'viewIsBusy'], 'out.busy = viewIsBusy(%s);' % json.dumps(view))
    assert out['busy'] is expected


@needs_node
def test_opening_an_active_title_starts_the_bar_and_the_poll_without_autoplay(tmp_path):
    names = ['prepStageOf', 'viewIsBusy', 'resumeActivePrep']
    busy = _run_async_js(tmp_path, PRELUDE, names, '''
det.view = { sources: [{ source_id: 'a', state: 'loading', progress: 0.4 }], status: { status: 'loading' } };
det.selected = det.view.sources[0];
resumeActivePrep(); resumeActivePrep();
out.active = det.prep.active; out.autoplay = det.prep.autoplay; out.rebuild = det.prep.rebuild; out.log = log;
''')
    assert busy['active'] is True and busy['autoplay'] is False and busy['rebuild'] is False
    assert busy['log'].count('poll') == 1  # a second call while polling does nothing
    idle = _run_async_js(tmp_path, PRELUDE, names, '''
det.view = { sources: [{ source_id: 'a', state: 'ready' }], status: { status: 'playable' } };
det.selected = det.view.sources[0];
resumeActivePrep();
out.active = det.prep.active; out.log = log;
''')
    assert idle['active'] is False and idle['log'] == []
    rebuilding = _run_async_js(tmp_path, PRELUDE, names, '''
det.view = { sources: [{ source_id: 'a', state: 'ready' }], rebuilding: true };
det.selected = det.view.sources[0];
resumeActivePrep();
out.rebuild = det.prep.rebuild; out.active = det.prep.active;
''')
    assert rebuilding['active'] is True and rebuilding['rebuild'] is True


def test_polling_is_resumed_on_open_and_on_quality_voice_season_episode_changes():
    js = _read('tv-lite.js')
    assert 'applySources(view); resumeActivePrep();' in _js_function(js, 'openDetailsModal')
    for name in ('selectQuality', 'selectLang', 'selectSeason', 'selectEpisode'):
        assert 'resumeActivePrep();' in _js_function(js, name), name
    tick = _js_function(js, 'afterPrepTick')
    assert 'selectedIsReady(sel) && !(det.prep.rebuild && det.view && det.view.rebuilding)' in tick
    assert "toast('Подобран новый источник: ' + qualityLabel(sel))" in tick
    play = _js_function(js, 'playSelected')
    assert 'if (!det.prep.rebuild) det.prep.autoplay = true;' in play
    assert 'var PREP_POLL_MS = 2500;' in js


def test_the_bar_takes_the_live_percent_of_the_loading_release():
    js = _read('tv-lite.js')
    percent = _js_function(js, 'prepPercent')
    assert "sel.state === 'loading' && typeof sel.progress === 'number'" in percent
    assert 'sel.progress * (sel.progress > 1 ? 1 : 100)' in percent
    bar = _js_function(js, 'renderPrepBar')
    assert 'prepPercent(status, sel)' in bar and "PREP_STAGE_LABELS.checking" in bar


# ---------------------------------------------------------------- Kinoteka: catalogue (Telegram) vs torrents --
UUID_A = '11111111-1111-4111-8111-111111111111'
FLAG_PRELUDE = '''
var CATALOG_KEY_PREFIX = 'catalog:';
var UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
var MEMBERSHIP_CHUNK = 60, CATALOG_MEMBERSHIP_CHUNK = 40;
var libraryFlags = { nodes: {}, saved: {}, asked: {}, busy: {}, owner: 'tok' };
function readToken() { return 'tok'; }
function addClass() {} function removeClass() {}
var det = { card: null }, state = { view: 'home', detailsOpen: false, mode: 'browse', rows: [] };
var requests = [], saved = {};
function setLibrarySaved(key, value) { saved[key] = value; libraryFlags.saved[key] = value; libraryFlags.asked[key] = true; }
var api = {
  favoriteState: function (wire, source) { requests.push({ count: wire.split(',').length, chars: wire.length, source: source || '', first: wire.split(',')[0] }); return Promise.resolve({ saved: [wire.split(',')[0]] }); }
};
'''


def test_chunks_of_the_catalogue_membership_stay_below_the_2000_characters_of_the_backend():
    js = _read('tv-lite.js')
    assert 'var CATALOG_MEMBERSHIP_CHUNK = 40;' in js and 'var MEMBERSHIP_CHUNK = 60;' in js
    assert 40 * len('series:' + UUID_A) + 39 <= 2000


@needs_node
def test_catalogue_and_torrent_flags_have_separate_keys_sources_and_chunks(tmp_path):
    cards = ['{ lib: catalogRefOf(%r, %r) }' % ('series' if i % 2 else 'movie', '%08d-1111-4111-8111-111111111111' % i) for i in range(90)]
    cards += ['{ lib: libraryRefOf("movie", %d) }' % (500 + i) for i in range(70)]
    out = _run_async_js(tmp_path, FLAG_PRELUDE, ['refKey', 'catalogRefOf', 'libraryRefOf', 'libraryKeyOf', 'libraryOwnerCheck', 'askMembership', 'askMembershipGroup', 'syncLibraryFlags'], '''
var cards = [%s];
out.keys = [libraryKeyOf(cards[0]), libraryKeyOf(cards[1]), libraryKeyOf(cards[90])];
out.notUuid = catalogRefOf('movie', 'm1'); out.badTmdb = libraryRefOf('movie', 'abc');
syncLibraryFlags(cards);
await new Promise(function (r) { setTimeout(r, 10); });
out.requests = requests; out.savedKeys = Object.keys(saved).sort();
''' % ',\n'.join(cards))
    assert out['keys'] == ['catalog:movie:00000000-1111-4111-8111-111111111111', 'catalog:series:00000001-1111-4111-8111-111111111111', 'movie:500']
    assert out['notUuid'] is None and out['badTmdb'] is None
    catalogue = [r for r in out['requests'] if r['source'] == 'catalog']
    torrent = [r for r in out['requests'] if r['source'] == '']
    assert sorted(r['count'] for r in catalogue) == [10, 40, 40] and all(r['chars'] < 2000 for r in catalogue)
    assert sorted(r['count'] for r in torrent) == [10, 60]
    assert all(not r['first'].startswith('catalog:') for r in catalogue)  # the wire carries kind:uuid, the cache key has the prefix
    assert any(k.startswith('catalog:movie:') for k in out['savedKeys']) and 'movie:500' in out['savedKeys']


@needs_node
def test_toggle_in_the_catalogue_kinoteka_uses_the_uuid_route_and_not_the_torrent_one(tmp_path):
    prelude = '''
var calls = [], toasts = [];
function toast(t) { toasts.push(t); }
function readToken() { return 'tok'; }
function addClass() {} function removeClass() {}
var CATALOG_KEY_PREFIX = 'catalog:';
var UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
var det = { card: null }, state = { view: 'home', detailsOpen: false, mode: 'browse', rows: [] };
var libraryFlags = { nodes: {}, saved: {}, asked: {}, busy: {}, owner: 'tok' };
var api = {
  favoriteAdd: function (kind, id, source) { calls.push('PUT ' + (source || 'torrent') + ' ' + kind + ' ' + id); return Promise.resolve({ saved: true }); },
  favoriteRemove: function (kind, id, source) { calls.push('DELETE ' + (source || 'torrent') + ' ' + kind + ' ' + id); return Promise.resolve({ saved: false }); }
};
function renderWatchCard() {} function loadLibraryView() {}
'''
    out = _run_async_js(tmp_path, prelude, ['refKey', 'catalogRefOf', 'libraryRefOf', 'detLibRef', 'libraryOwnerCheck', 'setLibrarySaved', 'libraryChanged', 'toggleLibrary'], '''
var tg = catalogRefOf('series', %r), tor = libraryRefOf('tv', 1399);
toggleLibrary(tg); await new Promise(function (r) { setTimeout(r, 5); });
toggleLibrary(tg); await new Promise(function (r) { setTimeout(r, 5); });
toggleLibrary(tor); await new Promise(function (r) { setTimeout(r, 5); });
out.calls = calls; out.saved = libraryFlags.saved;
''' % UUID_A)
    assert out['calls'] == ['PUT catalog series ' + UUID_A, 'DELETE catalog series ' + UUID_A, 'PUT torrent tv 1399']
    assert out['saved'] == {'catalog:series:' + UUID_A: False, 'tv:1399': True}  # one never overwrites the other


def test_api_urls_of_the_two_kinotekas():
    js = _read('tv-lite.js')
    assert "'/account/library/' + (source === 'catalog' ? 'catalog/' : '') + kind + '/' + encodeURIComponent(id)" in js
    assert "'/account/library/membership?' + (source === 'catalog' ? 'source=catalog&' : '') + 'keys='" in js
    assert "(source === 'catalog' ? '&source=catalog' : '')" in js
    assert "'/torrents/catalog?kind=' + (kind === 'tv' ? 'tv' : 'movie') + '&page=1&q=' + encodeURIComponent(String(q || '').slice(0, 120))" in js


def test_library_view_follows_the_portal_mode():
    js = _read('tv-lite.js')
    view = _js_function(js, 'loadLibraryView')
    assert "var apiKind = libraryView.kind === 'tv' && catalogMode ? 'series' : libraryView.kind;" in view  # kind=tv would be a 422 for source=catalog
    assert "api.library(apiKind, libraryView.sort, catalogMode ? 'catalog' : 'torrent')" in view
    assert "list[i] && list[i].type === 'series' ? seriesCard(list[i]) : movieCard(list[i])" in view and ': torrentCard(list[i])' in view
    assert "'Кинотека · ' + portalLabel()" in view
    assert 'counts.series != null ? counts.series : counts.tv' in _js_function(js, 'libraryCount')
    # an empty Kinoteka leads to the films of the SAME portal
    assert "state.menuIndex = MENU_ITEMS.indexOf('movies');" in js


# ---------------------------------------------------------------- portal isolation -------------------------
def test_switch_view_keeps_every_entry_inside_the_active_portal():
    js = _read('tv-lite.js')
    view = _js_function(js, 'switchView')
    assert "if (viewName === 'home') setPortalMode('tg');" in view and "else if (viewName === 'torrents') setPortalMode('torrents');" in view
    assert "' · ' + portalLabel()" in view  # the header names the active portal
    assert "if (portal.mode === 'torrents') loadCatalogGrid('torrents', 'Торрент-фильмы', api.torrents, torrentCard, true);" in view
    assert "if (portal.mode === 'torrents') loadCatalogGrid('torrents', 'Торрент-сериалы', api.torrentsTv, torrentCard, true);" in view
    assert 'sessionStorage' in _js_function(js, 'readPortalMode') and 'var PORTAL_KEY' in js


def test_telegram_home_hero_is_a_catalogue_title_and_requests_nothing_torrent():
    js = _read('tv-lite.js')
    home = _js_function(js, 'loadHome')
    assert 'api.spotlight' not in home and 'torrentCard' not in home and 'api.torrentGenres' not in home
    assert 'settleAll([api.home()])' in home and 'catalogCard(heroItem)' in home
    assert 'home.hero || (home.popular && home.popular[0]) || (home.newest && home.newest[0])' in home
    enrich = _js_function(js, 'enrichCatalogHero')
    assert 'api.seriesDetail(card.play.id)' in enrich and 'api.movieDetail(card.play.id)' in enrich
    assert 'var HERO_ENRICH_MS = 1500;' in js and 'HERO_ENRICH_MS' in home


def test_torrent_front_page_has_the_chip_row_and_all_chips_stay_in_the_torrent_portal():
    js = _read('tv-lite.js')
    assert '], true);' in _js_function(js, 'loadTorrentHome')  # with the chip row
    chips = js[js.index('var TORRENT_QUICK_CATEGORIES = ['):js.index('var QUICK_GENRE_NAMES')]
    for label in ('Популярное', 'Новинки', 'Фильмы', 'Сериалы', 'Боевик', 'Комедия', 'Фантастика', 'Ужасы', 'Триллер', 'Все жанры'):
        assert "label: '%s'" % label in chips, label
    for genre_id in ('28', '35', '878', '27', '53'):
        assert 'id: %s,' % genre_id in chips
    quick = _js_function(js, 'openTorrentQuickCategory')
    for forbidden in ('api.movies', 'api.series', 'api.genreContent', 'movieCard', 'seriesCard', 'catalogCard'):
        assert forbidden not in quick, forbidden
    assert "if (portal.mode === 'torrents') { openTorrentQuickCategory(id); return; }" in _js_function(js, 'openQuickCategory')
    assert "portal.mode === 'torrents' ? TORRENT_QUICK_CATEGORIES : QUICK_CATEGORIES" in _js_function(js, 'renderQuickRow')


@needs_node
def test_torrent_genres_merge_movies_and_series_by_name(tmp_path):
    prelude = '''
var api = { torrentGenreList: function (kind) { return Promise.resolve({ items: kind === 'movie' ? [{ id: 28, name: 'Боевик' }, { id: 18, name: 'Драма' }] : [{ id: 18, name: 'драма' }, { id: 10765, name: 'NF' }] }); } };
var settleAll = function (ps) { return Promise.all(ps.map(function (p) { return p.then(function (v) { return { ok: true, value: v }; }, function (e) { return { ok: false, error: e }; }); })); };
'''
    out = _run_async_js(tmp_path, prelude, ['loadTorrentGenreTiles'], 'out.tiles = await loadTorrentGenreTiles();')
    assert [(t['name'], t['torrentGenre']) for t in out['tiles']] == [
        ('Боевик', {'movie': 28, 'tv': 0}), ('Драма', {'movie': 18, 'tv': 18}), ('NF', {'movie': 0, 'tv': 10765})]
    js = _read('tv-lite.js')
    assert "portal.mode === 'torrents' ? loadTorrentGenreTiles() : api.genres()" in _js_function(js, 'loadGenresView')
    assert "loadCatalogGrid('torrents', 'Жанр: ' + chosen.name, torrentGenreFetch(chosen.torrentGenre), torrentCard);" in _js_function(js, 'onBrowseKey')


# ---------------------------------------------------------------- search from the 1st character -----------
SEARCH_PRELUDE = '''
var SEARCH_DEBOUNCE = 0, searchTimer = null, searchGen = 0;
var portal = { mode: 'torrents' };
var state = { searchQuery: '', searchCards: [], searchNodes: [], resIndex: 0 };
var nodes = {};
function $(id) { return nodes[id] || (nodes[id] = { id: id, text: '', children: [], innerHTML: '', appendChild: function (c) { this.children.push(c); } }); }
function setText(n, t) { n.text = t; }
function clip(t) { return t; }
function el(tag, cls, text) { return { tag: tag, cls: cls, text: text || '', children: [], appendChild: function (c) { this.children.push(c); } }; }
function mapList(list, mapper) { var out = []; for (var i = 0; i < list.length; i++) out.push(mapper(list[i])); return out; }
function torrentCard(i) { return { title: i.title, src: 'torrent' }; }
function movieCard(x) { return { title: x.title, src: 'catalog' }; }
function seriesCard(x) { return { title: x.title, src: 'catalog' }; }
function syncLibraryFlags() {} function posterNode() { return el('div'); } function scheduleLazy() {}
var settleAll = function (ps) { return Promise.all(ps.map(function (p) { return p.then(function (v) { return { ok: true, value: v }; }, function (e) { return { ok: false, error: e }; }); })); };
var calls = [], slow = {};
var api = {
  search: function (q) { calls.push(['search', q]); return Promise.resolve({ items: [{ type: 'movie', title: 'TG ' + q }] }); },
  torrentsSearch: function (kind, q) {
    calls.push(['torrents', kind, q]);
    var answer = { items: [{ kind: kind, tmdb_id: kind === 'tv' ? 2 : 1, title: q + '-' + kind }], interpreted_as: kind === 'movie' && q === 'dyavol' ? 'дьявол' : '' };
    return new Promise(function (r) { setTimeout(function () { r(answer); }, slow[q] || 0); });
  }
};
var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
'''
SEARCH_FUNCS = ['interleaveLists', 'searchTorrents', 'performSearch']


@needs_node
def test_torrent_search_starts_from_one_character_asks_movies_and_series_and_reports_the_reading(tmp_path):
    out = _run_async_js(tmp_path, SEARCH_PRELUDE, SEARCH_FUNCS, '''
state.searchQuery = 'dyavol'; performSearch(); await sleep(30);
out.calls = calls.slice(0); out.cards = state.searchCards.map(function (c) { return c.title + '/' + c.src; });
out.note = $('lite-search-note').text;
calls.length = 0; state.searchQuery = 'd'; performSearch(); await sleep(30);
out.oneChar = calls.slice(0);
''')
    assert sorted(map(tuple, out['calls'])) == [('torrents', 'movie', 'dyavol'), ('torrents', 'tv', 'dyavol')]
    assert out['cards'] == ['dyavol-movie/torrent', 'dyavol-tv/torrent']  # interleaved, torrent cards only
    assert out['note'] == 'Ищем «дьявол»'
    assert sorted(map(tuple, out['oneChar'])) == [('torrents', 'movie', 'd'), ('torrents', 'tv', 'd')]


@needs_node
def test_telegram_search_never_touches_the_torrent_catalogue(tmp_path):
    out = _run_async_js(tmp_path, SEARCH_PRELUDE.replace("mode: 'torrents'", "mode: 'tg'"), SEARCH_FUNCS, '''
state.searchQuery = 'x'; performSearch(); await sleep(30);
out.calls = calls; out.cards = state.searchCards.map(function (c) { return c.title + '/' + c.src; });
''')
    assert out['calls'] == [['search', 'x']] and out['cards'] == ['TG x/catalog']


@needs_node
def test_a_stale_search_answer_never_replaces_a_newer_one(tmp_path):
    out = _run_async_js(tmp_path, SEARCH_PRELUDE, SEARCH_FUNCS, '''
slow['d'] = 40;
state.searchQuery = 'd'; performSearch(); await sleep(5);
state.searchQuery = 'dy'; performSearch(); await sleep(80);
out.cards = state.searchCards.map(function (c) { return c.title; });
''')
    assert out['cards'] == ['dy-movie', 'dy-tv']


def test_search_debounce_is_short_and_the_note_exists():
    js, html, css = _read('tv-lite.js'), _read('index.html'), _read('tv-lite.css')
    debounce = int(re.search(r'var SEARCH_DEBOUNCE = (\d+);', js).group(1))
    assert 200 <= debounce <= 250
    assert 'id="lite-search-note"' in html and '.lite-search-note {' in css
    assert 'q.trim().length' not in js  # no minimum length: a request from the first typed character
