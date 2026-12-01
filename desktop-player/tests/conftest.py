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
