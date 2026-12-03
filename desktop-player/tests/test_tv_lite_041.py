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
