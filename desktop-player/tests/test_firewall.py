"""Cross-platform firewall checks, OS installer rules, CORS headers, and 401/LAN diagnostics."""
import os
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
import importlib.util
import json
import re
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


def _load_linux_metadata():
    module_path = Path(__file__).parents[1] / 'packaging' / 'linux_metadata.py'
    spec = importlib.util.spec_from_file_location('linux_metadata', module_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _res(rc=0, stdout='', stderr=''):
    return SimpleNamespace(returncode=rc, stdout=stdout, stderr=stderr)


# ---------------- Linux firewall detection & helper ----------------
def _report(port=18470, ufw=None, firewalld=None, nft=None, legacy=None):
    return {
        'version': 2, 'port': port,
        'ufw': dict({'installed': False, 'active': False, 'allows': False}, **(ufw or {})),
        'firewalld': dict({'installed': False, 'active': False, 'allows': False}, **(firewalld or {})),
        'nft': dict({'available': True, 'readable': True, 'blockers': []}, **(nft or {})),
        'iptables_legacy': dict({'available': False, 'blocks': False}, **(legacy or {})),
    }


def _check_run(report, seen=None):
    def run(argv, **kw):
        if seen is not None:
            seen.append(list(argv))
        if argv[:2] == [firewall.PKEXEC, firewall.LINUX_CHECK]:
            return _res(0, json.dumps(report) + '\n')
        return _res(1)
    return run


def _installed(*extra):
    files = {firewall.PKEXEC, firewall.LINUX_CHECK, firewall.LINUX_POLICY, firewall.LINUX_HELPER, *extra}
    return lambda p: str(p) in files


def test_linux_rules_come_from_the_passwordless_check_helper():
    seen = []
    # UFW active without an allow rule: blocked, one click (the firewall helper asks for the password)
    ufw = firewall.inspect_firewall(18470, system='Linux', run=_check_run(_report(ufw={'installed': True, 'active': True}), seen),
                                    is_file=_installed())
    assert seen[0] == [firewall.PKEXEC, firewall.LINUX_CHECK, '18470']  # the read-only check, never the changing helper
    assert ufw.state == 'blocked' and ufw.can_fix and 'UFW' in ufw.title and ufw.action_label == 'Открыть доступ для ТВ'
    assert not ufw.manual_command  # pkexec + helper exist: no terminal command
    # UFW allows the port for the home networks, nothing else drops it: the rules are fine
    ok = firewall.inspect_firewall(18470, system='Linux', run=_check_run(_report(ufw={'installed': True, 'active': True, 'allows': True})),
                                   is_file=_installed())
    assert ok.state == 'ready' and not ok.can_fix and '18470' in ok.title
    # firewalld active without the rich rule
    fwd = firewall.inspect_firewall(18470, system='Linux', run=_check_run(_report(firewalld={'installed': True, 'active': True})),
                                    is_file=_installed())
    assert fwd.state == 'blocked' and 'firewalld' in fwd.title
    # a separate nftables guard drops the port: the fix gets the exact chain
    guard = _report(nft={'blockers': [{'family': 'inet', 'table': 'guard', 'chain': 'input', 'policy': 'drop'}]})
    nft = firewall.inspect_firewall(18470, system='Linux', run=_check_run(guard), is_file=_installed())
    assert nft.state == 'blocked' and 'nftables inet guard / input' in nft.title and nft.fix_args == ('inet:guard:input',)
    # iptables-legacy: the helper does not touch it, so the exact command is shown
    legacy = firewall.inspect_firewall(18470, system='Linux', run=_check_run(_report(legacy={'available': True, 'blocks': True})),
                                       is_file=_installed())
    assert legacy.state == 'blocked' and 'iptables-legacy' in legacy.manual_command
    # unreadable nftables is never reported as open
    blind = firewall.inspect_firewall(18470, system='Linux', run=_check_run(_report(nft={'readable': False})), is_file=_installed())
    assert blind.state == 'prompt' and blind.reason == 'unverified'
    # English
    en = firewall.inspect_firewall(18470, system='Linux', language='en', run=_check_run(_report(ufw={'installed': True, 'active': True})),
                                   is_file=_installed())
    assert en.action_label == 'Open access for the TV' and 'UFW' in en.title
    # a verified LAN request always wins (no check needed)
    verified = firewall.inspect_firewall(18470, external_requests=1, system='Linux', run=lambda argv, **kw: pytest.fail('no check'))
    assert verified.state == 'ready' and not verified.can_fix


def test_linux_without_the_check_never_promises_an_open_port():
    systemctl = lambda name: '/usr/bin/' + name if name == 'systemctl' else None
    ufw_on = lambda argv, **kw: _res(0 if argv[-1] == 'ufw' else 1)
    # portable / source run: no helper at all -> prompt + the exact terminal command
    portable = firewall.inspect_firewall(18470, system='Linux', run=ufw_on, which=systemctl, is_file=lambda p: False)
    assert portable.state == 'prompt' and not portable.can_fix
    assert 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port 18470' == portable.manual_command
    # helper installed but polkit refused the check (no active session): the one-click fix, no terminal command
    refused = firewall.inspect_firewall(18470, system='Linux', run=lambda argv, **kw: _res(126), which=systemctl, is_file=_installed())
    assert refused.state == 'prompt' and refused.can_fix and not refused.manual_command
    assert refused.action_label == 'Открыть доступ для ТВ'
    # a garbage answer is not a report
    assert firewall.parse_linux_report('ufw: ok\n{"version": 1}') is None
    assert firewall.parse_linux_report('noise\n' + json.dumps(_report())) == _report()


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
    assert firewall.linux_fix_command(18470, helper_path=helper, pkexec_path=pk, chains=('inet:guard:input', 'bad;rm')) == [
        str(pk), str(helper), 'allow', '18470', 'inet:guard:input']

    monkeypatch.setattr(firewall, 'linux_fix_command', lambda port, chains=(): ['/usr/bin/pkexec', '/usr/libexec/kinosota-tv-bridge-firewall', 'allow', str(port), *chains])
    assert firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(0))[0] is True
    ok, msg = firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(126))
    assert ok is False and 'отменена' in msg
    ok_en, msg_en = firewall.apply_fix(18470, system='Linux', language='en', run=lambda argv, **kw: _res(127))
    assert ok_en is False and 'cancelled' in msg_en.lower()
    # the helper re-reads the kernel state after the change: the answer follows the report, not the exit code
    fixed = json.dumps(_report(ufw={'installed': True, 'active': True, 'allows': True}))
    assert firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(0, fixed))[0] is True
    still = json.dumps(_report(ufw={'installed': True, 'active': True, 'allows': True}, legacy={'available': True, 'blocks': True}))
    ok, msg = firewall.apply_fix(18470, system='Linux', run=lambda argv, **kw: _res(1, still))
    assert ok is False and 'iptables-legacy' in msg
    seen = []
    firewall.apply_fix(18470, system='Linux', chains=('inet:guard:input',), run=lambda argv, **kw: seen.append(argv) or _res(0))
    assert seen[-1][-1] == 'inet:guard:input'


