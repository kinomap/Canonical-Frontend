"""Local LAN HTTP bridge for legacy Smart TVs (Samsung Orsay and alike) inside KINOSOTA Player.

Media Node (TLS 1.2/1.3) -> this PC (authorised session, httpx stream) -> plain HTTP in the home LAN -> TV.

ZERO MEDIA ON VPS1/VPS2 stays intact: media bytes travel Media Node -> user's PC -> TV only. The bridge
* listens only while the user switched it on (nothing is opened at import or in tests);
* needs the short per-install key in every URL (``/tv/<key>/...``), any other request is a bare 404;
* never lets the account token, a Media Node URL or a signed ticket reach the LAN: API answers are rewritten
  so every media / image URL becomes ``/tv/<key>/media/<opaque id>``; the PC adds the session itself;
* registers an upstream URL only when it is a public ``https://`` URL (no http, file, localhost, loopback,
  link-local, RFC1918 ...);
* streams in 64 KiB chunks, forwards ``Range`` and the node's 200/206, writes nothing to disk and drops the
  upstream response the moment the TV disconnects or the bridge stops.
"""
import ipaddress, json, re, secrets, socket, socketserver, sys, threading, time
from http.cookiejar import DefaultCookiePolicy
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit
import httpx
import hmac
from . import __version__
from .tv_buffer import DiagLog, MediaBuffer, WARM_LIMITS

DEFAULT_PORT = 18470
# One short host for every TV (Media Station X adds /msx/start.json itself); the Launcher there serves the code screen.
MSX_START_PARAMETER = 'www.kinosota.devs.surf'
PIN_REFRESH_MARGIN = 5
PIN_FAIL_LIMIT = 5      # wrong codes per LAN client per window
PIN_FAIL_TOTAL = 20     # wrong codes from everybody per window
PIN_FAIL_WINDOW = 60.0
PORT_SCAN = 20
CHUNK = 64 * 1024
TAIL_ATTEMPTS = 4          # _serve_tail: the node is asked again on a transient answer before the first byte is sent
TAIL_RETRY_DELAY = 0.35
TAIL_TRANSIENT = (408, 425, 429, 500, 502, 503, 504)
MEDIA_REGISTRY_LIMIT = 2000
MAX_BODY = 1024 * 1024
MAX_API_BYTES = 8 * 1024 * 1024
TV_MAX_WIDTH, TV_MAX_HEIGHT = 1920, 1080
CONFIRMED_TTL = 600.0  # a freshly confirmed TV may fetch its token once more (the URL fragment can get lost)
PLAYBACK_GRACE = 120.0  # a playback session without traffic still counts as playing for this long
ASSETS = Path(__file__).parent / 'assets' / 'tv_lite'
ASSET_TYPES = {
    'index.html': 'text/html; charset=utf-8', 'tv-lite.js': 'application/javascript; charset=utf-8',
    'tv-lite.css': 'text/css; charset=utf-8', 'kinosota-icon.svg': 'image/svg+xml',
    # 0.4.13: the 3D bee of the sidebar / details head and the honeycomb background (Orsay-safe PNG / baseline JPEG)
    'mascot.png': 'image/png', 'bg-soti.jpg': 'image/jpeg',
}
# The only API areas the TV portal needs. Everything else (auth, pairing, billing, admin ...) is not reachable.
# 0.4.13: 'account/history' — the «Продолжить просмотр» shelf reads the viewing history of TG films (protected: 'account').
ALLOWED_API = ('movies', 'series', 'torrents', 'search', 'genres', 'playback', 'series_playback', 'cinema', 'ads', 'account/library', 'account/history', 'poster', 'desktop/tv-bridge/local-pair', 'desktop/tv-bridge/confirm-claim', 'desktop/tv-bridge/resume')
# Without a signed-in player session these answer 401 right here and nothing is sent to the server.
PROTECTED_API = ('playback', 'series_playback', 'account', 'ads', 'torrents/playback-ticket', 'torrents/sources', 'desktop/tv-bridge/local-pair', 'desktop/tv-bridge/confirm-claim', 'desktop/tv-bridge/resume')
TV_POST_PATHS = ('playback/start', 'series_playback/start', 'torrents/playback-ticket')
# 0.4.6: Telegram-catalogue lists the TV reads. The TV reaches the API with the PC player's User-Agent, so the server
# can only tell an Orsay TV apart by an explicit frame ceiling: the bridge always adds max_width/max_height here and
# the lists then skip titles without a <= 1920x1080 Telegram source. Torrent lists (torrents/...) are not touched.
TV_CATALOG_GET_RE = re.compile(r'^(?:movies|movies/home|genres/[^/]+|search|series|series/[^/]+|account/library)$')
# Watching needs a TV slot of the account (max 2 TVs): the TV's token (X-TV-Token) is required here and handed to the
# server as X-TV-Device-Token; without it the bridge answers 403 itself and nothing is started.
TV_TOKEN_RE = re.compile(r'^[A-Za-z0-9_.\-]{20,2048}$')
PAIRING_REQUIRED = {'code': 'TV_PAIRING_REQUIRED', 'message': 'Этот телевизор не привязан к аккаунту. Подключите его по коду из KINOSOTA Player.'}
MSX_PATHS = ('/msx/start.json', '/msx/content.json')
SECRET_KEYS = {'access_token', 'refresh_token', 'password'}
RANGE_RE = re.compile(r'^bytes=\d*-\d*(,\d*-\d*){0,4}$')
HOST_RE = re.compile(r'^[A-Za-z0-9.\-]{1,253}(:\d{1,5})?$|^\[[0-9A-Fa-f:]{2,45}\](:\d{1,5})?$')
URL_RE = re.compile(r'^[A-Za-z][A-Za-z0-9+.\-]*://\S+$')
KEY_RE = re.compile(r'^[A-Za-z0-9_\-]{6,40}$')


def _resolve_hostname_addrs(timeout=0.5):
    resolve = socket.getaddrinfo
    hostname = socket.gethostname()
    found = []

    def worker():
        try:
            found.extend(resolve(hostname, None, socket.AF_INET))
        except OSError:
            pass

    thread = threading.Thread(target=worker, name='kinosota-lan-dns', daemon=True)
    thread.start()
    thread.join(timeout)
    return list(found)


