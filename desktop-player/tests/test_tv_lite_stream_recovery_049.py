"""0.4.9 (TZ playback-resilience-all-players): /tv/lite StreamRecovery (ES5, every engine).

The StreamRecovery block of tv-lite.js runs in node against fakes of the player, the API and the film restart:
a premature 'ended' never closes the player, errors and stalls after the first frame reopen the film at the same
second with the same voice, a fresh lease is taken after finishing the old one, the budget is bounded.
"""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TV_LITE = ROOT / 'kinosota_player' / 'assets' / 'tv_lite' / 'tv-lite.js'
NODE = shutil.which('node')

pytestmark = pytest.mark.skipif(NODE is None, reason='node is required for the tv-lite runtime tests')


def recovery_block():
    code = TV_LITE.read_text(encoding='utf-8')
    start = code.index('    var STREAM_RECOVERY_MARGIN_S')
    end = code.index('    })();\n', code.index('    var StreamRecovery = (function () {')) + len('    })();\n')
    return code[start:end]


HARNESS = r"""
var vm = require('vm');
var block = process.argv[1];
var scenario = process.argv[2];
var nowMs = 1000000;
function FakeDate() { this.t = nowMs; }
FakeDate.prototype.getTime = function () { return this.t; };
var timers = [], intervals = [], log = [];
function thenable(value, fail) {
  return { then: function (ok, bad) { if (fail) { if (bad) bad(value); } else if (ok) ok(value); return thenable(value, fail); },
           'catch': function () { return this; } };
}
var ctx = {
  Date: FakeDate, Math: Math, Number: Number, String: String, Error: Error,
  setTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; },
  clearTimeout: function () {},
  setInterval: function (fn, ms) { intervals.push({ fn: fn, ms: ms }); return intervals.length; },
  clearInterval: function () {},
  BRIDGE: false,
  player: { card: { play: { id: 'movie-1', kind: 'movie' } }, phase: 'film', firstFrame: true, loadId: 7,
            currentTime: 1800, engineTime: 1800, duration: 7200, paused: false, audioSwitching: false,
            stream: { url: 'https://media/s/1', sessionId: 'sid-1' }, sessionId: 'sid-1', audioOrdinal: 0 },
  seekCtl: { busy: false, holdTarget: -1, holdUntil: 0 },
  resolveStreamResult: { url: 'https://media/s/2', sessionId: 'sid-2', heartbeat: 20 },
  resolveFails: null,
  api: {
    stopPlayback: function (sid) { log.push('stop:' + sid); return thenable({ ok: true }); },
    bridgeMediaVariant: function () { return thenable({}); }
  },
  resolveStream: function () { log.push('resolve'); return ctx.resolveFails ? thenable(ctx.resolveFails, true) : thenable(ctx.resolveStreamResult); },
  adoptStreamSession: function (s) { log.push('adopt:' + s.sessionId); ctx.player.sessionId = s.sessionId; },
  audioVariantCapable: function () { return true; },
  bridgeMediaId: function () { return null; },
  withAudioParam: function (url, n) { return url + '?a=' + n; },
  restartFilmAt: function (stream, at) { log.push('restart:' + stream.url + '@' + at); ctx.player.loadId += 1; ctx.player.firstFrame = false; },
  playerProblem: function (kind) { log.push('problem:' + kind); },
  playerMessage: function (text) { log.push('msg:' + text); },
  stageMessage: function (text, reason) { log.push('stage:' + reason + ':' + text); return true; },
  reportTvDiag: function (tag, detail) { log.push('diag:' + tag); },
  closePlayer: function () { log.push('close'); }
};
vm.createContext(ctx);
vm.runInContext(block + '\nthis.SR = StreamRecovery;', ctx);
var SR = ctx.SR, p = ctx.player, out = {};
function fire() { var t = timers.shift(); out.delays = (out.delays || []).concat([t.ms]); t.fn(); }
function frame() { p.firstFrame = true; SR.armed(); }
if (scenario === 'ended_early') {
  out.ended = SR.ended();
  out.closedBeforeTimer = log.indexOf('close') >= 0;
  fire();
  out.endedAtTheEnd = (function () { p.currentTime = 7190; p.firstFrame = true; return SR.ended(); })();
} else if (scenario === 'refresh_voice') {
  p.audioOrdinal = 2;
  SR.problem('error'); fire();            // 1st: same stream
  p.currentTime = 1799; SR.problem('error'); fire();   // 2nd: fresh lease, old one finished first
} else if (scenario === 'stall') {
  frame();
  var tick = intervals[intervals.length - 1].fn;
  tick();
  for (var i = 0; i < 23; i++) { nowMs += 2000; tick(); }
  out.afterStall = timers.length;
} else if (scenario === 'paused') {
  frame(); p.paused = true;
  var t2 = intervals[intervals.length - 1].fn;
  for (var j = 0; j < 60; j++) { nowMs += 2000; t2(); }
  out.afterPause = timers.length;
} else if (scenario === 'budget') {
  var results = [];
  for (var k = 0; k < 7; k++) { results.push(SR.problem('error')); if (timers.length) fire(); p.firstFrame = false; }
  out.results = results;
  out.afterGiveUp = SR.problem('error');
} else if (scenario === 'viewer_launch') {
  p.firstFrame = false;
  out.result = SR.problem('error');
} else if (scenario === 'final_error') {
  SR.problem('error'); fire();
  ctx.resolveFails = { status: 401 };
  SR.problem('error'); fire();
  out.retryAfterFinal = SR.problem('error');
} else if (scenario === 'stuck') {
  SR.problem('error'); fire();
  p.currentTime = 1798; p.firstFrame = true; SR.problem('error'); fire();
  p.currentTime = 1797; p.firstFrame = true; SR.problem('error'); fire();
} else if (scenario === 'lease_lost') {
  SR.leaseLost();
  SR.problem('error'); fire();
}
out.log = log;
process.stdout.write(JSON.stringify(out));
"""


