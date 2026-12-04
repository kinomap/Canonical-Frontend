"""0.4.3: the player's own 365-day PC session and the native «Пересобрать источник».

The session (access + refresh pair, kept in the OS vault) renews itself before
the access token expires and once after a 401; a browser logout never ends it,
the player's «Выйти» ends only this PC.
"""
import base64, copy, json, os, stat, sys, time

import httpx
import pytest
from PySide6.QtWidgets import QApplication

from kinosota_player import credentials
from kinosota_player.api import Api, ApiError, _jwt_exp
from kinosota_player.credentials import EncryptedFileVault, SessionVault
from kinosota_player.torrents import REBUILD_PROGRESS, in_flight, progress_state, rebuild_caption
from test_torrents import FakeApi, movie_view, page_for


def jwt(exp, **claims):
    def part(data):
        return base64.urlsafe_b64encode(json.dumps(data).encode()).decode().rstrip('=')
    return part({'alg': 'HS256'}) + '.' + part({'exp': exp, **claims}) + '.sig'


class Server:
    def __init__(self):
        self.calls, self.revoked, self.issued = [], False, 0

    def __call__(self, request):
        path = request.url.path.replace('/api/v1', '')
        body = json.loads(request.content or b'{}') if request.content else {}
        self.calls.append((request.method, path, body, request.headers.get('authorization', '')))
        if path == '/auth/login':
            self.issued += 1
            return httpx.Response(200, json={'access_token': jwt(time.time() + 3600, n=self.issued),
                                             'refresh_token': 'refresh-1', 'desktop_device': {'id': 'd1'},
                                             'user': {'username': 'kos'}})
        if path == '/desktop/session/refresh':
            if self.revoked or body.get('device_id') != 'kp-' + '1' * 32:
                return httpx.Response(401, json={'detail': {'code': 'DESKTOP_DEVICE_REVOKED', 'message': 'gone'}})
            self.issued += 1
            return httpx.Response(200, json={'access_token': jwt(time.time() + 3600, n=self.issued),
                                             'refresh_token': f'refresh-{self.issued}'})
        if path == '/desktop/session/logout':
            return httpx.Response(200, json={'ok': True})
        auth = request.headers.get('authorization', '')
        if not auth or json.loads(base64.urlsafe_b64decode(auth.split('.')[1] + '==')).get('exp', 0) < time.time():
            return httpx.Response(401, json={'detail': 'Session revoked. Sign in again.'})
        return httpx.Response(200, json={'ok': True})


def client(server):
    api = Api('https://watch.scenrix.com', transport=httpx.MockTransport(server))
    api.device_id = 'kp-' + '1' * 32
    saved = []
    api.on_session = saved.append
    return api, saved


def test_login_sends_this_pc_and_keeps_the_refresh_pair():
    server = Server()
    api, saved = client(server)
    api.request('POST', '/auth/login', {'username_or_email': 'kos', 'password': 'x', **api.desktop_identity()})
    login = server.calls[0][2]
    assert login['client_kind'] == 'desktop' and login['device_id'] == 'kp-' + '1' * 32 and login['device_name']
    api.adopt({'access_token': jwt(time.time() + 3600), 'refresh_token': 'refresh-1'})
    blob = json.loads(saved[-1])
    assert blob['v'] == 2 and blob['refresh'] == 'refresh-1' and blob['access'] == api.token
    fresh = Api('https://watch.scenrix.com')
    assert fresh.restore(saved[-1]) and fresh.refresh_token == 'refresh-1' and fresh.token == api.token
    assert fresh.restore('legacy-plain-token') and fresh.token == 'legacy-plain-token' and not fresh.refresh_token


def test_access_token_is_renewed_before_it_expires():
    server = Server()
    api, saved = client(server)
    api.adopt({'access_token': jwt(time.time() + 60), 'refresh_token': 'refresh-1'})  # < 15 min left
    api.request('GET', '/auth/me')
    assert [c[1] for c in server.calls] == ['/desktop/session/refresh', '/auth/me']
    assert _jwt_exp(api.token) > time.time() + 3000 and api.refresh_token == 'refresh-1'.replace('1', '1')


