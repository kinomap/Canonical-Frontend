"""Desktop/software-center identity. No root GUI or install-time app launch."""
import os,time
from pathlib import Path
from xml.etree import ElementTree as ET

def release_date():
    """AppStream release date: the reproducible build time (SOURCE_DATE_EPOCH) or today, in UTC."""
    try:stamp=int(os.environ.get('SOURCE_DATE_EPOCH') or time.time())
    except ValueError:stamp=int(time.time())
    return time.strftime('%Y-%m-%d',time.gmtime(stamp))

LINUX_CHECK_HELPER='/usr/libexec/kinosota-tv-bridge-check'
LINUX_FIREWALL_HELPER='/usr/libexec/kinosota-tv-bridge-firewall'
POLKIT_POLICY='/usr/share/polkit-1/actions/com.kinosota.player.tvbridge-check.policy'
SAFE_PATH='/usr/sbin:/usr/bin:/sbin:/bin'

# ---- 0.3.8: read-only analysis of the firewall for ONE port (root through polkit, prints only JSON flags) ----
# UFW `status verbose`: rules are evaluated in order; per private range the first rule matching TCP <port> wins.
UFW_AWK = r'''
function covers_port(spec,   s, n, parts, i, r) {
    if (spec ~ /\/udp$/) return 0
    s = spec; sub(/\/tcp$/, "", s)
    if (s == "Anywhere") return 1
    n = split(s, parts, ",")
    for (i = 1; i <= n; i++) {
        if (parts[i] ~ /^[0-9]+$/ && parts[i] + 0 == port) return 1
        if (parts[i] ~ /^[0-9]+:[0-9]+$/) { split(parts[i], r, ":"); if (r[1] + 0 <= port && port <= r[2] + 0) return 1 }
    }
    return 0
}
function source_class(src) {
    if (src == "Anywhere") return "any"
    if (src ~ /^192\.168\./) return "c192"
    if (src ~ /^10\./) return "c10"
    if (src ~ /^172\.(1[6-9]|2[0-9]|3[01])\./) return "c172"
    if (src ~ /^169\.254\./) return "c169"
    return ""
}
function decide(cls, action) { if (!(cls in verdict)) verdict[cls] = (action == "DENY" || action == "REJECT") ? "deny" : "allow" }
BEGIN { dflt = "deny"; split("c192 c10 c172 c169", classes, " ") }
/^Default:/ { if ($0 ~ /allow \(incoming\)/) dflt = "allow"; next }
/\(v6\)/ { next }
NF >= 3 && $2 ~ /^(ALLOW|DENY|REJECT|LIMIT)$/ {
    i = 3
    if ($3 == "IN") i = 4
    else if ($3 == "OUT" || $3 == "FWD") next
    if (!covers_port($1)) next
    cls = source_class($i)
    if (cls == "any") { for (k = 1; k <= 4; k++) decide(classes[k], $2) }
    else if (cls != "") decide(cls, $2)
}
END {
    for (k = 1; k <= 4; k++) {
        cls = classes[k]
        if ((cls in verdict) ? verdict[cls] == "allow" : dflt == "allow") exit 0
    }
    exit 1
}
'''

