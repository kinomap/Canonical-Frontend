"""Local LAN TV bridge: MSX documents, packaged tv-lite, key, URL rewriting / SSRF, Range pipe, tray, sleep lock."""
import http.client, json, os, re, shutil, socket, struct, subprocess, threading, time
from pathlib import Path
import httpx
import pytest

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
from kinosota_player import firewall as firewall_module, tv_bridge as bridge_module
from kinosota_player.power import ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SleepInhibitor
from kinosota_player.tv_bridge import ASSETS, MediaRegistry, TvBridge, UpstreamPolicy, get_lan_ip, rewrite_payload

NODE = 'https://tg-node-1.scenrix.com'
TV_TOKEN = 'eyJ0dl90b2tlbiI6dHJ1ZX0.' + 'a' * 30
TV = {'X-TV-Token': TV_TOKEN}
PUBLIC = ['93.184.216.34']


class Store:
    def __init__(self, **values):
        self.values = dict(values)

    def get_value(self, key, default=''):
        return self.values.get(key, default)

    def set_value(self, key, value):
        self.values[key] = str(value)


class FakeApi:
    origin = 'https://watch.scenrix.com'

    def __init__(self, token=''):
        self.token = token


class Upstream:
    """httpx.MockTransport handler that records every request the bridge makes."""

    def __init__(self):
        self.requests = []
        self.routes = []

    def __call__(self, request):
        self.requests.append(request)
        for matcher, answer in self.routes:
            if matcher(request):
                return answer(request) if callable(answer) else answer
        return httpx.Response(404, json={'detail': 'no route'})


@pytest.fixture
def rig():
    made = []

    def make(token='', store=None, upstream=None):
        up = upstream or Upstream()
        bridge = TvBridge(FakeApi(token), store if store is not None else Store(), transport=httpx.MockTransport(up), resolver=lambda host: PUBLIC)
        made.append(bridge)
        return bridge, up

    yield make
    for bridge in made:
        bridge.stop()


def call(bridge, method, path, body=None, headers=None, host=None):
    conn = http.client.HTTPConnection('127.0.0.1', bridge.port, timeout=10)
    sent = dict(headers or {})
    if host:
        sent['Host'] = host
    if body is not None and not isinstance(body, (bytes, str)):
        body = json.dumps(body)
        sent.setdefault('Content-Type', 'application/json')
    conn.request(method, path, body=body, headers=sent)
    reply = conn.getresponse()
    data = reply.read()
    result = (reply.status, {k.lower(): v for k, v in reply.getheaders()}, data)
    conn.close()
    return result


def as_json(result):
    return json.loads(result[2].decode('utf-8'))


# ---------------- lifecycle / key ----------------
def test_nothing_listens_until_the_viewer_turns_the_bridge_on(rig):
    bridge, _ = rig()
    assert not bridge.running and bridge.server is None and bridge.port == 0
    assert not bridge.playing and bridge.active_connections == 0
    bridge.start()
    assert bridge.running and bridge.port > 0
    bridge.stop()
    assert not bridge.running
    with pytest.raises(OSError):
        socket.create_connection(('127.0.0.1', bridge.port or 1), timeout=0.5)


def test_bridge_bind_never_calls_reverse_dns_getfqdn(rig, monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError('reverse DNS must not run during server_bind')

    monkeypatch.setattr(socket, 'getfqdn', fail)
    bridge, _ = rig()
    bridge.start()
    assert bridge.server.server_port == bridge.port
    assert bridge.server.server_name == '0.0.0.0'


def test_key_is_12_url_safe_chars_persisted_and_port_saved(rig):
    store = Store()
    bridge, _ = rig(store=store)
    assert re.fullmatch(r'[A-Za-z0-9_\-]{12}', bridge.key)
    assert store.values['tv_bridge_key'] == bridge.key
    bridge.start()
    assert store.values['tv_bridge_port'] == str(bridge.port)
    again, _ = rig(store=store)
    assert again.key == bridge.key  # survives restarts


def test_busy_preferred_port_moves_to_a_free_one_and_is_saved(rig):
    blocker = socket.socket()
    if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    blocker.bind(('0.0.0.0', 0))
    blocker.listen(1)
    busy = blocker.getsockname()[1]
    try:
        store = Store(tv_bridge_port=str(busy))
        bridge, _ = rig(store=store)
        bridge.start()
        assert bridge.port != busy and store.values['tv_bridge_port'] == str(bridge.port)
    finally:
        blocker.close()


def test_wrong_or_missing_key_gets_a_bare_404(rig):
    bridge, _ = rig('tok')
    bridge.start()
    k = bridge.key
    for path in ('/', '/tv', '/tv/', '/tv/wrong/start.json', '/tv/%s' % k[:-1], '/tv/%sX/start.json' % k, '/start.json', '/tv//start.json',
                 '/tv/wrong/api/v1/movies', '/tv/wrong/media/abcdefghijkl', '/tv/wrong/lite/', '/%s/start.json' % k):
        status, headers, body = call(bridge, 'GET', path)
        assert status == 404 and body == b'', path
    assert call(bridge, 'GET', '/tv/%s/start.json' % k)[0] == 200


def test_reset_key_invalidates_the_old_url_and_forgets_media_ids(rig):
    bridge, up = rig('tok')
    bridge.start()
    old = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/a?token=t')
    assert call(bridge, 'GET', '/tv/%s/start.json' % old)[0] == 200
    new = bridge.reset_key()
    assert new != old and re.fullmatch(r'[A-Za-z0-9_\-]{12}', new)
    assert call(bridge, 'GET', '/tv/%s/start.json' % old)[0] == 404
    assert call(bridge, 'GET', '/tv/%s/start.json' % new)[0] == 200
    assert bridge.registry.lookup(media_id) is None and len(bridge.registry) == 0
    assert bridge._load('tv_bridge_key') == new


# ---------------- MSX documents and packaged tv-lite ----------------
def test_start_and_content_json_follow_the_request_host(rig):
    bridge, _ = rig()
    bridge.start()
    k = bridge.key
    status, headers, body = call(bridge, 'GET', '/tv/%s/start.json' % k, host='192.168.1.50:%d' % bridge.port)
    start = json.loads(body)
    assert status == 200 and headers['access-control-allow-origin'] == '*'
    assert start == {'name': 'KINOSOTA', 'version': '1.0.0', 'parameter': 'content:http://192.168.1.50:%d/tv/%s/content.json' % (bridge.port, k)}
    content = as_json(call(bridge, 'GET', '/tv/%s/content.json' % k, host='192.168.1.50:%d' % bridge.port))
    buttons = content['pages'][0]['items']
    assert buttons[0]['label'] == 'ВОЙТИ В KINOSOTA TV' and buttons[0]['focus'] is True
    assert buttons[0]['action'] == '[settings:validate_links:0|link:http://192.168.1.50:%d/tv/%s/lite/]' % (bridge.port, k)
    assert buttons[1]['action'].endswith('/lite/?debug=1]')
    # A forged Host falls back to the real LAN address instead of being reflected.
    forged = json.loads(call(bridge, 'GET', '/tv/%s/start.json' % k, host='evil.example/<x>')[2])
    assert 'evil' not in forged['parameter']
    assert call(bridge, 'OPTIONS', '/tv/%s/start.json' % k)[0] == 204


def test_packaged_tv_lite_is_served_with_bridge_configuration(rig):
    bridge, _ = rig()
    bridge.start()
    k = bridge.key
    for name in ('', 'index.html', 'tv-lite.js', 'tv-lite.css', 'kinosota-icon.svg'):
        status, headers, body = call(bridge, 'GET', '/tv/%s/lite/%s' % (k, name))
        assert status == 200 and body, name
    redirect = call(bridge, 'GET', '/tv/%s/lite?debug=1' % k)  # relative assets need the trailing slash
    assert redirect[0] == 301 and redirect[1]['location'] == '/tv/%s/lite/?debug=1' % k
    page = call(bridge, 'GET', '/tv/%s/lite/' % k)[2].decode('utf-8')
    assert 'bridge-config.js' in page and 'href="tv-lite.css' in page and 'src="tv-lite.js' in page
    assert '"/assets/' not in page and '"/brand/' not in page and 'favicon.ico' not in page  # nothing depends on the public site
    assert call(bridge, 'GET', '/tv/%s/lite/tv-lite.js' % k)[2] == (ASSETS / 'tv-lite.js').read_bytes()
    config = call(bridge, 'GET', '/tv/%s/lite/bridge-config.js' % k)[2].decode('utf-8')
    assert config.startswith('window.KINOSOTA_TV_BRIDGE = ')
    data = json.loads(config[len('window.KINOSOTA_TV_BRIDGE = '):].rstrip(';\n'))
    assert data == {'basePath': '/tv/%s' % k, 'apiBase': '/tv/%s/api/v1' % k, 'authenticated': False}
    bridge.api.token = 'tok'
    assert '"authenticated": true' in call(bridge, 'GET', '/tv/%s/lite/bridge-config.js' % k)[2].decode('utf-8')
    assert 'tok' not in call(bridge, 'GET', '/tv/%s/lite/bridge-config.js' % k)[2].decode('utf-8').replace('authenticated', '')
    for name in ('../../app.py', '%2e%2e/app.py', 'secret.txt', 'tv-lite.js/../app.py', '..%2fapp.py'):
        assert call(bridge, 'GET', '/tv/%s/lite/%s' % (k, name))[0] == 404, name


def test_tv_lite_package_files_exist_and_are_declared_for_packaging():
    for name in ('index.html', 'tv-lite.js', 'tv-lite.css', 'kinosota-icon.svg'):
        assert (ASSETS / name).is_file()
    assert (ASSETS / 'tv-lite.js').read_text(encoding='utf-8').count('\n') > 5000
    assert '"assets/tv_lite/*"' in (Path(__file__).parents[1] / 'pyproject.toml').read_text(encoding='utf-8')


def _strip_js_comments(source):
    out, i, n, quote = [], 0, len(source), ''
    while i < n:
        c = source[i]
        if quote:
            out.append(c)
            if c == '\\':
                out.append(source[i + 1])
                i += 1
            elif c == quote:
                quote = ''
        elif c in '"\'':
            quote = c
            out.append(c)
        elif source.startswith('/*', i):
            i = source.index('*/', i + 2) + 1
        elif source.startswith('//', i) and not source[max(0, i - 1)] in ':\\' and (i == 0 or source[i - 1] in ' \t\n;{}(),'):
            while i < n and source[i] != '\n':
                i += 1
            continue
        else:
            out.append(c)
        i += 1
    return ''.join(out)


def test_tv_lite_stays_strict_es5_and_bridge_aware():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    code = _strip_js_comments(source)
    for pattern, what in ((r'=>', 'arrow'), (r'\blet\s+[A-Za-z_$]', 'let'), (r'\bconst\s+[A-Za-z_$]', 'const'), (r'`', 'template'),
                          (r'\bclass\s+[A-Za-z_$]+\s*[{]', 'class'), (r'\basync\s+function', 'async'), (r'\bawait\s', 'await'), (r'\.\.\.[A-Za-z_$]', 'spread')):
        assert not re.search(pattern, code), what
    assert 'KINOSOTA_TV_BRIDGE' in source and "if (BRIDGE) return BRIDGE.authenticated ? BRIDGE_TOKEN : null;" in source
    assert "if (token && !BRIDGE) xhr.setRequestHeader('Authorization'" in source  # the fake marker never becomes a header
    assert "API_BASE + '/poster/'" in source and 'isBridgeMediaUrl' in source
    node = shutil.which('node')
    if node:
        result = subprocess.run([node, '-e', "new Function(require('fs').readFileSync(process.argv[1],'utf8'))", str(ASSETS / 'tv-lite.js')], capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stderr


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
@pytest.mark.parametrize('authenticated', ['0', '1'])
def test_tv_lite_boots_in_a_fake_tv_runtime_and_talks_only_to_the_bridge(authenticated):
    """Run the real packaged script (Orsay-like UA, bridge config): every request goes under the bridge key, no Authorization."""
    fixture = Path(__file__).parent / 'fixtures' / 'tv_lite_runtime.js'
    result = subprocess.run([shutil.which('node'), str(fixture), str(ASSETS / 'tv-lite.js'), authenticated], capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report['bootError'] == '' and report['api'] is True
    assert report['requests'], 'the portal must load its shelves through the bridge'
    assert {r['url'].split('?')[0] for r in report['requests']} >= {'/tv/KEY/api/v1/movies/home'}
    for r in report['requests']:
        assert r['url'].startswith('/tv/KEY/api/v1/'), r
        assert r['auth'] is None, r  # neither the fake bridge marker nor any bearer token
    assert report['storageKeys'] == []  # no token is ever stored on the TV
    # The intro config stays in this page only: the stale cache of a previous run is never read, nothing is written.
    assert report['introAnswered'] is True and report['introReads'] == 0 and report['introWrites'] == 0


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_fake_tv_runtime_control_run_without_bridge_does_use_the_intro_cache():
    """Guards the check above against passing vacuously: outside the bridge the same page reads and writes the cache."""
    fixture = Path(__file__).parent / 'fixtures' / 'tv_lite_runtime.js'
    result = subprocess.run([shutil.which('node'), str(fixture), str(ASSETS / 'tv-lite.js'), '0', 'nobridge'], capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report['bootError'] == '' and report['introAnswered'] is True
    assert report['introReads'] >= 1 and report['introWrites'] >= 1


# ---------------- API proxy ----------------
def test_protected_api_answers_401_locally_without_a_token(rig):
    bridge, up = rig('')
    bridge.start()
    k = bridge.key
    for method, path in (('POST', 'playback/start'), ('POST', 'series_playback/start'), ('POST', 'torrents/playback-ticket'), ('GET', 'account/library/membership?keys=a'),
                         ('GET', 'ads/plan/movie/1'), ('PUT', 'account/library/movie/5'), ('POST', 'torrents/sources/movie/1/rebuild')):
        status, _, body = call(bridge, method, '/tv/%s/api/v1/%s' % (k, path), body={'x': 1} if method != 'GET' else None, headers={'Authorization': 'Bearer forged'})
        assert status == 401 and 'detail' in json.loads(body), path
    assert up.requests == []  # nothing, not even an empty Authorization header, went upstream


def test_token_is_added_on_the_pc_and_never_taken_from_or_sent_to_the_tv(rig):
    bridge, up = rig('SESSION-SECRET')
    up.routes.append((lambda r: r.url.path == '/api/v1/account/library/membership', httpx.Response(200, json={'a': True, 'access_token': 'LEAK', 'nested': [{'refresh_token': 'LEAK2', 'ok': 1}]}, headers={'Set-Cookie': 's=1'})))
    bridge.start()
    k = bridge.key
    status, headers, body = call(bridge, 'GET', '/tv/%s/api/v1/account/library/membership?keys=a' % k, headers={'Authorization': 'Bearer FROM-TV', 'Cookie': 'x=1'})
    assert status == 200
    sent = up.requests[-1]
    assert sent.headers['authorization'] == 'Bearer SESSION-SECRET' and 'cookie' not in sent.headers
    text = body.decode('utf-8')
    assert 'SESSION-SECRET' not in text and 'LEAK' not in text and 'set-cookie' not in headers
    assert json.loads(text) == {'a': True, 'nested': [{'ok': 1}]}


def test_public_catalog_works_without_a_session_and_adds_no_authorization(rig):
    bridge, up = rig('')
    up.routes.append((lambda r: r.url.path == '/api/v1/movies/home', httpx.Response(200, json={'shelves': []})))
    bridge.start()
    assert call(bridge, 'GET', '/tv/%s/api/v1/movies/home' % bridge.key)[0] == 200
    assert 'authorization' not in up.requests[-1].headers


@pytest.mark.parametrize('path', ['playback/start', 'series_playback/start', 'torrents/playback-ticket'])
def test_tv_flag_and_full_hd_ceiling_are_forced_on_playback_requests(rig, path):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    k = bridge.key
    call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers=TV, body={'movie_id': 'm1'})
    assert json.loads(up.requests[-1].content) == {'movie_id': 'm1', 'tv': True, 'max_width': 1920, 'max_height': 1080}
    call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers=TV, body={'movie_id': 'm1', 'tv': False, 'max_width': 3840, 'max_height': 2160})
    assert json.loads(up.requests[-1].content) == {'movie_id': 'm1', 'tv': True, 'max_width': 1920, 'max_height': 1080}
    call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers=TV, body={'max_width': 1280, 'max_height': 720})
    body = json.loads(up.requests[-1].content)
    assert body['max_width'] == 1280 and body['max_height'] == 720 and body['tv'] is True
    call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers=TV, body=b'not json')
    assert json.loads(up.requests[-1].content) == {'tv': True, 'max_width': 1920, 'max_height': 1080}


def test_catalogue_lists_get_the_frame_ceiling_and_details_also_the_tv_flag(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    k = bridge.key
    call(bridge, 'GET', '/tv/%s/api/v1/movies/home' % k)
    assert dict(up.requests[-1].url.params) == {'max_width': '1920', 'max_height': '1080'}
    call(bridge, 'GET', '/tv/%s/api/v1/movies/home?x=1' % k)
    assert dict(up.requests[-1].url.params) == {'x': '1', 'max_width': '1920', 'max_height': '1080'}
    call(bridge, 'GET', '/tv/%s/api/v1/movies/homes' % k)  # only the exact /movies/home is a shelf, not a title id
    assert dict(up.requests[-1].url.params) == {'tv': '1', 'max_width': '1920', 'max_height': '1080'}
    call(bridge, 'GET', '/tv/%s/api/v1/movies/3f2a' % k)
    assert dict(up.requests[-1].url.params) == {'tv': '1', 'max_width': '1920', 'max_height': '1080'}


CEILING = [('max_width', '1920'), ('max_height', '1080')]


@pytest.mark.parametrize('path, kept', [
    ('movies?page=2&genre=a&genre=b', [('page', '2'), ('genre', 'a'), ('genre', 'b')]),
    ('movies/home', []),
    ('genres/uzhasy?page=3', [('page', '3')]),
    ('search?q=%D0%9C%D0%BE%D0%BD%D1%81%D1%82%D1%80&page=1', [('q', 'Монстр'), ('page', '1')]),
    ('series?sort=new&page=2', [('sort', 'new'), ('page', '2')]),
    ('series/home', []),
    ('series/search?q=ab', [('q', 'ab')]),
    ('series/7d1c', []),
    ('account/library?page=1&size=48&source=catalog', [('page', '1'), ('size', '48'), ('source', 'catalog')]),
])
def test_046_telegram_catalogue_lists_always_carry_the_full_hd_ceiling(rig, path, kept):
    """The TV shares the PC player's User-Agent: only this explicit ceiling makes the server drop titles above 1080p."""
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    k = bridge.key
    sep = '&' if '?' in path else '?'
    for suffix, ceiling in [('', CEILING),
                            (sep + 'max_width=3840&max_height=2160', CEILING),           # never above Full HD
                            (sep + 'max_width=1280&max_height=720', [('max_width', '1280'), ('max_height', '720')]),
                            (sep + 'max_width=abc&max_height=-1&max_width=99', CEILING)]:
        assert call(bridge, 'GET', '/tv/%s/api/v1/%s%s' % (k, path, suffix))[0] == 200
        assert up.requests[-1].url.params.multi_items() == kept + ceiling
        assert up.requests[-1].headers['user-agent'] == bridge._http.headers['user-agent']


@pytest.mark.parametrize('path', ['torrents/catalog?kind=movie&page=1', 'account/library/membership?keys=a',
                                  'series/7d1c/comments', 'genres', 'movies/m1/audio', 'cinema/intro'])
def test_046_torrent_and_non_list_paths_get_no_frame_ceiling(rig, path):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    call(bridge, 'GET', '/tv/%s/api/v1/%s' % (bridge.key, path))
    params = dict(up.requests[-1].url.params)
    assert 'max_width' not in params and 'max_height' not in params


def test_movie_detail_gets_tv_and_frame_query(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'id': 'm1'})))
    bridge.start()
    call(bridge, 'GET', '/tv/%s/api/v1/movies/m1?lang=ru' % bridge.key)
    query = dict(up.requests[-1].url.params)
    assert query == {'lang': 'ru', 'tv': '1', 'max_width': '1920', 'max_height': '1080'}
    call(bridge, 'GET', '/tv/%s/api/v1/movies?page=2' % bridge.key)
    # 0.4.6: lists carry the frame ceiling too, but never the tv flag of the detail call.
    assert dict(up.requests[-1].url.params) == {'page': '2', 'max_width': '1920', 'max_height': '1080'}


@pytest.mark.parametrize('path', ['auth/login', 'auth/logout', 'desktop/pairing/start', 'desktop/pairing/exchange', 'billing/qr', 'admin/users', 'desktop/playback/start',
                                  'movies/../auth/login', 'movies/%2e%2e/auth/login', 'movies/./x', 'movies//x', '..', 'movies\\..\\x', 'http://evil.example/x', '//evil.example/x', 'moviesx', ''])
def test_only_the_tv_portal_api_surface_is_reachable(rig, path):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    status = call(bridge, 'GET', '/tv/%s/api/v1/%s' % (bridge.key, path))[0]
    assert status == 404
    assert up.requests == []


def test_json_urls_become_opaque_local_media_links_and_nothing_internal_leaks(rig):
    bridge, up = rig('tok')
    answer = {
        'stream_url': NODE + '/stream/film?token=SIGNED', 'url': NODE + '/ads/a.mp4?token=AD', 'intro_url': NODE + '/intro/default/ab12.mp4?token=INTRO',
        'poster': 'https://image.tmdb.org/t/p/w500/abc.jpg', 'backdrop': '/media/backdrops/w1280/b.webp', 'thumbnail': '/api/v1/poster/w185/x.jpg',
        'sources': [{'url': NODE + '/stream/other?token=T2', 'label': '1080p'}], 'description': 'Visit https://example.org for details', 'year': 2024,
        'plain_http': 'http://watch.scenrix.com/x.mp4', 'loop': 'https://127.0.0.1/secret', 'meta': 'http://169.254.169.254/latest/meta-data/',
        'file': 'file:///etc/passwd', 'private': 'https://192.168.1.10/a', 'local': 'https://localhost/a', 'ten': 'https://10.0.0.5:8443/x', 'user': 'https://u:p@tg-node-1.scenrix.com/x',
    }
    up.routes.append((lambda r: True, httpx.Response(200, json=answer)))
    bridge.start()
    k = bridge.key
    status, headers, body = call(bridge, 'GET', '/tv/%s/api/v1/movies/m1' % k)
    text = body.decode('utf-8')
    data = json.loads(text)
    base = '/tv/%s/media/' % k
    for field in ('stream_url', 'url', 'intro_url', 'poster', 'backdrop', 'thumbnail'):
        assert data[field].startswith(base), field
    assert data['sources'][0]['url'].startswith(base) and data['sources'][0]['label'] == '1080p'
    assert data['description'] == 'Visit https://example.org for details' and data['year'] == 2024  # prose is not a URL
    for field in ('plain_http', 'loop', 'meta', 'file', 'private', 'local', 'ten', 'user'):
        assert data[field] == '', field
    assert 'tg-node-1' not in text and 'SIGNED' not in text and 'tmdb.org' not in text and '127.0.0.1' not in text and '169.254' not in text
    assert bridge.registry.lookup(data['stream_url'][len(base):]) == NODE + '/stream/film?token=SIGNED'
    assert bridge.registry.lookup(data['backdrop'][len(base):]) == 'https://watch.scenrix.com/media/backdrops/w1280/b.webp'
    assert len(bridge.registry) == 7  # the six distinct media urls + the second source; blanked ones never registered
    again = as_json(call(bridge, 'GET', '/tv/%s/api/v1/movies/m1' % k))
    assert again['stream_url'] == data['stream_url']  # stable ids, no registry flood


def test_images_and_upstream_errors_pass_through(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: 'poster' in r.url.path, httpx.Response(200, content=b'\xff\xd8img', headers={'content-type': 'image/jpeg'})))
    up.routes.append((lambda r: True, httpx.Response(409, json={'detail': {'code': 'TV_MEDIA_UNSUPPORTED', 'alternative_source_id': 'abc'}})))
    bridge.start()
    k = bridge.key
    status, headers, body = call(bridge, 'GET', '/tv/%s/api/v1/poster/w185/x.jpg' % k)
    assert status == 200 and headers['content-type'] == 'image/jpeg' and body == b'\xff\xd8img'
    status, _, body = call(bridge, 'POST', '/tv/%s/api/v1/playback/start' % k, headers=TV, body={'movie_id': 'x'})
    assert status == 409 and json.loads(body)['detail']['alternative_source_id'] == 'abc'


