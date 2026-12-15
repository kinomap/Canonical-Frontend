"""0.4.7 (TZ 057, tv-player-orsay-seek-audio-20261215): seeking and the in-player audio popup of tv-lite.

Stage 0 (bridge.diag of a real Samsung Orsay, Player 0.4.6): every ← / → / FF / RW ended in
``seek_err orsay|:'null' is not an object (evaluating 'iCurrentPlayTime.millisecond')`` — webapis' jumpForward()
read a private clock that only webapis' own onEvent fills (tv-lite replaced it) and the throw skipped the plugin
fallback of the same try. These tests run the real tv-lite.js code in node against Orsay-like fakes.
"""
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

ASSETS = Path(__file__).resolve().parents[1] / 'kinosota_player' / 'assets' / 'tv_lite'
NODE = shutil.which('node')
needs_node = pytest.mark.skipif(not NODE, reason='node is not installed')


def _read(name):
    return (ASSETS / name).read_text(encoding='utf-8')


def _node(code):
    """Run a node program from a temporary file, never via ``node -e``: Windows caps a command line at 32767
    characters (CreateProcess, WinError 206) and the audio cases carry the whole seek + audio blocks of tv-lite.js."""
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / 'case.js'
        script.write_text(code, encoding='utf-8')
        return subprocess.run([NODE, str(script)], capture_output=True, text=True, encoding='utf-8', timeout=30)


def _js_function(src, name):
    head = '    function %s(' % name
    start = src.index(head)
    end = src.index('\n    }\n', start)
    return src[start:end + len('\n    }\n')]


def _seek_block(src):
    start = src.index('    var SEEK_STEPS = [10, 30, 60, 180, 300];')
    end = src.index('\n    }\n', src.index('    function orsayForwardEvent(')) + len('\n    }\n')
    return src[start:end]


def _audio_block(src):
    start = src.index('    var TRACK_VISIBLE = 6;')
    end = src.index('\n    }\n', src.index('    function resumeAfterSwitch(')) + len('\n    }\n')
    return src[start:end]


PRELUDE = r'''
var diag = [];
var toasts = [];
var timers = [];
var now = 1000000;
Date.prototype.getTime = function () { return now; };
function setTimeout(fn, ms) { timers.push({ fn: fn, at: now + ms }); return timers.length; }
function clearTimeout(id) { if (id && timers[id - 1]) timers[id - 1].fn = null; }
function advance(ms) {
    now += ms;
    for (var i = 0; i < timers.length; i++) {
        var t = timers[i];
        if (t.fn && t.at <= now) { var f = t.fn; t.fn = null; f(); }
    }
}
function reportTvDiag(e, d) { diag.push(e + ' ' + d); }
function debugLog() {}
function toast(t) { toasts.push(t); }
function clip(t, n) { t = String(t); return t.length > n ? t.slice(0, n) : t; }
function errText(e) { return (e && e.message) || String(e); }
function noop() {}
function isCallableNative(f) { return typeof f === 'function'; }
function nativeFailed(r) { return r === false || r === -1 || r === '-1' || r === 0; }
function updateProgress() {}
function showBar() {}
function el(tag, cls, text) { return { tag: tag, className: cls, text: text, children: [], appendChild: function (c) { this.children.push(c); } }; }
function show() {}
function hide() {}
function formatTime(s) { return String(Math.round(s)); }
function $() { return null; }
var progressDrag = { active: false, moved: false, time: 0, endedAt: 0 };
var window = {};
var player = { ready: true, phase: 'film', problem: false, audioSwitching: false, duration: 7200, currentTime: 0,
    engineTime: 0, seekBad: {}, seekLogs: 0, durationLogged: false, tracks: [] };
var nativeSession = { kind: 'orsay', av: null, plugin: null };
'''


def _run(body, block='seek'):
    src = _read('tv-lite.js')
    code = PRELUDE + (_seek_block(src) if block == 'seek' else '') + '\n' + body
    out = _node(code)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout.strip().splitlines()[-1])


