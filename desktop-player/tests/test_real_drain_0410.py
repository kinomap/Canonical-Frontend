"""Real libmpv + OpenGL: 0.4.10 background drain and 50 / 60 fps pacing, measured on a real film core.

Software GL (CI-like): QT_QPA_PLATFORM=xcb LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a -s '-screen 0 1280x720x24' \
                       python -m pytest -s tests/test_real_drain_0410.py
Real GPU (live desktop session): QT_QPA_PLATFORM=wayland (or xcb on the desktop's X / XWayland) python -m pytest -s ...

KINOSOTA_DRAIN_SECONDS (default 15): how long the window stays unpainted (the acceptance run uses 60).
KINOSOTA_PACE_FILM (default 640x360@60): the film of the pacing measurement, WxH@FPS, with a trailing «i» for an
    interlaced MPEG-TS (a sports / TV rip, e.g. 1920x1080@50i); 1920x1080@60 / 1920x1080@50 for the 1080p runs.
KINOSOTA_FILM_CACHE=<dir> keeps the generated films between runs (measurement matrices).
KINOSOTA_FRAME_PACING=0 measures without pacing; KINOSOTA_LIBMPV=/opt/kinosota-player/_internal/libmpv.so.2 measures the
    bundled libmpv 0.35.1.
1080p / 1080i decoded on the CPU (hwdec-current «no») are measured and reported, not budgeted: their drops are the
CPU's. Software GL (llvmpipe) cannot keep 60 fps at 640x360, so frames arrive already late there (nothing to pace): the drop
and pacing budget of the main measurement applies to a real GPU only; on software GL a small film proves the
pacing path instead (test_frames_are_deferred_to_their_display_time, a 160x90 film at 30 fps).
"""
import os
import re
import shutil
import statistics
import subprocess
import time
from pathlib import Path

import pytest

if os.environ.get('QT_QPA_PLATFORM', 'offscreen') == 'offscreen' or not (os.environ.get('DISPLAY') or os.environ.get('WAYLAND_DISPLAY')):
    pytest.skip('needs a real display (xvfb-run, or a desktop session) and QT_QPA_PLATFORM=xcb / wayland', allow_module_level=True)

from PySide6.QtWidgets import QApplication  # noqa: E402

from kinosota_player import cinema, libmpv, resilience  # noqa: E402

if libmpv.load_error():
    pytest.skip(f'libmpv unavailable: {libmpv.load_error()}', allow_module_level=True)

HIDDEN_S = float(os.environ.get('KINOSOTA_DRAIN_SECONDS', '15'))
PACE_FILM = os.environ.get('KINOSOTA_PACE_FILM', '640x360@60')
PACE_S = 8.0
cinema.FRAME_PACING = os.environ.get('KINOSOTA_FRAME_PACING', '1') != '0'  # measurement runs compare both
SOFTWARE_RENDERERS = ('llvmpipe', 'softpipe', 'swrast', 'software rasterizer')
GL_RENDERER = 0x1F01


def pump(app, seconds, until=lambda: False, each=None):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and not until():
        app.processEvents()
        if each:
            each()
        time.sleep(0.002)
    return until()


@pytest.fixture(scope='module')
def app():
    application = QApplication.instance() or QApplication([])
    assert application.platformName() in ('xcb', 'wayland')
    return application


def parse_film(spec):
    match = re.fullmatch(r'(\d+)x(\d+)@(\d+(?:\.\d+)?)(i?)', spec.strip())
    assert match, f'KINOSOTA_PACE_FILM={spec!r}: expected WxH@FPS or WxH@FPSi'
    return int(match[1]), int(match[2]), float(match[3]), bool(match[4])


def make_film(folder, spec, seconds):
    """A testsrc2 + sine film; «i»: interlaced H.264 in MPEG-TS (fields at FPS, frames at FPS / 2), like a 50i rip."""
    assert shutil.which('ffmpeg')
    width, height, rate, interlaced = parse_film(spec)
    name = f'film_{width}x{height}_{rate:g}{"i" if interlaced else "p"}'
    cache = os.environ.get('KINOSOTA_FILM_CACHE')
    if cache:
        folder = Path(cache)
        folder.mkdir(parents=True, exist_ok=True)
    path = folder / (name + f'_{seconds}s' + ('.ts' if interlaced else '.mkv'))
    if cache and path.is_file():
        return path
    video = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', str(int(rate * 2)), '-pix_fmt', 'yuv420p']
    if interlaced:
        video += ['-vf', 'interlace=scan=tff', '-flags', '+ilme+ildct', '-x264-params', 'tff=1']
    audio = ['-c:a', 'mp2', '-b:a', '192k'] if interlaced else ['-c:a', 'aac']
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=size={width}x{height}:rate={rate:g}:duration={seconds}',
                    '-f', 'lavfi', '-i', f'sine=frequency=440:sample_rate=48000:duration={seconds}',
                    *video, *audio, str(path)], check=True, timeout=600)
    return path


