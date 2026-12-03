"""Orsay tv-lite 0.4.2 (TZ_TV_PORTAL_ROUND2_042): audio popup, quality switch during preparation, focus, description card."""
import re
import shutil
import subprocess

import pytest

from kinosota_player import __version__
from kinosota_player.tv_bridge import ASSETS
from test_tv_bridge import _js_function

NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not installed')


def _read(name):
    return (ASSETS / name).read_text(encoding='utf-8')


def _css_block(css, selector):
    match = re.search(re.escape(selector) + r'\s*\{([^}]*)\}', css)
    assert match, selector
    return match.group(1)


def test_version_is_042():
    assert __version__ == '0.4.2'


# ------------------------------------------------------------- 1. audio popup --------------------------------
def test_audio_modal_is_above_the_details_sheet_and_the_player():
    css = _read('tv-lite.css')
    z = lambda sel: int(re.search(r'z-index:\s*(\d+)', _css_block(css, sel)).group(1))
    assert z('.lite-audio-modal') == 220
    assert z('.lite-audio-modal') > z('.lite-details') == 100
    assert z('.lite-audio-modal') > 200  # .lite-player
    assert z('.lite-audio-modal') < z('.lite-auth') and z('.lite-audio-modal') < z('.lite-toast')


def test_audio_popup_always_offers_the_chosen_release_and_catalogue_has_real_tracks():
    js = _read('tv-lite.js')
    opts = _js_function(js, 'audioOptions')
    assert 'if (sel && !tracks.length)' in opts and "kind: 'voice', source: sel" in opts
    open_fn = _js_function(js, 'openAudioModal')
    assert 'isTorrentCard(det.card) ? audioOptions() : catalogAudioOptions()' in open_fn
    assert "request('GET', '/movies/' + encodeURIComponent(id) + '/audio')" in js
    cat = _js_function(js, 'catalogAudioOptions')
    assert 'track_index' in cat and 'Встроенная звуковая дорожка' in cat
    choose = _js_function(js, 'chooseAudioOption')
    assert "option.kind === 'catalog'" in choose
    assert 'det.audioTrack !== null' in _js_function(js, 'playSelected')


# ------------------------------------------------------------- 2. quality switch -----------------------------
def test_prep_remembers_its_release_and_foreign_prep_is_dropped_on_every_choice():
    js = _read('tv-lite.js')
    assert 'sourceId: sel && sel.source_id ? sel.source_id : null' in _js_function(js, 'startTorrentPreparation')
    assert 'sourceId: sel && sel.source_id' in _js_function(js, 'resumeActivePrep')
    for name in ('selectQuality', 'selectLang', 'chooseAudioOption'):
        assert 'abandonForeignPrep(' in _js_function(js, name), name
    play = _js_function(js, 'playSelected')
    assert 'det.prep.sourceId !== wantId' in play and play.index('stopPrepPoll()') < play.index('startTorrentPreparation()')
    tick = _js_function(js, 'afterPrepTick')
    assert 'sel.source_id !== det.prep.sourceId' in tick  # a finished 2160p never starts a 1080p choice


