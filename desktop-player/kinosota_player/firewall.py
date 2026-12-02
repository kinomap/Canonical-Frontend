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
LINUX_CHECK = '/usr/libexec/kinosota-tv-bridge-check'
LINUX_POLICY = '/usr/share/polkit-1/actions/com.kinosota.player.tvbridge-check.policy'
PKEXEC = '/usr/bin/pkexec'
WINDOWS_RULE_NAME = 'KINOSOTA Player TV Bridge'
WINDOWS_PORT_RANGE = '18470-18489'
MAC_SOCKETFILTERFW = '/usr/libexec/ApplicationFirewall/socketfilterfw'
_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


@dataclass(frozen=True)
class FirewallStatus:
    # rules: ready | blocked | prompt (not verified) | unknown
    # diagnosis (0.3.8): off | checking | ready | blocked | network | busy | prompt | unknown
    state: str
    title: str
    detail: str
    steps: tuple = ()
    can_fix: bool = False
    action_label: str = ''
    can_open_settings: bool = False
    settings_label: str = ''
    manual_command: str = ''
    checks: tuple = ()  # ((True | False | None, text), ...): every step of the diagnosis, shown under «Подробности»
    fix_args: tuple = ()  # Linux: family:table:chain of other nftables guards the password helper may open
    vpn: tuple = ()  # names of active VPN adapters
    reason: str = ''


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
        title=_tr('Телевизор уже подключался к мосту', language),
        detail=_tr('Запрос из домашней сети дошёл до моста: файрвол пропускает подключения.', language),
        reason='lan_contact',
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
                ends_with_drop = bool(words) and words[0] in ('drop', 'reject')  # also «reject with icmpx admin-prohibited» (firewalld)
            if not accepted and (policy == 'drop' or ends_with_drop):
                blockers.append(NftBlocker((fam, tab, name, priority)))
    return blockers


def nft_allow_command(blocker, port, nets=('192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12')):
    family, table, chain = blocker[0], blocker[1], blocker[2]
    if not all(re.fullmatch(r'[A-Za-z0-9_.-]+', part) for part in (family, table, chain)):
        return ''
    validate_port(port)
    return 'sudo nft insert rule %s %s %s ip saddr { %s } tcp dport %d accept' % (family, table, chain, ', '.join(nets), port)


# ---------------- Linux: UFW / firewalld / nftables / legacy iptables ----------------
# Root-only state is read by the packaged read-only helper (polkit: no password for the active local session). It
# prints only JSON flags for the bridge port, never a raw ruleset. Changing rules always asks for the password.
IPTABLES_NFT_TABLES = {('ip', 'filter'), ('ip6', 'filter'), ('ip', 'nat'), ('ip', 'mangle'), ('ip', 'raw'), ('ip', 'security')}


def _systemctl_active(service, run, which):
    systemctl = which('systemctl')
    if not systemctl:
        return False
    try:
        return run([systemctl, 'is-active', '--quiet', service], timeout=1.5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def linux_check_available(is_file=lambda p: Path(p).is_file()):
    return bool(is_file(PKEXEC) and is_file(LINUX_CHECK) and is_file(LINUX_POLICY))


def linux_fix_available(is_file=lambda p: Path(p).is_file()):
    return bool(is_file(PKEXEC) and is_file(LINUX_HELPER))


def parse_linux_report(text):
    """The JSON line of the check helper (also printed by `allow` after the change). None = no usable report."""
    for line in reversed(str(text or '').splitlines()):
        line = line.strip()
        if not line.startswith('{'):
            continue
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict) and data.get('version') == 2 and isinstance(data.get('port'), int):
            return data
    return None


def read_linux_report(port, run=_run_quiet, is_file=lambda p: Path(p).is_file()):
    if not linux_check_available(is_file):
        return None
    try:
        proc = run([PKEXEC, LINUX_CHECK, str(validate_port(port))], timeout=20.0)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    report = parse_linux_report(proc.stdout)
    return report if report and report.get('port') == port else None


def _section(report, name):
    value = report.get(name)
    return value if isinstance(value, dict) else {}


