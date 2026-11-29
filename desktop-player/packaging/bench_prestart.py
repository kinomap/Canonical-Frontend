"""Prestart benchmark: how long the film takes to get ready under the intro (real libmpv + OpenGL + a local HTTPS node).

Run (Linux, from desktop-player/):
    QT_QPA_PLATFORM=xcb LIBGL_ALWAYS_SOFTWARE=1 xvfb-run -a -s '-screen 0 1280x720x24' \
        python packaging/bench_prestart.py [--runs 2] [--ticket-ms 800]

It starts a throw-away HTTPS server (self-signed certificate, HTTP Range, a per-stream limit of 4 concurrent requests
like the node's `limit_conn stream_conn_token 4` answering 429, an optional first-byte delay that stands for a cold
torrent) and measures, in milliseconds since the intro was presented, the stages of CinemaSurface:
    load_film, file_loaded, first_frame, buffered, gate (min intro / full clip), dissolve.
Two ways of starting are compared:
    before  the 0.2.8 order: ticket -> separate warm-up GET (64 KiB, own TLS handshake) -> load_film
    after   the 0.2.9 order: ticket -> load_film at once (libmpv opens the stream itself)
Nothing here talks to the real platform; no token or URL of it is used.
"""
from __future__ import annotations

import argparse
import http.server
import os
import shutil
import socketserver
import ssl
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

STREAM_LIMIT = 4
CHUNK = 64 * 1024


class Node:
    """A tiny media node: Range, a first-byte delay, a request limit and a counter of the busiest moment."""

    def __init__(self, path: Path, certfile: Path, keyfile: Path, *, first_byte_delay=0.0, kbps=0, rtt=0.0):
        self.path, self.first_byte_delay, self.kbps, self.rtt = path, first_byte_delay, kbps, rtt
        self.active = self.peak = self.rejected = self.requests = 0
        self.lock = threading.Lock()
        node = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def setup(self):
                time.sleep(2 * node.rtt)  # TLS handshake: two round trips on a new connection.
                super().setup()

            def do_GET(self):
                with node.lock:
                    node.requests += 1
                    if node.active >= STREAM_LIMIT:
                        node.rejected += 1
                        self.send_response(429)
                        self.send_header('Content-Length', '0')
                        self.end_headers()
                        return
                    node.active += 1
                    node.peak = max(node.peak, node.active)
                try:
                    self.serve()
                except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                    pass
                finally:
                    with node.lock:
                        node.active -= 1

            def serve(self):
                size = node.path.stat().st_size
                start, end = 0, size - 1
                header = self.headers.get('Range', '')
                if header.startswith('bytes='):
                    first, _, last = header[6:].partition('-')
                    start = int(first) if first else max(0, size - int(last))
                    end = min(size - 1, int(last)) if first and last else size - 1
                time.sleep(node.rtt + node.first_byte_delay)  # One round trip per request, then the cold-start wait.
                self.send_response(206 if header else 200)
                self.send_header('Content-Type', 'video/x-matroska')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(end - start + 1))
                if header:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.end_headers()
                with node.path.open('rb') as handle:
                    handle.seek(start)
                    left = end - start + 1
                    while left > 0:
                        block = handle.read(min(CHUNK, left))
                        if not block:
                            break
                        self.wfile.write(block)
                        left -= len(block)
                        if node.kbps:
                            time.sleep(len(block) * 8 / 1000 / node.kbps)

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

            def handle_error(self, request, client_address):
                pass  # A client that hangs up (the warm-up GET, mpv's seeks) is normal here.

        self.server = Server(('127.0.0.1', 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(certfile), str(keyfile))
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.url = f'https://127.0.0.1:{self.server.server_address[1]}/stream/bench'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def make_assets(folder: Path):
    film = folder / 'film.mkv'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24', '-f', 'lavfi', '-i',
                    'sine=frequency=330:sample_rate=48000', '-t', '40', '-c:v', 'libx264', '-b:v', '3M', '-g', '48',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(film)], check=True, timeout=180)
    cert, key = folder / 'cert.pem', folder / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(cert),
                    '-days', '2', '-subj', '/CN=127.0.0.1'], check=True, capture_output=True, timeout=60)
    return film, cert, key