_VPN_IFACE_RE = re.compile(r'^(tun|tap|wg|ppp|utun|ipsec|tailscale|zt|nordlynx|proton|mullvad|gpd|cscotun|vpn|ham|nebula|outline|wt\d)', re.I)
_VIRTUAL_IFACE_RE = re.compile(r'^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|lxd|cni|flannel|podman|kube|cali|vnet|awdl|llw|anpi|bridge\d|vethernet)', re.I)
_HOME_NETWORKS = tuple(ipaddress.ip_network(n) for n in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'))


def interface_kind(name):
    """physical | vpn | virtual | loopback for an interface name (Linux / macOS naming)."""
    name = str(name or '')
    if name == 'lo' or name.startswith('lo0') or name.lower().startswith('loopback'):
        return 'loopback'
    if _VPN_IFACE_RE.match(name):
        return 'vpn'
    if _VIRTUAL_IFACE_RE.match(name):
        return 'virtual'
    return 'physical'


def is_home_address(address):
    try:
        ip = ipaddress.ip_address(str(address or '').split('%')[0])
    except ValueError:
        return False
    return ip.version == 4 and any(ip in net for net in _HOME_NETWORKS)


def _parse_ip_addr(text):
    """`ip -o -4 addr show` -> [(name, ipv4)]."""
    items = []
    for line in str(text or '').splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[2] == 'inet':
            items.append((parts[1].split('@')[0], parts[3].split('/')[0]))
    return items


def _parse_ifconfig(text):
    """macOS / BSD `ifconfig` -> [(name, ipv4)]."""
    items, current = [], ''
    for line in str(text or '').splitlines():
        if line and not line[0].isspace() and ':' in line:
            current = line.split(':', 1)[0]
            continue
        parts = line.split()
        if current and len(parts) >= 2 and parts[0] == 'inet':
            items.append((current, parts[1]))
    return items


def list_ipv4_interfaces(run=None):
    """[(interface, ipv4)] of this PC, best effort and fast; [] when the OS has no cheap answer (Windows: see firewall)."""
    import subprocess
    run = run or (lambda argv: subprocess.run(argv, capture_output=True, text=True, timeout=1.0, check=False))
    try:
        if sys.platform.startswith('linux'):
            return _parse_ip_addr(run(['ip', '-o', '-4', 'addr', 'show']).stdout)
        if sys.platform == 'darwin':
            return _parse_ifconfig(run(['/sbin/ifconfig']).stdout)
    except (OSError, subprocess.SubprocessError, AttributeError):
        pass
    return []


def _prefer_home_interface(address, interfaces):
    """A full-tunnel VPN owns the default route, so the UDP trick returns the VPN address: prefer the real home LAN."""
    owner = next((name for name, ip in interfaces if ip == address), '')
    if not owner or interface_kind(owner) == 'physical':
        return address
    for name, ip in interfaces:
        if interface_kind(name) == 'physical' and is_home_address(ip):
            return ip
    return address


def get_lan_ip(dns_timeout=0.5, interfaces=None):
    """This PC's LAN IPv4. A UDP "connect" only selects the outgoing interface: no packet is sent."""
    for peer in (('10.254.254.254', 1), ('192.168.254.254', 1), ('172.31.254.254', 1)):
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.settimeout(0.2)
            probe.connect(peer)
            address = probe.getsockname()[0]
            if address and not address.startswith(('127.', '0.', '169.254.')):
                return _prefer_home_interface(address, list_ipv4_interfaces() if interfaces is None else interfaces)
        except OSError:
            pass
        finally:
            probe.close()
    try:
        for info in _resolve_hostname_addrs(dns_timeout):
            address = info[4][0]
            if not address.startswith(('127.', '0.', '169.254.')):
                return address
    except OSError:
        pass
    return '127.0.0.1'


def network_snapshot(lan_ip=None, interfaces=None):
    """Which interface owns the address shown to the TV, and which VPN adapters are up."""
    items = list_ipv4_interfaces() if interfaces is None else list(interfaces)
    ip = lan_ip or get_lan_ip(interfaces=items)
    owner = next((name for name, address in items if address == ip), '')
    return {
        'lan_ip': ip,
        'interface': owner,
        'kind': interface_kind(owner) if owner else '',
        'vpn': sorted({name for name, _ in items if interface_kind(name) == 'vpn'}),
        'private': is_home_address(ip),
    }


def _probe_one(client, host, port):
    try:
        response = client.get('http://%s:%d/msx/start.json' % (host, port),
                              headers={'Accept': 'application/json', 'User-Agent': 'KINOSOTA-Bridge-Probe/' + __version__})
    except httpx.ConnectError:
        return 'refused'
    except httpx.TimeoutException:
        return 'timeout'
    except httpx.HTTPError:
        return 'error'
    try:
        body = response.json() if response.status_code == 200 else None
    except ValueError:
        body = None
    return 'ok' if isinstance(body, dict) and body.get('name') == 'KINOSOTA' else 'foreign'


def probe_bridge_connectivity(port, lan_ip, *, timeout=1.5, transport=None):
    """Live self-check of the bridge: GET /msx/start.json on 127.0.0.1 and on LAN_IP, never through a proxy.
    Codes: ok | refused | timeout | foreign (another program answers) | error | skipped."""
    result = {'lan_ip': str(lan_ip or ''), 'loopback': 'skipped', 'lan': 'skipped'}
    with httpx.Client(trust_env=False, timeout=httpx.Timeout(timeout), follow_redirects=False, transport=transport) as client:
        result['loopback'] = _probe_one(client, '127.0.0.1', int(port))
        if lan_ip and not str(lan_ip).startswith('127.'):
            result['lan'] = _probe_one(client, str(lan_ip), int(port))
    return result


def _public_address(address):
    try:
        ip = ipaddress.ip_address(address.split('%')[0])
    except ValueError:
        return False
    if getattr(ip, 'ipv4_mapped', None):
        ip = ip.ipv4_mapped
    return ip.is_global and not (ip.is_multicast or ip.is_unspecified)


class UpstreamPolicy:
    """SSRF filter for every URL the bridge may fetch on behalf of the TV."""

    def __init__(self, resolver=None, ttl=300.0, clock=time.monotonic):
        self.resolver = resolver or self._resolve
        self.ttl = ttl
        self.clock = clock
        self.cache = {}
        self.lock = threading.Lock()

    @staticmethod
    def _resolve(host):
        return [info[4][0] for info in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)]

    def allowed(self, url):
        if not isinstance(url, str) or not url or len(url) > 4096 or any(ord(c) <= 32 or ord(c) == 127 for c in url):
            return False
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            return False
        if parts.scheme != 'https' or parts.username is not None or parts.password is not None or parts.fragment:
            return False
        host = (parts.hostname or '').lower().rstrip('.')
        if not host or port == 0:
            return False
        try:
            ipaddress.ip_address(host)
            return _public_address(host)  # a literal address must itself be public
        except ValueError:
            pass
        if host == 'localhost' or '.' not in host or host.endswith(('.localhost', '.local', '.internal', '.lan', '.home', '.localdomain')):
            return False
        return self._host_is_public(host)

    def _host_is_public(self, host):
        now = self.clock()
        with self.lock:
            cached = self.cache.get(host)
            if cached and now - cached[0] < self.ttl:
                return cached[1]
        try:
            addresses = list(self.resolver(host))
            verdict = all(_public_address(a) for a in addresses) if addresses else True
        except OSError:
            verdict = True  # unresolvable now: the connection itself will fail, nothing internal is reachable
        with self.lock:
            self.cache[host] = (now, verdict)
        return verdict


# 0.4.7 (TZ 057): the Media Node's audio choice ``?a=N`` (2.2.0: the same file with audio track N first).
NODE_STREAM_PATH_RE = re.compile(r'/stream/[^/?#]+/?$')
MEDIA_VARIANT_MAX_TRACK = 32
# 0.4.7: a far jump of the TV re-opens the film with a cold Range; a torrent can need longer than the default
# 30 s read timeout for the first bytes of an unseeded piece (connect stays 10 s).
# 0.4.9 (TZ playback-resilience-all-players): above the torrent node's own 120 s piece-stall window, so the bridge
# never cuts a stream the node is still waiting for.
MEDIA_READ_TIMEOUT = 135.0
# 0.4.9: when the node connection breaks in the middle of a body, the rest is asked with Range and spliced into
# the same TV answer (only an exact continuation of the same file: start byte, total size and ETag must match).
MEDIA_RESUME_ATTEMPTS = 4
MEDIA_RESUME_BACKOFF_S = (0.5, 1.0, 2.0, 4.0)
MEDIA_RESUME_WINDOW_S = 300.0             # Per TV request, after the last progress.
MEDIA_RESUME_PROGRESS = 8 * 1024 * 1024   # This many bytes after a resume: its attempts are given back.
CONTENT_RANGE_RE = re.compile(r'^bytes (\d+)-(\d+)/(\d+|\*)$')


def _body_span(status, headers):
    """(first byte, last byte, total or None) the node promised in its answer; None when the length is unknown."""
    if status == 206:
        match = CONTENT_RANGE_RE.match((headers.get('content-range') or '').strip())
        if not match:
            return None
        first, last = int(match.group(1)), int(match.group(2))
        total = None if match.group(3) == '*' else int(match.group(3))
        return (first, last, total) if last >= first else None
    if status == 200:
        try:
            length = int(headers.get('content-length'))
        except (TypeError, ValueError):
            return None
        return (0, length - 1, length) if length > 0 else None
    return None


def media_audio_variant(url, ordinal):
    """``url`` of a Media Node ``/stream/<id>`` with ``a=N`` (``N`` 1-based; 1 = the file as it is, no ``a``).
    None for any other upstream or an ``N`` out of range, so the bridge never invents URLs elsewhere."""
    try:
        number = int(ordinal)
    except (TypeError, ValueError):
        return None
    if number < 1 or number > MEDIA_VARIANT_MAX_TRACK or not isinstance(url, str):
        return None
    parts = urlsplit(url)
    if parts.scheme != 'https' or not parts.netloc or not NODE_STREAM_PATH_RE.search(parts.path or ''):
        return None
    items = [(key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True) if key != 'a']
    if number > 1:
        items.append(('a', str(number)))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(items), ''))