def evaluate_linux_report(report, port, language='ru', *, fix_available=True):
    """Honest verdict from the real kernel state: ready only when nothing on the input path drops TCP <port>."""
    ufw, fwd, nft, legacy = (_section(report, n) for n in ('ufw', 'firewalld', 'nft', 'iptables_legacy'))
    blockers, fix_args, manual, checked = [], [], [], []
    if ufw.get('active'):
        if ufw.get('allows'):
            checked.append(_tr('UFW разрешает порт', language))
        else:
            blockers.append('UFW')
    if fwd.get('active'):
        if fwd.get('allows'):
            checked.append(_tr('firewalld разрешает порт', language))
        else:
            blockers.append('firewalld')
    if nft.get('available') and nft.get('readable') is False:
        return FirewallStatus(
            state='prompt',
            title=_tr('Правила nftables не прочитаны', language),
            detail=_tr('Системный помощник не смог прочитать nftables, поэтому плеер не может гарантировать, что порт {port} открыт.', language, port=port),
            can_fix=bool(fix_available),
            action_label=_tr('Открыть доступ для ТВ', language) if fix_available else '',
            reason='unverified',
        )
    nft_rows = [b for b in (nft.get('blockers') or []) if isinstance(b, dict)]
    for row in nft_rows:
        family, table, chain = (str(row.get(k) or '') for k in ('family', 'table', 'chain'))
        if (family, table) in IPTABLES_NFT_TABLES:
            if ufw.get('active'):
                continue  # the rules of UFW itself: already counted above
            blockers.append('iptables (%s %s / %s)' % (family, table, chain))
            manual.append('sudo iptables -I INPUT -p tcp -s 192.168.0.0/16 --dport %d -j ACCEPT' % port)
            continue
        if table == 'firewalld':
            if not fwd.get('active') or fwd.get('allows'):
                blockers.append('firewalld (%s)' % chain)
            continue
        blockers.append('nftables %s %s / %s' % (family, table, chain))
        if family in ('ip', 'inet') and all(re.fullmatch(r'[A-Za-z0-9_.-]{1,64}', p) for p in (table, chain)):
            fix_args.append('%s:%s:%s' % (family, table, chain))
        else:
            command = nft_allow_command((family, table, chain, ''), port)
            if command:
                manual.append(command)
    if legacy.get('blocks'):
        blockers.append('iptables-legacy')
        manual.append('sudo iptables-legacy -I INPUT -p tcp -s 192.168.0.0/16 --dport %d -j ACCEPT' % port)
    if not nft_rows and nft.get('readable'):
        checked.append(_tr('nftables: запретов нет', language))
    if not blockers:
        return FirewallStatus(
            state='ready',
            title=_tr('Файрвол Linux пропускает порт {port}', language, port=port),
            detail='; '.join(checked) or _tr('Ни одно правило не блокирует порт {port}.', language, port=port),
            reason='rules_ok',
        )
    fixable = bool(fix_available) and any(b.startswith(('UFW', 'firewalld', 'nftables')) for b in blockers)
    steps = [_tr('Нажмите «Открыть доступ для ТВ» и подтвердите системный пароль: плеер разрешит TCP {port} только для домашней сети и сразу перепроверит правила.', language, port=port)] if fixable else []
    if fix_args:
        steps.append(_tr('Правило в отдельной защите nftables действует до её перезапуска: чтобы сохранить его навсегда, добавьте такое же разрешение в её конфигурацию.', language))
    if manual:
        steps.append(_tr('То, что плеер не меняет сам, разрешите командой в терминале:', language))
    return FirewallStatus(
        state='blocked',
        title=_tr('Порт {port} блокирует: {names}', language, port=port, names=', '.join(blockers)),
        detail=_tr('Телевизор не сможет подключиться к мосту, пока TCP {port} из домашней сети запрещён.', language, port=port),
        steps=tuple(steps),
        can_fix=fixable,
        action_label=_tr('Открыть доступ для ТВ', language) if fixable else '',
        manual_command=manual[0] if manual else ('' if fixable else 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port %d' % port),
        fix_args=tuple(fix_args),
        reason='blocked',
    )


def _inspect_linux(port, *, external_requests=0, language='ru', run=_run_quiet, which=shutil.which,
                   is_file=lambda p: Path(p).is_file(), deep=False, **_ignored):
    if external_requests > 0:
        return _verified_lan(language)
    report = read_linux_report(port, run=run, is_file=is_file)
    if report is not None:
        return evaluate_linux_report(report, port, language, fix_available=linux_fix_available(is_file))
    # No packaged helper (a portable or source run) or polkit refused: nothing root-only can be read honestly.
    if _systemctl_active('ufw', run, which):
        manual = 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port %d' % port
    elif _systemctl_active('firewalld', run, which):
        manual = "sudo firewall-cmd --permanent --add-rich-rule='rule family=\"ipv4\" source address=\"192.168.0.0/16\" port port=\"%d\" protocol=\"tcp\" accept' && sudo firewall-cmd --reload" % port
    else:
        manual = 'sudo nft list ruleset | grep -n -e "hook input" -e "dport"'
    fixable = linux_fix_available(is_file)
    if fixable:
        # the helper is installed but polkit did not run the check (no active local session): the one-click fix
        # (system password) still works and re-reads the rules itself; no terminal command on such a system
        return FirewallStatus(
            state='prompt',
            title=_tr('Правила файрвола не проверены', language),
            detail=_tr('Система не разрешила проверку без пароля, поэтому плеер не обещает, что порт {port} открыт.', language, port=port),
            steps=(_tr('Нажмите «Открыть доступ для ТВ» и подтвердите системный пароль: плеер разрешит TCP {port} только для домашней сети и сразу перепроверит правила.', language, port=port),),
            can_fix=True,
            action_label=_tr('Открыть доступ для ТВ', language),
            reason='unverified',
        )
    return FirewallStatus(
        state='prompt',
        title=_tr('Правила файрвола не проверены', language),
        detail=_tr('Без системного помощника KINOSOTA (пакет .deb) плеер не может прочитать правила файрвола Linux, поэтому не обещает, что порт {port} открыт.', language, port=port),
        steps=(
            _tr('Установите плеер из пакета .deb: тогда проверка станет автоматической.', language),
            _tr('Или проверьте и разрешите TCP {port} из домашней сети вручную:', language, port=port),
        ),
        manual_command=manual,
        reason='unverified',
    )


def linux_fix_command(port, helper_path=LINUX_HELPER, pkexec_path=PKEXEC, chains=()):
    port = validate_port(port)
    if Path(pkexec_path).is_file() and Path(helper_path).is_file():
        safe = [c for c in chains if re.fullmatch(r'(?:ip|inet):[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.-]{1,64}', str(c))]
        return [str(pkexec_path), str(helper_path), 'allow', str(port), *safe]
    return None


# ---------------- Windows Defender Firewall ----------------
WINDOWS_RULE = 'KINOSOTA Player TV Bridge'
WINDOWS_PORT_RANGE = '18470-18489'
_VPN_ADAPTER_RE = re.compile(r'wireguard|wintun|tap-windows|openvpn|\bvpn\b|anyconnect|fortinet|forticlient|globalprotect|pangp|nordlynx|tailscale|zerotier|proton|mullvad|radmin|hamachi|softether', re.I)


def _ps_encoded(script):
    return base64.b64encode(script.encode('utf-16le')).decode('ascii')


def _windows_probe_script(exe_path, port=DEFAULT_PORT):
    escaped = exe_path.replace("'", "''")
    return (
        "$ErrorActionPreference='SilentlyContinue';"
        "$exe='" + escaped + "';$port=" + str(int(port)) + ";"
        "function Covers($lp){ foreach($x in @($lp)){ $s=[string]$x;"
        " if($s -match '^(\\d+)-(\\d+)$'){ if([int]$matches[1] -le $port -and $port -le [int]$matches[2]){ return $true } }"
        " elseif($s -match '^\\d+$' -and [int]$s -eq $port){ return $true } }; return $false };"
        "$profiles=@(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { @{name=[string]$_.Name; enabled=[string]$_.Enabled;"
        " inbound=[string]$_.DefaultInboundAction; allowInbound=[string]$_.AllowInboundRules; allowLocal=[string]$_.AllowLocalFirewallRules} });"
        "$cats=@(Get-NetConnectionProfile | ForEach-Object { [string]$_.NetworkCategory });"
        "$ids=@{};"
        "Get-NetFirewallApplicationFilter | Where-Object { $_.Program -and ($_.Program -ieq $exe) } | ForEach-Object { $ids[$_.InstanceID]='app' };"
        "Get-NetFirewallPortFilter -Protocol TCP | Where-Object { Covers $_.LocalPort } | ForEach-Object { if(-not $ids.ContainsKey($_.InstanceID)){ $ids[$_.InstanceID]='port' } };"
        "$rules=@(Get-NetFirewallRule -Direction Inbound -Enabled True | Where-Object { $ids.ContainsKey($_.Name) -or $_.DisplayName -eq '" + WINDOWS_RULE + "' } | ForEach-Object {"
        " @{name=[string]$_.DisplayName; action=[string]$_.Action; profile=[string]$_.Profile; match=[string]$ids[$_.Name]}"
        "});"
        "$adapters=@(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { @{name=[string]$_.Name; description=[string]$_.InterfaceDescription} });"
        "@{profiles=$profiles; categories=$cats; rules=$rules; adapters=$adapters} | ConvertTo-Json -Depth 4 -Compress"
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


def _gpo_flag(value, default=True):
    """GpoBoolean / bool from PowerShell: True | False | NotConfigured (= the Windows default)."""
    if isinstance(value, bool):
        return value
    text = str(value if value is not None else '').strip().lower()
    if text in ('true', '1', 'yes'):
        return True
    if text in ('false', '0', 'no'):
        return False
    return default


def _listify(value):
    if value is None:
        return []
    if isinstance(value, (dict, str)):
        return [value]
    return list(value)


def windows_vpn_adapters(snapshot):
    names = []
    for adapter in _listify(snapshot.get('adapters')):
        if not isinstance(adapter, dict):
            continue
        text = '%s %s' % (adapter.get('name') or '', adapter.get('description') or '')
        if _VPN_ADAPTER_RE.search(text):
            names.append(str(adapter.get('name') or adapter.get('description') or 'VPN'))
    return tuple(names)


def evaluate_windows_snapshot(snapshot, port, language='ru'):
    settings = {'can_open_settings': True, 'settings_label': _tr('Настройки ОС', language)}
    vpn = windows_vpn_adapters(snapshot)
    profiles = [p for p in _listify(snapshot.get('profiles')) if isinstance(p, dict)]
    by_name = {str(p.get('name') or '').lower(): p for p in profiles}
    enabled_profiles = {name for name, p in by_name.items() if _gpo_flag(p.get('enabled'))}
    active_cats = {c for c in (_category_profile(x) for x in _listify(snapshot.get('categories'))) if c}
    needed = (active_cats & enabled_profiles) if active_cats else (enabled_profiles or {'private'})
    if profiles and not needed:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр Windows отключён для текущей сети', language),
            detail=_tr('Входящие подключения от ТВ не блокируются.', language),
            vpn=vpn, reason='firewall_off', **settings,
        )
    closed = sorted(n for n in needed if n in by_name and not _gpo_flag(by_name[n].get('allowInbound')))
    if closed:
        return FirewallStatus(
            state='blocked',
            title=_tr('В Windows включено «Блокировать все входящие подключения»', language),
            detail=_tr('Для профиля сети «{profile}» Windows игнорирует любые разрешающие правила, поэтому ТВ не подключится.', language, profile=', '.join(closed)),
            steps=(
                _tr('Откройте «Настройки ОС» → «Брандмауэр и защита сети» → активная сеть и снимите галочку «Блокирует все входящие подключения».', language),
                _tr('Если параметр недоступен, его задаёт политика организации: обратитесь к администратору.', language),
            ),
            vpn=vpn, reason='block_all', **settings,
        )
    local_off = sorted(n for n in needed if n in by_name and not _gpo_flag(by_name[n].get('allowLocal')))
    if local_off:
        return FirewallStatus(
            state='blocked',
            title=_tr('Локальные правила брандмауэра отключены политикой', language),
            detail=_tr('Групповая политика запрещает локальные правила (профиль «{profile}»): разрешение KINOSOTA не будет действовать.', language, profile=', '.join(local_off)),
            steps=(_tr('Попросите администратора разрешить входящий TCP {port} из локальной подсети для kinosota-player.exe.', language, port=port),),
            vpn=vpn, reason='gpo', **settings,
        )
    fix = {'can_fix': True, 'action_label': _tr('Открыть доступ в Windows', language)}
    blocked_profiles, allowed_profiles = set(), set()
    for rule in _listify(snapshot.get('rules')):
        if not isinstance(rule, dict):
            continue
        action = str(rule.get('action') or '').strip().lower()
        pset = _profile_set(rule.get('profile'))
        if action == 'block':
            blocked_profiles |= pset
        elif action == 'allow':
            allowed_profiles |= pset
    if blocked_profiles & needed:
        return FirewallStatus(
            state='blocked',
            title=_tr('Брандмауэр Windows блокирует KINOSOTA Player', language),
            detail=_tr('Найдено запрещающее правило для программы или порта {port} (обычно после «Отмена» в окне Windows). Запрет сильнее любого разрешения.', language, port=port),
            steps=(
                _tr('Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC): плеер уберёт запрет и разрешит порт только для локальной подсети.', language),
                _tr('Или откройте «Настройки ОС» → «Разрешение взаимодействия с приложением» и отметьте kinosota-player.exe для «Частной» и «Публичной» сети.', language),
            ),
            vpn=vpn, reason='block_rule', **fix, **settings,
        )
    if needed and needed <= allowed_profiles:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр Windows пропускает порт {port}', language, port=port),
            detail=_tr('Разрешающее правило для локальной подсети действует в текущем профиле сети.', language),
            vpn=vpn, reason='rules_ok', **settings,
        )
    if needed and all(str(by_name.get(n, {}).get('inbound') or '').strip().lower() == 'allow' for n in needed):
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр Windows пропускает порт {port}', language, port=port),
            detail=_tr('Входящие подключения в текущем профиле разрешены по умолчанию.', language),
            vpn=vpn, reason='rules_ok', **settings,
        )
    if 'public' in needed and allowed_profiles and 'public' not in allowed_profiles:
        return FirewallStatus(
            state='blocked',
            title=_tr('Wi-Fi в Windows отмечен как «Общественная сеть»', language),
            detail=_tr('Разрешение дано только для «Частной сети», поэтому текущая сеть блокирует ТВ.', language),
            steps=(
                _tr('Нажмите «Открыть доступ в Windows»: разрешение для локальной подсети добавится для всех профилей.', language),
                _tr('Либо переключите профиль этой сети Wi-Fi в Windows на «Частная».', language),
            ),
            vpn=vpn, reason='public_profile', **fix, **settings,
        )
    return FirewallStatus(
        state='blocked',
        title=_tr('Нет разрешающего правила для порта {port}', language, port=port),
        detail=_tr('Брандмауэр Windows молча отбрасывает входящие подключения без правила: ТВ не подключится.', language),
        steps=(_tr('Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC): правило действует только для локальной подсети.', language),),
        vpn=vpn, reason='no_rule', **fix, **settings,
    )


