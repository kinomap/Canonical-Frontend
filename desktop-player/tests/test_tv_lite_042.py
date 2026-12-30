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
    assert __version__ == '0.4.16'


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


# ------------------------------------------------------------- 4. description --------------------------------
# 0.4.13 (TZ tv-lite redesign §2.3): the 0.4.2 «description plate + arrow» became section 2 of the details card:
# the double chevron under screen 1 leads to the whole description and the facts; the Orsay-safe CSS rules stay.
MORE_FNS = ('detailsMaxScroll', 'applyDetailsScroll', 'detailsFocusId', 'scrollOverview', 'followDetailsFocus')


def _more_vm(tmp_path, more_h, body, hidden=False):
    js = _read('tv-lite.js')
    for name, value in (('DETAILS_VIEW_H', 720), ('DETAILS_MORE_TOP', 720), ('DETAILS_SCROLL_STEP', 280)):
        assert 'var %s = %d;' % (name, value) in js, name
    fns = '\n'.join(_js_function(js, n) for n in MORE_FNS)
    script = tmp_path / 'more.js'
    script.write_text('"use strict";\nvar DETAILS_VIEW_H = 720; var DETAILS_MORE_TOP = 720; var DETAILS_SCROLL_STEP = 280;\n'
                      + 'var MORE_H = %d; var MORE_CLASS = %s;' % (more_h, json.dumps('lite-details-more is-hidden' if hidden else 'lite-details-more'))
                      + r'''
var sheet = { style: {} };
var more = { offsetTop: 744, offsetHeight: MORE_H, className: MORE_CLASS };   /* .lite-details-more { top: 744px } */
var document = { getElementById: function (id) { return id === 'lite-details-sheet' ? sheet : null; } };
function $(id) { return id === 'lite-details-more' ? more : null; }
function hasClass(node, c) { return (' ' + node.className + ' ').indexOf(' ' + c + ' ') >= 0; }
var det = { rows: [[{ id: 'back' }], [{ id: 'play' }], [{ id: 'more' }], [{ id: 'overview' }]], row: 3, col: 0, scrollY: 0 };
''' + fns + '\n' + body, encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_description_section_and_scroll_exist_without_unsafe_css():
    css = _read('tv-lite.css')
    html = _read('index.html')
    more = _css_block(css, '.lite-details-more')
    assert 'top: 744px' in more and 'rgba(9, 13, 20, 0.9)' in more and 'border-radius: 22px' in more
    text = _css_block(css, '.lite-details-overview')
    assert 'font-size: 20px' in text and 'line-height: 31px' in text and 'white-space: pre-line' in text
    assert 'line-clamp' not in text and 'max-height' not in text and 'overflow' not in text  # the whole text, never cut
    bare = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
    # 0.4.7 (TZ 057): blur only inside the @supports block of the in-player audio popup (WebKit 537 skips it)
    assert 'var(' not in bare and 'clamp(' not in bare
    assert 'backdrop-filter' not in _without_blur_supports(bare)
    supports = bare[bare.index(BLUR_SUPPORTS):]
    assert '.lite-track-card' in supports[:400] and 'blur(18px)' in supports[:400]
    assert 'backdrop-filter' not in _css_block(css, '.lite-track-card') and 'rgba(15, 23, 42, 0.8)' in _css_block(css, '.lite-track-card')
    assert 'id="lite-act-more"' in html and 'id="lite-details-more"' in html and 'id="lite-details-overview"' in html
    assert 'id="lite-act-overview"' not in html and 'id="lite-details-overview-card"' not in html
    assert 'id="lite-details-sheet"' in html and '-webkit-transition: -webkit-transform' in css
    js = _read('tv-lite.js')
    assert "'chevron-down'" in js and "'chevron-up'" in js
    card = _js_function(js, 'renderWatchCard')
    # the chevron and the description are the LAST rows: the order of up / down is the visual order
    assert card.index('rows.push(lNodes)') < card.index("id: 'more'") < card.index("id: 'overview'")


@needs_node
def test_description_section_scrolls_by_steps_to_the_end_and_back(tmp_path):
    res = _more_vm(tmp_path, 1400, r'''
followDetailsFocus();
var first = det.scrollY, seen = [first], guard = 0;
while (guard++ < 20) { var before = det.scrollY; if (!scrollOverview(1) || det.scrollY === before) break; seen.push(det.scrollY); }
var max = detailsMaxScroll(), back = [];
guard = 0;
while (scrollOverview(-1) && guard++ < 20) back.push(det.scrollY);
var handedOver = det.scrollY;            /* ↑ at the top of section 2 is not used here: closeMoreSection takes it */
det.row = 1; followDetailsFocus();
console.log(JSON.stringify({ first: first, seen: seen, max: max, back: back, handedOver: handedOver, top: det.scrollY, tr: sheet.style.transform }));
''')
    assert res['first'] == 720                                   # section 2 starts right below screen 1
    assert res['max'] == 744 + 1400 - 720 == 1424 and res['seen'] == [720, 1000, 1280, 1424]  # the last line is reachable
    assert res['back'] == [1144, 864, 720] and res['handedOver'] == 720
    assert res['top'] == 0 and res['tr'] == 'translate3d(0, 0px, 0)'


@needs_node
def test_a_long_description_starts_at_its_first_line_and_a_short_or_empty_one_never_overscrolls(tmp_path):
    body = r'''
followDetailsFocus();
console.log(JSON.stringify({ first: det.scrollY, max: detailsMaxScroll() }));
'''
    assert _more_vm(tmp_path, 2600, body) == {'first': 720, 'max': 2624}   # not 2624: no jump to the bottom
    assert _more_vm(tmp_path, 696, body) == {'first': 720, 'max': 720}     # min-height: exactly one more screen
    assert _more_vm(tmp_path, 696, body, hidden=True) == {'first': 0, 'max': 0}  # no section 2: screen 1 stays


@needs_node
@pytest.mark.parametrize('text,facts,shown', [
    ('Короткое описание.', [], 'Короткое описание.'),
    ('x' * 2000, [], 'x' * 2000),                                   # never cut: section 2 scrolls instead
    ('a\nb\nc\nd\ne', [['Жанры', 'драма']], 'a\nb\nc\nd\ne'),
    ('', [['Жанры', 'драма']], 'Описание пока не добавлено.'),
    ('', [], None),                                                 # nothing to show: no chevron, no section 2
])
def test_section_two_shows_the_whole_description_or_hides_with_its_chevron(tmp_path, text, facts, shown):
    js = _read('tv-lite.js')
    script = tmp_path / 'render_more.js'
    script.write_text('"use strict";\nvar TEXT = ' + json.dumps(text) + ';\nvar FACTS = ' + json.dumps(facts) + ';' + r"""
var nodes = {};
function node(id) { return nodes[id] || (nodes[id] = { id: id, text: null, hidden: false, children: [], innerHTML: '', appendChild: function (c) { this.children.push(c); } }); }
function $(id) { return node(id); }
function show(n) { n.hidden = false; } function hide(n) { n.hidden = true; }
function setText(n, t) { n.text = t; }
function el(tag, cls, text) { return { tag: tag, cls: cls, text: text || '', children: [], appendChild: function (c) { this.children.push(c); } }; }
function detailsFacts() { return FACTS; }
var det = { card: { title: 'Декстер' }, info: { overview: TEXT }, moreSig: '' };
""" + _js_function(js, 'renderMoreSection') + r"""
var focus = renderMoreSection();
console.log(JSON.stringify({ focus: focus ? focus.id : null, text: node('lite-details-overview').text, name: node('lite-details-more-name').text,
  moreHidden: node('lite-details-more').hidden, chevronHidden: node('lite-act-more').hidden, facts: node('lite-details-facts').children.length }));
""", encoding='utf-8')
    out = subprocess.run([NODE, str(script)], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    res = json.loads(out.stdout.strip().splitlines()[-1])
    if shown is None:
        assert res['focus'] is None and res['moreHidden'] and res['chevronHidden']
    else:
        assert res['text'] == shown and res['focus'] == 'lite-details-more-body' and res['name'] == 'Декстер'
        assert not res['moreHidden'] and not res['chevronHidden'] and res['facts'] == len(facts)
