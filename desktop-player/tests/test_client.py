import json
import sys
import httpx
import pytest
from kinosota_player.api import Api,ApiError
from kinosota_player.credentials import SessionVault
from kinosota_player.engine import Mpv

@pytest.mark.parametrize('origin',['http://example.com','https://u:p@example.com','https://example.com/path','https://example.com?x=1'])
def test_plain_https_origin_only(origin):
    with pytest.raises(ValueError):Api(origin)

def test_login_otp_search_and_paid_recheck():
    calls=[]
    def serve(r):
        calls.append(r)
        if r.url.path.endswith('/auth/login'):
            assert json.loads(r.content)=={'username_or_email':'viewer','password':'fixture'}
            assert r.headers['X-TOTP-Code']=='123456'
            return httpx.Response(200,json={'access_token':'opaque-session'})
        assert r.headers['Authorization']=='Bearer opaque-session'
        return httpx.Response(200,json={'ok':True,'username':'viewer','items':[]})
    api=Api(transport=httpx.MockTransport(serve));assert api.login('viewer','fixture','123456')['ok']
    api.search('Сказка & море',2)
    assert calls[-2].url.path=='/api/v1/desktop/access'
    assert calls[-1].url.params['q']=='Сказка & море' and calls[-1].url.params['page']=='2'
    assert 'password' not in str(calls[-1].url)
    api.close()

@pytest.mark.parametrize('path',['https://evil.test','//evil.test','relative'])
def test_no_credential_forwarding(path):
    api=Api(transport=httpx.MockTransport(lambda r:pytest.fail('must not send')));api.token='secret'
    with pytest.raises(ValueError):api.request('GET',path)
    api.close()

def test_redirect_not_followed_and_errors_do_not_echo_tokens():
    seen=[]
    def serve(r):seen.append(r);return httpx.Response(302,headers={'Location':'https://evil.test/?token=private'})
    api=Api(transport=httpx.MockTransport(serve));api.token='private'
    with pytest.raises(ApiError) as e:api.access()
    assert len(seen)==1 and 'private' not in str(e.value)
    api.close()

def test_expired_session_removed():
    api=Api(transport=httpx.MockTransport(lambda r:httpx.Response(401,json={'detail':'private'})));api.token='private'
    with pytest.raises(ApiError):api.access()
    assert api.token=='';api.close()

def test_subscription_denial_stops_catalog_request():
    calls=[]
    def serve(r):calls.append(r);return httpx.Response(403,json={'detail':{'code':'PLAYER_SUBSCRIPTION_REQUIRED'}})
    api=Api(transport=httpx.MockTransport(serve));api.token='private'
    with pytest.raises(ApiError):api.search('test')
    assert len(calls)==1 and calls[0].url.path.endswith('/desktop/access');api.close()

def test_no_plaintext_vault():
    class Plain:
        def set_password(self,*a):pytest.fail('no disk secret')
    vault=SessionVault(Plain());assert not vault.save('secret') and vault.load()==''

def test_os_vault_round_trip_and_failure():
    class Safe:
        __module__='keyring.backends.SecretService'
        token=''
        def get_password(self,*a):return self.token
        def set_password(self,*a):self.token=a[-1]
        def delete_password(self,*a):self.token=''
    vault=SessionVault(Safe());assert vault.save('secret');assert vault.load()=='secret';vault.clear();assert not vault.load()

@pytest.mark.parametrize('url',['http://media.test/a','file:///etc/passwd','https://u:p@media.test/a'])
def test_mpv_only_https(url):
    with pytest.raises(ValueError):Mpv('/nonexistent').start(url)

def test_mpv_tokens_only_in_ipc(monkeypatch):
    from kinosota_player import engine
    seen=[];commands=[]
    class Proc:
        def poll(self):return None
        def terminate(self):pass
        def wait(self,timeout):return 0
    monkeypatch.setattr(engine.subprocess,'Popen',lambda argv,**kw:(seen.append(argv) or Proc()))
    mpv=Mpv('mpv');monkeypatch.setattr(mpv,'command',lambda c:commands.append(c))
    mpv.start('https://media.test/stream?token=private')
    assert not any('private' in s or 'https://' in s for s in seen[0])
    assert commands==[['loadfile','https://media.test/stream?token=private','replace']]
    assert '--no-config' in seen[0] and '--tls-verify=no' not in seen[0]
    mpv.stop()