# ---------------- SSRF policy ----------------
@pytest.mark.parametrize('url', [
    'http://tg-node-1.scenrix.com/x', 'file:///etc/passwd', 'ftp://tg-node-1.scenrix.com/x', 'gopher://x.example.com/', 'https://127.0.0.1/x', 'https://127.1.2.3:8443/x',
    'https://[::1]/x', 'https://localhost/x', 'https://foo.localhost/x', 'https://169.254.169.254/latest/meta-data', 'https://10.1.2.3/x', 'https://172.16.0.1/x',
    'https://172.31.255.255/x', 'https://192.168.0.1/x', 'https://0.0.0.0/x', 'https://100.64.0.1/x', 'https://[fc00::1]/x', 'https://[fe80::1]/x', 'https://[::ffff:127.0.0.1]/x',
    'https://router.local/x', 'https://printer.internal/x', 'https://intranet/x', 'https://user:pw@tg-node-1.scenrix.com/x', 'https://tg-node-1.scenrix.com/x y', 'https://tg-node-1.scenrix.com/x#frag',
    '', 'https:///x', 'https://tg-node-1.scenrix.com:0/x', 'https://tg-node-1.scenrix.com:99999/x', 'javascript:alert(1)', 'https://tg-node-1.scenrix.com/' + 'a' * 5000,
])
def test_ssrf_filter_rejects_everything_but_public_https(url):
    assert UpstreamPolicy(resolver=lambda host: PUBLIC).allowed(url) is False


@pytest.mark.parametrize('url', ['https://tg-node-1.scenrix.com/stream/a?token=x', 'https://watch.scenrix.com/media/p.jpg', 'https://torrent-node-12.scenrix.com:8443/x', 'https://93.184.216.34/x', 'https://image.tmdb.org/t/p/w500/a.jpg'])
def test_ssrf_filter_accepts_public_https(url):
    assert UpstreamPolicy(resolver=lambda host: PUBLIC).allowed(url) is True


def test_ssrf_filter_rejects_names_that_resolve_to_internal_addresses_and_caches():
    calls = []
    now = [0.0]

    def resolver(host):
        calls.append(host)
        return ['10.0.0.9'] if host == 'evil.example.com' else (['93.184.216.34', '127.0.0.1'] if host == 'mixed.example.com' else PUBLIC)

    policy = UpstreamPolicy(resolver=resolver, clock=lambda: now[0])
    assert policy.allowed('https://evil.example.com/x') is False and policy.allowed('https://mixed.example.com/x') is False
    assert policy.allowed('https://good.example.com/x') is True and policy.allowed('https://good.example.com/y') is True
    assert calls.count('good.example.com') == 1  # cached
    now[0] = 1000.0
    assert policy.allowed('https://good.example.com/x') is True and calls.count('good.example.com') == 2


def test_media_registry_is_a_bounded_lru_with_one_id_per_url():
    registry = MediaRegistry(UpstreamPolicy(resolver=lambda host: PUBLIC), limit=3)
    ids = [registry.register('https://a.example.com/%d' % i) for i in range(3)]
    assert registry.register('https://a.example.com/0') == ids[0]  # same url, same id, refreshed
    registry.register('https://a.example.com/3')
    assert len(registry) == 3 and registry.lookup(ids[1]) is None and registry.lookup(ids[0]) == 'https://a.example.com/0'
    assert registry.register('http://a.example.com/x') is None
    assert bridge_module.MEDIA_REGISTRY_LIMIT == 2000


# ---------------- media pipe ----------------
FILM = bytes(range(256)) * 1024  # 256 KiB


def film_upstream(up, seen=None):
    def answer(request):
        if seen is not None:
            seen.append(request)
        wanted = request.headers.get('range')
        headers = {'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'etag': '"abc"', 'set-cookie': 'n=1', 'x-internal': 'yes'}
        if wanted:
            m = re.fullmatch(r'bytes=(\d*)-(\d*)', wanted)
            start = int(m.group(1) or 0)
            end = int(m.group(2)) if m.group(2) else len(FILM) - 1
            part = FILM[start:end + 1]
            headers['content-range'] = 'bytes %d-%d/%d' % (start, start + len(part) - 1, len(FILM))
            return httpx.Response(206, content=part, headers=headers)
        return httpx.Response(200, content=FILM, headers=headers)
    up.routes.append((lambda r: r.url.host == 'tg-node-1.scenrix.com', answer))


def test_media_is_piped_with_range_and_exact_node_status_and_no_credentials(rig):
    bridge, up = rig('SESSION-SECRET')
    seen = []
    film_upstream(up, seen)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film?token=SIGNED')
    path = '/tv/%s/media/%s' % (k, media_id)
    status, headers, body = call(bridge, 'GET', path)
    assert status == 200 and body == FILM and headers['content-type'] == 'video/mp4' and headers['accept-ranges'] == 'bytes' and headers['etag'] == '"abc"'
    assert int(headers['content-length']) == len(FILM)
    assert 'set-cookie' not in headers and 'x-internal' not in headers and headers['cache-control'] == 'no-store'
    status, headers, body = call(bridge, 'GET', path, headers={'Range': 'bytes=1000-1999'})
    assert status == 206 and body == FILM[1000:2000] and headers['content-range'] == 'bytes 1000-1999/%d' % len(FILM) and headers['accept-ranges'] == 'bytes'
    status, headers, body = call(bridge, 'GET', path, headers={'Range': 'bytes=%d-' % (len(FILM) - 10)})
    assert status == 206 and body == FILM[-10:]
    upstream = seen[-1]
    assert str(upstream.url) == NODE + '/stream/film?token=SIGNED'  # the signed ticket is the only credential
    assert 'authorization' not in upstream.headers and 'cookie' not in upstream.headers and upstream.headers['accept-encoding'] == 'identity'
    head = call(bridge, 'HEAD', path)
    assert head[0] == 200 and head[2] == b'' and int(head[1]['content-length']) == len(FILM)


def test_media_rejects_unknown_ids_bad_ranges_and_never_follows_redirects(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: r.url.path == '/redir', httpx.Response(302, headers={'location': 'https://169.254.169.254/latest/meta-data'})))
    film_upstream(up)
    bridge.start()
    k = bridge.key
    assert call(bridge, 'GET', '/tv/%s/media/nope' % k)[0] == 404
    assert call(bridge, 'GET', '/tv/%s/media/%s' % (k, 'A' * 12))[0] == 404
    good = bridge.registry.register(NODE + '/stream/film')
    for bad in ('bytes=abc', 'items=0-1', 'bytes=0-1,2-3,4-5,6-7,8-9,10-11,12-13'):
        status = call(bridge, 'GET', '/tv/%s/media/%s' % (k, good), headers={'Range': bad})[0]
        assert status == 416 or status == 400, bad
    redirect = bridge.registry.register('https://tg-node-1.scenrix.com/redir')
    before = len(up.requests)
    assert call(bridge, 'GET', '/tv/%s/media/%s' % (k, redirect))[0] == 502
    assert len(up.requests) == before + 1  # the Location was not requested
    assert call(bridge, 'POST', '/tv/%s/media/%s' % (k, good), body=b'x')[0] == 404


def test_posters_do_not_wake_the_sleep_lock_but_video_and_audio_do(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: r.url.path == '/poster.jpg', httpx.Response(200, content=b'\xff\xd8img', headers={'content-type': 'image/jpeg'})))
    up.routes.append((lambda r: r.url.path == '/poster.png', httpx.Response(200, content=b'png', headers={'content-type': 'IMAGE/PNG; x=1'})))
    up.routes.append((lambda r: r.url.path == '/track.mp3', httpx.Response(200, content=b'abc', headers={'content-type': 'audio/mpeg'})))
    film_upstream(up)
    bridge.start()
    k = bridge.key
    for path in ('/poster.jpg', '/poster.png'):
        media_id = bridge.registry.register('https://image.tmdb.org' + path)
        assert call(bridge, 'GET', '/tv/%s/media/%s' % (k, media_id))[0] == 200
        assert bridge.playing is False and bridge._playback_until == 0.0, path
    audio = bridge.registry.register(NODE + '/track.mp3')
    assert call(bridge, 'GET', '/tv/%s/media/%s' % (k, audio))[0] == 200
    assert bridge.playing is True
    assert wait_for(lambda: bridge.active_connections == 0)
    bridge.end_playback()
    assert bridge.playing is False
    film = bridge.registry.register(NODE + '/stream/film')
    assert call(bridge, 'GET', '/tv/%s/media/%s' % (k, film))[0] == 200
    assert bridge.playing is True  # a real video transfer wakes the lock for the grace period
    assert wait_for(lambda: bridge.active_connections == 0)
    bridge.end_playback()
    assert bridge.playing is False


def test_an_open_picture_transfer_is_counted_but_never_counts_as_playing(rig):
    bridge, _ = rig('tok')
    bridge.start()

    class Transfer:
        def close(self): pass

    picture, video = Transfer(), Transfer()
    bridge._open_stream(picture, image=True)
    assert bridge.active_connections == 1 and bridge.playing is False
    bridge._open_stream(video)
    assert bridge.active_connections == 2 and bridge.playing is True
    bridge._close_stream(video)
    assert bridge.playing is False
    bridge._close_stream(picture)
    assert bridge.active_connections == 0


def test_media_pipe_never_writes_to_disk(rig, tmp_path, monkeypatch):
    import builtins, tempfile
    bridge, up = rig('tok')
    film_upstream(up)
    bridge.start()
    media_id = bridge.registry.register(NODE + '/stream/film')
    opened = []
    real_open = builtins.open

    def spy(file, mode='r', *args, **kwargs):
        if any(flag in str(mode) for flag in 'wax+'):
            opened.append((file, mode))
        return real_open(file, mode, *args, **kwargs)

    monkeypatch.setattr(builtins, 'open', spy)
    real_os_open = os.open
    write_mask = getattr(os, 'O_WRONLY', 1) | getattr(os, 'O_RDWR', 2) | getattr(os, 'O_CREAT', 0) | getattr(os, 'O_APPEND', 0)

    def spy_os(file, flags, *args, **kwargs):
        if flags & write_mask:
            opened.append((file, flags))
        return real_os_open(file, flags, *args, **kwargs)

    monkeypatch.setattr(os, 'open', spy_os)
    monkeypatch.setattr(tempfile, 'mkstemp', lambda *a, **k: pytest.fail('temp file'))
    monkeypatch.setattr(tempfile, 'NamedTemporaryFile', lambda *a, **k: pytest.fail('temp file'))
    monkeypatch.setattr(tempfile, 'TemporaryFile', lambda *a, **k: pytest.fail('temp file'))
    assert call(bridge, 'GET', '/tv/%s/media/%s' % (bridge.key, media_id))[2] == FILM
    assert opened == []
    source = Path(bridge_module.__file__).read_text(encoding='utf-8')
    assert 'tempfile' not in source and "'wb'" not in source and '.write_bytes' not in source


class Endless(httpx.SyncByteStream):
    """A node that keeps sending until the bridge drops the transfer."""

    def __init__(self):
        self.closed = threading.Event()
        self.sent = 0

    def __iter__(self):
        while not self.closed.is_set():
            self.sent += 1
            yield b'x' * 65536
            self.closed.wait(0.01)

    def close(self):
        self.closed.set()


def wait_for(predicate, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def open_endless(bridge, up):
    stream = Endless()
    up.routes.append((lambda r: r.url.host == 'tg-node-1.scenrix.com', lambda r: httpx.Response(200, headers={'content-type': 'video/mp4', 'content-length': str(10 ** 12)}, stream=stream)))
    media_id = bridge.registry.register(NODE + '/stream/endless')
    conn = http.client.HTTPConnection('127.0.0.1', bridge.port, timeout=10)
    conn.request('GET', '/tv/%s/media/%s' % (bridge.key, media_id))
    reply = conn.getresponse()
    assert reply.status == 200 and len(reply.read(65536)) == 65536
    return stream, conn


def test_tv_disconnect_cancels_the_node_transfer_and_counts_connections(rig):
    bridge, up = rig('tok')
    bridge.start()
    stream, conn = open_endless(bridge, up)
    assert wait_for(lambda: bridge.active_connections == 1) and bridge.playing
    conn.sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('hh' if os.name == 'nt' else 'ii', 1, 0))  # RST like a TV that powered off
    conn.close()
    assert wait_for(stream.closed.is_set), 'upstream response must be closed after the TV is gone'
    assert wait_for(lambda: bridge.active_connections == 0)


def test_stopping_the_bridge_cancels_running_transfers_and_releases_the_port(rig):
    bridge, up = rig('tok')
    bridge.start()
    port = bridge.port
    stream, conn = open_endless(bridge, up)
    bridge.stop()
    assert stream.closed.is_set() and bridge.active_connections == 0 and not bridge.playing
    conn.close()
    with pytest.raises(OSError):
        socket.create_connection(('127.0.0.1', port), timeout=0.5)


def test_sign_out_and_key_reset_cut_active_streams(rig):
    bridge, up = rig('tok')
    bridge.start()
    stream, conn = open_endless(bridge, up)
    bridge.api.token = ''
    bridge.drop_streams()
    assert wait_for(stream.closed.is_set)
    conn.close()
    bridge2, up2 = rig('tok')
    bridge2.start()
    stream2, conn2 = open_endless(bridge2, up2)
    bridge2.reset_key()
    assert wait_for(stream2.closed.is_set)
    conn2.close()


def test_drop_streams_shuts_down_active_handler_socket(rig):
    bridge, _ = rig('tok')
    events = []

    class FakeResponse:
        def close(self): events.append('response')

    class FakeSock:
        def shutdown(self, how): events.append(('shutdown', how))

    bridge._open_stream(FakeResponse(), sock=FakeSock())
    bridge.drop_streams()
    assert events == ['response', ('shutdown', socket.SHUT_RDWR)]
    assert bridge.active_connections == 0


def test_playing_means_a_transfer_or_a_fresh_session_not_merely_a_running_bridge(rig):
    now = [100.0]
    bridge = TvBridge(FakeApi('tok'), Store(), transport=httpx.MockTransport(Upstream()), clock=lambda: now[0])
    try:
        assert bridge.playing is False
        bridge.start()
        assert bridge.playing is False  # idle bridge: the PC may sleep
        bridge.touch_playback()
        assert bridge.playing is True
        now[0] += bridge_module.PLAYBACK_GRACE + 1
        assert bridge.playing is False
        bridge.touch_playback()
        bridge.end_playback()
        assert bridge.playing is False
    finally:
        bridge.stop()


def test_playback_heartbeat_and_stop_through_the_api_drive_the_playing_flag(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'session_id': 's1'})))
    bridge.start()
    k = bridge.key
    call(bridge, 'POST', '/tv/%s/api/v1/playback/start' % k, headers=TV, body={'movie_id': 'm'})
    assert bridge.playing
    call(bridge, 'POST', '/tv/%s/api/v1/playback/stop' % k, body={'session_id': 's1'})
    assert not bridge.playing


def test_only_private_lan_clients_are_served(rig, monkeypatch):
    bridge, _ = rig()
    bridge.start()
    import ipaddress
    original = ipaddress.ip_address
    assert call(bridge, 'GET', '/tv/%s/start.json' % bridge.key)[0] == 200
    # A public peer address (port-forwarded bridge) gets nothing.
    monkeypatch.setattr(bridge_module.ipaddress, 'ip_address', lambda value: original('8.8.8.8') if value == '127.0.0.1' else original(value))
    assert call(bridge, 'GET', '/tv/%s/start.json' % bridge.key)[0] == 404


# ---------------- LAN IP ----------------
def test_lan_ip_prefers_the_outgoing_interface_without_sending_anything(monkeypatch):
    events = []

    class Probe:
        def __init__(self, *args): events.append('socket')
        def settimeout(self, value): pass
        def connect(self, peer): events.append(('connect', peer))
        def getsockname(self): return ('192.168.1.77', 40000)
        def send(self, *a): events.append('send')
        def sendto(self, *a): events.append('send')
        def close(self): pass

    monkeypatch.setattr(bridge_module.socket, 'socket', Probe)
    assert get_lan_ip() == '192.168.1.77'
    assert 'send' not in events and events[1][0] == 'connect' and events[1][1][0].startswith(('10.', '192.168.', '172.'))


def test_lan_ip_falls_back_to_interfaces_and_then_loopback(monkeypatch):
    class Broken:
        def __init__(self, *args): pass
        def settimeout(self, value): pass
        def connect(self, peer): raise OSError('no route')
        def close(self): pass

    monkeypatch.setattr(bridge_module.socket, 'socket', Broken)
    monkeypatch.setattr(bridge_module.socket, 'getaddrinfo', lambda *a, **k: [(2, 1, 6, '', ('127.0.0.1', 0)), (2, 1, 6, '', ('169.254.3.3', 0)), (2, 1, 6, '', ('10.0.0.8', 0))])
    assert get_lan_ip() == '10.0.0.8'
    monkeypatch.setattr(bridge_module.socket, 'getaddrinfo', lambda *a, **k: [(2, 1, 6, '', ('127.0.0.1', 0))])
    assert get_lan_ip() == '127.0.0.1'
    def boom(*a, **k): raise OSError('dns')
    monkeypatch.setattr(bridge_module.socket, 'getaddrinfo', boom)
    assert get_lan_ip() == '127.0.0.1'


def test_lan_ip_never_blocks_if_hostname_dns_stalls(monkeypatch):
    class Broken:
        def __init__(self, *args): pass
        def settimeout(self, value): pass
        def connect(self, peer): raise OSError('no route')
        def close(self): pass

    release = threading.Event()
    monkeypatch.setattr(bridge_module.socket, 'socket', Broken)
    monkeypatch.setattr(bridge_module.socket, 'getaddrinfo', lambda *a, **k: release.wait(2.0) and [])
    try:
        started = time.monotonic()
        assert get_lan_ip(dns_timeout=0.05) == '127.0.0.1'
        assert time.monotonic() - started < 0.4
    finally:
        release.set()


def test_probe_never_reports_loopback_or_link_local_as_lan(monkeypatch):
    class Loop:
        def __init__(self, *args): pass
        def settimeout(self, value): pass
        def connect(self, peer): pass
        def getsockname(self): return ('169.254.1.1', 1)
        def close(self): pass

    monkeypatch.setattr(bridge_module.socket, 'socket', Loop)
    monkeypatch.setattr(bridge_module.socket, 'getaddrinfo', lambda *a, **k: [(2, 1, 6, '', ('192.168.50.4', 0))])
    assert get_lan_ip() == '192.168.50.4'


def test_start_parameter_is_the_short_host_and_the_fallback_is_ip_and_port(rig, monkeypatch):
    bridge, _ = rig()
    monkeypatch.setattr(bridge_module, 'get_lan_ip', lambda: '192.168.7.7')
    bridge.start()
    assert bridge.start_parameter() == 'www.kinosota.devs.surf' == bridge_module.MSX_START_PARAMETER
    assert bridge.direct_address() == '192.168.7.7:%d' % bridge.port
    assert bridge.direct_address('10.0.0.5') == '10.0.0.5:%d' % bridge.port
    for value in (bridge.start_parameter(), bridge.direct_address()):
        assert '/' not in value and 'http' not in value  # Media Station X takes a bare host or IP:port


# ---------------- sleep inhibitor ----------------
class FakeProcess:
    def __init__(self, argv):
        self.argv = argv
        self.terminated = False
        self.stdin = type('In', (), {'closed': False, 'close': lambda s: setattr(s, 'closed', True)})()

    def terminate(self): self.terminated = True
    def wait(self, timeout=None): return 0
    def kill(self): self.terminated = True


def test_sleep_lock_windows_sets_and_resets_the_execution_state():
    calls = []
    lock = SleepInhibitor(platform='win32', execution_state=lambda flags: calls.append(flags) or 1)
    lock.set_active(True)
    lock.set_active(True)
    assert calls == [ES_CONTINUOUS | ES_SYSTEM_REQUIRED] and lock.active
    lock.set_active(False)
    lock.release()
    assert calls == [ES_CONTINUOUS | ES_SYSTEM_REQUIRED, ES_CONTINUOUS] and not lock.active


def test_sleep_lock_macos_runs_caffeinate_on_our_pid_and_stops_it():
    started = []
    lock = SleepInhibitor(platform='darwin', popen=lambda argv, **kw: started.append(FakeProcess(argv)) or started[-1])
    lock.acquire()
    assert started[0].argv[:3] == ['caffeinate', '-i', '-w'] and started[0].argv[3] == str(os.getpid())
    lock.release()
    assert started[0].terminated and not lock.active


def test_sleep_lock_linux_uses_systemd_inhibit_and_closes_stdin():
    started = []
    lock = SleepInhibitor(platform='linux', popen=lambda argv, **kw: started.append(FakeProcess(argv)) or started[-1])
    lock.acquire()
    assert started[0].argv[0] == 'systemd-inhibit' and '--what=idle:sleep' in started[0].argv and '--mode=block' in started[0].argv and started[0].argv[-1] == 'cat'
    lock.release()
    assert started[0].stdin.closed and started[0].terminated


def test_sleep_lock_survives_a_missing_tool():
    def missing(argv, **kw): raise FileNotFoundError(argv[0])
    lock = SleepInhibitor(platform='linux', popen=missing)
    lock.acquire()
    assert lock.backend == 'none' and lock.process is None
    lock.release()
    assert not lock.active


# ---------------- Window / section ----------------
from PySide6.QtWidgets import QApplication
from kinosota_player import app as app_module
from kinosota_player.app import TV_PAGE, Window
from kinosota_player import tv_section as tv_section_module
from kinosota_player.tv_section import LEGACY, MODERN
from kinosota_player.api import ApiError


class Vault:
    backend = None
    def load(self): return ''
    def save(self, token): return False
    def clear(self): pass


class Engine:
    def alive(self): return False
    def stop(self): pass


class StubApi:
    origin = 'https://watch.scenrix.com'
    token = ''

    def __init__(self):
        self.calls = []
        self.devices = []
        self.pin = '482917'
        self.expires = 600
        self.fail = None
        self.status = {'pin_active': True, 'pin_expires_in': 500, 'bridge_registered': True, 'limit': 2}

    def close(self): pass

    def request(self, method, path, body=None, extra_headers=None):
        self.calls.append((method, path, body))
        if self.fail:
            raise self.fail
        if method == 'POST' and path == '/desktop/tv-bridge/session':
            return {'pin': self.pin, 'expires_in': self.expires}
        if method == 'DELETE' and path.startswith('/desktop/tv-bridge/session'):
            return {'ok': True}
        if method == 'GET' and path.startswith('/desktop/tv-bridge/session/status'):
            return dict(self.status, devices=len(self.devices))
        if method == 'GET' and path == '/account/tv-devices':
            return {'limit': 2, 'active_count': len(self.devices), 'devices': list(self.devices)}
        if method == 'DELETE' and path.startswith('/account/tv-devices/'):
            gone = path.rsplit('/', 1)[1]
            self.devices = [d for d in self.devices if d['id'] != gone]
            return {'ok': True}
        raise AssertionError(path)


class FakeInhibitor:
    def __init__(self): self.active, self.history = False, []
    def set_active(self, wanted, display=False):
        self.active = bool(wanted)
        self.display = bool(wanted and display)
        self.history.append(self.active)
    def release(self):
        self.active = False
        self.history.append(False)


class FakeTray:
    def __init__(self): self.messages, self.shown = [], True
    def showMessage(self, title, text, *a): self.messages.append((title, text))
    def hide(self): self.shown = False
    def show(self): self.shown = True


@pytest.fixture
def window(monkeypatch):
    qt = QApplication.instance() or QApplication([])
    made = []

    def make(token=''):
        api = StubApi()
        api.token = token
        w = Window(api=api, engine=Engine(), vault=Vault(), restore=False)
        w.tv_bridge.transport = httpx.MockTransport(Upstream())
        w.tv.run = tv_section_module._sync_run  # server calls run inline in tests
        w.sleep = FakeInhibitor()
        made.append(w)
        return w

    yield make, qt
    for w in made:
        if not w.closed:
            w._quitting = True
            w.close()
    qt.setQuitOnLastWindowClosed(True)
    qt.processEvents()


def test_tv_page_is_index_4_and_does_not_shift_existing_pages(window):
    make, qt = window
    w = make()
    assert TV_PAGE == 4 and w.pages.count() == 5 and w.pages.widget(TV_PAGE) is w.tv
    assert w.pages.widget(2) is w.torrents and w.pages.widget(3) is w.series
    assert [n for n, _ in app_module.NAV][-1] == 'tv' and w.nav['tv'].text() == 'ТВ'
    assert not w.tv_bridge.running and w.tv_bridge.server is None  # constructing the window opens no socket


def test_tv_tab_opens_the_section_after_sign_in_only(window):
    make, qt = window
    w = make()
    w.show_section('tv')
    assert w.pages.currentIndex() == 0  # login screen: header sections are hidden
    w.pages.setCurrentIndex(1)
    w.show_section('tv')
    assert w.pages.currentIndex() == TV_PAGE and w.nav['tv'].isChecked() and w.section == 'tv'
    w.show_section('movies')
    assert w.pages.currentIndex() == 1 and not w.nav['tv'].isChecked()
    w.show_section('tv')
    w.new_search()
    assert w.pages.currentIndex() == 1  # header search from the TV page returns to the catalogue