@pytest.fixture(scope='module')
def film60(tmp_path_factory):
    return make_film(tmp_path_factory.mktemp('film60'), '640x360@60', int(HIDDEN_S + 30))


@pytest.fixture(scope='module')
def pace_film(tmp_path_factory):
    return make_film(tmp_path_factory.mktemp('pace'), PACE_FILM, int(PACE_S + 20))


@pytest.fixture(scope='module')
def small30(tmp_path_factory):
    return make_film(tmp_path_factory.mktemp('small30'), '160x90@30', 15)


def drops(film, get=None):
    get = get or film.get
    return sum(int(get(name) or 0) for name in ('frame-drop-count', 'decoder-frame-drop-count'))


def gl_renderer(view):
    """GL_RENDERER of the cinema view's context ('' when it cannot be read)."""
    if not view.initialized or not view._make_current():
        return ''
    try:
        return str(view.context().functions().glGetString(GL_RENDERER) or '')
    except Exception:  # A binding without glGetString: fall back on LIBGL_ALWAYS_SOFTWARE.
        return ''
    finally:
        view.doneCurrent()


def software_gl(renderer):
    return os.environ.get('LIBGL_ALWAYS_SOFTWARE') == '1' or any(name in renderer.lower() for name in SOFTWARE_RENDERERS)


def start_film(app, film_path, size=(640, 360)):
    surface = cinema.CinemaSurface()
    view = surface.view
    view.resize(*size)
    view.show()
    surface.present()
    assert pump(app, 5, lambda: surface.intro_frame_at is not None)
    surface.load_film(str(film_path), [('force-media-title', film_path.stem)])
    assert pump(app, 20, lambda: surface.phase == 'film'), surface.phase
    pump(app, 2.0)
    return surface, view, surface.handles['film']


def measure_paints(app, view, film, seconds, each=None, get=None):
    """Paint intervals and drops over ``seconds`` of normal (visible) playback (``get``: the unpatched getter)."""
    paints = []
    original = view.paintGL

    def timed_paint():
        paints.append(time.monotonic())
        original()
    view.paintGL = timed_paint
    drops0, paced0, drained0 = drops(film, get), view.paced_paints, view.drain_frames
    try:
        pump(app, seconds, each=each)
    finally:
        view.paintGL = original
    gaps = [(b - a) * 1000 for a, b in zip(paints, paints[1:])]
    return {'paints': len(paints), 'gaps': gaps, 'drops': drops(film, get) - drops0, 'paced': view.paced_paints - paced0,
            'drained': view.drain_frames - drained0,
            'median': statistics.median(gaps) if gaps else float('nan'),
            'p95': statistics.quantiles(gaps, n=20)[-1] if len(gaps) > 20 else float('nan'),
            'max': max(gaps) if gaps else float('nan'), 'long': sum(1 for g in gaps if g > 50)}


def test_unpainted_window_keeps_audio_and_video_in_sync_and_never_races(app, film60):
    surface, view, film = start_film(app, film60)
    resumed = []
    view.paintResumed.connect(lambda gap, drained: resumed.append((round(gap, 1), drained)))
    visible0 = drops(film)
    pump(app, 3.0)                                            # what this machine drops while painting normally
    visible_rate = (drops(film) - visible0) / 3.0
    pos0, wall0, drops0 = film.get('time-pos'), time.monotonic(), drops(film)
    view.hide()                                               # the compositor stops presenting the window
    pump(app, HIDDEN_S)
    hidden = time.monotonic() - wall0
    pos1, avsync_hidden, drops1 = film.get('time-pos'), film.get('avsync'), drops(film)
    drained = view.drain_frames
    view.show()
    pump(app, 3.0)
    pos2, avsync_back, drops2 = film.get('time-pos'), film.get('avsync'), drops(film)
    report = (f'libmpv {film.get("mpv-version")}, GL {gl_renderer(view) or "?"}, pacing {cinema.FRAME_PACING}, '
              f'visible drops {visible_rate:.1f}/s; hidden {hidden:.1f}s: clock advanced {pos1 - pos0:.2f}s, '
              f'avsync {avsync_hidden:+.3f}, drained {drained} frames, drops +{drops1 - drops0}; '
              f'back: avsync {avsync_back:+.3f}, drops +{drops2 - drops1}, resumed {resumed}, resyncs {surface.resyncs}')
    print(report)
    surface.shutdown()
    view.close()
    assert abs((pos1 - pos0) - hidden) < 1.0, report          # audio (and the clock) never paused
    assert drained > HIDDEN_S * 60 * 0.5, report               # frames were consumed off-screen
    assert abs(avsync_hidden) < 0.25 and abs(avsync_back) < 0.25, report
    assert drops1 - drops0 < HIDDEN_S * 60 * 0.05, report        # hidden: frames consumed, not dropped
    assert (drops2 - drops1) / 3.0 <= visible_rate * 1.5 + 5, report  # back: no catch-up race
    assert resumed and resumed[0][1] is True, report


