"""Cross-platform firewall checks, OS-native allow helpers and clear viewer instructions for the LAN TV bridge."""
import ctypes
import dataclasses
from dataclasses import dataclass
import base64
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys

from .engine import child_environment, native_loader
from .preferences import translate

LAN_CIDRS = ('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '169.254.0.0/16')
DEFAULT_PORT = 18470
LINUX_HELPER = '/usr/libexec/kinosota-tv-bridge-firewall'
LINUX_STAMP = '/var/lib/kinosota-tv-bridge/allowed-ports'
WINDOWS_RULE_NAME = 'KINOSOTA Player TV Bridge'
WINDOWS_PORT_RANGE = '18470-18489'
MAC_SOCKETFILTERFW = '/usr/libexec/ApplicationFirewall/socketfilterfw'
_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


@dataclass(frozen=True)
class FirewallStatus:
    state: str  # ready | prompt | blocked | unknown
    title: str
    detail: str
    steps: tuple = ()
    can_fix: bool = False
    action_label: str = ''
    can_open_settings: bool = False
    settings_label: str = ''
    manual_command: str = ''


def _tr(text, language='ru', **params):
    rendered = translate(text, language)
    return rendered.format(**params) if params else rendered


def validate_port(port):
    if isinstance(port, bool) or not isinstance(port, int) or not (1024 <= port <= 65535):
        raise ValueError('Invalid bridge port')
    return port


def _run_quiet(argv, timeout=3.0, env=None):
    merged = child_environment()
    merged.update({'LC_ALL': 'C', 'LANG': 'C'})
    if env:
        merged.update(env)
    with native_loader():
        return subprocess.run(
            [str(a) for a in argv],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=merged,
            creationflags=_NO_WINDOW,
        )


def _read_stamp_ports(stamp_path):
    try:
        lines = Path(stamp_path).read_text(encoding='utf-8').splitlines()
        return {line.strip() for line in lines if line.strip().isdigit()}
    except OSError:
        return set()


def _macos_app_bundle(executable):
    try:
        resolved = Path(executable or sys.executable).resolve()
    except OSError:
        resolved = Path(executable or sys.executable)
    for parent in (resolved, *resolved.parents):
        if parent.suffix == '.app':
            return str(parent)
    return str(resolved)


def _verified_lan(language='ru'):
    return FirewallStatus(
        state='ready',
        title=_tr('Связь с ТВ в домашней сети работает', language),
        detail=_tr('Телевизор или телефон уже обращался к мосту — файрвол пропускает подключения.', language),
    )


# ---------------- Linux: what the kernel really does with the port (nftables / iptables-nft / UFW / other guards) ----------------
class NftBlocker(tuple):
    """(family, table, chain, priority text): a base INPUT chain that drops the port."""
    __slots__ = ()


_TABLE_RE = re.compile(r'^\s*table\s+(\S+)\s+(\S+)\s*\{')
_CHAIN_RE = re.compile(r'^\s*chain\s+(\S+)\s*\{')
_BASE_RE = re.compile(r'type\s+filter\s+hook\s+input\s+priority\s+([^;]+);(?:\s*policy\s+(\w+);)?')
_DPORT_RE = re.compile(r'dport\s+(\{[^}]*\}|\d+(?:-\d+)?)')
_JUMP_RE = re.compile(r'\b(?:jump|goto)\s+(\S+)')


def _port_in(spec, port):
    for token in spec.strip('{} ').split(','):
        token = token.strip()
        if re.fullmatch(r'\d+', token) and int(token) == port:
            return True
        low_high = re.fullmatch(r'(\d+)\s*-\s*(\d+)', token)
        if low_high and int(low_high.group(1)) <= port <= int(low_high.group(2)):
            return True
    return False


def _accepts_port(rule, port):
    if 'accept' not in rule or 'drop' in rule:
        return False
    stripped = re.sub(r'\b(?:counter|packets\s+\d+|bytes\s+\d+)\b', ' ', rule).split()
    if stripped == ['accept']:  # an unconditional accept
        return True
    return any(_port_in(m.group(1), port) for m in _DPORT_RE.finditer(rule))


def analyze_nft_ruleset(text, port):
    """Base input chains of ``nft list ruleset`` that would drop a new TCP connection to ``port`` (empty = nothing blocks it).

    A packet must be accepted by EVERY base chain on the input hook, so UFW accepting the port does not help when another table
    (a workstation guard, Docker, a hardening service) drops it earlier."""
    tables, family, table, chain = {}, '', '', ''
    for line in str(text or '').splitlines():
        found = _TABLE_RE.match(line)
        if found:
            family, table, chain = found.group(1), found.group(2), ''
            tables[(family, table)] = {}
            continue
        found = _CHAIN_RE.match(line)
        if found and table:
            chain = found.group(1)
            tables[(family, table)][chain] = {'base': None, 'rules': []}
            continue
        if table and chain:
            base = _BASE_RE.search(line)
            if base:
                tables[(family, table)][chain]['base'] = (base.group(1).strip(), (base.group(2) or 'accept').lower())
            elif line.strip() and line.strip() != '}':
                tables[(family, table)][chain]['rules'].append(line.strip())
    blockers = []
    for (fam, tab), chains in tables.items():
        for name, info in chains.items():
            if not info['base']:
                continue
            priority, policy = info['base']
            seen, stack, accepted, ends_with_drop = set(), [name], False, False
            while stack and not accepted:
                current = stack.pop()
                if current in seen or current not in chains:
                    continue
                seen.add(current)
                for rule in chains[current]['rules']:
                    if _accepts_port(rule, port):
                        accepted = True
                        break
                    jumped = _JUMP_RE.search(rule)
                    if jumped:
                        stack.append(jumped.group(1))
            tail = [r for r in info['rules'] if r][-1:] if info['rules'] else []
            if tail:
                words = re.sub(r'\b(?:counter|packets\s+\d+|bytes\s+\d+)\b', ' ', tail[0]).split()
                ends_with_drop = words in (['drop'], ['reject'])
            if not accepted and (policy == 'drop' or ends_with_drop):
                blockers.append(NftBlocker((fam, tab, name, priority)))
    return blockers


def nft_allow_command(blocker, port, nets=('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12')):
    family, table, chain = blocker[0], blocker[1], blocker[2]
    if not all(re.fullmatch(r'[A-Za-z0-9_.-]+', part) for part in (family, table, chain)):
        return ''
    validate_port(port)
    return 'sudo nft insert rule %s %s %s ip saddr { %s } tcp dport %d accept' % (family, table, chain, ', '.join(nets), port)


def _read_ruleset(run, is_file):
    """Root-only: one explicit pkexec prompt, only when the viewer pressed the full check."""
    if not (is_file('/usr/bin/pkexec') and is_file(LINUX_HELPER)):
        return None
    try:
        proc = run(['/usr/bin/pkexec', LINUX_HELPER, 'ruleset'], timeout=60.0)
    except (OSError, subprocess.SubprocessError):
        return None
    return proc.stdout if proc.returncode == 0 and 'table' in (proc.stdout or '') else None


# ---------------- Linux (UFW / firewalld) ----------------
def _systemctl_active(service, run, which):
    systemctl = which('systemctl')
    if not systemctl:
        return False
    try:
        return run([systemctl, 'is-active', '--quiet', service], timeout=1.5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _firewalld_allows(port, run, which):
    fw = which('firewall-cmd')
    if not fw:
        return False
    rule = 'rule family="ipv4" source address="192.168.0.0/16" port port="%d" protocol="tcp" accept' % port
    try:
        return run([fw, '--quiet', '--query-rich-rule=' + rule], timeout=2.0).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _deep_linux(port, language, run, is_file):
    """Full check with the real kernel ruleset. None = could not read it (no helper / password refused)."""
    text = _read_ruleset(run, is_file)
    if text is None:
        return None
    blockers = analyze_nft_ruleset(text, port)
    if not blockers:
        return FirewallStatus(
            state='prompt',
            title=_tr('Файрвол пропускает порт {port}', language, port=port),
            detail=_tr('В правилах компьютера нет запрета на порт {port}. Осталось убедиться, что телевизор в той же сети: откройте на телефоне адрес с этого экрана.', language, port=port),
            can_fix=False,
        )
    first = blockers[0]
    names = ', '.join('%s %s / %s' % (b[0], b[1], b[2]) for b in blockers)
    return FirewallStatus(
        state='blocked',
        title=_tr('Порт {port} блокирует другая защита компьютера', language, port=port),
        detail=_tr('Правило UFW для порта есть, но входящие подключения отбрасывает: {names}. Это отдельный файрвол или защитный сервис: разрешите в нём TCP {port} из домашней сети.', language, names=names, port=port),
        steps=(
            _tr('Выполните команду ниже в терминале (правило временное, до перезапуска этой защиты).', language),
            _tr('Чтобы сохранить его навсегда, добавьте такое же разрешение в конфигурацию этой защиты.', language),
        ),
        manual_command=nft_allow_command(first, port),
    )


def _inspect_linux(port, *, external_requests=0, language='ru', run=_run_quiet, which=shutil.which,
                   is_file=lambda p: Path(p).is_file(), stamp_path=LINUX_STAMP, deep=False):
    if external_requests > 0:
        return _verified_lan(language)
    if deep:
        verdict = _deep_linux(port, language, run, is_file)
        if verdict is not None:
            return verdict
    ufw_active = _systemctl_active('ufw', run, which)
    firewalld_active = _systemctl_active('firewalld', run, which)
    if not firewalld_active and which('firewall-cmd'):
        try:
            firewalld_active = run([which('firewall-cmd'), '--state'], timeout=1.5).returncode == 0
        except (OSError, subprocess.SubprocessError):
            firewalld_active = False
    if not ufw_active and not firewalld_active:
        return FirewallStatus(
            state='prompt',
            title=_tr('UFW и firewalld не активны', language),
            detail=_tr('Эти файрволы не мешают. Но на компьютере может быть другая защита (nftables, Docker, защитный сервис): проверьте с телефона или нажмите «Проверить» для полной проверки.', language),
        )
    stamped = str(port) in _read_stamp_ports(stamp_path)
    fwd_ok = (not firewalld_active) or _firewalld_allows(port, run, which)
    helper_ok = bool(is_file('/usr/bin/pkexec') and is_file(LINUX_HELPER))
    manual = 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port %d' % port
    if ((ufw_active and stamped) or not ufw_active) and fwd_ok:
        return FirewallStatus(
            state='prompt',
            title=_tr('Порт {port} разрешён в UFW. Осталось проверить с телефона', language, port=port),
            detail=_tr('Правило для домашней сети добавлено, но «открыт» подтверждает только реальный запрос из сети: откройте на телефоне в той же Wi-Fi адрес с этого экрана. Если страница не открылась, нажмите «Проверить»: плеер найдёт другую защиту, которая блокирует порт.', language),
            can_fix=helper_ok,
            action_label=_tr('Перепроверить порт {port}', language, port=port) if helper_ok else '',
            manual_command='' if helper_ok else manual,
        )
    names = ' / '.join(n for n, on in (('UFW', ufw_active), ('firewalld', firewalld_active)) if on)
    return FirewallStatus(
        state='blocked',
        title=_tr('Файрвол Linux ({names}) может блокировать порт {port}', language, names=names, port=port),
        detail=_tr('На Linux входящие запросы с телевизора и телефона блокируются молча без всплывающего окна.', language),
        steps=(
            _tr('Нажмите «Открыть порт {port} в файрволе» и подтвердите системный пароль.', language, port=port),
            _tr('Разрешение действует только для вашей домашней сети (192.168.x.x / 10.x.x.x / 172.16-31.x.x).', language),
        ) if helper_ok else (
            _tr('Откройте порт {port} для домашней сети командой в терминале:', language, port=port),
        ),
        can_fix=helper_ok,
        action_label=_tr('Открыть порт {port} в файрволе', language, port=port) if helper_ok else '',
        manual_command='' if helper_ok else manual,
    )


def linux_fix_command(port, helper_path=LINUX_HELPER, pkexec_path='/usr/bin/pkexec'):
    port = validate_port(port)
    if Path(pkexec_path).is_file() and Path(helper_path).is_file():
        return [str(pkexec_path), str(helper_path), 'allow', str(port)]
    return None


# ---------------- Windows Defender Firewall ----------------
def _ps_encoded(script):
    return base64.b64encode(script.encode('utf-16le')).decode('ascii')


def _windows_probe_script(exe_path):
    escaped = exe_path.replace("'", "''")
    return (
        "$ErrorActionPreference='SilentlyContinue';"
        "$exe='" + escaped + "';"
        "$profiles=@(Get-NetFirewallProfile | ForEach-Object { @{name=[string]$_.Name; enabled=[bool]$_.Enabled} });"
        "$cats=@(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory });"
        "$filters=Get-NetFirewallApplicationFilter | Where-Object { $_.Program -and ($_.Program -ieq $exe) };"
        "$byRule=@{};"
        "foreach($f in $filters){ $byRule[$f.InstanceID]=$true };"
        "$rules=@(Get-NetFirewallRule -Direction Inbound -Enabled True | Where-Object { $byRule.ContainsKey($_.Name) -or $_.DisplayName -eq 'KINOSOTA Player TV Bridge' } | ForEach-Object {"
        " @{name=[string]$_.DisplayName; action=[string]$_.Action; profile=[string]$_.Profile}"
        "});"
        "@{profiles=$profiles; categories=$cats; rules=$rules} | ConvertTo-Json -Depth 4 -Compress"
    )


def _profile_set(profile_text):
    tokens = {t.strip().lower() for t in str(profile_text or '').replace(',', ' ').split() if t.strip()}
    if not tokens or 'any' in tokens or 'all' in tokens:
        return {'domain', 'private', 'public'}
    return tokens


def _category_profile(category):
    low = str(category or '').strip().lower()
    if low.startswith('domain'):
        return 'domain'
    if low == 'private':
        return 'private'
    if low == 'public':
        return 'public'
    return ''


def evaluate_windows_snapshot(snapshot, port, language='ru'):
    profiles = snapshot.get('profiles') or []
    if isinstance(profiles, dict):
        profiles = [profiles]
    enabled_profiles = {str(p.get('name') or '').lower() for p in profiles if p.get('enabled')}
    if profiles and not enabled_profiles:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр Windows отключён', language),
            detail=_tr('Входящие подключения для ТВ не блокируются.', language),
            can_open_settings=True,
            settings_label=_tr('Параметры брандмауэра', language),
        )
    cats = snapshot.get('categories') or []
    if isinstance(cats, str):
        cats = [cats]
    active_cats = [c for c in (_category_profile(x) for x in cats) if c]
    needed = set(active_cats) & enabled_profiles if active_cats else (enabled_profiles or {'private'})

    rules = snapshot.get('rules') or []
    if isinstance(rules, dict):
        rules = [rules]

    blocked_profiles = set()
    allowed_profiles = set()
    for r in rules:
        action = str(r.get('action') or '').strip().lower()
        pset = _profile_set(r.get('profile'))
        if action == 'block':
            blocked_profiles |= pset
        elif action == 'allow':
            allowed_profiles |= pset

    if blocked_profiles & needed:
        return FirewallStatus(
            state='blocked',
            title=_tr('Брандмауэр Windows блокирует KINOSOTA Player', language),
            detail=_tr('Обнаружено запрещающее правило (обычно появляется после нажатия «Отмена» в окне Windows). ТВ не сможет подключиться.', language),
            steps=(
                _tr('Нажмите «Разрешить в брандмауэре Windows» и подтвердите запрос администратора (UAC).', language),
                _tr('Или откройте «Параметры брандмауэра» → «Разрешение взаимодействия с приложением» → найдите kinosota-player.exe и поставьте обе галочки («Частная» и «Публичная»).', language),
            ),
            can_fix=True,
            action_label=_tr('Разрешить в брандмауэре Windows', language),
            can_open_settings=True,
            settings_label=_tr('Параметры брандмауэра', language),
        )

    if 'public' in needed and 'private' in allowed_profiles and 'public' not in allowed_profiles:
        return FirewallStatus(
            state='blocked',
            title=_tr('Wi-Fi в Windows отмечен как «Общественная сеть»', language),
            detail=_tr('Разрешение дано только для «Частной сети», поэтому текущая домашняя сеть блокирует ТВ.', language),
            steps=(
                _tr('Нажмите «Разрешить в брандмауэре Windows», чтобы разрешить домашнюю подсеть для текущей сети.', language),
                _tr('Либо в параметрах брандмауэра поставьте галочку «Публичные» для KINOSOTA Player (или переключите профиль Wi-Fi в Windows на «Частный»).', language),
            ),
            can_fix=True,
            action_label=_tr('Разрешить в брандмауэре Windows', language),
            can_open_settings=True,
            settings_label=_tr('Параметры брандмауэра', language),
        )

    if needed and needed <= allowed_profiles:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр Windows: доступ для ТВ разрешён', language),
            detail=_tr('Разрешающее правило для локальной сети активно.', language),
            can_open_settings=True,
            settings_label=_tr('Параметры брандмауэра', language),
        )

    return FirewallStatus(
        state='prompt',
        title=_tr('Потребуется разрешение Брандмауэра Windows', language),
        detail=_tr('При включении «ТВ-моста» Windows покажет окно безопасности для порта {port}.', language, port=port),
        steps=(
            _tr('Когда появится окно Windows — поставьте галочки (для вашей текущей сети: Частной и/или Публичной) и нажмите «Разрешить».', language),
            _tr('Или нажмите «Разрешить в брандмауэре Windows» ниже, чтобы добавить правило заранее.', language),
        ),
        can_fix=True,
        action_label=_tr('Разрешить в брандмауэре Windows', language),
        can_open_settings=True,
        settings_label=_tr('Параметры брандмауэра', language),
    )