def test_tv_section_has_modern_and_legacy_tabs(window):
    make, qt = window
    w = make()
    w.pages.setCurrentIndex(1)
    w.show_section('tv')
    assert w.tv.stack.currentIndex() == MODERN and w.tv.tab_buttons[MODERN].isChecked()
    texts = ' '.join(label.text() for label in w.tv.modern_steps)
    assert 'Media Station X' in texts and 'www.kinosota.devs.surf' in texts and 'PIN' in texts
    w.tv.tab_buttons[LEGACY].click()
    assert w.tv.stack.currentIndex() == LEGACY and w.tv.tab_buttons[LEGACY].isChecked() and not w.tv.tab_buttons[MODERN].isChecked()
    w.tv.tab_buttons[MODERN].click()
    assert w.tv.stack.currentIndex() == MODERN


def test_toggle_starts_the_bridge_and_shows_status_the_short_start_parameter_the_code_and_the_fallback(window):
    make, qt = window
    w = make('tok')
    w.tv.lan_ip = lambda: '192.168.1.20'
    w.show()
    w.pages.setCurrentIndex(1)
    w.show_section('tv')
    w.tv.tab_buttons[LEGACY].click()
    assert w.tv.status.text() == 'Остановлен' and w.tv.start_field.isReadOnly()
    assert w.tv.start_field.text() == 'www.kinosota.devs.surf'  # the same short host for every TV, also while stopped
    assert not w.tv.direct_field.text() and not w.tv.direct_copy.isEnabled() and not w.tv.new_pin_button.isEnabled()
    w.tv.toggle.click()
    qt.processEvents()
    assert w.tv_bridge.running and w.tv.status.text().startswith('Работает · ')
    assert w.tv.pin_label.text() == '482 917' and re.search(r'\d+:\d\d$', w.tv.timer_label.text())
    assert w.tv.direct_field.text() == '192.168.1.20:%d' % w.tv_bridge.port and w.tv.direct_copy.isEnabled() and w.tv.new_pin_button.isEnabled()
    posted = [c for c in w.api.calls if c[0] == 'POST' and c[1] == '/desktop/tv-bridge/session'][0][2]
    assert posted == {'lan_ip': '192.168.1.20', 'port': w.tv_bridge.port, 'bridge_id': w.tv_bridge.bridge_id,
                      'bridge_key': w.tv_bridge.key, 'tls_mode': False, 'new_pin': True, 'keepalive': False}
    w.tv.copy_button.click()
    assert qt.clipboard().text() == 'www.kinosota.devs.surf'
    w.tv.direct_copy.click()
    assert qt.clipboard().text() == '192.168.1.20:%d' % w.tv_bridge.port
    w.tv.toggle.click()
    assert not w.tv_bridge.running and w.tv.status.text() == 'Остановлен' and w.tv.direct_field.text() == '' and not w.tv.pin
    assert ('DELETE', '/desktop/tv-bridge/session?bridge_id=' + w.tv_bridge.bridge_id, None) in w.api.calls  # the code is closed at the server
    w.close()


def test_fallback_address_and_the_server_follow_a_changed_lan_ip(window):
    make, qt = window
    w = make('tok')
    ip = ['192.168.1.20']
    w.tv.lan_ip = lambda: ip[0]
    w.tv.toggle.setChecked(True)
    assert w.tv.direct_field.text().startswith('192.168.1.20:') and w.tv.check_ip() is False
    before = len([c for c in w.api.calls if c[1] == '/desktop/tv-bridge/session'])
    ip[0] = '10.1.2.3'
    assert w.tv.check_ip() is True
    assert w.tv.direct_field.text() == '10.1.2.3:%d' % w.tv_bridge.port
    session = [c for c in w.api.calls if c[0] == 'POST' and c[1] == '/desktop/tv-bridge/session']
    assert len(session) == before + 1 and session[-1][2]['lan_ip'] == '10.1.2.3' and session[-1][2]['new_pin'] is False  # same code, new address
    assert w.tv.start_field.text() == 'www.kinosota.devs.surf'  # nothing to retype on the TV
    assert w.tv.ip_timer.isActive() and w.tv.ip_timer.interval() == 5000
    w.tv.toggle.setChecked(False)
    ip[0] = '172.16.0.4'
    assert w.tv.check_ip() is False  # bridge off: nothing to refresh


def test_reset_key_button_cuts_the_old_address_and_tells_the_server_the_new_key(window):
    make, qt = window
    w = make('tok')
    w.tv.lan_ip = lambda: '192.168.1.20'
    w.tv.toggle.setChecked(True)
    old_key = w.tv_bridge.key
    w.tv.reset_button.click()
    assert w.tv_bridge.key != old_key
    assert call(w.tv_bridge, 'GET', '/tv/%s/start.json' % old_key)[0] == 404
    assert call(w.tv_bridge, 'GET', '/tv/%s/start.json' % w.tv_bridge.key)[0] == 200
    last = [c for c in w.api.calls if c[0] == 'POST' and c[1] == '/desktop/tv-bridge/session'][-1][2]
    assert last['bridge_key'] == w.tv_bridge.key and last['new_pin'] is True


def test_connection_counter_follows_open_transfers(window):
    make, qt = window
    w = make()
    w.tv.toggle.setChecked(True)
    assert w.tv.connections.text().endswith(' 0')

    class Transfer:
        def close(self): pass

    first, second = Transfer(), Transfer()
    w.tv_bridge._open_stream(first)
    w.tv_bridge._open_stream(second)
    w.sync_tv()
    w.pages.setCurrentIndex(TV_PAGE)
    w.sync_tv()
    assert w.tv.connections.text() == 'Подключений: 2'
    w.tv_bridge._close_stream(first)
    w.sync_tv()
    assert w.tv.connections.text().endswith(' 1')


def test_interface_language_switches_the_tv_section_and_tab(window):
    make, qt = window
    w = make()
    w.set_language('en')
    assert w.nav['tv'].text() == 'TV' and w.tv.toggle.text() == 'TV bridge' and w.tv.status.text() == 'Stopped'
    assert w.tv.reset_button.text() == 'Reset key' and w.tv.copy_button.text() == 'Copy'
    assert 'Modern TVs' in w.tv.tab_buttons[MODERN].text() and 'Older TVs' in w.tv.tab_buttons[LEGACY].text()
    w.set_language('ru')
    assert w.nav['tv'].text() == 'ТВ' and w.tv.toggle.text() == 'ТВ-мост'


def test_header_still_fits_a_760px_window_with_the_extra_tab(window):
    make, qt = window
    w = make()
    w.resize(760, 640)
    w.pages.setCurrentIndex(1)
    w.show()
    qt.processEvents()
    assert w.nav['tv'].isVisibleTo(w) and w.nav_compact is True
    assert w.header.minimumSizeHint().width() <= w.width()


def test_closing_the_window_with_the_bridge_on_hides_it_to_the_tray(window, monkeypatch):
    make, qt = window
    w = make('tok')
    tray = FakeTray()
    monkeypatch.setattr(Window, 'tray_available', lambda self: True)
    monkeypatch.setattr(Window, 'ensure_tray', lambda self: setattr(self, 'tray', tray) or tray)
    w.show()
    w.tv.toggle.setChecked(True)
    qt.processEvents()
    w.close()
    qt.processEvents()
    assert not w.closed and w.isHidden() and w._in_tray and w.tv_bridge.running
    assert tray.messages and tray.messages[0][0] == 'KINOSOTA Player'
    assert not qt.quitOnLastWindowClosed()
    w.show_from_tray()
    qt.processEvents()
    assert w.isVisible() and not w._in_tray and qt.quitOnLastWindowClosed()
    w.close()  # hides again, the bridge keeps running
    assert w.isHidden() and len(tray.messages) == 1  # the tray hint is shown once
    w.stop_tv_bridge()
    assert not w.tv_bridge.running and not tray.shown and w.isVisible()  # stopping from the tray brings the window back
    w.close()
    qt.processEvents()
    assert w.closed


def test_closing_with_the_bridge_off_or_without_a_tray_quits_normally(window, monkeypatch):
    make, qt = window
    w = make()
    monkeypatch.setattr(Window, 'tray_available', lambda self: True)
    w.show()
    w.close()
    assert w.closed and not w.tv_bridge.running  # bridge off: normal shutdown
    w2 = make()
    monkeypatch.setattr(Window, 'tray_available', lambda self: False)
    w2.tv.toggle.setChecked(True)
    w2.close()
    assert w2.closed and not w2.tv_bridge.running  # no tray: the bridge cannot outlive the window


def test_quit_from_the_tray_menu_and_update_restart_really_exit(window, monkeypatch):
    make, qt = window
    monkeypatch.setattr(Window, 'tray_available', lambda self: True)
    monkeypatch.setattr(Window, 'ensure_tray', lambda self: FakeTray())
    w = make()
    w.tv.toggle.setChecked(True)
    quits = []
    monkeypatch.setattr(QApplication.instance(), 'quit', lambda: quits.append(True))
    w.quit_app()
    assert w.closed and not w.tv_bridge.running and quits == [True]
    w2 = make()
    w2.tv.toggle.setChecked(True)
    w2._update_quitting = True
    w2.close()
    assert w2.closed and not w2.tv_bridge.running


def test_real_tray_menu_has_open_status_stop_and_quit(window, monkeypatch):
    make, qt = window
    monkeypatch.setattr(Window, 'tray_available', lambda self: True)
    w = make()
    tray = w.ensure_tray()
    assert tray is w.tray and w.ensure_tray() is tray
    labels = [a.text() for a in w.tray_menu.actions() if a.text()]
    assert labels[0] == 'Открыть KINOSOTA Player' and labels[1].startswith('ТВ-мост: остановлен') and 'Остановить ТВ-мост' in labels and 'Выйти из приложения' in labels
    assert not w.tray_status.isEnabled()
    w.tv.toggle.setChecked(True)
    w.update_tray_status()
    assert w.tray_status.text().startswith('ТВ-мост: запущен') and w.tray_status.text().endswith(': 0')
    w.set_language('en')
    assert w.tray_open.text() == 'Open KINOSOTA Player' and w.tray_quit.text() == 'Quit' and w.tray_stop.text() == 'Stop the TV bridge'
    w.tray_stop.trigger()
    assert not w.tv_bridge.running
    w.tray.hide()


def test_sleep_lock_only_while_a_tv_really_plays(window):
    make, qt = window
    w = make('tok')
    w.sync_tv()
    assert not w.sleep.active  # bridge off
    w.tv.toggle.setChecked(True)
    w.sync_tv()
    assert not w.sleep.active  # bridge on and idle: the PC may still sleep

    class Transfer:
        def close(self): pass

    transfer = Transfer()
    w.tv_bridge._open_stream(transfer)
    w.sync_tv()
    assert w.sleep.active
    w.tv_bridge._close_stream(transfer)
    w.tv_bridge.end_playback()
    w.sync_tv()
    assert not w.sleep.active
    w.tv_bridge.touch_playback()
    w.sync_tv()
    assert w.sleep.active
    w.tv.toggle.setChecked(False)  # stopping the bridge releases the lock at once
    assert not w.sleep.active
    w.tv_bridge.touch_playback()
    w.sync_tv()
    assert not w.sleep.active


def test_stopping_the_bridge_never_drops_the_lock_of_a_desktop_film(window):
    """0.4.10: turning the TV bridge off (toggle or tray) keeps the sleep / screen lock of a film playing on the PC."""
    make, qt = window
    w = make('tok')
    film = {'on': True}
    w.film_keeps_awake = lambda: film['on']
    w.tv.toggle.setChecked(True)
    w.tv_bridge.touch_playback()
    w.sync_tv()
    assert w.sleep.active and w.sleep.display
    w.tv.toggle.setChecked(False)
    assert w.sleep.active and w.sleep.display and w.sleep.history[-1] is True  # never released, not even for 1 s
    w.sync_tv()
    assert w.sleep.active and w.sleep.display
    w.tv.toggle.setChecked(True)
    w.stop_tv_bridge()                                                      # «Остановить ТВ-мост» in the tray
    assert not w.tv_bridge.running and w.sleep.active and w.sleep.display
    film['on'] = False                                                      # paused / stopped film: the PC may sleep
    w.tv.toggle.setChecked(True)
    w.tv.toggle.setChecked(False)
    assert not w.sleep.active


def test_closing_the_window_releases_the_sleep_lock_and_stops_the_bridge(window):
    make, qt = window
    w = make()
    w.tv.toggle.setChecked(True)
    w.tv_bridge.touch_playback()
    w.sync_tv()
    assert w.sleep.active
    w.close()
    assert w.closed and not w.sleep.active and not w.tv_bridge.running


def test_signing_out_cuts_tv_streams_and_flags_the_bridge_unauthenticated(window):
    make, qt = window
    w = make('tok')
    w.tv.toggle.setChecked(True)
    closed = []

    class Transfer:
        def close(self): closed.append(True)

    w.tv_bridge._open_stream(Transfer())
    assert w.tv_bridge.authenticated
    w.api.token = ''
    w.show_error(ApiError(401))
    assert closed == [True] and w.tv_bridge.active_connections == 0 and not w.tv_bridge.authenticated
    config = call(w.tv_bridge, 'GET', '/tv/%s/lite/bridge-config.js' % w.tv_bridge.key)[2].decode('utf-8')
    assert '"authenticated": false' in config
    assert call(w.tv_bridge, 'POST', '/tv/%s/api/v1/playback/start' % w.tv_bridge.key, body={'movie_id': 'x'})[0] == 401


def test_a_busy_port_range_reports_an_error_instead_of_crashing(window, monkeypatch):
    make, qt = window
    w = make()

    def refuse(self):
        raise OSError('busy')

    monkeypatch.setattr(TvBridge, 'start', refuse)
    w.tv.toggle.setChecked(True)
    assert not w.tv.toggle.isChecked() and not w.tv_bridge.running and w.tv.message.text()


def test_preferences_store_only_bridge_keys(tmp_path):
    from PySide6.QtCore import QSettings
    from kinosota_player.preferences import Preferences
    prefs = Preferences(QSettings(str(tmp_path / 'p.ini'), QSettings.Format.IniFormat))
    prefs.set_value('tv_bridge_key', 'abc')
    assert prefs.get_value('tv_bridge_key') == 'abc'
    with pytest.raises(ValueError):
        prefs.set_value('remember_session', 'x')
    with pytest.raises(ValueError):
        prefs.get_value('interface_language')



# ---------------- 0.3.1: short Start Parameter, 6-digit code, TV slots ----------------
def all_texts(widget):
    from PySide6.QtWidgets import QLabel, QLineEdit, QPushButton, QCheckBox
    out = []
    for kind in (QLabel, QLineEdit, QPushButton, QCheckBox):
        for child in widget.findChildren(kind):
            out.append(child.text())
    return out


def test_the_long_url_with_slashes_is_nowhere_in_the_tv_section(window):
    make, qt = window
    w = make('tok')
    w.tv.lan_ip = lambda: '192.168.1.20'
    w.tv.toggle.setChecked(True)
    for language in ('ru', 'en'):
        w.set_language(language)
        for text in all_texts(w.tv):
            assert 'http://' not in text and '/tv/' not in text and 'start.json' not in text and w.tv_bridge.key not in text, text
    assert '/' not in w.tv.start_field.text() and '/' not in w.tv.direct_field.text()
    assert ':' not in w.tv.start_field.text()


def test_the_code_counts_down_and_is_replaced_when_it_expires(window):
    make, qt = window
    w = make('tok')
    now = [1000.0]
    w.tv.clock = lambda: now[0]
    w.api.expires = 125
    w.tv.toggle.setChecked(True)
    assert w.tv.pin_label.text() == '482 917' and w.tv.timer_label.text().endswith('2:05')
    now[0] += 65
    w.tv.tick()
    assert w.tv.timer_label.text().endswith('1:00')
    w.api.pin = '735190'
    now[0] += 61  # spent
    w.tv.tick()
    assert w.tv.pin_label.text() == '735 190' and w.tv.timer_label.text().endswith('2:05')
    assert [c[2]['new_pin'] for c in w.api.calls if c[1] == '/desktop/tv-bridge/session' and c[0] == 'POST'] == [True, True]
    assert w.tv.pin_timer.interval() == 1000


def test_new_code_button_asks_the_server_for_a_fresh_code(window):
    make, qt = window
    w = make('tok')
    w.tv.toggle.setChecked(True)
    w.api.pin = '111222'
    w.tv.new_pin_button.click()
    assert w.tv.pin_label.text() == '111 222'
    assert [c[2]['new_pin'] for c in w.api.calls if c[0] == 'POST' and c[1] == '/desktop/tv-bridge/session'] == [True, True]


def test_no_code_is_requested_without_a_signed_in_player_or_when_the_server_refuses(window):
    from kinosota_player.api import ApiError
    make, qt = window
    w = make('')
    w.tv.toggle.setChecked(True)
    assert not [c for c in w.api.calls if c[1] == '/desktop/tv-bridge/session']
    assert w.tv.message.text() and '—' in w.tv.pin_label.text()
    w2 = make('tok')
    w2.api.fail = ApiError(409, 'TV_DEVICE_LIMIT_REACHED', 'К аккаунту уже привязано 2 телевизора.')
    w2.tv.toggle.setChecked(True)
    assert w2.tv.message.text() == 'К аккаунту уже привязано 2 телевизора.' and not w2.tv.pin
    w3 = make('tok')
    w3.api.fail = OSError('offline')
    w3.tv.toggle.setChecked(True)
    assert 'Новый код' in w3.tv.message.text() and not w3.tv.pin


def test_linked_tvs_are_listed_and_one_can_be_unlinked_in_the_player(window):
    make, qt = window
    w = make('tok')
    w.api.devices = [{'id': 'aaaa-1', 'kind': 'tv_bridge', 'name': 'Samsung Orsay TV'}, {'id': 'bbbb-2', 'kind': 'msx', 'name': 'Media Station X'}]
    w.pages.setCurrentIndex(1)
    w.show_section('tv')
    assert w.tv.devices_title.text() == 'Привязанные ТВ (2 из 2)' and len(w.tv.device_rows) == 2
    assert 'Samsung Orsay TV' in w.tv.device_rows[0][0].text() and 'Старый ТВ через ПК-мост' in w.tv.device_rows[0][0].text()
    w.tv.device_rows[0][1].click()
    assert ('DELETE', '/account/tv-devices/aaaa-1', None) in w.api.calls
    assert w.tv.devices_title.text() == 'Привязанные ТВ (1 из 2)' and len(w.tv.device_rows) == 1 and 'Media Station X' in w.tv.device_rows[0][0].text()
    w.set_language('en')
    assert w.tv.devices_title.text() == 'Linked TVs (1 of 2)' and w.tv.device_rows[0][1].text() == 'Unlink'


def test_linked_tvs_are_not_asked_for_without_a_session_and_cleared_on_sign_out(window):
    make, qt = window
    anonymous = make('')
    anonymous.tv.refresh_devices()
    assert not [c for c in anonymous.api.calls if c[1] == '/account/tv-devices']
    w = make('tok')
    w.api.devices = [{'id': 'aaaa-1', 'kind': 'tv_web', 'name': 'LG webOS TV'}]
    w.tv.toggle.setChecked(True)
    w.tv.refresh_devices()
    assert len(w.tv.device_rows) == 1 and w.tv.pin
    w.api.token = ''
    w.tv.session_changed()
    assert not w.tv.device_rows and not w.tv.pin and w.tv.devices_title.text().startswith('Привязанные ТВ (0')


def test_the_direct_ip_port_block_is_collapsed_by_default_and_translated(window):
    make, qt = window
    w = make('tok')
    w.show()
    w.pages.setCurrentIndex(1)
    w.show_section('tv')
    w.tv.tab_buttons[LEGACY].click()
    qt.processEvents()
    assert not w.tv.direct_frame.isVisible() and w.tv.direct_toggle.text().startswith('▸')
    w.tv.direct_toggle.click()
    qt.processEvents()
    assert w.tv.direct_frame.isVisible() and w.tv.direct_toggle.text().startswith('▾') and 'если код не сработал' in w.tv.direct_toggle.text()
    w.set_language('en')
    assert 'Direct address (if the code did not work)' in w.tv.direct_toggle.text() and w.tv.new_pin_button.text() == 'New code'
    w.tv.toggle.setChecked(True)
    assert w.tv.timer_label.text().startswith('Code valid for')
    w.close()


def test_bridge_registration_calls_the_server_with_the_player_session(rig):
    bridge, _ = rig('tok')
    bridge.api.calls = []
    bridge.api.request = lambda method, path, body=None, extra_headers=None: bridge.api.calls.append((method, path, body)) or {'pin': '123456', 'expires_in': 600}
    bridge.start()
    assert re.fullmatch(r'[A-Za-z0-9_-]{8,64}', bridge.bridge_id) and bridge.bridge_id == bridge.bridge_id  # stable
    bridge.register_session('192.168.0.9', new_pin=True)
    bridge.close_session()
    bridge.list_tv_devices()
    bridge.revoke_tv_device('3f2a-uuid')
    assert bridge.api.calls == [
        ('POST', '/desktop/tv-bridge/session', {'lan_ip': '192.168.0.9', 'port': bridge.port, 'bridge_id': bridge.bridge_id, 'bridge_key': bridge.key, 'tls_mode': False, 'new_pin': True, 'keepalive': False}),
        ('DELETE', '/desktop/tv-bridge/session?bridge_id=' + bridge.bridge_id, None),
        ('GET', '/account/tv-devices', None),
        ('DELETE', '/account/tv-devices/3f2a-uuid', None)]
    again, _ = rig('tok', store=bridge.store)
    assert again.bridge_id == bridge.bridge_id and again.key == bridge.key
    bridge.reset_key()
    assert bridge.bridge_id == again.bridge_id  # a key reset does not change the bridge identity


# ---------------- /msx/* fallback (Start Parameter IP:port) ----------------
def test_msx_fallback_entry_answers_without_a_key_in_the_url(rig):
    bridge, _ = rig()
    bridge.start()
    start = call(bridge, 'GET', '/msx/start.json', host='192.168.0.143:%d' % bridge.port)
    assert start[0] == 200 and start[1]['access-control-allow-origin'] == '*'
    assert json.loads(start[2])['parameter'] == 'content:http://192.168.0.143:%d/tv/%s/content.json' % (bridge.port, bridge.key)
    content = json.loads(call(bridge, 'GET', '/msx/content.json', host='192.168.0.143:%d' % bridge.port)[2])
    assert content['pages'][0]['items'][0]['action'] == '[settings:validate_links:0|link:http://192.168.0.143:%d/tv/%s/lite/]' % (bridge.port, bridge.key)
    assert call(bridge, 'HEAD', '/msx/start.json')[0] == 200 and call(bridge, 'OPTIONS', '/msx/start.json')[0] == 204
    assert call(bridge, 'POST', '/msx/start.json', body={})[0] == 404
    for path in ('/msx/other.json', '/msx/', '/msx', '/msx/start.json/x', '/MSX/start.json'):
        assert call(bridge, 'GET', path)[0] == 404, path


def test_msx_fallback_is_for_the_home_network_only(rig, monkeypatch):
    bridge, _ = rig()
    bridge.start()
    import ipaddress
    original = ipaddress.ip_address
    monkeypatch.setattr(bridge_module.ipaddress, 'ip_address', lambda value: original('8.8.8.8') if value == '127.0.0.1' else original(value))
    assert call(bridge, 'GET', '/msx/start.json')[0] == 404 and call(bridge, 'OPTIONS', '/msx/start.json')[0] == 404


# ---------------- TV slot token through the bridge ----------------
@pytest.mark.parametrize('path', ['playback/start', 'series_playback/start', 'torrents/playback-ticket'])
def test_watching_needs_the_tv_slot_token_and_it_is_handed_to_the_server_as_device_token(rig, path):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True})))
    bridge.start()
    k = bridge.key
    refused = call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), body={'movie_id': 'm1'})
    assert refused[0] == 403 and json.loads(refused[2])['detail']['code'] == 'TV_PAIRING_REQUIRED'
    assert up.requests == []  # not even a request to the server
    for bad in ('short', 'has space and symbols !!!!!!!!!', 'x' * 3000):
        assert call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers={'X-TV-Token': bad}, body={})[0] == 403
    assert up.requests == []
    ok = call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, path), headers=TV, body={'movie_id': 'm1'})
    assert ok[0] == 200
    sent = up.requests[-1]
    assert sent.headers['x-tv-device-token'] == TV_TOKEN and sent.headers['authorization'] == 'Bearer tok'
    assert 'x-tv-token' not in sent.headers


def test_the_tv_token_is_never_echoed_back_to_the_tv_and_not_needed_for_browsing(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True, 'tv_token': 'LEAK-NOT-FILTERED'})))
    bridge.start()
    k = bridge.key
    assert call(bridge, 'GET', '/tv/%s/api/v1/movies/home' % k)[0] == 200
    assert 'x-tv-device-token' not in up.requests[-1].headers
    sent = call(bridge, 'GET', '/tv/%s/api/v1/movies/home' % k, headers=TV)
    assert 'x-tv-device-token' in up.requests[-1].headers and TV_TOKEN not in sent[2].decode('utf-8')


