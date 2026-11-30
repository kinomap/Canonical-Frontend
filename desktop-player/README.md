# KINOSOTA Player — candidate 0.1.1

New source implementation, not a modification of MSX_Player.exe. Python 3.11–3.14,
PySide6 native catalogue shell, mpv playback in its own OS window. The site login
and paid subscription are rechecked by the backend; this is not an offline player
or DRM promise. A subscription ending stops lease renewal; already-issued media
tokens retain the existing media-node TTL contract.

Website «Смотреть» links for torrent titles can start mpv directly without opening
the catalogue window. The short-lived single-use launch grant supplies the stream
URL and selected audio track; older backends and catalogue-film links fall back
to the full app window.

## Seamless motion prestart

«Смотреть» opens the launch window at once with the KINOSOTA intro
(`kinosota_player/assets/intro/`; first-frame poster on the very first paint,
< 100 ms). `cinema.py` renders the intro and the film through two libmpv cores
into one OpenGL surface: the film loads paused and silent under the intro, and
as soon as its first frame is decoded (plus ~2.5 s of buffer, at most 4 s hold)
it cross-dissolves in (1.2 s, light fade-shadow) while an equal-power curve
fades the intro sound out and the film sound in. The launch window then is the
film window (mpv key bindings and OSC; ✕ appears at the top right on pointer
movement and fades out with the OSC 2.5 s after the last one; ✕, q, and Esc in
a window stop the film and close the player).
`CinemaEngine` keeps the `engine.Mpv` interface, so retries, leases and the
first-frame wait are unchanged. Without libmpv2 or OpenGL the app falls back to
the external mpv window under the intro's logo still (`KINOSOTA_CINEMA=0`
forces this). Real GPU test: `QT_QPA_PLATFORM=xcb xvfb-run -a python -m pytest
tests/test_real_cinema.py` (needs libmpv2, ffmpeg and Mesa).

### Targeting: intro and Pre-roll per environment

The admin switches the intro per environment (`GET /api/v1/cinema/intro` →
`targets`). The player honours `player_telegram` for a KINOSOTA catalogue film
(Telegram stream, no `tmdb_id`) and `player_torrents` for a torrent stream
(`tmdb_id` present); a switched-off target plays no intro and the film starts on
its first decoded frame. A website launch names its stream only after it is
redeemed: when the two desktop targets differ, the logo still holds until then.

Ad Studio «Среды показа» work the same way: `ads.py` asks
`/api/v1/ads/plan/...?surface=player_telegram|player_torrents` beside the stream
and prepares the first Pre-roll. It plays in the intro core after the intro, and
the film cross-dissolves in over it: **Intro → Pre-roll → film**. A ready film
waits at most 2.5 s for an ad that is still being prepared; a broken or stalled
ad is skipped and never blocks the film. Reconnects never replay the ad.

## Run / test

Create an isolated virtualenv, `pip install -r requirements.txt`, install mpv using
the OS package manager, then `python launcher.py`. API origin is production HTTPS
watch.scenrix.com; local testing must use mocks, never real credentials in logs.
Tests: `QT_QPA_PLATFORM=offscreen python -m pytest tests` (pytest required).
Real decoder tests also require ffmpeg and openssl and run only against local
HTTPS with a trusted temporary certificate. TLS verification is never disabled.

Login: username/email + password + optional TOTP/recovery code, or explicit
one-use browser pairing. No automatic cookie scraping. Remembered sessions use
only the OS secure vault (Windows Credential Manager / macOS Keychain /
SecretService); if unavailable the app keeps credentials in memory only.
Logout uses existing account-wide session revocation, including the website.

## Native packaging

`python packaging/build.py` on Linux builds an amd64/arm64 .deb for the native
architecture and declares distro mpv and desktop dependencies. Build on the
oldest supported target distribution; PyInstaller does not cross-compile or
remove glibc compatibility requirements. Candidate built on a newer Linux is
NOT evidence it runs on older Ubuntu/Debian. Install test in a disposable VM:
`sudo apt install ./dist/kinosota-player.deb`; remove with
`sudo apt remove kinosota-player`. No installer service, autostart or privileged
post-install script. Exit the account first to clear a saved vault entry.

Windows: build natively with Inno Setup 6 and a reviewed `--mpv-bundle DIRECTORY
--mpv-sha256 DIGEST`; installer is per-user and registers an uninstaller. macOS:
native build creates .app/.dmg; move .app to Applications and remove it normally.
Both require dependency/license review, branded native icon verification, native
install/play/uninstall QA and signing/notarization before publication. Neither
is claimed completed by a Linux build.

## Backend / release

Backend includes additive migration dp01_desktop_client, after bc01_browser_sources.
Apply only as part of a tested release. No source/movie deletion migration.
Downloads are stored outside public static files and authorized on every request.
Default directory: /var/lib/kinosota/player-releases (override via
KINOSOTA_PLAYER_RELEASE_DIR). A valid release.json must explicitly have
`published: true`, a version, and artifacts with exact filename, size and sha256.
Absent/unpublished/corrupt artifacts fail closed. Do not publish candidate builds.
The public page always lists all platforms, honestly marking unpublished ones.

