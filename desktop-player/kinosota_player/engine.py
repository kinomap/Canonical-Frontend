"""mpv child process with private JSON IPC. Media tokens never enter argv."""
import json, os, shutil, socket, subprocess, sys, tempfile, time, uuid, threading
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit
def child_environment():
    """Do not inject PyInstaller's Qt/libstdc++ into the distro mpv process."""
    env=os.environ.copy()
    if getattr(sys,'frozen',False) and sys.platform.startswith('linux'):
        original=env.get('LD_LIBRARY_PATH_ORIG')
        if original:env['LD_LIBRARY_PATH']=original
        else:env.pop('LD_LIBRARY_PATH',None)
        env.pop('LD_LIBRARY_PATH_ORIG',None)
    return env

# PyInstaller's bootloader and runtime hooks (pyi_rth_pyside6, pyi_rth_pkgutil, ssl, tk ...) write these into
# os.environ of the frozen process. They point inside the old bundle (_MEIPASS); inherited by the restarted player
# they make the new build load Qt plugins / QML / OpenGL glue of the package that apt has just replaced.
RUNTIME_INJECTED=('QT_PLUGIN_PATH','QT_QPA_PLATFORM_PLUGIN_PATH','QML2_IMPORT_PATH','QML_IMPORT_PATH','QT_DATA_DIRS',
                  'QTWEBENGINEPROCESS_PATH','QTWEBENGINE_RESOURCES_PATH','TCL_LIBRARY','TK_LIBRARY','GIO_MODULE_DIR',
                  'GDK_PIXBUF_MODULE_FILE','GI_TYPELIB_PATH','GST_PLUGIN_SYSTEM_PATH','_MEIPASS','_MEIPASS2',
                  '_PYI_ARCHIVE_FILE','_PYI_LINUX_PROCESS_NAME','_PYI_PARENT_PROCESS_LEVEL','_PYI_APPLICATION_HOME_DIR',
                  '_PYI_SPLASH_IPC')
# Set by the hooks only when the bundle ships them; kept when they point outside the old bundle (user settings).
BUNDLE_PATHS=('SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','FONTCONFIG_FILE','FONTCONFIG_PATH')
STALE_PATH_VARS=('LD_LIBRARY_PATH','QT_PLUGIN_PATH','QT_QPA_PLATFORM_PLUGIN_PATH','QML2_IMPORT_PATH','QML_IMPORT_PATH',*BUNDLE_PATHS)

def _norm_paths(raw):
    text=os.path.normcase(os.path.normpath(str(raw)))
    out=[text]
    try:
        resolved=os.path.normcase(os.path.normpath(str(Path(str(raw)).resolve())))
        if resolved not in out:out.append(resolved)
    except OSError:
        pass
    return out

def _bundle_dirs(env):
    dirs=[getattr(sys,'_MEIPASS',None),env.get('_MEIPASS'),env.get('_MEIPASS2')]
    if getattr(sys,'frozen',False):dirs.append(str(Path(sys.executable).resolve().parent))
    out=[]
    for d in dirs:
        if isinstance(d,str) and d:
            for norm in _norm_paths(d):
                if norm not in out:out.append(norm)
    return out

def _inside(value,dirs):
    for path in _norm_paths(value):
        if any(path==d or path.startswith(d+os.sep) for d in dirs):
            return True
    return False

def _looks_like_bundle_path(entry):
    parts=Path(os.path.normpath(str(entry))).parts
    return any(part=='_internal' or part.startswith('_MEI') for part in parts)