def test_local_pair_is_post_only_needs_the_player_session_and_sends_a_clean_body(rig):
    bridge, up = rig('')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True, 'tv_token': TV_TOKEN, 'device': {'id': 'x'}})))
    bridge.start()
    k = bridge.key
    url = '/tv/%s/api/v1/desktop/tv-bridge/local-pair' % k
    assert call(bridge, 'POST', url, body={'device_id': 'orsay-device-0001', 'pin': '123456'})[0] == 401 and up.requests == []
    bridge.api.token = 'tok'
    bridge.set_pin('123456')
    assert call(bridge, 'GET', url)[0] == 404 and call(bridge, 'PUT', url, body={})[0] == 404
    reply = call(bridge, 'POST', url, body={'pin': '123456', 'device_id': 'orsay-device-0001', 'device_name': 'Samsung Orsay TV', 'evil': 'x', 'bridge_id': 'forged-bridge-id'})
    assert reply[0] == 200 and json.loads(reply[2])['tv_token'] == TV_TOKEN
    sent = up.requests[-1]
    assert str(sent.url) == 'https://watch.scenrix.com/api/v1/desktop/tv-bridge/local-pair' and sent.headers['authorization'] == 'Bearer tok'
    assert json.loads(sent.content) == {'device_id': 'orsay-device-0001', 'device_name': 'Samsung Orsay TV', 'bridge_id': bridge.bridge_id}
    assert bridge.pin_consumed and call(bridge, 'POST', url, body={'pin': '123456', 'device_id': 'orsay-device-0002'})[0] == 403  # the code is single-use
    for forbidden in ('desktop/tv-bridge/session', 'desktop/pairing/start', 'desktop/tv-bridge', 'desktop/playback/start'):
        assert call(bridge, 'POST', '/tv/%s/api/v1/%s' % (k, forbidden), body={})[0] == 404, forbidden


def test_server_limit_answers_reach_the_tv_unchanged(rig):
    bridge, up = rig('tok')
    detail = {'code': 'TV_DEVICE_LIMIT_REACHED', 'limit': 2, 'active_count': 2, 'message': 'limit'}
    up.routes.append((lambda r: True, httpx.Response(409, json={'detail': detail})))
    bridge.start()
    bridge.set_pin('246810')
    reply = call(bridge, 'POST', '/tv/%s/api/v1/desktop/tv-bridge/local-pair' % bridge.key, body={'pin': '246810', 'device_id': 'orsay-device-0003'})
    assert reply[0] == 409 and json.loads(reply[2])['detail'] == detail
    up.routes.insert(0, (lambda r: True, httpx.Response(409, json={'detail': {'code': 'CONCURRENT_STREAM_LIMIT', 'message': 'm'}})))
    reply = call(bridge, 'POST', '/tv/%s/api/v1/playback/start' % bridge.key, headers=TV, body={'movie_id': 'm'})
    assert reply[0] == 409 and json.loads(reply[2])['detail']['code'] == 'CONCURRENT_STREAM_LIMIT'


# ---------------- tv-lite: TV slot token ----------------
def run_fixture(*args):
    fixture = Path(__file__).parent / 'fixtures' / 'tv_lite_runtime.js'
    result = subprocess.run([shutil.which('node'), str(fixture), str(ASSETS / 'tv-lite.js'), *args], capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_tv_lite_takes_the_token_from_the_url_fragment_stores_it_and_sends_it_to_the_bridge():
    report = run_fixture('1', 'bridge', '#tv_token=' + TV_TOKEN)
    assert report['bootError'] == '' and report['requests']
    assert all(r['tvToken'] == TV_TOKEN and r['auth'] is None for r in report['requests'])
    assert report['tvTokenStored'] == TV_TOKEN and report['hashCleared'] is True
    assert report['pairOverlay'] is False  # a TV that came with a token is never asked again


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_tv_lite_ignores_a_malformed_fragment_and_reuses_the_stored_token():
    bad = run_fixture('1', 'bridge', '#tv_token=short')
    assert bad['tvTokenStored'] == '' and bad['pairOverlay'] is True and bad['hashCleared'] is True
    stored = run_fixture('1', 'bridge', '', 'stored')
    assert all(r['tvToken'] == TV_TOKEN for r in stored['requests']) and stored['pairOverlay'] is False


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_tv_lite_asks_to_bind_a_tv_that_opened_the_bridge_by_ip_and_port():
    report = run_fixture('1', 'bridge', '', 'none', 'pair')
    assert report['pairOverlay'] is True  # the code screen is shown by itself
    assert report['sentBeforeCode'] == 0 and report['localPair']['pin'] == '482917'  # OK alone binds nothing
    assert {k: report['localPair'][k] for k in ('url', 'method', 'auth', 'tvToken')} == {'url': '/tv/KEY/api/v1/desktop/tv-bridge/local-pair', 'method': 'POST', 'auth': None, 'tvToken': None}
    assert re.fullmatch(r'[A-Za-z0-9_.:-]{8,128}', report['localPair']['deviceId']) and report['localPair']['deviceName'] == 'Samsung Orsay TV'
    assert report['tvTokenStored'] == TV_TOKEN and report['pairOverlayAfter'] is False
    assert report['deviceIdStored'] == report['localPair']['deviceId']
    # Not signed in to the player: nothing to bind to, the page says so instead of opening a pairing screen.
    anonymous = run_fixture('0', 'bridge', '', 'none')
    assert anonymous['pairOverlay'] is False


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
@pytest.mark.parametrize('scenario', ['pad', 'padstd'])
def test_tv_lite_takes_the_code_from_the_on_screen_keypad_with_arrows_and_ok(scenario):
    """A remote without digits (or Orsay KEY_4 / KEY_8, which collide with Backspace / Enter) still gets the code in."""
    report = run_fixture('1', 'bridge', '', 'none', scenario)
    assert report['bootError'] == '' and report['pairOverlay'] is True and report['padShown'] is True
    assert report['padSentBeforeOk'] == 0  # arrows alone never send anything
    assert report['localPair']['pin'] == '482917' and report['localPair']['url'] == '/tv/KEY/api/v1/desktop/tv-bridge/local-pair'
    assert report['tvTokenStored'] == TV_TOKEN and report['pairOverlayAfter'] is False


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
@pytest.mark.parametrize('code,status,needle', [
    ('TV_DEVICE_LIMIT_REACHED', 409, '2 телевизора'), ('TV_DEVICE_REVOKED', 401, 'отвязан'),
    ('TV_PAIRING_REQUIRED', 403, 'не привязан'), ('CONCURRENT_STREAM_LIMIT', 409, 'одновременных')])
def test_tv_lite_explains_slot_and_stream_limit_errors_in_russian(code, status, needle):
    report = run_fixture('1', 'bridge', '#tv_token=' + TV_TOKEN, 'none', 'fail:%s:%d' % (code, status))
    assert needle in report['failText'], report['failText']
    if code == 'TV_DEVICE_REVOKED':
        assert report['tvTokenStored'] == ''  # a revoked TV forgets its token and asks to be linked again


def test_local_pair_without_the_right_code_is_refused_locally_and_throttled(rig):
    """The IP:port entry must never bind a TV to the PC owner's account by a single OK on an unknown TV."""
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True, 'tv_token': TV_TOKEN})))
    bridge.start()
    url = '/tv/%s/api/v1/desktop/tv-bridge/local-pair' % bridge.key
    body = {'device_id': 'orsay-device-0001'}
    for pin in (None, 'abc', '12345', 123456, '000000'):
        reply = call(bridge, 'POST', url, body=dict(body, **({} if pin is None else {'pin': pin})))
        assert reply[0] == 403 and json.loads(reply[2])['detail']['code'] == 'TV_PIN_INVALID', pin
    assert up.requests == []  # nothing reached the server
    bridge.set_pin('482917')
    assert call(bridge, 'POST', url, body=dict(body, pin='482917'))[0] == 429  # guessing is throttled before the code is compared
    assert up.requests == [] and not bridge.pin_consumed
    bridge._pin_fails = []
    ok = call(bridge, 'POST', url, body=dict(body, pin='482917'))
    assert ok[0] == 200 and bridge.pin_consumed and len(up.requests) == 1
    assert b'482917' not in up.requests[0].content  # the code never leaves the PC


def test_a_used_code_is_replaced_in_the_player_window(window):
    make, qt = window
    w = make('tok')
    w.tv.toggle.setChecked(True)
    assert w.tv.pin == '482917' and w.tv_bridge._pin == '482917'
    w.api.pin = '555111'
    assert w.tv_bridge.check_local_pin('192.168.0.50', '482917') == 'ok'
    w.tv.tick()
    assert w.tv.pin == '555111' and w.tv_bridge._pin == '555111' and not w.tv_bridge.pin_consumed
    w.tv.toggle.setChecked(False)
    assert w.tv_bridge._pin == ''


# ---------------- two-phase pairing: health, confirm-claim, resume, session status ----------------
TICKET = 'T' * 32


def test_health_answers_for_the_lan_probe_of_the_launcher_and_needs_the_key(rig):
    bridge, up = rig('tok')
    bridge.start()
    status, headers, body = call(bridge, 'GET', '/tv/%s/health' % bridge.key)
    assert status == 200 and json.loads(body)['ok'] is True and headers['access-control-allow-origin'] == '*'
    assert headers['access-control-allow-private-network'] == 'true'
    assert call(bridge, 'HEAD', '/tv/%s/health' % bridge.key)[0] == 200
    assert call(bridge, 'GET', '/tv/WRONGKEY0000/health')[0] == 404 and call(bridge, 'POST', '/tv/%s/health' % bridge.key, body={})[0] == 404
    assert up.requests == []  # a probe never reaches the server


def test_confirm_claim_needs_the_player_session_sends_a_clean_body_and_keeps_the_token_for_resume(rig):
    bridge, up = rig('')
    up.routes.append((lambda r: True, httpx.Response(200, json={'ok': True, 'tv_token': TV_TOKEN, 'device': {'id': 'x'}})))
    bridge.start()
    url = '/tv/%s/api/v1/desktop/tv-bridge/confirm-claim' % bridge.key
    good = {'pair_ticket': TICKET, 'device_id': 'orsay-device-0001'}
    assert call(bridge, 'POST', url, body=good)[0] == 401 and up.requests == []  # signed out on the PC
    bridge.api.token = 'tok'
    assert call(bridge, 'GET', url)[0] == 404
    for bad in ({'pair_ticket': 'short', 'device_id': 'orsay-device-0001'}, {'pair_ticket': TICKET, 'device_id': 'bad id!'}, {'pair_ticket': 5}, [1]):
        assert call(bridge, 'POST', url, body=bad)[0] == 422, bad
    assert up.requests == []
    reply = call(bridge, 'POST', url, body=dict(good, evil='x', pin='123456'))
    assert reply[0] == 200 and json.loads(reply[2])['tv_token'] == TV_TOKEN
    sent = up.requests[-1]
    assert str(sent.url) == 'https://watch.scenrix.com/api/v1/desktop/tv-bridge/confirm-claim' and sent.headers['authorization'] == 'Bearer tok'
    assert json.loads(sent.content) == good  # nothing but the ticket and the device id leaves the PC
    resume = '/tv/%s/api/v1/desktop/tv-bridge/resume' % bridge.key
    assert call(bridge, 'POST', resume, body={'device_id': 'orsay-device-0002'})[0] == 404
    ok = call(bridge, 'POST', resume, body={'device_id': 'orsay-device-0001'})
    assert ok[0] == 200 and json.loads(ok[2]) == {'tv_token': TV_TOKEN}
    assert call(bridge, 'POST', resume, body={'device_id': 'orsay-device-0001'})[0] == 404  # once


def test_a_refused_confirmation_is_not_remembered_and_resume_stays_closed(rig):
    bridge, up = rig('tok')
    up.routes.append((lambda r: True, httpx.Response(409, json={'detail': {'code': 'TV_DEVICE_LIMIT_REACHED', 'message': 'm'}})))
    bridge.start()
    reply = call(bridge, 'POST', '/tv/%s/api/v1/desktop/tv-bridge/confirm-claim' % bridge.key, body={'pair_ticket': TICKET, 'device_id': 'orsay-device-0001'})
    assert reply[0] == 409 and json.loads(reply[2])['detail']['code'] == 'TV_DEVICE_LIMIT_REACHED'
    assert call(bridge, 'POST', '/tv/%s/api/v1/desktop/tv-bridge/resume' % bridge.key, body={'device_id': 'orsay-device-0001'})[0] == 404


def test_confirmed_token_expires_and_the_memory_is_bounded(rig):
    now = [100.0]
    bridge, _ = rig('tok')
    bridge.clock = lambda: now[0]
    bridge.remember_confirmed('orsay-device-0001', TV_TOKEN)
    now[0] += bridge_module.CONFIRMED_TTL + 1
    assert bridge.take_confirmed('orsay-device-0001') == ''
    for i in range(20):
        bridge.remember_confirmed('orsay-device-%04d' % i, TV_TOKEN)
    assert len(bridge._confirmed) <= 8


def test_session_calls_carry_keepalive_and_status_asks_for_this_bridge(rig):
    bridge, _ = rig('tok')
    calls = []

    class Api:
        token = 'tok'
        origin = 'https://watch.scenrix.com'

        def request(self, method, path, body=None):
            calls.append((method, path, body))
            return {}

    bridge.api = Api()
    bridge.register_session('192.168.0.143', keepalive=True)
    bridge.session_status()
    assert calls[0][0:2] == ('POST', '/desktop/tv-bridge/session') and calls[0][2]['keepalive'] is True and calls[0][2]['new_pin'] is False
    assert calls[1] == ('GET', '/desktop/tv-bridge/session/status?bridge_id=' + bridge.bridge_id, None)


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_tv_lite_resumes_a_confirmed_token_by_the_launcher_device_id():
    ok = run_fixture('1', 'bridge', '', 'none', 'resume-ok', '?d=tv-launcher-device-01')
    assert ok['bootError'] == '' and ok['resumeSent'] == {'device_id': 'tv-launcher-device-01'}
    assert ok['tvTokenStored'] == TV_TOKEN and ok['pairOverlay'] is False  # no second code
    assert ok['deviceIdStored'] == 'tv-launcher-device-01'  # one TV, one id
    no = run_fixture('1', 'bridge', '', 'none', 'resume-no', '?d=tv-launcher-device-01')
    assert no['tvTokenStored'] == '' and no['pairOverlay'] is True  # nothing confirmed: the code screen
    direct = run_fixture('1', 'bridge', '', 'none', 'resume-ok', '')
    assert direct['resumeSent'] is None and direct['pairOverlay'] is True  # IP:port entry never asks the bridge for a token
    junk = run_fixture('1', 'bridge', '', 'none', 'resume-ok', '?d=bad id!')
    assert junk['resumeSent'] is None and junk['pairOverlay'] is True


def test_a_tv_slot_error_never_opens_the_subscription_dialog():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    start = source.index('function abortStreamError(')
    body = source[start:source.index('function beginBackgroundAds(', start)]
    slot = body.index("slotCode === 'TV_PAIRING_REQUIRED'")
    assert slot < body.index('openProModal()') and slot < body.index('isProError')
    assert 'showPairOverlay()' in body[slot:body.index('openProModal()')]


# ---------------- first-run guidance, heartbeat, status poll, unlink without resurrection ----------------
def _signed_in_bridge_on(window, token='tok'):
    make, qt = window
    w = make(token)
    w.tv.firewall_check = lambda **kw: firewall_module.FirewallStatus(state='prompt', title='t', detail='d')
    w.tv.toggle.setChecked(True)
    return w


def test_bridge_heartbeat_runs_every_four_minutes_while_on_and_reaches_the_server(window):
    w = _signed_in_bridge_on(window)
    assert w.tv.keepalive_timer.isActive() and w.tv.keepalive_timer.interval() == 240000
    assert w.tv.status_timer.isActive() and w.tv.status_timer.interval() == 5000
    w.api.calls.clear()
    w.tv.keepalive_timer.timeout.emit()
    assert w.api.calls[-1][0:2] == ('POST', '/desktop/tv-bridge/session') and w.api.calls[-1][2]['keepalive'] is True and w.api.calls[-1][2]['new_pin'] is False
    w.tv.toggle.setChecked(False)
    assert not w.tv.keepalive_timer.isActive() and not w.tv.status_timer.isActive()


def test_a_code_burnt_on_the_server_is_replaced_on_the_screen_at_once(window):
    w = _signed_in_bridge_on(window)
    assert w.tv.pin == '482917'
    w.api.pin = '555111'
    w.api.status = {'pin_active': False, 'pin_expires_in': 0, 'bridge_registered': True, 'limit': 2}
    w.api.calls.clear()
    w.tv.poll_status()
    assert w.tv.pin == '555111' and w.tv_bridge._pin == '555111'  # no dead code lingers for 10 minutes
    assert [c for c in w.api.calls if c[1] == '/desktop/tv-bridge/session'][-1][2]['new_pin'] is True
    w.api.status = {'pin_active': True, 'pin_expires_in': 300, 'bridge_registered': False, 'limit': 2}
    w.api.calls.clear()
    w.tv.poll_status()  # the server forgot the bridge (heartbeat gap): it registers again
    assert [c for c in w.api.calls if c[1] == '/desktop/tv-bridge/session'][-1][2]['keepalive'] is True


def test_a_new_bound_tv_seen_by_the_status_poll_refreshes_the_list(window):
    w = _signed_in_bridge_on(window)
    assert w.tv.devices == []
    w.api.devices = [{'id': 'abc-1', 'name': 'Samsung Orsay TV', 'kind': 'tv_bridge'}]
    w.tv.poll_status()
    assert [d['id'] for d in w.tv.devices] == ['abc-1']
    assert 'Привязанные ТВ (1 из 2)' in w.tv.devices_title.text()


def test_unlink_shows_progress_and_a_stale_listing_never_brings_the_tv_back(window):
    w = _signed_in_bridge_on(window)
    tv = w.tv
    tv.devices = [{'id': 'abc-1', 'name': 'Samsung Orsay TV', 'kind': 'tv_bridge'}]
    w.api.devices = list(tv.devices)
    tv.render_devices()
    queue = []
    tv.run = lambda fn, done=None, fail=None: queue.append((fn, done, fail))
    tv.refresh_devices()  # a listing is on its way (it still contains the TV)
    stale_fn, stale_done, _ = queue.pop()
    stale_answer = stale_fn()
    tv.unlink('abc-1')
    assert tv.device_rows[0][1].isEnabled() is False and 'Отвязываем' in tv.device_rows[0][1].text()
    assert 'Отвязываем' in tv.devices_message.text()
    tv.unlink('abc-1')  # a second click while it runs does nothing
    assert len(queue) == 1
    fn, done, _ = queue.pop()
    done(fn())
    assert tv.devices == [] and tv.devices_message.text() == 'Телевизор отвязан.'
    stale_done(stale_answer)  # the old answer arrives late
    assert tv.devices == [] and tv.device_rows == []
    # a failed unlink explains itself next to the list and re-enables the button
    tv.devices = [{'id': 'abc-2', 'name': 'TV', 'kind': 'tv_bridge'}]
    tv.render_devices()
    tv.unlink('abc-2')
    fn, done, fail = queue.pop()
    fail(RuntimeError('Нет связи'))
    assert tv.devices_message.text() == 'Нет связи' and tv.device_rows[0][1].isEnabled()


def test_first_run_guidance_follows_the_state_and_the_last_contact(window):
    make, qt = window
    w = make('tok')
    tv = w.tv
    tv.firewall_check = lambda **kw: firewall_module.FirewallStatus(state='ready', title='UFW пропускает порт', detail='d')
    assert tv.next_step.text().startswith('Шаг 1. Включите «ТВ-мост»')
    assert tv.fw_info.state == 'stopped' and tv.fw_fix_button.text() == 'Включить ТВ-мост'
    tv.toggle.setChecked(True)
    assert tv.fw_info.state == 'ready' and tv.fw_state.text() == 'Готово'
    assert tv.next_step.text().startswith('Шаг 2. На телевизоре: Media Station X')
    rows = [text.text() for _icon, _name, text in tv.fw_rows]
    assert rows[0].startswith('Порт %d слушается' % w.tv_bridge.port) and rows[1] == 'UFW пропускает порт'
    assert rows[2].startswith('Готов к подключению телевизора')
    assert [name.text() for _icon, name, _text in tv.fw_rows] == ['Мост и JSON', 'Файрвол ОС', 'Связь с ТВ']
    w.tv_bridge._last_contact = (time.time(), '192.168.0.104')  # a TV reached the bridge
    tv.render_contact()
    assert tv.fw_rows[2][2].text().startswith('Последнее подключение:') and '192.168.0.104' in tv.fw_rows[2][2].text()
    tv.devices = [{'id': 'abc-1', 'name': 'Samsung Orsay TV', 'kind': 'tv_bridge'}]
    tv.render_devices()
    assert tv.next_step.text().startswith('Готово: ТВ привязан') and 'код не нужен' in tv.next_step.text()
    tv._render_firewall(firewall_module.FirewallStatus(state='blocked', title='b', detail='d'))
    assert tv.next_step.text().startswith('Шаг 2. Устраните проблему')


def test_the_check_button_runs_a_fresh_full_check(window):
    w = _signed_in_bridge_on(window)
    seen = []
    w.tv.firewall_check = lambda **kw: seen.append(kw) or firewall_module.FirewallStatus(state='prompt', title='t', detail='d')
    w.tv.fw_check_button.click()
    assert len(seen) == 1 and 'deep' not in seen[0]  # with the .deb the rules are read without any password
    w.tv.refresh_firewall()  # cached: no second check without a reason
    assert len(seen) == 1
    w.tv.fw_check_button.click()
    assert len(seen) == 2 and w.tv.fw_check_button.isEnabled()


def test_the_bridge_choice_is_remembered_and_comes_back_after_sign_in(window):
    w = _signed_in_bridge_on(window)
    assert w.tv_bridge.enabled_preference() is True
    w.tv.toggle.setChecked(False)
    assert w.tv_bridge.enabled_preference() is False
    w.tv.toggle.setChecked(True)
    w.tv_bridge.stop()  # e.g. the app was restarted: the bridge is down but the choice stays «on»
    w.tv._autostarted = False
    assert w.tv.autostart_if_enabled() is True and w.tv_bridge.running
    assert w.tv.autostart_if_enabled() is False  # once per session
    w.stop_tv_bridge()  # «Остановить» in the tray is the viewer's choice too
    assert not w.tv_bridge.running and w.tv_bridge.enabled_preference() is False
    w.tv._autostarted = False
    assert w.tv.autostart_if_enabled() is False and not w.tv_bridge.running
    assert w.tv.fw_info.state == 'stopped'


def test_no_tray_warning_appears_only_without_a_tray(window):
    w = _signed_in_bridge_on(window)
    w.tv.tray_available = lambda: True
    w.tv.refresh()
    assert w.tv.fw_warning.isHidden()
    w.tv.tray_available = lambda: False
    w.tv.refresh()
    assert not w.tv.fw_warning.isHidden() and 'нет трея' in w.tv.fw_warning.text()
    w.tv._render_firewall(firewall_module.FirewallStatus(state='ready', title='ok', detail='', vpn=('tun0',)))
    assert 'VPN (tun0)' in w.tv.fw_warning.text() and 'нет трея' in w.tv.fw_warning.text()


def _share(image, test):
    hits = total = 0
    for x in range(0, image.width(), 2):
        for y in range(0, image.height(), 2):
            c = image.pixelColor(x, y)
            total += 1
            hits += 1 if test(c) else 0
    return hits / max(total, 1)


def test_tv_cards_render_with_readable_contrast_and_a_yellow_primary_button(window):
    """Pixel check: the scoped QSS of the TV page must not wash out #primary or the card text (0.3.7 regression)."""
    make, qt = window
    w = make('tok')
    w.pages.setCurrentWidget(w.tv)
    w.resize(1280, 860)
    w.show()
    w.tv.tab_buttons[LEGACY].click()
    qt.processEvents()
    tv = w.tv
    assert tv.fw_fix_button.isVisibleTo(tv) and tv.fw_fix_button.objectName() == 'primary'
    button = tv.fw_fix_button.grab().toImage()
    yellow = _share(button, lambda c: c.red() > 200 and c.green() > 130 and c.blue() < 110)
    assert yellow > 0.5, yellow
    title = tv.fw_heading
    assert title.objectName() == 'tvCardTitle' and title.font().pixelSize() >= 15
    bright = _share(title.grab().toImage(), lambda c: min(c.red(), c.green(), c.blue()) >= 215)
    assert bright > 0.02, bright
    for label in (tv.legacy_steps[0], tv.bridge_hint):
        assert label.objectName() == 'tvMuted' and label.font().pixelSize() >= 13
        assert _share(label.grab().toImage(), lambda c: min(c.red(), c.green(), c.blue()) >= 170) > 0.01
    assert tv.fw_check_button.objectName() == 'tvBtn' and tv.copy_button.objectName() == 'tvBtn'
    assert _share(tv.fw_check_button.grab().toImage(), lambda c: min(c.red(), c.green(), c.blue()) >= 200) > 0.01
    assert tv.status.objectName() == 'tvBadge' and tv.fw_state.objectName() == 'tvBadge'
    w._quitting = True
    w.close()