def warm_up(url):
    """The 0.2.8 warm_stream: one more GET with its own TLS handshake, 64 KiB read and thrown away."""
    import httpx
    with httpx.Client(verify=False, timeout=30) as client:
        with client.stream('GET', url, headers={'Range': 'bytes=0-262143'}) as response:
            got = 0
            for chunk in response.iter_bytes():
                got += len(chunk)
                if got >= 65536:
                    break


def run_once(app, node, mode, ticket_ms):
    from kinosota_player import cinema
    surface = cinema.CinemaSurface()
    view = surface.view
    view.resize(640, 360)
    view.show()
    surface.present()
    t0 = surface.presented_at
    marks = {}

    def pump(seconds, until=lambda: False):
        end = time.monotonic() + seconds
        while time.monotonic() < end and not until():
            app.processEvents()
            time.sleep(0.005)

    pump(ticket_ms / 1000.0)  # The ticket request of the platform: the same for both orders.
    marks['ticket'] = (time.monotonic() - t0) * 1000
    if mode == 'before':
        warm_up(node.url)
        marks['warm_done'] = (time.monotonic() - t0) * 1000
    surface.load_film(node.url)
    pump(45, lambda: surface.phase in ('dissolve', 'film'))
    marks.update(surface.prestart_stages())
    marks['full_clip'] = surface.intro_full_clip
    marks['phase'] = surface.phase
    surface.shutdown()
    view.close()
    return marks


def median(values):
    values = [v for v in values if isinstance(v, (int, float))]
    return statistics.median(values) if values else float('nan')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runs', type=int, default=2)
    parser.add_argument('--ticket-ms', type=int, default=800)
    parser.add_argument('--cold-delay-ms', type=int, default=3000)
    parser.add_argument('--rtt-ms', type=int, default=120, help='round trip to the node: TLS handshake 2x, each request 1x')
    args = parser.parse_args()
    if not (shutil.which('ffmpeg') and shutil.which('openssl')):
        sys.exit('needs ffmpeg and openssl')
    from PySide6.QtWidgets import QApplication
    from kinosota_player import libmpv
    if libmpv.load_error():
        sys.exit(f'libmpv unavailable: {libmpv.load_error()}')
    app = QApplication.instance() or QApplication([])
    folder = Path(tempfile.mkdtemp(prefix='kino-bench-'))
    try:
        film, cert, key = make_assets(folder)
        scenarios = [('warm torrent (fast first byte)', 0.0), (f'cold torrent ({args.cold_delay_ms} ms to the first byte)', args.cold_delay_ms / 1000.0)]
        header = f"{'order':<7}{'ticket':>8}{'warm':>8}{'load':>8}{'file':>8}{'frame':>8}{'buffer':>8}{'gate':>10}{'film at':>9}{'peak conn':>10}{'429':>5}"
        for label, delay in scenarios:
            print(f'\n== {label}; rtt {args.rtt_ms} ms; ticket {args.ticket_ms} ms; times in ms since the intro was presented')
            print(header)
            for mode in ('before', 'after'):
                rows, peaks, rejected, gates = [], [], 0, []
                for _ in range(args.runs):
                    node = Node(film, cert, key, first_byte_delay=delay, rtt=args.rtt_ms / 1000.0)
                    try:
                        rows.append(run_once(app, node, mode, args.ticket_ms))
                        peaks.append(node.peak)
                        rejected += node.rejected
                    finally:
                        node.close()
                    gates.append('full clip' if rows[-1]['full_clip'] else '5 s')
                col = lambda key: median([r.get(key) for r in rows])  # noqa: E731
                print(f"{mode:<7}{col('ticket'):>8.0f}{col('warm_done'):>8.0f}{col('load_film'):>8.0f}{col('file_loaded'):>8.0f}"
                      f"{col('first_frame'):>8.0f}{col('buffered'):>8.0f}{'/'.join(sorted(set(gates))):>10}{col('dissolve'):>9.0f}"
                      f"{max(peaks):>10}{rejected:>5}")
    finally:
        shutil.rmtree(folder, ignore_errors=True)


if __name__ == '__main__':
    main()