def test_a_401_renews_once_and_repeats_the_request():
    server = Server()
    api, saved = client(server)
    api.adopt({'access_token': jwt(time.time() + 3600), 'refresh_token': 'refresh-1'})
    api.token = jwt(time.time() - 5)  # expired between the check and the call
    api.REFRESH_AHEAD = -10 ** 9      # skip the proactive path: exercise the 401 retry
    assert api.request('GET', '/auth/me') == {'ok': True}
    assert [c[1] for c in server.calls] == ['/auth/me', '/desktop/session/refresh', '/auth/me']


def test_revoked_pc_signs_out_and_clears_the_vault():
    server = Server()
    server.revoked = True
    api, saved = client(server)
    api.adopt({'access_token': jwt(time.time() - 5), 'refresh_token': 'refresh-1'})
    try:
        api.request('GET', '/auth/me')
    except Exception as error:  # ApiError 401: the window shows the sign-in page
        assert getattr(error, 'status', None) == 401
    assert api.token == '' and api.refresh_token == '' and saved[-1] == ''


def test_player_logout_ends_only_this_pc():
    server = Server()
    api, _ = client(server)
    api.adopt({'access_token': jwt(time.time() + 3600), 'refresh_token': 'refresh-1'})
    api.logout()
    assert server.calls[-1][1] == '/desktop/session/logout' and not any(c[1] == '/auth/logout' for c in server.calls)
    assert api.token == '' and api.refresh_token == ''


def test_pairing_and_launch_carry_this_pc():
    server = Server()
    api, _ = client(server)
    api.token = jwt(time.time() + 3600)
    api.pair_start()
    assert server.calls[-1][1] == '/desktop/pairing/start' and server.calls[-1][2]['client_kind'] == 'desktop'


# ---------------- native «Пересобрать источник» ----------------
class RebuildApi(FakeApi):
    def rebuild_source(self, kind, tmdb_id, source_id=None):
        self.calls.append(('rebuild', kind, tmdb_id, source_id))
        view = copy.deepcopy(self.views[-1])
        view['rebuilding'] = True
        view['status'] = {'status': 'queued', 'progress': 5, 'playable': True, 'rebuild': True}
        self.views = [view]
        return {**view, 'rebuild': 'rebuilding'}


def test_rebuild_progress_follows_the_title_not_the_ready_release():
    view = movie_view()
    view['rebuilding'] = True
    view['status'] = {'status': 'searching', 'progress': 35, 'playable': True}
    assert progress_state(view, view['sources'][0]) == ('searching', 35, None, None)
    view['status'] = {'status': 'playable', 'playable': True}
    assert progress_state(view, view['sources'][0])[0] == 'queued'
    assert in_flight({'rebuilding': True, 'status': {'status': 'playable'}, 'sources': []})
    # The old release still plays while a healthy new one loads: the bar follows the new one.
    loading = {'source_id': 'new', 'state': 'loading', 'progress': 80, 'health': 'healthy'}
    assert progress_state({**view, 'sources': [*view['sources'], loading]}, view['sources'][0]) == ('loading', 80, None, None)


def test_rebuild_bar_names_its_stages():
    assert rebuild_caption(('queued', 10, None, None)) == 'Ищем новую раздачу…'
    assert rebuild_caption(('searching', 40, None, None)) == 'Ищем новую раздачу…'
    assert rebuild_caption(('retrying', 10, None, None)) == 'Ищем новую раздачу…'
    assert rebuild_caption(('loading', 78, None, None)) == 'Проверяем раздачу…'
    assert rebuild_caption(('loading', 93, None, None)) == 'Сохраняем на сервер…'


def test_native_rebuild_button_queues_the_rebuild_and_shows_the_bar():
    api = RebuildApi()
    page, notes, errors = page_for(api)
    page.open_title({'kind': 'movie', 'tmdb_id': 155, 'title': 'Тёмный рыцарь', 'year': 2008})
    assert page.rebuild_button.isVisibleTo(page) and page.rebuild_button.isEnabled()
    assert page.rebuild_button.toolTip() == 'Пересобрать источник'
    page.rebuild_button.click()
    QApplication.processEvents()
    assert any(call[0] == 'rebuild' for call in api.calls) and not errors
    page.refresh() if hasattr(page, 'refresh') else None
    QApplication.processEvents()
    assert page.progress_box.isVisibleTo(page)
    assert page.progress_caption.text() == 'Ищем новую раздачу…' and page.progress_value.text() == '5%'
    assert not page.rebuild_button.isEnabled()
    assert REBUILD_PROGRESS
    page.close()