# `nft list ruleset`: every base chain on the input hook must accept a new TCP connection to <port> (the same logic as
# firewall.analyze_nft_ruleset). Prints a JSON array of the chains that would drop it; names are sanitised.
NFT_AWK = r'''
function port_in(spec,   s, n, parts, i, r) {
    s = spec; gsub(/[{} ]/, "", s)
    n = split(s, parts, ",")
    for (i = 1; i <= n; i++) {
        if (parts[i] ~ /^[0-9]+$/ && parts[i] + 0 == port) return 1
        if (parts[i] ~ /^[0-9]+-[0-9]+$/) { split(parts[i], r, "-"); if (r[1] + 0 <= port && port <= r[2] + 0) return 1 }
    }
    return 0
}
function bare(rule,   r) {
    r = rule
    gsub(/counter|packets [0-9]+|bytes [0-9]+/, " ", r)
    gsub(/[ \t]+/, " ", r); sub(/^ /, "", r); sub(/ $/, "", r)
    return r
}
function accepts(rule,   rest, spec) {
    if (rule !~ /accept/ || rule ~ /drop/) return 0
    if (bare(rule) == "accept") return 1
    rest = rule
    while (match(rest, /dport ([{][^}]*[}]|[0-9]+(-[0-9]+)?)/)) {
        spec = substr(rest, RSTART + 6, RLENGTH - 6)
        if (port_in(spec)) return 1
        rest = substr(rest, RSTART + RLENGTH)
    }
    return 0
}
function clean(s) { gsub(/[^A-Za-z0-9_.-]/, "?", s); return s }
/^[ \t]*table[ \t]/ { fam = $2; tab = $3; chain = ""; next }
/^[ \t]*chain[ \t]/ && tab != "" {
    chain = $2; key = fam SUBSEP tab SUBSEP chain
    count++; order[count] = key; cfam[key] = fam; ctab[key] = tab; cname[key] = chain
    nrules[key] = 0; isbase[key] = 0; policy[key] = "accept"
    next
}
chain != "" && /type filter hook input priority/ {
    isbase[key] = 1
    if (match($0, /policy [a-z]+/)) policy[key] = substr($0, RSTART + 7, RLENGTH - 7)
    next
}
chain != "" && /^[ \t]*}[ \t]*$/ { chain = ""; next }
chain != "" && NF > 0 { nrules[key]++; rules[key, nrules[key]] = $0 }
END {
    out = ""
    for (c = 1; c <= count; c++) {
        key = order[c]
        if (!isbase[key]) continue
        split("", seen); sp = 0; stack[++sp] = cname[key]; ok = 0
        while (sp > 0 && !ok) {
            cur = stack[sp--]; ck = cfam[key] SUBSEP ctab[key] SUBSEP cur
            if ((ck in seen) || !(ck in nrules)) continue
            seen[ck] = 1
            for (r = 1; r <= nrules[ck]; r++) {
                rule = rules[ck, r]
                if (accepts(rule)) { ok = 1; break }
                if (match(rule, /(jump|goto) [^ ;]+/)) { target = substr(rule, RSTART, RLENGTH); sub(/^(jump|goto) /, "", target); stack[++sp] = target }
            }
        }
        last = nrules[key] > 0 ? bare(rules[key, nrules[key]]) : ""
        if (!ok && (policy[key] == "drop" || last ~ /^(drop|reject)( |$)/)) {
            item = "{\"family\":\"" clean(cfam[key]) "\",\"table\":\"" clean(ctab[key]) "\",\"chain\":\"" clean(cname[key]) "\",\"policy\":\"" clean(policy[key]) "\"}"
            out = out (out == "" ? "" : ",") item
        }
    }
    print "[" out "]"
}
'''

# `iptables-legacy -S`: legacy rules are invisible to nft. Exit 0 = it would drop the port.
IPTABLES_AWK = r'''
function covers(rule,   spec, n, parts, i, r) {
    if (match(rule, /--dports? [0-9,:]+/)) {
        spec = substr(rule, RSTART, RLENGTH); sub(/^--dports? /, "", spec)
        n = split(spec, parts, ",")
        for (i = 1; i <= n; i++) {
            if (parts[i] ~ /^[0-9]+$/ && parts[i] + 0 == port) return 1
            if (parts[i] ~ /^[0-9]+:[0-9]+$/) { split(parts[i], r, ":"); if (r[1] + 0 <= port && port <= r[2] + 0) return 1 }
        }
    }
    return 0
}
/^-P INPUT (DROP|REJECT)/ { closed = 1 }
/^-A INPUT -j (DROP|REJECT)/ { closed = 1 }
/ -j ACCEPT/ && $0 !~ / -p udp/ && covers($0) { opened = 1 }
/^-A INPUT -j ACCEPT$/ { opened = 1 }
END { exit (closed && !opened) ? 0 : 1 }
'''


def _q(program):
    return program.replace("'", "'\\''")


def _port_guard():
    return """PORT=${2:-}
case "$PORT" in
    ''|0*|*[!0-9]*) echo "Invalid port" >&2; exit 2 ;;
esac
if [ "${#PORT}" -gt 5 ] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
    echo "Port out of range" >&2
    exit 2
fi
"""


_ZONES = """zones=$(firewall-cmd --get-active-zones 2>/dev/null | awk '/^[A-Za-z0-9_-]+( [(]default[)])?$/ {print $1}')
        [ -n "$zones" ] || zones=$(firewall-cmd --get-default-zone 2>/dev/null)"""