def stale_bundle_environment(base=None,*,own_dirs=None):
    """True when inherited PyInstaller/Qt/loader variables point to another or nested bundle."""
    env=dict(os.environ if base is None else base)
    if '_MEIPASS2' in env or '_MEIPASS' in env:
        return True
    level=str(env.get('_PYI_PARENT_PROCESS_LEVEL') or '').strip()
    if level and level!='0':
        return True
    archive=env.get('_PYI_ARCHIVE_FILE')
    if archive and getattr(sys,'frozen',False):
        try:
            if os.path.normcase(str(Path(archive).resolve()))!=os.path.normcase(str(Path(sys.executable).resolve())):
                return True
        except OSError:
            return True
    if own_dirs is None:
        dirs=_bundle_dirs(env)
    else:
        dirs=[]
        for d in own_dirs:
            if d:
                for norm in _norm_paths(d):
                    if norm not in dirs:dirs.append(norm)
    for key in STALE_PATH_VARS:
        raw=env.get(key)
        if not raw:
            continue
        for entry in str(raw).split(os.pathsep):
            entry=entry.strip()
            if not entry:
                continue
            if dirs and _looks_like_bundle_path(entry) and not _inside(entry,dirs):
                return True
    return False

def restart_environment(base=None):
    """Environment for a fresh KINOSOTA Player process (the auto-restart after an update).

    child_environment() only repairs the loader path of a foreign binary (mpv, dpkg) and keeps its contract.
    A restarted player must start exactly like a desktop launch: LD_LIBRARY_PATH restored from
    LD_LIBRARY_PATH_ORIG (or removed), no PyInstaller bootloader state, no Qt plugin / QML paths of the old bundle."""
    env=dict(os.environ if base is None else base)
    dirs=_bundle_dirs(env)
    original=env.pop('LD_LIBRARY_PATH_ORIG',None)
    if original:env['LD_LIBRARY_PATH']=original
    elif getattr(sys,'frozen',False) or ('LD_LIBRARY_PATH' in env and dirs and _inside(env['LD_LIBRARY_PATH'].split(os.pathsep)[0],dirs)):
        env.pop('LD_LIBRARY_PATH',None)
    for key in RUNTIME_INJECTED:env.pop(key,None)
    for key in [k for k in env if k.startswith('_PYI_')]:env.pop(key,None)
    for key in BUNDLE_PATHS:
        if key in env and dirs and _inside(env[key],dirs):env.pop(key,None)
    env.pop('KINOSOTA_REEXEC',None)
    return env

_spawn_lock=threading.RLock()
# The launch splash waits this long for the first video frame before it hands the screen to mpv anyway.
FIRST_FRAME_TIMEOUT=30
OPT_LINUX_MPV=Path('/opt/kinosota-player/mpv/mpv')
# The mouse wheel is a volume control and never seeks: mpv 0.35's built-in WHEEL_UP / WHEEL_DOWN bindings
# seek ±10 s and a tilt wheel or a sideways touchpad swipe (WHEEL_LEFT / WHEEL_RIGHT) seeks too.
WHEEL_VOLUME_STEP=5
WHEEL_INPUT_CONF=(f'WHEEL_UP add volume {WHEEL_VOLUME_STEP}\nWHEEL_DOWN add volume -{WHEEL_VOLUME_STEP}\n'
                  'WHEEL_LEFT ignore\nWHEEL_RIGHT ignore\n')
# 0.4.9: the viewer's own quit leaves the external window with VIEWER_QUIT_EXIT_CODE. mpv exits with 0 both on
# «q» and on an end-of-file, and a dropped media connection is reported as an end-of-file: only this code tells
# «the viewer closed the window» from «the stream broke in the middle of the film» (which is reconnected).
VIEWER_QUIT_EXIT_CODE=10
QUIT_INPUT_CONF=''.join(f'{key} quit {VIEWER_QUIT_EXIT_CODE}\n' for key in ('q','Q','CLOSE_WIN','STOP','POWER'))
@contextmanager
def native_loader():
    """Do not pass PyInstaller's DLL search directory to the mpv child."""
    with _spawn_lock:
        if os.name!='nt' or not getattr(sys,'frozen',False):
            yield
            return
        import ctypes
        kernel=ctypes.windll.kernel32
        buffer=ctypes.create_unicode_buffer(32768)
        kernel.GetDllDirectoryW(len(buffer),buffer)
        previous=buffer.value
        if not kernel.SetDllDirectoryW(None):raise OSError('Cannot reset child DLL search directory')
        try:yield
        finally:
            if not kernel.SetDllDirectoryW(previous or None):raise OSError('Cannot restore DLL search directory')