def _inspect_windows(port, executable, *, external_requests=0, language='ru', run=_run_quiet, which=shutil.which):
    if external_requests > 0:
        return _verified_lan(language)
    ps = which('powershell.exe') or which('powershell')
    exe = os.path.normpath(str(executable or sys.executable))
    unverified = FirewallStatus(
        state='prompt',
        title=_tr('Правила Брандмауэра Windows не проверены', language),
        detail=_tr('Не удалось прочитать правила брандмауэра. Создайте правило для порта {port}, чтобы ТВ мог подключиться.', language, port=port),
        steps=(_tr('Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC).', language),),
        can_fix=True,
        action_label=_tr('Открыть доступ в Windows', language),
        can_open_settings=True,
        settings_label=_tr('Настройки ОС', language),
        reason='unverified',
    )
    if not ps:
        return unverified
    try:
        proc = run([ps, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', _ps_encoded(_windows_probe_script(exe, port))], timeout=12.0)
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout.strip())
            if isinstance(data, dict):
                return evaluate_windows_snapshot(data, port, language=language)
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return unverified


def _windows_fix_script(exe_path):
    escaped = exe_path.replace("'", "''")
    return (
        "$ErrorActionPreference='Stop';"
        "$exe='" + escaped + "';"
        # remove the old copies and every inbound Block rule for this program (a Block rule always wins)
        "Get-NetFirewallApplicationFilter | Where-Object { $_.Program -and ($_.Program -ieq $exe) } | ForEach-Object {"
        " $r=Get-NetFirewallRule -Name $_.InstanceID -ErrorAction SilentlyContinue;"
        " if($r -and ($r.Direction -eq 'Inbound') -and ($r.Action -eq 'Block' -or $r.DisplayName -like '" + WINDOWS_RULE + "*')){"
        "  Remove-NetFirewallRule -Name $_.InstanceID -ErrorAction SilentlyContinue"
        " }"
        "};"
        "Remove-NetFirewallRule -DisplayName '" + WINDOWS_RULE + "' -ErrorAction SilentlyContinue;"
        "New-NetFirewallRule -DisplayName '" + WINDOWS_RULE + "' -Direction Inbound -Action Allow "
        "-Program $exe -Protocol TCP -LocalPort '" + WINDOWS_PORT_RANGE + "' -RemoteAddress LocalSubnet "
        "-Profile Domain,Private,Public -Enabled True | Out-Null;"
        # the rule must really be there and enabled: otherwise the UAC run reports a failure (exit code 3)
        "$ok=@(Get-NetFirewallRule -DisplayName '" + WINDOWS_RULE + "' -ErrorAction SilentlyContinue | "
        "Where-Object { $_.Enabled -eq 'True' -and $_.Action -eq 'Allow' -and $_.Direction -eq 'Inbound' });"
        "if($ok.Count -lt 1){ exit 3 }"
    )


# ---------------- macOS Application Firewall ----------------
def _macos_listed(listing, app_path):
    """``socketfilterfw --listapps``: True / False when the list was read and names applications, None when unknown."""
    text = (listing or '').lower()
    if '.app' not in text:
        return None
    return app_path.lower().rstrip('/') in text


def _inspect_macos(port, executable, *, external_requests=0, language='ru', run=_run_quiet, is_file=lambda p: Path(p).is_file()):
    if external_requests > 0:
        return _verified_lan(language)
    app_path = _macos_app_bundle(executable)
    is_app_bundle = app_path.endswith('.app')
    settings = {'can_open_settings': True, 'settings_label': _tr('Настройки ОС', language)}
    fw = MAC_SOCKETFILTERFW if is_file(MAC_SOCKETFILTERFW) else ''

    def ask(*args):
        if not fw:
            return ''
        try:
            return (run([fw, *args], timeout=2.0).stdout or '').lower()
        except (OSError, subprocess.SubprocessError):
            return ''

    state = ask('--getglobalstate')
    if 'disabled' in state or 'state = 0' in state:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр macOS выключен', language),
            detail=_tr('Входящие подключения от ТВ не блокируются.', language),
            reason='firewall_off', **settings,
        )
    if not ('enabled' in state or 'state = 1' in state or 'state = 2' in state):
        return FirewallStatus(
            state='prompt',
            title=_tr('Брандмауэр macOS не проверен', language),
            detail=_tr('Не удалось прочитать состояние брандмауэра macOS.', language),
            steps=(_tr('Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите входящие подключения для KINOSOTA Player.', language),),
            reason='unverified', **settings,
        )
    if 'enabled' in ask('--getblockall'):
        return FirewallStatus(
            state='blocked',
            title=_tr('В macOS включено «Блокировать все входящие подключения»', language),
            detail=_tr('В этом режиме macOS не пускает ТВ ни к одному приложению, разрешения не действуют.', language),
            steps=(_tr('Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и выключите «Блокировать все входящие подключения».', language),),
            reason='block_all', **settings,
        )
    if not is_app_bundle:
        return FirewallStatus(
            state='prompt',
            title=_tr('Брандмауэр macOS включён', language),
            detail=_tr('Плеер запущен не из приложения .app, поэтому его разрешение не проверить.', language),
            steps=(_tr('Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите входящие подключения для KINOSOTA Player.', language),),
            reason='unverified', **settings,
        )
    app_state = ask('--getappblocked', app_path)
    listed = _macos_listed(ask('--listapps'), app_path)
    if listed is False and 'blocked' not in app_state.replace('not blocked', ''):
        # An unsigned preview update (0.3.7 -> 0.3.8) replaces the bundle: the old entry is gone from the list of
        # applications the firewall knows, so a stale «permitted» answer must not turn the card green.
        app_state = 'not listed'
    if 'permitted' in app_state or 'allowed' in app_state or 'not blocked' in app_state:
        return FirewallStatus(
            state='ready',
            title=_tr('Брандмауэр macOS пропускает KINOSOTA Player', language),
            detail=_tr('Входящие подключения для приложения разрешены.', language),
            steps=(_tr('Если ТВ не подключается в macOS 15+, откройте «Конфиденциальность и безопасность» → «Локальная сеть» и включите KINOSOTA Player.', language),),
            reason='rules_ok', **settings,
        )
    if 'blocked' in app_state:
        title = _tr('Брандмауэр macOS блокирует KINOSOTA Player', language)
    else:
        title = _tr('KINOSOTA Player нет в списке разрешённых брандмауэра macOS', language)
    fixable = is_file('/usr/bin/osascript')
    return FirewallStatus(
        state='blocked',
        title=title,
        detail=_tr('Без разрешения брандмауэр macOS не пустит ТВ к порту {port}.', language, port=port),
        steps=(
            _tr('Нажмите «Разрешить в macOS» и подтвердите пароль системы: плеер добавит себя в разрешённые приложения.', language),
            _tr('В macOS 15+ также проверьте «Конфиденциальность и безопасность» → «Локальная сеть» и включите тумблер для KINOSOTA Player.', language),
        ),
        can_fix=fixable,
        action_label=_tr('Разрешить в macOS', language) if fixable else '',
        reason='app_blocked', **settings,
    )