# ---------------- Windows Defender Firewall evaluation ----------------
ON = [{'name': 'Private', 'enabled': True, 'allowInbound': True, 'allowLocal': True, 'inbound': 'Block'},
      {'name': 'Public', 'enabled': True, 'allowInbound': True, 'allowLocal': True, 'inbound': 'Block'}]


@pytest.mark.parametrize('snapshot,state,reason,needle', [
    ({'profiles': [{'name': 'Private', 'enabled': False}, {'name': 'Public', 'enabled': False}], 'categories': ['Private'], 'rules': []},
     'ready', 'firewall_off', 'отключён'),
    ({'profiles': ON, 'categories': ['Private'], 'rules': [{'name': 'kinosota-player.exe', 'action': 'Block', 'profile': 'Private, Public'}]},
     'blocked', 'block_rule', 'Отмена'),
    ({'profiles': ON, 'categories': ['Public'], 'rules': [{'name': 'KINOSOTA Player', 'action': 'Allow', 'profile': 'Private'}]},
     'blocked', 'public_profile', 'Общественная'),
    ({'profiles': ON, 'categories': ['Public'], 'rules': [{'name': 'KINOSOTA Player TV Bridge', 'action': 'Allow', 'profile': 'Any'}]},
     'ready', 'rules_ok', 'пропускает'),
    ({'profiles': ON, 'categories': ['Private'], 'rules': []}, 'blocked', 'no_rule', 'Нет разрешающего правила'),
    ({'profiles': [dict(ON[0], allowInbound=False), ON[1]], 'categories': ['Private'],
      'rules': [{'name': 'KINOSOTA Player TV Bridge', 'action': 'Allow', 'profile': 'Any'}]},
     'blocked', 'block_all', 'Блокировать все входящие'),
    ({'profiles': [dict(ON[0], allowLocal='False'), ON[1]], 'categories': ['Private'],
      'rules': [{'name': 'KINOSOTA Player TV Bridge', 'action': 'Allow', 'profile': 'Any'}]},
     'blocked', 'gpo', 'политик'),
])
def test_windows_firewall_evaluator_reads_profiles_block_rules_and_gpo(snapshot, state, reason, needle):
    st = firewall.evaluate_windows_snapshot(snapshot, 18470)
    assert st.state == state and st.reason == reason
    assert needle in (st.title + ' ' + st.detail + ' '.join(st.steps))
    assert st.can_open_settings and st.settings_label == 'Настройки ОС'
    if reason in ('block_rule', 'public_profile', 'no_rule'):
        assert st.can_fix and st.action_label == 'Открыть доступ в Windows'
    if reason in ('block_all', 'gpo'):
        assert not st.can_fix  # a rule cannot help here: the viewer gets the exact switch or the administrator


def test_windows_vpn_adapters_are_reported():
    snap = {'profiles': ON, 'categories': ['Private'], 'rules': [{'name': 'KINOSOTA Player TV Bridge', 'action': 'Allow', 'profile': 'Any'}],
            'adapters': [{'name': 'Wi-Fi', 'description': 'Intel Wi-Fi 6'}, {'name': 'NordLynx', 'description': 'NordLynx Tunnel'}]}
    st = firewall.evaluate_windows_snapshot(snap, 18470)
    assert st.state == 'ready' and st.vpn == ('NordLynx',)


