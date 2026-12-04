"""The player's session vault: an OS credential vault first, a native encrypted file second.

Never a plaintext secret on disk:

1. The OS vault through ``keyring`` (only SecretService / libsecret / KWallet on
   Linux, Keychain on macOS, Credential Locker on Windows). Arbitrary or
   plaintext ``keyring`` plugins (keyrings.alt and friends) are refused.
2. When that vault is missing or broken (no Secret Service daemon, a headless
   or minimal Linux desktop, a locked KWallet...), a native encrypted file bound
   to this OS user and machine, built only from the standard library (no new
   packages for PyInstaller):

   - Windows: Win32 DPAPI (``CryptProtectData``) -> ``%LOCALAPPDATA%/KINOSOTA/session.dpapi``;
   - Linux / macOS: ``session.enc`` (mode 0600, in ``~/.config/KINOSOTA`` or
     ``~/Library/Application Support/KINOSOTA``) sealed with a random 16-byte
     salt, PBKDF2-HMAC-SHA256 over the machine id (``/etc/machine-id`` /
     ``IOPlatformUUID``) and the uid, a SHA-256 counter keystream and an
     encrypt-then-MAC HMAC-SHA256 tag checked with ``hmac.compare_digest``.

   The file fallback keeps tokens unreadable on disk, in backups and on another
   machine or account; like any vault without a user secret it does not stop
   malware already running as the same user.

``persistent`` tells the UI whether "Запомнить вход" can survive a restart.
"""
import base64
import ctypes
import hashlib
import hmac
import os
import secrets
import subprocess
import sys
import uuid
from pathlib import Path

SERVICE = 'com.kinosota.player'
ACCOUNT = 'session'
APP_DIR = 'KINOSOTA'
# OS vaults only. keyring.backends.chainer is unwrapped to the first allowed vault.
ALLOWED = ('keyring.backends.SecretService', 'keyring.backends.libsecret', 'keyring.backends.kwallet',
           'keyring.backends.macOS', 'keyring.backends.Windows')
MAGIC = b'KSV1'
SALT_BYTES = 16
TAG_BYTES = 32
KDF_ROUNDS = 200_000
MAX_FILE = 64 * 1024


def _allowed(backend):
    return backend is not None and type(backend).__module__.startswith(ALLOWED)


def _os_vault(backend):
    """The accepted OS vault behind ``backend`` (a chainer is searched), or None."""
    if _allowed(backend):
        return backend
    for inner in getattr(backend, 'backends', None) or ():
        if _allowed(inner):
            return inner
    return None


def config_dir(platform=None, env=None, home=None) -> Path:
    platform = platform or sys.platform
    env = os.environ if env is None else env
    home = Path(home) if home is not None else Path.home()
    if platform.startswith('win'):
        return Path(env.get('LOCALAPPDATA') or home / 'AppData' / 'Local') / APP_DIR
    if platform == 'darwin':
        return home / 'Library' / 'Application Support' / APP_DIR
    return Path(env.get('XDG_CONFIG_HOME') or home / '.config') / APP_DIR