# A cold first launch of the bundled mpv may take several seconds: macOS verifies the
# signatures of ~40 freshly installed dylibs (Gatekeeper), Windows Defender scans the
# DLLs. 1 s turned a healthy install into a false "mpv is not installed" (CI Run
# 47421730841 macOS attempt 1); 10 s still bounds a truly hung binary.
MPV_PROBE_TIMEOUT=10.0

def _is_executable_mpv(path):
    """Return True only when ``[path, '--version']`` exits with code 0 within MPV_PROBE_TIMEOUT."""
    if not path:
        return False
    candidate=Path(str(path))
    if not candidate.is_file() or not os.access(candidate,os.X_OK):
        return False
    try:
        with native_loader():
            res=subprocess.run(
                [str(candidate),'--version'],
                env=child_environment(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=MPV_PROBE_TIMEOUT,
                check=False,
                creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0) if os.name=='nt' else 0,
            )
        return res.returncode==0
    except (OSError,subprocess.SubprocessError,ValueError):
        return False

def _resolve_mpv_executable(executable=None):
    """Resolve a working mpv binary: explicit -> bundled (_MEIPASS) -> /opt/kinosota-player -> system PATH."""
    if executable:
        return str(executable)
    root=Path(getattr(sys,'_MEIPASS',Path(__file__).parent))
    bundled=root/'mpv'/('mpv.exe' if os.name=='nt' else 'mpv')
    if bundled.is_file() and _is_executable_mpv(bundled):
        return str(bundled)
    if sys.platform.startswith('linux') and OPT_LINUX_MPV.is_file() and _is_executable_mpv(OPT_LINUX_MPV):
        return str(OPT_LINUX_MPV)
    return shutil.which('mpv')

