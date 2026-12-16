"""Orsay tv-lite 0.4.2 (TZ_TV_PORTAL_ROUND2_042): audio popup, quality switch during preparation, focus, description card."""
import json
import re
import shutil
import subprocess

import pytest

from kinosota_player import __version__
from kinosota_player.tv_bridge import ASSETS
from test_tv_bridge import _js_function

NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not installed')

# 0.4.7 (TZ 057): the in-player «Аудио» popup may blur only inside this @supports block — WebKit 537 (Orsay)
# knows neither @supports nor backdrop-filter and skips the whole block, so it keeps the solid rgba plate.
BLUR_SUPPORTS = '@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {'


def _without_blur_supports(css):
    out = css
    while BLUR_SUPPORTS in out:
        start = out.index(BLUR_SUPPORTS)
        depth = 0
        for pos in range(start + len(BLUR_SUPPORTS) - 1, len(out)):
            if out[pos] == '{':
                depth += 1
            elif out[pos] == '}':
                depth -= 1
                if depth == 0:
                    out = out[:start] + out[pos + 1:]
                    break
        else:
            raise AssertionError('unbalanced @supports block')
    return out


def _read(name):
    return (ASSETS / name).read_text(encoding='utf-8')


def _css_block(css, selector):
    match = re.search(re.escape(selector) + r'\s*\{([^}]*)\}', css)
    assert match, selector
    return match.group(1)


def test_version_is_042():
    assert __version__ == '0.4.10'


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
    # 0.4.7 (TZ 057): blur only inside the @supports block of the in-player audio popup (WebKit 537 skips it)
    assert 'var(' not in bare and 'clamp(' not in bare
    assert 'backdrop-filter' not in _without_blur_supports(bare)
    supports = bare[bare.index(BLUR_SUPPORTS):]
    assert '.lite-track-card' in supports[:400] and 'blur(18px)' in supports[:400]
    assert 'backdrop-filter' not in _css_block(css, '.lite-track-card') and 'rgba(15, 23, 42, 0.8)' in _css_block(css, '.lite-track-card')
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


# ------------------------------------------------------------- review fixes (3 small points) --------------
@needs_node
def test_abandon_drops_the_early_discover_phase_too_and_audio_choice_resumes_a_busy_release(tmp_path):
    js = _read('tv-lite.js')
    body = '\n'.join(_js_function(js, n) for n in ('abandonForeignPrep', 'stopPrepPoll'))
    script = tmp_path / 'discover.js'
    script.write_text('"use strict";\n' + body + r"""
var det = { prep: { active: true, timer: null, token: 1, autoplay: true, prepared: {}, sourceId: null } };
function clearTimeout() {}
var r1 = abandonForeignPrep({ source_id: 'S1080' });
var a = { dropped: r1, active: det.prep.active };
det.prep = { active: true, timer: null, prepared: {}, sourceId: 'S1080' };
var same = abandonForeignPrep({ source_id: 'S1080' });
console.log(JSON.stringify({ a: a, same: same, stillActive: det.prep.active }));
""", encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    import json
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res['a'] == {'dropped': True, 'active': False} and res['same'] is False and res['stillActive'] is True
    choose = _js_function(js, 'chooseAudioOption')
    assert choose.index('abandonForeignPrep(') < choose.index('resumeActivePrep();')
    assert '!p.sourceId' not in _js_function(js, 'abandonForeignPrep')


@needs_node
def test_a_description_taller_than_the_screen_is_read_from_its_first_line(tmp_path):
    js = _read('tv-lite.js')
    fns = '\n'.join(_js_function(js, n) for n in ('detailsMaxScroll', 'applyDetailsScroll', 'scrollOverview', 'followDetailsFocus'))
    script = tmp_path / 'tall.js'
    script.write_text('"use strict";\nvar DETAILS_VIEW_H = 612; var DETAILS_SCROLL_STEP = 280;' + r"""
var sheet = { style: {} };
var info = { offsetHeight: 1500 };
var card = { offsetTop: 300, offsetHeight: 1100 };   /* the expanded card alone is taller than the 612 px window */
var document = { getElementById: function (id) { return id === 'lite-details-sheet' ? sheet : (id === 'lite-details-info' ? info : null); } };
function $(id) { return id === 'lite-details-overview-card' ? card : null; }
var det = { rows: [[{ id: 'play' }], [{ id: 'overview' }]], row: 1, col: 0, scrollY: 0, overviewExpanded: true };
""" + fns + r"""
followDetailsFocus();
var first = det.scrollY;                       /* card top (300) - 24 margin: the first lines stay visible */
var steps = [];
var guard = 0;
while (scrollOverview(1) && guard++ < 20) steps.push(det.scrollY);
det.overviewExpanded = false; det.scrollY = 0; card.offsetHeight = 200;   /* a short collapsed card still scrolls just enough */
followDetailsFocus();
console.log(JSON.stringify({ first: first, steps: steps, max: detailsMaxScroll(), collapsed: det.scrollY }));
""", encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    import json
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res['first'] == 276                      # not 1100+300-612+16 = 804: no jump to the bottom
    assert res['steps'][-1] == res['max'] == 888    # ... and ↓ still pages down to the very end
    assert res['collapsed'] == 0 or res['collapsed'] <= 276


@needs_node
@pytest.mark.parametrize('text,overflow,expected', [
    ('short', 0, False),
    ('x' * 201, 0, True),
    ('a\nb\nc\nd\ne', 0, True),        # more than 3 line breaks
    ('a\nb\nc', 0, False),
    ('short but wraps', 40, True),         # real overflow: scrollHeight > clientHeight
])
def test_description_arrow_for_long_multiline_or_really_overflowing_text(tmp_path, text, overflow, expected):
    js = _read('tv-lite.js')
    script = tmp_path / 'arrow.js'
    script.write_text('"use strict";\nvar OVERVIEW_PREVIEW_CHARS = 200;\nvar TEXT = ' + json.dumps(text) + ';\nvar OVERFLOW = ' + str(overflow) + ';' + r"""
var body = { scrollHeight: 78 + OVERFLOW, clientHeight: 78 };
var cardNode = {}; var toggleNode = {};
function $(id) { return id === 'lite-details-overview-card' ? cardNode : (id === 'lite-act-overview' ? toggleNode : (id === 'lite-details-overview' ? body : { })); }
function show() {} function hide() {} function addClass() {} function removeClass() {} function setIcon() {} function setText() {}
var det = { info: { overview: TEXT }, overviewExpanded: false, overviewCanToggle: false };
""" + _js_function(js, 'renderOverviewCard') + r"""
var node = renderOverviewCard();
console.log(JSON.stringify({ can: det.overviewCanToggle, row: node === toggleNode }));
""", encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    import json as _json
    res = _json.loads(out.stdout.strip().splitlines()[-1])
    assert res == {'can': expected, 'row': expected}