def _check_script(path=SAFE_PATH):
    """Read-only, root through polkit WITHOUT a password: takes only a port and prints only JSON flags for it."""
    return """#!/bin/sh
# KINOSOTA TV bridge: read-only firewall check for one TCP port. Never changes a rule, never prints a raw ruleset.
set -u
PATH=""" + path + """
LC_ALL=C
LANG=C
export PATH LC_ALL LANG
[ "$#" -eq 1 ] || { echo "Usage: $0 PORT" >&2; exit 2; }
set -- check "$1"
""" + _port_guard() + """LAN_CIDRS="192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16"

ufw_installed=false; ufw_active=false; ufw_allows=false
if command -v ufw >/dev/null 2>&1; then
    ufw_installed=true
    ufw_text=$(ufw status verbose 2>/dev/null) || ufw_text=''
    case "$ufw_text" in *"Status: active"*) ufw_active=true ;; esac
    if printf '%s\\n' "$ufw_text" | awk -v port="$PORT" '""" + _q(UFW_AWK) + """'; then ufw_allows=true; fi
fi

fwd_installed=false; fwd_active=false; fwd_allows=false
if command -v firewall-cmd >/dev/null 2>&1; then
    fwd_installed=true
    if firewall-cmd --state >/dev/null 2>&1; then
        fwd_active=true
        """ + _ZONES + """
        for zone in $zones; do
            case "$zone" in *[!A-Za-z0-9_-]*) continue ;; esac
            if firewall-cmd --zone="$zone" --query-port="$PORT/tcp" >/dev/null 2>&1; then fwd_allows=true; fi
            for net in $LAN_CIDRS; do
                if firewall-cmd --zone="$zone" --query-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"$PORT\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1; then fwd_allows=true; fi
            done
        done
    fi
fi

nft_available=false; nft_readable=false; nft_blockers='[]'
if command -v nft >/dev/null 2>&1; then
    nft_available=true
    if ruleset=$(nft list ruleset 2>/dev/null); then
        nft_readable=true
        nft_blockers=$(printf '%s\\n' "$ruleset" | awk -v port="$PORT" '""" + _q(NFT_AWK) + """')
        case "$nft_blockers" in '['*']') ;; *) nft_blockers='[]'; nft_readable=false ;; esac
    fi
fi

legacy_available=false; legacy_blocks=false
legacy=''
# legacy iptables is read only when its tables are already loaded (a check never loads a kernel module)
if [ -s /proc/net/ip_tables_names ]; then
    if command -v iptables-legacy >/dev/null 2>&1; then
        legacy=iptables-legacy
    elif command -v iptables >/dev/null 2>&1 && iptables -V 2>/dev/null | grep -q legacy; then
        legacy=iptables
    fi
fi
if [ -n "$legacy" ] && legacy_rules=$($legacy -S 2>/dev/null); then
    legacy_available=true
    if printf '%s\\n' "$legacy_rules" | awk -v port="$PORT" '""" + _q(IPTABLES_AWK) + """'; then legacy_blocks=true; fi
fi

printf '{"version":2,"port":%s,"ufw":{"installed":%s,"active":%s,"allows":%s},"firewalld":{"installed":%s,"active":%s,"allows":%s},"nft":{"available":%s,"readable":%s,"blockers":%s},"iptables_legacy":{"available":%s,"blocks":%s}}\\n' \\
    "$PORT" "$ufw_installed" "$ufw_active" "$ufw_allows" "$fwd_installed" "$fwd_active" "$fwd_allows" \\
    "$nft_available" "$nft_readable" "$nft_blockers" "$legacy_available" "$legacy_blocks"
exit 0
"""