# ---------------- the 1-PC limit reaches the viewer verbatim ----------------
LIMIT = 'К аккаунту уже привязан компьютер «Home PC». Отвяжите его в Профиле → Безопасность.'


def limited(request):
    return httpx.Response(409, json={'detail': {'code': 'DESKTOP_DEVICE_LIMIT_REACHED', 'message': LIMIT}})


@pytest.mark.parametrize('call', [lambda api: api.login('kos', 'pw'), lambda api: api.pair_exchange('code-1'),
                                  lambda api: api.open_launch('6f9619ff-8b86-d011-b42d-00cf4fc964ff')])
def test_device_limit_message_is_shown_as_the_server_wrote_it(call):
    api = Api('https://watch.scenrix.com', transport=httpx.MockTransport(limited))
    api.device_id = 'kp-' + '1' * 32
    with pytest.raises(ApiError) as caught:
        call(api)
    assert caught.value.status == 409 and caught.value.code == 'DESKTOP_DEVICE_LIMIT_REACHED'
    assert str(caught.value) == LIMIT


def test_device_limit_without_a_message_keeps_a_readable_fallback():
    api = Api('https://watch.scenrix.com', transport=httpx.MockTransport(
        lambda r: httpx.Response(409, json={'detail': {'code': 'DESKTOP_DEVICE_LIMIT_REACHED'}})))
    with pytest.raises(ApiError) as caught:
        api.login('kos', 'pw')
    assert 'Профиле' in str(caught.value) and 'Сейчас этот источник' not in str(caught.value)


def test_refresh_survives_network_errors_and_5xx_but_not_a_revocation():
    replies = iter([httpx.ConnectError('offline'), httpx.Response(503, json={}), httpx.Response(502, text='bad'),
                    httpx.Response(401, json={'detail': {'code': 'DESKTOP_DEVICE_REVOKED', 'message': 'gone'}})])

    def serve(request):
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        return reply
    api = Api('https://watch.scenrix.com', transport=httpx.MockTransport(serve))
    api.adopt({'access_token': jwt(time.time() + 10), 'refresh_token': 'refresh-1'})
    for _ in range(3):
        assert api.refresh_session() is False and api.refresh_token == 'refresh-1'
    assert api.refresh_session() is False and api.refresh_token == '' and api.token == ''


# ---------------- the session vault: OS vault first, native encrypted file second ----------------
class Broken:
    __module__ = 'keyring.backends.SecretService'

    def get_password(self, *a): raise RuntimeError('no dbus')
    def set_password(self, *a): raise RuntimeError('no dbus')
    def delete_password(self, *a): raise RuntimeError('no dbus')


class Safe:
    __module__ = 'keyring.backends.kwallet'

    def __init__(self): self.token = ''
    def get_password(self, *a): return self.token
    def set_password(self, *a): self.token = a[-1]
    def delete_password(self, *a): self.token = ''


def test_encrypted_file_is_sealed_private_and_bound_to_this_machine(tmp_path):
    path = tmp_path / 'KINOSOTA' / 'session.enc'
    vault = EncryptedFileVault(path, secret=b'machine-a|1000')
    blob = json.dumps({'v': 2, 'access': 'A' * 40, 'refresh': 'R' * 40})
    assert vault.save(blob) and vault.load() == blob
    raw = path.read_bytes()
    assert raw.startswith(b'KSV1') and b'RRRR' not in raw and b'refresh' not in raw
    if os.name == 'posix':
        assert stat.S_IMODE(path.stat().st_mode) == 0o600 and stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert EncryptedFileVault(path, secret=b'machine-b|1000').load() == ''   # another machine / user
    tampered = bytearray(raw)
    tampered[-1] ^= 1
    path.write_bytes(bytes(tampered))
    assert vault.load() == ''                                                # HMAC refuses a tampered file
    assert vault.save('again') and vault.load() == 'again'
    vault.clear()
    assert not path.exists() and vault.load() == ''


def test_two_seals_of_the_same_token_differ(tmp_path):
    a, b = credentials.seal(b'token', b'k'), credentials.seal(b'token', b'k')
    assert a != b and credentials.unseal(a, b'k') == credentials.unseal(b, b'k') == b'token'