def test_missing_media_message_is_not_a_codec_or_subscription_error():
    def handler(request):
        return httpx.Response(410,json={'detail':{'code':'MEDIA_UNAVAILABLE'}})
    api=Api(transport=httpx.MockTransport(handler))
    with pytest.raises(ApiError) as err:api.start('deleted-fixture')
    assert err.value.code=='MEDIA_UNAVAILABLE'
    assert 'Фильм больше недоступен на сайте' in str(err.value)
    assert 'кодек' not in str(err.value) and 'подписк' not in str(err.value)
    api.close()


def test_frozen_mpv_restores_original_loader_path(monkeypatch):
    from kinosota_player.engine import child_environment
    from kinosota_player import engine
    monkeypatch.setattr(engine.sys,'frozen',True,raising=False)
    monkeypatch.setattr(engine.sys,'platform','linux')
    monkeypatch.setenv('LD_LIBRARY_PATH','/tmp/_MEI_123')
    monkeypatch.setenv('LD_LIBRARY_PATH_ORIG','/trusted/system/lib')
    assert child_environment()['LD_LIBRARY_PATH']=='/trusted/system/lib'
    assert 'LD_LIBRARY_PATH_ORIG' not in child_environment()
    monkeypatch.delenv('LD_LIBRARY_PATH_ORIG')
    assert 'LD_LIBRARY_PATH' not in child_environment()
    assert engine.os.environ['LD_LIBRARY_PATH']=='/tmp/_MEI_123'


def test_ipc_waits_for_matching_acknowledgement():
    import time
    parts=iter([b'{"event":"idle"}\n{"request_',b'id":"request","error":"success","data":42}\n'])
    assert Mpv._response(lambda:next(parts),'request',time.monotonic()+1)==42

# Short IDs keep the 1 MiB payload out of Windows PYTEST_CURRENT_TEST and CI log lines.
@pytest.mark.parametrize('data,exception',[(b'',OSError),(b'{"request_id":"r","error":"invalid parameter"}\n',RuntimeError),(b'x'*1048577,OSError)],ids=['closed','rejected','oversize'])
def test_ipc_rejects_failure_without_echoing_media_token(data,exception):
    import time
    with pytest.raises(exception):Mpv._response(lambda:data,'r',time.monotonic()+1)


def test_account_uses_existing_authenticated_profile_endpoint():
    import httpx
    from kinosota_player.api import Api
    seen=[]
    def handle(request):
        seen.append((request.method,request.url.path,request.headers.get('Authorization')))
        return httpx.Response(200,json={'username':'viewer','email':'viewer@example.com','subscription_status':'free'})
    api=Api(transport=httpx.MockTransport(handle));api.token='fixture-token'
    assert api.account()['subscription_status']=='free'
    assert seen==[('GET','/api/v1/account','Bearer fixture-token')]
    api.close()


@pytest.mark.skipif(sys.platform == 'win32', reason='Exercises POSIX #!/bin/sh mpv stand-ins')
def test_mpv_validation_rejects_broken_opt_binary_and_falls_back_to_system_mpv(tmp_path, monkeypatch):
    from kinosota_player import engine
    broken_opt = tmp_path / 'opt_mpv'
    broken_opt.write_text('#!/bin/sh\nexit 127\n')
    broken_opt.chmod(0o755)
    working_sys = tmp_path / 'sys_mpv'
    working_sys.write_text('#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexit 0\n')
    working_sys.chmod(0o755)

    assert not engine._is_executable_mpv(broken_opt)
    assert engine._is_executable_mpv(working_sys)
    assert not engine._is_executable_mpv(tmp_path / 'missing_mpv')

    monkeypatch.setattr(engine.sys, 'platform', 'linux')
    monkeypatch.setattr(engine, 'OPT_LINUX_MPV', broken_opt)
    monkeypatch.setattr(engine.shutil, 'which', lambda name: str(working_sys) if name == 'mpv' else None)
    mpv = engine.Mpv()
    assert mpv.executable == str(working_sys)
    assert '--osd-level=0' in mpv._base_args()


