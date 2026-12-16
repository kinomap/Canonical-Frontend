"""Keep the PC awake only while something is really playing: a TV through the bridge, or (0.4.10) a desktop film.

Windows: SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED [| ES_DISPLAY_REQUIRED]), reset to ES_CONTINUOUS.
macOS:   ``caffeinate -i [-d] -w <our pid>``.
Linux:   ``systemd-inhibit --what=idle:sleep --mode=block cat`` (closing its stdin releases the lock). With the screen
         held as well (a film on the desktop), org.freedesktop.ScreenSaver.Inhibit is called on a private session-bus
         connection (GNOME / KDE / the portal-less desktops); closing that connection releases it, so a crash or a
         killed process can never leave the screen locked on.
Without the platform tool the inhibitor stays quiet (``backend == 'none'``) and never raises.
"""
import os, subprocess, sys

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
ES_DISPLAY_REQUIRED = 0x00000002
SCREENSAVER_BUS = 'kinosota-screen-awake'


class _DBusScreenSaver:
    """org.freedesktop.ScreenSaver.Inhibit on its own bus connection; disconnecting it is the UnInhibit."""

    def __init__(self, why):
        self.why = why
        self.connected = False

    def __call__(self, wanted):
        try:
            from PySide6.QtDBus import QDBusConnection, QDBusInterface
        except Exception:
            return False
        if not wanted:
            if self.connected:
                QDBusConnection.disconnectFromBus(SCREENSAVER_BUS)
                self.connected = False
            return True
        if self.connected:
            return True
        bus = QDBusConnection.connectToBus(QDBusConnection.BusType.SessionBus, SCREENSAVER_BUS)
        if not bus.isConnected():
            QDBusConnection.disconnectFromBus(SCREENSAVER_BUS)
            return False
        iface = QDBusInterface('org.freedesktop.ScreenSaver', '/org/freedesktop/ScreenSaver',
                               'org.freedesktop.ScreenSaver', bus)
        if not iface.isValid():
            QDBusConnection.disconnectFromBus(SCREENSAVER_BUS)
            return False
        iface.asyncCall('Inhibit', 'KINOSOTA Player', self.why)  # Never blocks the UI thread.
        self.connected = True
        return True


class SleepInhibitor:
    def __init__(self, platform=None, popen=None, execution_state=None, screensaver=None, why='TV bridge playback'):
        self.platform = platform or sys.platform
        self._popen = popen or subprocess.Popen
        self._execution_state = execution_state
        self._screensaver = screensaver
        self.why = why
        self.process = None
        self.active = False
        self.display = False  # 0.4.10: the screen is held on as well (a film playing on the desktop).
        self.backend = 'none'

    def _windows_state(self):
        if self._execution_state is not None:
            return self._execution_state
        import ctypes
        return ctypes.windll.kernel32.SetThreadExecutionState

    def _screen(self, wanted):
        if self._screensaver is None:
            self._screensaver = _DBusScreenSaver(self.why)
        try:
            return bool(self._screensaver(wanted))
        except Exception:
            return False

    def set_active(self, wanted, display=False):
        if wanted:
            self.acquire(display=display)
        else:
            self.release()

    def acquire(self, display=False):
        display = bool(display)
        if self.active:
            if display != self.display:
                self._change_display(display)
            return True
        try:
            if self.platform.startswith('win'):
                self._windows_state()(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (ES_DISPLAY_REQUIRED if display else 0))
                self.backend = 'windows'
            elif self.platform == 'darwin':
                self.process = self._caffeinate(display)
                self.backend = 'caffeinate'
            else:
                self.process = self._popen(
                    ['systemd-inhibit', '--what=idle:sleep', '--mode=block', '--who=KINOSOTA Player', f'--why={self.why}', 'cat'],
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.backend = 'systemd-inhibit'
        except (OSError, AttributeError, ValueError):
            self.process = None
            self.backend = 'none'
        self.active = True
        self.display = False
        if display:
            self._change_display(True)
        return True

    def _caffeinate(self, display):
        argv = ['caffeinate', '-i'] + (['-d'] if display else []) + ['-w', str(os.getpid())]
        return self._popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def _change_display(self, display):
        """Hold / let go of the screen while the sleep lock itself stays."""
        try:
            if self.platform.startswith('win'):
                if self.backend == 'windows':
                    self._windows_state()(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (ES_DISPLAY_REQUIRED if display else 0))
            elif self.platform == 'darwin':
                if self.backend == 'caffeinate':
                    self._stop_process()
                    self.process = self._caffeinate(display)
            elif display:
                self._screen(True)
            else:
                self._screen(False)
        except (OSError, AttributeError, ValueError):
            pass
        self.display = display

    def _stop_process(self):
        process, self.process = self.process, None
        if process is None:
            return
        try:
            if getattr(process, 'stdin', None):
                process.stdin.close()
        except OSError:
            pass
        try:
            process.terminate()
            process.wait(timeout=2)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass

    def release(self):
        if not self.active:
            return
        self.active = False
        if self.display and not self.platform.startswith('win') and self.platform != 'darwin':
            self._screen(False)
        self.display = False
        try:
            if self.backend == 'windows':
                self._windows_state()(ES_CONTINUOUS)
        except (OSError, AttributeError):
            pass
        self._stop_process()
        self.backend = 'none'