@needs_node
def test_switching_2160_to_1080_stops_the_old_poll_and_prepares_the_new_release(tmp_path):
    js = _read('tv-lite.js')
    names = ['abandonForeignPrep', 'stopPrepPoll', 'playSelected']
    body = '\n'.join(_js_function(js, n) for n in names[:2])
    script = tmp_path / 'sw.js'
    play_src = _js_function(js, 'playSelected')
    script.write_text('"use strict";\n' + body + r'''
var det = { prep: { active: true, timer: null, token: 1, autoplay: true, prepared: {}, sourceId: 'S2160' } };
var cleared = 0;
function clearTimeout() { cleared += 1; }
var r1 = abandonForeignPrep({ source_id: 'S1080' });
var a = { stopped: r1, active: det.prep.active, cleared: cleared };
det.prep = { active: true, timer: null, token: 1, autoplay: true, prepared: {}, sourceId: 'S1080' };
var r2 = abandonForeignPrep({ source_id: 'S1080' });
det.prep = { active: true, timer: null, rebuild: true, prepared: {}, sourceId: 'S2160' };
var r3 = abandonForeignPrep({ source_id: 'S1080' });
console.log(JSON.stringify({ a: a, same: r2, samePrepActive: det.prep.active, rebuild: r3 }));
''', encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    import json
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res['a']['stopped'] is True and res['a']['active'] is False
    assert res['same'] is False and res['samePrepActive'] is True   # the same release keeps its poll
    assert res['rebuild'] is False                                     # a rebuild is never cancelled by a pill


# ------------------------------------------------------------- 3. double OK -------------------------------
def test_async_rerender_keeps_the_logical_focus_and_pointer_cannot_steal_it():
    js = _read('tv-lite.js')
    card = _js_function(js, 'renderWatchCard')
    assert 'var prevFocusId =' in card and 'if (!focusId && prevFocusId) focusId = prevFocusId;' in card
    move = _js_function(js, 'onPointerMove')
    assert 'pointer.keyAt < 700' in move and 'Math.abs(x - pointer.x) < 4' in move


# ------------------------------------------------------------- 4. description --------------------------------
def test_description_plate_arrow_and_scroll_exist_without_unsafe_css():
    css = _read('tv-lite.css')
    html = _read('index.html')
    plate = _css_block(css, '.lite-details-overview-card')
    assert 'rgba(8, 12, 20, 0.90)' in plate and 'rgba(255, 255, 255, 0.14)' in plate and 'border-radius: 14px' in plate and 'padding: 14px 18px' in plate
    text = _css_block(css, '.lite-details-overview')
    assert '#edf2f7' in text and 'font-size: 18px' in text and 'line-height: 26px' in text and '-webkit-line-clamp: 3' in text
    assert 'max-height: none' in _css_block(css, '.lite-details-overview.is-expanded')
    bare = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
    assert 'backdrop-filter' not in bare and 'var(' not in bare and 'clamp(' not in bare
    assert 'id="lite-act-overview"' in html and 'id="lite-details-overview-card"' in html
    assert 'id="lite-details-sheet"' in html and '-webkit-transition: -webkit-transform' in css
    js = _read('tv-lite.js')
    assert "'chevron-down'" in js and "'chevron-up'" in js
    card = _js_function(js, 'renderWatchCard')
    assert "id: 'overview'" in card
    # the overview row is the LAST row: the order of up / down is the visual order
    assert card.index('rows.push(lNodes)') < card.index("id: 'overview'")


@needs_node
def test_expanded_description_scrolls_by_steps_to_the_end_and_back(tmp_path):
    js = _read('tv-lite.js')
    fns = '\n'.join(_js_function(js, n) for n in ('detailsMaxScroll', 'applyDetailsScroll', 'scrollOverview', 'followDetailsFocus'))
    consts = 'var DETAILS_VIEW_H = 612; var DETAILS_SCROLL_STEP = 280;'
    script = tmp_path / 'scroll.js'
    script.write_text('"use strict";\n' + consts + r'''
var sheet = { style: {} };
var info = { offsetHeight: 1200 };
var card = { offsetTop: 700, offsetHeight: 400 };
var document = { getElementById: function (id) { return id === 'lite-details-sheet' ? sheet : (id === 'lite-details-info' ? info : null); } };
function $(id) { return id === 'lite-details-overview-card' ? card : null; }
var det = { rows: [[{ id: 'back' }], [{ id: 'play' }], [{ id: 'overview' }]], row: 2, col: 0, scrollY: 0, overviewExpanded: true };
''' + fns + r'''
var seen = [];
followDetailsFocus(); seen.push(det.scrollY);
var guard = 0;
while (scrollOverview(1) && guard++ < 20) seen.push(det.scrollY);
var atEnd = det.scrollY; var max = detailsMaxScroll();
var back = []; guard = 0;
while (scrollOverview(-1) && guard++ < 20) back.push(det.scrollY);
det.row = 1; followDetailsFocus();
console.log(JSON.stringify({ seen: seen, atEnd: atEnd, max: max, back: back, top: det.scrollY, tr: sheet.style.transform }));
''', encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    import json
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res['atEnd'] == res['max'] == 588           # the very last line of the text is reachable
    assert res['seen'][0] > 0 and res['seen'] == sorted(res['seen'])
    assert res['back'][-1] == 0 and res['top'] == 0 and res['tr'] == 'translate3d(0, 0px, 0)'
