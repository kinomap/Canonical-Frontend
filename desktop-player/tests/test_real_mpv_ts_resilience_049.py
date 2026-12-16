"""0.4.9 playback resilience on a real mpv: an MPEG-TS (.ts / UFC-like) stream that is cut mid-response or carries
a damaged section never ends as a silent «finished»; the recovery loop of resilience.py reopens it at the current
second and the film plays to its real end. Offline: local HTTPS server + throw-away certificate."""
import functools
import os
import shutil
import ssl
import subprocess
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pytest

from kinosota_player import resilience
from kinosota_player.cinema import FILM_OPTIONS
from kinosota_player.engine import Mpv

FILM_S = 150  # Longer than EARLY_EOF_MARGIN_S (45 s) so the production margin applies unchanged.
pytestmark = pytest.mark.skipif(not (shutil.which('mpv') and shutil.which('ffmpeg') and shutil.which('openssl')),
                                reason='needs mpv, ffmpeg and openssl')


def _network_args():
    """The film core's own network / cache options (cinema.FILM_OPTIONS) as mpv command-line flags."""
    wanted = {'cache', 'network-timeout', 'stream-lavf-o', 'cache-pause-initial'}
    return ['--%s=%s' % (name, value) for name, value in FILM_OPTIONS if name in wanted]


@pytest.fixture(scope='module')
def ts_film(tmp_path_factory):
    root = tmp_path_factory.mktemp('ts')
    media = root / 'film.ts'
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', str(FILM_S),
                    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '20', '-b:v', '400k', '-maxrate', '400k', '-bufsize', '800k',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '32k', '-f', 'mpegts', str(media)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
    damaged = root / 'damaged.ts'
    data = bytearray(media.read_bytes())
    start = (len(data) // 2) // 188 * 188  # A whole run of TS packets in the middle turns into garbage.
    data[start:start + 188 * 400] = os.urandom(188 * 400)
    damaged.write_bytes(bytes(data))
    cert, key = root / 'cert.pem', root / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(cert),
                    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    return root, cert, key


class _Server:
    """Serves the directory with byte ranges. ``cut``: the first answer that streams past that share of the file is
    dropped right there (once), as a node / proxy losing the connection mid-film; answers are paced meanwhile."""

    def __init__(self, root, cert, key, *, cut=None):
        self.requests, self.cut_done = [], False
        owner = self

        class Handler(SimpleHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def do_GET(self):
                path = self.translate_path(self.path.split('?', 1)[0])
                body = open(path, 'rb').read()
                size, first, status = len(body), 0, 200
                header = self.headers.get('Range', '')
                owner.requests.append(header or 'full')
                if header.startswith('bytes='):
                    first = int(header[6:].split('-', 1)[0] or 0)
                    if first >= size:
                        self.send_response(416)
                        self.send_header('Content-Range', 'bytes */%d' % size)
                        self.send_header('Content-Length', '0')
                        self.end_headers()
                        return
                    status = 206
                self.send_response(status)
                self.send_header('Content-Type', 'video/mp2t')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(size - first))
                if status == 206:
                    self.send_header('Content-Range', 'bytes %d-%d/%d' % (first, size - 1, size))
                self.end_headers()
                chunk = body[first:]
                cut_at = None if cut is None or owner.cut_done else int(size * cut) - first
                sent = 0
                try:
                    while sent < len(chunk):
                        piece = chunk[sent:sent + 16384]
                        if cut_at is not None and 0 < cut_at <= sent + len(piece):
                            self.wfile.write(chunk[sent:cut_at])
                            self.wfile.flush()
                            owner.cut_done = True
                            self.close_connection = True  # The connection is lost mid-film, short of Content-Length.
                            return
                        self.wfile.write(piece)
                        sent += len(piece)
                        if cut_at is not None:
                            time.sleep(0.01)
                except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                    self.close_connection = True  # The player itself went away (a probe / seek): no cut yet.

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(root)))
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        self.httpd.socket = context.wrap_socket(self.httpd.socket, server_side=True)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def url(self, name):
        return 'https://127.0.0.1:%d/%s?token=fixture-only' % (self.httpd.server_port, name)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(3)


