"""The OSD track menu (kinosota_tracks.lua + the bundled osc.lua) in a real mpv: 0.35 in the build image, newer here."""
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from kinosota_player import cinema

pytestmark = pytest.mark.skipif(not (shutil.which('mpv') and shutil.which('ffmpeg')), reason='needs mpv and ffmpeg')

AUDIO = [('rus', 'Дубляж'), ('rus', 'Авторский одноголосый (А. Гаврилов)'), ('eng', 'Оригинал')]
# The 1280x720 OSD fallback (vo=null): lines of 35 px under the prompt, the list starts at y=330.
LIST_TOP, ROW = 330, 35
# Every wait below returns the moment its condition holds; the deadline only bounds a failure. It is generous because
# under full CPU load (scripts/soak.sh … load, TZ track-menu-race-fix-20261215) mpv's threads lag by seconds: its
# --log-file thread (one fflush per line; mpv blocks rather than drops a line when it falls behind, common/msg.c)
# once wrote nothing for more than the former 3 s while the player itself had already switched the track.
TIMEOUT = 20


def row_y(line):
    """The vertical middle of the menu's line (1-based) on the OSD."""
    return LIST_TOP + (line - 1) * ROW + ROW // 2


def focus_moves(log):
    """Every highlight change the menu logged, in order."""
    marker = '[kinosota_tracks] focus '
    return [int(line.split(marker, 1)[1]) for line in log.read_text(encoding='utf-8', errors='replace').splitlines()
            if marker in line]


def wait_log(log, needle, timeout=TIMEOUT):
    """mpv flushes --log-file asynchronously from the script thread; wait briefly before asserting."""
    deadline = time.monotonic() + timeout
    while True:
        text = log.read_text(encoding='utf-8', errors='replace')
        if needle in text or time.monotonic() >= deadline:
            return text
        time.sleep(0.02)


def wait_focus(log, expected, timeout=TIMEOUT):
    """The script handles its key events on its own thread, after mpv's core dispatched them: wait for the path."""
    deadline = time.monotonic() + timeout
    while True:
        moves = focus_moves(log)
        if moves == expected or time.monotonic() >= deadline:
            return moves
        time.sleep(0.01)


def make_film(tmp_path):
    subs = tmp_path / 'full.srt'
    subs.write_text('1\n00:00:00,000 --> 00:00:09,000\nПривет\n', encoding='utf-8')
    media = tmp_path / 'film.mkv'
    args = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10']
    for _ in AUDIO:
        args += ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000']
    args += ['-i', str(subs), '-map', '0:v']
    for n in range(len(AUDIO)):
        args += ['-map', f'{n + 1}:a']
    args += ['-map', f'{len(AUDIO) + 1}:s', '-t', '9', '-c:v', 'libx264', '-c:a', 'ac3', '-ac', '6', '-ar', '48000',
             '-c:s', 'srt']
    for n, (lang, title) in enumerate(AUDIO):
        args += [f'-metadata:s:a:{n}', f'language={lang}', f'-metadata:s:a:{n}', f'title={title}',
                 f'-disposition:a:{n}', 'default' if n == 0 else '0']
    args += ['-metadata:s:s:0', 'language=rus', '-metadata:s:s:0', 'title=Full', '-disposition:s:0', '0', str(media)]
    subprocess.run(args, check=True, timeout=60)
    return media