def run(scenario):
    result = subprocess.run([NODE, '-e', HARNESS, recovery_block(), scenario], capture_output=True, text=True,
                            timeout=30, check=True)
    return json.loads(result.stdout)


def test_premature_ended_never_closes_the_player_and_reopens_at_the_same_second():
    out = run('ended_early')
    assert out['ended'] is True and not out['closedBeforeTimer'] and 'close' not in out['log']
    assert 'restart:https://media/s/1@1797' in out['log']  # 1st attempt: the same stream, same second.
    assert out['delays'] == [1000]
    assert out['endedAtTheEnd'] is False  # The real end still closes normally.


def test_second_attempt_finishes_the_old_lease_takes_a_fresh_one_and_keeps_the_voice():
    log = run('refresh_voice')['log']
    assert 'restart:https://media/s/1?a=2@1797' not in log
    assert log.index('stop:sid-1') < log.index('resolve') < log.index('adopt:sid-2')
    assert 'restart:https://media/s/2?a=2@1796' in log


def test_frozen_clock_after_the_first_frame_is_a_stall_but_a_pause_is_not():
    assert run('stall')['afterStall'] == 1
    assert 'diag:rec' in run('stall')['log']
    assert run('paused')['afterPause'] == 0


def test_budget_is_bounded_and_then_the_problem_screen_takes_over():
    out = run('budget')
    assert out['results'] == [True] * 6 + [False]
    assert out['delays'] == [1000, 2000, 4000, 8000, 15000, 30000]
    assert out['afterGiveUp'] is False and 'diag:rec_give_up' in out['log']


def test_a_viewer_launch_before_its_first_frame_stays_with_the_start_rescue():
    assert run('viewer_launch')['result'] is False


def test_signed_out_answer_ends_the_reconnects_on_the_problem_screen():
    out = run('final_error')
    assert 'problem:error' in out['log'] and out['retryAfterFinal'] is False


def test_a_damaged_spot_is_stepped_over_instead_of_looping():
    log = run('stuck')['log']
    restarts = [line for line in log if line.startswith('restart:')]
    assert restarts[0].endswith('@1797') and restarts[1].endswith('@1795') and restarts[2].endswith('@1805')


def test_a_lapsed_lease_asks_a_fresh_one_on_the_first_reconnect():
    log = run('lease_lost')['log']
    assert log.index('stop:sid-1') < log.index('resolve') and 'restart:https://media/s/2@1797' in log


def test_hooks_route_every_engine_end_error_and_stall_through_stream_recovery():
    code = TV_LITE.read_text(encoding='utf-8')
    ended = code[code.index('    function onPlaybackEnded() {'):]
    assert ended.index("StreamRecovery.ended()") < ended.index('closePlayer();')
    problem = code[code.index('    function playerProblem(kind) {'):]
    assert problem.index('StreamRecovery.problem(kind)') < problem.index("audioRestore('problem')")
    mark = code[code.index('    function markFrame() {'):]
    assert mark.index('StreamRecovery.armed()') < mark.index('    function ', 10)
    close = code[code.index('    function closePlayer() {'):]
    assert close.index('StreamRecovery.reset()') < close.index('endSession();')
    assert re.search(r'function startStream\(\) \{[^}]*StreamRecovery\.reset\(\)', code)
    block = recovery_block()
    assert not re.search(r'=>|`|\b(?:let|const)\s+[A-Za-z_$\[{]|\bclass\s+[A-Za-z_$]', block)


def test_reconnect_status_goes_through_the_stage_gate_and_never_over_the_commercials():
    log = run('ended_early')['log']
    assert 'stage:film_reconnect:Связь прервалась — переподключаемся…' in log
    assert not any(line.startswith('msg:Связь') for line in log)
    code = TV_LITE.read_text(encoding='utf-8')
    gate = code[code.index('    function stageMessage(text, reason) {'):]
    gate = gate[:gate.index('\n    }\n') + len('\n    }\n')]
    harness = r'''
var vm = require('vm');
var shown = [];
var ctx = { Date: Date, String: String, player: { problem: false, phase: 'intro', firstFrame: false, ready: false,
            filmWaitSince: 0, filmBytesReady: false }, FILM_WAIT_LABEL_MS: 1500,
            hasAdAhead: function () { return false; }, msgDiag: function () {},
            playerMessage: function (t) { shown.push(t); } };
vm.createContext(ctx);
vm.runInContext(process.argv[1] + '\nthis.gate = stageMessage;', ctx);
var out = {};
out.intro = ctx.gate('R', 'film_reconnect');
ctx.player.phase = 'ad'; out.ad = ctx.gate('R', 'film_reconnect');
ctx.player.phase = 'film'; out.reopening = ctx.gate('R', 'film_reconnect');
ctx.player.problem = true; out.problem = ctx.gate('R', 'film_reconnect');
out.shown = shown;
process.stdout.write(JSON.stringify(out));
'''
    result = subprocess.run([NODE, '-e', harness, gate], capture_output=True, text=True, timeout=30, check=True)
    out = json.loads(result.stdout)
    assert out['intro'] is False and out['ad'] is False and out['problem'] is False
    assert out['reopening'] is True and out['shown'] == ['R']