def test_windows_probe_and_script_generation():
    payload = json.dumps({'profiles': [{'name': 'Public', 'enabled': True}], 'categories': ['Public'], 'rules': []})
    st = firewall.inspect_firewall(
        18470, system='Windows', executable=r'C:\Users\Test\AppData\Local\Programs\KINOSOTA Player\kinosota-player.exe',
        which=lambda n: 'powershell.exe' if 'powershell' in n else None,
        run=lambda argv, **kw: _res(0, payload),
    )
    assert st.state == 'blocked' and st.reason == 'no_rule' and st.can_fix
    fallback = firewall.inspect_firewall(
        18470, system='Windows', language='en',
        which=lambda n: 'powershell.exe' if 'powershell' in n else None,
        run=lambda argv, **kw: _res(1, ''),
    )
    assert fallback.state == 'prompt' and fallback.reason == 'unverified' and fallback.action_label == 'Open access in Windows'
    script = firewall._windows_fix_script(r"C:\Apps\O'Connor\kinosota-player.exe")
    assert "O''Connor" in script and "18470-18489" in script and "LocalSubnet" in script and "Domain,Private,Public" in script
    assert "exit 3" in script  # the UAC run fails unless the rule is really there and enabled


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
    assert alf_off.state == 'ready' and alf_off.reason == 'firewall_off' and alf_off.can_open_settings

    def mac(blocked_answer, blockall='Firewall has block all state set to disabled.'):
        def run(argv, **kw):
            if '--getglobalstate' in argv:
                return _res(0, 'Firewall is enabled. (State = 1)')
            if '--getblockall' in argv:
                return _res(0, blockall)
            return _res(0, blocked_answer)
        return run

    files = lambda p: p in (firewall.MAC_SOCKETFILTERFW, '/usr/bin/osascript')
    alf_on = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files,
                                       run=mac('The application is blocked from receiving incoming connections.'))
    assert alf_on.state == 'blocked' and alf_on.can_fix and alf_on.action_label == 'Разрешить в macOS'
    assert any('Локальная сеть' in s for s in alf_on.steps)
    permitted = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files,
                                          run=mac('The application is permitted to receive incoming connections.'))
    assert permitted.state == 'ready'
    block_all = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files,
                                          run=mac('permitted', blockall='Firewall has block all state set to enabled.'))
    assert block_all.state == 'blocked' and 'входящие' in (block_all.title + block_all.detail).lower()

    seen = []

    def osa(argv, **kw):
        seen.append(argv)
        if argv[0] == '/usr/bin/osascript':
            return _res(0)
        return _res(0, 'The application is permitted to receive incoming connections.')

    ok, msg = firewall.apply_fix(18470, system='Darwin', executable=app_exe, is_file=files, run=osa)
    assert ok is True and seen[0][0] == '/usr/bin/osascript' and seen[0][-1].endswith('KINOSOTA Player.app')
    assert seen[1][:2] == [firewall.MAC_SOCKETFILTERFW, '--getappblocked']  # verified after the change
    ok, msg = firewall.apply_fix(18470, system='Darwin', executable=app_exe, is_file=files,
                                 run=lambda argv, **kw: _res(0, 'The application is blocked from receiving incoming connections.'))
    assert ok is False and 'блокирует' in msg