def _firewall_helper_script(path=SAFE_PATH, check_helper=LINUX_CHECK_HELPER, state_dir='/var/lib/kinosota-tv-bridge'):
    """Changes rules: always behind the system password (pkexec, auth_admin). `allow` re-checks and prints the honest result."""
    return """#!/bin/sh
set -eu
PATH=""" + path + """
LC_ALL=C
LANG=C
export PATH LC_ALL LANG
ACTION=${1:-}
""" + _port_guard() + """LAN_CIDRS="192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16"
NFT_LAN="{ 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 169.254.0.0/16 }"
TAG="KINOSOTA_TV_BRIDGE_$PORT"
STAMP_DIR=""" + state_dir + """
STAMP_FILE=$STAMP_DIR/allowed-ports

firewalld_zones() {
    """ + _ZONES + """
    for zone in $zones; do
        case "$zone" in *[!A-Za-z0-9_-]*) ;; *) echo "$zone" ;; esac
    done
}

remove_nft_rules() {
    command -v nft >/dev/null 2>&1 || return 0
    nft -a list ruleset 2>/dev/null | awk -v tag="$TAG" '
        /^[ \\t]*table[ \\t]/ { fam = $2; tab = $3 }
        /^[ \\t]*chain[ \\t]/ { chain = $2 }
        index($0, "\\"" tag "\\"") && match($0, /# handle [0-9]+/) { print fam, tab, chain, substr($0, RSTART + 9, RLENGTH - 9) }' |
    while read -r fam tab chain handle; do
        case "$fam:$tab:$chain:$handle" in *[!A-Za-z0-9_.:-]*) continue ;; esac
        nft delete rule "$fam" "$tab" "$chain" handle "$handle" >/dev/null 2>&1 || true
    done
}

case "$ACTION" in
    allow)
        shift 2
        status=0
        if command -v ufw >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                # one clean rule per network, placed before any deny: the old copy goes first
                ufw --force delete allow in proto tcp from "$net" to any port "$PORT" >/dev/null 2>&1 || true
                if ufw status numbered 2>/dev/null | grep -q '^\\[ *1\\]'; then
                    ufw insert 1 allow in proto tcp from "$net" to any port "$PORT" comment "KINOSOTA TV Bridge" >/dev/null 2>&1 \\
                        || ufw allow in proto tcp from "$net" to any port "$PORT" comment "KINOSOTA TV Bridge" >/dev/null 2>&1 || status=1
                else
                    ufw allow in proto tcp from "$net" to any port "$PORT" comment "KINOSOTA TV Bridge" >/dev/null 2>&1 || status=1
                fi
            done
        fi
        if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
            for zone in $(firewalld_zones); do
                for net in $LAN_CIDRS; do
                    firewall-cmd --permanent --zone="$zone" --add-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"$PORT\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1 || status=1
                done
            done
            firewall-cmd --reload >/dev/null 2>&1 || status=1
        fi
        # Other nftables guards found by the check (a workstation guard, a VPN kill switch, a hardening service):
        # family:table:chain, never the tables owned by iptables-nft / UFW or firewalld.
        for spec in "$@"; do
            case "$spec" in
                ip:*:*|inet:*:*) ;;
                *) status=1; continue ;;
            esac
            fam=${spec%%:*}; rest=${spec#*:}; tab=${rest%%:*}; chain=${rest#*:}
            case "$tab$chain" in ''|*[!A-Za-z0-9_.-]*) status=1; continue ;; esac
            case "$fam:$tab" in ip:filter|ip:nat|ip:mangle|ip:raw|ip:security|inet:firewalld) status=1; continue ;; esac
            if [ "${#tab}" -gt 64 ] || [ "${#chain}" -gt 64 ]; then status=1; continue; fi
            command -v nft >/dev/null 2>&1 || { status=1; continue; }
            nft list chain "$fam" "$tab" "$chain" >/dev/null 2>&1 || { status=1; continue; }
            if ! nft list chain "$fam" "$tab" "$chain" 2>/dev/null | grep -q "\\"$TAG\\""; then
                nft insert rule "$fam" "$tab" "$chain" ip saddr "$NFT_LAN" tcp dport "$PORT" accept comment "\\"$TAG\\"" >/dev/null 2>&1 || status=1
            fi
        done
        mkdir -p "$STAMP_DIR"
        chmod 755 "$STAMP_DIR"
        touch "$STAMP_FILE"
        grep -qx "$PORT" "$STAMP_FILE" 2>/dev/null || echo "$PORT" >> "$STAMP_FILE"
        chmod 644 "$STAMP_FILE"
        # the honest result: what the kernel does with the port now
        if [ -x """ + check_helper + """ ]; then """ + check_helper + """ "$PORT" || true; fi
        exit "$status"
        ;;
    remove)
        if command -v ufw >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                ufw --force delete allow in proto tcp from "$net" to any port "$PORT" >/dev/null 2>&1 || true
            done
        fi
        if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
            for zone in $(firewalld_zones); do
                for net in $LAN_CIDRS; do
                    firewall-cmd --permanent --zone="$zone" --remove-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"$PORT\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1 || true
                done
            done
            firewall-cmd --reload >/dev/null 2>&1 || true
        fi
        remove_nft_rules
        if [ -f "$STAMP_FILE" ]; then
            tmp=$(mktemp)
            grep -vx "$PORT" "$STAMP_FILE" > "$tmp" || true
            mv "$tmp" "$STAMP_FILE"
            chmod 644 "$STAMP_FILE"
            if [ ! -s "$STAMP_FILE" ]; then
                rm -rf "$STAMP_DIR"
            fi
        fi
        ;;
    *)
        echo "Usage: $0 {allow|remove} PORT [family:table:chain ...]" >&2
        exit 2
        ;;
esac
exit 0
"""