def inspect_firewall(port=DEFAULT_PORT, external_requests=0, system=None, executable=None, language='ru', *,
                     run=_run_quiet, which=shutil.which, is_file=lambda p: Path(p).is_file(), deep=False, **_ignored):
    """What the OS firewall does with the bridge port. 'ready' here means only «no rule blocks it»: the TV section adds
    the live HTTP probe and the network check (see diagnose) before it shows «Готово»."""
    port = validate_port(int(port or DEFAULT_PORT))
    os_name = system or platform.system()
    if os_name == 'Linux':
        return _inspect_linux(port, external_requests=external_requests, language=language, run=run, which=which, is_file=is_file, deep=deep)
    if os_name == 'Windows':
        return _inspect_windows(port, executable, external_requests=external_requests, language=language, run=run, which=which)
    if os_name == 'Darwin':
        return _inspect_macos(port, executable, external_requests=external_requests, language=language, run=run, is_file=is_file)
    return FirewallStatus(state='unknown', title=_tr('Проверьте настройки сети', language),
                          detail=_tr('Разрешите входящий TCP-порт {port} в домашней сети вручную.', language, port=port), reason='unverified')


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
              is_file=lambda p: Path(p).is_file(), chains=()):
    port = validate_port(int(port or DEFAULT_PORT))
    os_name = system or platform.system()
    if os_name == 'Linux':
        cmd = linux_fix_command(port, chains=chains)
        if not cmd:
            return False, 'sudo ufw allow in proto tcp from 192.168.0.0/16 to any port %d' % port
        try:
            proc = run(cmd, timeout=90.0)
        except (OSError, subprocess.SubprocessError):
            return False, _tr('Не удалось открыть системное окно подтверждения (pkexec).', language)
        if proc.returncode in (126, 127):
            return False, _tr('Операция отменена. Вы можете открыть порт {port} вручную в настройках файрвола.', language, port=port)
        report = parse_linux_report(proc.stdout)
        if report is not None:
            # the helper re-read the kernel state after the change: say what is really true now
            verdict = evaluate_linux_report(report, port, language)
            if verdict.state == 'ready':
                return True, _tr('Порт {port} открыт для домашней сети: правила перепроверены.', language, port=port)
            return False, _tr('Правила обновлены, но порт {port} всё ещё блокирует: {names}', language, port=port,
                              names=verdict.title.split(': ', 1)[-1])
        if proc.returncode == 0:
            return True, _tr('Порт {port} открыт для домашней сети.', language, port=port)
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
        if proc.returncode != 0:
            return False, _tr('Операция отменена. Разрешите KINOSOTA Player в «Системных настройках» → «Сеть» → «Брандмауэр».', language)
        if is_file(MAC_SOCKETFILTERFW):
            try:
                answer = (run([MAC_SOCKETFILTERFW, '--getappblocked', app_path], timeout=5.0).stdout or '').lower()
            except (OSError, subprocess.SubprocessError):
                answer = ''
            if 'blocked' in answer and 'not blocked' not in answer:
                return False, _tr('Брандмауэр macOS всё ещё блокирует KINOSOTA Player. Разрешите его в «Системных настройках» → «Сеть» → «Брандмауэр».', language)
        return True, _tr('Входящие подключения в брандмауэре macOS разрешены.', language)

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