ORSAY_FAKES = r'''
var calls = [];
function OrsayAv(opts) {
    var iCurrentPlayTime = null;
    this.onEvent = function (type, data) { if (type === 14) iCurrentPlayTime = { millisecond: Number(data) }; };
    this.jumpForward = function (sec) { calls.push('webapis+' + sec + '@' + iCurrentPlayTime.millisecond); return opts.webapisRet; };
    this.jumpBackward = function (sec) { calls.push('webapis-' + sec + '@' + iCurrentPlayTime.millisecond); return opts.webapisRet; };
    this.getDuration = function () { return opts.durationMs || 0; };
}
function OrsayPlugin(opts) {
    this.Execute = function (cmd, arg) {
        calls.push(cmd + ':' + arg);
        if (opts.pluginThrows) throw new Error('plugin busy');
        if (cmd === 'GetDuration') return opts.durationMs || 0;
        return opts.pluginRet;
    };
}
'''


@needs_node
def test_a_throwing_webapis_jump_never_skips_the_plugin_jump():
    """The Stage-0 failure: webapis.jumpForward throws on the null iCurrentPlayTime; the plugin must still jump."""
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({ webapisRet: undefined });
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        player.seekBad = { plugin: true };            // even when the plugin is tried second
        var r1 = engineJump(130, 30);
        player.seekBad = {};
        var r2 = engineJump(130, 30);
        console.log(JSON.stringify({ r1: r1, r2: r2, calls: calls }));
    ''')
    assert res['r1']['ok'] and res['r1']['method'] == 'plugin'
    assert res['r1']['err'].startswith('webapis:') and 'millisecond' in res['r1']['err']   # WebKit: 'iCurrentPlayTime.millisecond'
    assert res['r2']['ok'] and res['r2']['method'] == 'plugin' and res['r2']['err'] == ''
    assert res['calls'] == ['JumpForward:30', 'JumpForward:30']


@needs_node
def test_webapis_jump_works_once_its_own_handler_sees_the_clock():
    res = _run(ORSAY_FAKES + r'''
        var av = new OrsayAv({ webapisRet: undefined });
        nativeSession.av = av;
        nativeSession.plugin = new OrsayPlugin({ pluginThrows: true });
        var handler = orsayWebapisHandler(av);
        av.onEvent = function (type, data) { orsayForwardEvent(handler, av, Number(type), data); };   // tv-lite's own handler
        var again = orsayWebapisHandler(av);                    // a reused AVPlay object keeps the first capture
        av.onEvent(14, 61000);
        av.onEvent(6, 'error');                                 // errors are not forwarded
        var r = engineJump(31, -30);
        var mutedAv = new OrsayAv({});
        mutedAv.onEvent = noop;
        console.log(JSON.stringify({ r: r, calls: calls, same: handler === again, muted: orsayWebapisHandler(mutedAv) }));
    ''')
    assert res['same'] and res['muted'] is None
    assert res['r']['ok'] and res['r']['method'] == 'webapis' and 'plugin:' in res['r']['err']
    assert res['calls'] == ['JumpBackward:30', 'webapis-30@61000']


@needs_node
def test_jumps_are_queued_one_at_a_time_and_the_next_starts_from_the_confirmed_clock():
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({});
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        engineClock(100);
        seekTo(400, 'remote');
        var held = player.currentTime;
        advance(300);
        engineClock(101);                                       // stale clock: the timeline keeps the target
        var heldStale = player.currentTime;
        seekTo(900, 'click');                                   // busy: queued, not sent
        var callsWhileBusy = calls.slice(0);
        advance(300);
        engineClock(395);                                       // the decoder reached the first target
        var afterLand = calls.slice(0);
        advance(300);
        engineClock(890);
        var settled = player.currentTime;
        console.log(JSON.stringify({ held: held, heldStale: heldStale, callsWhileBusy: callsWhileBusy, afterLand: afterLand,
            settled: settled, busy: seekCtl.busy, diag: diag }));
    ''')
    assert res['held'] == 400 and res['heldStale'] == 400
    assert res['callsWhileBusy'] == ['JumpForward:300']
    assert res['afterLand'] == ['JumpForward:300', 'JumpForward:505']        # 900 - 395, from the confirmed clock
    assert res['settled'] == 890 and res['busy'] is False
    assert any(d.startswith('seek_q orsay|click|to=900') for d in res['diag'])
    assert sum(1 for d in res['diag'] if d.startswith('seek_ok plugin')) == 2