class Ipc:
    def __init__(self, path):
        if not hasattr(socket, 'AF_UNIX'):
            pytest.skip('AF_UNIX not supported on this platform')
        deadline = time.monotonic() + 15
        while True:
            try:
                self.sock = socket.socket(socket.AF_UNIX)
                self.sock.connect(str(path))
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.05)
        self.sock.settimeout(10)
        self.buffer, self.events, self.request = b'', [], 0
        self.pointer_at = None

    def _read(self):
        while b'\n' not in self.buffer:
            self.buffer += self.sock.recv(65536)
        line, self.buffer = self.buffer.split(b'\n', 1)
        return json.loads(line)

    def command(self, *args):
        self.request += 1
        self.sock.sendall(json.dumps({'command': list(args), 'request_id': self.request}).encode() + b'\n')
        while True:
            reply = self._read()
            if 'event' in reply:
                self.events.append(reply)
            elif reply.get('request_id') == self.request:
                return reply.get('data') if reply.get('error') == 'success' else None

    def press_on_open(self, kind, *commands, timeout=TIMEOUT):
        """Open the menu and send `commands` the instant its «kinosota-menu open» broadcast arrives: no polling
        interval, no sleep - the way the host reacts. The broadcast itself is consumed here."""
        self.request += 1
        self.sock.sendall(json.dumps({'command': ['script-message-to', 'kinosota_tracks', 'open', kind],
                                      'request_id': self.request}).encode() + b'\n')
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            reply = self._read()
            args = reply.get('args') or []
            if reply.get('event') == 'client-message' and args[:3] == [cinema.MENU_STATE_MESSAGE, 'open', kind]:
                for command in commands:  # Fire and forget; command() skips these replies later.
                    self.request += 1
                    self.sock.sendall(json.dumps({'command': list(command), 'request_id': self.request}).encode()
                                      + b'\n')
                return
            if 'event' in reply:
                self.events.append(reply)
        raise AssertionError('the menu never said open')

    def menu_state(self, timeout=TIMEOUT):
        """The next «script-message kinosota-menu …» the script broadcast."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for event in list(self.events):
                self.events.remove(event)
                args = event.get('args') or []
                if event.get('event') == 'client-message' and args[:1] == [cinema.MENU_STATE_MESSAGE]:
                    return args[1:]
            self.command('get_property', 'pid')  # Pulls the events queued meanwhile.
            time.sleep(0.02)
        raise AssertionError('the menu sent no state message')

    def pointer(self, x, y, timeout=TIMEOUT):
        """Move the pointer and return once mpv's core has taken the move out of its input queue.

        mpv drops a key once --input-key-fifo-size (7) commands wait in that queue for the core. IPC commands sent
        1 ms apart can outrun a core starved of CPU: under full load the 4th/5th wheel notch (and the ENTER) of a
        burst were lost before the script saw them (TZ track-menu-race-fix-20261215, evidence/soak/load-runs.log).
        The queue is a FIFO and `mouse-pos` changes only when the core dequeues the move, so every key sent before
        it has been dispatched too: a notch and its jiggles never queue more than cinema.MENU_WHEEL_MAX_STEPS
        commands, like the host. No sleep, no retry of the key itself."""
        assert (x, y) != self.pointer_at, 'a move to the same point is no move: mpv would not queue it'
        self.pointer_at = (x, y)
        self.command('mouse', x, y)
        deadline = time.monotonic() + timeout
        while True:
            pos = self.command('get_property', 'mouse-pos') or {}
            if (pos.get('x'), pos.get('y')) == (x, y):
                return
            if time.monotonic() >= deadline:
                raise AssertionError(f'mpv never dequeued the move to {x},{y}: mouse-pos = {pos!r}')
            time.sleep(0.005)

    def wait(self, name, check, timeout=TIMEOUT):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = self.command('get_property', name)
            if check(value):
                return value
            time.sleep(0.05)
        raise AssertionError(f'{name} = {value!r}')


@pytest.fixture
def mpv(tmp_path):
    if not hasattr(socket, 'AF_UNIX'):
        pytest.skip('AF_UNIX not supported on this platform')
    media = make_film(tmp_path)
    sock_dir = None
    if sys.platform == 'darwin' or len(str(tmp_path / 'mpv.sock').encode()) >= 100:
        import tempfile
        sock_dir = Path(tempfile.mkdtemp(prefix='kino_'))
        sock = sock_dir / 'm.sock'
    else:
        sock = tmp_path / 'mpv.sock'
    log = tmp_path / 'mpv.log'
    options = dict(cinema.FILM_OPTIONS)
    process = subprocess.Popen(['mpv', '--no-config', '--idle=no', '--vo=null', '--ao=null', '--pause', '--osc=no',
                                f'--scripts={options["scripts"]}', f'--script-opts={options["script-opts"]}',
                                f'--input-ipc-server={sock}', f'--log-file={log}', str(media)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ipc = Ipc(sock)
        ipc.wait('track-list', lambda tracks: tracks and len([t for t in tracks if t['type'] == 'audio']) == 3)
        yield ipc, log
    finally:
        process.terminate()
        process.wait(10)
        if sock_dir and sock_dir.exists():
            shutil.rmtree(sock_dir, ignore_errors=True)
    text = log.read_text(errors='replace')
    assert 'Lua error' not in text and '[kinosota_tracks] error' not in text.lower(), text[-4000:]
    assert not [line for line in text.splitlines() if '[osc]' in line and ' e]' in line.lower()], text[-4000:]


def test_the_scripts_ship_with_the_package_and_only_the_film_core_loads_them():
    assert cinema.OSC_SCRIPT.is_file() and cinema.TRACK_MENU_SCRIPT.is_file()
    options, intro = dict(cinema.FILM_OPTIONS), dict(cinema.INTRO_OPTIONS)
    assert options['scripts'].split(os.pathsep) == [str(cinema.OSC_SCRIPT), str(cinema.TRACK_MENU_SCRIPT)]
    assert options['osc'] == 'no'  # The built-in OSC would ignore the menu; the bundled copy replaces it.
    assert 'osc-visibility=never' in options['script-opts'].split(',')  # Hidden under the intro.
    assert 'scripts' not in intro and 'script-opts' not in intro and intro['osc'] == 'no'
    osc = cinema.OSC_SCRIPT.read_text(encoding='utf-8')
    assert osc.count('open_track_menu("audio")') == 1 and osc.count('open_track_menu("sub")') == 1
    assert 'set_track("audio", -1)' not in osc and 'set_track("sub", -1)' not in osc


def test_audio_menu_lists_every_track_like_select_lua_and_wheel_enter_switch_in_place(mpv):
    ipc, log = mpv
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('keypress', 'WHEEL_DOWN')
    ipc.command('keypress', 'WHEEL_DOWN')
    ipc.command('keypress', 'WHEEL_UP')
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 2) == 2
    assert ipc.command('get_property', 'pause') is True  # Nothing else happened to the film.
    text = wait_log(log, 'row ○ Оригинал (eng ac3 6ch 48 kHz)')
    assert 'menu Select an audio track:' in text
    assert 'row ● Дубляж (rus ac3 6ch 48 kHz) [default]' in text
    assert 'row ○ Авторский одноголосый (А. Гаврилов) (rus ac3 6ch 48 kHz)' in text
    assert 'row ○ Оригинал (eng ac3 6ch 48 kHz)' in text


def test_a_left_click_on_a_line_chooses_it_and_esc_or_a_click_outside_close_the_menu(mpv):
    ipc, _ = mpv
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('keypress', 'ESC')
    assert ipc.menu_state() == ['closed'] and ipc.command('get_property', 'aid') == 1
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('mouse', 2, 2)  # Far outside the centred menu.
    ipc.command('keypress', 'MBTN_LEFT')
    assert ipc.menu_state() == ['closed'] and ipc.command('get_property', 'aid') == 1
    # The 1280x720 OSD fallback (vo=null): 3 lines of 35 px under the prompt, the list starts at y=330.
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('mouse', 640, 330 + 2 * 35 + 17)
    ipc.command('keypress', 'MBTN_LEFT')
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 3) == 3


def test_subtitle_menu_starts_with_subtitles_off_and_sets_sid(mpv):
    ipc, log = mpv
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'sub')
    assert ipc.menu_state() == ['open', 'sub']
    ipc.command('keypress', 'DOWN')
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed'] and ipc.wait('sid', lambda sid: sid == 1) == 1
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'sub')
    assert ipc.menu_state() == ['open', 'sub']
    ipc.command('keypress', 'UP')
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed'] and ipc.wait('sid', lambda sid: sid is False) is False
    text = wait_log(log, 'row ○ Full (rus subrip)')
    assert 'menu Select a subtitle track:' in text
    assert 'row ● Выключить субтитры' in text and 'row ○ Full (rus subrip)' in text


def test_a_fast_wheel_spin_moves_the_highlight_strictly_down_while_the_hand_jiggles_the_mouse(mpv):
    ipc, log = mpv
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.pointer(640, row_y(1))  # The pointer rests on the first (highlighted) line.
    for n in range(6):  # A burst of wheel notches; the hand on the mouse shifts it by a pixel or two each time.
        ipc.command('keypress', 'WHEEL_DOWN')
        ipc.pointer(641 + n % 2, row_y(1) + n % 3 - 1)  # Each notch reaches the script (mpv's input FIFO holds 7).
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 3) == 3  # The last line: the wheel won.
    wait_log(log, 'chose aid=3')  # Logged after the last focus line: the log holds the whole path now.
    assert focus_moves(log) == [2, 3]  # Strictly down, never back to the line under the pointer.


def test_wheel_up_and_down_bursts_never_bounce_and_a_real_mouse_move_picks_a_line_again(mpv):
    ipc, log = mpv
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.pointer(640, row_y(1))
    for name in ('WHEEL_DOWN', 'WHEEL_DOWN', 'WHEEL_UP', 'WHEEL_UP', 'WHEEL_DOWN'):
        ipc.command('keypress', name)
        ipc.pointer(641, row_y(1) + 1)  # Jiggle within the slop (each notch reaches the script: the FIFO holds 7).
        ipc.pointer(640, row_y(1))
    assert wait_focus(log, [2, 3, 2, 1, 2]) == [2, 3, 2, 1, 2]  # The script turned the last notch (lock armed)...
    time.sleep(0.5)  # ...the wheel lock is over...
    ipc.pointer(640, row_y(3))  # ...and the pointer really moves to the third line: it is highlighted.
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 3) == 3
    wait_log(log, 'chose aid=3')
    assert focus_moves(log) == [2, 3, 2, 1, 2, 3]  # Exactly the wheel's path (no hover in between), then the move.


def section_at_broadcasts(text):
    """For every «kinosota-menu open|closed» the script broadcast (mpv logs each command it runs), whether the
    script's forced input section held the menu's ESC binding, defined and enabled, at that moment."""
    section = 'input_forced_kinosota_tracks'
    contents, enabled, seen = '', False, []
    for line in text.splitlines():
        if 'Run command: define-section' in line and f'"{section}"' in line:
            contents, enabled = line, False
        elif 'Run command: enable-section' in line and f'"{section}"' in line:
            enabled = True
        elif 'Run command: script-message,' in line and f'"{cinema.MENU_STATE_MESSAGE}"' in line:
            seen.append(('open' if '"open"' in line else 'closed', enabled and 'kinosota-menu-ESC' in contents))
    return seen


def wait_count(log, needle, count, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    while True:
        text = log.read_text(encoding='utf-8', errors='replace')
        if text.count(needle) >= count or time.monotonic() >= deadline:
            return text
        time.sleep(0.01)  # No busy loop: it would take CPU from the very mpv threads it waits for.


def test_a_key_pressed_the_instant_the_menu_says_open_reaches_the_menu(mpv):
    """0.4.8 (TZ track-menu-race-fix-20261215): «kinosota-menu open» left before mpv applied the script's forced input
    section (defaults.lua flushes it when the script goes idle, after render()), so a key sent at once fell through
    to mpv's own bindings and the menu stayed open (about 1 run in 4-5 of the ESC check). The menu must take ESC /
    ENTER / DOWN / a click sent the very instant it says open."""
    ipc, log = mpv
    ipc.press_on_open('audio', ('keypress', 'DOWN'))  # Focus starts on the playing track (line 1) and moves to 2...
    wait_log(log, '[kinosota_tracks] focus 2')
    ipc.command('keypress', 'ENTER')
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 2) == 2  # ...so DOWN reached the menu.
    ipc.press_on_open('audio', ('keypress', 'ENTER'))  # ENTER on the focused (playing) line closes the menu.
    assert ipc.menu_state() == ['closed']
    ipc.press_on_open('audio', ('mouse', 640, row_y(3)), ('keypress', 'MBTN_LEFT'))  # A click on the third line.
    assert ipc.menu_state() == ['closed']
    assert ipc.wait('aid', lambda aid: aid == 3) == 3
    for cycle in range(12):  # The original failure: ESC at once.
        ipc.press_on_open('audio', ('keypress', 'ESC'))
        assert ipc.menu_state() == ['closed'], f'cycle {cycle}: ESC missed the menu'
    assert ipc.command('get_property', 'aid') == 3
    text = wait_count(log, '[kinosota_tracks] menu closed', 15)
    states = section_at_broadcasts(text)
    if not states:
        pytest.skip('this mpv does not log the commands it runs')
    assert [state for state, _ in states] == ['open', 'closed'] * 15
    assert all(live for state, live in states if state == 'open'), states  # Keys live before «open»...
    assert not any(live for state, live in states if state == 'closed'), states  # ...and gone before «closed».


def test_a_quick_open_close_storm_leaves_no_binding_or_timer_behind(mpv):
    """Fast toggles, clicks that close the menu (double-click guard), a reopen and end-of-file: every «open» is
    paired with one «closed», the menu's keys are gone afterwards and the guard timer never piles up."""
    ipc, log = mpv
    for _ in range(4):
        ipc.press_on_open('audio', ('mouse', 2, 2), ('keypress', 'MBTN_LEFT'))  # Click outside: close + guard.
        assert ipc.menu_state() == ['closed']
    for _ in range(3):
        ipc.command('script-message-to', 'kinosota_tracks', 'toggle', 'sub')
        assert ipc.menu_state() == ['open', 'sub']
        ipc.command('script-message-to', 'kinosota_tracks', 'toggle', 'sub')
        assert ipc.menu_state() == ['closed']
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'sub')  # A reopen keeps the bindings, no broadcast.
    ipc.command('keypress', 'ESC')
    assert ipc.menu_state() == ['closed']
    ipc.command('script-message-to', 'kinosota_tracks', 'open', 'audio')
    assert ipc.menu_state() == ['open', 'audio']
    ipc.command('loadfile', ipc.command('get_property', 'path'), 'replace')  # end-file closes the menu.
    assert ipc.menu_state() == ['closed']
    text = wait_count(log, '[kinosota_tracks] menu closed', 9)
    states = section_at_broadcasts(text)
    if states:
        assert [state for state, _ in states] == ['open', 'closed'] * 9
        assert not states[-1][1]
    time.sleep(0.6)  # Past the double-click guard (0.5 s): its single timer fired and dropped the binding.
    left = [b for b in ipc.command('get_property', 'input-bindings') or []
            if 'kinosota_tracks/kinosota-menu-' in b.get('cmd', '')]
    assert left == []  # No menu key, no double-click guard stays bound.
