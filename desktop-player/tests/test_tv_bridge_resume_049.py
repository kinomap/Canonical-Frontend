"""0.4.9 (TZ playback-resilience-all-players): the TV bridge never cuts a film silently.

- MEDIA_READ_TIMEOUT stays above the torrent node's own 120 s piece-stall window.
- A node connection that breaks in the middle of a body is resumed with Range and spliced into the same TV
  answer, only when the continuation is exactly the same file (start byte, total size, ETag).
"""
import httpx
import pytest

from kinosota_player import tv_bridge as bridge_module

from test_tv_bridge import NODE, Upstream, call, rig  # noqa: F401  (rig is a fixture)

FILM = bytes(range(256)) * 40   # 10 240 bytes of a «film»
CUT = 4000


class Broken(httpx.SyncByteStream):
    """A node body that delivers some bytes, then the connection drops."""

    def __init__(self, data):
        self.data = data

    def __iter__(self):
        for index in range(0, len(self.data), 1000):
            yield self.data[index:index + 1000]
        raise httpx.ReadError('connection reset by the node')


def _range(request):
    return request.headers.get('range', '')


def _continuation(request, total=len(FILM), etag=None, shift=0):
    first, last = (int(part) for part in _range(request)[len('bytes='):].split('-'))
    headers = {'content-range': 'bytes %d-%d/%d' % (first + shift, last + shift, total),
               'content-length': str(last - first + 1)}
    if etag:
        headers['etag'] = etag
    return httpx.Response(206, headers=headers, content=FILM[first:last + 1])


@pytest.fixture(autouse=True)
def fast_backoff(monkeypatch):
    monkeypatch.setattr(bridge_module, 'MEDIA_RESUME_BACKOFF_S', (0.0,))
    # Small wire pieces: what was received before the break is written to the TV (a 64 KiB piece that never
    # completed is simply asked again from the first byte not delivered).
    monkeypatch.setattr(bridge_module, 'CHUNK', 1000)


def test_media_read_timeout_outlasts_the_node_stall_window():
    assert bridge_module.MEDIA_READ_TIMEOUT >= 135.0


def test_whole_file_answer_broken_mid_body_is_resumed_with_range_in_the_same_answer(rig):
    up = Upstream()
    up.routes.append((lambda r: _range(r).startswith('bytes=') and _range(r) != 'bytes=0-', _continuation))
    up.routes.append((lambda r: True, lambda r: httpx.Response(
        200, headers={'content-length': str(len(FILM)), 'accept-ranges': 'bytes', 'content-type': 'video/mp4'},
        stream=Broken(FILM[:CUT]))))
    bridge, _ = rig('tok', upstream=up)
    bridge.start()
    media_id = bridge.registry.register(NODE + '/stream/a?token=t')
    status, headers, body = call(bridge, 'GET', '/tv/%s/media/%s' % (bridge.key, media_id))
    assert status == 200 and body == FILM  # Every byte, in order, no silent cut.
    ranges = [_range(r) for r in up.requests]
    assert ranges[-1] == 'bytes=%d-%d' % (CUT, len(FILM) - 1)


def test_tv_range_answer_broken_mid_body_is_resumed_up_to_the_promised_end(rig):
    up = Upstream()
    first, last = 1000, 8999

    def node(request):
        wanted = _range(request)
        if wanted == 'bytes=%d-%d' % (first, last):
            return httpx.Response(206, headers={'content-range': 'bytes %d-%d/%d' % (first, last, len(FILM)),
                                                'content-length': str(last - first + 1), 'etag': '"v1"'},
                                  stream=Broken(FILM[first:first + 2000]))
        assert request.headers.get('if-range') == '"v1"'  # The continuation is tied to the same file version.
        return _continuation(request, etag='"v1"')

    up.routes.append((lambda r: True, node))
    bridge, _ = rig('tok', upstream=up)
    bridge.start()
    media_id = bridge.registry.register(NODE + '/stream/a?token=t')
    status, headers, body = call(bridge, 'GET', '/tv/%s/media/%s' % (bridge.key, media_id),
                                 headers={'Range': 'bytes=%d-%d' % (first, last)})
    assert status == 206 and body == FILM[first:last + 1]
    assert _range(up.requests[-1]) == 'bytes=%d-%d' % (first + 2000, last)


@pytest.mark.parametrize('mismatch', ['total', 'start', 'etag', 'status'])
def test_foreign_bytes_are_never_spliced_into_the_promised_body(rig, mismatch):
    up = Upstream()

    def node(request):
        if not _range(request) or _range(request) == 'bytes=0-':
            return httpx.Response(200, headers={'content-length': str(len(FILM)), 'etag': '"v1"'},
                                  stream=Broken(FILM[:CUT]))
        if mismatch == 'total':
            return _continuation(request, total=len(FILM) + 1, etag='"v1"')
        if mismatch == 'start':
            return _continuation(request, etag='"v1"', shift=10)
        if mismatch == 'etag':
            return _continuation(request, etag='"v2"')
        return httpx.Response(200, headers={'content-length': str(len(FILM))}, content=FILM)

    up.routes.append((lambda r: True, node))
    bridge, _ = rig('tok', upstream=up)
    bridge.start()
    media_id = bridge.registry.register(NODE + '/stream/a?token=t')
    with pytest.raises(Exception):  # The TV sees an honest short body (IncompleteRead), never other bytes.
        call(bridge, 'GET', '/tv/%s/media/%s' % (bridge.key, media_id))
    assert len(up.requests) == 1 + bridge_module.MEDIA_RESUME_ATTEMPTS  # Bounded attempts, then it gives up.


def test_body_span_reads_the_promised_bytes():
    span = bridge_module._body_span
    assert span(206, {'content-range': 'bytes 10-19/100'}) == (10, 19, 100)
    assert span(206, {'content-range': 'bytes 10-19/*'}) == (10, 19, None)
    assert span(200, {'content-length': '100'}) == (0, 99, 100)
    assert span(200, {}) is None and span(206, {}) is None and span(404, {'content-length': '5'}) is None