def test_vault_falls_back_to_the_encrypted_file_when_the_os_vault_fails(tmp_path):
    fallback = EncryptedFileVault(tmp_path / 'session.enc', secret=b'm')
    vault = SessionVault(Broken(), fallback=fallback)
    assert vault.persistent and vault.backend is not None
    assert vault.save('secret') and vault.load() == 'secret'
    vault.clear()
    assert vault.load() == '' and not (tmp_path / 'session.enc').exists()


def test_os_vault_wins_and_drops_an_older_encrypted_copy(tmp_path):
    fallback = EncryptedFileVault(tmp_path / 'session.enc', secret=b'm')
    assert fallback.save('old')
    os_vault = Safe()
    vault = SessionVault(os_vault, fallback=fallback)
    assert vault.load() == 'old'                     # migrated after a keyring outage
    assert vault.save('new') and os_vault.token == 'new' and not (tmp_path / 'session.enc').exists()
    assert vault.load() == 'new'


def test_plaintext_keyring_plugins_stay_refused_even_with_a_fallback(tmp_path):
    class Plain:
        __module__ = 'keyrings.alt.file'
        def set_password(self, *a): pytest.fail('no plaintext keyring')
    fallback = EncryptedFileVault(tmp_path / 'session.enc', secret=b'm')
    vault = SessionVault(Plain(), fallback=fallback)
    assert vault.backend is None and vault.save('secret') and vault.load() == 'secret'
    assert b'secret' not in (tmp_path / 'session.enc').read_bytes()


def test_a_keyring_chainer_is_unwrapped_to_the_os_vault():
    class Chainer:
        __module__ = 'keyring.backends.chainer'
        backends = [type('Plain', (), {'__module__': 'keyrings.alt.file'})(), Safe()]
    vault = SessionVault(Chainer())
    assert isinstance(vault.backend, Safe) and vault.save('x') and vault.load() == 'x'


def test_an_injected_vault_has_no_implicit_file_fallback():
    vault = SessionVault(Safe())
    assert vault.fallback is None and vault.persistent


def test_vault_paths_per_platform(tmp_path):
    assert credentials.config_dir('linux', {}, tmp_path) == tmp_path / '.config' / 'KINOSOTA'
    assert credentials.config_dir('linux', {'XDG_CONFIG_HOME': str(tmp_path / 'x')}, tmp_path) == tmp_path / 'x' / 'KINOSOTA'
    assert credentials.config_dir('darwin', {}, tmp_path) == tmp_path / 'Library' / 'Application Support' / 'KINOSOTA'
    assert credentials.config_dir('win32', {'LOCALAPPDATA': str(tmp_path / 'L')}, tmp_path) == tmp_path / 'L' / 'KINOSOTA'
    assert isinstance(credentials.default_fallback('linux'), EncryptedFileVault)
    assert isinstance(credentials.default_fallback('darwin'), EncryptedFileVault)


@pytest.mark.skipif(sys.platform != 'win32', reason='DPAPI exists only on Windows')
def test_dpapi_round_trip(tmp_path):
    vault = credentials.DpapiFileVault(tmp_path / 'session.dpapi')
    assert vault.save('secret') and vault.load() == 'secret' and b'secret' not in (tmp_path / 'session.dpapi').read_bytes()


def test_machine_secret_is_stable():
    assert credentials.machine_secret() == credentials.machine_secret()


# ---------------- the PC id is created on first real use, never at start-up ----------------
class MemorySettings:
    def __init__(self): self.values, self.syncs = {}, 0
    def value(self, key, default=None): return self.values.get(key, default)
    def setValue(self, key, value): self.values[key] = value
    def sync(self): self.syncs += 1


def test_device_id_is_not_written_at_start_up_only_on_first_use():
    from kinosota_player.preferences import Preferences
    settings = MemorySettings()
    prefs = Preferences(settings)
    api = Api('https://watch.scenrix.com', transport=httpx.MockTransport(lambda r: httpx.Response(500)))
    api.device_id, api.device_provider = prefs.peek_device_id(), prefs.get_device_id
    assert api.device_id == '' and settings.values == {} and settings.syncs == 0
    identity = api.desktop_identity()
    assert identity['client_kind'] == 'desktop' and identity['device_id'].startswith('kp-')
    assert settings.values['desktop_device_id'] == identity['device_id']
    assert Preferences(settings).peek_device_id() == identity['device_id'] == api.desktop_identity()['device_id']

