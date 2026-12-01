"""Cross-platform firewall checks, OS installer rules, CORS headers, and 401/LAN diagnostics."""
import os
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace
import urllib.request
import httpx
import pytest
from PySide6.QtWidgets import QApplication

from kinosota_player import firewall, tv_section as tv_section_module
from kinosota_player.api import ApiError
from kinosota_player.app import Window
from kinosota_player.tv_bridge import TvBridge


def _res(rc=0, stdout='', stderr=''):
    return SimpleNamespace(returncode=rc, stdout=stdout, stderr=stderr)


# ---------------- Linux firewall detection & helper ----------------
def test_linux_firewall_states_and_language(tmp_path):
    stamp = tmp_path / 'allowed-ports'
    off = firewall.inspect_firewall(
        18470, system='Linux',
        run=lambda argv, **kw: _res(1),
        which=lambda name: '/usr/bin/' + name if name == 'systemctl' else None,
        stamp_path=stamp,
    )
    assert off.state == 'ready' and not off.can_fix

    # UFW active, not yet stamped, deb helper present -> blocked with 1-click pkexec fix
    ufw_blocked = firewall.inspect_firewall(
        18470, system='Linux',
        run=lambda argv, **kw: _res(0 if argv[-1] == 'ufw' else 1),
        which=lambda name: '/usr/bin/' + name if name == 'systemctl' else None,
        is_file=lambda p: p in ('/usr/bin/pkexec', firewall.LINUX_HELPER),
        stamp_path=stamp,
    )
    assert ufw_blocked.state == 'blocked' and ufw_blocked.can_fix and 'UFW' in ufw_blocked.title
    assert '18470' in ufw_blocked.action_label and len(ufw_blocked.steps) == 2

    # Without deb helper (source/portable run) -> copyable ufw command
    portable = firewall.inspect_firewall(
        18470, system='Linux', language='en',
        run=lambda argv, **kw: _res(0 if argv[-1] == 'ufw' else 1),
        which=lambda name: '/usr/bin/' + name if name == 'systemctl' else None,
        is_file=lambda p: False,
        stamp_path=stamp,
    )
    assert portable.state == 'blocked' and not portable.can_fix
    assert '192.168.0.0/16 to any port 18470' in portable.manual_command
    assert 'Linux firewall (UFW) may block port 18470' in portable.title

    # After postinst / helper stamps the port -> ready, with optional re-check button
    stamp.write_text('18470\n', encoding='utf-8')
    stamped = firewall.inspect_firewall(
        18470, system='Linux',
        run=lambda argv, **kw: _res(0 if argv[-1] == 'ufw' else 1),
        which=lambda name: '/usr/bin/' + name if name == 'systemctl' else None,
        is_file=lambda p: p in ('/usr/bin/pkexec', firewall.LINUX_HELPER),
        stamp_path=stamp,
    )
    assert stamped.state == 'ready' and stamped.can_fix

    # firewalld active without rich-rule -> blocked; with rich-rule -> ready
    fwd_only = firewall.inspect_firewall(
        18470, system='Linux',
        run=lambda argv, **kw: _res(0 if argv[-1] == 'firewalld' else 1),
        which=lambda name: '/usr/bin/' + name if name in ('systemctl', 'firewall-cmd') else None,
        is_file=lambda p: True,
        stamp_path=tmp_path / 'none',
    )
    assert fwd_only.state == 'blocked' and 'firewalld' in fwd_only.title
    fwd_ok = firewall.inspect_firewall(
        18470, system='Linux',
        run=lambda argv, **kw: _res(0 if (argv[-1] == 'firewalld' or '--query-rich-rule=' in ' '.join(argv)) else 1),
        which=lambda name: '/usr/bin/' + name if name in ('systemctl', 'firewall-cmd') else None,
        is_file=lambda p: True,
        stamp_path=tmp_path / 'none',
    )
    assert fwd_ok.state == 'ready'

    # Verified external LAN request always wins
    verified = firewall.inspect_firewall(18470, external_requests=1, system='Linux', stamp_path=tmp_path / 'none')
    assert verified.state == 'ready' and not verified.can_fix