class MediaRegistry:
    """In-memory ``opaque id -> upstream url`` map (LRU, one id per url)."""

    def __init__(self, policy, limit=MEDIA_REGISTRY_LIMIT):
        self.policy = policy
        self.limit = limit
        self.by_id = OrderedDict()
        self.by_url = {}
        self.local = {}   # opaque id -> (Path, content type): files that already live on this PC (the cached intro)
        self.lock = threading.Lock()

    def register(self, url):
        """The opaque id, or None when the URL is not a public https URL."""
        if not self.policy.allowed(url):
            return None
        with self.lock:
            known = self.by_url.get(url)
            if known:
                self.by_id.move_to_end(known)
                return known
            media_id = secrets.token_urlsafe(12)
            self.by_id[media_id] = url
            self.by_url[url] = media_id
            while len(self.by_id) > self.limit:
                old_id, old_url = self.by_id.popitem(last=False)
                self.by_url.pop(old_url, None)
            return media_id

    def lookup(self, media_id):
        with self.lock:
            url = self.by_id.get(media_id)
            if url:
                self.by_id.move_to_end(media_id)
            return url

    def register_local(self, path, content_type='video/mp4'):
        with self.lock:
            for media_id, (known, _kind) in self.local.items():
                if known == path:
                    return media_id
            if len(self.local) >= 8:
                self.local.pop(next(iter(self.local)))
            media_id = secrets.token_urlsafe(12)
            self.local[media_id] = (path, content_type)
            return media_id

    def lookup_local(self, media_id):
        with self.lock:
            return self.local.get(media_id)

    def clear(self):
        with self.lock:
            self.by_id.clear()
            self.by_url.clear()
            self.local.clear()

    def __len__(self):
        return len(self.by_id)


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = sys.platform != 'win32'
    request_queue_size = 32

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        # Skip HTTPServer.server_bind()'s socket.getfqdn('0.0.0.0'): on macOS reverse DNS blocks 30-60s per bind.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host or '127.0.0.1'
        self.server_port = port