def _zone_share(image, x0, x1, y0, y1, pred):
    hits = total = 0
    for x in range(max(0, x0), min(image.width(), x1)):
        for y in range(max(0, y0), min(image.height(), y1)):
            total += 1
            if pred(image.pixelColor(x, y)):
                hits += 1
    return hits / max(total, 1)


def test_bridge_switch_paints_a_distinct_sliding_thumb_on_and_off(window):
    """Pixel check: BridgeSwitch paints a track + distinct circular thumb on both states (never a solid yellow oval)."""
    make, qt = window
    w = make('tok')
    w.pages.setCurrentWidget(w.tv)
    w.resize(1280, 860)
    w.show()
    w.tv.tab_buttons[LEGACY].click()
    qt.processEvents()
    sw = w.tv.toggle
    off_img = sw.grab().toImage()
    h = off_img.height()
    # OFF: left side of track holds the light circular thumb; right side shows the dark slate track.
    assert _zone_share(off_img, 4, 22, h // 2 - 9, h // 2 + 9, lambda c: min(c.red(), c.green(), c.blue()) >= 180) > 0.35
    assert _zone_share(off_img, 26, 46, h // 2 - 7, h // 2 + 7, lambda c: c.red() < 60 and c.green() < 70 and c.blue() < 80) > 0.70

    sw.setChecked(True)
    qt.processEvents()
    on_img = sw.grab().toImage()
    # ON: left half of track is amber-gold; right half holds the bright white circular thumb (never flat yellow).
    assert _zone_share(on_img, 4, 22, h // 2 - 8, h // 2 + 8, lambda c: c.red() > 200 and c.green() > 130 and c.blue() < 120) > 0.50
    assert _zone_share(on_img, 26, 44, h // 2 - 8, h // 2 + 8, lambda c: min(c.red(), c.green(), c.blue()) >= 225) > 0.35
    w._quitting = True
    w.close()


def test_modern_tab_uses_premium_cards_and_keeps_linked_tvs_visible_without_empty_gap(window):
    make, qt = window
    w = make('tok')
    w.pages.setCurrentWidget(w.tv)
    w.resize(1280, 860)
    w.show()
    w.tv.tab_buttons[MODERN].click()
    qt.processEvents()
    assert w.tv.tab_buttons[MODERN].objectName() == 'tvTab'
    assert w.tv.heading.objectName() == 'tvHeroTitle'
    assert w.tv.modern_copy.objectName() == 'tvBtn' and w.tv.modern_field.text() == 'www.kinosota.devs.surf'
    # Legacy page must not inflate Modern stack height, stretch its pill badge, or push Linked TVs off-screen.
    assert w.tv.modern_badge.height() <= 34
    assert w.tv.stack.height() < 460
    assert w.tv.devices_card.y() + w.tv.devices_card.height() <= 820
    modern_h = w.tv.stack.height()
    w.tv.tab_buttons[LEGACY].click()
    qt.processEvents()
    assert w.tv.stack.height() > modern_h
    w._quitting = True
    w.close()


def test_lan_ip_prefers_the_home_adapter_over_a_vpn():
    items = [('lo', '127.0.0.1'), ('wlp2s0', '192.168.0.143'), ('tun0', '10.8.0.2'), ('docker0', '172.17.0.1')]
    assert bridge_module._prefer_home_interface('10.8.0.2', items) == '192.168.0.143'
    assert bridge_module._prefer_home_interface('192.168.0.143', items) == '192.168.0.143'
    assert bridge_module._prefer_home_interface('10.8.0.2', [('tun0', '10.8.0.2')]) == '10.8.0.2'
    assert [bridge_module.interface_kind(n) for n in ('wlp2s0', 'tun0', 'wg0', 'docker0', 'lo', 'utun3')] == [
        'physical', 'vpn', 'vpn', 'virtual', 'loopback', 'vpn']
    assert bridge_module.is_home_address('192.168.0.143') and not bridge_module.is_home_address('8.8.8.8')
    assert not bridge_module.is_home_address('169.254.1.1')


def test_next_stage_is_warmed_while_the_current_one_plays():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    assert 'function warmMedia(' in source and 'function cancelWarmups(' in source
    # the pre-roll is read while the intro runs, and the intro waits (briefly) for that warm-up before it hands over
    prepare = source[source.index('function beginBackgroundAds('):source.index('function startAdStage(')]
    assert "warmMedia(ad.media_url, AD_WARM_BYTES, loadId, 'ad'" in prepare
    handoff = source[source.index('function evaluateIntroHandoff('):source.index('function onIntroClipEnded(')]
    assert handoff.index('adWarmDone') < handoff.index('player.handoffStarted = true')
    # the film is read while the pre-roll plays
    stage = source[source.index('function startAdStage('):source.index('function proceedAfterIntro(')]
    assert "warmMedia(player.stream.url, FILM_WARM_BYTES, loadId, 'film'" in stage
    # a repeated film probe never aborts the pre-roll warm-up; closing the player does
    probe = source[source.index('function probeStreamFirstBytes('):source.index('function holdNotice(')]
    assert 'cancelFilmProbe(true)' in probe and 'if (!keepWarm) cancelWarmups()' in source
    assert 'AD_WARM_BYTES = 3 * 1024 * 1024' in source and 'AD_WARM_WAIT_MS = 3000' in source


def test_player_controls_fade_together_and_the_timeline_can_be_scrubbed():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    css = (ASSETS / 'tv-lite.css').read_text(encoding='utf-8')
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    bar = source[source.index('function showBar() {'):source.index('/* Fine scrubbing')]
    # the Back button hides with the bar, also during intro and pre-roll, never while paused / scrubbing / failed
    assert "addClass(back, 'is-faded')" in bar and "removeClass(back, 'is-faded')" in bar
    assert "player.phase === 'intro' || player.phase === 'ad'" in bar and 'player.scrubbing' in bar
    assert '.lite-player-back.is-faded' in css and 'visibility: hidden' in css[css.index('.lite-player-back.is-faded'):]
    # D-pad: Up arms the timeline, Left/Right move the cursor, OK commits, Back cancels
    keys = source[source.index('function onPlayerKey('):source.index('/* ── Auth / Device Pairing')]
    assert "if (action === 'up') { scrubBegin(); return true; }" in keys
    assert 'scrubMove(-1)' in keys and 'scrubMove(1)' in keys and 'scrubCommit()' in keys
    assert keys.index('player.scrubbing') < keys.index("if (action === 'select') {\n            if (!player.ready && player.needsAuth)")
    # a click on the timeline still jumps to the clicked place; the target is tall enough to hit
    assert "t.id === 'lite-progress'" in source and 'lite-progress-cursor' in html
    assert 'padding: 12px 0' in css and 'is-hidden' in html[html.index('lite-progress-cursor'):html.index('lite-progress-cursor') + 80]
    assert 'SCRUB_STEPS = [10, 30, 60, 180, 300]' in source


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_series_card_picks_season_and_episode_and_plays_the_chosen_one(tmp_path):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    block = source[source.index('var EP_WINDOW = 7;'):source.index('function renderEpisodePickers()')]
    script = tmp_path / 'series.js'
    script.write_text('''"use strict";
var det = { card: { play: { kind: 'tv', id: '1' } }, episodes: [], epStart: -1 };
var renders = [];
function renderWatchCard(id) { renders.push(id); }
function resumeActivePrep() {}  // 0.4.1: background poll of an already active preparation (not under test here)
function lastWatchedEpisode() { return null; }  // 0.4.0: no watch history in this run
''' + block + '''
var out = {};
// torrent view: 2 seasons, season 1 has 9 episodes; unplayable and malformed rows are dropped
var list = [];
for (var e = 1; e <= 9; e++) list.push({ season: 1, episode: e });
list.push({ season: 2, episode: 1 }, { season: 2, episode: 2 }, { season: 'x', episode: 1 }, null, { season: 3, episode: 1, is_playable: false });
setEpisodes(normalizeEpisodes(list));
out.count = det.episodes.length;
out.first = episodeLabel(det.card.play.pick);
out.seasons = seasonNumbers();
selectEpisode(1, 4);
out.pick = det.card.play.pick.episode + '/' + renders[renders.length - 1];
out.next = nextEpisodeOf(det.card).episode;
selectEpisode(1, 9);
out.crossSeason = nextEpisodeOf(det.card).season + 'x' + nextEpisodeOf(det.card).episode;
pageEpisodes(1);
out.page = det.epStart;
pageEpisodes(-1);
out.pageBack = det.epStart;
selectSeason(2);
out.season2 = det.card.play.pick.season + 'x' + det.card.play.pick.episode;
selectEpisode(2, 2);
out.end = nextEpisodeOf(det.card);
// a previously chosen episode survives a reload of the same card
det.card.play.pick = { season: 1, episode: 5 };
setEpisodes(normalizeEpisodes(list));
out.kept = det.card.play.pick.episode;
// Telegram series detail: ids come along
var tg = episodesFromSeriesDetail({ seasons: [{ season_number: 1, episodes: [{ id: 'a', episode_number: 1, file_size: 5368709120 }, { id: 'b', episode_number: 2, is_playable: false }] }] });
out.tg = tg.length + ':' + tg[0].id;
out.tgSize = tg[0].size;
out.notSeries = isSeriesCard({ play: { kind: 'movie' } });
console.log(JSON.stringify(out));
''', encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout.strip().splitlines()[-1])
    assert out['count'] == 11 and out['first'] == 'S1 \u00b7 \u0421\u0435\u0440\u0438\u044f 1' and out['seasons'] == [1, 2]
    assert out['pick'] == '4/e:1:4' and out['next'] == 5
    assert out['crossSeason'] == '2x1' and out['season2'] == '2x1'
    assert out['end'] is None and out['page'] == 7 and out['pageBack'] == 0 and out['kept'] == 5
    assert out['tg'] == '1:a' and out['notSeries'] is False
    assert out['tgSize'] == 5368709120  # the catalogue card names the real file size of the chosen episode


def test_series_pick_is_what_the_stream_is_resolved_from():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    resolve = source[source.index('function resolveStream('):source.index('function endSession(')]
    assert 'play.pick' in resolve and 'view.episodes[pi].season === play.pick.season' in resolve
    assert 'play.pick.id' in resolve and 'episodesFromSeriesDetail(detail)' in resolve
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    assert 'lite-season-pills' in html and 'lite-episode-pills' in html
    ended = source[source.index('function onPlaybackEnded('):source.index('function introEnabledForCard(')]
    assert 'nextEpisodeOf(player.card)' in ended and 'det.card.play.pick = upcoming' in ended


def test_catalogue_card_shows_the_real_file_without_a_quality_or_language_choice():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    card = source[source.index('function renderWatchCard('):source.index('function applyDetailsFocus(')]
    assert "createTextNode('\u2713 \u0418\u0441\u0442\u043e\u0447\u043d\u0438\u043a'" not in card  # (the literal is written with real letters below)
    assert "'✓ Источник: каталог KINOSOTA'" in card and 'formatSize(fileBytes)' in card
    assert "torrent && det.sources.length" in card  # the language / Audio pills exist for torrent releases only
    assert 'det.fileSize' in source


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_playSelected_carries_the_pick_through_resolveStream_and_onPlaybackEnded(tmp_path):
    """Real chain: season/episode clicks -> playSelected() -> resolveStream(openPlayer card) -> onPlaybackEnded()."""
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    episodes = source[source.index('var EP_WINDOW = 7;'):source.index('function renderEpisodePickers()')]
    play_selected = source[source.index('function playSelected()'):source.index('function playHdAlternative()')]
    resolve = source[source.index('function noStream()'):source.index('function endSession(')]
    ended = source[source.index('function onPlaybackEnded('):source.index('function introEnabledForCard(')]
    script = tmp_path / 'chain.js'
    script.write_text('''"use strict";
var det = { card: null, episodes: [], epStart: -1, selected: null, sourceRes: '', hdAlt: null };
var player = { card: null, phase: 'film' };
var tickets = [], started = [], opened = null, toasts = [], renders = [], failSource = false;
function renderWatchCard(id) { renders.push(id); }
function resumeActivePrep() {}  // 0.4.1: background poll of an already active preparation (not under test here)
function isTorrentCard(card) { return card.play.src === 'torrent'; }
function openPlayer(card) { opened = card; player.card = card; }
function closePlayer() { player.card = null; }
function advanceFromCommercial() {}
function toast(text) { toasts.push(text); }
// 0.4.0 helpers outside the extracted slices
function lastWatchedEpisode() { return null; }
function trackEpisodeProgress() {}
function torrentNeedsPreparation(sel) { return !sel; }
function stopPrepPoll() {}
function playerAudioMeta() { return []; }  // 0.4.7: the in-player audio popup metadata (not under test here)
var api = {
    torrentSources: function () { return Promise.resolve({ episodes: [{ season: 1, episode: 1 }, { season: 2, episode: 3 }, { season: 2, episode: 4 }] }); },
    torrentTicket: function (body) { tickets.push(JSON.parse(JSON.stringify(body))); if (failSource && body.source_id) return Promise.reject(new Error('file_not_found')); return Promise.resolve({ stream_url: 'https://node/x' }); },
    seriesDetail: function () { return Promise.resolve({ seasons: [{ season_number: 1, episodes: [{ id: 'a', episode_number: 1 }, { id: 'b', episode_number: 2 }] }] }); },
    startSeriesPlayback: function (id) { started.push(id); return Promise.resolve({ media_url: 'https://node/' + id }); }
};
''' + episodes + play_selected + resolve + ended + '''
var out = {};
function open(card, list) { det.card = card; det.selected = null; setEpisodes(normalizeEpisodes(list)); }
var torrentList = [{ season: 1, episode: 1 }, { season: 2, episode: 3 }, { season: 2, episode: 4 }];
open({ title: 't', play: { src: 'torrent', kind: 'tv', id: '7' } }, torrentList);
det.selected = { source_id: 'src-9' };
selectSeason(2); selectEpisode(2, 3);
playSelected();
out.copyPick = opened.play.pick.season + 'x' + opened.play.pick.episode;
out.copySource = opened.play.sourceId;
resolveStream(opened.play).then(function (r) {
    out.ticket = tickets[tickets.length - 1];
    out.adEpisode = r.adEpisode.season + 'x' + r.adEpisode.episode;
    onPlaybackEnded();
    out.afterEnd = det.card.play.pick.season + 'x' + det.card.play.pick.episode;
    out.toast = toasts[toasts.length - 1];
    // the chosen release lacks the episode: automatic pick without source_id
    failSource = true; tickets.length = 0;
    return resolveStream(opened.play);
}).then(function () {
    out.fallback = tickets.map(function (t) { return t.source_id || null; });
    // the card was closed while the film played: the end of the film must not throw
    var played = opened; player.card = played; det.card = null;
    onPlaybackEnded();
    out.closedOk = true;
    // Telegram series: the chosen episode id is what starts
    open({ title: 'tg', play: { src: 'telegram', kind: 'series', id: 's1' } }, []);
    setEpisodes(episodesFromSeriesDetail({ seasons: [{ season_number: 1, episodes: [{ id: 'a', episode_number: 1 }, { id: 'b', episode_number: 2 }] }] }));
    selectEpisode(1, 2);
    playSelected();
    return resolveStream(opened.play);
}).then(function () {
    out.tgStarted = started[started.length - 1];
    onPlaybackEnded();
    out.tgEnd = det.card.play.pick.episode;
    console.log(JSON.stringify(out));
}).catch(function (e) { console.error(e && e.stack || e); process.exit(1); });
''', encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout.strip().splitlines()[-1])
    assert out['copyPick'] == '2x3' and out['copySource'] == 'src-9'
    assert out['ticket'] == {'kind': 'tv', 'tmdb_id': 7, 'season': 2, 'episode': 3, 'source_id': 'src-9'} and out['adEpisode'] == '2x3'
    assert out['afterEnd'] == '2x4' and '2' in out['toast']
    assert out['fallback'] == ['src-9', None] and out['closedOk'] is True
    assert out['tgStarted'] == 'b'


# ---------------- RAM pre-fetch (Orsay seamless prestart) ----------------
def wait_warm(bridge, media_id, key, field='ready', limit=5.0):
    end = time.time() + limit
    while time.time() < end:
        status, _h, body = call(bridge, 'GET', '/tv/%s/api/v1/bridge/warm/status?media_id=%s' % (key, media_id), headers=TV)
        data = json.loads(body)
        if data.get(field) or data.get('error') and data.get('done'):
            return data
        time.sleep(0.02)
    return data


def test_warm_buffer_serves_the_head_from_ram_and_the_rest_from_the_node(rig, monkeypatch):
    from kinosota_player import tv_buffer
    monkeypatch.setitem(tv_buffer.WARM_LIMITS, 'film', 64 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_READY_BYTES', 32 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_BYTES', 16 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_AFTER', 16 * 1024)
    bridge, up = rig('tok')
    seen = []
    film_upstream(up, seen)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film?token=SIGNED')
    path = '/tv/%s/media/%s' % (k, media_id)
    tail_from = len(FILM) - 16 * 1024
    assert call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'items': [{'media_id': media_id, 'role': 'film'}]}, headers=TV)[0] == 200
    wait_warm(bridge, media_id, k, 'done')
    state = wait_warm(bridge, media_id, k, 'ready')
    assert state['bytes'] == 64 * 1024 and state['total'] == len(FILM) and state['done'] is True and state['error'] is None
    assert state['ready'] is True and state['tail'] == 16 * 1024 and 'http' not in json.dumps(state) and 'SIGNED' not in json.dumps(state)
    warm_requests = len(seen)
    assert warm_requests == 2 and seen[0].headers['range'] == 'bytes=0-%d' % (64 * 1024 - 1)
    assert seen[1].headers['range'] == 'bytes=%d-%d' % (tail_from, len(FILM) - 1)   # moov / Cues pre-fetch
    # inside the warmed head: nothing is asked from the node again
    status, headers, body = call(bridge, 'GET', path, headers={'Range': 'bytes=1000-1999'})
    assert status == 206 and body == FILM[1000:2000] and headers['content-range'] == 'bytes 1000-1999/%d' % len(FILM)
    assert len(seen) == warm_requests
    # whole file: head from RAM, the middle from the node right after the head, the tail from RAM again
    status, headers, body = call(bridge, 'GET', path)
    assert status == 200 and body == FILM and int(headers['content-length']) == len(FILM)
    assert len(seen) == warm_requests + 1 and seen[-1].headers['range'] == 'bytes=%d-%d' % (64 * 1024, tail_from - 1)
    # a range that crosses the end of the head, a tail range (RAM) and a seek beyond the end
    status, headers, body = call(bridge, 'GET', path, headers={'Range': 'bytes=65000-70000'})
    assert status == 206 and body == FILM[65000:70001] and headers['content-range'] == 'bytes 65000-70000/%d' % len(FILM)
    assert seen[-1].headers['range'] == 'bytes=65536-70000'
    asked = len(seen)
    status, _h, body = call(bridge, 'GET', path, headers={'Range': 'bytes=%d-' % (len(FILM) - 100)})
    assert status == 206 and body == FILM[-100:] and len(seen) == asked
    assert call(bridge, 'GET', path, headers={'Range': 'bytes=%d-' % (len(FILM) + 5)})[0] == 416
    # RAM goes back with the connections
    assert bridge.buffer.held_bytes == 64 * 1024 + 16 * 1024
    bridge.drop_streams()
    assert bridge.buffer.held_bytes == 0 and bridge.buffer.get(media_id) is None
    assert call(bridge, 'GET', path, headers={'Range': 'bytes=0-9'})[2] == FILM[:10]  # plain proxy again


def test_film_and_ad_are_ready_only_at_the_real_threshold_with_the_tail_not_at_3_mib():
    from kinosota_player import tv_buffer
    from kinosota_player.tv_buffer import MIB, WarmEntry
    assert tv_buffer.WARM_LIMITS == {'ad': 16 * MIB, 'film': 16 * MIB} and tv_buffer.WARM_TOTAL_LIMIT == 32 * MIB
    assert 6 * MIB <= tv_buffer.WARM_READY_BYTES <= 8 * MIB and tv_buffer.WARM_TAIL_BYTES == 512 * 1024
    for role in ('film', 'ad'):
        entry = WarmEntry('m' * 12, role, tv_buffer.WARM_LIMITS[role])
        entry.status, entry.total = 206, 900 * MIB
        entry.data = bytearray(3 * MIB)
        assert entry.snapshot()['ready'] is False                        # the old 3 MiB "ready" no longer fools the intro gate
        entry.data = bytearray(tv_buffer.WARM_READY_BYTES)
        assert entry.tail_wanted and entry.snapshot()['ready'] is False  # the moov / Cues tail is not in RAM yet
        entry.tail_done = True
        assert entry.snapshot()['ready'] is True
    small = WarmEntry('s' * 12, 'ad', tv_buffer.WARM_LIMITS['ad'])
    small.status, small.total = 200, 5 * MIB
    small.data = bytearray(5 * MIB - 1)
    assert small.snapshot()['ready'] is False
    small.data = bytearray(5 * MIB)                                      # 100 % of a small pre-roll
    assert not small.tail_wanted and small.snapshot()['ready'] is True


def test_tail_and_head_requests_are_answered_from_ram_without_the_node(rig, monkeypatch):
    from kinosota_player import tv_buffer
    monkeypatch.setitem(tv_buffer.WARM_LIMITS, 'film', 64 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_READY_BYTES', 32 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_BYTES', 32 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_AFTER', 16 * 1024)
    bridge, up = rig('tok')
    seen = []
    film_upstream(up, seen)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film?token=SIGNED')
    path = '/tv/%s/media/%s' % (k, media_id)
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'media_id': media_id, 'role': 'film'}, headers=TV)
    assert wait_warm(bridge, media_id, k)['tail'] == 32 * 1024
    asked = len(seen)
    # AVPlay seeks to the end right after opening (moov / Cues): RAM, no cold request to the node
    status, headers, body = call(bridge, 'GET', path, headers={'Range': 'bytes=%d-' % (len(FILM) - 32 * 1024)})
    assert status == 206 and body == FILM[-32 * 1024:] and headers['content-range'] == 'bytes %d-%d/%d' % (len(FILM) - 32 * 1024, len(FILM) - 1, len(FILM))
    status, _h, body = call(bridge, 'GET', path, headers={'Range': 'bytes=%d-%d' % (len(FILM) - 5000, len(FILM) - 4001)})
    assert status == 206 and body == FILM[-5000:-4000]
    # HEAD: size, type and ETag straight from the warm entry
    status, headers, body = call(bridge, 'HEAD', path)
    assert status == 200 and body == b'' and int(headers['content-length']) == len(FILM) and headers['accept-ranges'] == 'bytes' and headers['etag'] == '"abc"'
    status, headers, _b = call(bridge, 'HEAD', path, headers={'Range': 'bytes=100000-'})
    assert status == 206 and headers['content-range'] == 'bytes 100000-%d/%d' % (len(FILM) - 1, len(FILM))
    assert len(seen) == asked
    assert bridge.buffer.held_bytes == 96 * 1024
    bridge.drop_streams()
    assert bridge.buffer.held_bytes == 0


def test_serve_tail_survives_a_transient_503_right_after_the_warm_head(rig, monkeypatch):
    from kinosota_player import tv_bridge, tv_buffer
    monkeypatch.setitem(tv_buffer.WARM_LIMITS, 'film', 64 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_READY_BYTES', 32 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_BYTES', 16 * 1024)
    monkeypatch.setattr(tv_buffer, 'WARM_TAIL_AFTER', 16 * 1024)
    monkeypatch.setattr(tv_bridge, 'TAIL_RETRY_DELAY', 0.01)
    bridge, up = rig('tok')
    flaky = {'left': 2, 'seen': 0}

    def node_hiccup(request):
        if not request.headers.get('range', '').startswith('bytes=%d-' % (64 * 1024)) or flaky['left'] <= 0:
            return False
        flaky['left'] -= 1
        flaky['seen'] += 1
        return True
    up.routes.append((node_hiccup, httpx.Response(503)))
    film_upstream(up)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film')
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'media_id': media_id, 'role': 'film'}, headers=TV)
    assert wait_warm(bridge, media_id, k)['ready'] is True
    status, headers, body = call(bridge, 'GET', '/tv/%s/media/%s' % (k, media_id))
    assert status == 200 and body == FILM and flaky['seen'] == 2   # two 503s on the seam, then the node answered


def test_warm_refuses_foreign_ids_roles_and_unpaired_tvs_and_stop_frees_ram(rig):
    bridge, up = rig('tok')
    film_upstream(up)
    bridge.start()
    k = bridge.key
    good = bridge.registry.register(NODE + '/stream/film')
    assert call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'media_id': good, 'role': 'ad'})[0] == 403  # no TV slot token
    reply = json.loads(call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'items': [{'media_id': 'not-registered-1', 'role': 'ad'}, {'media_id': good, 'role': 'evil'}, {'media_id': good, 'role': 'ad'}]}, headers=TV)[2])
    assert reply['items'] == [{'role': 'ad', 'accepted': False}, {'role': 'ad', 'accepted': True}]
    assert wait_warm(bridge, good, k)['ready'] is True
    assert bridge.buffer.held_bytes == len(FILM)
    assert json.loads(call(bridge, 'GET', '/tv/%s/api/v1/bridge/warm/status?media_id=%s' % (k, 'x' * 12), headers=TV)[2])['error'] == 'not_warming'
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm/clear' % k, body={'role': 'ad'}, headers=TV)
    assert bridge.buffer.held_bytes == 0
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'media_id': good, 'role': 'film'}, headers=TV)
    wait_warm(bridge, good, k)
    bridge.stop()
    assert bridge.buffer.held_bytes == 0