@needs_node
def test_a_jump_that_never_lands_demotes_its_method_and_retries_with_the_next_one():
    res = _run(ORSAY_FAKES + r'''
        var av = new OrsayAv({ webapisRet: undefined });
        nativeSession.av = av;
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        var handler = orsayWebapisHandler(av);
        orsayForwardEvent(handler, av, 14, 50000);
        engineClock(50);
        seekTo(650, 'remote');
        advance(9100);                                          // no clock near 650, no buffering: plugin ignored it
        var afterMiss = calls.slice(0);
        var bad = player.seekBad;
        advance(300);
        engineClock(648);
        console.log(JSON.stringify({ afterMiss: afterMiss, bad: bad, busy: seekCtl.busy, current: player.currentTime, diag: diag }));
    ''')
    assert res['afterMiss'] == ['JumpForward:600', 'webapis+600@50000']
    assert res['bad'] == {'plugin': True}
    assert res['busy'] is False and res['current'] == 648
    assert any(d.startswith('seek_miss plugin|to=650|at=50|moved=0') for d in res['diag'])


@needs_node
def test_buffering_after_a_jump_extends_the_watchdog_instead_of_demoting():
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({});
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        engineClock(10);
        seekTo(3000, 'drag');
        advance(2000);
        seekNoteBuffering();                                    // 11 / 13 of a cold torrent Range
        advance(7500);
        var stillBusy = seekCtl.busy;
        advance(5000);
        engineClock(2995);
        console.log(JSON.stringify({ stillBusy: stillBusy, busy: seekCtl.busy, bad: player.seekBad, calls: calls }));
    ''')
    assert res['stillBusy'] is True and res['busy'] is False
    assert res['bad'] == {} and res['calls'] == ['JumpForward:2990']


@needs_node
def test_remote_series_accelerates_and_commits_one_jump_after_the_debounce():
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({});
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        engineClock(1000);
        var targets = [];
        for (var i = 0; i < 8; i++) { seekPress(1); targets.push(seekSeries.target); advance(220); }   // a held key
        var sentDuringSeries = calls.length;
        advance(700);
        var single = seekPress;
        console.log(JSON.stringify({ targets: targets, sentDuringSeries: sentDuringSeries, calls: calls, pending: seekSeries.pending,
            delta: formatSeekDelta(seekSeries.delta), back: formatSeekDelta(-75), steps: [seekStepFor(0), seekStepFor(3), seekStepFor(6), seekStepFor(9), seekStepFor(40)] }));
    ''')
    assert res['steps'] == [10, 30, 60, 180, 300]
    assert res['targets'] == [1010, 1020, 1030, 1060, 1090, 1120, 1180, 1240]
    assert res['sentDuringSeries'] == 0
    assert res['calls'] == ['JumpForward:240'] and res['pending'] is False
    assert res['delta'] == '+4 мин' and res['back'] == '−1 мин 15 с'