class TvBridge:
    """Owns the HTTP server, the key, the media registry and the activity counters."""

    def __init__(self, api, store=None, transport=None, resolver=None, clock=time.monotonic, intro=None):
        self.api = api
        self.intro = intro   # IntroSource: the already cached intro is served from this PC
        self.buffer = MediaBuffer(self)
        self.diag = DiagLog()
        self._media_roles = OrderedDict()   # media id -> warm role ('ad' / 'film') for the bridge HTTP log
        self._media_upstream_status = OrderedDict()   # 0.4.16: media id -> last upstream HTTP status (e.g. 401/403)
        self._lock_pin = threading.Lock()
        self._pin = ''
        self._pin_used = False
        self._pin_fails = []
        self.store = store
        self.transport = transport
        self.clock = clock
        self.policy = UpstreamPolicy(resolver=resolver)
        self.registry = MediaRegistry(self.policy)
        self.server = None
        self.thread = None
        self.port = 0
        self._key = ''
        self._lock = threading.RLock()
        self._streams = set()
        self._drop_epoch = 0   # 0.4.9: bumped by drop_streams(); a deliberately dropped body is never resumed.
        self._images = set()  # open transfers that are pictures: cancellable and counted, but never "playing"
        self._stream_sockets = {}
        self._requests = 0
        self._external_requests = 0
        self._last_contact = None  # (wall clock seconds, LAN client ip) of the latest request from another device
        self._confirmed = {}
        self._playback_until = 0.0
        self._http = None

    # ----- settings -----
    def _load(self, name, default=''):
        if self.store is not None:
            try:
                value = self.store.get_value(name, default)
                return default if value is None else str(value)
            except Exception:
                return default
        return default

    def _save(self, name, value):
        if self.store is not None:
            try:
                self.store.set_value(name, value)
            except Exception:
                pass

    # 0.3.8: the switch survives a restart. Only the user's choice changes it (switch, tray «Остановить»), never a crash.
    def enabled_preference(self):
        return str(self._load('tv_bridge_enabled', '') or '').strip().lower() in ('1', 'true', 'yes', 'on')

    def remember_enabled(self, enabled):
        self._save('tv_bridge_enabled', 'true' if enabled else 'false')

    @property
    def key(self):
        with self._lock:
            if not self._key:
                stored = self._load('tv_bridge_key')
                self._key = stored if KEY_RE.match(stored or '') else self._new_key()
                if self._key != stored:
                    self._save('tv_bridge_key', self._key)
            return self._key

    @staticmethod
    def _new_key():
        return secrets.token_urlsafe(9)  # 12 URL-safe characters

    def reset_key(self):
        """New key; transfers made under the old one are cut and the old media ids are forgotten."""
        with self._lock:
            self._key = self._new_key()
            self._save('tv_bridge_key', self._key)
        self.drop_streams()
        self.registry.clear()
        with self._lock:
            self._playback_until = 0.0
            self._external_requests = 0
        return self._key

    def preferred_port(self):
        try:
            value = int(self._load('tv_bridge_port', str(DEFAULT_PORT)))
        except ValueError:
            value = DEFAULT_PORT
        return value if 1024 <= value <= 65535 else DEFAULT_PORT

    # ----- lifecycle -----
    @property
    def running(self):
        return self.server is not None

    def start(self):
        with self._lock:
            if self.server is not None:
                return self.port
            self._external_requests = 0
            self.key  # noqa: B018  (create and persist the key before the first request)
            preferred = self.preferred_port()
            candidates = [preferred + i for i in range(PORT_SCAN) if preferred + i <= 65535] + [0]
            last_error = None
            for port in candidates:
                try:
                    server = _Server(('0.0.0.0', port), _make_handler(self))
                except OSError as error:
                    last_error = error
                    continue
                self.server = server
                self.port = server.server_address[1]
                break
            else:
                raise last_error or OSError('No free port for the TV bridge')
            kwargs = {'follow_redirects': False, 'timeout': httpx.Timeout(30.0, connect=10.0), 'headers': {'User-Agent': 'KINOSOTA-Player/' + __version__}}
            self._http = httpx.Client(transport=self.transport, **kwargs)
            self._http.cookies.jar.set_policy(DefaultCookiePolicy(allowed_domains=[]))  # no cookie jar: nothing is replayed between TV requests
            self._save('tv_bridge_port', self.port)
            self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.05}, name='kinosota-tv-bridge', daemon=True)
            self.thread.start()
            return self.port

    def stop(self):
        with self._lock:
            server, thread, http = self.server, self.thread, self._http
            self.server = self.thread = self._http = None
            self._playback_until = 0.0
            self._external_requests = 0
        self.drop_streams()
        if server is not None:
            server.shutdown()
            server.server_close()
        if thread is not None:
            thread.join(timeout=3)
        if http is not None:
            http.close()
        self.registry.clear()

    # ----- activity -----
    def _open_stream(self, response, image=False, sock=None):
        with self._lock:
            self._streams.add(response)
            if image:
                self._images.add(response)
            if sock is not None:
                self._stream_sockets[response] = sock

    def _close_stream(self, response, abort=False):
        with self._lock:
            self._streams.discard(response)
            self._images.discard(response)
            sock = self._stream_sockets.pop(response, None)
        try:
            response.close()
        except Exception:
            pass
        if abort and sock is not None:
            # Wake up a handler thread blocked in a full LAN socket send buffer so server_close() never hangs.
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def drop_streams(self):
        """Cancel every running media transfer and free the RAM pre-fetch (sign-out, key reset, stop)."""
        self.buffer.clear()
        with self._lock_pin:
            self._media_upstream_status.clear()
        with self._lock:
            self._drop_epoch += 1
            streams = list(self._streams)
        for response in streams:
            self._close_stream(response, abort=True)

    def localize_intro(self, parsed, data):
        """Answer of ``cinema/intro`` with the clip, its poster and its still served from this PC when the player cached them."""
        if self.intro is None or not isinstance(parsed, dict) or not isinstance(data, dict) or not data.get('video_url'):
            return data
        try:
            from . import intro_source
            if parsed.get('is_custom') is True:
                version = parsed.get('version')
                if not isinstance(version, str) or not intro_source.VERSION.match(version):
                    return data
                files = self.intro.files(version)
                video, poster, still = files['video'], files.get('poster'), files.get('still')
            else:
                video = intro_source.BUNDLED_VIDEO
                first = intro_source.BUNDLED_FIRST_FRAME
                poster = first if first.is_file() else intro_source.BUNDLED_STILL
                still = intro_source.BUNDLED_STILL
            if not video.is_file() or video.stat().st_size <= 0:
                return data
            media_id = self.registry.register_local(video)
            images = {}
            for key, image in (('poster_url', poster), ('still_url', still)):
                if data.get(key) and image is not None and image.is_file() and image.stat().st_size > 0:
                    images[key] = self.registry.register_local(image, 'image/jpeg')   # 0-5 ms over the LAN
        except Exception:
            return data
        data = dict(data)
        data['video_url'] = '/tv/%s/media/%s' % (self.key, media_id)
        for key, image_id in images.items():
            data[key] = '/tv/%s/media/%s' % (self.key, image_id)
        return data

    def remember_media_role(self, media_id, role):
        """0.3.7: which warm role a media id was asked for (the bridge HTTP log names ad / film requests)."""
        if not media_id or role not in WARM_LIMITS:
            return
        with self._lock_pin:
            self._media_roles[media_id] = role
            self._media_roles.move_to_end(media_id)
            while len(self._media_roles) > 16:
                self._media_roles.popitem(last=False)

    def media_role(self, media_id):
        with self._lock_pin:
            return self._media_roles.get(media_id)

    def remember_media_status(self, media_id, status):
        """0.4.16: remember the latest upstream HTTP status for a media id so StreamRecovery spots 401/403."""
        if not media_id or not isinstance(status, int) or status <= 0:
            return
        with self._lock_pin:
            self._media_upstream_status[media_id] = status
            self._media_upstream_status.move_to_end(media_id)
            while len(self._media_upstream_status) > 32:
                self._media_upstream_status.popitem(last=False)

    def media_upstream_status(self, media_id):
        with self._lock_pin:
            return self._media_upstream_status.get(media_id, 0)

    def diag_text(self):
        """``bridge.diag`` as a plain-text timeline for the "Copy TV log" button (no URLs, no tokens)."""
        return self.diag.text('KINOSOTA Player %s - TV log (bridge.diag), ms from the first event / since the previous one' % __version__)

    def touch_playback(self):
        with self._lock:
            self._playback_until = self.clock() + PLAYBACK_GRACE

    def end_playback(self):
        with self._lock:
            self._playback_until = 0.0

    @property
    def active_connections(self):
        with self._lock:
            return len(self._streams)

    @property
    def external_requests(self):
        with self._lock:
            return self._external_requests

    @property
    def last_lan_contact(self):
        """(unix seconds, client ip) of the last request that came from another device of the home network, or None."""
        with self._lock:
            return self._last_contact

    def remember_confirmed(self, device_id, token):
        with self._lock:
            now = self.clock()
            self._confirmed = {k: v for k, v in self._confirmed.items() if now - v[0] < CONFIRMED_TTL}
            if len(self._confirmed) < 8:
                self._confirmed[str(device_id)] = (now, str(token))

    def take_confirmed(self, device_id):
        with self._lock:
            item = self._confirmed.pop(str(device_id), None)
        return item[1] if item and self.clock() - item[0] < CONFIRMED_TTL else ''

    @property
    def playing(self):
        """True only while a TV transfer is open or a playback session is fresh (never merely because the bridge is on)."""
        with self._lock:
            return self.server is not None and (bool(self._streams - self._images) or self.clock() < self._playback_until)

    @property
    def authenticated(self):
        return bool(getattr(self.api, 'token', ''))

    def start_parameter(self):
        """What the viewer types into Media Station X: the same short host for every TV."""
        return MSX_START_PARAMETER

    def direct_address(self, ip=None):
        """Fallback for MSX: ``IP:port`` (no slashes); the bridge answers /msx/start.json itself."""
        return '%s:%s' % (ip or get_lan_ip(), self.port or self.preferred_port())

    # ----- local code check: a TV that opened the bridge by IP:port must type the code shown in this window -----
    def set_pin(self, pin):
        """The code the server issued for this bridge (kept in memory only)."""
        with self._lock_pin:
            self._pin = str(pin or '')
            self._pin_used = False

    @property
    def pin_consumed(self):
        return self._pin_used

    def check_local_pin(self, client, pin):
        """'ok' (the code is spent), 'bad' or 'limited'. Guessing is throttled before the code is compared."""
        now = self.clock()
        with self._lock_pin:
            fails = [t for t in self._pin_fails if now - t[0] < PIN_FAIL_WINDOW]
            self._pin_fails = fails
            if len(fails) >= PIN_FAIL_TOTAL or sum(1 for t in fails if t[1] == client) >= PIN_FAIL_LIMIT:
                return 'limited'
            good = bool(self._pin) and isinstance(pin, str) and re.fullmatch(r'[0-9]{6}', pin) is not None \
                and hmac.compare_digest(pin.encode(), self._pin.encode())
            if not good:
                self._pin_fails.append((now, client))
                return 'bad'
            self._pin = ''
            self._pin_used = True
            return 'ok'

    @property
    def bridge_id(self):
        """Stable id of this PC bridge at the server (survives key resets; not secret)."""
        stored = self._load('tv_bridge_id')
        if not re.match(r'^[A-Za-z0-9_-]{8,64}$', stored or ''):
            stored = secrets.token_urlsafe(16)
            self._save('tv_bridge_id', stored)
        return stored

    # ----- server side (small JSON through the player's own session; never media) -----
    def register_session(self, lan_ip, new_pin=False, keepalive=False):
        """{pin, expires_in}. Re-sent when the LAN address changes: the PIN stays, the address is updated."""
        return self.api.request('POST', '/desktop/tv-bridge/session', {
            'lan_ip': lan_ip, 'port': self.port, 'bridge_id': self.bridge_id, 'bridge_key': self.key,
            'tls_mode': False, 'new_pin': bool(new_pin), 'keepalive': bool(keepalive)})

    def session_status(self):
        return self.api.request('GET', '/desktop/tv-bridge/session/status?bridge_id=' + self.bridge_id)

    def close_session(self):
        return self.api.request('DELETE', '/desktop/tv-bridge/session?bridge_id=' + self.bridge_id)

    def list_tv_devices(self):
        return self.api.request('GET', '/account/tv-devices')

    def revoke_tv_device(self, device_id):
        return self.api.request('DELETE', '/account/tv-devices/' + quote(str(device_id), safe='-'))


# ----- JSON rewriting: nothing upstream-specific may reach the TV -----
def rewrite_payload(value, bridge):
    base = '/tv/%s/media/' % bridge.key
    origin = str(getattr(bridge.api, 'origin', '') or '').rstrip('/')

    def convert(text):
        if URL_RE.match(text):  # any scheme: an unregistrable URL (http, file, loopback ...) is blanked, never passed on
            media_id = bridge.registry.register(text)
            return base + media_id if media_id else ''
        if text.startswith(('/media/', '/api/v1/poster/')) and origin:
            media_id = bridge.registry.register(origin + text)
            return base + media_id if media_id else ''
        return text

    def walk(node):
        if isinstance(node, str):
            return convert(node)
        if isinstance(node, list):
            return [walk(item) for item in node]
        if isinstance(node, dict):
            return {key: walk(item) for key, item in node.items() if key not in SECRET_KEYS}
        return node

    return walk(value)


def _clean_api_path(raw):
    """``movies/1?x=1`` -> (path, query) or None for anything outside the allow-list."""
    parts = urlsplit(raw)
    if parts.scheme or parts.netloc:
        return None
    path = parts.path.strip('/')
    if not path or len(path) > 300 or '\\' in path or '%' in path or any(seg in ('', '.', '..') for seg in path.split('/')):
        return None
    if not any(path == area or path.startswith(area + '/') for area in ALLOWED_API):
        return None
    return path, parts.query


def _protected(path):
    return any(path == area or path.startswith(area + '/') for area in PROTECTED_API)


