"""Tests must not read or overwrite the workstation user's preferences."""
import pytest
@pytest.fixture(autouse=True)
def isolated_preferences(tmp_path,monkeypatch):
    from PySide6.QtCore import QSettings
    from kinosota_player import preferences
    original=preferences.Preferences.__init__
    def init(self,settings=None):
        original(self,settings if settings is not None else QSettings(str(tmp_path/'isolated.ini'),QSettings.Format.IniFormat))
    monkeypatch.setattr(preferences.Preferences,'__init__',init)


@pytest.fixture(autouse=True)
def isolated_session_vault_file(tmp_path, monkeypatch):
    """0.4.3: the encrypted-file vault fallback never touches the workstation's real ~/.config/KINOSOTA."""
    from kinosota_player import credentials
    real = credentials.config_dir

    def isolated(platform=None, env=None, home=None):
        return real(platform, {} if env is None else env, tmp_path / 'home' if home is None else home)
    monkeypatch.setattr(credentials, 'config_dir', isolated)


@pytest.fixture(autouse=True)
def never_ask_for_the_system_password(monkeypatch):
    # No test may open a real pkexec / sudo prompt on the developer machine.
    import subprocess
    real = subprocess.run

    def guarded(argv, *args, **kwargs):
        first = str(argv[0] if isinstance(argv, (list, tuple)) and argv else argv)
        if first.endswith(('pkexec', 'sudo')) or 'kinosota-tv-bridge-firewall' in first:
            raise OSError('privileged commands are blocked in tests')
        return real(argv, *args, **kwargs)

    monkeypatch.setattr(subprocess, 'run', guarded)


@pytest.fixture(autouse=True)
def quiet_bridge_self_check(monkeypatch, request):
    """0.3.8: the TV section probes LAN_IP:port over HTTP and reads the network adapters. A fake home address in a test
    would wait for a timeout there, so by default the self-check answers «all fine» on a physical home adapter.
    Tests of the probe itself opt out with ``@pytest.mark.real_bridge_probe``."""
    if request.node.get_closest_marker('real_bridge_probe'):
        return
    from kinosota_player import tv_bridge

    def probe(port, lan_ip='', *, timeout=1.5, transport=None, **_):
        return {'port': port, 'lan_ip': lan_ip, 'loopback': 'ok', 'lan': 'ok' if lan_ip else 'skipped'}

    def snapshot(lan_ip=None, interfaces=None, **_):
        ip = lan_ip or '192.168.1.20'
        return {'lan_ip': ip, 'interface': 'eth0', 'kind': 'physical', 'private': True, 'vpn': ()}

    monkeypatch.setattr(tv_bridge, 'probe_bridge_connectivity', probe)
    monkeypatch.setattr(tv_bridge, 'network_snapshot', snapshot)


def pytest_configure(config):
    config.addinivalue_line('markers', 'real_bridge_probe: run the real HTTP self-check of the TV bridge')