class Mpv:
    def __init__(self,executable=None):
        self.executable=_resolve_mpv_executable(executable)
        self.process=None;self.directory=None;self.endpoint='';self._prewarmed_args=None
    def _base_args(self,extra_args=(),idle='once'):
        return [self.executable,'--no-config',f'--idle={idle}','--force-window=yes','--keep-open=no',
                '--osd-level=0','--no-osc',
                # Instant first frame + adaptive stream cache and fast reconnect.
                '--cache=yes','--demuxer-max-bytes=150MiB','--demuxer-readahead-secs=10',
                '--cache-pause-wait=1','--cache-pause-initial=yes','--network-timeout=60',
                '--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=3',
                '--terminal=no','--autofit=88%x88%','--autofit-larger=88%x88%','--title=KINOSOTA Player',
                '--input-ipc-server='+self.endpoint,*self._input_args(),*extra_args]
    def _input_args(self):
        """The external fallback window gets the same wheel = volume bindings as the in-window cinema,
        and quits by the viewer with VIEWER_QUIT_EXIT_CODE (0.4.9)."""
        if not self.directory:return []
        path=Path(self.directory.name)/'input.conf'
        path.write_text(WHEEL_INPUT_CONF+QUIT_INPUT_CONF,encoding='utf-8')
        return ['--input-conf='+str(path)]
    def prewarm(self,*,extra_args=()):
        """Spawn mpv in --idle=yes mode under the splash while the launch ticket is being fetched."""
        with _spawn_lock:
            if not self.executable or self.alive():return
            self.stop()
            self.directory=tempfile.TemporaryDirectory(prefix='kinosota-player-')
            self.endpoint=(r'\\.\pipe\kinosota-'+uuid.uuid4().hex) if os.name=='nt' else str(Path(self.directory.name)/'mpv.sock')
            self._prewarmed_args=tuple(extra_args)
            args=self._base_args(extra_args=extra_args,idle='yes')
            with native_loader():
                self.process=subprocess.Popen(args,env=child_environment(),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0) if os.name=='nt' else 0)
    def _spawn_and_load(self,source,*,extra_args=(),idle='once'):
        if not self.executable:raise RuntimeError('mpv не установлен. Переустановите KINOSOTA Player.')
        with _spawn_lock:
            if not (self.alive() and self._prewarmed_args==tuple(extra_args)):
                self.stop()
                self.directory=tempfile.TemporaryDirectory(prefix='kinosota-player-')
                self.endpoint=(r'\\.\pipe\kinosota-'+uuid.uuid4().hex) if os.name=='nt' else str(Path(self.directory.name)/'mpv.sock')
                args=self._base_args(extra_args=extra_args,idle=idle)
                with native_loader():
                    self.process=subprocess.Popen(args,env=child_environment(),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                    creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0) if os.name=='nt' else 0)
            self._prewarmed_args=None
            proc=self.process
        try:
            for _ in range(200):
                if proc is None or proc.poll() is not None:
                    detail=''
                    if proc is not None and proc.stderr:
                        try:detail=proc.stderr.read(4096).decode('utf-8','replace').strip()
                        except Exception:pass
                    msg='Не удалось запустить окно воспроизведения.'
                    if detail:msg+=f' ({detail[:200]})'
                    raise RuntimeError(msg)
                try:
                    self.command(['loadfile',source,'replace']);break
                except (OSError,TimeoutError):time.sleep(.05)
            else:raise RuntimeError('mpv не отвечает. Попробуйте переустановить приложение.')
        except Exception:self.stop();raise
    def start(self,url,*,extra_args=()):
        parts=urlsplit(url)
        if parts.scheme!='https' or not parts.netloc or parts.username or parts.password:
            raise ValueError('Only HTTPS media URLs are supported')
        self._spawn_and_load(url,extra_args=extra_args,idle='once')
    def start_local(self,path,*,extra_args=(),idle='yes'):
        """Launch mpv with a verified local video file (e.g. bundled/cached intro before switching to stream)."""
        target=Path(path)
        if not target.is_file():
            raise ValueError('Local intro media file does not exist')
        self._spawn_and_load(str(target),extra_args=extra_args,idle=idle)
    def command(self,command):
        # Keep IPC open until mpv acknowledges the command. Closing immediately
        # can discard loadfile on mpv 0.35 before execution (Broken pipe).
        request_id=uuid.uuid4().hex
        payload=(json.dumps({'command':command,'request_id':request_id})+'\n').encode()
        deadline=time.monotonic()+2
        if os.name=='nt':
            import ctypes,msvcrt
            with open(self.endpoint,'r+b',buffering=0) as pipe:
                pipe.write(payload)
                handle=msvcrt.get_osfhandle(pipe.fileno())
                def read_pipe():
                    available=ctypes.c_ulong()
                    while time.monotonic()<deadline:
                        if not ctypes.windll.kernel32.PeekNamedPipe(ctypes.c_void_p(handle),None,0,None,ctypes.byref(available),None):
                            raise OSError('mpv IPC pipe closed')
                        if available.value:return pipe.read(min(available.value,8192))
                        time.sleep(.01)
                    raise TimeoutError('mpv IPC response timed out')
                return self._response(read_pipe,request_id,deadline)
        else:
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as connection:
                connection.settimeout(2);connection.connect(self.endpoint);connection.sendall(payload)
                return self._response(lambda:connection.recv(8192),request_id,deadline)

    @staticmethod
    def _response(read,request_id,deadline):
        buffer=b''
        while time.monotonic()<deadline:
            chunk=read()
            if not chunk:raise OSError('mpv IPC closed before acknowledgement')
            buffer+=chunk
            if len(buffer)>1048576:raise OSError('mpv IPC response too large')
            while b'\n' in buffer:
                line,buffer=buffer.split(b'\n',1)
                response=json.loads(line)
                if response.get('request_id')==request_id:
                    if response.get('error')!='success':raise RuntimeError('mpv отклонил команду воспроизведения.')
                    return response.get('data')
        raise TimeoutError('mpv IPC response timed out')

    def stop(self):
        with _spawn_lock:
            if self.process:
                if self.process.poll() is None:
                    self.process.terminate()
                    try:self.process.wait(timeout=3)
                    except subprocess.TimeoutExpired:self.process.kill();self.process.wait(timeout=3)
                self.process=None
            self._prewarmed_args=None
            if self.directory:self.directory.cleanup();self.directory=None
    def alive(self):return bool(self.process and self.process.poll() is None)

    def exit_code(self):
        """mpv's exit code; the viewer's quit (VIEWER_QUIT_EXIT_CODE) reads as 0, a normal end (see end_reason)."""
        code=self.process.poll() if self.process else None
        return 0 if code==VIEWER_QUIT_EXIT_CODE else code

    def end_reason(self):
        """0.4.9: why the window closed: 'quit' (viewer), 'eof' (end-of-file, maybe a dropped stream),
        'signal' (terminated), 'error' or None while it runs / was never started."""
        code=self.process.poll() if self.process else None
        if code is None:return None
        if code==VIEWER_QUIT_EXIT_CODE:return 'quit'
        if code==0:return 'eof'
        if code==4:return 'signal'
        return 'error'

    def property(self,name):
        """One mpv property over JSON IPC; None while mpv has no value yet ("property unavailable")."""
        try:return self.command(['get_property',name])
        except RuntimeError:return None

    def set_property(self,name,value):
        """Set one mpv property over JSON IPC."""
        return self.command(['set_property',name,value])

    def enable_osc(self):
        """Enable mpv OSC and OSD only after the first video frame is actively playing."""
        for cmd in (['set_property','osc',True],['set_property','osd-level',1]):
            try:self.command(cmd)
            except Exception:pass

    @staticmethod
    def frame_ready(playback_time, video_params=None, *, paused_for_cache=False, estimated_frame=None):
        """Strict first-frame detector: never pop-in while paused for cache or before a video frame rendered."""
        if paused_for_cache is True:
            return False
        if not (type(playback_time) in (int, float) and playback_time >= 0.2):
            return False
        if video_params and isinstance(video_params, dict) and video_params.get('dw', 0) > 0:
            if estimated_frame is not None and estimated_frame < 1:
                return False
        return True

    def wait_playback_started(self, timeout=FIRST_FRAME_TIMEOUT, *, cancelled=lambda: False, interval=0.1, sleep=time.sleep, clock=time.monotonic, show_osc=True):
        """Block (off the UI thread) until the first frame is on screen.

        Returns 'playing', 'eof' (the file ended before a frame), 'exited' (mpv quit or crashed),
        'cancelled' or 'timeout'. A broken IPC connection is retried while the process is alive."""
        deadline = clock() + max(float(timeout), 0.0)
        while True:
            if cancelled():
                return 'cancelled'
            if not self.alive():
                return 'exited'
            try:
                eof = self.property('eof-reached') is True
                paused_for_cache = self.property('paused-for-cache') is True
                if not eof and not paused_for_cache:
                    pt = self.property('playback-time')
                    vp = self.property('video-params')
                    efn = self.property('estimated-frame-number')
                    if self.frame_ready(pt, vp, paused_for_cache=paused_for_cache, estimated_frame=efn):
                        if show_osc:
                            self.enable_osc()
                        return 'playing'
                if eof:
                    return 'eof'
            except (OSError, TimeoutError, ValueError):
                if not self.alive():
                    return 'exited'
            if cancelled():
                return 'cancelled'
            if clock() >= deadline:
                return 'timeout'
            sleep(interval)