def test_linux_apply_fix_and_port_validation(monkeypatch, tmp_path):
    with pytest.raises(ValueError):
        firewall.linux_fix_command(80)
    with pytest.raises(ValueError):
        firewall.linux_fix_command(True)
    helper = tmp_path / 'allow'
    pk = tmp_path / 'pkexec'
    helper.write_text('#!/bin/sh\n', encoding='utf-8')
    pk.write_text('#!/bin/sh\n', encoding='utf-8')
    assert firewall.linux_fix_command(18470, helper_path=helper, pkexec_path=pk) == [str(pk), str(helper), 'allow', '18470']

    monkeypatch.setattr(firewall, 'linux_fix_command', lambda port: ['/usr/bin/pkexec', '/usr/libexec/kinosota-tv-bridge-firewall', 'allow', str(port)])
    assert firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(0))[0] is True
    ok, msg = firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(126))
    assert ok is False and 'отменена' in msg
    ok_en, msg_en = firewall.apply_fix(18470, system='Linux', language='en', run=lambda argv, **kw: _res(127))
    assert ok_en is False and 'cancelled' in msg_en.lower()


# ---------------- Windows Defender Firewall evaluation ----------------
@pytest.mark.parametrize('snapshot,state,needle', [
    ({'profiles': [{'name': 'Private', 'enabled': False}, {'name': 'Public', 'enabled': False}], 'categories': ['Private'], 'rules': []}, 'ready', 'отключён'),
    ({'profiles': [{'name': 'Private', 'enabled': True}, {'name': 'Public', 'enabled': True}], 'categories': ['Private'],
      'rules': [{'name': 'kinosota-player.exe', 'action': 'Block', 'profile': 'Private, Public'}]}, 'blocked', 'Отмена'),
    ({'profiles': [{'name': 'Private', 'enabled': True}, {'name': 'Public', 'enabled': True}], 'categories': ['Public'],
      'rules': [{'name': 'KINOSOTA Player', 'action': 'Allow', 'profile': 'Private'}]}, 'blocked', 'Общественная'),
    ({'profiles': [{'name': 'Private', 'enabled': True}, {'name': 'Public', 'enabled': True}], 'categories': ['Public'],
      'rules': [{'name': 'KINOSOTA Player TV Bridge', 'action': 'Allow', 'profile': 'Any'}]}, 'ready', 'разрешён'),
    ({'profiles': [{'name': 'Private', 'enabled': True}], 'categories': ['Private'], 'rules': []}, 'prompt', 'галочки'),
])
def test_windows_firewall_evaluator_covers_block_public_mismatch_and_prompt(snapshot, state, needle):
    st = firewall.evaluate_windows_snapshot(snapshot, 18470)
    assert st.state == state and needle in (st.title + ' ' + st.detail + ' '.join(st.steps))
    if state in ('blocked', 'prompt'):
        assert st.can_fix and st.can_open_settings


def test_windows_probe_and_script_generation():
    payload = json.dumps({'profiles': [{'name': 'Public', 'enabled': True}], 'categories': ['Public'], 'rules': []})
    st = firewall.inspect_firewall(
        18470, system='Windows', executable=r'C:\Users\Test\AppData\Local\Programs\KINOSOTA Player\kinosota-player.exe',
        which=lambda n: 'powershell.exe' if 'powershell' in n else None,
        run=lambda argv, **kw: _res(0, payload),
    )
    assert st.state == 'prompt' and st.can_fix
    fallback = firewall.inspect_firewall(
        18470, system='Windows', language='en',
        which=lambda n: 'powershell.exe' if 'powershell' in n else None,
        run=lambda argv, **kw: _res(1, ''),
    )
    assert fallback.state == 'prompt' and 'Allow in Windows Firewall' in fallback.action_label
    script = firewall._windows_fix_script(r"C:\Apps\O'Connor\kinosota-player.exe")
    assert "O''Connor" in script and "18470-18489" in script and "LocalSubnet" in script and "Domain,Private,Public" in script