# ---------------- 0.3.8: one honest verdict for the TV section ----------------
PROBE_OK = 'ok'


CHECK_ROWS = ('Мост и JSON', 'Файрвол ОС', 'Связь с ТВ')


def vpn_warning(vpn, language='ru'):
    """One quiet line under the checklist, only when a VPN adapter is really up."""
    names = ', '.join(str(n) for n in (vpn or ()) if n)
    if not names:
        return ''
    return _tr('Обнаружен VPN ({names}) — если ТВ не видит ПК, разрешите доступ к локальной сети в VPN или отключите его на время просмотра.', language, names=names)


def diagnose(rules, probe, network, *, running=True, port=DEFAULT_PORT, preferred_port=DEFAULT_PORT,
             external_requests=0, language='ru'):
    """Combine the OS rules, the live HTTP probe and the network check. «Готово» needs all of them at once: the bridge
    listens, LAN_IP:port answers KINOSOTA, no OS rule blocks the port and the IP belongs to a real home-network adapter.

    ``checks`` always holds three rows (ok, text) in the order of CHECK_ROWS: bridge & JSON, OS firewall, link to the TV
    (ok is True / False, or None while a row could not be checked)."""
    probe = probe or {}
    network = network or {}
    lan_ip = str(probe.get('lan_ip') or network.get('lan_ip') or '')
    vpn = tuple(dict.fromkeys(tuple(network.get('vpn') or ()) + tuple(getattr(rules, 'vpn', ()) or ())))
    pending = _tr('Не проверено', language)
    if not running:
        stopped = _tr('Мост выключен — порт {port} не прослушивается', language, port=port)
        return FirewallStatus(
            state='stopped',
            title=_tr('ТВ-мост выключен — порт {port} не прослушивается', language, port=port),
            detail=_tr('Включите мост: плеер сразу проверит порт, сеть и файрвол.', language),
            checks=((False, stopped), (None, pending), (None, pending)),
            can_fix=True, action_label=_tr('Включить ТВ-мост', language), reason='stopped',
        )
    # 1. the bridge itself: a real GET /msx/start.json on 127.0.0.1
    loopback = probe.get('loopback')
    moved = ' · ' + _tr('порт {preferred} был занят', language, preferred=preferred_port) if port != preferred_port else ''
    if loopback == PROBE_OK:
        bridge_row = (True, _tr('Порт {port} слушается ({ip}) — локальный JSON отвечает', language, port=port,
                                ip=lan_ip if lan_ip and not lan_ip.startswith('127.') else '127.0.0.1') + moved)
    elif loopback == 'foreign':
        bridge_row = (False, _tr('На порту {port} отвечает другая программа', language, port=port))
    else:
        bridge_row = (False, _tr('Ошибка ответа: мост не отвечает на 127.0.0.1:{port}', language, port=port))
    # 2. the OS firewall rules
    if rules is None:
        rules_ok, fw_row = None, (None, pending)
    else:
        rules_ok = None if rules.state in ('prompt', 'unknown') else rules.state == 'ready'
        fw_row = (rules_ok, rules.title)
    # 3. the link to the TV: a home-network address that answers KINOSOTA
    iface = str(network.get('interface') or '')
    kind = str(network.get('kind') or '')
    where = ' (%s)' % iface if iface else ''
    lan = probe.get('lan')
    no_lan = not lan_ip or lan_ip.startswith('127.')
    virtual = not no_lan and (kind in ('vpn', 'virtual') or network.get('private') is False)
    if external_requests > 0:
        net_row = (True, _tr('Телевизор уже подключался из домашней сети', language))
    elif no_lan:
        net_row = (False, _tr('Компьютер не подключён к домашней сети Wi-Fi / LAN', language))
    elif virtual:
        label = (_tr('VPN', language) if kind == 'vpn' else _tr('виртуальному адаптеру', language) if kind == 'virtual'
                 else _tr('не домашней сети', language))
        net_row = (False, _tr('Адрес {ip}{where} принадлежит {label}', language, ip=lan_ip, where=where, label=label))
    elif lan == PROBE_OK:
        net_row = (True, _tr('Готов к подключению телевизора в вашей Wi-Fi / LAN ({ip}{where})', language, ip=lan_ip, where=where))
    else:
        net_row = (False, _tr('Нет ответа по адресу {ip}:{port}', language, ip=lan_ip, port=port))
    checks = (bridge_row, fw_row, net_row)

    if loopback != PROBE_OK:
        foreign = loopback == 'foreign'
        return FirewallStatus(
            state='busy',
            title=_tr('Порт {port} занят другой программой', language, port=port) if foreign else _tr('Мост не отвечает на порту {port}', language, port=port),
            detail=_tr('На порту отвечает не KINOSOTA. Закройте программу, которая его заняла, и перезапустите мост.', language) if foreign
            else _tr('Мост запущен, но не отвечает даже на этом компьютере. Выключите и снова включите мост.', language),
            checks=checks, vpn=vpn, reason='port_busy' if foreign else 'no_answer',
        )
    ready_title = _tr('Мост готов к работе · порт {port} открыт', language, port=port)
    if external_requests > 0:
        return FirewallStatus(state='ready', title=ready_title,
                              detail=_tr('Запрос из домашней сети уже дошёл до моста.', language),
                              checks=checks, vpn=vpn, reason='lan_contact')
    if no_lan:
        return FirewallStatus(state='network', title=_tr('Компьютер не подключён к домашней сети Wi-Fi / LAN', language),
                              detail=_tr('Подключите компьютер к тому же Wi-Fi или роутеру, что и телевизор.', language),
                              checks=checks, vpn=vpn, reason='no_lan')
    if virtual:
        return FirewallStatus(
            state='network',
            title=_tr('Проблема с подсетью/VPN: адрес {ip} не в домашней сети', language, ip=lan_ip),
            detail=_tr('Телевизор не увидит компьютер по этому адресу. Отключите VPN или подключите компьютер к домашнему Wi-Fi напрямую.', language),
            checks=checks, vpn=vpn, reason='virtual_ip',
        )
    if rules is not None and rules.state == 'blocked':
        return dataclasses.replace(rules, checks=checks, vpn=vpn)
    if lan != PROBE_OK:
        # 127.0.0.1 answers, the home address does not: incoming connections from the network are cut on the way
        return FirewallStatus(
            state='blocked',
            title=_tr('Входящие подключения из сети к {ip}:{port} блокируются', language, ip=lan_ip, port=port),
            detail=_tr('Мост отвечает на 127.0.0.1, но не по адресу в домашней сети: входящие подключения режет файрвол, сетевой адаптер или локальный маршрут.', language),
            steps=tuple(getattr(rules, 'steps', ()) or ()) or (_tr('Проверьте, что сеть в системе включена, и нажмите «Проверить».', language),),
            checks=checks, vpn=vpn, reason='lan_no_answer',
            can_fix=bool(getattr(rules, 'can_fix', False)), action_label=getattr(rules, 'action_label', '') or '',
            fix_args=tuple(getattr(rules, 'fix_args', ()) or ()),
            can_open_settings=bool(getattr(rules, 'can_open_settings', False)), settings_label=getattr(rules, 'settings_label', '') or '',
        )
    if rules is None or rules_ok is None:
        base = rules or FirewallStatus(state='prompt', title=pending, detail='')
        return dataclasses.replace(base, state='prompt', checks=checks, vpn=vpn)
    return FirewallStatus(
        state='ready',
        title=ready_title,
        detail=_tr('Телевизор в вашей Wi-Fi / LAN может подключиться к {ip}:{port}.', language, ip=lan_ip, port=port),
        steps=tuple(rules.steps or ()),
        checks=checks, can_open_settings=rules.can_open_settings, settings_label=rules.settings_label,
        vpn=vpn, reason='ready',
    )