def _inspect_windows(port, executable, *, external_requests=0, language='ru', run=_run_quiet, which=shutil.which):
    if external_requests > 0:
        return _verified_lan(language)
    ps = which('powershell.exe') or which('powershell')
    exe = os.path.normpath(str(executable or sys.executable))
    if not ps:
        return FirewallStatus(
            state='prompt',
            title=_tr('Проверьте Брандмауэр Windows для KINOSOTA Player', language),
            detail=_tr('Если ТВ не подключается — разрешите входящие подключения для kinosota-player.exe.', language),
            steps=(
                _tr('Откройте «Параметры брандмауэра» → «Разрешение взаимодействия с приложением».', language),
                _tr('Найдите kinosota-player.exe, нажмите «Изменить параметры» и поставьте галочки («Частная» / «Публичная»).', language),
            ),
            can_open_settings=True,
            settings_label=_tr('Параметры брандмауэра', language),
        )
    try:
        proc = run([ps, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', _ps_encoded(_windows_probe_script(exe))], timeout=4.5)
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout.strip())
            if isinstance(data, dict):
                return evaluate_windows_snapshot(data, port, language=language)
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return FirewallStatus(
        state='prompt',
        title=_tr('Проверьте Брандмауэр Windows при включении моста', language),
        detail=_tr('При запуске моста Windows обычно просит подтвердить доступ в домашней сети.', language),
        steps=(
            _tr('В появившемся окне поставьте галочки (для вашей сети) и нажмите «Разрешить».', language),
            _tr('Если окно не появилось или вы нажали «Отмена» — нажмите «Разрешить в брандмауэре Windows».', language),
        ),
        can_fix=True,
        action_label=_tr('Разрешить в брандмауэре Windows', language),
        can_open_settings=True,
        settings_label=_tr('Параметры брандмауэра', language),
    )


def _windows_fix_script(exe_path):
    escaped = exe_path.replace("'", "''")
    return (
        "$ErrorActionPreference='Stop';"
        "$exe='" + escaped + "';"
        "Get-NetFirewallApplicationFilter | Where-Object { $_.Program -and ($_.Program -ieq $exe) } | ForEach-Object {"
        " $r=Get-NetFirewallRule -Name $_.InstanceID -ErrorAction SilentlyContinue;"
        " if($r -and ($r.Direction -eq 'Inbound') -and ($r.Action -eq 'Block' -or $r.DisplayName -eq 'KINOSOTA Player TV Bridge')){"
        "  Remove-NetFirewallRule -Name $_.InstanceID -ErrorAction SilentlyContinue"
        " }"
        "};"
        "Remove-NetFirewallRule -DisplayName 'KINOSOTA Player TV Bridge' -ErrorAction SilentlyContinue;"
        "New-NetFirewallRule -DisplayName 'KINOSOTA Player TV Bridge' -Direction Inbound -Action Allow "
        "-Program $exe -Protocol TCP -LocalPort '18470-18489' -RemoteAddress LocalSubnet "
        "-Profile Domain,Private,Public -Enabled True | Out-Null"
    )


# ---------------- macOS Application Firewall ----------------
def _inspect_macos(port, executable, *, external_requests=0, language='ru', run=_run_quiet, is_file=lambda p: Path(p).is_file()):
    if external_requests > 0:
        return _verified_lan(language)
    app_path = _macos_app_bundle(executable)
    is_app_bundle = app_path.endswith('.app')
    fw = MAC_SOCKETFILTERFW if is_file(MAC_SOCKETFILTERFW) else ''
    alf_enabled = None
    app_blocked = False
    if fw:
        try:
            st = run([fw, '--getglobalstate'], timeout=2.0)
            out = (st.stdout or '').lower()
            if 'disabled' in out or 'state = 0' in out:
                alf_enabled = False
            elif 'enabled' in out or 'state = 1' in out or 'state = 2' in out:
                alf_enabled = True
        except (OSError, subprocess.SubprocessError):
            pass
        if alf_enabled and is_app_bundle:
            try:
                blk = run([fw, '--getappblocked', app_path], timeout=2.0)
                app_blocked = 'is blocked' in (blk.stdout or '').lower()
            except (OSError, subprocess.SubprocessError):
                pass
    if alf_enabled is True or app_blocked:
        return FirewallStatus(
            state='blocked',
            title=_tr('Брандмауэр macOS может блокировать ТВ', language),
            detail=_tr('Включён встроенный брандмауэр macOS: без разрешения ТВ не достучится к порту {port}.', language, port=port),
            steps=(
                _tr('Нажмите «Разрешить в брандмауэре macOS» и подтвердите пароль системы, либо откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите KINOSOTA Player.', language) if is_app_bundle
                else _tr('Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите входящие подключения для KINOSOTA Player.', language),
                _tr('В macOS 15+ также проверьте «Конфиденциальность и безопасность» → «Локальная сеть» и включите тумблер для KINOSOTA Player.', language),
            ),
            can_fix=is_app_bundle and is_file('/usr/bin/osascript'),
            action_label=_tr('Разрешить в брандмауэре macOS', language) if is_app_bundle else '',
            can_open_settings=True,
            settings_label=_tr('Открыть настройки сети', language),
        )
    return FirewallStatus(
        state='ready',
        title=_tr('Брандмауэр macOS не блокирует мост', language),
        detail=_tr('Если macOS покажет окно «Разрешить поиск и подключение к устройствам в локальной сети» — обязательно нажмите «Разрешить».', language),
        steps=(
            _tr('Если ТВ не находит ПК в macOS 15+, откройте «Системные настройки» → «Конфиденциальность и безопасность» → «Локальная сеть» и включите KINOSOTA Player.', language),
        ),
        can_open_settings=True,
        settings_label=_tr('Открыть настройки сети', language),
    )


def _until_reached(status, external_requests, language='ru'):
    # The OS rules say the port should be open, but only a real request from the home network proves it:
    # a third-party firewall or antivirus is invisible here. 'ready' is therefore kept for a verified LAN contact.
    if external_requests > 0 or status.state != 'ready':
        return status
    hint = _tr('Но «открыт» подтверждает только реальный запрос из сети: откройте на телефоне в той же Wi-Fi адрес с этого экрана. Если страница не открылась, может мешать сторонний антивирус или файрвол.', language)
    return dataclasses.replace(status, state='prompt', detail=(status.detail + ' ' + hint).strip())


def inspect_firewall(port=DEFAULT_PORT, external_requests=0, system=None, executable=None, language='ru', *,
                     run=_run_quiet, which=shutil.which, is_file=lambda p: Path(p).is_file(),
                     stamp_path=LINUX_STAMP, deep=False):
    port = validate_port(int(port or DEFAULT_PORT))
    os_name = system or platform.system()
    if os_name == 'Linux':
        return _inspect_linux(port, external_requests=external_requests, language=language, run=run, which=which, is_file=is_file, stamp_path=stamp_path, deep=deep)
    if os_name == 'Windows':
        return _until_reached(_inspect_windows(port, executable, external_requests=external_requests, language=language, run=run, which=which), external_requests, language)
    if os_name == 'Darwin':
        return _until_reached(_inspect_macos(port, executable, external_requests=external_requests, language=language, run=run, is_file=is_file), external_requests, language)
    return FirewallStatus(state='unknown', title=_tr('Проверьте настройки сети', language), detail=_tr('Разрешите входящий TCP-порт {port} в домашней сети вручную.', language, port=port))


# ---------------- Elevation / Settings actions ----------------
def _apply_windows_elevated(executable, language='ru'):
    ps = shutil.which('powershell.exe') or 'powershell.exe'
    exe = os.path.normpath(str(executable or sys.executable))
    encoded = _ps_encoded(_windows_fix_script(exe))
    args = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + encoded

    class _ShellExecInfo(ctypes.Structure):
        _fields_ = [
            ('cbSize', ctypes.c_uint32),
            ('fMask', ctypes.c_uint32),
            ('hwnd', ctypes.c_void_p),
            ('lpVerb', ctypes.c_wchar_p),
            ('lpFile', ctypes.c_wchar_p),
            ('lpParameters', ctypes.c_wchar_p),
            ('lpDirectory', ctypes.c_wchar_p),
            ('nShow', ctypes.c_int),
            ('hInstApp', ctypes.c_void_p),
            ('lpIDList', ctypes.c_void_p),
            ('lpClass', ctypes.c_wchar_p),
            ('hkeyClass', ctypes.c_void_p),
            ('dwHotKey', ctypes.c_uint32),
            ('hIconOrMonitor', ctypes.c_void_p),
            ('hProcess', ctypes.c_void_p),
        ]

    info = _ShellExecInfo()
    info.cbSize = ctypes.sizeof(_ShellExecInfo)
    info.fMask = 0x00000040  # SEE_MASK_NOCLOSEPROCESS
    info.lpVerb = 'runas'
    info.lpFile = ps
    info.lpParameters = args
    info.nShow = 0  # SW_HIDE
    if not ctypes.windll.shell32.ShellExecuteExW(ctypes.byref(info)):
        return False, _tr('Запрос прав администратора отменён. Вы можете поставить галочки вручную в параметрах брандмауэра.', language)
    hproc = info.hProcess
    if not hproc:
        return True, _tr('Правило брандмауэра Windows добавлено для домашней сети.', language)
    try:
        ctypes.windll.kernel32.WaitForSingleObject(hproc, 15000)
        code = ctypes.c_uint32(1)
        ctypes.windll.kernel32.GetExitCodeProcess(hproc, ctypes.byref(code))
        if code.value == 0:
            return True, _tr('Правило брандмауэра Windows добавлено для домашней сети.', language)
        return False, _tr('Не удалось обновить правило брандмауэра Windows. Откройте параметры и поставьте галочки для kinosota-player.exe.', language)
    finally:
        ctypes.windll.kernel32.CloseHandle(hproc)


def apply_fix(port=DEFAULT_PORT, system=None, executable=None, language='ru', *, run=_run_quiet,
              is_file=lambda p: Path(p).is_file()):
    port = validate_port(int(port or DEFAULT_PORT))
    os_name = system or platform.system()
    if os_name == 'Linux':
        cmd = linux_fix_command(port)
        if not cmd:
            return False, 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port %d' % port
        try:
            proc = run(cmd, timeout=60.0)
        except (OSError, subprocess.SubprocessError):
            return False, _tr('Не удалось открыть системное окно подтверждения (pkexec).', language)
        if proc.returncode == 0:
            return True, _tr('Порт {port} открыт для домашней сети.', language, port=port)
        if proc.returncode in (126, 127):
            return False, _tr('Операция отменена. Вы можете открыть порт {port} вручную в настройках файрвола.', language, port=port)
        return False, _tr('Не удалось обновить правило файрвола. Проверьте настройки UFW / firewalld.', language)

    if os_name == 'Windows':
        return _apply_windows_elevated(executable, language=language)

    if os_name == 'Darwin':
        app_path = _macos_app_bundle(executable)
        if not app_path.endswith('.app') or not is_file('/usr/bin/osascript'):
            return False, _tr('Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите входящие подключения для KINOSOTA Player.', language)
        script = (
            'on run argv\n'
            'set p to quoted form of (item 1 of argv)\n'
            'do shell script "/usr/libexec/ApplicationFirewall/socketfilterfw --add " & p & " --unblockapp " & p with administrator privileges\n'
            'end run'
        )
        try:
            proc = run(['/usr/bin/osascript', '-e', script, app_path], timeout=60.0)
        except (OSError, subprocess.SubprocessError):
            return False, _tr('Операция отменена. Разрешите KINOSOTA Player в «Системных настройках» → «Сеть» → «Брандмауэр».', language)
        if proc.returncode == 0:
            return True, _tr('Входящие подключения в брандмауэре macOS разрешены.', language)
        return False, _tr('Операция отменена. Разрешите KINOSOTA Player в «Системных настройках» → «Сеть» → «Брандмауэр».', language)

    return False, _tr('Разрешите входящий TCP-порт {port} в домашней сети вручную.', language, port=port)


def open_settings(system=None):
    os_name = system or platform.system()
    with native_loader():
        env = child_environment()
        if os_name == 'Windows':
            ctrl = shutil.which('control.exe') or 'control.exe'
            subprocess.Popen([ctrl, '/name', 'Microsoft.WindowsFirewall'], env=env, creationflags=_NO_WINDOW)
            return True
        if os_name == 'Darwin':
            subprocess.Popen(['/usr/bin/open', 'x-apple.systempreferences:com.apple.Network-Settings.extension'], env=env)
            return True
    return False