# ---------------- macOS Application Firewall ----------------
def test_macos_firewall_states_and_osascript_fix(tmp_path):
    app_exe = tmp_path / 'KINOSOTA Player.app' / 'Contents' / 'MacOS' / 'kinosota-player'
    app_exe.parent.mkdir(parents=True)
    app_exe.write_text('bin', encoding='utf-8')

    alf_off = firewall.inspect_firewall(
        18470, system='Darwin', executable=app_exe,
        is_file=lambda p: p == firewall.MAC_SOCKETFILTERFW,
        run=lambda argv, **kw: _res(0, 'Firewall is disabled. (State = 0)'),
    )
    assert alf_off.state == 'ready' and alf_off.can_open_settings and 'локальной сети' in alf_off.detail.lower()

    alf_on = firewall.inspect_firewall(
        18470, system='Darwin', executable=app_exe,
        is_file=lambda p: p in (firewall.MAC_SOCKETFILTERFW, '/usr/bin/osascript'),
        run=lambda argv, **kw: _res(0, 'Firewall is enabled. (State = 1)' if '--getglobalstate' in argv else 'App is blocked'),
    )
    assert alf_on.state == 'blocked' and alf_on.can_fix and any('Локальная сеть' in s for s in alf_on.steps)

    seen = []
    ok, msg = firewall.apply_fix(
        18470, system='Darwin', executable=app_exe,
        is_file=lambda p: p == '/usr/bin/osascript',
        run=lambda argv, **kw: seen.append(argv) or _res(0),
    )
    assert ok is True and seen[0][0] == '/usr/bin/osascript' and seen[0][-1].endswith('KINOSOTA Player.app')