def test_warm_reports_node_errors_and_retries_a_cold_node(rig, monkeypatch):
    from kinosota_player import tv_buffer
    monkeypatch.setattr(tv_buffer, 'WARM_RETRY_DELAY', 0.01)
    bridge, up = rig('tok')
    state = {'n': 0}

    def cold(request):
        state['n'] += 1
        if state['n'] < 3:
            return httpx.Response(503)
        return httpx.Response(206, content=FILM[:100], headers={'content-range': 'bytes 0-99/100', 'content-type': 'video/mp4'})
    up.routes.append((lambda r: r.url.path == '/cold', cold))
    up.routes.append((lambda r: r.url.path == '/gone', httpx.Response(404)))
    bridge.start()
    k = bridge.key
    cold_id = bridge.registry.register(NODE + '/cold')
    gone_id = bridge.registry.register(NODE + '/gone')
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'items': [{'media_id': cold_id, 'role': 'film'}, {'media_id': gone_id, 'role': 'ad'}]}, headers=TV)
    assert wait_warm(bridge, cold_id, k)['ready'] is True and state['n'] == 3
    gone = wait_warm(bridge, gone_id, k, 'done')
    assert gone['ready'] is False and gone['error'] == 'http_404' and gone['status'] == 404


def test_diag_ring_keeps_event_timings_without_urls(rig):
    bridge, up = rig('tok')
    bridge.start()
    k = bridge.key
    events = [{'t': 0, 'e': 'click_play'}, {'t': 1520, 'e': 'intro_ev7_frame', 'd': 'ok https://tg-node-1.scenrix.com/s?token=SECRET'}, {'t': 'x', 'e': 'bad'}, {'t': 5, 'e': 'Bad Name'}, 'junk']
    assert call(bridge, 'POST', '/tv/%s/api/v1/bridge/diag' % k, body={'events': events})[0] == 403
    assert json.loads(call(bridge, 'POST', '/tv/%s/api/v1/bridge/diag' % k, body={'events': events}, headers=TV)[2]) == {'added': 2}
    out = json.loads(call(bridge, 'GET', '/tv/%s/api/v1/bridge/diag' % k, headers=TV)[2])['events']
    assert [e['e'] for e in out] == ['click_play', 'intro_ev7_frame'] and out[1]['t'] == 1520 and 'SECRET' not in json.dumps(out) and '[url]' in out[1]['d']


def test_localize_intro_serves_the_clip_its_poster_and_its_still_from_this_pc(rig, tmp_path):
    bridge, up = rig('tok')
    clip, poster, still = tmp_path / 'v8.mp4', tmp_path / 'v8-poster.jpg', tmp_path / 'v8-still.jpg'
    clip.write_bytes(FILM[:4000])
    poster.write_bytes(b'\xff\xd8poster')
    still.write_bytes(b'\xff\xd8still')

    class Intro:
        def files(self, version):
            return {'video': clip, 'poster': poster, 'still': still}
    bridge.intro = Intro()
    bridge.start()
    k = bridge.key
    parsed = {'enabled': True, 'is_custom': True, 'version': 'v8'}
    data = bridge.localize_intro(parsed, {'enabled': True, 'video_url': '/tv/%s/media/v' % k, 'poster_url': '/tv/%s/media/p' % k, 'still_url': '/tv/%s/media/s' % k})
    for key in ('video_url', 'poster_url', 'still_url'):
        assert data[key].startswith('/tv/%s/media/' % k) and len(data[key]) > len('/tv/%s/media/s' % k)
    assert len({data['video_url'], data['poster_url'], data['still_url']}) == 3
    before = len(up.requests)
    status, headers, body = call(bridge, 'GET', data['poster_url'])
    assert status == 200 and body == b'\xff\xd8poster' and headers['content-type'] == 'image/jpeg'
    assert call(bridge, 'GET', data['still_url'])[2] == b'\xff\xd8still'
    assert call(bridge, 'GET', data['video_url'])[2] == FILM[:4000]
    assert len(up.requests) == before
    # a missing still keeps the server's link; no poster in the answer: nothing is added
    still.unlink()
    again = bridge.localize_intro(parsed, {'video_url': 'x', 'still_url': 'srv-still'})
    assert again['still_url'] == 'srv-still' and 'poster_url' not in again and again['video_url'] != 'x'


def test_copy_tv_log_button_puts_a_clean_timeline_on_the_clipboard_and_in_the_log(window, caplog):
    import logging
    make, qt = window
    w = make('tok')
    w.tv.diag_button.click()
    assert 'empty' in w.tv.message.text() or 'пуст' in w.tv.message.text()
    w.tv_bridge.diag.add([{'t': 1000, 'e': 'intro_open'}, {'t': 2480, 'e': 'intro_ev7_frame', 'd': 'https://tg-node-1.scenrix.com/x?token=SECRET'},
                          {'t': 7600, 'e': 'veil_fade', 'd': 'token=abc|ms=650'}])
    with caplog.at_level(logging.INFO, logger='kinosota.tv_diag'):
        w.tv.diag_button.click()
    text = QApplication.clipboard().text()
    lines = text.splitlines()
    assert lines[0].startswith('KINOSOTA Player 0.4.16') and 'intro_open' in lines[1] and lines[2].split()[0] == '1480'
    assert 'veil_fade' in lines[3] and lines[3].split()[0] == '6600' and 'ms=650' in lines[3]
    assert 'SECRET' not in text and 'tg-node' not in text and 'abc' not in text
    assert '3' in w.tv.message.text() and 'SECRET' not in caplog.text and 'intro_ev7_frame' in caplog.text


def test_cached_intro_is_served_from_this_pc_with_range(rig, tmp_path):
    bridge, up = rig('tok')
    clip = tmp_path / 'v7.mp4'
    clip.write_bytes(FILM[:5000])

    class Intro:
        def files(self, version):
            return {'video': clip}
    bridge.intro = Intro()
    bridge.start()
    k = bridge.key
    parsed = {'enabled': True, 'is_custom': True, 'version': 'v7', 'video_url': NODE + '/intro.mp4'}
    data = bridge.localize_intro(parsed, {'enabled': True, 'video_url': '/tv/%s/media/zzz' % k})
    assert data['video_url'].startswith('/tv/%s/media/' % k) and data['video_url'] != '/tv/%s/media/zzz' % k
    before = len(up.requests)
    status, headers, body = call(bridge, 'GET', data['video_url'])
    assert status == 200 and body == FILM[:5000] and headers['accept-ranges'] == 'bytes'
    status, headers, body = call(bridge, 'GET', data['video_url'], headers={'Range': 'bytes=100-199'})
    assert status == 206 and body == FILM[100:200] and headers['content-range'] == 'bytes 100-199/5000'
    assert call(bridge, 'GET', data['video_url'], headers={'Range': 'bytes=9000-'})[0] == 416
    assert len(up.requests) == before  # nothing went to the node
    # not cached yet: the answer stays as the server gave it
    clip.unlink()
    assert bridge.localize_intro(parsed, {'video_url': 'x'}) == {'video_url': 'x'}
    parsed['version'] = '../x'
    assert bridge.localize_intro(parsed, {'video_url': 'x'}) == {'video_url': 'x'}


# ---------------- tv-lite: seamless Orsay prestart pipeline (0.3.5) ----------------
def _slice(source, start, end):
    return source[source.index(start):source.index(end)]