@needs_node
def test_series_is_clamped_to_the_film_and_a_direction_change_restarts_the_step():
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({});
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1 });
        player.duration = 1200;
        engineClock(1190);
        seekPress(1); seekPress(1);
        var top = seekSeries.target;
        advance(100);
        seekPress(-1);
        var back = seekSeries.target;
        advance(1000);
        console.log(JSON.stringify({ top: top, back: back, calls: calls }));
    ''')
    assert res['top'] == 1199 and res['back'] == 1189
    assert res['calls'] == []                                    # 1189 vs 1190: below SEEK_MIN_DELTA, nothing sent


@needs_node
def test_duration_known_only_after_rendering_start_is_learned_from_the_clock():
    res = _run(ORSAY_FAKES + r'''
        nativeSession.av = new OrsayAv({ durationMs: 0 });
        nativeSession.plugin = new OrsayPlugin({ pluginRet: 1, durationMs: 5400000 });
        player.duration = 0;
        var clampedBefore = seekClamp(99999);
        engineClock(5);
        console.log(JSON.stringify({ clampedBefore: clampedBefore, duration: player.duration, diag: diag, clampedAfter: seekClamp(99999) }));
    ''')
    assert res['clampedBefore'] == 99999                         # an unknown duration never clamps a seek to 0
    assert res['duration'] == 5400 and res['clampedAfter'] == 5399
    assert 'dur orsay|5400000' in res['diag']


@needs_node
def test_sef_player_tizen_and_html5_engines_seek_too():
    res = _run(r'''
        var out = {};
        var sefCalls = [];
        nativeSession = { kind: 'orsay-sef', sef: { Execute: function (c, a) { sefCalls.push(c + ':' + a); return 1; } } };
        out.sef = engineJump(70, -20);
        var plCalls = [];
        nativeSession = { kind: 'orsay-player', pl: { JumpForward: function (s) { plCalls.push('+' + s); return 1; }, JumpBackward: function (s) { plCalls.push('-' + s); return -1; } } };
        out.pl = engineJump(90, 40);
        out.plBack = engineJump(10, -40);
        var tz = [];
        window.webapis = { avplay: { seekTo: function (ms) { tz.push(ms); } } };
        nativeSession = { kind: 'tizen' };
        out.tz = engineJump(61.5, 10);
        console.log(JSON.stringify({ out: out, sefCalls: sefCalls, plCalls: plCalls, tz: tz }));
    ''')
    assert res['out']['sef']['ok'] and res['sefCalls'] == ['JumpBackward:20']
    assert res['out']['pl']['ok'] and not res['out']['plBack']['ok'] and res['plCalls'] == ['+40', '-40']
    assert res['out']['tz']['ok'] and res['out']['tz']['sync'] and res['tz'] == [61500]


@needs_node
def test_timeline_ratio_survives_the_fitscreen_zoom():
    src = _read('tv-lite.js')
    code = 'var screenScale = 1; var PROGRESS_W = 1184;\n' + _js_function(src, 'progressRatioAt') + r'''
        function node(left, width) { return { getBoundingClientRect: function () { return { left: left, width: width }; } }; }
        var out = {};
        out.native = progressRatioAt(node(48, 1184), 48 + 592);
        screenScale = 0.75;
        out.screenRect = progressRatioAt(node(36, 888), 36 + 444);        // rect already in screen px
        out.layoutRect = progressRatioAt(node(48, 1184), (48 + 296) * 0.75); // rect in layout px, clientX in screen px
        out.clampLeft = progressRatioAt(node(48, 1184), 0);
        out.clampRight = progressRatioAt(node(48, 1184), 5000);
        out.noRect = progressRatioAt(null, 10);
        console.log(JSON.stringify(out));
    '''
    out = _node(code)
    assert out.returncode == 0, out.stderr
    res = json.loads(out.stdout.strip())
    assert res['native'] == 0.5 and res['screenRect'] == 0.5 and res['layoutRect'] == 0.25
    assert res['clampLeft'] == 0 and res['clampRight'] == 1 and res['noRect'] == -1


AUDIO_PRELUDE = r'''
var BRIDGE = { key: 'k' };
function bridgeMediaId(url) { var m = /\/media\/([A-Za-z0-9_-]+)/.exec(url || ''); return m ? m[1] : null; }
function voiceNameOf(s) { return s.voice; }
function qualityLabel(s) { return s.q; }
function langOf(s) { return s.lang || 'ru'; }
function seedsText(n) { return n + ' сид.'; }
function formatSize() { return ''; }
function trackLangCode(t) { return t.lang || ''; }
function cleanTrackTitle(t, lang, i) { return t || ('Дорожка ' + i); }
var det = { catalogAudio: [] };
function readEngineTracks() {}
function scrubEnd() {}
function playerMessage() {}
var api = {};
'''


def _run_audio(body):
    src = _read('tv-lite.js')
    code = PRELUDE + AUDIO_PRELUDE + _seek_block(src) + '\n' + _audio_block(src) + '\n' + body
    out = _node(code)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout.strip().splitlines()[-1])


@needs_node
def test_audio_popup_lists_engine_tracks_with_metadata_names_and_the_other_releases():
    res = _run_audio(r'''
        var release = { source_id: 'r1', voice: 'Дубляж', q: '1080p', audio_tracks: [
            { index: 1, title: 'Дубляж', lang: 'ru' }, { index: 2, title: 'LostFilm', lang: 'ru' }, { index: 3, title: 'Original', lang: 'en' }] };
        player.card = { play: { sourceId: 'r1' }, audioMeta: playerAudioMeta(true, release),
            releases: [release, { source_id: 'r2', voice: 'HDRezka', q: '720p', seeders: 12 }] };
        player.tracks = [{ index: 0, label: 'Аудио 1 (RUS)', active: true }, { index: 1, label: 'Аудио 2 (RUS)' }, { index: 2, label: 'Аудио 3 (ENG)' }];
        player.stream = { url: '/tv/k/media/abc' };
        var engine = playerAudioOptions();
        player.tracks = [{ index: 0, label: 'Аудио 1', active: true }];
        var node = playerAudioOptions();
        player.audioOrdinal = 3;
        var nodeAfter = playerAudioOptions();
        player.card = { play: {}, audioMeta: [], releases: [] };
        player.tracks = [];
        var bare = playerAudioOptions();
        console.log(JSON.stringify({ engine: engine, node: node, nodeAfter: nodeAfter, bare: bare }));
    ''')
    engine = res['engine']
    assert [o['kind'] for o in engine] == ['engine', 'engine', 'engine', 'source']
    assert [o['title'] for o in engine[:3]] == ['Дубляж', 'LostFilm', 'Original'] and engine[0]['active']
    assert engine[3]['title'] == 'HDRezka — 720p' and '12 сид.' in engine[3]['meta']
    node = res['node']
    assert [o['kind'] for o in node] == ['node', 'node', 'node', 'source'] and [o['ordinal'] for o in node[:3]] == [1, 2, 3]
    assert node[0]['active'] and not node[2]['active']
    assert res['nodeAfter'][2]['active'] and not res['nodeAfter'][0]['active']
    assert len(res['bare']) == 1 and res['bare'][0]['kind'] == 'none' and res['bare'][0]['active']


@needs_node
def test_with_audio_param_and_play_order_follow_the_media_node():
    res = _run_audio(r'''
        var meta = [{ ordinal: 1, title: 'A' }, { ordinal: 2, title: 'B' }, { ordinal: 3, title: 'C' }];
        console.log(JSON.stringify({
            a: withAudioParam('https://n/stream/x?exp=1&a=4#t', 2), b: withAudioParam('https://n/stream/x?a=2', 1),
            c: withAudioParam('https://n/stream/x', 3),
            order: metaInPlayOrder(meta, 3).map(function (m) { return m.title; }),
            same: metaInPlayOrder(meta, 1).map(function (m) { return m.title; }),
            capableBridge: (player.stream = { url: '/tv/k/media/abc' }, audioVariantCapable()),
            capableDirect: (player.stream = { url: 'https://n/stream/x' }, audioVariantCapable()),
            capableOther: (BRIDGE = null, player.stream = { url: 'https://cdn/film.mp4' }, audioVariantCapable())
        }));
    ''')
    assert res['a'] == 'https://n/stream/x?exp=1&a=2' and res['b'] == 'https://n/stream/x' and res['c'] == 'https://n/stream/x?a=3'
    assert res['order'] == ['C', 'A', 'B'] and res['same'] == ['A', 'B', 'C']
    assert res['capableBridge'] and res['capableDirect'] and not res['capableOther']


@needs_node
def test_a_node_pick_reopens_the_same_film_with_a_n_at_the_same_second_and_folds_the_popup():
    res = _run_audio(r'''
        var restarted = null;
        var variantArgs = null;
        restartFilmAt = function (stream, at) { restarted = { url: stream.url, at: at }; };
        api.bridgeMediaVariant = function (id, n) { variantArgs = [id, n]; return { then: function (ok) { ok({ video_url: '/tv/k/media/var2' }); } }; };
        player.loadId = 5;
        player.card = { play: {}, audioMeta: [{ ordinal: 1, title: 'A' }, { ordinal: 2, title: 'B' }], releases: [] };
        player.stream = { url: '/tv/k/media/base1' };
        player.baseStreamUrl = '/tv/k/media/base1';
        player.currentTime = 1834;
        player.trackOpen = true;
        trackModal.options = playerAudioOptions();
        chooseTrackOption(trackModal.options[1]);
        console.log(JSON.stringify({ restarted: restarted, variantArgs: variantArgs, open: player.trackOpen, ordinal: player.audioOrdinal, diag: diag }));
    ''')
    assert res['open'] is False
    assert res['variantArgs'] == ['base1', 2]
    assert res['restarted'] == {'url': '/tv/k/media/var2', 'at': 1834} and res['ordinal'] == 2
    assert any(d.startswith('aud_sw orsay|node|a=2|at=1834') for d in res['diag'])


@needs_node
def test_an_engine_pick_switches_natively_and_falls_back_to_the_node_when_refused():
    res = _run_audio(r'''
        var picks = [];
        var nodeSwitch = null;
        var engineOk = true;
        selectEngineTrack = function (i) { picks.push(i); return engineOk; };
        switchAudioNode = function (ordinal, title) { nodeSwitch = [ordinal, title]; };
        player.card = { play: {}, audioMeta: [{ ordinal: 1, title: 'A' }, { ordinal: 2, title: 'B' }], releases: [] };
        player.tracks = [{ index: 0, label: 'Аудио 1', active: true }, { index: 1, label: 'Аудио 2' }];
        player.stream = { url: '/tv/k/media/base1' };
        player.trackOpen = true;
        chooseTrackOption(playerAudioOptions()[1]);
        var first = { picks: picks.slice(0), node: nodeSwitch, open: player.trackOpen };
        engineOk = false;
        chooseTrackOption(playerAudioOptions()[1]);
        console.log(JSON.stringify({ first: first, picks: picks, node: nodeSwitch }));
    ''')
    assert res['first'] == {'picks': [1], 'node': None, 'open': False}
    assert res['picks'] == [1, 1] and res['node'] == [2, 'B']


def test_html_has_the_central_popup_and_no_strip_under_the_bar():
    html = _read('index.html')
    assert 'lite-player-tracks' not in html
    for node_id in ('lite-track-modal', 'lite-track-card', 'lite-track-list', 'lite-track-more', 'lite-seek-osd', 'lite-progress-preview'):
        assert 'id="%s"' % node_id in html
    assert '<span id="lite-player-audio" class="lite-btn lite-player-audio is-hidden">Аудио</span>' in html
    bar_end = html.index('id="lite-player-bar"')
    assert html.index('id="lite-track-modal"') > bar_end
    js = _read('tv-lite.js')
    assert 'lite-player-tracks' not in js and 'renderTrackBar' not in js and 'openTrackBar' not in js
    css = re.sub(r'/\*.*?\*/', '', _read('tv-lite.css'), flags=re.S)
    assert '.lite-player-tracks' not in css
    assert '.lite-player-bar.is-faded,\n.lite-player-back.is-faded {\n    pointer-events: none;' in css


def test_keys_and_pointer_are_wired_to_the_new_pipeline():
    js = _read('tv-lite.js')
    keys = _js_function(js, 'onPlayerKey')
    assert "if (player.trackOpen) return onTrackModalKey(action);" in keys
    assert "if (action === 'left' || action === 'rewind') { seekPress(-1); return true; }" in keys
    assert "if (action === 'right' || action === 'forward') { seekPress(1); return true; }" in keys
    assert "if (action === 'down') { openTrackModal(); return true; }" in keys
    assert 'engineSeek' not in js
    click = _js_function(js, 'onPointerClick')
    assert "player.phase === 'film' && !player.problem && hudHidden()) { showBar(); return; }" in click
    assert "seekTo(clickAt, 'click')" in click and 'progressDrag.endedAt > 500' in click
    assert "document.addEventListener('mousedown', onPointerDown, false);" in js
    assert "document.addEventListener('mouseup', onPointerUp, false);" in js
    move = _js_function(js, 'onPointerMove')
    assert move.index("if (state.mode === 'player') onProgressPointer(event);") < move.index('pointer.keyAt')
    av = js[js.index('var webapisOnEvent = orsayWebapisHandler(av);'):]
    assert av.index('orsayForwardEvent(webapisOnEvent, av, type, data);') < av.index('noteNativeEvent(type, data);')
    assert js.count('engineClock(') >= 7 and 'player.currentTime = ms / 1000;' not in js


def test_engine_clocks_never_bypass_the_seek_hold():
    js = _read('tv-lite.js')
    assigns = re.findall(r'player\.currentTime = ([^;]+);', js)
    # anchorCur + due / 1000: the pre-EOS fade of an intro / pre-roll clip (never the film)
    allowed = {'0', 'seekCtl.holdTarget >= 0 ? seekCtl.holdTarget : sec', 'target', 'from', 'at', 'anchorCur + due / 1000'}
    assert set(assigns) <= allowed, set(assigns) - allowed


def _pointer_block(src):
    start = src.index('    var PROGRESS_W = 1184;')
    end = src.index('\n    }\n', src.index('    function onPointerClick(')) + len('\n    }\n')
    return src[start:end]


POINTER_PRELUDE = r'''
var now = 1000000;
Date.prototype.getTime = function () { return now; };
function advance(ms) { now += ms; }
function mk(id, parent, extra) {
    var n = { id: id, nodeType: 1, parentNode: parent, className: '', style: {}, text: '' };
    for (var k in (extra || {})) n[k] = extra[k];
    return n;
}
var body = mk('body', null);
var document = { body: body };
var app = mk('lite-app', body);
var video = mk('lite-video', app);
var bar = mk('lite-player-bar', app);
var progress = mk('lite-progress', bar, { interactive: true,
    getBoundingClientRect: function () { return { left: 48, width: 1184 }; } });