def _polkit_policy():
    """Only the read-only check runs without a password, and only for the active local session."""
    return """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">
<policyconfig>
  <vendor>KINOSOTA</vendor>
  <vendor_url>https://watch.scenrix.com/player</vendor_url>
  <action id="com.kinosota.player.tvbridge-check">
    <description>Check whether the firewall lets TVs reach the KINOSOTA TV bridge port</description>
    <description xml:lang="ru">Проверить, пропускает ли файрвол телевизор к порту ТВ-моста KINOSOTA</description>
    <message>KINOSOTA Player reads the firewall state of the TV bridge port (read-only)</message>
    <message xml:lang="ru">KINOSOTA Player читает состояние файрвола для порта ТВ-моста (только чтение)</message>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>no</allow_inactive>
      <allow_active>yes</allow_active>
    </defaults>
    <annotate key="org.freedesktop.policykit.exec.path">""" + LINUX_CHECK_HELPER + """</annotate>
  </action>
</policyconfig>
"""



def write_metadata(stage,version,architecture,libc):
    stage=Path(stage)
    for path in ['DEBIAN','usr/libexec','usr/share/polkit-1/actions','usr/share/applications','usr/share/metainfo','usr/share/icons/hicolor/128x128/apps','usr/share/icons/hicolor/256x256/apps','usr/share/icons/hicolor/512x512/apps']:(stage/path).mkdir(parents=True,exist_ok=True)
    size=sum(f.stat().st_size for f in (stage/'opt').rglob('*') if f.is_file())//1024
    (stage/'DEBIAN/control').write_text(f'Package: kinosota-player\nVersion: {version}\nArchitecture: {architecture}\nMaintainer: KINOSOTA\nHomepage: https://watch.scenrix.com/player\nInstalled-Size: {size}\nDepends: libc6 (>= {libc}), libxcb-cursor0, libxkbcommon-x11-0, libegl1, libgl1, libdbus-1-3, libxcb-icccm4, libxcb-image0, libxcb-keysyms1, libxcb-render-util0, libxcb-xinerama0, libxcb-xkb1, gnome-keyring, pkexec, mpv (>= 0.35), libmpv2 | libmpv1, libwayland-server0\nSection: video\nPriority: optional\nDescription: KINOSOTA Player - your desktop cinema\n Browse the KINOSOTA catalogue and watch through native mpv.\n Playback requires an eligible account. Graphical uninstall is available\n in Settings / About, with system authorization.\n')
    (stage/'usr/share/applications/kinosota-player.desktop').write_text('[Desktop Entry]\nVersion=1.0\nType=Application\nName=KINOSOTA Player\nGenericName=Movie Player\nGenericName[ru]=Киноплеер\nComment=Browse your KINOSOTA catalogue and watch movies\nComment[ru]=Каталог KINOSOTA и просмотр фильмов\nExec=kinosota-player %u\nTryExec=kinosota-player\nMimeType=x-scheme-handler/kinosota;\nIcon=kinosota-player\nTerminal=false\nCategories=AudioVideo;Video;Player;\nKeywords=KINOSOTA;cinema;movies;mpv;\nStartupWMClass=kinosota-player\nActions=Uninstall;\n\n[Desktop Action Uninstall]\nName=Uninstall KINOSOTA Player\nName[ru]=Удалить KINOSOTA Player\nExec=kinosota-player --uninstall\nIcon=system-software-install\n')
    component=ET.Element('component',{'type':'desktop-application'})
    def child(name,text,attributes=None):ET.SubElement(component,name,attributes or {}).text=text
    child('id','com.kinosota.Player');child('metadata_license','CC0-1.0');child('name','KINOSOTA Player');child('summary','Your KINOSOTA catalogue and native movie playback')
    developer=ET.SubElement(component,'developer',{'id':'com.kinosota'});ET.SubElement(developer,'name').text='KINOSOTA'
    description=ET.SubElement(component,'description');ET.SubElement(description,'p').text='Browse the KINOSOTA catalogue, choose Russian or English interface and movie titles, and watch with the native mpv player. Playback requires an eligible account.'
    child('launchable','kinosota-player.desktop',{'type':'desktop-id'});child('url','https://watch.scenrix.com/player',{'type':'homepage'});child('icon','kinosota-player',{'type':'stock'});child('pkgname','kinosota-player')
    categories=ET.SubElement(component,'categories')
    for category in ['AudioVideo','Video','Player']:ET.SubElement(categories,'category').text=category
    releases=ET.SubElement(component,'releases');ET.SubElement(releases,'release',{'version':version,'date':release_date(),'type':'development'})
    ET.indent(component);ET.ElementTree(component).write(stage/'usr/share/metainfo/com.kinosota.Player.metainfo.xml',encoding='utf-8',xml_declaration=True)
    helper=stage/'usr/libexec/kinosota-tv-bridge-firewall'
    helper.write_text(_firewall_helper_script(),encoding='utf-8');helper.chmod(0o755)
    check=stage/LINUX_CHECK_HELPER.lstrip('/')
    check.write_text(_check_script(),encoding='utf-8');check.chmod(0o755)
    policy=stage/POLKIT_POLICY.lstrip('/')
    policy.write_text(_polkit_policy(),encoding='utf-8');policy.chmod(0o644)
    # Refresh discovery caches and maintain the local LAN firewall rule for the TV bridge; never start a GUI as root.
    postinst=stage/'DEBIAN/postinst'
    postinst.write_text(
        '#!/bin/sh\nset -e\n'
        'if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi\n'
        'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi\n'
        'if [ "${1:-}" = "configure" ] && [ -x /usr/libexec/kinosota-tv-bridge-firewall ]; then\n'
        '    /usr/libexec/kinosota-tv-bridge-firewall allow 18470 >/dev/null 2>&1 || true\n'
        'fi\nexit 0\n',
        encoding='utf-8',
    );postinst.chmod(0o755)
    postrm=stage/'DEBIAN/postrm'
    postrm.write_text(
        '#!/bin/sh\nset -e\n'
        'if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi\n'
        'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi\n'
        'if [ "${1:-}" = "remove" ] || [ "${1:-}" = "purge" ]; then\n'
        '    if command -v ufw >/dev/null 2>&1; then\n'
        '        for net in 192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16; do\n'
        '            LC_ALL=C ufw --force delete allow in proto tcp from "$net" to any port 18470 >/dev/null 2>&1 || true\n'
        '        done\n'
        '    fi\n'
        '    if command -v firewall-cmd >/dev/null 2>&1 && LC_ALL=C firewall-cmd --state >/dev/null 2>&1; then\n'
        '        for net in 192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16; do\n'
        '            LC_ALL=C firewall-cmd --permanent --remove-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"18470\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1 || true\n'
        '        done\n'
        '        LC_ALL=C firewall-cmd --reload >/dev/null 2>&1 || true\n'
        '    fi\n'
        '    if command -v nft >/dev/null 2>&1; then\n'
        '        LC_ALL=C nft -a list ruleset 2>/dev/null | awk \'/^[ \\t]*table[ \\t]/ { fam = $2; tab = $3 } /^[ \\t]*chain[ \\t]/ { chain = $2 } /"KINOSOTA_TV_BRIDGE_[0-9]+"/ && match($0, /# handle [0-9]+/) { print fam, tab, chain, substr($0, RSTART + 9, RLENGTH - 9) }\' |\n'
        '        while read -r fam tab chain handle; do\n'
        '            case "$fam:$tab:$chain:$handle" in *[!A-Za-z0-9_.:-]*) continue ;; esac\n'
        '            LC_ALL=C nft delete rule "$fam" "$tab" "$chain" handle "$handle" >/dev/null 2>&1 || true\n'
        '        done\n'
        '    fi\n'
        '    rm -rf /var/lib/kinosota-tv-bridge || true\n'
        '    # 0.3.8: the password-less read-only check never outlives the package\n'
        '    rm -f ' + POLKIT_POLICY + ' ' + LINUX_CHECK_HELPER + ' ' + LINUX_FIREWALL_HELPER + ' || true\n'
        'fi\nexit 0\n',
        encoding='utf-8',
    );postrm.chmod(0o755)