def _run_pipeline(tmp_path, body):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    parts = '\n'.join([
        _slice(source, 'var MIN_INTRO_MS = 5000;', 'var FILM_PREPROBE_MAX_WAIT_MS'),
        _slice(source, 'function bridgeMediaId(', 'function bridgeWarmStart('),
        _slice(source, 'function probeBusy()', 'function warmMedia('),
        _slice(source, 'function bufferNotice(', 'function showBar()'),
        _slice(source, 'function evaluateIntroHandoff(', 'function advanceFromCommercial('),
    ])
    script = tmp_path / 'pipeline.js'
    script.write_text('''"use strict";
var clock = 0;
var RealDate = Date;
Date = function () { return { getTime: function () { return clock; } }; };
var timers = [];
setTimeout = function (fn, ms) { timers.push({ fn: fn, at: clock + ms }); return timers.length; };
clearTimeout = function () {};
function advance(to) { clock = to; var due = timers.filter(function (t) { return t.at <= clock; }); timers = timers.filter(function (t) { return t.at > clock; }); due.forEach(function (t) { t.fn(); }); }
var log = [], veil = false, messages = [], veilFullAt = 0;
var BRIDGE = { basePath: '/tv/k' }, FILM_WAIT_LIMIT_MS = 120000, VEIL_FADE_MS = 400, AD_PREPARE_WAIT_MS = 2500, AD_WARM_WAIT_MS = 3000, FILM_PROBE_RETRY_MS = 1000;
var IS_TV = true, IS_ORSAY = true, IS_TIZEN = false;
var player = { loadId: 1, phase: 'intro', introDone: false, handoffStarted: false, streamError: null, introShownAt: 0, introVideoAt: 0, introClipEnded: false, introFullClip: undefined, filmBytesReady: false, probeTimedOut: false, probeXhr: null, probeTimer: null, probeBridge: null, streamDone: true, stream: { url: '/tv/k/media/abcdefgh12' }, adPrepPromise: null, adPrepared: null, adWarmDone: true, firstFrame: false, ready: true, duration: 10, currentTime: 0, preFaded: false, bridgeWarmOff: false, handoffTimer: null };
var reports = [];
function reportTvDiag(tag, msg) { reports.push(tag); }
function $(id) { return id === 'lite-transition-veil' ? {} : null; }
function veilIsOn() { return veil; }
function setVeil(on, dissolve, instant) { if (on && (!veil || instant)) veilFullAt = clock + (instant ? -VEIL_HOLD_MS : VEIL_OUT_MS); veil = !!on; log.push('veil:' + (on ? 'on' : 'off') + (instant ? ':instant' : '')); }
function veilReadyIn() { return veil ? Math.max(0, veilFullAt + VEIL_HOLD_MS - clock) : -1; }
function playerMessage(text) { messages.push(text); }
function holdNotice() { log.push('hold'); }
function audioFadeOut() {}
function audioFadeLeft() { return 0; }
function probeStreamFirstBytes() {}
function coverStage(id, next) { log.push('cover'); player.coverNext = next; }
function detachVideo() { log.push('detach'); }
function showIntroPoster() { log.push('poster'); return true; }
function readIntroCache() { return { still_url: 'x' }; }
function clearAdTimers() {}
function onPlaybackEnded() { log.push('ended'); }
var out = {};
''' + parts + '\n' + body, encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_intro_minimum_is_counted_from_the_clip_first_frame_not_the_click(tmp_path):
    out = _run_pipeline(tmp_path, '''
player.introShownAt = 1; clock = 0;
player.filmBytesReady = true;            // the film is ready long before: only the 5 s of the clip can hold the hand-over
clock = 3000; player.introVideoAt = 3000; // the clip needed 3 s to start (old code would have cut it at 5 s from the click)
evaluateIntroHandoff(1);
out.at7 = (clock = 7000, evaluateIntroHandoff(1), player.handoffStarted);
out.at8000 = (clock = 8000, evaluateIntroHandoff(1), player.handoffStarted);
out.at8479 = (clock = 8479, evaluateIntroHandoff(1), player.handoffStarted);
out.at8480 = (clock = 8480, evaluateIntroHandoff(1), player.handoffStarted);
out.covered = log.indexOf('cover') >= 0;
out.reports = reports.indexOf('handoff') >= 0;
console.log(JSON.stringify(out));
''')
    # 5 full seconds of live clip after its first frame + the poster dissolve (INTRO_REVEAL_MS), never from the click
    assert out['at7'] is False and out['at8000'] is False and out['at8479'] is False and out['at8480'] is True
    assert out['covered'] is True and out['reports'] is True


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_intro_plays_the_whole_clip_when_the_film_is_not_buffered_at_the_five_second_mark(tmp_path):
    out = _run_pipeline(tmp_path, '''
clock = 1000; player.introShownAt = 1; player.introVideoAt = 1000;
player.filmBytesReady = false;           // the bridge holds less than 2-3 MB at the mark
clock = 6000; evaluateIntroHandoff(1); out.latchedEarly = player.introFullClip !== undefined;
clock = 6480; evaluateIntroHandoff(1);
out.full = player.introFullClip; out.startedAtMark = player.handoffStarted;
player.filmBytesReady = true;            // ready later: still no cut, the latch was set once
clock = 7000; evaluateIntroHandoff(1);
out.afterReady = player.handoffStarted;
player.introClipEnded = true; clock = 7100; evaluateIntroHandoff(1);
out.afterEnd = player.handoffStarted;
console.log(JSON.stringify(out));
''')
    assert out['latchedEarly'] is False
    assert out['full'] is True and out['startedAtMark'] is False and out['afterReady'] is False and out['afterEnd'] is True


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_intro_that_never_starts_does_not_hang_the_launch(tmp_path):
    out = _run_pipeline(tmp_path, '''
player.introShownAt = 1; player.filmBytesReady = true;
clock = 5500; evaluateIntroHandoff(1); out.waiting = player.handoffStarted;   // no frame yet, inside the fail-safe
clock = 6100; evaluateIntroHandoff(1); out.noPosterCount = player.handoffStarted;   // 0.3.5 counted from the poster here
clock = 8999; evaluateIntroHandoff(1); out.stillWaiting = player.handoffStarted;
clock = 9001; evaluateIntroHandoff(1); out.stall = player.introClipEnded; out.coverAtStall = player.handoffStarted;
out.fade = log.slice();
advance(9650); out.afterHold = player.handoffStarted;                     // veil up 550 ms + held 100 ms, then the hand-over
out.nostart = reports.indexOf('intro_nostart') >= 0;
console.log(JSON.stringify(out));
''')
    assert out['waiting'] is False and out['noPosterCount'] is False and out['stillWaiting'] is False
    assert out['stall'] is True and out['coverAtStall'] is False and out['fade'] == ['veil:on'] and 'detach' not in out['fade']
    assert out['afterHold'] is True and out['nostart'] is True


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_veil_rises_before_the_decoder_stops_and_buffering_text_stays_quiet(tmp_path):
    out = _run_pipeline(tmp_path, '''
// clip end without a pre-fade: the veil goes up first, the decoder is released 400 ms later
player.introVideoAt = 100; clock = 10000;
onIntroClipEnded('ended');
out.beforeTimer = log.slice();
advance(10400); out.midFade = log.slice();
advance(10649); out.beforeHold = log.slice();
advance(10650);
out.afterTimer = log.slice();
// pre-EOS fade: 550 ms before the end, while the clip still plays
log = []; veil = false; player.preFaded = false; player.duration = 8; player.currentTime = 7.0; preEosFade(); out.early = log.slice();
player.currentTime = 7.5; preEosFade(); out.pre = log.slice();
// the engine's end-of-clip while the pre-EOS veil is still rising: the decoder stops only once it is up and held
log = []; var stopped = false; player.phase = 'ad'; endAfterFade(function () { stopped = true; }); out.instantStop = stopped;
advance(clock + 649); out.stopBeforeHold = stopped; advance(clock + 1); out.stopAfterHold = stopped;
// no text over the veil before the first frame
player.phase = 'film'; player.firstFrame = false; bufferNotice('Буферизация…'); out.silent = messages.length;
player.firstFrame = true; bufferNotice('Буферизация…'); out.spokenAtOnce = messages.length;
advance(clock + 1099); out.spokenEarly = messages.length; advance(clock + 1); out.spoken = messages.length;
bufferNotice('Буферизация…'); cancelBufferNotice(); advance(clock + 2000); out.blip = messages.length;   // 11 -> 12 blip: silent
bufferNotice('Буферизация…'); player.currentTime += 1; advance(clock + 2000); out.moved = messages.length; // the picture moved on
player.ready = false; bufferNotice('Буферизация…'); advance(clock + 2000); out.notReady = messages.length;  // open() is not a frame
player.ready = true; player.phase = 'intro'; bufferNotice('x'); advance(clock + 2000); out.introQuiet = messages.length;
// RENDERING_START (7) is the frame; clock ticks only after two real rises past 600 ms
out.tick100 = clockFrameOk(100); player.ev7 = true; out.tickAfter7 = clockFrameOk(100); player.ev7 = false;
out.tick700 = clockFrameOk(700); out.tick700again = clockFrameOk(700); out.tick900 = clockFrameOk(900);
out.id = bridgeMediaId('http://192.168.1.5:18470/tv/k/media/abcdefgh12?x=1') + '|' + bridgeMediaId('https://node/stream/x');
console.log(JSON.stringify(out));
''')
    assert out['beforeTimer'][0] == 'veil:on' and 'detach' not in out['beforeTimer']          # fade first
    assert 'detach' not in out['midFade'] and 'detach' not in out['beforeHold']                 # no 0 ms / mid-fade release
    assert out['afterTimer'].index('veil:on') < out['afterTimer'].index('detach')               # then the decoder goes
    assert ':instant' not in ''.join(out['afterTimer'])                                         # nothing jumps on a natural end
    assert out['early'] == [] and out['pre'] == ['veil:on']
    assert out['instantStop'] is False and out['stopBeforeHold'] is False and out['stopAfterHold'] is True
    assert out['silent'] == 0 and out['spokenAtOnce'] == 0 and out['spokenEarly'] == 0 and out['spoken'] == 1
    assert out['blip'] == 1 and out['moved'] == 1 and out['notReady'] == 1 and out['introQuiet'] == 1
    assert out['tick100'] is False and out['tickAfter7'] is True
    assert out['tick700'] is False and out['tick700again'] is False and out['tick900'] is True
    assert out['id'] == 'abcdefgh12|'


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_late_first_frame_still_gets_its_full_five_seconds_and_a_cold_preroll_lets_the_intro_play(tmp_path):
    out = _run_pipeline(tmp_path, '''
player.introShownAt = 1; player.filmBytesReady = true;
clock = 7000; player.introVideoAt = 7000;           // the clip needed 7 s (inside the fail-safe) to show its first frame
evaluateIntroHandoff(1);
out.at12479 = (clock = 12479, evaluateIntroHandoff(1), player.handoffStarted);
// the pre-roll is not warm in the bridge RAM yet: the intro keeps playing instead of cutting into a buffering ad
player.adPrepared = { media_url: '/tv/k/media/adadadadad' }; player.adWarmDone = false;
out.at12480 = (clock = 12480, evaluateIntroHandoff(1), player.handoffStarted);
out.at20000 = (clock = 20000, evaluateIntroHandoff(1), player.handoffStarted);
player.introClipEnded = true;                       // the clip is over: the ad warm-up gets AD_WARM_WAIT_MS more at most
out.atEnd = (clock = 20100, evaluateIntroHandoff(1), player.handoffStarted);
out.atWarmLimit = (clock = 23100, evaluateIntroHandoff(1), player.handoffStarted);
console.log(JSON.stringify(out));
''')
    assert out['at12479'] is False and out['at12480'] is False and out['at20000'] is False
    assert out['atEnd'] is False and out['atWarmLimit'] is True


def _run_veil(tmp_path, body):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    parts = '\n'.join([
        _slice(source, 'var MIN_INTRO_MS = 5000;', 'var FILM_PREPROBE_MAX_WAIT_MS'),
        _slice(source, 'function veilIsOn()', 'function fadeVideoVolume('),
        _slice(source, 'function coverStage(', '/* ---- 0.3.5: the PC bridge'),
    ])
    script = tmp_path / 'veil.js'
    script.write_text('''"use strict";
var clock = 0;
Date = function () { return { getTime: function () { return clock; } }; };
var timers = [];
setTimeout = function (fn, ms) { var t = { fn: fn, at: clock + (ms || 0), off: false }; timers.push(t); return t; };
clearTimeout = function (t) { if (t && typeof t === 'object') t.off = true; };
function advance(to) {
    for (;;) {
        var next = null;
        timers.forEach(function (t) { if (!t.off && t.at <= to && (!next || t.at < next.at)) next = t; });
        if (!next) break;
        next.off = true; clock = next.at; next.fn();
    }
    clock = to;
}
var DISSOLVE_MS = 900, IS_ORSAY = true, IS_TIZEN = false, log = [], reports = [];
function node() { return { cls: {}, style: {} }; }
var veilNode = node();
function $(id) { return id === 'lite-transition-veil' ? veilNode : null; }
function addClass(n, c) { n.cls[c] = true; }
function removeClass(n, c) { delete n.cls[c]; }
function hasClass(n, c) { return !!n.cls[c]; }
function isHtml5Stage() { return false; }
function fadeVideoVolume() {}
function hideIntroPoster() { log.push('poster:hide'); }
function reportTvDiag(tag, msg) { reports.push(tag + ':' + msg); }
var VEIL_MODE = 'alpha';
function audioFadeOut() {}
function audioFadeLeft() { return 0; }
var player = { loadId: 1, phase: 'intro', veilTimer: null, veilFullAt: 0, fades: {} };
var out = {};
''' + parts + '\n' + body, encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_veil_is_faded_in_js_steps_and_the_switch_waits_for_full_black_plus_hold(tmp_path):
    out = _run_veil(tmp_path, '''
// pre-EOS fade starts at 0; the hand-over (coverStage) comes 200 ms later, while the veil is still rising
setVeil(true, false, false);
var levels = [veilNode.style.opacity];
for (var t = 38; t <= 570; t += 38) { advance(t); levels.push(Number(veilNode.style.opacity)); }
out.levels = levels; out.instantClass = hasClass(veilNode, 'is-instant');
clock = 200;
var switched = -1;
coverStage(1, function () { switched = clock; });
out.readyAt200 = veilReadyIn();
setVeil(true, false, false); out.secondCallKeepsSchedule = veilReadyIn();
advance(649); out.before = switched;
advance(700); out.switchedAt = switched; out.opacity = veilNode.style.opacity;
// the next stage's first frame: the veil lifts in steps over VEIL_IN_MS
setVeil(false, false, false); out.readyOff = veilReadyIn();
advance(940); out.halfway = Number(veilNode.style.opacity);
advance(1300); out.lifted = Number(veilNode.style.opacity);
// instant (close / error screen) jumps and counts as already held
setVeil(true, false, true); out.instantReady = veilReadyIn(); out.instantOpacity = veilNode.style.opacity;
var direct = -1; coverStage(1, function () { direct = clock; }); out.direct = direct;
console.log(JSON.stringify(out));
''')
    levels = out['levels']
    assert out['instantClass'] is True                                    # CSS transition off: the JS driver owns the opacity
    assert len(levels) >= 12 and all(b >= a for a, b in zip(levels[1:], levels[2:])) and 0 < levels[3] < 1 and levels[-1] == 1
    assert out['readyAt200'] == 450 and out['secondCallKeepsSchedule'] == 450
    assert out['before'] == -1 and out['switchedAt'] == 650 and out['opacity'] == '1'
    assert out['readyOff'] == -1 and 0 < out['halfway'] < 1 and out['lifted'] == 0
    assert out['instantReady'] == 0 and out['instantOpacity'] == '1' and out['direct'] == 1300


def test_seams_keep_the_native_plane_and_ready_means_a_real_first_frame():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    css = (ASSETS / 'tv-lite.css').read_text(encoding='utf-8')

    def fn(name):
        at = source.index('function ' + name + '(')
        return source[at:source.index('\n    function ', at + 10)]
    detach = fn('engineDetach')
    assert 'setNativePlane(false)' not in detach                               # no transparent-to-black flash between stages
    assert 'setNativePlane(false)' in fn('closePlayer')
    assert 'setNativePlane(false)' in fn('openHtml5Fallback')
    assert source.count('player.ready = true;') == 1
    mark = fn('markFrame')
    assert 'player.ready = true;' in mark and 'player.introVideoAt = new Date().getTime()' in mark
    assert 'if (player.winSrcMedia)' in fn('ensureOrsayMediaSource')
    assert re.search(r'var FILM_NOTICE_MS = (\d+);', source) and int(re.search(r'var FILM_NOTICE_MS = (\d+);', source).group(1)) >= 6000
    consts = {k: int(v) for k, v in re.findall(r'var (VEIL_OUT_MS|VEIL_HOLD_MS|VEIL_IN_MS|PRE_EOS_FADE_MS|INTRO_START_FAILSAFE_MS|INTRO_REVEAL_MS) = (\d+);', source)}
    assert consts['PRE_EOS_FADE_MS'] >= consts['VEIL_OUT_MS'] + consts['VEIL_HOLD_MS'] and consts['INTRO_START_FAILSAFE_MS'] > 6000
    gate = _slice(source, 'function evaluateIntroHandoff(', 'function advanceFromCommercial(')
    assert 'countFrom = player.introShownAt' not in gate and 'MIN_INTRO_MS + INTRO_REVEAL_MS' in gate
    ended = _slice(source, 'function onIntroClipEnded(', 'function advanceFromCommercial(')
    assert 'setVeil(true, false, true)' not in ended and 'veilReadyIn()' in ended
    assert '.lite-intro-poster.is-instant' in css


def test_tv_lite_stays_strict_es5_and_the_tv_no_longer_warms_media_itself_on_the_bridge():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    code = re.sub(r'/\*.*?\*/', '', source, flags=re.S)
    code = re.sub(r'(?m)^\s*//.*$', '', code)
    code = re.sub(r"'(?:\\.|[^'\\\n])*'", "''", code)
    code = re.sub(r'"(?:\\.|[^"\\\n])*"', '""', code)
    assert not re.search(r'=>|`|\b(?:let|const)\s+[A-Za-z_$\[{]|\bclass\s+[A-Za-z_$]', code)
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    assert '=>' not in re.sub(r'<!--.*?-->', '', html, flags=re.S).split('<script')[-1]
    warm = _slice(source, 'function warmMedia(', 'function cancelWarmups(')
    assert warm.index('bridgeMediaId(rawUrl)') < warm.index('new window.XMLHttpRequest')   # bridge first, XHR only as the fallback
    probe = _slice(source, 'function probeStreamFirstBytes(', 'function holdNotice(')
    assert probe.index('probeViaBridge') < probe.index('new window.XMLHttpRequest')
    assert 'bridgeWarmClear()' in _slice(source, 'function closePlayer(', 'function ') or 'bridgeWarmClear()' in source
    assert "'/bridge/warm'" in source and "'/bridge/diag'" in source and 'if (BRIDGE) { bridgeDiagPush(tag, msg); return; }' in source


# ---------------- tv-lite 0.3.7: seamless seams (TZ_ORSAY_037) ----------------
@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_full_intro_hands_over_to_a_ready_ad_at_once_without_waiting_for_the_film(tmp_path):
    out = _run_pipeline(tmp_path, '''
clock = 1000; player.introShownAt = 1; player.introVideoAt = 1000;
player.filmBytesReady = false; player.streamDone = false; player.stream = null;   // torrent: nothing of the film yet
player.adPrepared = { media_url: '/tv/k/media/adadadad01' }; player.adPrepDone = true; player.adWarmDone = true;
clock = 6480; evaluateIntroHandoff(1); out.cutAtMark = player.handoffStarted; out.full = player.introFullClip;
player.introClipEnded = true; clock = 16000; evaluateIntroHandoff(1);
out.atEnd = player.handoffStarted; out.hold = log.indexOf('hold') >= 0; out.texts = messages.filter(Boolean);
out.handoff = reports.indexOf('handoff') >= 0;
console.log(JSON.stringify(out));
''')
    assert out['cutAtMark'] is False and out['full'] is True
    assert out['atEnd'] is True and out['hold'] is False and out['texts'] == [] and out['handoff'] is True


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_full_intro_waits_only_ad_prepare_for_a_pending_ad_then_holds_for_the_film(tmp_path):
    out = _run_pipeline(tmp_path, '''
clock = 1000; player.introShownAt = 1; player.introVideoAt = 1000;
player.filmBytesReady = false; player.streamDone = false; player.stream = null;
player.adPrepPromise = { then: function () {} }; player.adPrepDone = false; player.adWarmDone = true;
clock = 6480; evaluateIntroHandoff(1);
player.introClipEnded = true; clock = 16000; evaluateIntroHandoff(1);
out.pendingHold = log.indexOf('hold') >= 0; out.pendingStart = player.handoffStarted;
player.adPrepDone = true; player.adPrepared = null;      // the pre-roll turned out to be none
clock = 16000 + AD_PREPARE_WAIT_MS + 1; evaluateIntroHandoff(1);
out.filmHold = log.indexOf('hold') >= 0; out.started = player.handoffStarted;
console.log(JSON.stringify(out));
''')
    assert out['pendingHold'] is False and out['pendingStart'] is False
    assert out['filmHold'] is True and out['started'] is False


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_telegram_five_second_cut_still_works_with_ready_bytes_and_a_ready_ad(tmp_path):
    out = _run_pipeline(tmp_path, '''
clock = 1000; player.introShownAt = 1; player.introVideoAt = 1000;
player.filmBytesReady = true; player.adPrepared = { media_url: '/tv/k/media/adadadad01' }; player.adPrepDone = true; player.adWarmDone = true;
clock = 6480; evaluateIntroHandoff(1);
out.cut = player.handoffStarted; out.veilCut = player.veilCut;
console.log(JSON.stringify(out));
''')
    assert out['cut'] is True and out['veilCut'] is True


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_stage_message_gate_allows_only_film_wait_and_film_stall(tmp_path):
    out = _run_pipeline(tmp_path, '''
var diag = [];
reportTvDiag = function (tag, msg) { reports.push(tag); if (tag === 'msg') diag.push(msg); };
out.intro = stageMessage('Подготовка потока…', 'x');                     // over the intro: never
player.phase = 'ad'; player.filmWaitSince = 1; clock = 99999;
out.ad = stageMessage('Подготовка потока…', 'x');                         // over the pre-roll: never
player.phase = 'film'; player.filmWaitSince = 100000; clock = 101000;
out.early = stageMessage('Подготовка потока…', 'film_wait');               // < FILM_WAIT_LABEL_MS
clock = 101500;
out.late = stageMessage('Подготовка потока…', 'film_wait');                // film_wait, bytes not ready
player.filmBytesReady = true; clock = 120000;
out.ready = stageMessage('Запускаем поток…', 'film_notice');              // bytes ready: never
player.firstFrame = true; player.ready = true;
out.stall = stageMessage('Медленная сеть, буферизация…', 'film_stall');    // after the film's frame
out.notice = stageMessage('Запускаем поток…', 'film_notice');
out.texts = messages.filter(Boolean); out.diag = diag;
console.log(JSON.stringify(out));
''')
    assert out['intro'] is False and out['ad'] is False and out['early'] is False and out['ready'] is False and out['notice'] is False
    assert out['late'] is True and out['stall'] is True
    assert out['texts'] == ['Подготовка потока…', 'Медленная сеть, буферизация…']
    assert any('|shown=0|' in d and 'ready_bytes=1' in d for d in out['diag']) and any('|shown=1|' in d for d in out['diag'])


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_ad_to_film_wait_keeps_the_veil_and_no_error_while_the_stream_resolves(tmp_path):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    start = source.index('function startFilmStage(')
    film = source[start:source.index('\n    function ', start + 1)]
    out = _run_pipeline(tmp_path, '''
var opened = [], problems = [], probes = 0;
function bridgeWarmClear() {} function renderTrackStatus() {} function showBar() {} function cancelFilmProbe() {}
function engineBusy() { return false; }
function openWithEngine(url) { opened.push(url); }
function playerProblem(kind) { problems.push(kind); }
function abortStreamError() { problems.push('stream'); }
probeStreamFirstBytes = function () { probes += 1; };
probeBusy = function () { return false; };
''' + film + '''
player.phase = 'ad'; player.streamDone = false; player.stream = null; veil = true; clock = 50000;
startFilmStage(1);
out.waiting = player.filmWaiting; out.problems = problems.slice(); out.opened = opened.length;
advance(50000 + FILM_WAIT_LABEL_MS - 1); out.textEarly = messages.filter(Boolean).length;
advance(50000 + FILM_WAIT_LABEL_MS + 1); out.textLate = messages.filter(Boolean);
player.streamDone = true; player.stream = { url: '/tv/k/media/filmfilm01' }; player.waitingForStream = false;
startFilmStage(1); out.probes = probes; out.openedBeforeBytes = opened.length;
player.filmBytesReady = true; startFilmStage(1);
out.openedAfterBytes = opened.length; out.veil = veil;
console.log(JSON.stringify(out));
''')
    assert out['waiting'] is True and out['problems'] == [] and out['opened'] == 0
    assert out['textEarly'] == 0 and out['textLate'] == ['Подготовка потока…']
    assert out['probes'] == 1 and out['openedBeforeBytes'] == 0 and out['openedAfterBytes'] == 1 and out['veil'] is True


def test_no_direct_non_error_text_over_the_player_outside_the_gate():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    gate_start = source.index('function stageMessage(')
    gate_end = source.index('\n    }\n', gate_start)
    allowed = ('Не удалось', 'Ошибка', 'недоступ')
    offenders = []
    for match in re.finditer(r"playerMessage\(\s*'([^']+)'", source):
        if gate_start <= match.start() <= gate_end:
            continue
        if any(word in match.group(1) for word in allowed):
            continue
        offenders.append(match.group(1))
    assert offenders == []
    for text in ('Подготовка потока…', 'Запускаем поток…', 'Загружаем видео…'):
        assert "playerMessage('%s')" % text not in source


def test_veil_modes_paint_rgba_and_dither_and_css_never_forces_full_black():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    css = (ASSETS / 'tv-lite.css').read_text(encoding='utf-8')
    rule = css[css.index('.lite-transition-veil.is-on {'):]
    rule = rule[:rule.index('}')]
    assert 'opacity' not in rule
    assert "veilmode=(rgba|dither|alpha)" in source and "(IS_ORSAY ? 'rgba' : 'alpha')" in source
    assert "'rgba(7, 11, 14, '" in source and 'void node.offsetHeight' in source and "reportTvDiag('veil_steps'" in source
    import base64, struct
    for pct in (25, 50, 75):
        data = base64.b64decode(re.search(r"%d: 'url\(data:image/png;base64,([^)]+)\)'" % pct, source).group(1))
        assert data[:8] == b'\x89PNG\r\n\x1a\n' and struct.unpack('>II', data[16:24]) == (4, 4)
    assert 'VEIL_OUT_CUT_MS = 880' in source and 'PRE_EOS_FADE_MS = 900' in source and 'VEIL_IN_MS = 550' in source
    assert 'veiltest=1' in source and "reportTvDiag('veil_test'" in source
    assert 'audiotest=1' in source and "reportTvDiag('audio_test', 'methods='" in source and 'restored=' in source
    assert "reportTvDiag('click_play', 'source=' + playSource(card))" in source and "src === 'catalog' ? 'tg' : 'direct'" in source


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_veil_paint_levels_per_mode(tmp_path):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    start = source.index('var VEIL_DITHER = {')
    paint = source[start:source.index('function setVeil(')]
    script = tmp_path / 'paint.js'
    script.write_text('''var player = {}; var VEIL_MODE = 'rgba';
''' + paint + '''
var a = { style: {} }, d = { style: {} }, p = { style: {} };
var out = {};
paintLevel('veil', a, 0.5); out.rgba = [a.style.opacity, a.style.backgroundColor];
paintLevel('veil', d, 0.3, 'dither'); out.d30 = [d.style.opacity, d.style.backgroundImage.slice(0, 26)];
paintLevel('veil', d, 1, 'dither'); out.d100 = [d.style.backgroundColor, d.style.backgroundImage];
paintLevel('veil', d, 0, 'dither'); out.d0 = [d.style.backgroundColor, d.style.backgroundImage];
paintLevel('poster', p, 0.25); out.poster = p.style.opacity;
console.log(JSON.stringify(out));
''', encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout.strip().splitlines()[-1])
    assert out['rgba'] == ['1', 'rgba(7, 11, 14, 0.5)']
    assert out['d30'] == ['1', 'url(data:image/png;base64,']
    assert out['d100'] == ['#070b0e', 'none'] and out['d0'] == ['transparent', 'none'] and out['poster'] == '0.25'


def _run_audio(tmp_path, body):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    audio = _slice(source, 'var orsayPluginApi = null;', 'function onSeamAudioExit()')
    script = tmp_path / 'audio.js'
    script.write_text('''"use strict";
var clock = 0;
Date = function () { return { getTime: function () { return clock; } }; };
var timers = [];
setTimeout = function (fn, ms) { var t = { fn: fn, at: clock + (ms || 0), off: false }; timers.push(t); return t; };
clearTimeout = function (t) { if (t && typeof t === 'object') t.off = true; };
function advance(to) { for (;;) { var next = null; timers.forEach(function (t) { if (!t.off && t.at <= to && (!next || t.at < next.at)) next = t; }); if (!next) break; next.off = true; clock = next.at; next.fn(); } clock = to; }
var IS_ORSAY = true, AUDIO_FLOOR = 0, AUDIO_STEP_MIN_MS = 40, VOL_RESTORE_KEY = 'kinosota.tv.vol.restore', ORSAY_AD_BANNER = '0';
var store = {}, reports = [], banners = [], volumes = [];
var vol = 8;
var window = { localStorage: { setItem: function (k, v) { store[k] = v; }, getItem: function (k) { return k in store ? store[k] : null; }, removeItem: function (k) { delete store[k]; } },
  webapis: { audiocontrol: { getVolume: function () { return vol; }, setVolume: function (v) { vol = v; volumes.push(v); }, setMute: function () {} } } };
function reportTvDiag(tag, msg) { reports.push(tag + ':' + msg); }
''' + audio + '''
orsayPluginApi = { SetBannerState: function (s) { banners.push(s); } };
var out = {};
''' + body, encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_audio_fades_with_the_veil_and_comes_back_on_the_next_frame(tmp_path):
    out = _run_audio(tmp_path, '''
audioFadeOut(800, 'cover');
out.saved = store['kinosota.tv.vol.restore']; out.left = audioFadeLeft();
advance(800); out.down = volumes.slice(); out.atFloor = vol;
audioFadeIn(550, 'frame'); advance(1400);
out.back = vol; out.key = 'kinosota.tv.vol.restore' in store; out.banners = banners; out.method = audioMethod();
console.log(JSON.stringify(out));
''')
    assert out['saved'] == '8' and out['left'] == 800
    assert out['down'] == sorted(out['down'], reverse=True) and out['down'][-1] == 0 and len(out['down']) == 8 and out['atFloor'] == 0
    assert out['back'] == 8 and out['key'] is False and out['banners'] == [0, 1] and out['method'] == 'in'


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_audio_fade_never_overrides_the_viewer_and_restores_on_close_and_boot(tmp_path):
    out = _run_audio(tmp_path, '''
audioFadeOut(800, 'cover'); advance(300);
vol = 20;                                        // the viewer pressed VOL+ during the fade
advance(900); out.user = vol; out.key = 'kinosota.tv.vol.restore' in store;
audioFadeIn(550, 'frame'); advance(2000); out.afterIn = vol;
vol = 10; audioFadeOut(800, 'cover'); advance(400);
audioRestore('close'); out.closed = vol; out.closedKey = 'kinosota.tv.vol.restore' in store;
store['kinosota.tv.vol.restore'] = '12'; vol = 0;   // the widget was killed mid-seam
restorePendingVolume('boot'); out.boot = vol; out.bootKey = 'kinosota.tv.vol.restore' in store;
console.log(JSON.stringify(out));
''')
    assert out['user'] == 20 and out['key'] is False and out['afterIn'] == 20
    assert out['closed'] == 10 and out['closedKey'] is False
    assert out['boot'] == 12 and out['bootKey'] is False


def test_audio_restore_is_wired_to_close_errors_keys_and_unload():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    for marker in ("audioRestore('close')", "audioRestore('problem')", "audioRestore('stream_error')", "audioRestore('destroy')",
                   "addEventListener('pagehide', onSeamAudioExit", "addEventListener('unload', onSeamAudioExit",
                   "restorePendingVolume('boot')", "restorePendingVolume('init')", 'raw === 45 || raw === 88'):
        assert marker in source, marker
    assert "audioFadeOut(span, 'pre_eos')" in source and "audioFadeIn(VEIL_IN_MS, 'frame')" in source
    assert 'orsayadbanner=([01])' in source and 'SetBannerState(state)' in source


def test_orsay_avplay_is_reused_between_stages_with_a_fresh_fallback_and_echo_guard():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    detach = source[source.index('function engineDetach('):source.index('function detachVideo(')]
    assert 'keepAv' in detach and 'orsayKeep = {' in detach and 'dropOrsayKeep(' in detach
    assert 'player.lastReleaseClean' in detach[detach.index('var keepAv'):detach.index('var keepAv') + 300]
    opener = source[source.index('function openOrsayAvplay('):source.index('function openOrsayAvSdk(')]
    assert "reportTvDiag('av_reuse', 'open|" in opener and "reportTvDiag('av_reuse', 'fallback|" in opener
    assert 'ORSAY_REUSE_WATCH_MS' in opener and 'if (reused) {' in opener and 'av.init()' in opener
    assert opener.index('if (reused) {') < opener.index('av.init()')   # a kept instance is never init()-ed again
    assert "reportTvDiag('av_echo'" in opener and 'isStreamEcho(8)' in opener and 'streamToken' in opener
    assert "orsayreuse=0" in source and 'engineDetach(player.firstFrame, false, true)' in source
    assert 'detachVideo(clean, IS_ORSAY || IS_TIZEN, clean)' in source


def test_pre_roll_ends_at_duration_minus_quarter_second_and_pre_eos_is_scheduled():
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    assert "player.phase === 'ad' && !player.adEnding && player.firstFrame && duration > 1 && current >= duration - 0.25" in source
    assert 'function schedulePreEos()' in source and 'schedulePreEos();' in source
    ending = source[source.index('function endAfterFade('):]
    assert ending.index('player.adEnding = true') < ending.index('stopNative();')
    assert "reportTvDiag('seam'" in source and 'black_ms=' in source


def test_version_is_040_and_the_tv_lite_cache_busters_move():
    from kinosota_player import __version__
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    assert __version__ == '0.4.16'
    assert 'tv-lite.js?v=47' in html and 'tv-lite.css?v=47' in html and 'v=46' not in html and 'v=45' not in html and 'v=44' not in html and 'v=43' not in html and 'v=42' not in html and 'v=41' not in html and 'v=16' not in html


def test_diag_timeline_is_split_per_play_and_pc_events_land_on_the_tv_clock():
    from kinosota_player.tv_buffer import DiagLog
    now = [100.0]
    log = DiagLog(clock=lambda: now[0])
    log.add([{'t': 0, 'e': 'click_play'}, {'t': 400, 'e': 'intro_open'}])
    now[0] = 100.2                                    # 200 ms later on the PC: TV t ~ 600
    assert log.note('http_media', 'ad|GET|bytes=0-|206|65536|total=900000|ka=1')
    log.add([{'t': 900, 'e': 'veil_fade', 'd': 'x'}, {'t': 0, 'e': 'click_play'}, {'t': 50, 'e': 'intro_open'}])
    text = log.text('HEAD')
    lines = text.splitlines()
    assert lines[0] == 'HEAD' and lines[1] == '--- #1 click_play ---'
    assert [l.split()[2] for l in lines[2:6]] == ['click_play', 'intro_open', 'http_media', 'veil_fade']
    assert lines[4].split()[0] == '600' and 'ka=1' in lines[4]
    assert lines[6] == '--- #2 click_play ---' and lines[8].split()[0] == '50'
    assert all('pc' not in e for e in log.events())


def test_bridge_logs_every_ad_and_film_media_request_without_urls(rig):
    bridge, up = rig('tok')
    seen = []
    film_upstream(up, seen)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film?token=SIGNED')
    other = bridge.registry.register(NODE + '/stream/film?token=OTHER')
    call(bridge, 'POST', '/tv/%s/api/v1/bridge/warm' % k, body={'items': [{'media_id': media_id, 'role': 'ad'}]}, headers=TV)
    wait_warm(bridge, media_id, k, 'done')
    status, _h, body = call(bridge, 'GET', '/tv/%s/media/%s' % (k, media_id), headers={'Range': 'bytes=0-999'})
    assert status == 206 and len(body) == 1000
    call(bridge, 'GET', '/tv/%s/media/%s' % (k, other), headers={'Range': 'bytes=0-9'})   # no warm role: not logged
    lines = [e['d'] for e in bridge.diag.events() if e['e'] == 'http_media']
    assert len(lines) == 1
    role, method, rng, status_s, sent, total, ka = lines[0].split('|')[:7]
    assert (role, method, rng, status_s, sent) == ('ad', 'GET', 'bytes=0-999', '206', '1000')
    assert total == 'total=%d' % len(FILM) and ka in ('ka=0', 'ka=1')
    assert 'SIGNED' not in bridge.diag_text() and 'http' not in lines[0] and k not in lines[0]


# ---------------- 0.3.8 edge cases: cold start, UI/server drift, busy port, new IP, cancelled fix ----------------
def _window_with_prefs(window, prefs, token='tok'):
    api = StubApi()
    api.token = token
    w = Window(api=api, engine=Engine(), vault=Vault(), restore=False, preferences=prefs)
    w.tv_bridge.transport = httpx.MockTransport(Upstream())
    w.tv.run = tv_section_module._sync_run
    w.sleep = FakeInhibitor()
    w.tv.firewall_check = lambda **kw: firewall_module.FirewallStatus(state='prompt', title='t', detail='d')
    return w


def test_cold_start_from_saved_preferences_brings_the_bridge_up_without_opening_the_tv_page(window, monkeypatch, tmp_path):
    from PySide6.QtCore import QSettings
    from kinosota_player.preferences import Preferences
    prefs = Preferences(QSettings(str(tmp_path / 'p.ini'), QSettings.Format.IniFormat))
    prefs.set_value('tv_bridge_enabled', 'true')
    monkeypatch.setattr(Window, 'tray_available', lambda self: False)
    w = _window_with_prefs(window, prefs)
    assert not w.tv_bridge.running and w.pages.currentIndex() != TV_PAGE
    w.signed_in({'username': 'viewer'})
    assert w.tv_bridge.running and w.tv.toggle.isChecked() and w.pages.currentIndex() != TV_PAGE
    assert w.tv.keepalive_timer.isActive() and w.tv.pin  # timers and the PIN came up with the server
    w.close()  # no tray: the window really closes and the bridge stops with it ...
    assert w.closed and not w.tv_bridge.running
    assert prefs.get_value('tv_bridge_enabled') == 'true'  # ... but closing is not the viewer switching it off
    w2 = _window_with_prefs(window, prefs)
    w2.signed_in({'username': 'viewer'})
    assert w2.tv_bridge.running  # next launch: port up again by itself
    w2.tv.toggle.setChecked(False)
    assert prefs.get_value('tv_bridge_enabled') == 'false' and not w2.tv_bridge.running
    w2._quitting = True
    w2.close()
    w3 = _window_with_prefs(window, prefs)
    w3.signed_in({'username': 'viewer'})
    assert not w3.tv_bridge.running  # switched off by the viewer: stays off
    w3._quitting = True
    w3.close()


def test_set_bridge_enabled_follows_the_server_even_when_the_checkbox_already_agrees(window):
    w = _signed_in_bridge_on(window)
    w.tv_bridge.stop()  # the server went down behind the UI: the box still shows «on»
    assert w.tv.toggle.isChecked() and not w.tv_bridge.running
    w.tv.set_bridge_enabled(True)
    assert w.tv_bridge.running and w.tv.status_timer.isActive() and w.tv.keepalive_timer.isActive()
    w.tv.toggle.blockSignals(True)
    w.tv.toggle.setChecked(False)  # the opposite drift: box «off», server still running
    w.tv.toggle.blockSignals(False)
    w.tv.set_bridge_enabled(False)
    assert not w.tv_bridge.running and not w.tv.keepalive_timer.isActive()
    assert w.tv_bridge.enabled_preference() is False
    w.tv.set_bridge_enabled(False)  # already off on both sides: nothing happens
    assert not w.tv_bridge.running


def test_a_busy_port_keeps_the_choice_unchecks_the_box_and_the_yellow_button_retries(window, monkeypatch):
    make, qt = window
    w = make('tok')
    w.tv.firewall_check = lambda **kw: firewall_module.FirewallStatus(state='prompt', title='t', detail='d')
    real_start = TvBridge.start
    busy = [True]

    def start(self):
        if busy[0]:
            raise OSError(98, 'Address already in use')
        return real_start(self)

    monkeypatch.setattr(TvBridge, 'start', start)
    w.tv.toggle.setChecked(True)
    assert not w.tv.toggle.isChecked() and not w.tv_bridge.running
    assert w.tv.fw_info.state == 'busy' and w.tv.fw_info.reason == 'port_busy'
    assert w.tv_bridge.enabled_preference() is True  # the viewer wants it on: the next launch tries again
    w.tv.refresh()  # the periodic refresh does not wipe the «busy» verdict
    assert w.tv.fw_info.reason == 'port_busy'
    busy[0] = False
    w.tv.primary_action()  # «Включить ТВ-мост»: the box is unchecked, so a real toggle starts the server
    assert w.tv_bridge.running and w.tv.toggle.isChecked() and w.tv.fw_info.state != 'busy'


def test_a_new_home_ip_runs_a_fresh_network_check(window):
    make, qt = window
    w = make('tok')
    ip = ['192.168.1.20']
    w.tv.lan_ip = lambda: ip[0]
    seen = []
    w.tv.firewall_check = lambda **kw: seen.append(kw) or firewall_module.FirewallStatus(state='prompt', title='t', detail='d')
    w.tv.toggle.setChecked(True)
    before = len(seen)
    assert w.tv.check_ip() is False and len(seen) == before  # same address: no new check
    ip[0] = '192.168.0.143'
    assert w.tv.check_ip() is True and len(seen) == before + 1  # a new address is probed again


def test_a_cancelled_fix_stays_not_green_and_the_button_is_usable_again(window):
    w = _signed_in_bridge_on(window)
    blocked = firewall_module.FirewallStatus(state='blocked', title='blocked', detail='d', can_fix=True,
                                             action_label='Открыть доступ для ТВ', reason='ufw_no_rule')
    checks = []
    w.tv.firewall_check = lambda **kw: checks.append(kw) or blocked
    w.tv.refresh_firewall(force=True)
    assert w.tv.fw_info.state == 'blocked' and not w.tv.fw_fix_button.isHidden()
    w.tv.firewall_fix = lambda **kw: (False, 'Действие отменено.')  # «Отмена» in pkexec / UAC / osascript
    before = len(checks)
    w.tv.fw_fix_button.click()
    assert len(checks) == before + 1  # re-checked right after the helper returned
    assert w.tv.fw_info.state == 'blocked' and w.tv.fw_fix_button.isEnabled() and not w.tv.fw_fixing
    assert 'отменено' in w.tv.message.text()

    def boom(**kw):
        raise RuntimeError('helper crashed')

    w.tv.firewall_fix = boom
    w.tv.fw_fix_button.click()
    assert w.tv.fw_fix_button.isEnabled() and not w.tv.fw_fixing  # no stuck grey button after a failure either
    ready = firewall_module.FirewallStatus(state='ready', title='ok', detail='d')
    w.tv.firewall_fix = lambda **kw: (True, '')
    w.tv.firewall_check = lambda **kw: checks.append(kw) or ready
    w.tv.fw_fix_button.click()
    assert w.tv.fw_info.state == 'ready' and w.tv.fw_fix_button.isHidden()


def test_no_phone_check_texts_and_no_bare_container_stylesheets_remain():
    root = Path(__file__).parents[1] / 'kinosota_player'
    for p in root.glob('*.py'):
        text = p.read_text(encoding='utf-8')
        low = text.lower()
        assert 'с телефона' not in low and 'на телефоне' not in low, p.name
        assert 'tv_probe_field' not in text and 'fw_probe_field' not in text and '_until_reached' not in text, p.name
        for rule in re.findall(r"setStyleSheet\(\s*'([^']*)'\s*\)", text):
            assert '{' in rule or not re.match(r'\s*background', rule), (p.name, rule)


# ── 0.4.0 TV portal parity (TZ_TV_PORTAL_PARITY_040) ─────────────────────────────────────────────────────

def _js_function(source, name):
    """Return `function name(...) { ... }` from tv-lite.js by brace matching (strings / comments are simple there)."""
    start = source.index('    function ' + name + '(')
    i = source.index('{', start)
    depth, quote = 0, ''
    while True:
        c = source[i]
        if quote:
            if c == '\\':
                i += 1
            elif c == quote:
                quote = ''
        elif c in '\'"':
            quote = c
        elif c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0:
                return source[start:i + 1]
        i += 1


def _run_js(tmp_path, prelude, names, body):
    source = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    script = tmp_path / 'parity.js'
    script.write_text('"use strict";\n' + prelude + '\n' + '\n'.join(_js_function(source, n) for n in names) + '\nvar out = {};\n' + body
                      + '\nconsole.log(JSON.stringify(out));\n', encoding='utf-8')
    result = subprocess.run([shutil.which('node'), str(script)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_040_left_menu_seam_icons_only_rail_and_kinoteka_item():
    css = (ASSETS / 'tv-lite.css').read_text(encoding='utf-8')
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    logo = css[css.index('.lite-logo {'):css.index('}', css.index('.lite-logo {'))]
    topbar = css[css.index('.lite-topbar {'):css.index('}', css.index('.lite-topbar {'))]
    viewport = css[css.index('.lite-viewport {'):css.index('}', css.index('.lite-viewport {'))]
    assert 'height: 60px' in logo and 'box-sizing: border-box' in logo
    assert 'height: 60px' in topbar and 'top: 60px' in viewport and 'height: 660px' in viewport
    label = css[css.index('.lite-menu-label {'):css.index('}', css.index('.lite-menu-label {'))]
    assert 'display: none' in label
    assert '.lite-sidebar.is-expanded .lite-menu-label { display: inline-block; }' in css
    assert '.lite-sidebar .wordmark { display: none; }' in css
    assert 'data-id="library"' in html and '>Кинотека<' in html
    # 0.4.13: the «Торренты» item became the [KINOSOTA | Торренты] portal switch right under the search
    assert "var MENU_ITEMS = ['search', 'portal', 'home', 'movies', 'series', 'genres', 'library', 'auth', 'exit'];" in js
    assert 'data-id="portal"' in html and 'data-id="torrents"' not in html
    assert html.index('data-id="search"') < html.index('data-id="portal"') < html.index('data-id="home"')
    assert html.index('data-id="genres"') < html.index('data-id="library"') < html.index('data-id="auth"')


def test_040_home_and_torrent_front_page_follow_the_site_order():
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    home = _js_function(js, 'loadHome')
    assert home.index("id: 'newest', title: 'Новинки на KINOSOTA'") < home.index('mergeHomeGenreCollections(home.by_genre')
    assert "buildHomeRows(state.hero, shelves, true)" in home and "'popular', title: 'Популярное'" not in home
    rows = _js_function(js, 'buildHomeRows')
    assert rows.index("state.rows.push({ id: 'hero'") < rows.index('renderQuickRow()') < rows.index('renderShelf(')
    torrents = _js_function(js, 'loadTorrentHome')
    assert torrents.index("title: 'Популярное'") < torrents.index("title: 'Новинки ' + NEW_RELEASE_YEAR") < torrents.index("title: 'Сериалы'")
    assert "loadTorrentHome();" in _js_function(js, 'switchView')


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_merge_home_genre_collections_matches_the_site(tmp_path):
    out = _run_js(tmp_path, '', ['mergeHomeGenreCollections'], '''
var rows = [
  { genre: { id: 1, slug: 'boevik', name: 'Боевик' }, movies: [{ id: 1 }, { id: 2 }] },
  { genre: { id: 9, slug: 'action', name: '  Боевик ' }, movies: [{ id: 2 }, { id: 3 }, { id: 3, type: 'series' }] },
  { genre: { id: 2, slug: 'komedija', name: 'Комедия' }, movies: [{ id: 4 }] }
];
var merged = mergeHomeGenreCollections(rows);
out.names = merged.map(function (r) { return r.genre.name + '/' + r.genre.slug; });
out.ids = merged[0].movies.map(function (m) { return (m.type || 'movie') + ':' + m.id; });
''')
    assert out['names'] == ['Боевик/boevik', 'Комедия/komedija']
    assert out['ids'] == ['movie:1', 'movie:2', 'movie:3', 'series:3']


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_poster_flag_toggles_kinoteka_with_put_and_delete(tmp_path):
    out = _run_js(tmp_path, '''
var calls = [], toasts = [], token = 'tok';
function readToken() { return token; }
function toast(t) { toasts.push(t); }
function addClass(n, c) { n.cls[c] = true; } function removeClass(n, c) { delete n.cls[c]; }
var det = { card: null }, state = { view: 'home', detailsOpen: false, mode: 'browse', rows: [] };
var pending = [];
var api = {
  favoriteAdd: function (k, id) { calls.push('PUT ' + k + ':' + id); return { then: function (ok) { pending.push(ok); return { 'catch': function () {} }; } }; },
  favoriteRemove: function (k, id) { calls.push('DELETE ' + k + ':' + id); return { then: function (ok) { pending.push(ok); return { 'catch': function () {} }; } }; }
};
var MEMBERSHIP_CHUNK = 60;
var libraryFlags = { nodes: {}, saved: {}, asked: {}, busy: {}, owner: 'tok' };
function renderWatchCard() {} function loadLibraryView() {}
''', ['refKey', 'detLibRef', 'libraryKeyOf', 'libraryRefOf', 'libraryOwnerCheck', 'setLibrarySaved', 'libraryChanged', 'toggleLibrary', 'toggleCardFlag'], '''
var node = { cls: {} };
libraryFlags.nodes['tv:1399'] = [node];
var card = { lib: libraryRefOf('tv', 1399) };
toggleCardFlag(card); out.on = !!node.cls['is-on']; pending.shift()();
toggleCardFlag(card); out.off = !node.cls['is-on']; pending.shift()();
token = ''; toggleCardFlag(card);
out.calls = calls; out.toasts = toasts; out.badRef = libraryRefOf('movie', 'abc');
''')
    assert out['calls'] == ['PUT tv:1399', 'DELETE tv:1399']
    assert out['on'] and out['off'] and out['badRef'] is None
    assert out['toasts'][:2] == ['Добавлено в Кинотеку', 'Убрано из Кинотеки']
    assert 'Войдите' in out['toasts'][2]


def test_040_flags_are_on_every_poster_and_gold_when_saved():
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    css = (ASSETS / 'tv-lite.css').read_text(encoding='utf-8')
    assert 'var flag = flagNode(card);' in _js_function(js, 'posterNode')
    assert "lib: catalogRefOf('movie', movie.id)" in js and "lib: catalogRefOf('series', series.id)" in js  # 0.4.1: TG = catalogue Kinoteka by UUID
    assert "lib: libraryRefOf(item.kind === 'tv' ? 'tv' : 'movie', item.tmdb_id)" in js
    assert '.lite-card-flag.is-on svg { fill: #ffce21; stroke: #ffce21; }' in css
    assert "if (code === 405 || (isOrsay && code === 21)) return 'flag';" in js
    assert "'/account/library?page=1&size=48'" in js


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_seeds_declension_quality_grid_and_und_language(tmp_path):
    out = _run_js(tmp_path, '''
var QUALITY_OTHER = 'Другое';
function qualityLabel(s) { return s.quality; }
function resolutionOf(label) { var m = /(\\d{3,4})p/.exec(label || ''); return m ? Number(m[1]) : (/4k/i.test(label) ? 2160 : 0); }
function langCodeOf(s) { return s.languages && s.languages.length ? s.languages[0] : null; }
function hasLang(s, code) { return (s.languages || []).indexOf(code) !== -1; }
''', ['seedsText', 'qualityBucket', 'matchLang', 'langOf'], '''
out.seeds = [0, 1, 2, 5, 11, 21, 22, 112, 124].map(seedsText);
out.q = ['2160p HDR', '4K', '1080p WEB-DL', '720p', '480p', 'DVDRip'].map(function (q) { return qualityBucket({ quality: q }); });
out.und = [matchLang({ languages: [] }, 'und'), matchLang({ languages: ['ru'] }, 'und'), langOf({ languages: [] }), langOf({ languages: ['en'] })];
''')
    assert out['seeds'] == ['0 сидов', '1 сид', '2 сида', '5 сидов', '11 сидов', '21 сид', '22 сида', '112 сидов', '124 сида']
    assert out['q'] == ['2160p', '2160p', '1080p', '720p', '480p', 'Другое']
    assert out['und'] == [True, False, 'und', 'en']


def test_040_details_unify_tg_and_torrent_and_prepare_on_watch():
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    html = (ASSETS / 'index.html').read_text(encoding='utf-8')
    card = _js_function(js, 'renderWatchCard')
    assert "var tgAudio = pillNode('Аудио', !!det.voice, false, iconNode('speaker', 18));" in card and "id: 'audio'" in card  # 0.4.2: TG «Аудио» is a live, focusable button
    assert "setText(ready, 'Готово к просмотру');" in card
    assert "'Готово: старт ' + sel.start_ms + ' мс'" in card and 'renderPrepBar();' in card
    play = _js_function(js, 'playSelected')
    assert 'torrentNeedsPreparation(det.selected)' in play and 'copy.audioPref' in play
    prep = _js_function(js, 'startTorrentPreparation')
    assert 'api.favoriteAdd(' in prep and 'api.torrentDiscover(kind, id)' in prep and 'api.torrentPrepare(sel.source_id)' in prep
    assert 'var PREP_POLL_MS = 2500;' in js
    assert 'id="lite-details-prep"' in html and 'id="lite-audio-modal"' in html
    # 0.4.13: the readiness line moved to section 2 (below the chevron); the preparation bar stays on screen 1
    assert html.index('id="lite-details-prep"') < html.index('id="lite-act-more"') < html.index('id="lite-details-more"') < html.index('id="lite-details-ready"')
    assert 'openAudioModal();' in _js_function(js, 'cycleAudio')


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_watched_episodes_grey_new_yellow_and_the_last_one_highlighted(tmp_path):
    out = _run_js(tmp_path, '''
var store = {};
var window = { localStorage: { getItem: function (k) { return k in store ? store[k] : null; }, setItem: function (k, v) { store[k] = v; } } };
var WATCHED_KEY = 'kinosota.tv.watched.v1', WATCHED_MAX_SERIES = 80;
''', ['seriesWatchKey', 'readWatchedMap', 'writeWatchedMap', 'watchedOf', 'noteEpisode', 'episodeStateClass', 'lastWatchedEpisode'], '''
var card = { play: { src: 'catalog', kind: 'series', id: '42' } };
noteEpisode(card, { season: 1, episode: 1 }, true);
noteEpisode(card, { season: 1, episode: 2 }, false);
var w = watchedOf(card);
out.states = [{ season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 1, episode: 3 }].map(function (e) { return episodeStateClass(w, e); });
out.last = lastWatchedEpisode(card, [{ season: 1, episode: 1 }, { season: 1, episode: 2 }]);
''')
    assert out['states'] == ['is-ep-seen', 'is-ep-last', 'is-ep-new']
    assert out['last'] == {'season': 1, 'episode': 2}


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_orsay_audio_streams_fall_back_to_plugin_execute(tmp_path):
    out = _run_js(tmp_path, '''
var executed = [];
var nativeSession = { kind: 'orsay', av: { }, plugin: { Execute: function (name, a, b) { executed.push([name, a, b === undefined ? null : b]); return name === 'GetTotalNumOfStreamID' ? 2 : 1; } } };
''', ['orsayStreamCaller'], '''
var call = orsayStreamCaller();
out.total = call('GetTotalNumOfStreamID', 1);
out.set = call('SetStreamID', 1, 1);
out.executed = executed;
nativeSession.av = { getTotalNumOfStreamID: function () { return 3; } };
out.avFirst = orsayStreamCaller()('GetTotalNumOfStreamID', 1);
''')
    assert out['total'] == 2 and out['set'] == 1 and out['avFirst'] == 3
    assert out['executed'] == [['GetTotalNumOfStreamID', 1, None], ['SetStreamID', 1, 1]]


def test_040_rendering_start_rereads_tracks_and_applies_the_audio_choice():
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    assert 'rereadTracksOnRendering();' in _js_function(js, 'markFrame')
    assert 'applyAudioPreference();' in _js_function(js, 'readEngineTracks')
    assert 'selectEngineTrack(target)' in _js_function(js, 'applyAudioPreference')


@pytest.mark.skipif(not shutil.which('node'), reason='node is not installed')
def test_040_runtime_home_by_genre_flags_membership_and_the_yellow_key():
    """Boots the real tv-lite.js: merged by_genre shelves get Кинотека flags in one membership call; yellow = PUT."""
    fixture = Path(__file__).parent / 'fixtures' / 'tv_lite_runtime.js'
    result = subprocess.run([shutil.which('node'), str(fixture), str(ASSETS / 'tv-lite.js'), '1', 'bridge', '', 'stored', 'portal'],
                            capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout.strip().splitlines()[-1])
    assert report['bootError'] == ''
    # 0.4.1: «Главная» is Telegram: the hero is a catalogue title, flags live in the catalogue Kinoteka by UUID, no torrent request at all
    assert report['membership'] == ['movie:11111111-1111-4111-8111-111111111111,movie:22222222-2222-4222-8222-222222222222,series:33333333-3333-4333-8333-333333333333']
    assert report['flagRequests'] == ['PUT catalog/movie/11111111-1111-4111-8111-111111111111']
    assert report['torrentRequests'] == []


def test_040_details_reset_clears_previous_voice_and_prep_poll():
    js = (ASSETS / 'tv-lite.js').read_text(encoding='utf-8')
    opened = _js_function(js, 'openDetailsModal')
    for needle in ('stopPrepPoll();', 'det.audioTrack = null;', "det.voice = '';"):
        assert needle in opened
    assert "det.voice = '';" in _js_function(js, 'selectQuality')
    assert "det.voice = '';" in _js_function(js, 'selectLang')


# ---------------- Telegram-catalogue Kinoteka (source=catalog) through the bridge ----------------
CATALOG_ID = '123e4567-e89b-42d3-a456-426614174000'
CATALOG_CALLS = (
    ('GET', 'account/library?source=catalog&page=1&size=24&kind=series'),
    ('GET', 'account/library/membership?source=catalog&keys=movie:%s,series:%s' % (CATALOG_ID, CATALOG_ID)),
    ('PUT', 'account/library/catalog/movie/%s' % CATALOG_ID),
    ('DELETE', 'account/library/catalog/series/%s' % CATALOG_ID),
)


def test_catalogue_kinoteka_needs_a_player_session_and_nothing_goes_upstream_without_it(rig):
    bridge, up = rig('')
    bridge.start()
    for method, path in CATALOG_CALLS:
        status, _, body = call(bridge, method, '/tv/%s/api/v1/%s' % (bridge.key, path), body={} if method == 'PUT' else None, headers={'Authorization': 'Bearer forged'})
        assert status == 401 and 'detail' in json.loads(body), path
    assert up.requests == []


def test_catalogue_kinoteka_is_proxied_with_exact_method_path_query_and_the_pc_token(rig):
    bridge, up = rig('SESSION-SECRET')
    up.routes.append((lambda r: r.url.path == '/api/v1/account/library', httpx.Response(200, json={
        'source': 'catalog', 'total': 1, 'counts': {'movie': 0, 'series': 1},
        'items': [{'id': CATALOG_ID, 'type': 'series', 'title': 'TG', 'poster': '/media/p/1.jpg', 'poster_url': '/api/v1/poster/abc', 'access_token': 'LEAK'}]})))
    up.routes.append((lambda r: r.url.path == '/api/v1/account/library/membership', httpx.Response(200, json={'saved': ['movie:' + CATALOG_ID]})))
    up.routes.append((lambda r: r.url.path.startswith('/api/v1/account/library/catalog/') and r.method == 'PUT', httpx.Response(200, json={'saved': True})))
    up.routes.append((lambda r: r.url.path.startswith('/api/v1/account/library/catalog/') and r.method == 'DELETE', httpx.Response(200, json={'saved': False})))
    bridge.start()
    k = bridge.key
    results = []
    for method, path in CATALOG_CALLS:
        results.append(call(bridge, method, '/tv/%s/api/v1/%s' % (k, path), body={} if method == 'PUT' else None, headers={'Authorization': 'Bearer FROM-TV', 'Origin': 'http://evil'}))
        assert results[-1][0] == 200, path
    sent = {(r.method, r.url.path): r for r in up.requests}
    listing = sent[('GET', '/api/v1/account/library')]
    # 0.4.6: the Telegram-catalogue Kinoteka also carries the Full HD frame ceiling.
    assert dict(listing.url.params) == {'source': 'catalog', 'page': '1', 'size': '24', 'kind': 'series',
                                        'max_width': '1920', 'max_height': '1080'}
    assert sent[('GET', '/api/v1/account/library/membership')].url.params['source'] == 'catalog'
    assert ('PUT', '/api/v1/account/library/catalog/movie/' + CATALOG_ID) in sent
    assert ('DELETE', '/api/v1/account/library/catalog/series/' + CATALOG_ID) in sent
    for request in up.requests:
        assert request.headers['authorization'] == 'Bearer SESSION-SECRET'
        assert 'origin' not in request.headers and 'cookie' not in request.headers
    assert as_json(results[2]) == {'saved': True} and as_json(results[3]) == {'saved': False}
    assert as_json(results[1]) == {'saved': ['movie:' + CATALOG_ID]}
    text = results[0][2].decode('utf-8')
    data = json.loads(text)
    assert data['counts'] == {'movie': 0, 'series': 1}
    item = data['items'][0]
    assert 'access_token' not in item and 'SESSION-SECRET' not in text
    assert item['poster'].startswith('/tv/%s/media/' % k) and item['poster_url'].startswith('/tv/%s/media/' % k)
    assert 'watch.scenrix.com' not in text


def test_catalogue_kinoteka_paths_stay_inside_the_allow_list(rig):
    bridge, up = rig('SESSION-SECRET')
    bridge.start()
    k = bridge.key
    for bad in ('account/library/catalog/../../auth/me', 'account/library/catalog/movie/%2e%2e', 'account/librarian/catalog/movie/' + CATALOG_ID, 'account/billing/catalog/movie/' + CATALOG_ID):
        status, _, _ = call(bridge, 'PUT', '/tv/%s/api/v1/%s' % (k, bad), body={})
        assert status in (404, 400), bad
    assert up.requests == []


# ---------------- 0.4.7 (TZ 057): ?a=N variant of a registered film ----------------
def test_047_media_variant_registers_the_node_stream_with_a_n_under_a_new_opaque_id(rig):
    bridge, up = rig('tok')
    seen = []
    film_upstream(up, seen)
    bridge.start()
    k = bridge.key
    media_id = bridge.registry.register(NODE + '/stream/film?token=SIGNED&a=3')
    bridge.remember_media_role(media_id, 'film')
    status, _, data = call(bridge, 'POST', '/tv/%s/api/v1/bridge/media-variant' % k, body={'media_id': media_id, 'a': 2}, headers=TV)
    assert status == 200
    reply = json.loads(data.decode('utf-8'))
    variant_path = reply['video_url']
    assert variant_path.startswith('/tv/%s/media/' % k) and 'http' not in variant_path and 'SIGNED' not in variant_path
    variant_id = variant_path.rsplit('/', 1)[1]
    assert variant_id != media_id and bridge.media_role(variant_id) == 'film'
    upstream = bridge.registry.lookup(variant_id)
    assert upstream.startswith(NODE + '/stream/film?') and 'token=SIGNED' in upstream and upstream.count('a=') == 1 and upstream.endswith('a=2')
    status, headers, body = call(bridge, 'GET', variant_path, headers={'Range': 'bytes=0-99'})
    assert status == 206 and body == FILM[:100] and 'a=2' in str(seen[-1].url)
    # a=1 is the file as it is (no a=), the warm head of the base id stays valid
    reply1 = as_json(call(bridge, 'POST', '/tv/%s/api/v1/bridge/media-variant' % k, body={'media_id': media_id, 'a': 1}, headers=TV))
    assert 'a=' not in bridge.registry.lookup(reply1['video_url'].rsplit('/', 1)[1])
    events = [e['e'] for e in as_json(call(bridge, 'GET', '/tv/%s/api/v1/bridge/diag' % k, headers=TV))['events']]
    assert 'media_variant' in events


def test_047_media_variant_refuses_anything_but_a_registered_node_stream(rig):
    bridge, up = rig('tok')
    bridge.start()
    k = bridge.key
    path = '/tv/%s/api/v1/bridge/media-variant' % k
    film = bridge.registry.register(NODE + '/stream/film')
    poster = bridge.registry.register(NODE + '/files/poster.jpg')
    assert poster and film
    assert call(bridge, 'POST', path, body={'media_id': 'nope', 'a': 2}, headers=TV)[0] == 404
    assert call(bridge, 'POST', path, body={'media_id': poster, 'a': 2}, headers=TV)[0] == 409
    for bad in (0, -1, 33, 'x', None, 2.5e9):
        assert call(bridge, 'POST', path, body={'media_id': film, 'a': bad}, headers=TV)[0] == 409
    assert call(bridge, 'POST', path, body={'media_id': film, 'a': 2})[0] in (401, 403)
    assert not [r for r in up.requests if r.url.host == 'tg-node-1.scenrix.com']


def test_047_media_audio_variant_helper():
    from kinosota_player.tv_bridge import media_audio_variant
    assert media_audio_variant(NODE + '/stream/abc', 2) == NODE + '/stream/abc?a=2'
    assert media_audio_variant(NODE + '/stream/abc?exp=1&sig=z&a=4', '3') == NODE + '/stream/abc?exp=1&sig=z&a=3'
    assert media_audio_variant(NODE + '/stream/abc?a=4#x', 1) == NODE + '/stream/abc'
    assert media_audio_variant('http://tg-node-1.scenrix.com/stream/abc', 2) is None
    assert media_audio_variant(NODE + '/stream/abc/extra', 2) is None
    assert media_audio_variant(NODE + '/files/abc', 2) is None
    assert media_audio_variant(NODE + '/stream/abc', 0) is None and media_audio_variant(NODE + '/stream/abc', 33) is None


def test_047_media_upstream_read_timeout_covers_a_cold_torrent_range():
    src = (ASSETS.parent.parent / 'tv_bridge.py').read_text(encoding='utf-8')
    assert bridge_module.MEDIA_READ_TIMEOUT >= 60
    assert 'timeout=httpx.Timeout(30.0, connect=10.0, read=MEDIA_READ_TIMEOUT)' in src
