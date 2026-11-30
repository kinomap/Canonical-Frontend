"""Keep the PC awake only while a TV is really playing through the bridge.

Windows: SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), reset to ES_CONTINUOUS.
macOS:   ``caffeinate -i -w <our pid>``.
Linux:   ``systemd-inhibit --what=idle:sleep --mode=block cat`` (closing its stdin releases the lock).
Without the platform tool the inhibitor stays quiet (``backend == 'none'``) and never raises.
"""
import os, subprocess, sys

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


class SleepInhibitor:
    def __init__(self, platform=None, popen=None, execution_state=None):
        self.platform = platform or sys.platform
        self._popen = popen or subprocess.Popen
        self._execution_state = execution_state
        self.process = None
        self.active = False
        self.backend = 'none'

    def _windows_state(self):
        if self._execution_state is not None:
            return self._execution_state
        import ctypes
        return ctypes.windll.kernel32.SetThreadExecutionState

    def set_active(self, wanted):
        if wanted:
            self.acquire()
        else:
            self.release()

    def acquire(self):
        if self.active:
            return True
        try:
            if self.platform.startswith('win'):
                self._windows_state()(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
                self.backend = 'windows'
            elif self.platform == 'darwin':
                self.process = self._popen(['caffeinate', '-i', '-w', str(os.getpid())], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.backend = 'caffeinate'
            else:
                self.process = self._popen(
                    ['systemd-inhibit', '--what=idle:sleep', '--mode=block', '--who=KINOSOTA Player', '--why=TV bridge playback', 'cat'],
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.backend = 'systemd-inhibit'
        except (OSError, AttributeError, ValueError):
            self.process = None
            self.backend = 'none'
        self.active = True
        return True

    def release(self):
        if not self.active:
            return
        self.active = False
        try:
            if self.backend == 'windows':
                self._windows_state()(ES_CONTINUOUS)
        except (OSError, AttributeError):
            pass
        process, self.process = self.process, None
        if process is not None:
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
        self.backend = 'none'