def test_mpv_probe_timeout_tolerates_cold_first_launch(monkeypatch, tmp_path):
    """0.4.5: a 1 s probe made a healthy cold-start bundle look like "mpv is not installed"."""
    import os
    import subprocess
    from kinosota_player import engine
    assert engine.MPV_PROBE_TIMEOUT >= 8
    fake = tmp_path / ('mpv.exe' if os.name == 'nt' else 'mpv')
    fake.write_bytes(b'')
    fake.chmod(0o755)
    seen = {}
    def run(args, **kwargs):
        seen.update(kwargs, args=args)
        return subprocess.CompletedProcess(args, 0)
    monkeypatch.setattr(engine.subprocess, 'run', run)
    assert engine._is_executable_mpv(fake)
    assert seen['args'] == [str(fake), '--version'] and seen['timeout'] == engine.MPV_PROBE_TIMEOUT
    def slow(args, **kwargs):
        raise subprocess.TimeoutExpired(args, kwargs['timeout'])
    monkeypatch.setattr(engine.subprocess, 'run', slow)
    assert not engine._is_executable_mpv(fake)


@pytest.mark.skipif(sys.platform == 'win32', reason='Exercises POSIX #!/bin/sh mpv stand-ins')
def test_bundled_mpv_slow_version_probe_is_still_selected(tmp_path, monkeypatch):
    """A bundled mpv answering --version after 1.5 s (cold dylib load) must win over PATH."""
    from kinosota_player import engine
    bundle = tmp_path / 'mpv'
    bundle.mkdir()
    slow_mpv = bundle / 'mpv'
    slow_mpv.write_text('#!/bin/sh\nsleep 1.5\nexit 0\n')
    slow_mpv.chmod(0o755)
    monkeypatch.setattr(engine.sys, '_MEIPASS', str(tmp_path), raising=False)
    monkeypatch.setattr(engine.shutil, 'which', lambda name: None)
    assert engine.Mpv().executable == str(slow_mpv)
    hung = tmp_path / 'hung_mpv'
    hung.write_text('#!/bin/sh\nexec sleep 30\n')
    hung.chmod(0o755)
    monkeypatch.setattr(engine, 'MPV_PROBE_TIMEOUT', 0.3)
    assert not engine._is_executable_mpv(hung)


def test_the_external_mpv_window_binds_the_wheel_to_volume_and_never_seeks(tmp_path):
    import tempfile
    from pathlib import Path
    from kinosota_player import engine
    mpv = engine.Mpv(executable=str(tmp_path / 'mpv'))
    assert not any(a.startswith('--input-conf=') for a in mpv._base_args())  # No private directory yet.
    mpv.directory = tempfile.TemporaryDirectory(prefix='kinosota-player-test-')
    try:
        args = mpv._base_args()
        conf = [a.split('=', 1)[1] for a in args if a.startswith('--input-conf=')]
        assert len(conf) == 1 and Path(conf[0]).parent == Path(mpv.directory.name)
        bindings = dict(line.split(' ', 1) for line in Path(conf[0]).read_text(encoding='utf-8').splitlines())
        step = engine.WHEEL_VOLUME_STEP
        quit_code = f'quit {engine.VIEWER_QUIT_EXIT_CODE}'
        assert bindings == {'WHEEL_UP': f'add volume {step}', 'WHEEL_DOWN': f'add volume -{step}',
                            'WHEEL_LEFT': 'ignore', 'WHEEL_RIGHT': 'ignore',
                            # 0.4.9: the viewer's quit is told apart from an end-of-file of a dropped stream.
                            'q': quit_code, 'Q': quit_code, 'CLOSE_WIN': quit_code, 'STOP': quit_code,
                            'POWER': quit_code}
        assert not any('seek' in command for command in bindings.values())
    finally:
        mpv.directory.cleanup()