def _frame_capped_query(query):
    """``query`` with the TV frame ceiling: a smaller valid value from the TV is kept, anything else becomes 1920x1080."""
    items = parse_qsl(query, keep_blank_values=True)
    capped = []
    for name, floor, ceiling in (('max_width', 320, TV_MAX_WIDTH), ('max_height', 240, TV_MAX_HEIGHT)):
        sent = [v for k, v in items if k == name]
        value = int(sent[-1]) if sent and sent[-1].isdigit() and len(sent[-1]) <= 5 else 0
        capped.append((name, str(value if floor <= value <= ceiling else ceiling)))
    return urlencode([(k, v) for k, v in items if k not in ('max_width', 'max_height')] + capped)


class _CountingWriter:
    """``wfile`` of one /tv/media request: counts what was written (``body_from`` = the count after the headers)."""

    def __init__(self, raw):
        self.raw = raw
        self.count = 0
        self.body_from = None

    def write(self, data):
        written = self.raw.write(data)
        self.count += len(data) if written is None else written
        return written

    def flush(self):
        return self.raw.flush()

    def __getattr__(self, name):
        return getattr(self.raw, name)


def _range_label(value):
    value = (value or '').strip()
    return value[:40] if value and RANGE_RE.match(value) else ('-' if not value else 'bad')


def _total_from(content_range, content_length):
    match = re.search(r'/(\d+)$', content_range or '')
    if match:
        return int(match.group(1))
    try:
        return int(content_length) if content_length is not None and not content_range else None
    except ValueError:
        return None


def _total_label(total):
    return 'total=%d' % total if isinstance(total, int) else 'total=-'


def _body_chunks(response):
    """64 KiB pieces of the node answer, straight off the wire (a transport that already buffered it is sliced)."""
    if response.is_stream_consumed:
        data = response.content
        for start in range(0, len(data), CHUNK):
            yield data[start:start + CHUNK]
        return
    yield from response.iter_raw(CHUNK)