# ---------------- .deb helper script & Windows .iss verification ----------------
def _write_deb_stage(tmp_path):
    module_path = Path(__file__).parents[1] / 'packaging' / 'linux_metadata.py'
    spec = importlib.util.spec_from_file_location('linux_metadata', module_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    stage = tmp_path / 'stage'
    (stage / 'opt/player').mkdir(parents=True)
    (stage / 'opt/player/app').write_bytes(b'x')
    mod.write_metadata(stage, '0.3.8', 'amd64', '2.36')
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
def _fake_linux_tools(tmp_path):
    """ufw (active, one rule), firewalld (not running) and nft with a separate guard that drops the port."""
    d = tmp_path / 'fake'
    bin_dir = d / 'bin'
    bin_dir.mkdir(parents=True)
    tools = {
        'ufw': r'''#!/bin/sh
D=__D__
echo "ufw $*" >> "$D/log"
case "$*" in
  "status verbose")
    printf 'Status: active\nDefault: deny (incoming), allow (outgoing), disabled (routed)\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW IN    Anywhere\n'
    if [ -f "$D/ufw_allowed" ]; then printf '18470/tcp                  ALLOW IN    192.168.0.0/16\n'; fi ;;
  "status numbered") printf 'Status: active\n\n     To      Action      From\n[ 1] 22/tcp  ALLOW IN    Anywhere\n' ;;
  insert*|allow*) touch "$D/ufw_allowed" ;;
  "--force delete"*) rm -f "$D/ufw_allowed" ;;
esac
exit 0
''',
        'firewall-cmd': '#!/bin/sh\necho "fwd $*" >> "__D__/log"\nexit 252\n',
        'nft': r'''#!/bin/sh
D=__D__
echo "nft $*" >> "$D/log"
rules() {
  printf 'table inet guard {\n\tchain input {\n\t\ttype filter hook input priority filter - 10; policy drop;\n\t\tiifname "lo" accept\n'
  if [ -f "$D/nft_allowed" ]; then printf '\t\tip saddr { 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 169.254.0.0/16 } tcp dport 18470 accept comment "KINOSOTA_TV_BRIDGE_18470"%s\n' "$1"; fi
  printf '\t}\n}\n'
}
case "$*" in
  "list ruleset") rules "" ;;
  "-a list ruleset") rules " # handle 7" ;;
  "list chain inet guard input") rules "" ;;
  "insert rule inet guard input"*) touch "$D/nft_allowed" ;;
  "delete rule inet guard input handle 7") rm -f "$D/nft_allowed" ;;
  *) exit 1 ;;
esac
''',
    }
    for name, body in tools.items():
        (bin_dir / name).write_text(body.replace('__D__', str(d)), encoding='utf-8')
        (bin_dir / name).chmod(0o755)
    return d, bin_dir


@pytest.mark.skipif(not shutil.which('sh') or not shutil.which('awk'), reason='POSIX shell + awk')
def test_deb_check_and_firewall_helpers_execute_cleanly(tmp_path):
    stage = _write_deb_stage(tmp_path)
    mod = _load_linux_metadata()
    check = stage / mod.LINUX_CHECK_HELPER.lstrip('/')
    helper = stage / 'usr/libexec/kinosota-tv-bridge-firewall'
    policy = stage / mod.POLKIT_POLICY.lstrip('/')
    assert check.stat().st_mode & 0o777 == 0o755 and helper.stat().st_mode & 0o111
    assert policy.stat().st_mode & 0o777 == 0o644
    for script in (check, helper):
        assert subprocess.run(['sh', '-n', str(script)], check=False).returncode == 0
    # the shipped scripts use only the fixed system PATH
    assert 'PATH=' + mod.SAFE_PATH in check.read_text(encoding='utf-8')
    assert 'PATH=' + mod.SAFE_PATH in helper.read_text(encoding='utf-8')

    d, bin_dir = _fake_linux_tools(tmp_path)
    path = str(bin_dir) + ':' + mod.SAFE_PATH
    fake_check = tmp_path / 'check.sh'
    fake_check.write_text(mod._check_script(path=path), encoding='utf-8')
    fake_check.chmod(0o755)
    fake_helper = tmp_path / 'helper.sh'
    fake_helper.write_text(mod._firewall_helper_script(path=path, check_helper=str(fake_check), state_dir=str(tmp_path / 'stamp')), encoding='utf-8')
    fake_helper.chmod(0o755)

    # the read-only check: strict arguments, JSON flags only, never the raw ruleset
    for bad in (['80'], ['abc'], ['18470;id'], ['70000'], ['18470', 'extra'], []):
        assert subprocess.run([str(fake_check), *bad], capture_output=True).returncode == 2, bad
    before = subprocess.run([str(fake_check), '18470'], capture_output=True, text=True)
    assert before.returncode == 0 and 'hook input' not in before.stdout
    report = firewall.parse_linux_report(before.stdout)
    assert report['ufw'] == {'installed': True, 'active': True, 'allows': False}
    assert report['nft']['readable'] and [b['table'] for b in report['nft']['blockers']] == ['guard']
    status = firewall.evaluate_linux_report(report, 18470, fix_available=True)
    assert status.state == 'blocked' and status.can_fix and status.fix_args == ('inet:guard:input',)
    assert 'ufw' not in (d / 'log').read_text(encoding='utf-8').replace('ufw status', '')  # the check changed nothing

    # the password-only helper: allow inserts first, opens the guard chain, refuses foreign tables, prints the result
    assert subprocess.run([str(fake_helper), 'allow', '80'], capture_output=True).returncode == 2
    assert subprocess.run([str(fake_helper), 'ruleset', '18470'], capture_output=True).returncode == 2
    refused = subprocess.run([str(fake_helper), 'allow', '18470', 'ip:filter:INPUT'], capture_output=True, text=True)
    assert refused.returncode == 1 and 'insert rule ip filter' not in (d / 'log').read_text(encoding='utf-8')
    done = subprocess.run([str(fake_helper), 'allow', '18470', 'inet:guard:input'], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    calls = (d / 'log').read_text(encoding='utf-8')
    assert 'ufw insert 1 allow in proto tcp from 192.168.0.0/16 to any port 18470' in calls
    assert 'nft insert rule inet guard input ip saddr' in calls and 'KINOSOTA_TV_BRIDGE_18470' in calls
    after = firewall.parse_linux_report(done.stdout)
    assert after['ufw']['allows'] and after['nft']['blockers'] == []
    assert firewall.evaluate_linux_report(after, 18470, fix_available=True).state == 'ready'
    assert (tmp_path / 'stamp' / 'allowed-ports').read_text(encoding='utf-8').strip() == '18470'

    assert subprocess.run([str(fake_helper), 'remove', '18470'], capture_output=True).returncode == 0
    calls = (d / 'log').read_text(encoding='utf-8')
    assert 'ufw --force delete allow in proto tcp from 192.168.0.0/16 to any port 18470' in calls
    assert 'nft delete rule inet guard input handle 7' in calls
    assert not (tmp_path / 'stamp').exists() and not (d / 'nft_allowed').exists()


def test_deb_polkit_policy_allows_only_the_read_only_check_and_postrm_cleans_up(tmp_path):
    stage = _write_deb_stage(tmp_path)
    mod = _load_linux_metadata()
    policy = (stage / mod.POLKIT_POLICY.lstrip('/')).read_text(encoding='utf-8')
    assert mod.POLKIT_POLICY == '/usr/share/polkit-1/actions/com.kinosota.player.tvbridge-check.policy'
    assert '<allow_any>no</allow_any>' in policy and '<allow_inactive>no</allow_inactive>' in policy
    assert '<allow_active>yes</allow_active>' in policy
    assert 'exec.path">/usr/libexec/kinosota-tv-bridge-check<' in policy and 'kinosota-tv-bridge-firewall' not in policy
    import xml.etree.ElementTree as ET
    ET.fromstring(re.sub(r'<!DOCTYPE[^>]*>', '', policy, flags=re.S).split('?>', 1)[1])  # well-formed XML
    postrm = (stage / 'DEBIAN/postrm').read_text(encoding='utf-8')
    for path in (mod.POLKIT_POLICY, mod.LINUX_CHECK_HELPER, mod.LINUX_FIREWALL_HELPER, '/var/lib/kinosota-tv-bridge'):
        assert path in postrm, path
    assert 'KINOSOTA_TV_BRIDGE_' in postrm and 'nft delete rule' in postrm
    assert subprocess.run(['sh', '-n', str(stage / 'DEBIAN/postrm')], check=False).returncode == 0
    verify = (Path(__file__).parents[1] / 'packaging' / 'verify_install_linux.sh').read_text(encoding='utf-8')
    assert '<allow_active>yes</allow_active>' in verify and 'kinosota-tv-bridge-check 80' in verify
    assert '[ ! -e /usr/libexec/kinosota-tv-bridge-check ]' in verify
    assert '[ ! -e /usr/share/polkit-1/actions/com.kinosota.player.tvbridge-check.policy ]' in verify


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


def _tv_window():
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
    w.tv.run = tv_section_module._sync_run
    return w, api


def test_tv_section_firewall_card_fix_flow_and_401_signout():
    qt = QApplication.instance() or QApplication([])
    w, api = _tv_window()
    try:
        fixed = [False]
        opened = []
        fixes = []
        w.tv.firewall_check = lambda port=18470, external_requests=0, language='ru', **_: (
            firewall.FirewallStatus('ready', 'OK' if language == 'en' else 'Порт открыт', 'Done') if fixed[0]
            else firewall.FirewallStatus('blocked', 'Blocked' if language == 'en' else 'Файрвол блокирует', 'Allow it', ('Step 1',), True,
                                         'Fix now', True, 'Settings', fix_args=('inet:guard:input',))
        )
        w.tv.firewall_fix = lambda port=18470, language='ru', **kw: fixes.append(kw) or fixed.__setitem__(0, True) or (True, 'Порт открыт.')
        w.tv.firewall_settings = lambda: opened.append(True)

        w.pages.setCurrentIndex(1)
        w.show_section('tv')
        w.tv.tab_buttons[tv_section_module.LEGACY].click()
        qt.processEvents()
        # stopped: the yellow button turns the bridge on
        assert w.tv.fw_info.state == 'stopped' and w.tv.fw_fix_button.text() == 'Включить ТВ-мост'
        assert w.tv.fw_fix_button.isVisibleTo(w.tv) and w.tv.status.text() == 'Остановлен'
        w.tv.fw_fix_button.click()
        qt.processEvents()
        assert w.tv.bridge.running and w.tv.toggle.isChecked()
        assert w.tv.status.text().startswith('Работает · ') and w.tv.status.text().endswith(':%d' % w.tv.bridge.port)
        # running + a blocking rule: the exact verdict and the OS fix
        assert w.tv.fw_status.text() == 'Файрвол блокирует' and w.tv.fw_state.text() == 'Доступ из сети закрыт'
        assert w.tv.fw_fix_button.isVisibleTo(w.tv) and w.tv.fw_fix_button.text() == 'Fix now'
        assert w.tv.fw_settings_button.isVisibleTo(w.tv)
        rows = [t.text() for _i, _n, t in w.tv.fw_rows]
        assert rows[0].startswith('Порт %d слушается' % w.tv.bridge.port) and rows[1] == 'Файрвол блокирует'
        assert [i.text() for i, _n, _t in w.tv.fw_rows] == ['✓', '✕', '✓']

        w.tv.fw_settings_button.click()
        assert opened == [True]
        w.tv.fw_fix_button.click()
        assert fixed[0] is True and fixes[-1] == {'chains': ('inet:guard:input',)}
        assert w.tv.fw_info.state == 'ready' and w.tv.fw_state.text() == 'Готово'
        assert w.tv.fw_status.text() == 'Мост готов к работе · порт %d открыт' % w.tv.bridge.port
        assert not w.tv.fw_fix_button.isVisibleTo(w.tv)

        w.set_language('en')
        assert w.tv.fw_heading.text() == 'Network & access for the TV' and w.tv.fw_state.text() == 'Ready'
        assert w.tv.fw_status.text() == 'Bridge is ready · port %d is open' % w.tv.bridge.port
        w.set_language('ru')
        w.tv.toggle.setChecked(False)
        qt.processEvents()
        assert w.tv.fw_info.state == 'stopped'

        # 401 during TV session registration must return the window to login instead of leaving a dead "Запущен" state.
        api.fail = ApiError(401, 'TOKEN_EXPIRED', 'Сессия истекла')
        w.tv.toggle.setChecked(True)
        assert w.pages.currentIndex() == 0
        assert not w.tv.pin
    finally:
        w._quitting = True
        w.close()
        qt.processEvents()


# ---------------- Linux: the real kernel ruleset (a second firewall that drops what UFW accepts) ----------------
GUARD_AND_UFW = '''table inet kinosota_operator_guard {
\tchain input {
\t\ttype filter hook input priority filter - 10; policy drop;
\t\tiifname "lo" accept
\t\tct state established,related accept
\t\tiifname "wlp2s0" ip saddr 192.168.0.0/24 tcp dport { 80, 8080 } ct state established,new accept comment "MSX_HOME_LAN_TV_V1"
\t\tiifname "docker*" accept
\t\tudp dport 51820 accept
\t\tcounter packets 16310 bytes 4538728 drop
\t}
}
table ip filter {
\tchain INPUT {
\t\ttype filter hook input priority filter; policy drop;
\t\tcounter packets 3433765 bytes 4522119223 jump LIBVIRT_INP
\t\tcounter packets 3434648 bytes 4522234668 jump ufw-before-input
\t\tcounter packets 684 bytes 434340 jump ufw-after-input
\t}
\tchain LIBVIRT_INP {
\t\tiifname "virbr0" udp dport 53 counter packets 0 bytes 0 accept
\t}
\tchain ufw-before-input {
\t\tiifname "lo" counter packets 360569 bytes 1650373573 accept
\t\tct state related,established counter packets 3069279 bytes 2870744979 accept
\t\tcounter packets 687 bytes 434532 jump ufw-user-input
\t}
\tchain ufw-after-input {
\t\tudp dport 137 counter packets 0 bytes 0 jump ufw-skip-to-policy-input
\t}
\tchain ufw-user-input {
\t\ttcp dport 22 counter packets 0 bytes 0 accept
\t\ttcp dport 80 counter packets 0 bytes 0 accept
\t\ttcp dport 8080 counter packets 0 bytes 0 accept
\t\tip saddr 192.168.0.0/16 tcp dport 18470 counter packets 0 bytes 0 accept
\t}
}
table ip nat {
\tchain DOCKER {
\t\tip daddr 172.17.0.2 iifname != "docker0" tcp dport 8081 counter packets 0 bytes 0 dnat to 172.17.0.2:8081
\t}
}
'''


def test_the_nft_analysis_finds_the_guard_that_drops_a_port_ufw_accepts():
    blocked = firewall.analyze_nft_ruleset(GUARD_AND_UFW, 18470)
    assert [tuple(b[:3]) for b in blocked] == [('inet', 'kinosota_operator_guard', 'input')]
    assert blocked[0][3] == 'filter - 10'
    assert firewall.analyze_nft_ruleset(GUARD_AND_UFW, 8080) == []  # the guard lets the MSX home LAN ports in
    assert firewall.analyze_nft_ruleset(GUARD_AND_UFW, 18471)[0][1] == 'kinosota_operator_guard'
    opened = GUARD_AND_UFW.replace('{ 80, 8080 }', '{ 80, 8080, 18470-18489 }')
    assert firewall.analyze_nft_ruleset(opened, 18470) == []
    # 18489 is inside the guard's new range, but UFW itself has no rule for it: every base chain must accept
    assert [tuple(b[:2]) for b in firewall.analyze_nft_ruleset(opened, 18489)] == [('ip', 'filter')]
    assert [tuple(b[:2]) for b in firewall.analyze_nft_ruleset(opened, 18490)] == [('inet', 'kinosota_operator_guard'), ('ip', 'filter')]
    # UFW alone (no other table): the port it accepts is open, a port it does not accept is a blocker
    only_ufw = GUARD_AND_UFW[GUARD_AND_UFW.index('table ip filter'):]
    assert firewall.analyze_nft_ruleset(only_ufw, 18470) == []
    assert [tuple(b[:3]) for b in firewall.analyze_nft_ruleset(only_ufw, 18475)] == [('ip', 'filter', 'INPUT')]
    assert firewall.analyze_nft_ruleset('', 18470) == [] and firewall.analyze_nft_ruleset('garbage', 18470) == []


def test_policy_accept_and_unconditional_accept_do_not_block():
    text = 'table ip filter {\n\tchain INPUT {\n\t\ttype filter hook input priority filter; policy accept;\n\t}\n}\n'
    assert firewall.analyze_nft_ruleset(text, 18470) == []
    guard = 'table inet g {\n\tchain input {\n\t\ttype filter hook input priority filter - 5; policy drop;\n\t\tcounter packets 1 bytes 2 accept\n\t}\n}\n'
    assert firewall.analyze_nft_ruleset(guard, 18470) == []
    tail_drop = 'table inet g {\n\tchain input {\n\t\ttype filter hook input priority filter; policy accept;\n\t\tct state established accept\n\t\tcounter drop\n\t}\n}\n'
    assert len(firewall.analyze_nft_ruleset(tail_drop, 18470)) == 1


def test_nft_allow_command_is_built_only_from_safe_names_and_ports():
    blocker = firewall.NftBlocker(('inet', 'kinosota_operator_guard', 'input', 'filter - 10'))
    command = firewall.nft_allow_command(blocker, 18470)
    assert command == 'sudo nft insert rule inet kinosota_operator_guard input ip saddr { 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12 } tcp dport 18470 accept'
    assert firewall.nft_allow_command(firewall.NftBlocker(('inet', 'x; rm -rf /', 'input', 'filter')), 18470) == ''
    with pytest.raises(ValueError):
        firewall.nft_allow_command(blocker, 80)


# ---------------- 0.3.8: one honest verdict from the rules, the live HTTP probe and the network ----------------
def _rules(state='ready', **kw):
    return firewall.FirewallStatus(state, kw.pop('title', 'UFW пропускает порт 18470'), '', **kw)


HOME = {'lan_ip': '192.168.0.143', 'interface': 'wlp2s0', 'kind': 'physical', 'private': True, 'vpn': ()}
OK = {'lan_ip': '192.168.0.143', 'loopback': 'ok', 'lan': 'ok'}


def test_diagnose_says_ready_only_when_every_check_passes():
    ready = firewall.diagnose(_rules(), OK, HOME, port=18470)
    assert ready.state == 'ready' and ready.title == 'Мост готов к работе · порт 18470 открыт'
    assert [ok for ok, _t in ready.checks] == [True, True, True] and len(ready.checks) == len(firewall.CHECK_ROWS)
    assert ready.checks[0][1] == 'Порт 18470 слушается (192.168.0.143) — локальный JSON отвечает'
    assert 'Готов к подключению телевизора' in ready.checks[2][1]
    en = firewall.diagnose(_rules(), OK, HOME, port=18470, language='en')
    assert en.title == 'Bridge is ready · port 18470 is open'
    moved = firewall.diagnose(_rules(), OK, HOME, port=18471, preferred_port=18470)
    assert 'порт 18470 был занят' in moved.checks[0][1]


def test_diagnose_stopped_busy_blocked_network_and_prompt():
    stopped = firewall.diagnose(None, None, None, running=False, port=18470)
    assert stopped.state == 'stopped' and stopped.can_fix and stopped.action_label == 'Включить ТВ-мост'
    assert stopped.title == 'ТВ-мост выключен — порт 18470 не прослушивается'
    busy = firewall.diagnose(_rules(), dict(OK, loopback='foreign'), HOME)
    assert busy.state == 'busy' and busy.reason == 'port_busy'
    dead = firewall.diagnose(_rules(), dict(OK, loopback='timeout'), HOME)
    assert dead.state == 'busy' and dead.reason == 'no_answer' and dead.checks[0][0] is False
    # 127.0.0.1 answers, LAN_IP times out / is refused: honest «incoming from the network is blocked»
    for code in ('timeout', 'refused'):
        cut = firewall.diagnose(_rules(), dict(OK, lan=code), HOME)
        assert cut.state == 'blocked' and cut.reason == 'lan_no_answer'
        assert 'Входящие подключения из сети' in cut.title and cut.checks[2][0] is False
    # the rules block: their exact verdict (and fix) wins
    blocked = firewall.diagnose(_rules('blocked', title='UFW блокирует порт', can_fix=True, action_label='Открыть доступ для ТВ'), OK, HOME)
    assert blocked.state == 'blocked' and blocked.title == 'UFW блокирует порт' and blocked.can_fix
    assert blocked.checks[1] == (False, 'UFW блокирует порт')
    # VPN / virtual address and no home network at all
    vpn = firewall.diagnose(_rules(), dict(OK, lan_ip='10.8.0.2'), dict(HOME, lan_ip='10.8.0.2', interface='tun0', kind='vpn', vpn=('tun0',)))
    assert vpn.state == 'network' and vpn.reason == 'virtual_ip' and 'VPN' in vpn.checks[2][1] and vpn.vpn == ('tun0',)
    assert 'tun0' in firewall.vpn_warning(vpn.vpn)
    alone = firewall.diagnose(_rules(), dict(OK, lan_ip='', lan='skipped'), dict(HOME, lan_ip=''))
    assert alone.state == 'network' and alone.reason == 'no_lan'
    # rules that could not be read are never «Готово»
    unknown = firewall.diagnose(_rules('prompt', title='Правила файрвола не проверены'), OK, HOME)
    assert unknown.state == 'prompt' and unknown.checks[1][0] is None
    # a real request from the home network is the strongest proof
    seen = firewall.diagnose(_rules('prompt'), OK, HOME, external_requests=2)
    assert seen.state == 'ready' and seen.reason == 'lan_contact'


@pytest.mark.real_bridge_probe
def test_live_bridge_probe_turns_every_os_ready_with_open_rules(monkeypatch):
    """A real TvBridge on 127.0.0.1 + a mocked LAN_IP (rewritten to the loopback by the transport): GET /msx/start.json
    with a valid KINOSOTA JSON on both addresses gives «Готово» on Linux, Windows and macOS when the rules are open."""
    import httpx
    from kinosota_player import tv_bridge as tvb
    bridge = tvb.TvBridge(api=None)
    bridge.start()
    try:
        real = httpx.HTTPTransport()

        class ToLoopback(httpx.BaseTransport):
            def handle_request(self, request):
                if request.url.host == '192.168.0.143':
                    request.url = request.url.copy_with(host='127.0.0.1')
                return real.handle_request(request)

        probe = tvb.probe_bridge_connectivity(bridge.port, '192.168.0.143', transport=ToLoopback())
        assert probe['loopback'] == 'ok' and probe['lan'] == 'ok'
        for system, title in (('Linux', 'UFW пропускает порт'), ('Windows', 'Брандмауэр Windows пропускает'), ('Darwin', 'macOS пропускает')):
            st = firewall.diagnose(_rules(title=title), probe, HOME, port=bridge.port)
            assert st.state == 'ready', system

        class Dead(httpx.BaseTransport):
            def handle_request(self, request):
                if request.url.host == '192.168.0.143':
                    raise httpx.ConnectTimeout('timed out', request=request)
                return real.handle_request(request)

        cut = tvb.probe_bridge_connectivity(bridge.port, '192.168.0.143', transport=Dead())
        assert cut['loopback'] == 'ok' and cut['lan'] == 'timeout'
        assert firewall.diagnose(_rules(), cut, HOME, port=bridge.port).reason == 'lan_no_answer'
    finally:
        bridge.stop()


@pytest.mark.real_bridge_probe
def test_probe_tells_a_foreign_answer_from_the_bridge():
    import httpx
    from kinosota_player import tv_bridge as tvb
    foreign = httpx.MockTransport(lambda request: httpx.Response(200, text='<html>router</html>'))
    probe = tvb.probe_bridge_connectivity(18470, '192.168.0.143', transport=foreign)
    assert probe['loopback'] == 'foreign' and probe['lan'] == 'foreign'
    refused = httpx.MockTransport(lambda request: (_ for _ in ()).throw(httpx.ConnectError('refused', request=request)))
    assert tvb.probe_bridge_connectivity(18470, '', transport=refused) == {'lan_ip': '', 'loopback': 'refused', 'lan': 'skipped'}


def test_macos_update_of_an_unsigned_app_is_not_green_until_it_is_in_the_firewall_list(tmp_path):
    """0.3.8: after a preview update the bundle is new; a stale «permitted» must not pass when --listapps lacks it."""
    app_exe = tmp_path / 'KINOSOTA Player.app' / 'Contents' / 'MacOS' / 'kinosota-player'
    app_exe.parent.mkdir(parents=True)
    app_exe.write_text('bin', encoding='utf-8')
    bundle = str(app_exe.parents[2])
    files = lambda p: p in (firewall.MAC_SOCKETFILTERFW, '/usr/bin/osascript')

    def mac(listing, blocked='The application is permitted to receive incoming connections.'):
        def run(argv, **kw):
            if '--getglobalstate' in argv:
                return _res(0, 'Firewall is enabled. (State = 1)')
            if '--getblockall' in argv:
                return _res(0, 'Firewall has block all state set to disabled.')
            if '--listapps' in argv:
                return _res(0, listing)
            return _res(0, blocked)
        return run

    other = 'ALF: total number of apps = 1\n\n1 :  /Applications/Other.app\n \t( Allow incoming connections )\n'
    stale = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files, run=mac(other))
    assert stale.state == 'blocked' and stale.can_fix and 'нет в списке' in stale.title
    assert stale.action_label == 'Разрешить в macOS'  # one button: osascript → socketfilterfw --add + --unblockapp
    ours = other + '2 :  %s\n \t( Allow incoming connections )\n' % bundle
    assert firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files, run=mac(ours)).state == 'ready'
    unknown = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files, run=mac(''))
    assert unknown.state == 'ready'  # the list could not be read: the per-app answer decides
    blocked = firewall.inspect_firewall(18470, system='Darwin', executable=app_exe, is_file=files,
                                        run=mac(ours, 'The application is blocked from receiving incoming connections.'))
    assert blocked.state == 'blocked' and 'блокирует' in blocked.title
    seen = []

    def osa(argv, **kw):
        seen.append(argv)
        return _res(0, 'The application is permitted to receive incoming connections.')

    ok, _ = firewall.apply_fix(18470, system='Darwin', executable=app_exe, is_file=files, run=osa)
    script = ' '.join(seen[0])
    assert ok and seen[0][0] == '/usr/bin/osascript' and '--add' in script and '--unblockapp' in script