## Linux 0.1.1 candidate

Build the pinned Debian 12 image (not a package frozen on the operator workstation):

```sh
docker build -t kinosota-player-build:0.1.1 -f packaging/Dockerfile.linux .
```

The amd64 candidate targets Debian 12 and compatible newer Debian/Ubuntu desktop
systems (glibc >= 2.36, mpv >= 0.35); ARM, Fedora/RPM, Ubuntu 22.04 and hardware
video acceleration are not claimed tested. Install with `sudo apt install
./kinosota-player.deb`, not `dpkg -i` alone: mpv and required desktop libraries
are installed through the distribution's signed package repositories.
`--smoke-test` checks the login window, icon and external mpv loader without
restoring a session or contacting production. `--version` is also offline.
Use `packaging/verify_install_linux.sh` only in a disposable environment with
KINOSOTA_DISPOSABLE_QA=1; it installs, launches as a non-root user on X11 and
removes the package. A container test is not a claim of full VM/device coverage.

Pending release gates: native Windows/macOS builds/icon verification/signatures, clean Linux
VM installation and uninstall tests, full site + player staging end-to-end test,
operator-reviewed catalogue reconciliation, and production deployment.

## «ТВ» section and the local LAN TV bridge (unreleased, version bump is done at release)

Old Smart TVs (Samsung Orsay, LG NetCast) cannot talk TLS 1.2/1.3 and are no longer served by the public
showcase (`/tv/lite` is gone from watch.scenrix.com). They play through this app instead:

```text
Media Node (TLS 1.2/1.3, RSA-2048) -> KINOSOTA Player on the PC (signed-in session, httpx stream)
  -> plain HTTP in the home LAN -> Media Station X -> packaged tv-lite on the TV
```

* Code: `kinosota_player/tv_bridge.py` (server, key, URL rewriting, SSRF filter, Range pipe),
  `tv_section.py` (the «ТВ» page, page index 4), `power.py` (sleep lock), tray logic in `app.py`,
  packaged portal in `kinosota_player/assets/tv_lite/` (strict ES5, bridge-aware).
* The bridge listens only after the viewer turns on «Enable TV bridge» (not restored at launch). Every URL is
  `/tv/<key>/...`; a wrong key is a bare 404. «Reset key» invalidates the address and cuts running transfers.
* The TV never sees the account token or a Media Node URL: API answers are rewritten to
  `/tv/<key>/media/<opaque id>`; only public `https://` URLs are ever fetched; the node's 200/206 and
  `Range` are passed through in 64 KiB chunks, nothing is written to disk, and the node transfer is
  closed as soon as the TV disconnects or the bridge stops.
* While the bridge is on, closing the window hides the app to the system tray (menu: open, status,
  stop bridge, quit). The PC is kept awake only while a TV transfer or a fresh playback session exists.
* Tests: `tests/test_tv_bridge.py` (needs no network; the node fixture `tests/fixtures/tv_lite_runtime.js` runs
  the real tv-lite in a fake TV runtime when `node` is installed).

### Manual acceptance checklist on a real Samsung Orsay TV (2012–2014)

1. PC and TV are on the same home Wi-Fi/LAN. Start KINOSOTA Player, sign in.
2. Open «ТВ» → tab «Older TVs» → turn on «Enable TV bridge». Status is «Running», the Start Parameter
   `http://<LAN IP>:<port>/tv/<key>/start.json` is shown; «Copy» puts it on the clipboard.
3. TV: Media Station X → Settings → Start Parameter → enter the address → open «ENTER KINOSOTA TV».
   The TV opens the packaged portal **without a second PIN** (the PC session is used).
4. Home shelves, search and the voice-over / source choice load; posters are visible.
5. Start a film: pre-roll ad → KINOSOTA intro → film. In the player «Active connections» becomes ≥ 1.
6. Seek forward/backward on the TV (Range requests) - playback resumes without restarting the portal.
7. Close the player window with the bridge on: it hides to the tray, the film on the TV keeps playing; tray
   menu shows the bridge status; «Open» brings the window back (also a second launch of the app does).
8. While the film plays the PC does not go to sleep; stop the film (or press Back to the portal):
   within about two minutes the sleep lock is released (idle bridge never blocks sleep).
9. Change the network (Wi-Fi → cable) or wait for a new DHCP address: within 5 s the Start Parameter updates.
10. Press «Reset key»: the old address stops working (404) and a running film stops; enter the new address.
11. Sign out in the player: the TV portal answers «Sign in to KINOSOTA Player on the PC».
12. Turn the bridge off (switch or tray): the TV loses the connection, the app window returns, no port stays open.