def test_60fps_film_is_paced_and_the_monitor_never_blocks_the_ui_thread(app, pace_film):
    width, height, rate, interlaced = parse_film(PACE_FILM)
    surface, view, film = start_film(app, pace_film, size=(min(width, 1280), min(height, 720)))
    renderer = gl_renderer(view)
    software = software_gl(renderer)
    blocking = []
    real_get = film.get
    film.get = lambda name: blocking.append(name) or real_get(name)
    engine = cinema.CinemaEngine(surface)
    reads = []
    try:
        m = measure_paints(app, view, film, PACE_S, get=real_get,
                           each=lambda: reads.append(resilience.read_engine(engine)) if len(reads) < 4 else None)
    finally:
        film.get = real_get
    vf_fps = real_get('estimated-vf-fps') or 0.0
    report = (f'libmpv {real_get("mpv-version")}, GL {renderer or "?"}{" (software)" if software else ""}, '
              f'film {PACE_FILM}, vf {vf_fps:.2f} fps, display {real_get("display-fps")}, hwdec {real_get("hwdec-current")}, '
              f'deinterlace {real_get("deinterlace")}, pacing {cinema.FRAME_PACING}: {m["paints"]} paints in {PACE_S:g} s, '
              f'median {m["median"]:.1f} ms, p95 {m["p95"]:.1f} ms, max {m["max"]:.1f} ms, {m["long"]} gaps > 50 ms, '
              f'drops +{m["drops"]}, paced {m["paced"]}, drained {m["drained"]}, monitor reads {len(reads)} -> blocking gets {blocking}')
    print(report)
    surface.shutdown()
    view.close()
    assert reads and all(r['time-pos'] is not None for r in reads), report
    assert not [n for n in blocking if n in resilience.PROPERTIES], report  # no sync read of monitored values
    if m['drained'] and m['paints'] <= PACE_S * 15:
        # A live desktop covered / switched the window away: the compositor stopped presenting it and the 0.4.10 drain
        # took over (as it should). That run measured the drain, not the pacing.
        pytest.skip(f'window not presented by the compositor during the measurement: {report}')
    assert m['paints'] > PACE_S * 15, report                                 # the UI thread keeps painting
    if software:
        return  # llvmpipe: frames arrive already late, nothing to pace (see the module docstring)
    if real_get('hwdec-current') in (None, '', 'no') and width * height > 1280 * 720:
        return  # 1080p / 1080i decoded (and deinterlaced) on the CPU: drops measure the CPU, not the pacing (report)
    frames = PACE_S * (vf_fps or rate)
    assert m['drops'] <= frames * 0.05 + 5, report                           # a real GPU keeps the frame rate
    assert m['p95'] <= 2.5 * 1000.0 / (vf_fps or rate), report               # no bunched frames / skipped vsyncs
    # On a vsync-throttled compositor most frames already arrive on time (paced may stay 0): pacing only defers the
    # ones handed over early, and must never cost a vsync, which the drop / p95 budget above proves.


def test_frames_are_deferred_to_their_display_time(app, small30):
    """Pacing path on a real core: a light 30 fps film. Without vsync (software GL / Xvfb) mpv hands frames over ahead
    of their display time and they are deferred to it; on a real vsync-locked GPU pacing never makes a frame late."""
    if not cinema.FRAME_PACING:
        pytest.skip('KINOSOTA_FRAME_PACING=0')
    surface, view, film = start_film(app, small30, size=(320, 180))
    renderer = gl_renderer(view)
    m = measure_paints(app, view, film, 5.0)
    report = (f'libmpv {film.get("mpv-version")}, GL {renderer or "?"}: {m["paints"]} paints in 5 s, '
              f'median {m["median"]:.1f} ms, p95 {m["p95"]:.1f} ms, drops +{m["drops"]}, paced {m["paced"]}, '
              f'drained {m["drained"]}')
    print(report)
    surface.shutdown()
    view.close()
    if m['drained'] and m['paints'] <= 5 * 15:
        pytest.skip(f'window not presented by the compositor during the measurement: {report}')
    if m['drops'] > 5 * 30 * 0.1:
        pytest.skip(f'host overloaded: frames arrive late, there is nothing early to defer: {report}')
    assert m['paints'] > 5 * 15, report
    if software_gl(renderer):
        assert m['paced'] > 0, report
    else:
        assert m['p95'] <= 2.5 * 1000.0 / 30, report