def _play_with_recovery(url, cert, log_dir, *, cut_cap=None, speed=8, own_reconnect=True):
    """The Desktop Player's recovery loop (resilience.py) around a real mpv: end_kind decides, ResumePoint reopens."""
    budget, previous, kinds, reached = resilience.RecoveryBudget(backoff=(0.0,)), None, [], 0.0
    for attempt in range(resilience.MAX_ATTEMPTS + 1):
        engine, monitor = Mpv(), resilience.PlaybackMonitor()
        args = ['--vo=null', '--ao=null', '--speed=%d' % speed, '--tls-ca-file=' + str(cert),
                '--log-file=' + str(log_dir / ('mpv-%d.log' % attempt)), *_network_args(), *resilience.resume_args(previous)]
        if cut_cap is not None:
            # A small read-ahead: the cut answer is reached while the film plays, not all at once at the start.
            args += ['--demuxer-max-bytes=%d' % cut_cap, '--demuxer-readahead-secs=2', '--cache-secs=2']
        if not own_reconnect:
            args.append('--stream-lavf-o=reconnect=0')  # The cut reaches mpv as a plain end-of-file.
        try:
            engine.start(url, extra_args=args)
            deadline = time.monotonic() + FILM_S / speed + 60
            while engine.alive() and time.monotonic() < deadline:
                snap = monitor.update(resilience.read_engine(engine))
                if snap.position is not None and not monitor.armed:
                    monitor.arm(previous.position if previous else None)
                reached = max(reached, snap.position or 0.0)
                time.sleep(0.1)
            assert not engine.alive(), 'mpv kept running past the film'
            code, reason = engine.exit_code(), resilience.engine_end_reason(engine)
        finally:
            engine.stop()
        kind = resilience.end_kind(code, reason, monitor.snapshot, progress=monitor.progress())
        kinds.append((kind, round(monitor.snapshot.position or 0.0, 1), monitor.snapshot.duration))
        if kind in resilience.NORMAL_ENDS:
            return kinds, reached
        assert kind in resilience.RECOVERABLE, kinds
        assert budget.next_delay() is not None, ('the budget ran out', kinds)
        previous = resilience.ResumePoint.after(monitor.snapshot, previous)
    raise AssertionError(('never reached the end', kinds))


def test_real_ts_cut_mid_response_reopens_at_the_current_second_and_plays_to_the_end(ts_film, tmp_path):
    root, cert, key = ts_film
    server = _Server(root, cert, key, cut=0.5)
    try:
        kinds, reached = _play_with_recovery(server.url('film.ts'), cert, tmp_path, cut_cap=64 * 1024)
    finally:
        server.close()
    assert server.cut_done
    assert kinds[-1][0] == 'finished', kinds
    assert reached >= FILM_S - 5, (reached, kinds)  # The film went on past the cut to its real end.
    # Either mpv's own reconnect (stream-lavf-o) resumed the byte stream with a Range, or the cut ended the file
    # early and the recovery loop reopened it at the same second (--start -> a ranged request as well).
    assert any(r.startswith('bytes=') and r != 'bytes=0-' for r in server.requests), server.requests
    for kind, position, _ in kinds[:-1]:
        assert kind == 'early_eof' and position < FILM_S - resilience.EARLY_EOF_MARGIN_S, kinds


def test_real_ts_with_a_damaged_section_plays_through_without_closing(ts_film, tmp_path):
    root, cert, key = ts_film
    server = _Server(root, cert, key)
    try:
        kinds, reached = _play_with_recovery(server.url('damaged.ts'), cert, tmp_path)
    finally:
        server.close()
    assert kinds[-1][0] == 'finished', kinds
    assert reached >= FILM_S - 5, (reached, kinds)
    assert len(kinds) <= resilience.MAX_ATTEMPTS, kinds


def test_real_ts_cut_seen_as_an_end_of_file_is_an_early_eof_and_resumes_at_that_second(ts_film, tmp_path):
    """Without mpv's own reconnect the cut is an «end-of-file» at minute ~1 of 2.5: end_kind calls it early_eof and
    the reopened film starts RESUME_REWIND_S before the last second, then plays to the real end.

    Some mpv / FFmpeg builds (the macOS and Windows CI runners) resume a short HTTP answer by themselves even with
    reconnect=0: the cut never reaches the player and the single run ends as the real end. Either way the film is
    never 'finished' before its end and goes on past the cut with a ranged request."""
    root, cert, key = ts_film
    server = _Server(root, cert, key, cut=0.5)
    try:
        kinds, reached = _play_with_recovery(server.url('film.ts'), cert, tmp_path, cut_cap=64 * 1024, own_reconnect=False)
    finally:
        server.close()
    assert server.cut_done
    assert kinds[-1][0] == 'finished' and reached >= FILM_S - 5, (reached, kinds)
    assert len(kinds) <= 3, kinds
    for kind, position, _ in kinds[:-1]:  # Where the cut is an end-of-file (Linux mpv): early_eof at the cut second.
        assert kind == 'early_eof' and 20 < position < FILM_S - resilience.EARLY_EOF_MARGIN_S, kinds
    size = os.path.getsize(root / 'film.ts')
    resumed = [int(r[6:].split('-')[0]) for r in server.requests if r.startswith('bytes=')]
    assert any(size * 0.3 < offset < size * 0.9 for offset in resumed), server.requests