def _make_handler(bridge):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        timeout = 600  # idle keep-alive connections are dropped; a paused TV that keeps its socket is fine
        server_version = 'KINOSOTA-TV-Bridge'
        sys_version = ''

        def log_message(self, *args):  # URLs carry the key and signed tickets: never logged
            pass

        # 0.3.7 bridge HTTP log: status + body bytes of every /tv/media request (no URL, no key in it)
        def send_response(self, code, message=None):
            self._media_status = code
            super().send_response(code, message)

        def end_headers(self):
            super().end_headers()
            counter = getattr(self, '_media_counter', None)
            if counter is not None:
                counter.body_from = counter.count

        # ----- plumbing -----
        @staticmethod
        def _parse_ip(raw):
            try:
                ip = ipaddress.ip_address(str(raw).split('%')[0])
                return ip.ipv4_mapped if getattr(ip, 'ipv4_mapped', None) else ip
            except ValueError:
                return None

        def _send(self, status, body=b'', content_type='application/json; charset=utf-8', headers=None, cors=False):
            if isinstance(body, (dict, list)):
                body = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            if cors:
                for name, value in self._msx_headers().items():
                    if not headers or name not in headers:
                        self.send_header(name, value)
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def _not_found(self):
            self._send(404, b'', 'text/plain; charset=utf-8')

        def _client_ok(self):
            ip = self._parse_ip(self.client_address[0])
            return bool(ip and (ip.is_private or ip.is_loopback or ip.is_link_local))

        @staticmethod
        def _local_ip(conn):
            try:
                return conn.getsockname()[0]
            except (AttributeError, IndexError, OSError):
                return ''

        def _note_lan_client(self):
            peer = self._parse_ip(self.client_address[0])
            if not peer or peer.is_loopback:
                return
            local = self._parse_ip(self._local_ip(self.connection))
            if local is not None and peer == local:
                return
            with bridge._lock:
                bridge._external_requests += 1
                bridge._last_contact = (time.time(), str(peer))

        def _base_host(self):
            host = (self.headers.get('Host') or '').strip()
            if HOST_RE.match(host):
                return host
            return '%s:%s' % (get_lan_ip(), bridge.port)

        def _route(self):
            """(rest of the path, query) under a correct key, else None."""
            if not self._client_ok():
                return None
            parts = urlsplit(self.path)
            segments = parts.path.split('/', 3)  # ['', 'tv', key, rest]
            if len(segments) < 3 or segments[1] != 'tv' or not secrets.compare_digest(segments[2].encode('utf-8'), bridge.key.encode('utf-8')):
                return None
            return (segments[3] if len(segments) > 3 else ''), parts.query

        def _body(self):
            try:
                length = int(self.headers.get('Content-Length') or 0)
            except ValueError:
                return None
            if length < 0 or length > MAX_BODY:
                return None
            return self.rfile.read(length) if length else b''

        # ----- verbs -----
        def do_HEAD(self):
            self._dispatch()

        def do_GET(self):
            self._dispatch()

        def do_POST(self):
            self._dispatch()

        def do_PUT(self):
            self._dispatch()

        def do_DELETE(self):
            self._dispatch()

        def do_OPTIONS(self):
            if not self._client_ok() or (urlsplit(self.path).path not in MSX_PATHS and self._route() is None):
                return self._not_found()
            self._send(204, b'', 'text/plain; charset=utf-8', {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, X-TV-Token',
                'Access-Control-Allow-Private-Network': 'true',
            })

        def _dispatch(self):
            try:
                if urlsplit(self.path).path in MSX_PATHS and self.command in ('GET', 'HEAD') and self._client_ok():
                    self._note_lan_client()
                    # MSX Start Parameter "IP:port": Media Station X asks http://IP:port/msx/start.json (no key in the URL).
                    return self._start_json() if urlsplit(self.path).path == MSX_PATHS[0] else self._content_json()
                route = self._route()
                if route is None:
                    return self._not_found()
                self._note_lan_client()
                rest, query = route
                bridge._requests += 1
                if rest == 'start.json' and self.command in ('GET', 'HEAD'):
                    return self._start_json()
                if rest == 'content.json' and self.command in ('GET', 'HEAD'):
                    return self._content_json()
                if rest == 'health' and self.command in ('GET', 'HEAD'):
                    return self._send(200, {'ok': True, 'bridge': 'kinosota', 'version': __version__}, cors=True)
                if rest == 'lite':  # relative assets (tv-lite.js ...) need the trailing slash
                    return self._send(301, b'', 'text/plain; charset=utf-8', {'Location': '/tv/%s/lite/%s' % (bridge.key, ('?' + query) if query else '')})
                if rest == 'lite' or rest.startswith('lite/'):
                    return self._lite(rest[4:].lstrip('/'))
                if rest.startswith('api/v1/'):
                    return self._api(rest[len('api/v1/'):], query)
                if rest.startswith('media/') and self.command in ('GET', 'HEAD'):
                    return self._media(rest[len('media/'):])
                self._not_found()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
            except Exception:
                self.close_connection = True
                try:
                    self._send(500, {'detail': 'bridge error'})
                except OSError:
                    pass

        # ----- MSX documents -----
        def _msx_headers(self):
            return {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true'}

        def _start_json(self):
            host = self._base_host()
            self._send(200, {'name': 'KINOSOTA', 'version': '1.0.0', 'parameter': 'content:http://%s/tv/%s/content.json' % (host, bridge.key)}, headers=self._msx_headers())

        def _content_json(self):
            host = self._base_host()
            lite = 'http://%s/tv/%s/lite/' % (host, bridge.key)
            self._send(200, {
                'name': 'KINOSOTA', 'version': '1.0.0', 'cache': False, 'type': 'pages', 'headline': 'KINOSOTA',
                'pages': [{'items': [
                    {'id': 'open-kinosota-tv', 'type': 'button', 'layout': '0,0,12,1', 'focus': True,
                     'label': 'ВОЙТИ В KINOSOTA TV', 'action': '[settings:validate_links:0|link:%s]' % lite},
                    {'id': 'open-kinosota-tv-debug', 'type': 'button', 'layout': '0,1,12,1',
                     'label': 'Диагностика (debug)', 'action': '[settings:validate_links:0|link:%s?debug=1]' % lite},
                ]}],
            }, headers=self._msx_headers())

        # ----- packaged tv-lite -----
        def _lite(self, name):
            if self.command not in ('GET', 'HEAD'):
                return self._not_found()
            name = name or 'index.html'
            if name == 'bridge-config.js':
                config = {'basePath': '/tv/%s' % bridge.key, 'apiBase': '/tv/%s/api/v1' % bridge.key, 'authenticated': bridge.authenticated}
                body = ('window.KINOSOTA_TV_BRIDGE = %s;\n' % json.dumps(config)).encode('utf-8')
                return self._send(200, body, 'application/javascript; charset=utf-8', cors=True)
            if name not in ASSET_TYPES:
                return self._not_found()
            try:
                body = (ASSETS / name).read_bytes()
            except OSError:
                return self._not_found()
            self._send(200, body, ASSET_TYPES[name], cors=True)

        # ----- API proxy -----
        def _bridge_api(self, path, query):
            """Warm-up and diagnostics endpoints of the bridge itself (nothing is sent to the server)."""
            tv_token = (self.headers.get('X-TV-Token') or '').strip()
            if not TV_TOKEN_RE.match(tv_token):
                return self._send(403, {'detail': dict(PAIRING_REQUIRED)}, cors=True)
            if path == 'bridge/warm/status' and self.command == 'GET':
                media_id = dict(parse_qsl(query)).get('media_id', '')
                snapshot = dict(bridge.buffer.status(media_id))
                snapshot['upstream_status'] = bridge.media_upstream_status(media_id)
                return self._send(200, snapshot, cors=True)
            if path == 'bridge/diag' and self.command == 'GET':
                return self._send(200, {'events': bridge.diag.events()}, cors=True)
            if self.command != 'POST':
                return self._send(405, {'detail': 'method'}, cors=True)
            raw = self._body()
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                data = {}
            data = data if isinstance(data, dict) else {}
            if path == 'bridge/warm':
                items = data.get('items') if isinstance(data.get('items'), list) else [data]
                started = []
                for item in items[:4]:
                    if isinstance(item, dict) and item.get('role') in WARM_LIMITS:
                        entry = bridge.buffer.start(str(item.get('media_id') or ''), item['role'])
                        bridge.remember_media_role(str(item.get('media_id') or ''), item['role'])
                        started.append({'role': item['role'], 'accepted': entry is not None})
                return self._send(200, {'items': started}, cors=True)
            if path == 'bridge/warm/clear':
                role = data.get('role')
                bridge.buffer.clear(role if role in WARM_LIMITS else None)
                return self._send(200, {'ok': True}, cors=True)
            if path == 'bridge/diag':
                return self._send(200, {'added': bridge.diag.add(data.get('events'))}, cors=True)
            if path == 'bridge/diag/clear':
                bridge.diag.clear()
                return self._send(200, {'ok': True}, cors=True)
            if path == 'bridge/media-variant':
                return self._media_variant(data)
            return self._not_found()

        def _media_variant(self, data):
            """0.4.7 (TZ 057): the in-player audio switch of tv-lite on a single-track engine — the same registered
            upstream with the Media Node's ``a=N`` under a new opaque id (the TV never sees upstream URLs)."""
            media_id = str(data.get('media_id') or '')
            url = bridge.registry.lookup(media_id) if media_id else None
            if not url:
                return self._send(404, {'detail': 'media_gone'}, cors=True)
            variant = media_audio_variant(url, data.get('a'))
            if not variant:
                return self._send(409, {'detail': 'not_a_node_stream'}, cors=True)
            variant_id = bridge.registry.register(variant)
            if not variant_id:
                return self._send(409, {'detail': 'not_allowed'}, cors=True)
            role = bridge.media_role(media_id)
            if role:
                bridge.remember_media_role(variant_id, role)
            bridge.diag.note('media_variant', 'a=%s|%s' % (data.get('a'), role or '-'))
            return self._send(200, {'video_url': '/tv/%s/media/%s' % (bridge.key, variant_id)}, cors=True)

        def _api(self, raw_path, query):
            if raw_path.split('?')[0].strip('/').startswith('bridge/') and '..' not in raw_path and '%' not in raw_path:
                return self._bridge_api(raw_path.split('?')[0].strip('/'), query)
            cleaned = _clean_api_path(raw_path + ('?' + query if query else ''))
            if cleaned is None:
                return self._not_found()
            path, query = cleaned
            token = getattr(bridge.api, 'token', '') or ''
            if _protected(path) and not token:
                return self._send(401, {'detail': 'Sign in to KINOSOTA Player on the PC'}, cors=True)
            if path.startswith('desktop/') and self.command != 'POST':
                return self._not_found()
            if path == 'desktop/tv-bridge/resume' and self.command == 'POST':
                return self._resume()
            tv_token = (self.headers.get('X-TV-Token') or '').strip()
            tv_token = tv_token if TV_TOKEN_RE.match(tv_token) else ''
            if self.command == 'POST' and path in TV_POST_PATHS and not tv_token:
                return self._send(403, {'detail': dict(PAIRING_REQUIRED)}, cors=True)
            body = None
            if self.command in ('POST', 'PUT'):
                raw = self._body()
                if raw is None:
                    return self._send(413, {'detail': 'too large'}, cors=True)
                body = raw
                if self.command == 'POST' and path in TV_POST_PATHS:
                    body = self._tv_body(raw)
                elif path == 'desktop/tv-bridge/confirm-claim':
                    body = self._confirm_body(raw)
                    if body is None:
                        return self._send(422, {'detail': {'code': 'PAIR_TICKET_INVALID', 'message': 'Подтверждение устарело. Введите новый код на телевизоре.'}}, cors=True)
                elif path == 'desktop/tv-bridge/local-pair':
                    verdict = bridge.check_local_pin(self.client_address[0], self._pair_pin(raw))
                    if verdict == 'limited':
                        return self._send(429, {'detail': {'code': 'TV_PIN_RATE_LIMITED', 'message': 'Слишком много попыток. Подождите минуту.'}}, headers={'Retry-After': '60'}, cors=True)
                    if verdict != 'ok':
                        return self._send(403, {'detail': {'code': 'TV_PIN_INVALID', 'message': 'Неверный код. Посмотрите код в окне KINOSOTA Player.'}}, cors=True)
                    body = self._pair_body(raw)
            if self.command == 'GET' and re.fullmatch(r'movies/(?!home$)[^/]+', path):
                items = dict(parse_qsl(query, keep_blank_values=True))
                items['tv'] = '1'
                items['max_width'] = str(TV_MAX_WIDTH)
                items['max_height'] = str(TV_MAX_HEIGHT)
                query = urlencode(items)
            elif self.command == 'GET' and TV_CATALOG_GET_RE.fullmatch(path):
                query = _frame_capped_query(query)
            headers = {'Accept': 'application/json'}
            if body is not None and body != b'':
                headers['Content-Type'] = 'application/json'
            if token:
                headers['Authorization'] = 'Bearer ' + token  # added here, on the PC; never taken from the TV, never sent back
            if tv_token:
                headers['X-TV-Device-Token'] = tv_token  # the TV's own slot token (not an account session)
            origin = str(bridge.api.origin).rstrip('/')
            url = origin + '/api/v1/' + quote(path, safe='/-_.~') + ('?' + query if query else '')
            http = bridge._http
            if http is None:
                return self._send(503, {'detail': 'bridge stopped'}, cors=True)
            try:
                reply = http.request(self.command, url, content=body if body else None, headers=headers)
            except httpx.HTTPError:
                return self._send(502, {'detail': 'upstream unavailable'}, cors=True)
            if path == 'desktop/tv-bridge/confirm-claim' and reply.is_success:
                try:
                    confirmed = json.loads(reply.content.decode('utf-8'))
                    asked = json.loads(body.decode('utf-8'))
                    if isinstance(confirmed, dict) and isinstance(confirmed.get('tv_token'), str):
                        bridge.remember_confirmed(asked.get('device_id'), confirmed['tv_token'])
                except (ValueError, AttributeError):
                    pass
            if path in ('playback/start', 'series_playback/start', 'playback/heartbeat') and reply.is_success:
                bridge.touch_playback()
            elif path == 'playback/stop':
                bridge.end_playback()
            content = reply.content[:MAX_API_BYTES]
            kind = reply.headers.get('content-type', '')
            if 'json' in kind.lower():
                try:
                    parsed = json.loads(content.decode('utf-8'))
                    data = rewrite_payload(parsed, bridge)
                    if path == 'cinema/intro' and self.command == 'GET':
                        data = bridge.localize_intro(parsed, data)
                except ValueError:
                    return self._send(502, {'detail': 'bad upstream answer'}, cors=True)
                return self._send(reply.status_code, data, cors=True)
            if kind.lower().startswith('image/'):
                return self._send(reply.status_code, content, kind.split(';')[0].strip().lower(), cors=True)
            self._send(reply.status_code, b'', 'text/plain; charset=utf-8', cors=True)

        def _resume(self):
            """A TV that was just confirmed but lost its token (fragment dropped by the launcher): fetch it once."""
            raw = self._body()
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                data = {}
            device = str(data.get('device_id') or '') if isinstance(data, dict) else ''
            token = bridge.take_confirmed(device) if re.fullmatch(r'[A-Za-z0-9_.:-]{8,128}', device) else ''
            if not token:
                return self._send(404, {'detail': {'code': 'TV_NOT_CONFIRMED', 'message': 'Телевизор ещё не подтверждён.'}}, cors=True)
            self._send(200, {'tv_token': token}, cors=True)

        @staticmethod
        def _confirm_body(raw):
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                return None
            if not isinstance(data, dict):
                return None
            ticket, device = data.get('pair_ticket'), data.get('device_id')
            if not isinstance(ticket, str) or not re.fullmatch(r'[A-Za-z0-9_-]{20,64}', ticket) or not isinstance(device, str) \
                    or not re.fullmatch(r'[A-Za-z0-9_.:-]{8,128}', device):
                return None
            return json.dumps({'pair_ticket': ticket, 'device_id': device}).encode('utf-8')

        @staticmethod
        def _pair_pin(raw):
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                return ''
            return data.get('pin') if isinstance(data, dict) and isinstance(data.get('pin'), str) else ''

        @staticmethod
        def _pair_body(raw):
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                data = {}
            data = data if isinstance(data, dict) else {}
            return json.dumps({'device_id': str(data.get('device_id') or '')[:128], 'device_name': str(data.get('device_name') or '')[:120] or None,
                               'bridge_id': bridge.bridge_id}).encode('utf-8')

        @staticmethod
        def _tv_body(raw):
            try:
                data = json.loads(raw.decode('utf-8')) if raw else {}
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            data['tv'] = True
            for name, ceiling in (('max_width', TV_MAX_WIDTH), ('max_height', TV_MAX_HEIGHT)):
                value = data.get(name)
                data[name] = min(value, ceiling) if isinstance(value, int) and not isinstance(value, bool) and value > 0 else ceiling
            return json.dumps(data).encode('utf-8')

        # ----- media pipe -----
        def _serve_local(self, path, content_type):
            try:
                size = path.stat().st_size
            except OSError:
                return self._not_found()
            wanted = (self.headers.get('Range') or '').strip()
            start, end, status = 0, size - 1, 200
            if wanted:
                match = re.match(r'^bytes=(\d*)-(\d*)$', wanted)
                if not match or (not match.group(1) and not match.group(2)):
                    return self._send(416, b'', 'text/plain; charset=utf-8', {'Content-Range': 'bytes */%d' % size})
                if match.group(1):
                    start = int(match.group(1))
                    end = min(int(match.group(2)), size - 1) if match.group(2) else size - 1
                else:
                    start = max(0, size - int(match.group(2)))
                if start >= size or end < start:
                    return self._send(416, b'', 'text/plain; charset=utf-8', {'Content-Range': 'bytes */%d' % size})
                status = 206
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(end - start + 1))
            self.send_header('Accept-Ranges', 'bytes')
            if status == 206:
                self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, size))
            for name, value in self._msx_headers().items():
                self.send_header(name, value)
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            if self.command == 'HEAD':
                return
            if not content_type.startswith('image/'):
                bridge.touch_playback()   # a cached intro poster / still never wakes the sleep lock
            try:
                with path.open('rb') as handle:
                    handle.seek(start)
                    left = end - start + 1
                    while left > 0:
                        chunk = handle.read(min(CHUNK, left))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        left -= len(chunk)
                    self.wfile.flush()
                    if left > 0:
                        self.close_connection = True
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError):
                self.close_connection = True

        def _serve_warm_head(self, entry, plan):
            """``HEAD`` of a warmed file: answered from what the RAM buffer already knows, the node is not asked."""
            status, start, end = plan
            self._media_total = entry.total
            if status == 416:
                self._send(416, b'', 'text/plain; charset=utf-8', {'Content-Range': 'bytes */%d' % entry.total})
                return True
            self._warm_headers(entry, status, start, end)
            return True

        def _warm_headers(self, entry, status, start, end):
            length = end - start + 1
            self.send_response(status)
            self.send_header('Content-Type', entry.content_type)
            self.send_header('Content-Length', str(length))
            self.send_header('Accept-Ranges', 'bytes')
            if status == 206:
                self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, entry.total))
            if entry.etag:
                self.send_header('ETag', entry.etag)
            if entry.last_modified:
                self.send_header('Last-Modified', entry.last_modified)
            for name, value in self._msx_headers().items():
                self.send_header(name, value)
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()

        def _serve_warm(self, entry, url, plan):
            """Head and tail of the file from RAM, the middle straight from the node. False: not usable, the caller proxies."""
            status, start, end = plan
            self._media_total = entry.total
            if status == 416:
                self._send(416, b'', 'text/plain; charset=utf-8', {'Content-Range': 'bytes */%d' % entry.total})
                return True
            if not MediaBuffer.wait_for(entry, start):
                return False
            self._warm_headers(entry, status, start, end)
            bridge.touch_playback()
            position = start
            try:
                while position <= end:
                    if position < entry.target:
                        if not MediaBuffer.wait_for(entry, position):
                            break
                        chunk = MediaBuffer.read(entry, position, min(CHUNK, end - position + 1, entry.target - position))
                    elif MediaBuffer.in_tail(entry, position) and MediaBuffer.wait_for(entry, position):
                        chunk = MediaBuffer.read(entry, position, min(CHUNK, end - position + 1))
                    else:
                        # the middle of the file (or a tail that never arrived) comes from the node
                        tail_start = entry.tail_start if MediaBuffer.in_tail(entry, entry.total - 1) else None
                        upto = end if tail_start is None or tail_start <= position else min(end, tail_start - 1)
                        reached = self._serve_tail(url, position, upto, entry.total, position, entry)
                        if reached <= upto:
                            position = reached
                            break
                        position = reached
                        continue
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    position += len(chunk)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError, httpx.HTTPError, httpx.StreamError):
                self.close_connection = True
                return True
            if position <= end:
                self.close_connection = True   # the promised length was not delivered: never reuse this socket
            return True

        def _serve_tail(self, url, position, end, total, current, entry=None):
            """Bytes ``position..end`` from the node right after the RAM part. A transient node answer (or a network
            error) before the first byte is retried, so AVPlay never sees a silent cut when it reads past the head."""
            last = '' if end >= total - 1 else str(end)
            for attempt in range(TAIL_ATTEMPTS):
                if attempt:
                    time.sleep(TAIL_RETRY_DELAY * attempt)
                if entry is not None and entry.cancelled.is_set():
                    return current   # drop_streams / sign-out / key reset: no more retries
                http = bridge._http
                if http is None:
                    return current
                request = http.build_request('GET', url, headers={'Accept-Encoding': 'identity', 'Range': 'bytes=%d-%s' % (position, last)})
                try:
                    response = http.send(request, stream=True)
                except httpx.HTTPError:
                    continue
                bridge._open_stream(response, sock=self.connection)
                try:
                    status = response.status_code
                    if entry is not None:
                        bridge.remember_media_status(entry.media_id, status)
                    if status != 206:
                        if status in TAIL_TRANSIENT:
                            continue
                        return current
                    match = re.match(r'^bytes (\d+)-', response.headers.get('content-range', ''))
                    if match and int(match.group(1)) != position:
                        return current   # never splice foreign bytes into the promised body
                    # 0.4.9: a break after the first byte is resumed with Range as well (same file only).
                    return self._pump_resumable(response, url, current, end, total, response.headers.get('etag'),
                                                entry=entry, media_id=entry.media_id if entry is not None else None)
                finally:
                    bridge._close_stream(response)
            return current

        def _pump_resumable(self, response, url, start, end, total, etag, entry=None, media_id=None):
            """Write node bytes ``start..end`` to the TV from ``response``. When the node connection breaks before
            ``end`` (timeout, reset, short body) the rest is asked with Range and spliced into the same answer;
            the TV never sees a silent cut. Returns the first byte not delivered (``end + 1`` when complete).
            A TV that went away raises OSError to the caller as before."""
            current, resumes, resumed_at = start, 0, start
            epoch = bridge._drop_epoch
            deadline = time.monotonic() + MEDIA_RESUME_WINDOW_S
            source = response
            try:
                while True:
                    broke = 'short'
                    try:
                        for chunk in _body_chunks(source):
                            wanted = end - current + 1
                            if wanted <= 0:
                                break
                            piece = chunk if len(chunk) <= wanted else chunk[:wanted]
                            self.wfile.write(piece)
                            self.wfile.flush()
                            current += len(piece)
                            if resumes and current - resumed_at >= MEDIA_RESUME_PROGRESS:
                                resumes, resumed_at = 0, current   # it plays on: the attempts are given back
                                deadline = time.monotonic() + MEDIA_RESUME_WINDOW_S
                    except (httpx.HTTPError, httpx.StreamError) as exc:
                        broke = type(exc).__name__
                    if current > end:
                        return current
                    following = None
                    while following is None:
                        if (epoch != bridge._drop_epoch or bridge._http is None or resumes >= MEDIA_RESUME_ATTEMPTS
                                or time.monotonic() >= deadline or (entry is not None and entry.cancelled.is_set())):
                            bridge.diag.note('media_resume', 'gave_up|%s|at=%d|resumes=%d' % (broke, current, resumes))
                            return current
                        time.sleep(MEDIA_RESUME_BACKOFF_S[min(resumes, len(MEDIA_RESUME_BACKOFF_S) - 1)])
                        resumes += 1
                        if epoch != bridge._drop_epoch:
                            return current
                        following = self._open_continuation(url, current, end, total, etag, media_id=media_id)
                    if source is not response:
                        bridge._close_stream(source)
                    source, resumed_at = following, current
                    bridge.diag.note('media_resume', 'ok|%s|at=%d|attempt=%d' % (broke, current, resumes))
            finally:
                if source is not response:
                    bridge._close_stream(source)

        def _open_continuation(self, url, current, end, total, etag, media_id=None):
            """The node answer for bytes ``current..end`` when it is the exact continuation of the same file."""
            http = bridge._http
            if http is None:
                return None
            headers = {'Accept-Encoding': 'identity', 'Range': 'bytes=%d-%d' % (current, end)}
            if etag and len(etag) < 200:
                headers['If-Range'] = etag   # a changed file answers 200 (whole file) and is refused below
            try:
                request = http.build_request('GET', url, headers=headers,
                                             timeout=httpx.Timeout(30.0, connect=10.0, read=MEDIA_READ_TIMEOUT))
                following = http.send(request, stream=True)
            except httpx.HTTPError:
                return None
            bridge._open_stream(following, sock=self.connection)
            if media_id:
                bridge.remember_media_status(media_id, following.status_code)
            match = CONTENT_RANGE_RE.match((following.headers.get('content-range') or '').strip())
            same = (following.status_code == 206 and match is not None and int(match.group(1)) == current
                    and (total is None or match.group(3) == '*' or int(match.group(3)) == total))
            new_etag = following.headers.get('etag')
            if same and etag and new_etag and new_etag != etag:
                same = False   # never splice bytes of another version of the file
            if not same:
                bridge._close_stream(following)
                return None
            return following

        def _media(self, media_id):
            role = bridge.media_role(media_id)
            if role is None:
                return self._media_inner(media_id)
            counter = _CountingWriter(self.wfile)
            self.wfile = counter
            self._media_counter = counter
            self._media_status = 0
            error = ''
            try:
                return self._media_inner(media_id)
            except Exception as exc:  # logged, then re-raised: the handler's own error path stands
                error = type(exc).__name__
                raise
            finally:
                self.wfile = counter.raw
                self._media_counter = None
                sent = max(0, counter.count - counter.body_from) if counter.body_from is not None else 0
                bridge.diag.note('http_media', '%s|%s|%s|%s|%s|%s|ka=%d%s' % (
                    role, self.command, _range_label(self.headers.get('Range')), self._media_status or '-', sent,
                    _total_label(getattr(self, '_media_total', None)), 0 if self.close_connection else 1,
                    ('|err=' + error) if error else ''))

        def _media_inner(self, media_id):
            self._media_total = None
            local = bridge.registry.lookup_local(media_id) if re.fullmatch(r'[A-Za-z0-9_\-]{8,40}', media_id) else None
            if local is not None:
                return self._serve_local(local[0], local[1])
            url = bridge.registry.lookup(media_id) if re.fullmatch(r'[A-Za-z0-9_\-]{8,40}', media_id) else None
            http = bridge._http
            warm = bridge.buffer.get(media_id) if url and self.command in ('GET', 'HEAD') and not self.headers.get('If-Range') else None
            if warm is not None and self.command == 'HEAD':
                described = MediaBuffer.describe(warm, self.headers.get('Range'))
                if described is not None and self._serve_warm_head(warm, described):
                    return
            elif warm is not None:
                plan = MediaBuffer.plan(warm, self.headers.get('Range'))
                if plan is not None and self._serve_warm(warm, url, plan):
                    return
            if not url or http is None:
                return self._not_found()
            headers = {'Accept-Encoding': 'identity'}
            wanted = self.headers.get('Range')
            if wanted:
                if not RANGE_RE.match(wanted.strip()):
                    return self._send(416, b'', 'text/plain; charset=utf-8')
                headers['Range'] = wanted.strip()
            for name in ('If-Range', 'If-None-Match', 'If-Modified-Since'):
                value = self.headers.get(name)
                if value and len(value) < 200:
                    headers[name] = value
            try:
                request = http.build_request(self.command, url, headers=headers,
                                             timeout=httpx.Timeout(30.0, connect=10.0, read=MEDIA_READ_TIMEOUT))
                response = http.send(request, stream=True)
            except httpx.HTTPError:
                return self._send(502, b'', 'text/plain; charset=utf-8')
            is_image = response.headers.get('content-type', '').lower().startswith('image/')
            self._media_total = _total_from(response.headers.get('Content-Range'), response.headers.get('Content-Length'))
            bridge._open_stream(response, image=is_image, sock=self.connection)
            try:
                status = response.status_code
                bridge.remember_media_status(media_id, status)
                if 300 <= status < 400:
                    return self._send(502, b'', 'text/plain; charset=utf-8')  # a redirect is never followed
                self.send_response(status)
                for name in ('Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified'):
                    value = response.headers.get(name)
                    if value:
                        self.send_header(name, value)
                for name, value in self._msx_headers().items():
                    self.send_header(name, value)
                self.send_header('Cache-Control', 'no-store')
                if 'content-length' not in response.headers:
                    self.send_header('Connection', 'close')
                    self.close_connection = True
                self.end_headers()
                if self.command == 'HEAD':
                    return
                if not is_image:
                    bridge.touch_playback()  # posters never wake the sleep lock; only video / audio does
                span = _body_span(status, response.headers) if not is_image and self.command == 'GET' else None
                if span is None:
                    for chunk in _body_chunks(response):
                        self.wfile.write(chunk)
                        self.wfile.flush()
                else:
                    # 0.4.9: a node connection that breaks mid-film is resumed with Range in the same answer.
                    first, last, total = span
                    if self._pump_resumable(response, url, first, last, total, response.headers.get('etag'), media_id=media_id) <= last:
                        self.close_connection = True   # the promised length was not delivered
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError):
                self.close_connection = True  # the TV went away or drop_streams() aborted the socket
            except (httpx.HTTPError, httpx.StreamError):
                self.close_connection = True
            finally:
                bridge._close_stream(response)

    return Handler