# ---------------- .deb helper script & Windows .iss verification ----------------
def _write_deb_stage(tmp_path):
    module_path = Path(__file__).parents[1] / 'packaging' / 'linux_metadata.py'
    spec = importlib.util.spec_from_file_location('linux_metadata', module_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    stage = tmp_path / 'stage'
    (stage / 'opt/player').mkdir(parents=True)
    (stage / 'opt/player/app').write_bytes(b'x')
    mod.write_metadata(stage, '0.3.2', 'amd64', '2.36')
    return stage


def test_deb_metadata_contains_firewall_helper_and_cleanup(tmp_path):
    stage = _write_deb_stage(tmp_path)
    helper = stage / 'usr/libexec/kinosota-tv-bridge-firewall'
    assert helper.is_file()
    postinst = (stage / 'DEBIAN/postinst').read_text(encoding='utf-8')
    postrm = (stage / 'DEBIAN/postrm').read_text(encoding='utf-8')
    assert '/usr/libexec/kinosota-tv-bridge-firewall allow 18470' in postinst
    assert '192.168.0.0/16' in postrm and '/var/lib/kinosota-tv-bridge' in postrm


@pytest.mark.skipif(os.name == 'nt' or not shutil.which('sh'), reason='POSIX shell required')
def test_deb_firewall_helper_executes_cleanly(tmp_path):
    stage = _write_deb_stage(tmp_path)
    helper = stage / 'usr/libexec/kinosota-tv-bridge-firewall'
    assert helper.stat().st_mode & 0o111
    assert subprocess.run(['sh', '-n', str(helper)], check=False).returncode == 0

    # Execute helper script against mocked ufw + firewall-cmd and isolated stamp dir in tmp_path.
    stamp_dir = tmp_path / 'stamp'
    patched = tmp_path / 'helper.sh'
    patched.write_text(helper.read_text(encoding='utf-8').replace('/var/lib/kinosota-tv-bridge', str(stamp_dir)), encoding='utf-8')
    patched.chmod(0o755)
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    log = tmp_path / 'fw.log'
    (bin_dir / 'ufw').write_text('#!/bin/sh\necho "ufw $*" >> "%s"\nexit 0\n' % log, encoding='utf-8')
    (bin_dir / 'firewall-cmd').write_text('#!/bin/sh\necho "fwd $*" >> "%s"\nexit 0\n' % log, encoding='utf-8')
    (bin_dir / 'ufw').chmod(0o755)
    (bin_dir / 'firewall-cmd').chmod(0o755)
    env = {'PATH': str(bin_dir) + ':' + os.environ.get('PATH', '')}

    assert subprocess.run([str(patched), 'allow', '80'], env=env).returncode == 2
    assert subprocess.run([str(patched), 'allow', 'abc'], env=env).returncode == 2
    assert subprocess.run([str(patched), 'allow', '18470'], env=env).returncode == 0
    assert (stamp_dir / 'allowed-ports').read_text(encoding='utf-8').strip() == '18470'
    calls = log.read_text(encoding='utf-8')
    assert 'ufw allow in proto tcp from 192.168.0.0/16 to any port 18470' in calls
    assert 'fwd --permanent --add-rich-rule=' in calls and 'fwd --reload' in calls

    assert subprocess.run([str(patched), 'remove', '18470'], env=env).returncode == 0
    assert not stamp_dir.exists()
    calls_after = log.read_text(encoding='utf-8')
    assert 'ufw --force delete allow in proto tcp from 192.168.0.0/16 to any port 18470' in calls_after
    assert 'fwd --permanent --remove-rich-rule=' in calls_after


def test_windows_iss_keeps_lowest_privileges_and_adds_admin_firewall_rules():
    iss = (Path(__file__).parents[1] / 'packaging' / 'windows.iss').read_text(encoding='utf-8')
    assert 'PrivilegesRequired=lowest' in iss
    assert 'function HasAdminRights(): Boolean' in iss
    assert 'KINOSOTA Player TV Bridge' in iss
    assert 'localport=18470-18489' in iss
    assert 'remoteip=localsubnet' in iss
    assert '[UninstallRun]' in iss


# ---------------- Bridge CORS, external_requests & TvSection UI + 401 ----------------
def test_bridge_sends_lan_cors_and_counts_external_clients_without_counting_loopback(monkeypatch):
    api = SimpleNamespace(token='', origin='https://watch.scenrix.com')
    bridge = TvBridge(api, transport=httpx.MockTransport(lambda r: httpx.Response(200, json={'ok': True})))
    bridge.start()
    try:
        url = 'http://127.0.0.1:%d/tv/%s/lite/' % (bridge.port, bridge.key)
        with urllib.request.urlopen(url, timeout=5) as resp:
            assert resp.status == 200
            assert resp.headers.get('Access-Control-Allow-Origin') == '*'
            assert resp.headers.get('Access-Control-Allow-Private-Network') == 'true'
        # Loopback requests do not falsely confirm external LAN reachability.
        assert bridge.external_requests == 0

        req = urllib.request.Request('http://127.0.0.1:%d/tv/%s/api/v1/playback/start' % (bridge.port, bridge.key), method='OPTIONS')
        with urllib.request.urlopen(req, timeout=5) as opt:
            assert opt.status == 204
            assert 'POST' in (opt.headers.get('Access-Control-Allow-Methods') or '')
            assert 'X-TV-Token' in (opt.headers.get('Access-Control-Allow-Headers') or '')
            assert opt.headers.get('Access-Control-Allow-Private-Network') == 'true'

        # Loopback and same-host LAN IP must not count as a remote TV connecting over Wi-Fi.
        from kinosota_player import tv_bridge as bridge_mod
        orig_parse = bridge_mod.ipaddress.ip_address
        monkeypatch.setattr(bridge_mod.ipaddress, 'ip_address',
                            lambda v: orig_parse('192.168.0.143') if str(v) == '127.0.0.1' else orig_parse(v))
        with urllib.request.urlopen('http://127.0.0.1:%d/msx/start.json' % bridge.port, timeout=5) as self_lan:
            assert self_lan.status == 200
        assert bridge.external_requests == 0

        # Real remote LAN IP (192.168.0.145 != PC's 192.168.0.143) increments external_requests.
        monkeypatch.setattr(bridge.server.RequestHandlerClass, '_local_ip', staticmethod(lambda _conn: '192.168.0.143'))
        monkeypatch.setattr(bridge_mod.ipaddress, 'ip_address',
                            lambda v: orig_parse('192.168.0.145') if str(v) == '127.0.0.1' else orig_parse(v))
        with urllib.request.urlopen('http://127.0.0.1:%d/msx/start.json' % bridge.port, timeout=5) as ext:
            assert ext.status == 200
        assert bridge.external_requests >= 1
    finally:
        bridge.stop()


def test_tv_section_firewall_card_fix_flow_and_401_signout():
    qt = QApplication.instance() or QApplication([])

    class _Vault:
        backend = None
        def load(self): return ''
        def save(self, _t): return False
        def clear(self): pass

    class _Engine:
        def alive(self): return False
        def stop(self): pass

    class _Api:
        origin = 'https://watch.scenrix.com'
        token = 'tok'
        fail = None
        def close(self): pass
        def request(self, method, path, body=None, extra_headers=None):
            if self.fail:
                raise self.fail
            if path == '/account/tv-devices':
                return {'limit': 2, 'active_count': 0, 'devices': []}
            if path == '/desktop/tv-bridge/session':
                return {'pin': '482917', 'expires_in': 600}
            return {'ok': True}

    api = _Api()
    w = Window(api=api, engine=_Engine(), vault=_Vault(), restore=False)
    try:
        w.tv.run = tv_section_module._sync_run
        fixed = [False]
        opened = []
        w.tv.firewall_check = lambda port=18470, external_requests=0, language='ru': (
            firewall.FirewallStatus('ready', 'OK' if language == 'en' else 'Порт открыт', 'Done') if fixed[0]
            else firewall.FirewallStatus('blocked', 'Blocked' if language == 'en' else 'Файрвол блокирует', 'Allow it', ('Step 1',), True, 'Fix now', True, 'Settings')
        )
        w.tv.firewall_fix = lambda port=18470, language='ru': fixed.__setitem__(0, True) or (True, 'Порт открыт.')
        w.tv.firewall_settings = lambda: opened.append(True)

        w.pages.setCurrentIndex(1)
        w.show_section('tv')
        w.tv.tab_buttons[tv_section_module.LEGACY].click()
        qt.processEvents()
        assert w.tv.fw_status.text() == 'Файрвол блокирует'
        assert w.tv.fw_fix_button.isVisibleTo(w.tv) and w.tv.fw_settings_button.isVisibleTo(w.tv)

        w.tv.fw_settings_button.click()
        assert opened == [True]
        w.tv.fw_fix_button.click()
        assert fixed[0] is True and w.tv.fw_status.text() == 'Порт открыт'
        assert not w.tv.fw_fix_button.isVisibleTo(w.tv)

        w.set_language('en')
        assert w.tv.fw_heading.text() == 'Network & firewall' and w.tv.fw_status.text() == 'OK'

        # 401 during TV session registration must return the window to login instead of leaving a dead "Запущен" state.
        api.fail = ApiError(401, 'TOKEN_EXPIRED', 'Сессия истекла')
        w.tv.toggle.setChecked(True)
        assert w.pages.currentIndex() == 0
        assert not w.tv.pin
    finally:
        w._quitting = True
        w.close()
        qt.processEvents()