var cursor = mk('lite-progress-cursor', progress);
var preview = mk('lite-progress-preview', progress);
var nodes = { 'lite-player-bar': bar, 'lite-progress': progress, 'lite-progress-cursor': cursor, 'lite-progress-preview': preview };
function $(id) { return nodes[id] || null; }
function hasClass(n, c) { return !!n && (' ' + n.className + ' ').indexOf(' ' + c + ' ') >= 0; }
function addClass(n, c) { if (n && !hasClass(n, c)) n.className = (n.className + ' ' + c).replace(/^ /, ''); }
function removeClass(n, c) { if (n) n.className = (' ' + n.className + ' ').replace(' ' + c + ' ', ' ').replace(/^ +| +$/g, ''); }
function setText(n, t) { n.text = t; }
function formatTime(s) { return String(Math.round(s)); }
var state = { mode: 'player' };
var player = { duration: 7200, phase: 'film', problem: false, trackOpen: false, scrubbing: false };
var seekSeries = { pending: false, timer: null };
var audioModal = { open: false, nodes: [] };
var trackModal = { options: [], index: 0 };
var pointer = { x: -1, y: -1, wheelAt: 0, keyAt: 0 };
var seeks = [];
var keys = [];
var bars = 0;
function seekable() { return player.duration > 0; }
function seekTo(at, how) { seeks.push([Math.round(at), how]); }
function hideSeekOsd() {}
function showBar() { bars += 1; }
function onPlayerKey(action) { keys.push(action); return true; }
function interactiveOf(n) { while (n && n !== body) { if (n.interactive) return n; n = n.parentNode; } return null; }
function locateTarget(n) { return n && n.id === 'lite-progress' ? { kind: 'player', id: 'lite-progress' } : null; }
function focusTarget() {}
function flagOfNode() { return null; }
function dispatchKey(a) { keys.push('dispatch:' + a); }
function closeTrackModal() {}
function chooseTrackOption() {}
function closeAudioModal() {}
function chooseAudioOption() {}
function closePlayer() {}
function togglePlay() {}
function seekPress() {}
function openTrackModal() {}
function advanceFromCommercial() {}
function onProKey() {}
'''


def _run_pointer(body):
    src = _read('tv-lite.js')
    code = POINTER_PRELUDE + _pointer_block(src) + '\n' + body
    out = _node(code)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout.strip().splitlines()[-1])


@needs_node
def test_a_drag_released_off_the_timeline_jumps_once_and_never_pauses():
    """TZ 057 §1.4.1: the click after a drag released off #lite-progress lands on a common ancestor (no target)."""
    res = _run_pointer(r'''
        var out = {};
        onPointerDown({ target: progress, clientX: 48 + 592 });                 // grab the bar at 50 %
        onProgressPointer({ target: app, clientX: 48 + 888 });                 // drag to 75 %, the pointer leaves the bar
        out.dragTime = Math.round(progressDrag.time);
        onPointerUp({ target: app, clientX: 48 + 888 });                       // release above the bar
        out.previewHidden = hasClass(preview, 'is-hidden');
        advance(40);
        onPointerClick({ target: app });                                       // the browser's click on the common ancestor
        out.keysAfterDrag = keys.slice();
        out.seeksAfterDrag = seeks.slice();
        advance(PROGRESS_CLICK_COOLDOWN_MS + 100);
        onPointerClick({ target: video });                                     // a real click on the picture still pauses
        out.keysLater = keys.slice();
        onPointerClick({ target: progress, clientX: 48 + 296 });               // a remote that only sends click jumps
        out.seeksLater = seeks.slice();
        console.log(JSON.stringify(out));
    ''')
    assert res['dragTime'] == 5400
    assert res['seeksAfterDrag'] == [[5400, 'drag']]
    assert res['keysAfterDrag'] == []                     # no onPlayerKey('select') → no pause
    assert res['previewHidden'] is True
    assert res['keysLater'] == ['select']
    assert res['seeksLater'] == [[5400, 'drag'], [1800, 'click']]


@needs_node
def test_a_tap_on_the_timeline_released_off_it_jumps_without_pausing():
    res = _run_pointer(r'''
        onPointerDown({ target: progress, clientX: 48 + 296 });
        onPointerUp({ target: bar, clientX: 48 + 296 });
        advance(10);
        onPointerClick({ target: bar });
        console.log(JSON.stringify({ seeks: seeks, keys: keys, active: progressDrag.active }));
    ''')
    assert res == {'seeks': [[1800, 'click']], 'keys': [], 'active': False}


@needs_node
def test_touch_drag_on_the_timeline_seeks_once_and_cancels_compat_mouse_events():
    """TZ 057 §1.4.2: touchstart / touchmove / touchend drive the same drag (ES5, listeners on #lite-progress)."""
    res = _run_pointer(r'''
        var prevented = 0;
        function te(list, ended) {
            var e = { target: progress, preventDefault: function () { prevented += 1; } };
            if (ended) { e.changedTouches = list; e.touches = []; } else { e.touches = list; }
            return e;
        }
        var out = {};
        onProgressTouchStart(te([{ clientX: 48 + 296, clientY: 650 }]));
        out.started = progressDrag.active && progressDrag.touch;
        onPointerUp({ target: app, clientX: 0 });                              // a stray mouseup does not end a touch drag
        out.stillActive = progressDrag.active;
        onProgressTouchMove(te([{ clientX: 48 + 592, clientY: 500 }]));       // the finger leaves the bar upwards
        out.moveTime = Math.round(progressDrag.time);
        onProgressTouchEnd(te([{ clientX: 48 + 888, clientY: 480 }], true));
        out.seeks = seeks.slice();
        out.previewHidden = hasClass(preview, 'is-hidden');
        advance(300);
        onPointerDown({ target: progress, clientX: 48 + 888 });                // compat mousedown → ignored
        out.compatActive = progressDrag.active;
        onPointerUp({ target: progress, clientX: 48 + 888 });
        onPointerClick({ target: progress, clientX: 48 + 888 });               // compat click → no second jump, no pause
        out.seeksAfterCompat = seeks.slice();
        out.keys = keys.slice();
        out.prevented = prevented;
        advance(1000);
        onProgressTouchStart(te([{ clientX: 48 + 100 }, { clientX: 48 + 900 }])); // pinch: ignored
        out.pinch = progressDrag.active;
        onProgressTouchStart(te([{ clientX: 48 + 100 }]));
        onProgressTouchCancel();
        out.cancelled = !progressDrag.active && !progressDrag.touch && seeks.length === 1;
        console.log(JSON.stringify(out));
    ''')
    assert res['started'] is True and res['stillActive'] is True
    assert res['moveTime'] == 3600
    assert res['seeks'] == [[5400, 'drag']] and res['previewHidden'] is True
    assert res['compatActive'] is False and res['seeksAfterCompat'] == [[5400, 'drag']] and res['keys'] == []
    assert res['prevented'] >= 3                          # touchstart (grab), touchmove, touchend
    assert res['pinch'] is False and res['cancelled'] is True


def test_pointer_and_touch_listeners_are_bound_and_released():
    js = _read('tv-lite.js')
    click = _js_function(js, 'onPointerClick')
    guard = "if (state.mode === 'player' && (progressDrag.active || progressDragJustEnded())) { showBar(); return; }"
    assert guard in click and click.index(guard) < click.index("onPlayerKey('select')")
    boot = _js_function(js, 'boot')
    assert 'bindProgressTouch(true);' in boot
    assert 'bindProgressTouch(false);' in _js_function(js, 'destroy')
    touch = _js_function(js, 'bindProgressTouch')
    for name in ('touchstart', 'touchmove', 'touchend', 'touchcancel'):
        assert "'%s'" % name in touch
    block = _pointer_block(js)
    assert not re.search(r'\b(let|const)\s|=>|`', block)   # ES5 for WebKit 537 (Orsay)


def test_node_cases_never_pass_the_program_on_the_command_line():
    """Build Player (windows) hit WinError 206 with ``node -e <program>``: the program must travel in a file."""
    src = Path(__file__).read_text(encoding='utf-8')
    assert "[NODE, " + "'-e'" not in src
    assert 'subprocess.run([NODE, str(script)]' in src