def _write_private(path: Path, data: bytes) -> None:
    """Atomic 0600 write (the directory is 0700); never a world-readable moment."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    tmp = path.with_name(path.name + '.tmp')
    try:
        tmp.unlink()
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _read(path: Path) -> bytes:
    try:
        if path.stat().st_size > MAX_FILE:
            return b''
        return path.read_bytes()
    except OSError:
        return b''


def _remove(path: Path) -> None:
    for p in (path, path.with_name(path.name + '.tmp')):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            pass


# ---------------- Linux / macOS: stdlib authenticated encryption ----------------
def machine_secret(platform=None) -> bytes:
    """Stable per-machine + per-user key material (never stored)."""
    platform = platform or sys.platform
    ident = ''
    if platform == 'darwin':
        try:
            out = subprocess.run(['/usr/sbin/ioreg', '-rd1', '-c', 'IOPlatformExpertDevice'],
                                 capture_output=True, text=True, timeout=5).stdout
            for line in out.splitlines():
                if 'IOPlatformUUID' in line:
                    ident = line.split('=', 1)[1].strip().strip('"')
                    break
        except Exception:
            ident = ''
    else:
        for name in ('/etc/machine-id', '/var/lib/dbus/machine-id'):
            try:
                ident = Path(name).read_text().strip()
            except OSError:
                continue
            if ident:
                break
    if not ident:
        ident = f'node:{uuid.getnode():x}'
    uid = os.getuid() if hasattr(os, 'getuid') else 0
    return f'{SERVICE}|{ident}|{uid}|{Path.home()}'.encode()


def _keys(secret: bytes, salt: bytes):
    key = hashlib.pbkdf2_hmac('sha256', secret, salt, KDF_ROUNDS, dklen=64)
    return key[:32], key[32:]


def _keystream_xor(key: bytes, data: bytes) -> bytes:
    out = bytearray(len(data))
    for block in range(0, len(data), 32):
        pad = hashlib.sha256(key + block.to_bytes(8, 'big')).digest()
        chunk = data[block:block + 32]
        out[block:block + len(chunk)] = bytes(a ^ b for a, b in zip(chunk, pad))
    return bytes(out)


def seal(plain: bytes, secret: bytes) -> bytes:
    salt = secrets.token_bytes(SALT_BYTES)
    enc_key, mac_key = _keys(secret, salt)
    cipher = _keystream_xor(enc_key, plain)
    tag = hmac.new(mac_key, MAGIC + salt + cipher, hashlib.sha256).digest()
    return MAGIC + salt + tag + cipher


def unseal(blob: bytes, secret: bytes) -> bytes | None:
    head = len(MAGIC) + SALT_BYTES + TAG_BYTES
    if len(blob) < head or not blob.startswith(MAGIC):
        return None
    salt = blob[len(MAGIC):len(MAGIC) + SALT_BYTES]
    tag = blob[len(MAGIC) + SALT_BYTES:head]
    cipher = blob[head:]
    enc_key, mac_key = _keys(secret, salt)
    if not hmac.compare_digest(tag, hmac.new(mac_key, MAGIC + salt + cipher, hashlib.sha256).digest()):
        return None
    return _keystream_xor(enc_key, cipher)


class EncryptedFileVault:
    """``session.enc``: sealed with a key derived from this machine and OS user."""
    kind = 'encrypted-file'

    def __init__(self, path: Path | None = None, secret: bytes | None = None):
        self.path = Path(path) if path is not None else config_dir() / 'session.enc'
        self._secret = secret

    @property
    def secret(self) -> bytes:
        if self._secret is None:
            self._secret = machine_secret()
        return self._secret

    def load(self) -> str:
        blob = _read(self.path)
        plain = unseal(blob, self.secret) if blob else None
        try:
            return plain.decode() if plain else ''
        except UnicodeDecodeError:
            return ''

    def save(self, token: str) -> bool:
        try:
            _write_private(self.path, seal(token.encode(), self.secret))
            return True
        except Exception:
            return False

    def clear(self) -> None:
        _remove(self.path)


# ---------------- Windows: DPAPI ----------------
class _Blob(ctypes.Structure):
    _fields_ = [('cbData', ctypes.c_uint32), ('pbData', ctypes.POINTER(ctypes.c_char))]


def _blob(data: bytes):
    buf = ctypes.create_string_buffer(data, len(data))
    return _Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf


def _dpapi(data: bytes, protect: bool) -> bytes | None:
    try:
        crypt32 = ctypes.windll.crypt32
        kernel32 = ctypes.windll.kernel32
    except AttributeError:
        return None
    src, _keep = _blob(data)
    entropy, _keep2 = _blob(SERVICE.encode())
    out = _Blob()
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    ok = fn(ctypes.byref(src), None, ctypes.byref(entropy), None, None, 0x01, ctypes.byref(out))  # UI_FORBIDDEN
    if not ok:
        return None
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(out.pbData)


class DpapiFileVault:
    """``session.dpapi``: Windows DPAPI, readable only by this Windows user."""
    kind = 'dpapi-file'

    def __init__(self, path: Path | None = None):
        self.path = Path(path) if path is not None else config_dir() / 'session.dpapi'

    def load(self) -> str:
        blob = _read(self.path)
        if not blob:
            return ''
        try:
            plain = _dpapi(base64.b64decode(blob, validate=True), protect=False)
            return plain.decode() if plain else ''
        except Exception:
            return ''

    def save(self, token: str) -> bool:
        try:
            sealed = _dpapi(token.encode(), protect=True)
            if not sealed:
                return False
            _write_private(self.path, base64.b64encode(sealed))
            return True
        except Exception:
            return False

    def clear(self) -> None:
        _remove(self.path)


def default_fallback(platform=None):
    platform = platform or sys.platform
    if platform.startswith('win'):
        return DpapiFileVault() if hasattr(ctypes, 'windll') else None
    return EncryptedFileVault()


class SessionVault:
    """OS vault first; the native encrypted file when the OS vault is absent or fails.

    ``SessionVault(backend)`` (an injected keyring backend, as in tests) has no
    file fallback unless one is passed explicitly: a refused plaintext plugin
    then means "nothing persists".
    """

    def __init__(self, backend=None, fallback=None):
        auto = backend is None
        try:
            if backend is None:
                import keyring
                backend = keyring.get_keyring()
            self.backend = _os_vault(backend)
        except Exception:
            self.backend = None
        if fallback is None and auto:
            try:
                fallback = default_fallback()
            except Exception:
                fallback = None
        self.fallback = fallback or None

    @property
    def persistent(self) -> bool:
        return bool(self.backend or self.fallback)

    def load(self):
        if self.backend:
            try:
                token = self.backend.get_password(SERVICE, ACCOUNT) or ''
                if token:
                    return token
            except Exception:
                pass
        if self.fallback:
            try:
                return self.fallback.load() or ''
            except Exception:
                return ''
        return ''

    def save(self, token):
        if self.backend:
            try:
                self.backend.set_password(SERVICE, ACCOUNT, token)
                if self.fallback:
                    # One copy only: the OS vault took it, drop an older encrypted file.
                    self.fallback.clear()
                return True
            except Exception:
                pass
        if self.fallback:
            try:
                return bool(self.fallback.save(token))
            except Exception:
                return False
        return False

    def clear(self):
        if self.backend:
            try:
                self.backend.delete_password(SERVICE, ACCOUNT)
            except Exception:
                pass
        if self.fallback:
            try:
                self.fallback.clear()
            except Exception:
                pass
