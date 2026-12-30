"""0.4.15 (TZ tv-lite-badges-audio-seek-0415): honest poster quality badges and the frame ceiling on
/torrents/sources, the real voice-over names of a film with more than 16 audio tracks while it plays, and the
soft seek recovery on Samsung Orsay instead of a frozen film after a refused jump.
"""
import html as htmllib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from kinosota_player import __version__
from kinosota_player import tv_bridge

ROOT = Path(__file__).resolve().parents[1]
TV = ROOT / 'kinosota_player' / 'assets' / 'tv_lite'
JS = (TV / 'tv-lite.js').read_text(encoding='utf-8')
CSS = (TV / 'tv-lite.css').read_text(encoding='utf-8')
HTML = (TV / 'index.html').read_text(encoding='utf-8')
INIT = (ROOT / 'kinosota_player' / '__init__.py').read_text(encoding='utf-8')
NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not available')


def _function(name):
    start = JS.index('    function ' + name + '(')
    end = JS.index('\n    }\n', start)
    return JS[start:end + 6]


def _between(start, end):
    a = JS.index(start)
    return JS[a:JS.index(end, a)]


def _node(script):
    out = subprocess.run([NODE, '-e', script], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


# ------------------------------------------------------------------ version ------------------------------------
def test_version_and_cache_buster():
    assert '__version__ = "0.4.17"' in INIT and __version__ == '0.4.17'
    assert 'tv-lite.js?v=47' in HTML and 'tv-lite.css?v=47' in HTML and 'mascot.png?v=47' in HTML
    assert 'bg-soti.jpg?v=47' in CSS and 'mascot.png?v=47' in CSS
    assert 'v=46' not in HTML and 'v=46' not in CSS and 'v=45' not in HTML and 'v=45' not in CSS


# ------------------------------------------------------------------ 1. honest quality badges -------------------
def test_no_invented_quality_on_the_card_mappers():
    cards = _between('    function movieCard(', '    function mapList(')
    assert "quality: '4K'" not in cards and "quality: 'FHD'" not in cards and "'1080p'" not in cards.split('function movieCard')[1]
    assert 'quality: qualityBadgeOf(movie.max_quality || movie.quality),' in cards
    assert 'quality: qualityBadgeOf(series.max_quality || series.quality),' in cards
    assert 'quality: qualityBadgeOf(item.max_quality),' in cards
    # an empty badge is never drawn
    assert "if (card.quality) box.appendChild(el('span', 'lite-badge-quality', card.quality));" in JS
    assert JS.count("'lite-badge-quality'") == 1


@needs_node
def test_quality_badges_in_node():
    block = _between('    var TV_TITLE_STRIP', '    function mapList(')
    script = '''
function ratingOf(v) { return v || 0; }
function tmdbSize(p) { return p || ''; }
function catalogRefOf() { return null; }
function libraryRefOf() { return null; }
function genreNamesFromIds() { return []; }
''' + block + '''
var raw = ['2160p', '1080p', '720p', '480p', null, '', undefined, 'garbage', '4K', ' 1080P ', 'FHD', 'HD', 'SD'];
var out = { map: raw.map(qualityBadgeOf) };
out.torrent = [{ max_quality: '2160p' }, { max_quality: '1080p' }, { max_quality: '720p' }, { max_quality: '480p' }, { max_quality: null }, {}].map(function (x) {
    x.kind = 'movie'; x.tmdb_id = 1; x.title = 't'; return torrentCard(x).quality; });
out.series = [{ max_quality: '2160p' }, { quality: '720p' }, { max_quality: null }, {}].map(function (x) { x.id = 1; x.title = 's'; return seriesCard(x).quality; });
out.movie = [{ quality: '1080p' }, { quality: 'HD', max_quality: '1080p' }, { quality: 'HD', max_quality: '480p' }, { max_quality: '2160p' }, { quality: null }, {}].map(function (x) { x.id = 1; x.title = 'm'; return movieCard(x).quality; });
process.stdout.write(JSON.stringify(out));
'''
    r = _node(script)
    assert r['map'] == ['4K', 'FHD', 'HD', 'SD', '', '', '', '', '4K', 'FHD', 'FHD', 'HD', 'SD']
    assert r['torrent'] == ['4K', 'FHD', 'HD', 'SD', '', '']
    assert r['series'] == ['4K', 'HD', '', '']
    assert r['movie'] == ['FHD', 'FHD', 'SD', '4K', '', '']


@needs_node
def test_poster_without_quality_has_no_quality_badge_in_node():
    start = JS.rindex('\n    function ', 0, JS.index("box.appendChild(el('span', 'lite-badge-quality'")) + 1
    name = re.match(r'    function (\w+)\(', JS[start:]).group(1)
    body = _function(name)
    script = '''
function mk(tag) { return { tag: tag, className: '', children: [], style: {}, appendChild: function (c) { this.children.push(c); return c; },
    setAttribute: function () {}, getAttribute: function () { return null; } }; }
var document = { createElement: mk, createTextNode: function (t) { return { text: t }; } };
function el(tag, cls, text) { var n = mk(tag); n.className = cls || ''; if (text !== undefined && text !== null) n.children.push({ text: String(text) }); return n; }
function clip(t) { return t; }
function addClass() {}
function flagNode() { return null; }
var lazyImages = [];
''' + body + '''
function badges(card) { var box = %s(card); var out = []; (function walk(n) { if (n.className) out.push(n.className); (n.children || []).forEach(walk); })(box); return out; }
process.stdout.write(JSON.stringify({ hd: badges({ title: 'a', quality: '4K', rating: 0 }), none: badges({ title: 'b', quality: '', rating: 0 }) }));
''' % name
    r = _node(script)
    assert 'lite-badge-quality' in r['hd']
    assert 'lite-badge-quality' not in r['none']


def test_torrent_sources_send_the_full_hd_frame_ceiling():
    assert ("torrentSources: function (kind, id) { return request('GET', '/torrents/sources/' + kind + '/' + "
            "encodeURIComponent(id) + '?' + LITE_FRAME_QUERY); },") in JS
    assert "var LITE_FRAME_QUERY = 'max_width=' + LITE_MAX_WIDTH + '&max_height=' + LITE_MAX_HEIGHT;" in JS
    assert 'var LITE_MAX_WIDTH = 1920;' in JS and 'var LITE_MAX_HEIGHT = 1080;' in JS
    # the server default (selected_source_id) is taken first; a manual pick is kept while the view is polled
    apply = _function('applySources')
    assert apply.index('keepId') < apply.index('view.selected_source_id') < apply.index("['default']")


def test_the_bridge_forwards_the_sources_query_without_loss():
    path, query = tv_bridge._clean_api_path('torrents/sources/movie/1368?max_width=1920&max_height=1080')
    assert path == 'torrents/sources/movie/1368' and query == 'max_width=1920&max_height=1080'
    assert tv_bridge._protected(path)
    assert not tv_bridge.TV_CATALOG_GET_RE.fullmatch(path)   # passed on as sent, never rewritten
    path, query = tv_bridge._clean_api_path('torrents/sources/tv/1399?max_width=1920&max_height=1080')
    assert path == 'torrents/sources/tv/1399' and query == 'max_width=1920&max_height=1080'


# ------------------------------------------------------------------ 2. audio names with > 16 tracks ------------
TITLES = ['MVO (Kinomaniya)', 'AVO (Gavrilov)', 'AVO (Mikhalev)', 'DUB (Mosfilm)', 'MVO (NTV)', 'AVO (Zhivov)',
          'AVO (Gorchakov)', 'MVO (Pervyi kanal)', 'AVO (Kuzkov)', 'MVO (Kubik)', 'AVO (Dohalov)', 'MVO (TVShows)',
          'AVO (Sanaev)', 'MVO (Ren TV)', 'AVO (Shtein)', 'MVO (Sony)', 'AVO (Yakovlev)', 'MVO (LostFilm)',
          'Original (English)', 'Commentary (English)']


def _audio_script(engine_labels, ordinal, url, extra=''):
    names = ('isGenericTrackLabel', 'metaInPlayOrder', 'audioVariantCapable', 'playerAudioOptions')
    langs = _between('    var ORSAY_LANGS = {', '\n    };') + '\n    };\n'
    meta = [{'ordinal': i + 1, 'title': t, 'lang': 'EN' if i >= 18 else 'RU'} for i, t in enumerate(TITLES)]
    engine = [{'index': i, 'label': label, 'active': i == 0} for i, label in enumerate(engine_labels)]
    return langs + '\n'.join(_function(n) for n in names) + '''
var BRIDGE = false;
function bridgeMediaId() { return null; }
function voiceNameOf(s) { return 'v'; }
function qualityLabel(s) { return 'q'; }
function releaseMetaText(s) { return ''; }
var player = { card: { audioMeta: %s, releases: [] }, tracks: %s, audioOrdinal: %d, baseStreamUrl: '', stream: { url: %s } };
%s
process.stdout.write(JSON.stringify(playerAudioOptions()));
''' % (json.dumps(meta), json.dumps(engine, ensure_ascii=False), ordinal, json.dumps(url), extra)


NODE_URL = 'https://torrent-node-1.scenrix.com/stream/abc123?token=t'


@needs_node
def test_twenty_track_film_on_a_sixteen_track_engine_shows_real_names_in_node():
    labels = ['Аудио %d (Russian)' % (i + 1) for i in range(16)]
    labels[3] = 'Russian'
    labels[5] = 'und'
    labels[7] = 'Аудио 8'
    opts = _node(_audio_script(labels, 1, NODE_URL))
    assert len(opts) == 20
    assert [o['kind'] for o in opts] == ['engine'] * 16 + ['node'] * 4
    assert [o['title'] for o in opts] == TITLES
    assert not any(re.match(r'^Аудио \d+', o['title']) or o['title'] in ('Russian', 'und') for o in opts)
    assert [o['ordinal'] for o in opts[16:]] == [17, 18, 19, 20]
    assert opts[0]['active'] and not any(o['active'] for o in opts[1:])
    assert opts[1]['title'] == 'AVO (Gavrilov)' and opts[1]['meta'] == 'RU' and opts[19]['meta'] == 'EN'


@needs_node
def test_active_node_variant_keeps_the_index_mapping_in_node():
    labels = ['Аудио %d (Russian)' % (i + 1) for i in range(16)]
    opts = _node(_audio_script(labels, 18, NODE_URL))
    # ?a=18 puts track 18 first; the engine sees 18, 1..15; 16, 17, 19, 20 come through the node
    assert [o['title'] for o in opts[:16]] == [TITLES[17]] + TITLES[:15]
    assert opts[0]['active'] and opts[0]['kind'] == 'engine'
    assert [o['ordinal'] for o in opts[16:]] == [16, 17, 19, 20] and not any(o['active'] for o in opts[16:])


@needs_node
def test_without_a_node_stream_only_the_engine_tracks_are_named_in_node():
    labels = ['Аудио %d (Russian)' % (i + 1) for i in range(16)]
    opts = _node(_audio_script(labels, 1, ''))
    assert len(opts) == 16 and [o['title'] for o in opts] == TITLES[:16]
    # a real engine label stays as it is
    labels[2] = 'Director commentary'
    opts = _node(_audio_script(labels, 1, NODE_URL))
    assert opts[2]['title'] == 'Director commentary' and opts[1]['title'] == 'AVO (Gavrilov)'


@needs_node
def test_generic_track_labels_in_node():
    langs = _between('    var ORSAY_LANGS = {', '\n    };') + '\n    };\n'
    cases = ['', None, 'Аудио 1', 'Аудио 1 (Russian)', 'Russian', 'English', 'und', 'RUS', 'eng', 'Ukrainian', 'Русский',
             'German', 'Track 3', 'AVO (Gavrilov)', 'MVO (Kinomaniya)', 'Director commentary']
    script = langs + _function('isGenericTrackLabel') + '\nprocess.stdout.write(JSON.stringify(%s.map(isGenericTrackLabel)));' % json.dumps(cases, ensure_ascii=False)
    assert _node(script) == [True] * 13 + [False] * 3


@needs_node
def test_orsay_track_ceiling_in_node():
    body = re.search(r'    var ORSAY_TRACK_MAX = (\d+);', JS)
    assert body and int(body.group(1)) >= 20
    script = body.group(0) + '\n' + _function('readOrsayTracks') + '''
var nativeSession = { activeTrack: 0 };
function orsayLangName() { return 'Russian'; }
function caller(n) { return function (name) { return name === 'GetTotalNumOfStreamID' ? n : 7501171; }; }
process.stdout.write(JSON.stringify([readOrsayTracks(caller(20)).length, readOrsayTracks(caller(4294967295)).length, readOrsayTracks(caller('x')).length]));
'''
    assert _node(script) == [20, int(body.group(1)), 0]
    assert 'if (total > 16) total = 16;' not in JS


def test_engine_refusal_falls_back_to_the_node_track_by_index():
    sw = _function('switchAudioEngine')
    assert 'var same = option.listIndex < meta.length ? meta[option.listIndex] : null;' in sw
    assert 'meta.length === player.tracks.length' not in sw
    assert 'engine.length === ordered.length' not in _function('playerAudioOptions')


# ------------------------------------------------------------------ 3. soft seek recovery ----------------------
def _seek_script(body):
    block = _between('    var SEEK_STEPS', '    function seekDiag(')
    names = ('seekNoteBuffering', 'seekLanded', 'seekWatchdog', 'seekTo', 'seekDispatch')
    return '''
var NOW = 100000;
Date = function () { return { getTime: function () { return NOW; } }; };
var timers = [];
setTimeout = function (fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; };
clearTimeout = function () {};
var log = { toasts: [], restarts: [], diag: [] };
var nativeSession = { kind: 'orsay' };
var player = { card: { id: 1 }, phase: 'film', problem: false, ready: true, audioSwitching: false, sessionId: 's1',
    stream: { url: 'https://torrent-node-1.scenrix.com/stream/abc?token=t', sessionId: 's1', heartbeat: 30 },
    seekBad: {}, seekLogs: 0, engineTime: 100, currentTime: 100, duration: 7200 };
var jump = { ok: false, sync: false, method: '', ret: '-', err: 'plugin=-1' };
function engineJump() { return jump; }
function seekable() { return !!(player.ready && player.phase === 'film' && !player.problem && !player.audioSwitching); }
function seekClamp(t) { return t; }
function seekBase() { return player.engineTime; }
function seekMethodsLeft() { return 0; }
function seekDiag(tag, detail) { log.diag.push(tag + ' ' + detail); }
function toast(t) { log.toasts.push(t); }
function restartFilmAt(stream, at) { log.restarts.push({ stream: stream, at: at }); player.audioSwitching = true; }
function updateProgress() {}
function showBar() {}
function hideSeekOsd() {}
function formatTime(s) { return String(Math.round(s)); }
''' + block + '\n'.join(_function(n) for n in names) + '\n' + body


@needs_node
def test_refused_jump_reopens_the_stream_at_the_target_in_node():
    r = _node(_seek_script('''
var out = {};
out.first = seekTo(600, 'remote');
out.r1 = log.restarts.slice(); out.busy1 = seekCtl.busy; out.bad1 = JSON.parse(JSON.stringify(player.seekBad)); out.toasts1 = log.toasts.slice(); out.hold1 = player.currentTime;
/* the reopened film shows its first frame; the resume jump of the recovery is refused again */
player.audioSwitching = false; NOW += 6000;
out.second = seekTo(600, 'resume');
out.n2 = log.restarts.length;
/* and once more: the budget of this gesture (2) is spent, an honest stop, nothing left busy */
player.audioSwitching = false; NOW += 6000;
out.third = seekTo(600, 'resume');
out.n3 = log.restarts.length; out.busy3 = seekCtl.busy; out.active3 = seekRecover.active;
/* a new gesture of the viewer gets a fresh budget */
NOW += 6000;
out.fourth = seekTo(900, 'remote');
out.n4 = log.restarts.length; out.at4 = log.restarts[log.restarts.length - 1].at;
/* a new gesture right after a reopen (inside the gap) is not reopened again: an honest message */
player.audioSwitching = false; NOW += 500;
out.fifth = seekTo(1500, 'remote');
out.n5 = log.restarts.length; out.busy5 = seekCtl.busy; out.toasts = log.toasts;
/* a plain resume (audio switch / continue) never reopens */
NOW += 60000; seekRecover.active = false;
out.plain = seekTo(300, 'resume'); out.n6 = log.restarts.length;
process.stdout.write(JSON.stringify(out));
'''))
    assert r['first'] is True and len(r['r1']) == 1 and r['r1'][0]['at'] == 600
    assert r['r1'][0]['stream']['url'].startswith('https://torrent-node-1.scenrix.com/stream/abc') and r['r1'][0]['stream']['sessionId'] == 's1'
    assert r['busy1'] is False and r['bad1'] == {} and r['hold1'] == 600
    assert 'Перемотка недоступна для этого потока' not in r['toasts1'] and any('переоткрываем' in t for t in r['toasts1'])
    assert r['second'] is True and r['n2'] == 2
    assert r['third'] is False and r['n3'] == 2 and r['busy3'] is False and r['active3'] is False
    assert r['fourth'] is True and r['n4'] == 3 and r['at4'] == 900
    assert r['fifth'] is False and r['n5'] == 3 and r['busy5'] is False
    assert r['toasts'][-1] == 'Перемотка недоступна для этого потока'
    assert r['plain'] is False and r['n6'] == 3


@needs_node
def test_stuck_jump_after_buffering_recovers_and_keeps_the_method_in_node():
    r = _node(_seek_script('''
var out = {};
jump = { ok: true, sync: false, method: 'plugin', ret: '1', err: '' };
out.sent = seekTo(1200, 'remote'); out.busy0 = seekCtl.busy;
seekNoteBuffering();
NOW += SEEK_CONFIRM_MAX_MS + 1000;
seekWatchdog();
out.restarts = log.restarts.map(function (x) { return x.at; }); out.bad = JSON.parse(JSON.stringify(player.seekBad)); out.busy = seekCtl.busy;
/* no buffering, and the film is not recoverable (a problem shown): the method is marked, an honest message */
player.audioSwitching = false; player.problem = false; NOW += 10000;
out.sent2 = seekTo(2400, 'remote');
player.problem = true;
NOW += SEEK_CONFIRM_MS + 1;
seekWatchdog();
out.restarts2 = log.restarts.length; out.bad2 = player.seekBad; out.busy2 = seekCtl.busy; out.toast2 = log.toasts[log.toasts.length - 1];
/* html5 never reopens */
player.problem = false; nativeSession.kind = 'html5'; NOW += 10000; jump = { ok: false, sync: false, method: 'html5', ret: '-', err: 'x' };
out.html5 = seekTo(3000, 'remote'); out.restarts3 = log.restarts.length;
process.stdout.write(JSON.stringify(out));
'''))
    assert r['sent'] is True and r['busy0'] is True
    assert r['restarts'] == [1200] and r['busy'] is False and r['bad'] == {}
    assert r['sent2'] is True and r['restarts2'] == 1 and r['bad2'] == {'plugin': True} and r['busy2'] is False
    assert r['toast2'] == 'Телевизор не перемотал этот поток'
    assert r['html5'] is False and r['restarts3'] == 1


def test_seek_recovery_reopens_without_intro_or_ads():
    rec = _function('seekRecoverTo')
    assert 'restartFilmAt(stream, target);' in rec and 'seekCtl.busy = false;' in rec and 'player.seekBad = {};' in rec
    assert 'SEEK_RECOVER_MAX' in rec and 'SEEK_RECOVER_GAP_MS' in rec
    assert int(re.search(r'var SEEK_RECOVER_MAX = (\d+);', JS).group(1)) in (1, 2)
    restart = _function('restartFilmAt')
    assert "player.phase = 'film';" in restart and 'startFilmStage(id);' in restart
    for word in ('intro', 'Intro', 'adImpression', 'adPlan', 'sendAd'):
        assert word not in restart, word
    assert 'seekRecoverReset();' in JS[JS.index('        player.seekBad = {};\n        player.seekLogs = 0;'):][:200]
    dispatch = _function('seekDispatch')
    assert dispatch.index("if (seekRecoverTo(target, via, 'refused')) return true;") < dispatch.index("toast('Перемотка недоступна для этого потока')")
    assert "if (!moved && seekRecoverTo(seekCtl.target, seekCtl.via, 'stuck')) return;" in _function('seekWatchdog')


def test_intro_fade_in_and_ambient_hold_untouched():
    note = '0.4.14'
    assert 'audioFadeIn(VEIL_IN_MS' in JS and 'MIN_INTRO_MS' in JS
    assert 'Ambient' in JS or 'ambient' in JS
    assert note in JS


# ------------------------------------------------------------------ Orsay safety --------------------------------
def test_no_emoji_anywhere_in_tv_lite(tmp_path):
    if not NODE:
        pytest.skip('node is not available')
    probe = tmp_path / 'probe.js'
    probe.write_text(
        'const fs = require("fs"); const t = fs.readFileSync(process.argv[2], "utf8").replace(/[\\u2605\\u275a]/g, "");'
        'const found = []; for (const m of t.matchAll(/\\p{Extended_Pictographic}|[\\u{1F1E6}-\\u{1F1FF}]/gu)) found.push(m[0]);'
        'console.log(JSON.stringify(found));', encoding='utf-8')
    for name in ('tv-lite.js', 'tv-lite.css', 'index.html'):
        text = (TV / name).read_text(encoding='utf-8')
        if name == 'index.html':
            text = htmllib.unescape(text)
        sample = tmp_path / ('s-' + name)
        sample.write_text(text, encoding='utf-8')
        out = subprocess.run([NODE, str(probe), str(sample)], capture_output=True, text=True, timeout=30)
        assert out.returncode == 0 and json.loads(out.stdout) == [], (name, out.stdout, out.stderr)
    assert not re.search('[\U0001F000-\U0001FFFF\uFE0F\u25A1]', JS + CSS + HTML)


@needs_node
def test_tv_lite_js_passes_node_check(tmp_path):
    copy = tmp_path / 'tv-lite.js'
    copy.write_text(JS, encoding='utf-8')
    out = subprocess.run([NODE, '--check', str(copy)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr


@needs_node
def test_tv_lite_js_is_strict_es5_with_acorn(tmp_path):
    paths = [p for p in (os.environ.get('KINOSOTA_ACORN_DIR'),) if p]
    env = dict(os.environ, NODE_PATH=os.pathsep.join(paths))
    if subprocess.run([NODE, '-e', 'require.resolve("acorn")'], capture_output=True, text=True, env=env).returncode != 0:
        pytest.skip('acorn is not available (set KINOSOTA_ACORN_DIR to a node_modules dir with acorn)')
    script = tmp_path / 'es5.js'
    script.write_text('var acorn = require("acorn"); var fs = require("fs");'
                      'acorn.parse(fs.readFileSync(process.argv[2], "utf8"), { ecmaVersion: 5 }); console.log("ES5_PARSE_OK");')
    out = subprocess.run([NODE, str(script), str(TV / 'tv-lite.js')], capture_output=True, text=True, timeout=60, env=env)
    assert out.returncode == 0 and 'ES5_PARSE_OK' in out.stdout, out.stderr


def test_new_code_is_es5_and_px_only():
    new = '\n'.join([_function('qualityBadgeOf'), _function('isGenericTrackLabel'), _function('playerAudioOptions'),
                     _function('seekRecoverTo'), _function('seekRecoverable'), _function('seekRecoverReset')])
    for pattern in (r'\blet\s', r'\bconst\s', r'=>', r'`', r'\.includes\(', r'\.startsWith\(', r'\.endsWith\(', r'Object\.assign', r'\.forEach\('):
        assert not re.search(pattern, new), pattern
    assert not re.search(r'\d(?:rem|vw|vh)\b', CSS)
