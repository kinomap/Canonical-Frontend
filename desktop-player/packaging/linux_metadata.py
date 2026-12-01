"""Desktop/software-center identity. No root GUI or install-time app launch."""
import os,time
from pathlib import Path
from xml.etree import ElementTree as ET

def release_date():
    """AppStream release date: the reproducible build time (SOURCE_DATE_EPOCH) or today, in UTC."""
    try:stamp=int(os.environ.get('SOURCE_DATE_EPOCH') or time.time())
    except ValueError:stamp=int(time.time())
    return time.strftime('%Y-%m-%d',time.gmtime(stamp))

def _firewall_helper_script():
    return """#!/bin/sh
set -eu
ACTION=${1:-}
PORT=${2:-18470}
case "$PORT" in
    ''|*[!0-9]*) echo "Invalid port" >&2; exit 2 ;;
esac
if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
    echo "Port out of range" >&2
    exit 2
fi
LAN_CIDRS="192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16"
STAMP_DIR=/var/lib/kinosota-tv-bridge
STAMP_FILE=$STAMP_DIR/allowed-ports

case "$ACTION" in
    allow)
        applied=0
        ok=1
        if command -v ufw >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                if LC_ALL=C ufw insert 1 allow in proto tcp from "$net" to any port "$PORT" comment "KINOSOTA TV Bridge" >/dev/null 2>&1; then
                    applied=1
                else
                    ok=0
                fi
            done
        fi
        if command -v firewall-cmd >/dev/null 2>&1 && LC_ALL=C firewall-cmd --state >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                if LC_ALL=C firewall-cmd --permanent --add-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"$PORT\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1; then
                    applied=1
                else
                    ok=0
                fi
            done
            LC_ALL=C firewall-cmd --reload >/dev/null 2>&1 || ok=0
        fi
        if [ "$applied" = 1 ] && [ "$ok" = 1 ]; then
            mkdir -p "$STAMP_DIR"
            chmod 755 "$STAMP_DIR"
            touch "$STAMP_FILE"
            grep -qx "$PORT" "$STAMP_FILE" 2>/dev/null || echo "$PORT" >> "$STAMP_FILE"
            chmod 644 "$STAMP_FILE"
        fi
        ;;
    ruleset)
        # Read-only: what the kernel really does with incoming connections (nftables also shows iptables-nft / UFW / other guards).
        command -v nft >/dev/null 2>&1 || exit 3
        LC_ALL=C nft list ruleset
        ;;
    remove)
        if command -v ufw >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                LC_ALL=C ufw --force delete allow in proto tcp from "$net" to any port "$PORT" >/dev/null 2>&1 || true
            done
        fi
        if command -v firewall-cmd >/dev/null 2>&1 && LC_ALL=C firewall-cmd --state >/dev/null 2>&1; then
            for net in $LAN_CIDRS; do
                LC_ALL=C firewall-cmd --permanent --remove-rich-rule="rule family=\\"ipv4\\" source address=\\"$net\\" port port=\\"$PORT\\" protocol=\\"tcp\\" accept" >/dev/null 2>&1 || true
            done
            LC_ALL=C firewall-cmd --reload >/dev/null 2>&1 || true
        fi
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
        echo "Usage: $0 {allow|remove|ruleset} PORT" >&2
        exit 2
        ;;
esac
exit 0
"""


def write_metadata(stage,version,architecture,libc):
    stage=Path(stage)
    for path in ['DEBIAN','usr/libexec','usr/share/applications','usr/share/metainfo','usr/share/icons/hicolor/128x128/apps','usr/share/icons/hicolor/256x256/apps','usr/share/icons/hicolor/512x512/apps']:(stage/path).mkdir(parents=True,exist_ok=True)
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
    # Refresh discovery caches and maintain the local LAN firewall rule for the TV bridge; never start a GUI as root.
    postinst=stage/'DEBIAN/postinst'
    postinst.write_text(
        '#!/bin/sh\nset -e\n'
        'if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications || true; fi\n'
        'if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true; fi\n'
        'if [ "${1:-}" = "configure" ] && [ -x /usr/libexec/kinosota-tv-bridge-firewall ]; then\n'
        '    /usr/libexec/kinosota-tv-bridge-firewall allow 18470 || true\n'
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
        '    rm -rf /var/lib/kinosota-tv-bridge || true\n'
        'fi\nexit 0\n',
        encoding='utf-8',
    );postrm.chmod(0o755)
