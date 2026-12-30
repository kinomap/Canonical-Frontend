/*
 * KINOSOTA Lite TV Portal v2 (packaged inside KINOSOTA Player, served by the local LAN TV bridge) — TV_MULTI_EPOCH_PORTAL_SPEC.md §4.
 * Lampa-grade Smart TV interface for 2012–2017 Smart TVs (Samsung Orsay WebKit 537, LG Netcast/webOS, Android boxes).
 * Strict ES5 / vanilla JS: no let/const, arrow functions, classes, template strings, or ES modules.
 * Network uses XMLHttpRequest with a LitePromise polyfill.
 */
(function (window, document) {
    'use strict';

    /* Local LAN TV bridge (KINOSOTA Player): bridge-config.js sets window.KINOSOTA_TV_BRIDGE =
       { basePath: '/tv/<key>', apiBase: '/tv/<key>/api/v1', authenticated: true|false }.
       The account token never reaches this page: the bridge adds it on the PC, media goes through /media/<id>. */
    var BRIDGE = (window.KINOSOTA_TV_BRIDGE && typeof window.KINOSOTA_TV_BRIDGE === 'object') ? window.KINOSOTA_TV_BRIDGE : null;
    var BRIDGE_TOKEN = 'bridge-session';
    /* TV slot (the account allows 2 TVs): the code screen of the Launcher hands over #tv_token=..., a TV that opened the
       bridge by IP:port asks for its slot with one confirmation. The token is sent as X-TV-Token to the bridge only. */
    var TV_TOKEN_KEY = 'kinosota_tv_token';
    var TV_DEVICE_KEY = 'kinosota_tv_device_id';
    var tvToken = '';
    var tvMemoryDeviceId = '';
    var API_BASE = BRIDGE ? String(BRIDGE.apiBase) : '/api/v1';
    var LAUNCHER_URL = 'http://www.kinosota.devs.surf/';
    var TOKEN_KEY = 'tg_stream_access_token';
    var SHELF_LIMIT = 20;
    var SEEK_STEP = 10;   /* 0.4.7: the first press of a seek series; SEEK_STEPS speed a series up */
    var CARD_STEP = 189;          /* .lite-card width (167) + margin-right (22) */
    var SHELF_VISIBLE = 6;        /* whole posters in the shelf window (6 * 167 + 5 * 22 = 1112px) */
    var GRID_ROW_STEP = 298;      /* poster 250 + title 26 + row gap 22 */
    var REQUEST_TIMEOUT_MS = 20000;
    var EXIT_FALLBACK_MS = 600;
    var BAR_HIDE_MS = 4000;

    var ua = (window.navigator && window.navigator.userAgent ? window.navigator.userAgent : '').toLowerCase();
    var appVer = (window.navigator && window.navigator.appVersion ? window.navigator.appVersion : '').toLowerCase();
    var IS_WEBOS = ua.indexOf('webos') !== -1 || ua.indexOf('web0s') !== -1;
    var IS_TIZEN = ua.indexOf('tizen') !== -1;
    var IS_ORSAY = ua.indexOf('maple') !== -1 || appVer.indexOf('maple') !== -1 ||
        ua.indexOf('smarthub') !== -1 ||
        typeof window.curWidget !== 'undefined' || typeof window.Common !== 'undefined' ||
        (ua.indexOf('smarttv') !== -1 && !IS_TIZEN && !IS_WEBOS) ||
        (ua.indexOf('smart-tv') !== -1 && ua.indexOf('samsung') !== -1 && !IS_TIZEN && !IS_WEBOS) ||
        (ua.indexOf('samsung') !== -1 && !IS_TIZEN && ua.indexOf('netcast') === -1 && ua.indexOf('webkit/53') !== -1);
    var IS_TV = IS_ORSAY || IS_TIZEN || IS_WEBOS || ua.indexOf('netcast') !== -1 || ua.indexOf('smarttv') !== -1 ||
        ua.indexOf('smart-tv') !== -1 || ua.indexOf('hbbtv') !== -1;

    /* ── Native video plane geometry and decoder hand-over ──
       Orsay SEF / legacy Player plugins take video coordinates in their own 960x540 grid, whatever the panel
       or the page resolution (MSX runs the page as a 1280x720 widget, curWidget = 1280x720).
       Orsay AVPlay ($MANAGER_WIDGET webapis wrapper) takes curWidget coordinates (Lampa parity).
       Tizen AVPlay always takes 1920x1080, even on UHD panels. */
    var ORSAY_GRID_W = 960;
    var ORSAY_GRID_H = 540;
    var TIZEN_GRID_W = 1920;
    var TIZEN_GRID_H = 1080;
    /* SEF Player versions: 1.112 for E/F/H (2012–2014), 1.000 for late D (2011). */
    var SEF_PLAYER_VERSIONS = ['1.112', '1.000'];
    /* TV decoders usually hold a single stream: wait this long after destroy/close before the next open(). */
    var DECODER_RELEASE_MS = IS_ORSAY ? 500 : 150;
    /* Orsay stage hand-over (ad -> intro -> film). Live logs v9/v10: a torn-down AVPlay/SEF session keeps
       echoing RENDER_ERROR 6:2 / 6:3 for up to ~3 s after destroy()/Close(). The next stage therefore opens
       ORSAY_STAGE_RELEASE_MS after the release, and a type-6 error that arrives before STREAM_INFO_READY (9)
       within ORSAY_ECHO_MS of a release is treated as an echo for ORSAY_ECHO_GRACE_MS first. */
    var ORSAY_STAGE_RELEASE_MS = 1500;
    var ORSAY_ECHO_MS = 3500;
    var ORSAY_ECHO_GRACE_MS = 1500;
    /* v15 cinema pipeline (Intro >= 5 s -> Pre-roll -> Film), 1:1 with VideoPlayer.vue / TorrentPlayer.vue:
       the intro is never cut before MIN_INTRO_MS and hands over only once the film's first bytes arrived
       (probeStreamFirstBytes: one plain XHR Range request, no second decoder) or the probe gave up after
       FILM_PREPROBE_MAX_WAIT_MS. */
    var MIN_INTRO_MS = 5000;
    /* 0.3.6 honest gate: the 5 s are counted ONLY from the intro clip's own live first frame (introVideoAt: RENDERING_START
       (7), or two rising clock ticks (14) past ORSAY_CLOCK_FRAME_MS * 3), plus INTRO_REVEAL_MS while the poster dissolves
       into the clip. There is no fall-back to the poster / the click: a clip that shows no frame within
       INTRO_START_FAILSAFE_MS is a failed clip (stall) and the start then only waits for the film. */
    var INTRO_START_FAILSAFE_MS = 9000;
    var INTRO_REVEAL_MS = 480;
    /* 0.3.6 deterministic seam: fade-out VEIL_OUT_MS -> VEIL_HOLD_MS at full black -> decoder switch -> fade-in VEIL_IN_MS
       on the next stage's first frame. The opacity is stepped by JS every VEIL_STEP_MS, never left to a CSS transition. */
    var VEIL_OUT_MS = 550;
    var VEIL_HOLD_MS = 100;
    var VEIL_IN_MS = 550;
    var VEIL_STEP_MS = 38;
    /* 0.3.7: a cut in the middle of a running clip (Telegram intro at 5.48 s) fades longer, with ease-in-out, so the
       veil never reads as a hard «шторка». */
    var VEIL_OUT_CUT_MS = 880;
    var PRE_EOS_FADE_MS = 900;       /* the veil starts this long BEFORE the end of an intro / pre-roll: up and held before the last frame */
    /* 0.3.7 film_wait: «Подготовка потока…» only after this much quiet waiting for the film, and only while its first
       bytes are not ready; «Запускаем поток…» with ready bytes waits FILM_NOTICE_READY_MS (in practice: never). */
    var FILM_WAIT_LABEL_MS = 1500;
    var FILM_NOTICE_READY_MS = 12000;
    /* 0.3.7 Orsay audio fade (webapis.audiocontrol, integer volume steps) in sync with the veil. */
    var AUDIO_FADE_OUT_MS = 800;
    var AUDIO_STEP_MIN_MS = 40;
    /* 0.3.7 reused AVPlay: a kept instance must show 9 / 7 within this long after open(), else a fresh one is built. */
    var ORSAY_REUSE_WATCH_MS = 5000;
    var ORSAY_REUSE_RELEASE_MS = 250;
    var PRE_FADE_MIN_DURATION_S = 1.5;
    var ORSAY_CLOCK_FRAME_MS = 200;  /* clock ticks (14) only stand in for RENDERING_START (7) after this much playback time * 3 */
    var BUFFER_NOTICE_DEBOUNCE_MS = 1100;  /* «Буферизация…» only for a film stall that outlives this (11 -> 12 blips stay silent) */
    var BRIDGE_WARM_POLL_MS = 300;   /* the PC bridge holds the RAM pre-fetch; the TV only asks how far it is */
    var FILM_PREPROBE_MAX_WAIT_MS = 12000;
    var FILM_PROBE_RANGE = 'bytes=0-65535';
    /* Warm-up of the NEXT stage while the current one plays: the pre-roll while the intro runs, the film while the pre-roll runs.
       The bytes are read on the TV (plain XHR, no second decoder) so the node has them hot and the engine's own open starts at once. */
    var AD_WARM_BYTES = 3 * 1024 * 1024;
    var FILM_WARM_BYTES = 4 * 1024 * 1024;
    var WARM_MAX_MS = 12000;
    var AD_WARM_WAIT_MS = 3000;  /* after the 5 s mark the hand-over waits for the pre-roll warm-up at most this long */
    /* A probe that merely timed out proves nothing (no byte arrived): it is repeated until this total limit; only an
       explicit failure, or the limit, ends the wait (1:1 with FILM_WAIT_LIMIT_MS of lib/cinemaIntro.ts). */
    var FILM_WAIT_LIMIT_MS = 120000;
    var FILM_PROBE_RETRY_MS = 1500;
    /* Stage hand-over veil (#lite-transition-veil, #070b0e): 400 ms over native planes (Orsay / Tizen),
       900 ms dissolve + volume fade in HTML5 mode. */
    var VEIL_FADE_MS = 400;
    var DISSOLVE_MS = 900;
    /* 'Запускаем поток…' only when the film shows no frame for this long after its stage started. */
    var FILM_NOTICE_MS = 6800;
    /* A stage that rendered (7), saw no error event and is released on purpose (av_ev:8, or stop() +
       destroy() under the veil) frees the Orsay decoder much faster than a failed one: the next stage opens
       ORSAY_CLEAN_RELEASE_MS after it. Failed / never-rendered stages keep ORSAY_STAGE_RELEASE_MS and the
       echo guard (ORSAY_ECHO_MS / ORSAY_ECHO_GRACE_MS) stays unchanged. ?orsayrel=NNN overrides it. */
    var ORSAY_CLEAN_RELEASE_MS = 600;
    /* /cinema/intro is prefetched at boot and cached (memory + localStorage, like cinemaIntro.ts).
       v2: v1 answers held same-origin /cinema/intro/ and /media/cinema-intro/ paths, which no longer exist. */
    var INTRO_CACHE_KEY = 'kinosota.tv.cinema-intro.v2';
    /* Field switches for bisecting on a real TV: ?orsay=avplay|avsdk|sef|player forces the engine,
       ?orsaygrid=widget|960 forces the SetDisplayArea grid of the plugins / AVPlay. */
    var LITE_QUERY = (window.location && window.location.search) ? String(window.location.search) : '';
    var ORSAY_FORCE_ENGINE = (LITE_QUERY.match(/[?&]orsay=(avplay|avsdk|sef|player)(&|$)/) || [])[1] || '';
    var ORSAY_REL_QUERY = Number((LITE_QUERY.match(/[?&]orsayrel=(\d{3,4})(&|$)/) || [])[1] || 0);
    if (ORSAY_REL_QUERY >= 200 && ORSAY_REL_QUERY <= 5000) ORSAY_CLEAN_RELEASE_MS = ORSAY_REL_QUERY;
    /* 0.3.7 field switches: ?veilmode=rgba|dither|alpha (how the veil is painted; rgba on Orsay by default),
       ?orsayreuse=0 (a fresh AVPlay for every stage, the 0.3.6 way), ?orsayadbanner=0|1 (the system volume / OSD
       banner during the seams; 0 = muted, the default), ?veiltest=1 (25 / 50 / 75 % holds of every veil mode on the
       intro, for the owner's eye), ?audiofloor=1 (the fade stops at volume 1 instead of 0). */
    var VEIL_MODE = (LITE_QUERY.match(/[?&]veilmode=(rgba|dither|alpha)(&|$)/) || [])[1] || (IS_ORSAY ? 'rgba' : 'alpha');
    var ORSAY_REUSE = !/[?&]orsayreuse=0(&|$)/.test(LITE_QUERY);
    if (ORSAY_REL_QUERY >= 200 && ORSAY_REL_QUERY <= 5000) ORSAY_REUSE_RELEASE_MS = Math.min(ORSAY_REL_QUERY, 1000);
    var ORSAY_AD_BANNER = (LITE_QUERY.match(/[?&]orsayadbanner=([01])(&|$)/) || [])[1] || '0';
    var VEIL_TEST = /[?&]veiltest=1(&|$)/.test(LITE_QUERY);
    var AUDIO_TEST = /[?&]audiotest=1(&|$)/.test(LITE_QUERY);
    var AUDIO_FLOOR = /[?&]audiofloor=1(&|$)/.test(LITE_QUERY) ? 1 : 0;
    var VOL_RESTORE_KEY = 'kinosota.tv.vol.restore';
    /* ?orsaywin=late keeps the old behaviour (MEDIA source switched only right before av.open). */
    var ORSAY_EARLY_WIN_SRC = !/[?&]orsaywin=late(&|$)/.test(LITE_QUERY);
    var ORSAY_GRID_MODE = (LITE_QUERY.match(/[?&]orsaygrid=(widget|960)(&|$)/) || [])[1] || '';
    /* Own hosts: an https:// URL of these hosts is played over plain HTTP when the portal runs over HTTP.
       ZERO MEDIA ON VPS1/VPS2: films, ads and the intro never come from them, only from the Media Nodes. */
    var TV_HTTP_HOSTS = { 'watch.scenrix.com': 1, 'www.watch.scenrix.com': 1 };
    /* Media Nodes (tg-node-N, torrent-node-N, node-N) serve HTTPS only (port 80 is closed): never downgraded. */
    var MEDIA_NODE_HOST = /^(?:(?:tg|torrent)-)?node(?:-\d{1,3})?\./i;
    /* The node intro route: https://<node>/intro/<default|custom>/<file>?token=<intro-view JWT>. */
    var NODE_INTRO_URL = /^https:\/\/([A-Za-z0-9.-]+)(?::\d{1,5})?\/intro\/(?:default|custom)\/[0-9A-Za-z]{1,64}(?:\.mp4|\.webm|\.jpg|-still\.jpg|-poster\.jpg)\?token=[A-Za-z0-9._-]{1,4096}$/;
    /* /tv/lite (Samsung Orsay and other legacy TVs) decodes at most 1920x1080: the only client that sends a
       frame ceiling (4K Smart TVs on /tv never do). A fitting file is preferred, a bigger one never refused.
       0.4.6: the same ceiling goes on every Telegram-catalogue list (home, movies, genres, search, series,
       Кинотека source=catalog), so titles without a <= 1920x1080 Telegram source are not offered at all.
       The PC bridge enforces it as well (the TV shares the PC player's User-Agent). Torrent lists stay as is. */
    var LITE_MAX_WIDTH = 1920;
    var LITE_MAX_HEIGHT = 1080;
    var LITE_FRAME_QUERY = 'max_width=' + LITE_MAX_WIDTH + '&max_height=' + LITE_MAX_HEIGHT;

    /* ── On-screen diagnostics console ──
       Old TVs give no way to read console output. The overlay mirrors console.*, window.onerror and the
       player factory steps; it opens with ?debug=1, the Info key or 3x Red / 3x Blue, and by itself
       on a fatal playback error on a TV. */
    var DEBUG_KEEP = 150;
    var DEBUG_SHOW = 26;
    var debugState = { lines: [], open: false, colorKey: '', colorCount: 0, colorAt: 0, restore: null };

    function debugPad(n) { return n < 10 ? '0' + n : String(n); }

    function debugStringify(value) {
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (typeof value === 'string') return value;
        if (value && value.message && value.name) return value.name + ': ' + value.message;
        try { return JSON.stringify(value); } catch (e) { return String(value); }
    }

    function debugLog(level, text) {
        var d = new Date();
        var line = debugPad(d.getHours()) + ':' + debugPad(d.getMinutes()) + ':' + debugPad(d.getSeconds()) + ' ' +
            (level === 'error' ? 'E ' : level === 'warn' ? 'W ' : '  ') + String(text);
        debugState.lines.push({ level: level, text: line });
        if (debugState.lines.length > DEBUG_KEEP) debugState.lines.splice(0, debugState.lines.length - DEBUG_KEEP);
        if (debugState.open) debugRender();
    }

    function debugNode() {
        var node = document.getElementById('lite-debug');
        if (node) return node;
        node = document.createElement('div');
        node.id = 'lite-debug';
        node.className = 'lite-debug is-hidden';
        var host = document.body || document.documentElement;
        if (host) host.appendChild(node);
        return node;
    }

    function debugRender() {
        var node = debugNode();
        if (!node) return;
        while (node.firstChild) node.removeChild(node.firstChild);
        var head = document.createElement('div');
        head.className = 'lite-debug-head';
        head.appendChild(document.createTextNode('KINOSOTA debug · Info / 3x красная — скрыть'));
        node.appendChild(head);
        var from = Math.max(0, debugState.lines.length - DEBUG_SHOW);
        for (var i = from; i < debugState.lines.length; i++) {
            var row = document.createElement('div');
            row.className = 'lite-debug-line' + (debugState.lines[i].level === 'error' ? ' is-error' : debugState.lines[i].level === 'warn' ? ' is-warn' : '');
            row.appendChild(document.createTextNode(debugState.lines[i].text));
            node.appendChild(row);
        }
    }

    function debugOpen() {
        debugState.open = true;
        var node = debugNode();
        debugRender();
        if (node) node.className = 'lite-debug';
    }

    function debugClose() {
        debugState.open = false;
        var node = document.getElementById('lite-debug');
        if (node) node.className = 'lite-debug is-hidden';
    }

    function debugToggle() {
        if (debugState.open) debugClose(); else debugOpen();
    }

    /* Info (Tizen/LG 457, Orsay 31) toggles the console; so do three Red (403 / Orsay 108) or Blue (406 / Orsay 22) presses. */
    function debugKey(event) {
        var code = event.keyCode || event.which || 0;
        if (code === 457 || (IS_ORSAY && code === 31)) { debugToggle(); return true; }
        var red = code === 403 || (IS_ORSAY && code === 108);
        var blue = code === 406 || (IS_ORSAY && code === 22);
        if (!red && !blue) return false;
        var now = new Date().getTime();
        var key = red ? 'red' : 'blue';
        if (debugState.colorKey === key && now - debugState.colorAt < 1500) debugState.colorCount += 1;
        else debugState.colorCount = 1;
        debugState.colorKey = key;
        debugState.colorAt = now;
        if (debugState.colorCount >= 3) {
            debugState.colorCount = 0;
            debugToggle();
        }
        return true;
    }

    function debugInstall() {
        var con = window.console;
        if (!con) { con = {}; try { window.console = con; } catch (e0) {} }
        var levels = ['log', 'info', 'warn', 'error'];
        var originals = {};
        for (var i = 0; i < levels.length; i++) {
            (function (level) {
                var original = con[level];
                originals[level] = original;
                con[level] = function () {
                    var parts = [];
                    for (var a = 0; a < arguments.length; a++) parts.push(debugStringify(arguments[a]));
                    try { debugLog(level, parts.join(' ')); } catch (e1) {}
                    if (typeof original === 'function') {
                        try { original.apply(con, arguments); } catch (e2) {}
                    }
                };
            })(levels[i]);
        }
        var previousOnError = window.onerror;
        window.onerror = function (message, source, line) {
            debugLog('error', 'window.onerror: ' + message + ' @ ' + (source || '?') + ':' + (line || 0));
            /* Only our own script errors are fatal: a missing $WEBAPIS / $MANAGER_WIDGET file outside the TV shell is not. */
            if (IS_TV && String(source || '').indexOf('tv-lite.js') !== -1) debugOpen();
            if (typeof previousOnError === 'function') return previousOnError.apply(this, arguments);
            return false;
        };
        debugState.restore = function () {
            for (var r = 0; r < levels.length; r++) con[levels[r]] = originals[levels[r]];
            window.onerror = previousOnError;
        };
        debugLog('info', 'UA: ' + (window.navigator ? window.navigator.userAgent : ''));
        debugLog('info', 'platform: ' + (IS_ORSAY ? 'orsay' : IS_TIZEN ? 'tizen' : IS_WEBOS ? 'webos' : IS_TV ? 'tv' : 'browser') +
            ' · page ' + (window.location ? window.location.protocol + '//' + window.location.host : '?'));
        if (/[?&]debug=1(&|$)/.test(window.location.search || '')) debugOpen();
    }

    var diagSentCount = 0;
    var diagQueue = [];
    var diagTimer = null;
    var diagBridgeCount = 0;
    var diagOrigin = new Date().getTime();
    /* 0.3.5: with the PC bridge the events go to its ring buffer (ms since «Смотреть»), never to the web server. */
    function bridgeDiagPush(tag, msg) {
        if (diagBridgeCount >= 600) return;
        diagBridgeCount += 1;
        var base = (player && player.clickAt) ? player.clickAt : diagOrigin;
        diagQueue.push({ t: new Date().getTime() - base, e: String(tag).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40), d: String(msg === undefined ? '' : msg).slice(0, 120) });
        if (diagTimer) return;
        diagTimer = setTimeout(function () {
            diagTimer = null;
            var batch = diagQueue.splice(0, 50);
            if (!batch.length) return;
            try { api.bridgeDiag(batch)['catch'](function () {}); } catch (eDiag) {}
            if (diagQueue.length) bridgeDiagPush('diag_more', diagQueue.length);
        }, 500);
    }

    function reportTvDiag(tag, msg) {
        if (!IS_TV) return;
        if (BRIDGE) { bridgeDiagPush(tag, msg); return; }
        if (diagSentCount >= 220) return;
        try {
            var loc = window.location;
            if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) return;
            diagSentCount += 1;
            var img = new window.Image();
            img.src = '/brand/kinosota-icon.svg?tvdiag=' + encodeURIComponent(String(tag) + ':' + String(msg || '')) + '&_=' + (new Date().getTime()) + '_' + diagSentCount;
        } catch (e) {}
    }

    function isCallableNative(fn) {
        return !!fn && (typeof fn === 'function' || typeof fn === 'object');
    }

    function debugEnv(url) {
        var sef = document.getElementById('pluginObjectSef');
        var pl = document.getElementById('pluginObjectPlayer');
        var wa = window.webapis;
        var inFrame = false;
        try { inFrame = window.top !== window.self; } catch (eF) { inFrame = true; }
        var cw = (typeof window.curWidget !== 'undefined' && window.curWidget) ? window.curWidget : null;
        var cwSize = (cw && cw.width && cw.height) ? (cw.width + 'x' + cw.height) : '-';
        var winSize = (window.innerWidth || 0) + 'x' + (window.innerHeight || 0);
        var msg = 'SEF=' + !!(sef && isCallableNative(sef.Open)) +
            '(t:' + (sef ? typeof sef.Open : 'none') + ')' +
            ' Player=' + !!(pl && isCallableNative(pl.InitPlayer)) +
            '(t:' + (pl ? typeof pl.InitPlayer : 'none') + ')' +
            ' webapis=' + !!wa +
            ' getAVPlay=' + !!(wa && wa.avplay && isCallableNative(wa.avplay.getAVPlay)) +
            ' open=' + !!(wa && wa.avplay && isCallableNative(wa.avplay.open)) +
            ' Common=' + !!window.Common +
            ' curWidget=' + (typeof window.curWidget !== 'undefined') +
            ' cwSize=' + cwSize +
            ' win=' + winSize +
            ' iframe=' + inFrame;
        debugLog('info', 'engines: ' + msg);
        debugLog('info', 'open: ' + url);
        reportTvDiag('env', msg);
    }

    debugInstall();

    /* ── Promise polyfill ── */
    function LitePromise(executor) {
        var self = this;
        self._state = 0; /* 0 pending, 1 fulfilled, 2 rejected */
        self._value = undefined;
        self._handlers = [];
        var done = false;

        function finish(state, value) {
            self._state = state;
            self._value = value;
            var list = self._handlers;
            self._handlers = [];
            for (var i = 0; i < list.length; i++) runHandler(self, list[i]);
        }

        function resolve(value) {
            if (done) return;
            done = true;
            adopt(value);
        }

        function adopt(value) {
            if (value === self) { finish(2, new TypeError('Promise resolved with itself')); return; }
            if (value && (typeof value === 'object' || typeof value === 'function')) {
                var then;
                try { then = value.then; } catch (e) { finish(2, e); return; }
                if (typeof then === 'function') {
                    var called = false;
                    try {
                        then.call(value, function (v) { if (!called) { called = true; adopt(v); } },
                            function (r) { if (!called) { called = true; finish(2, r); } });
                    } catch (e2) { if (!called) { called = true; finish(2, e2); } }
                    return;
                }
            }
            finish(1, value);
        }

        function reject(reason) {
            if (done) return;
            done = true;
            finish(2, reason);
        }

        try { executor(resolve, reject); } catch (e) { reject(e); }
    }

    function runHandler(promise, handler) {
        setTimeout(function () {
            var callback = promise._state === 1 ? handler.onFulfilled : handler.onRejected;
            if (typeof callback !== 'function') {
                if (promise._state === 1) handler.resolve(promise._value); else handler.reject(promise._value);
                return;
            }
            var result;
            try { result = callback(promise._value); } catch (e) { handler.reject(e); return; }
            handler.resolve(result);
        }, 0);
    }

    LitePromise.prototype.then = function (onFulfilled, onRejected) {
        var self = this;
        return new LitePromise(function (resolve, reject) {
            var handler = { onFulfilled: onFulfilled, onRejected: onRejected, resolve: resolve, reject: reject };
            if (self._state === 0) self._handlers.push(handler); else runHandler(self, handler);
        });
    };
    LitePromise.prototype['catch'] = function (onRejected) { return this.then(null, onRejected); };
    LitePromise.resolve = function (value) { return new LitePromise(function (resolve) { resolve(value); }); };
    LitePromise.reject = function (reason) { return new LitePromise(function (resolve, reject) { reject(reason); }); };

    var Promise = typeof window.Promise === 'function' ? window.Promise : LitePromise;
    if (typeof window.Promise !== 'function') window.Promise = LitePromise;

    function settleAll(list) {
        return new Promise(function (resolve) {
            var results = [];
            var left = list.length;
            if (!left) { resolve(results); return; }
            function store(index, entry) {
                results[index] = entry;
                left -= 1;
                if (!left) resolve(results);
            }
            for (var i = 0; i < list.length; i++) {
                (function (index) {
                    list[index].then(function (value) { store(index, { ok: true, value: value }); },
                        function (error) { store(index, { ok: false, error: error }); });
                })(i);
            }
        });
    }

    /* ── Session token ── */
    function base64UrlDecode(part) {
        var text = part.replace(/-/g, '+').replace(/_/g, '/');
        while (text.length % 4) text += '=';
        return window.atob ? window.atob(text) : '';
    }

    function readToken() {
        if (BRIDGE) return BRIDGE.authenticated ? BRIDGE_TOKEN : null;
        var token = null;
        try { token = window.localStorage.getItem(TOKEN_KEY); } catch (e) { return null; }
        if (!token) return null;
        try {
            var payload = JSON.parse(base64UrlDecode(token.split('.')[1] || ''));
            if (payload && typeof payload.exp === 'number' && payload.exp * 1000 < new Date().getTime()) return null;
        } catch (e2) {}
        return token;
    }

    /* ── Network: XMLHttpRequest wrapper ── */
    function request(method, path, body) {
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            var finished = false;
            var timer = setTimeout(function () {
                if (finished) return;
                finished = true;
                try { xhr.abort(); } catch (e) {}
                var error = new Error('TIMEOUT');
                error.status = 0;
                reject(error);
            }, REQUEST_TIMEOUT_MS);
            xhr.open(method, API_BASE + path, true);
            xhr.setRequestHeader('Accept', 'application/json');
            if (body !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
            var token = readToken();
            if (token && !BRIDGE) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
            if (BRIDGE && tvToken) xhr.setRequestHeader('X-TV-Token', tvToken);
            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4 || finished) return;
                finished = true;
                clearTimeout(timer);
                var data = null;
                try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) { data = null; }
                if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
                var error = new Error('HTTP ' + xhr.status);
                error.status = xhr.status;
                error.data = data;
                reject(error);
            };
            xhr.send(body !== undefined ? JSON.stringify(body) : null);
        });
    }

    /* ── Catalog filters: rating / year / sort are sent to the backend as query parameters ── */
    var RATING_OPTS = [{ id: 0, label: 'Все' }, { id: 8, label: '★ 8.0+' }, { id: 7, label: '★ 7.0+' }, { id: 6, label: '★ 6.0+' }];
    var YEAR_OPTS = [{ id: 'all', label: 'Все' }, { id: '2026', label: '2026' }, { id: '2025', label: '2025' }, { id: '2024', label: '2024' },
        { id: '2020-2023', label: '2020–2023' }, { id: 'before', label: 'до 2020' }];
    var SORT_OPTS = [{ id: 'popular', label: 'По популярности' }, { id: 'rating', label: 'По рейтингу' }, { id: 'date', label: 'По дате выхода' }];
    var SORT_PARAMS = {
        movies: { popular: 'popular', rating: 'rating_desc', date: 'newest' },
        series: { popular: 'rating_desc', rating: 'rating_desc', date: 'newest' },
        torrents: { popular: 'popular', rating: 'rating', date: 'newest' }
    };

    function defaultFilters() { return { rating: 0, year: 'all', sort: 'popular' }; }

    function filterSort(kind, filters) {
        return SORT_PARAMS[kind][(filters && filters.sort) || 'popular'] || 'popular';
    }

    function filterQuery(kind, filters) {
        if (!filters) return '';
        var query = '';
        if (filters.rating) query += (kind === 'torrents' ? '&rating=' : '&min_rating=') + filters.rating;
        var year = String(filters.year || 'all');
        if (/^\d{4}$/.test(year)) query += '&year=' + year;
        else if (year === '2020-2023') query += '&year_from=2020&year_to=2023';
        else if (year === 'before') query += '&year_to=2019';
        if (kind !== 'series' && filters.sort && filters.sort !== 'popular') query += '&sort=' + filterSort(kind, filters);
        return query;
    }

    /* Safety net on top of the server filter: a card outside the chosen range never shows. */
    function passesFilters(card, filters) {
        if (filters.rating && !(card.rating && card.rating >= filters.rating)) return false;
        var year = String(filters.year || 'all');
        if (year === 'all') return true;
        if (!card.year) return false;
        if (/^\d{4}$/.test(year)) return card.year === parseInt(year, 10);
        if (year === '2020-2023') return card.year >= 2020 && card.year <= 2023;
        if (year === 'before') return card.year < 2020;
        return true;
    }

    var api = {
        spotlight: function () { return request('GET', '/torrents/catalog?kind=movie&page=1&collection=spotlight'); },
        home: function () { return request('GET', '/movies/home?' + LITE_FRAME_QUERY); },
        movies: function (page, filters) { return request('GET', '/movies?page=' + (page || 1) + '&page_size=24' + filterQuery('movies', filters) + '&' + LITE_FRAME_QUERY); },
        series: function (page, filters) { return request('GET', '/series?sort=' + filterSort('series', filters) + (page ? '&page=' + page : '') + '&page_size=' + SHELF_LIMIT + filterQuery('series', filters) + '&' + LITE_FRAME_QUERY); },
        torrents: function (page, filters) { return request('GET', '/torrents/catalog?kind=movie&page=' + (page || 1) + filterQuery('torrents', filters)); },
        torrentsTv: function (page, filters) { return request('GET', '/torrents/catalog?kind=tv&page=' + (page || 1) + filterQuery('torrents', filters)); },
        /* 0.4.0 Кинотека (GET /account/library: items + counts {movie, tv}; size <= 48) */
        library: function (kind, sort, source) {
            return request('GET', '/account/library?page=1&size=48' + (kind && kind !== 'all' ? '&kind=' + kind : '') + (sort && sort !== 'added' ? '&sort=' + sort : '') + (source === 'catalog' ? '&source=catalog&' + LITE_FRAME_QUERY : ''));
        },
        /* 0.4.0 automatic preparation on «Смотреть» (as useTorrentWatch: library → discover → prepare) */
        torrentDiscover: function (kind, id) { return request('POST', '/torrents/sources/' + kind + '/' + encodeURIComponent(id) + '/discover', {}); },
        torrentPrepare: function (sourceId) { return request('POST', '/torrents/sources/' + encodeURIComponent(sourceId) + '/prepare', {}); },
        /* 0.4.2: the real audio tracks of a Telegram-catalogue movie */
        movieAudio: function (id) { return request('GET', '/movies/' + encodeURIComponent(id) + '/audio'); },
        torrentGenres: function () { return request('GET', '/torrents/genres?kind=movie'); },
        torrentRebuild: function (kind, id, sourceId) { return request('POST', '/torrents/sources/' + kind + '/' + encodeURIComponent(id) + '/rebuild', sourceId ? { source_id: sourceId } : {}); },
        /* 0.4.1: the Telegram Kinoteka (source=catalog) is separate from the torrent one: it is keyed by the catalogue UUID */
        favoriteState: function (key, source) { return request('GET', '/account/library/membership?' + (source === 'catalog' ? 'source=catalog&' : '') + 'keys=' + encodeURIComponent(key)); },
        favoriteAdd: function (kind, id, source) { return request('PUT', '/account/library/' + (source === 'catalog' ? 'catalog/' : '') + kind + '/' + encodeURIComponent(id)); },
        favoriteRemove: function (kind, id, source) { return request('DELETE', '/account/library/' + (source === 'catalog' ? 'catalog/' : '') + kind + '/' + encodeURIComponent(id)); },
        /* 0.4.13: «Продолжить просмотр» — the account viewing history of TG films (read only) */
        history: function () { return request('GET', '/account/history?page=1&page_size=' + CONTINUE_LIMIT); },
        /* 0.4.1: torrent search / genres of the «Торренты» mode (the Telegram mode uses /search and /genres) */
        torrentsSearch: function (kind, q) { return request('GET', '/torrents/catalog?kind=' + (kind === 'tv' ? 'tv' : 'movie') + '&page=1&q=' + encodeURIComponent(String(q || '').slice(0, 120))); },
        torrentsGenre: function (kind, genreId, page) { return request('GET', '/torrents/catalog?kind=' + (kind === 'tv' ? 'tv' : 'movie') + '&page=' + (page || 1) + '&genre=' + encodeURIComponent(genreId)); },
        torrentGenreList: function (kind) { return request('GET', '/torrents/genres?kind=' + (kind === 'tv' ? 'tv' : 'movie')); },
        genres: function () { return request('GET', '/genres'); },
        genreContent: function (slug, page) { return request('GET', '/movies?genre=' + encodeURIComponent(slug) + '&page=' + (page || 1) + '&' + LITE_FRAME_QUERY); },
        search: function (q) { return request('GET', '/search?q=' + encodeURIComponent(q) + '&page=1&page_size=30&' + LITE_FRAME_QUERY); },
        /* ?tv=1: the backend describes the source TV playback picks (<= 1920x1080 when one exists). */
        movieDetail: function (id) { return request('GET', '/movies/' + encodeURIComponent(id) + '?tv=1&' + LITE_FRAME_QUERY); },
        /* Capped view: only episodes with a <= 1920x1080 Telegram source are listed. */
        seriesDetail: function (id) { return request('GET', '/series/' + encodeURIComponent(id) + '?' + LITE_FRAME_QUERY); },
        torrentDetail: function (kind, id) { return request('GET', '/torrents/detail/' + kind + '/' + encodeURIComponent(id)); },
        /* 0.4.15: the Full-HD frame ceiling makes selected_source_id the release Watch starts on this TV
           (Backend 0.6.7); every release stays listed for a manual pick. */
        torrentSources: function (kind, id) { return request('GET', '/torrents/sources/' + kind + '/' + encodeURIComponent(id) + '?' + LITE_FRAME_QUERY); },
        startPlayback: function (movieId) { return request('POST', '/playback/start', { movie_id: movieId, tv: true, max_width: LITE_MAX_WIDTH, max_height: LITE_MAX_HEIGHT }); },
        heartbeat: function (sessionId) { return request('POST', '/playback/heartbeat', { session_id: sessionId }); },
        stopPlayback: function (sessionId) { return request('POST', '/playback/stop', { session_id: sessionId }); },
        startSeriesPlayback: function (episodeId) { return request('POST', '/series_playback/start', { episode_id: episodeId, tv: true, max_width: LITE_MAX_WIDTH, max_height: LITE_MAX_HEIGHT }); },
        bridgeWarm: function (role, mediaId) { return request('POST', '/bridge/warm', { role: role, media_id: mediaId }); },
        bridgeWarmStatus: function (mediaId) { return request('GET', '/bridge/warm/status?media_id=' + encodeURIComponent(mediaId)); },
        bridgeMediaVariant: function (mediaId, ordinal) { return request('POST', '/bridge/media-variant', { media_id: mediaId, a: ordinal }); },
        bridgeWarmClear: function (role) { return request('POST', '/bridge/warm/clear', role ? { role: role } : {}); },
        bridgeDiag: function (events) { return request('POST', '/bridge/diag', { events: events }); },
        torrentTicket: function (body) {
            var payload = { tv: true, max_width: LITE_MAX_WIDTH, max_height: LITE_MAX_HEIGHT };
            for (var k in body) if (Object.prototype.hasOwnProperty.call(body, k)) payload[k] = body[k];
            return request('POST', '/torrents/playback-ticket', payload).then(null, function (error) {
                /* The chosen file is above the ceiling: the server names a fitting file of the same title. */
                var alternative = tvMediaAlternative(error);
                if (!alternative || alternative === payload.source_id) throw error;
                payload.source_id = alternative;
                return request('POST', '/torrents/playback-ticket', payload);
            });
        },
        introConfig: function () { return request('GET', '/cinema/intro'); },
        adPlan: function (play, episode) {
            if (!play) return Promise.reject(new Error('NO_TARGET'));
            if (play.src === 'torrent') {
                var extra = play.kind === 'tv' && episode ? '&season=' + episode.season + '&episode=' + episode.episode : '';
                return request('GET', '/ads/plan/torrent/' + encodeURIComponent(play.kind) + '/' + encodeURIComponent(play.id) + '?surface=tv_torrent' + extra);
            }
            if (play.kind === 'series') {
                if (!episode || !episode.id) return Promise.reject(new Error('NO_EPISODE'));
                return request('GET', '/ads/plan/episode/' + encodeURIComponent(episode.id) + '?surface=tv_telegram');
            }
            return request('GET', '/ads/plan/movie/' + encodeURIComponent(play.id) + '?surface=tv_telegram');
        },
        adPrepare: function (planToken, cueId) { return request('POST', '/ads/prepare', { plan_token: planToken, cue_id: cueId }); },
        adEvent: function (deliveryId, eventName) { return request('POST', '/ads/events/' + encodeURIComponent(deliveryId), { event: eventName }); },
        startPairing: function () { return request('POST', '/desktop/pairing/start'); },
        pollPairing: function (deviceCode) { return request('POST', '/desktop/pairing/exchange', { device_code: deviceCode }); }
    };

    /* ── Remote control keys ── */
    var KEY_NAMES = {
        arrowleft: 'left', left: 'left', arrowright: 'right', right: 'right', arrowup: 'up', up: 'up',
        arrowdown: 'down', down: 'down', enter: 'select', select: 'select', accept: 'select', ok: 'select',
        escape: 'back', backspace: 'back', goback: 'back', back: 'back', browserback: 'back', exit: 'back',
        mediaplaypause: 'playpause', mediaplay: 'play', mediapause: 'pause',
        mediafastforward: 'forward', mediarewind: 'rewind', mediastop: 'stop', colorf2yellow: 'flag'
    };

    function resolveKey(event, orsay) {
        var code = event.keyCode || event.which || 0;
        var isOrsay = orsay === undefined ? IS_ORSAY : orsay;

        // Hardware back/return keys: Samsung 88, Tizen 10009, LG 461, Netcast 145, MSX 196, Esc 27, Backspace 8, Orsay 45
        if (code === 88 || code === 10009 || code === 461 || code === 196 || code === 145 || code === 27 || code === 8 || code === 45) {
            return 'back';
        }
        // Hardware select/enter keys: Enter 13, Samsung 29443, Android Center 23, NumpadEnter 66, Space 32, TV 195
        if (code === 13 || code === 29443 || code === 195 || code === 23 || code === 66 || code === 32) {
            return 'select';
        }
        // Android Back (4) vs Samsung Orsay widget Left (4)
        if (code === 4) {
            return isOrsay ? 'left' : 'back';
        }
        // D-pad arrows
        if (code === 37 || code === 214 || code === 205) return 'left';
        if (code === 39 || code === 213 || code === 206 || code === 5) return 'right';
        if (code === 38 || code === 211 || code === 203 || code === 29460) return 'up';
        if (code === 40 || code === 212 || code === 204 || code === 29461) return 'down';

        // 0.4.0 Yellow colour key (W3C/Tizen/webOS 405, Orsay KEY_YELLOW 21): Кинотека flag of the focused poster
        if (code === 405 || (isOrsay && code === 21)) return 'flag';

        // Media keys
        if (code === 179 || code === 10252 || code === 463) return 'playpause';
        if (code === 415 || code === 250 || code === 71) return 'play';
        if (code === 19 || code === 74) return 'pause';
        if (code === 417 || code === 228 || code === 72) return 'forward';
        if (code === 412 || code === 227 || code === 69) return 'rewind';
        if (code === 413 || code === 178 || (isOrsay && code === 70)) return 'stop';

        var name = event.key && event.key !== 'Unidentified' ? String(event.key).toLowerCase() : '';
        return KEY_NAMES.hasOwnProperty(name) ? KEY_NAMES[name] : '';
    }

    var TIZEN_KEYS = ['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'Return', 'Exit'];
    var TIZEN_OPTIONAL_KEYS = ['Info', 'ColorF0Red', 'ColorF2Yellow', 'ColorF3Blue'];

    function registerTvKeys() {
        var input = null;
        try { input = window.tizen && window.tizen.tvinputdevice ? window.tizen.tvinputdevice : null; } catch (e0) { input = null; }
        if (!input) return;
        var batched = false;
        if (typeof input.registerKeyBatch === 'function') {
            try {
                input.registerKeyBatch(TIZEN_KEYS, function () {}, function () {
                    for (var f = 0; f < TIZEN_KEYS.length; f++) {
                        try { input.registerKey(TIZEN_KEYS[f]); } catch (eF) {}
                    }
                });
                batched = true;
            } catch (e1) { batched = false; }
        }
        /* Tizen 2.x–3.x: no registerKeyBatch, keys go one by one. */
        if (!batched) {
            for (var i = 0; i < TIZEN_KEYS.length; i++) {
                try { input.registerKey(TIZEN_KEYS[i]); } catch (e2) {}
            }
        }
        for (var j = 0; j < TIZEN_OPTIONAL_KEYS.length; j++) {
            try { input.registerKey(TIZEN_OPTIONAL_KEYS[j]); } catch (e3) {}
        }
    }

    /* ── Native TV platform bootstrap ($MANAGER_WIDGET for Orsay, $WEBAPIS for Tizen) ── */
    var nativePlatformReady = false;
    var orsayBooted = false;
    /* Set by destroy(): late $MANAGER_WIDGET callbacks of a replaced instance must not touch the DOM. */
    var liteDestroyed = false;
    var tizenBooted = false;

    function loadScriptSafe(src, onDone, attemptsLeft) {
        var left = typeof attemptsLeft === 'number' ? attemptsLeft : 3;
        try {
            var s = document.createElement('script');
            s.type = 'text/javascript';
            s.src = src;
            var settled = false;
            var finish = function (ok) {
                if (settled) return;
                settled = true;
                if (!ok && left > 1) {
                    loadScriptSafe(src, onDone, left - 1);
                    return;
                }
                if (onDone) onDone();
            };
            s.onload = s.onreadystatechange = function () {
                if (!s.readyState || s.readyState === 'loaded' || s.readyState === 'complete') finish(true);
            };
            s.onerror = function () { finish(false); };
            var target = document.body || (document.getElementsByTagName && document.getElementsByTagName('body')[0]) || document.head || document.documentElement;
            if (!target) { finish(false); return; }
            target.appendChild(s);
            setTimeout(function () { finish(true); }, 2500);
        } catch (e) {
            if (onDone) onDone();
        }
    }

    function loadScriptChain(urls, idx, done) {
        if (!urls || idx >= urls.length) {
            if (done) done();
            return;
        }
        loadScriptSafe(urls[idx], function () { loadScriptChain(urls, idx + 1, done); }, 2);
    }

    function ensureOrsayPluginObject(id, clsid) {
        var existing = $(id);
        if (existing) return existing;
        var host = $('lite-orsay-plugins');
        if (!host) {
            host = document.createElement('div');
            host.id = 'lite-orsay-plugins';
            /* Lampa core/orsay.js parity: the Infolink objects live off-screen. */
            host.style.position = 'absolute';
            host.style.left = '-1000px';
            host.style.top = '-1000px';
            host.style.width = '1px';
            host.style.height = '1px';
            var parent = document.body || document.documentElement;
            if (!parent) return null;
            parent.appendChild(host);
        }
        var obj = document.createElement('object');
        obj.id = id;
        obj.setAttribute('border', '0');
        obj.setAttribute('classid', 'clsid:' + clsid);
        /* Marks objects created by this script, so they can be released again (see releaseAutoOrsayPlugins). */
        obj.setAttribute('data-lite-auto', '1');
        obj.style.opacity = '0.0';
        obj.style.backgroundColor = '#000';
        obj.style.width = '1px';
        obj.style.height = '1px';
        host.appendChild(obj);
        return obj;
    }

    /* A media plugin object is a player instance from the moment it is in the DOM. Orsay has one hardware
       decoder, so only the engine that is about to play may own one: every auto-created SEF / Player object
       except keepId is removed before AVPlay / SEF / Player opens a stream. */
    function releaseAutoOrsayPlugins(keepId) {
        var ids = ['pluginObjectSef', 'pluginObjectPlayer'];
        var released = [];
        for (var i = 0; i < ids.length; i++) {
            if (ids[i] === keepId) continue;
            var node = $(ids[i]);
            if (!node || !node.getAttribute || node.getAttribute('data-lite-auto') !== '1') continue;
            try { if (node.parentNode) node.parentNode.removeChild(node); released.push(ids[i]); } catch (e) {}
        }
        if (released.length) {
            debugLog('info', 'released plugin objects: ' + released.join(','));
            reportTvDiag('plug_rel', released.join(',') + '|keep=' + (keepId || '-'));
        }
    }

    /* SEF / Player are attached only when AVPlay is definitely missing: right away when the page runs
       outside the widget engine (no curWidget, so $MANAGER_WIDGET webapis can never load), otherwise only
       after the $MANAGER_WIDGET chain has finished without webapis.avplay. */
    function attachLegacyOrsayPlugins(reason) {
        if (liteDestroyed || canUseOrsayAvplay()) return;
        ensureOrsayPluginObject('pluginObjectSef', 'SAMSUNG-INFOLINK-SEF');
        ensureOrsayPluginObject('pluginObjectPlayer', 'SAMSUNG-INFOLINK-PLAYER');
        reportTvDiag('plug_add', reason);
    }

    function initOrsayEnvironment() {
        if (!IS_ORSAY || orsayBooted) return;
        orsayBooted = true;
        /* Core Infolink objects are static in /tv/lite/index.html; legacy SEF/Player are added only when AVPlay is absent. */
        try {
            ensureOrsayPluginObject('pluginObjectNNavi', 'SAMSUNG-INFOLINK-NNAVI');
            ensureOrsayPluginObject('pluginObjectTVMW', 'SAMSUNG-INFOLINK-TVMW');
            ensureOrsayPluginObject('pluginObjectScreen', 'SAMSUNG-INFOLINK-SCREEN');
            /* v10 bug: this ran before $MANAGER_WIDGET webapis.js was loaded, so SEF + Player were attached
               on every Orsay boot (tvdiag env: SEF=true Player=true) next to AVPlay. */
            var hasWidgetEngine = typeof window.curWidget !== 'undefined' && !!window.curWidget;
            if (!hasWidgetEngine) attachLegacyOrsayPlugins('boot');
        } catch (e) {}
        /* Maple WebKit: never let the HTML5 <video> preload, its media player is the same hardware decoder. */
        try { var bootVideo = $('lite-video'); if (bootVideo) bootVideo.setAttribute('preload', 'none'); } catch (eV) {}
        var deadline = Date.now() + 5000;
        function setupOrsayApis() {
            try {
                if (window.Common && Common.API && Common.API.Widget && Common.API.Plugin && Common.API.TVKeyValue) {
                    var widgetAPI = new Common.API.Widget();
                    var tvKey = new Common.API.TVKeyValue();
                    var pluginAPI = new Common.API.Plugin();
                    orsayPluginApi = pluginAPI;
                    var started = false;
                    var onShow = function () {
                        if (started) return;
                        started = true;
                        try {
                            pluginAPI.SetBannerState(1);
                            restorePendingVolume('boot');
                            pluginAPI.unregistKey(tvKey.KEY_VOL_UP);
                            pluginAPI.unregistKey(tvKey.KEY_VOL_DOWN);
                            pluginAPI.unregistKey(tvKey.KEY_MUTE);
                            if (pluginAPI.registKey && tvKey.KEY_INFO) pluginAPI.registKey(tvKey.KEY_INFO);
                            pluginAPI.unregistKey(tvKey.KEY_TOOLS);
                            pluginAPI.unregistKey(tvKey.KEY_MENU);
                            pluginAPI.setOffScreenSaver();
                        } catch (e2) {}
                    };
                    window.onShow = onShow;
                    setTimeout(onShow, 1500);
                    widgetAPI.sendReadyEvent();
                    debugLog('info', 'Orsay Common API ready ($MANAGER_WIDGET)');
                } else if (!(window.webapis && window.webapis.avplay) && Date.now() < deadline) {
                    setTimeout(setupOrsayApis, 100);
                    return;
                }
            } catch (e3) {}
            try { attachLegacyOrsayPlugins('chain'); } catch (e4) {}
            nativePlatformReady = true;
        }
        if ((window.webapis && window.webapis.avplay) || (window.Common && window.Common.API)) {
            setupOrsayApis();
            return;
        }
        loadScriptChain([
            '$MANAGER_WIDGET/Common/API/Widget.js',
            '$MANAGER_WIDGET/Common/API/TVKeyValue.js',
            '$MANAGER_WIDGET/Common/API/Plugin.js',
            '$MANAGER_WIDGET/Common/webapi/1.0/webapis.js'
        ], 0, setupOrsayApis);
    }

    function initTizenEnvironment() {
        if (!IS_TIZEN || tizenBooted) return;
        tizenBooted = true;
        if (window.webapis && window.webapis.avplay) {
            nativePlatformReady = true;
            return;
        }
        loadScriptSafe('$WEBAPIS/webapis/webapis.js', function () {
            nativePlatformReady = true;
        }, 2);
    }

    function initNativePlatform() {
        if (IS_ORSAY) { initOrsayEnvironment(); return; }
        if (IS_TIZEN) { initTizenEnvironment(); return; }
        nativePlatformReady = true;
    }

    /* ── Content model ── */
    /* TMDB images always go through the cached VPS2 proxy /api/v1/poster/{size}/{file}:
       old TVs never open TLS to image.tmdb.org and cards never exceed w185 (~20 KB). */
    var POSTER_SIZES = { w92: 1, w154: 1, w185: 1, w342: 1, w500: 1, w780: 1, w1280: 1 };
    var TMDB_RE = /^https?:\/\/image\.tmdb\.org\/t\/p\/(?:original|w\d+)\/([A-Za-z0-9_\-]+\.(?:jpg|jpeg|png|webp))$/;
    function tmdbSize(url, size) {
        if (!url || typeof url !== 'string') return '';
        var m = url.match(TMDB_RE);
        if (!m) return url.indexOf('image.tmdb.org') !== -1 ? '' : url;
        return API_BASE + '/poster/' + (POSTER_SIZES[size] ? size : 'w185') + '/' + m[1];
    }

    function ratingOf(value) {
        return typeof value === 'number' && value > 0 ? value : null;
    }

    function genreNamesFromIds(ids) {
        var out = [];
        for (var i = 0; ids && i < ids.length; i++) if (state.genreNames[ids[i]]) out.push(state.genreNames[ids[i]]);
        return out;
    }

    /* 0.4.14: the Orsay / NetCast fonts have no glyphs for emoji, pictographs, arrows and
       many symbol blocks, so they render as empty squares. Displayed titles drop them. */
    var TV_TITLE_STRIP = /[\uD800-\uDFFF\u2190-\u21FF\u2300-\u23FF\u2460-\u27BF\u2900-\u297F\u2B00-\u2BFF\u3030\u303D\u3297\u3299\uFE00-\uFE0F\u200D\u20E3]/g;
    function cleanTvTitle(value) {
        return String(value == null ? '' : value)
            .replace(TV_TITLE_STRIP, '')
            .replace(/\s{2,}/g, ' ')
            .replace(/^[\s\-\u2013\u2014:|]+|[\s\-\u2013\u2014:|]+$/g, '');
    }

    /* 0.4.16: unified short poster quality labels (4K / FHD / HD / SD) from real Backend max_quality /
       quality; null, empty or unknown is no badge at all. Detail-screen picker buttons keep 2160p/1080p/... */
    var QUALITY_BADGES = { '2160p': '4K', '4k': '4K', 'uhd': '4K', '1080p': 'FHD', 'fhd': 'FHD', '720p': 'HD', 'hd': 'HD', '480p': 'SD', 'sd': 'SD' };
    function qualityBadgeOf(raw) {
        var key = String(raw == null ? '' : raw).replace(/\s+/g, '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(QUALITY_BADGES, key) ? QUALITY_BADGES[key] : '';
    }

    function movieCard(movie) {
        return {
            key: 'movie-' + movie.id,
            title: cleanTvTitle(movie.title),
            year: movie.year || null,
            rating: ratingOf(movie.rating),
            quality: qualityBadgeOf(movie.max_quality || movie.quality),
            lang: 'RU',
            poster: tmdbSize(movie.poster, 'w185'),
            posterHd: tmdbSize(movie.poster, 'w500'),
            tmdbId: movie.tmdb_id || null,
            lib: catalogRefOf('movie', movie.id),
            overview: movie.overview || '',
            play: { src: 'catalog', kind: 'movie', id: String(movie.id) }
        };
    }

    function seriesCard(series) {
        /* 0.4.14: /series lists send poster_url, /search sends poster: series cards in the
           search results lost their posters; take whichever field the answer has */
        var art = series.poster_url || series.poster || '';
        return {
            key: 'series-' + series.id,
            title: cleanTvTitle(series.title),
            year: series.year || null,
            rating: ratingOf(series.rating),
            quality: qualityBadgeOf(series.max_quality || series.quality),
            lang: 'RU',
            poster: tmdbSize(art, 'w185'),
            posterHd: tmdbSize(art, 'w500'),
            overview: series.overview || '',
            tmdbId: series.tmdb_id || null,
            lib: catalogRefOf('series', series.id),
            play: { src: 'catalog', kind: 'series', id: String(series.id) }
        };
    }

    function torrentCard(item) {
        return {
            key: 'torrent-' + item.kind + '-' + item.tmdb_id,
            title: cleanTvTitle(item.title),
            year: item.year || null,
            rating: ratingOf(item.rating),
            quality: qualityBadgeOf(item.max_quality),
            lang: 'RU',
            poster: tmdbSize(item.poster, 'w185'),
            posterHd: tmdbSize(item.poster, 'w500'),
            backdrop: tmdbSize(item.backdrop, 'w780'),
            backdropHd: tmdbSize(item.backdrop, 'w1280'),
            genres: genreNamesFromIds(item.genre_ids),
            runtime: item.runtime || 0,
            overview: item.overview || '',
            lib: libraryRefOf(item.kind === 'tv' ? 'tv' : 'movie', item.tmdb_id),
            play: { src: 'torrent', kind: item.kind === 'tv' ? 'tv' : 'movie', id: String(item.tmdb_id) }
        };
    }

    function mapList(list, mapper) {
        var out = [];
        if (!list || !list.length) return out;
        for (var i = 0; i < list.length && out.length < SHELF_LIMIT; i++) {
            if (list[i]) out.push(mapper(list[i]));
        }
        return out;
    }

    /* ── DOM helpers ── */
    function $(id) { return document.getElementById(id); }

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.appendChild(document.createTextNode(String(text)));
        return node;
    }

    function hasClass(node, name) { return (' ' + node.className + ' ').indexOf(' ' + name + ' ') !== -1; }
    function addClass(node, name) { if (node && !hasClass(node, name)) node.className = (node.className ? node.className + ' ' : '') + name; }
    function removeClass(node, name) {
        if (!node) return;
        node.className = (' ' + node.className + ' ').replace(' ' + name + ' ', ' ').replace(/^\s+|\s+$/g, '');
    }
    function show(node) { removeClass(node, 'is-hidden'); }
    function hide(node) { addClass(node, 'is-hidden'); }

    function setTransform(node, x, y) {
        var value = 'translate3d(' + x + 'px, ' + y + 'px, 0)';
        node.style.webkitTransform = value;
        node.style.transform = value;
    }

    function setText(node, text) {
        if (!node) return;
        while (node.firstChild) node.removeChild(node.firstChild);
        node.appendChild(document.createTextNode(text));
    }

    /* 0.4.1: vector icons and flags only. No emoji and no emoji-like symbols reach the screen: the fonts of the
       Samsung Orsay / old Tizen sets draw them as empty boxes. Fixed width / height attributes (WebKit 537). */
    var ICON_SHAPES = {
        play: '<path d="M8 5v14l11-7z"/>',
        pause: '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>',
        speaker: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path class="lite-ico-line" d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/>',
        bookmark: '<path d="M6 3h12v18l-6-4.5L6 21z"/>',
        'chevron-down': '<path class="lite-ico-line" d="M5 9l7 7 7-7"/>',
        'chevron-up': '<path class="lite-ico-line" d="M5 15l7-7 7 7"/>',
        refresh: '<path class="lite-ico-line" d="M20 6v5h-5M4 18v-5h5M19 11a7 7 0 0 0-12-3.5L4 11M5 13a7 7 0 0 0 12 3.5L20 13"/>',
        /* 0.4.14: keys of the search keyboard, the audio check and the home quick tiles */
        check: '<path class="lite-ico-line" d="M5 12.5l4.5 4.5L19 7.5"/>',
        backspace: '<path class="lite-ico-line" d="M9 6h11v12H9l-6-6zM12 9.5l5 5M17 9.5l-5 5"/>',
        space: '<path class="lite-ico-line" d="M4 10v4h16v-4"/>',
        search: '<path class="lite-ico-line" d="M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5L20 20"/>',
        globe: '<path class="lite-ico-line" d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
        trash: '<path class="lite-ico-line" d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
        close: '<path class="lite-ico-line" d="M7 7l10 10M17 7L7 17"/>',
        'q-new': '<path d="M12 3l2.6 5.8 6.4.6-4.8 4.3 1.4 6.3L12 16.8 6.4 20l1.4-6.3L3 9.4l6.4-.6z"/>',
        'q-popular': '<path d="M12 2c.6 3.6 4.6 6 5.9 9.8C19.3 16 16.7 21 12 21s-7.3-3.8-6.1-8c.6-2.1 2-3.4 2.7-5.2.7 1.7 1.5 2.7 2.5 3.2C11.3 8.4 10.6 5 12 2z"/>',
        'q-film': '<path class="lite-ico-line" d="M4 5h16v14H4zM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4"/>',
        'q-tv': '<path class="lite-ico-line" d="M3 7h18v11H3zM8 3l4 4 4-4M9 21h6"/>',
        'q-action': '<path d="M12 1.5l2.1 6.2 5.6-3.4-2.6 6 5.4 1.7-5.4 1.7 2.6 6-5.6-3.4L12 22.5l-2.1-6.2-5.6 3.4 2.6-6L1.5 12l5.4-1.7-2.6-6 5.6 3.4z"/>',
        'q-comedy': '<path fill-rule="evenodd" d="M2 3h11v6.5a5.5 5.5 0 0 1-11 0zM4.5 6.4h2.2v1.4H4.5zM8.3 6.4h2.2v1.4H8.3zM4.6 10.4c1 1.7 4.8 1.7 5.8 0z"/>'
            + '<path class="lite-ico-line" d="M14.5 9H21v6a4.5 4.5 0 0 1-8.4 2.3M15.6 12.3h1.6M18.4 12.3h1.6M15.6 17c.9-.9 2.5-.9 3.4 0"/>',
        'q-scifi': '<path fill-rule="evenodd" d="M12 2c3.2 2.4 4.5 6 4.5 10v4h-9v-4C7.5 8 8.8 4.4 12 2zM12 7.2a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8z"/>'
            + '<path d="M7.5 12.5L4.5 16v4l3-2.2zM16.5 12.5l3 3.5v4l-3-2.2zM10 17h4l-2 5z"/>',
        'q-horror': '<path fill-rule="evenodd" d="M12 2.5a8.3 8.3 0 0 0-8.3 8.3c0 2.8 1.3 4.7 3.2 5.9V21h10.2v-4.3c1.9-1.2 3.2-3.1 3.2-5.9A8.3 8.3 0 0 0 12 2.5zM8.7 9.6a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2zM15.3 9.6a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2zM12 14.3l-1.3 2.3h2.6zM9.9 18.2h1.3V21H9.9zM12.8 18.2h1.3V21h-1.3z"/>',
        'q-thriller': '<path d="M3 10h18v10.5H3z"/><path fill-rule="evenodd" d="M2.4 5.6L19.6 2l.8 3.9L3.2 9.5zM6.5 4.7l2.4 3.8 2.4-.5-2.4-3.8zM11.6 3.6l2.4 3.8 2.4-.5L14 3.1z"/>',
        'q-genres': '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>'
    };
    function iconHtml(name, size) {
        size = size || 20;
        return '<svg class="lite-ico lite-ico-' + name + '" viewBox="0 0 24 24" width="' + size + '" height="' + size + '" aria-hidden="true">' + (ICON_SHAPES[name] || '') + '</svg>';
    }
    function iconNode(name, size) {
        var node = el('span', 'lite-ico-wrap');
        node.innerHTML = iconHtml(name, size);
        return node;
    }
    function setIcon(node, name, size) { if (node) node.innerHTML = iconHtml(name, size); }

    /* RU / UA / EN as small SVG flags (the same drawings as TorrentWatchPanel.vue); UND has no flag. */
    var FLAG_SHAPES = {
        ru: '<svg class="lite-flag lite-flag-ru" viewBox="0 0 9 6" width="27" height="18" aria-hidden="true"><rect width="9" height="2" fill="#ffffff"/><rect y="2" width="9" height="2" fill="#0039a6"/><rect y="4" width="9" height="2" fill="#d52b1e"/></svg>',
        ua: '<svg class="lite-flag lite-flag-ua" viewBox="0 0 9 6" width="27" height="18" aria-hidden="true"><rect width="9" height="3" fill="#0057b7"/><rect y="3" width="9" height="3" fill="#ffd700"/></svg>',
        en: '<svg class="lite-flag lite-flag-en" viewBox="0 0 60 30" width="27" height="18" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="60" height="30" fill="#012169"/><path d="M0 0L60 30M60 0L0 30" stroke="#ffffff" stroke-width="6"/><path d="M0 0L60 30M60 0L0 30" stroke="#c8102e" stroke-width="2"/><path d="M30 0V30M0 15H60" stroke="#ffffff" stroke-width="10"/><path d="M30 0V30M0 15H60" stroke="#c8102e" stroke-width="6"/></svg>'
    };
    function langFlagNode(code) {
        if (!FLAG_SHAPES[code]) return null;
        var node = el('span', 'lite-flag-wrap');
        node.innerHTML = FLAG_SHAPES[code];
        return node;
    }

    function clip(text, length) {
        text = text || '';
        return text.length > length ? text.slice(0, length - 1).replace(/\s+\S*$/, '') + '…' : text;
    }

    var toastTimer = null;
    function toast(text) {
        var node = $('lite-toast');
        setText(node, text);
        show(node);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { hide(node); }, 3500);
    }

    function fitScreen() {
        var app = $('lite-app');
        var width = window.innerWidth || document.documentElement.clientWidth || 1280;
        var height = window.innerHeight || document.documentElement.clientHeight || 720;
        var scale = width / 1280;
        screenScale = scale > 0 ? scale : 1;
        if (scale > 0.96 && scale < 1.04) scale = 1;
        app.style.zoom = scale === 1 ? '' : String(scale);
        app.style.height = Math.round(height / scale) + 'px';
        $('lite-viewport').style.height = Math.round(height / scale - 52) + 'px';
        $('lite-sidebar').style.height = Math.round(height / scale) + 'px';
        $('lite-content').style.height = Math.round(height / scale) + 'px';
    }

    /* ── State ── */
    /* 0.4.13: «portal» is the [KINOSOTA | Торренты] switch; «Главная» opens the home of the current portal */
    var MENU_ITEMS = ['search', 'portal', 'home', 'movies', 'series', 'genres', 'library', 'auth', 'exit'];

    /* 0.4.1: two isolated portals. «Главная» = Telegram catalogue (mode 'tg'), «Торренты» = torrents (mode 'torrents').
       Поиск / Фильмы / Сериалы / Жанры / Кинотека always work inside the active mode; only these two entries switch it. */
    var PORTAL_KEY = 'kinosota.tv.portal.v1';
    function readPortalMode() {
        try { return window.sessionStorage.getItem(PORTAL_KEY) === 'torrents' ? 'torrents' : 'tg'; } catch (e) { return 'tg'; }
    }
    var portal = { mode: readPortalMode() };
    function setPortalMode(mode) {
        portal.mode = mode === 'torrents' ? 'torrents' : 'tg';
        try { window.sessionStorage.setItem(PORTAL_KEY, portal.mode); } catch (e) {}
    }
    function portalLabel() { return portal.mode === 'torrents' ? 'Торренты' : 'KINOSOTA'; }
    var KB_LAYOUTS = {
        ru: [
            ['Й', 'Ц', 'У', 'К', 'Е', 'Н', 'Г', 'Ш', 'Щ', 'З', 'Х'],
            ['Ф', 'Ы', 'В', 'А', 'П', 'Р', 'О', 'Л', 'Д', 'Ж', 'Э'],
            ['Я', 'Ч', 'С', 'М', 'И', 'Т', 'Ь', 'Б', 'Ю', 'Ъ', 'Ё']
        ],
        en: [
            ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P', '-'],
            ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L', ':', "'"],
            ['Z', 'X', 'C', 'V', 'B', 'N', 'M', ',', '.', '!', '?']
        ]
    };
    /* 0.4.14: service keys are ASCII tokens (never typed), drawn with SVG icons by kbKeyNode */
    var KB_RU = 'LANG_RU';
    var KB_EN = 'LANG_EN';
    var KB_CLEAR = 'CLEAR';
    var KB_SPACE = 'SPACE';
    var KB_BKSP = 'BKSP';
    var KB_FIND = 'FIND';
    function buildKeyboard(layout) {
        return [['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']]
            .concat(KB_LAYOUTS[layout])
            .concat([[KB_RU, KB_EN, KB_CLEAR, KB_SPACE, KB_BKSP, KB_FIND]]);
    }
    var KB_ROWS = buildKeyboard('ru');
    var SEARCH_COLS = 6;
    var SEARCH_DEBOUNCE = 220;  /* 0.4.1: a request from the FIRST typed character, short pause after the last key */

    var state = {
        mode: 'browse',        /* browse | menu | details | search | genres | auth | player | exit */
        view: 'home',          /* home | grid | search | genres */
        menuIndex: 2,          /* 2 is 'home' */
        rows: [],              /* [{id, node, items: [node], cards: [card], track, col}] */
        row: 0,
        hero: null,
        detailsCard: null,
        detailsOpen: false,
        genreNames: {},        /* TMDB genre id -> name, for hero and torrent cards */
        filters: { rating: 0, year: 'all', sort: 'popular' },
        hasFilters: false,
        filterRowCount: 0,
        grid: null,            /* last catalog grid request, replayed when a filter changes */
        searchQuery: '',
        kbRow: 0,
        kbCol: 0,
        authFocus: 'cancel',   /* cancel | refresh */
        pendingPlayCard: null,
        exitFocus: 'stay'
    };

    function renderAuthMenuLabel() {
        var label = $('lite-menu-auth-label');
        if (!label) return;
        var token = readToken();
        setText(label, token ? '✓ Профиль' : 'Войти');
    }

    /* ── Sidebar & Menu ── */
    function renderMenu() {
        renderAuthMenuLabel();
        var sidebar = $('lite-sidebar');
        if (state.mode === 'menu') addClass(sidebar, 'is-expanded'); else removeClass(sidebar, 'is-expanded');
        var items = $('lite-menu').querySelectorAll('.lite-menu-item');
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (i === state.menuIndex) {
                if (state.mode === 'menu') addClass(item, 'is-focused'); else removeClass(item, 'is-focused');
            } else {
                removeClass(item, 'is-focused');
            }
            var active = MENU_ITEMS[i] === state.view || (MENU_ITEMS[i] === 'home' && state.view === 'torrents');
            if (active) addClass(item, 'is-active'); else removeClass(item, 'is-active');
            if (MENU_ITEMS[i] === 'portal') renderPortalSwitch(item);
        }
    }

    function renderPortalSwitch(item) {
        var torrents = portal.mode === 'torrents';
        if (torrents) addClass(item, 'is-torrents'); else removeClass(item, 'is-torrents');
        if (torrents) { removeClass($('lite-portal-tg'), 'is-on'); addClass($('lite-portal-tor'), 'is-on'); }
        else { addClass($('lite-portal-tg'), 'is-on'); removeClass($('lite-portal-tor'), 'is-on'); }
    }

    /* 0.4.13: OK on the switch flips the portal and reloads the current section in it; the sidebar stays open,
       so the viewer sees the result and can flip back. */
    function togglePortal() {
        var next = portal.mode === 'torrents' ? 'tg' : 'torrents';
        var view = state.view;
        setPortalMode(next);
        if (view !== 'movies' && view !== 'series' && view !== 'genres' && view !== 'library' && view !== 'search') {
            view = next === 'torrents' ? 'torrents' : 'home';
        }
        state.backTo = '';
        state.mode = 'menu';
        switchView(view, true);
        state.mode = 'menu';
        renderMenu();
    }

    /* keepMenu (0.4.14): the KINOSOTA / Torrents switch rebuilds the view behind the open
       sidebar; the sidebar closes only on an explicit key of the viewer. */
    function switchView(viewName, keepMenu) {
        if (viewName === 'auth') {
            openAuthModal();
            return;
        }
        if (viewName === 'exit') {
            openExit();
            return;
        }
        if (viewName === 'home') setPortalMode('tg');
        else if (viewName === 'torrents') setPortalMode('torrents');
        state.view = viewName;
        state.hasFilters = false;
        state.filterRowCount = 0;
        state.shelfLayout = false;
        state.backTo = '';
        var nextMode = keepMenu ? 'menu' : 'browse';
        var titles = { home: 'Главная', movies: 'Фильмы', series: 'Сериалы', torrents: 'Главная', genres: 'Жанры', library: 'Кинотека', search: 'Поиск' };
        /* the active portal is always named in the header */
        setText($('lite-view-title'), (titles[viewName] || 'KINOSOTA TV') + ' · ' + portalLabel());
        /* 0.4.13: the corner quick buttons belong to the home screens (buildHomeRows shows them) */
        hide($('lite-topbar-tools'));
        hide($('lite-view-home'));
        hide($('lite-view-grid'));
        hide($('lite-view-search'));
        hide($('lite-view-genres'));
        hide($('lite-status'));

        if (viewName === 'home') {
            ++gridLoadId;
            show($('lite-view-home'));
            state.mode = nextMode;
            /* 0.4.0: the shelves container is shared with the «Торренты» front page — rebuild home from cache */
            if (state.homeBuild) buildHomeRows(state.homeBuild.hero, state.homeBuild.shelves, true);
            else if (!loadingHome) loadHome();
            applyFocus();
        } else if (viewName === 'library') {
            state.mode = nextMode;
            loadLibraryView(null);
        } else if (viewName === 'movies') {
            state.mode = nextMode;
            state.filters = defaultFilters();
            if (portal.mode === 'torrents') loadCatalogGrid('torrents', 'Торрент-фильмы', api.torrents, torrentCard, true);
            else loadCatalogGrid('movies', 'Каталог фильмов', api.movies, movieCard, true);
        } else if (viewName === 'series') {
            state.mode = nextMode;
            state.filters = defaultFilters();
            if (portal.mode === 'torrents') loadCatalogGrid('torrents', 'Торрент-сериалы', api.torrentsTv, torrentCard, true);
            else loadCatalogGrid('series', 'Каталог сериалов', api.series, seriesCard, true);
        } else if (viewName === 'torrents') {
            state.mode = nextMode;
            state.filters = defaultFilters();
            loadTorrentHome();
        } else if (viewName === 'genres') {
            state.mode = nextMode;
            loadGenresView();
        } else if (viewName === 'search') {
            openSearchView(keepMenu);
        }
        renderMenu();
    }

    /* ── Focus Management ── */
    function applyFocus(skipScroll) {
        if (state.mode === 'menu') {
            renderMenu();
            /* 0.4.14: a view rebuilt behind the open sidebar (KINOSOTA / Torrents switch)
               still gets its on-screen posters, not only after the sidebar closes */
            scheduleLazy();
            return;
        }
        renderMenu();
        var rows = state.rows;
        for (var r = 0; r < rows.length; r++) {
            for (var c = 0; c < rows[r].items.length; c++) removeClass(rows[r].items[c], 'is-focused');
        }
        var row = rows[state.row];
        if (!row || !row.items.length) return;
        if (row.col >= row.items.length) row.col = row.items.length - 1;
        var currentItem = row.items[row.col];
        addClass(currentItem, 'is-focused');

        /* Pointer hover only moves the highlight: scrolling under a resting cursor would make the focus jump. */
        if (skipScroll) { scheduleLazy(); return; }
        if (row.track) {
            /* 0.4.1: the window holds exactly SHELF_VISIBLE whole posters; it scrolls by whole posters only */
            /* 0.4.13: «Продолжить просмотр» has its own window (row.visible wide cards, row.step) */
            var visible = row.visible || SHELF_VISIBLE;
            var maxStart = Math.max(0, row.items.length - visible);
            var start = Math.min(Math.max(0, row.col - (visible - 1)), maxStart);
            setTransform(row.track, -start * (row.step || CARD_STEP), 0);
            if (row.arrow) { if (start < maxStart) show(row.arrow); else hide(row.arrow); }
        }
        var top = 0;
        if (state.shelfLayout) {
            /* 0.4.0: home (hero + quick categories + shelves) and the «Торренты» front page */
            top = shelfScrollTop();
        } else if (state.view === 'genres') {
            if (state.row <= 4) top = 0;
            else top = (state.row - 4) * 84;
        } else if (state.hasFilters) {
            /* two filter rows, then card rows: the first card row shows the whole header, later ones scroll under it */
            var cardRow = state.row - state.filterRowCount;
            top = cardRow <= 0 ? 0 : 142 + (cardRow - 1) * GRID_ROW_STEP;
            if (cardRow > 0 && cardRow === 1) top = 142;
        } else {
            if (state.row <= 1) {
                top = 0;
            } else {
                top = (state.row - 1) * GRID_ROW_STEP;
            }
        }
        setTransform($('lite-scroll'), 0, -top);
        scheduleLazy();
    }

    /* Where focus goes back after a modal/menu closes (search keeps its own focus model). */
    function restoreFocus() {
        if (state.detailsOpen) {
            state.mode = 'details';
            applyDetailsFocus();
            return;
        }
        state.mode = state.view === 'search' ? 'search' : 'browse';
        renderMenu();
        if (state.mode === 'search') {
            if (state.searchFocus === 'results') applySearchResultFocus();
            else applyKeyboardFocus();
        } else {
            applyFocus();
        }
    }

    function moveFocus(action) {
        var row = state.rows[state.row];
        if (!row) return;

        if (action === 'left') {
            if (row.col > 0) {
                row.col -= 1;
            } else {
                /* At the leftmost card: move into side menu */
                state.mode = 'menu';
                renderMenu();
                return;
            }
        } else if (action === 'right') {
            if (row.col < row.items.length - 1) {
                row.col += 1;
            } else if (row.id !== 'hero' && !row.noWrap && state.row < state.rows.length - 1) {
                /* Last card of a shelf or grid line wraps to the first card of the next row;
                   the hero buttons keep focus on «Подробнее» instead of jumping away. */
                state.row += 1;
                state.rows[state.row].col = 0;
            }
        } else if (action === 'up') {
            if (state.row > 0) {
                state.row -= 1;
                var prevRow = state.rows[state.row];
                if (prevRow.col >= prevRow.items.length) prevRow.col = prevRow.items.length - 1;
            }
        } else if (action === 'down') {
            if (state.row < state.rows.length - 1) {
                state.row += 1;
                var nextRow = state.rows[state.row];
                if (nextRow.col >= nextRow.items.length) nextRow.col = nextRow.items.length - 1;
            }
        }
        applyFocus();
    }

    /* ── Cards & Shelves Rendering ── */
    /* Lazy posters: an <img> gets its src only when its card is on screen (+2 cards to the
       right/left, a quarter card vertically). Until then a dark gradient placeholder with the
       title keeps the 2:3 box, so the grid never jumps and offscreen cards make no requests. */
    var lazyImages = [];
    var lazyTimer = null;

    function loadVisiblePosters() {
        var vw = window.innerWidth || 1920;
        var vh = window.innerHeight || 1080;
        var keep = [];
        for (var i = 0; i < lazyImages.length; i++) {
            var img = lazyImages[i];
            var box = img.parentNode;
            if (!box || !document.body.contains(box)) continue;
            var r = box.getBoundingClientRect();
            var mx = (r.width || 0) * 2 + 40;
            var my = (r.height || 0) * 0.25;
            if (r.width > 0 && r.right >= -mx && r.left <= vw + mx && r.bottom >= -my && r.top <= vh + my) {
                img.src = img.getAttribute('data-src');
                img.removeAttribute('data-src');
            } else {
                keep.push(img);
            }
        }
        lazyImages = keep;
    }

    function scheduleLazy() {
        if (lazyTimer) clearTimeout(lazyTimer);
        loadVisiblePosters();
        /* again after the 300 ms track/scroll transition has settled */
        lazyTimer = setTimeout(loadVisiblePosters, 350);
    }

    function posterNode(card) {
        var box = el('div', 'lite-card-poster');
        var fallback = el('div', 'lite-card-fallback', clip(card.title, 40));
        box.appendChild(fallback);
        if (card.poster) {
            var img = document.createElement('img');
            img.alt = '';
            img.className = 'lite-lazy';
            img.onload = function () { addClass(img, 'is-loaded'); fallback.style.display = 'none'; };
            img.onerror = function () { img.style.display = 'none'; fallback.style.display = 'block'; };
            img.setAttribute('data-src', card.poster);
            box.appendChild(img);
            lazyImages.push(img);
        }
        if (card.rating) box.appendChild(el('span', 'lite-badge-rating', '★ ' + card.rating.toFixed(1)));
        if (card.quality) box.appendChild(el('span', 'lite-badge-quality', card.quality));
        if (card.lang) box.appendChild(el('span', 'lite-badge-lang', card.lang));
        var flag = flagNode(card);
        if (flag) box.appendChild(flag);
        return box;
    }

    /* Cover-fit by hand: old WebKit has no object-fit, and a stretched backdrop is exactly what looked cheap. */
    function fitCover(img, width, height) {
        var nw = img.naturalWidth;
        var nh = img.naturalHeight;
        if (!nw || !nh) return;
        var scale = Math.max(width / nw, height / nh);
        var w = Math.round(nw * scale);
        var h = Math.round(nh * scale);
        img.style.width = w + 'px';
        img.style.height = h + 'px';
        img.style.left = Math.round((width - w) / 2) + 'px';
        img.style.top = -Math.round((h - height) * 0.25) + 'px';
    }

    function renderHero(card) {
        var hero = $('lite-hero');
        while (hero.firstChild) hero.removeChild(hero.firstChild);
        if (!card) { hide(hero); return null; }
        var backdrop = card.backdropHd || card.backdrop;
        if (backdrop) {
            var img = document.createElement('img');
            img.className = 'lite-hero-image';
            img.alt = '';
            img.onload = function () { fitCover(img, 1160, 300); };
            img.onerror = function () { img.style.display = 'none'; };
            img.src = backdrop;
            hero.appendChild(img);
        }
        hero.appendChild(el('div', 'lite-hero-shade'));
        var body = el('div', 'lite-hero-body');
        body.appendChild(el('div', 'lite-hero-kicker', portal.mode === 'torrents' ? 'ПОПУЛЯРНОЕ В ТОРРЕНТАХ' : 'ПОПУЛЯРНОЕ В KINOSOTA'));
        body.appendChild(el('div', 'lite-hero-title', clip(card.title, 60)));
        var meta = [];
        if (card.year) meta.push(card.year);
        if (card.rating) meta.push('★ ' + card.rating.toFixed(1));
        if (card.genres && card.genres.length) meta.push(card.genres.slice(0, 3).join(', '));
        if (meta.length) body.appendChild(el('div', 'lite-hero-meta', meta.join(' · ')));
        if (card.overview) body.appendChild(el('div', 'lite-hero-overview', clip(card.overview, 260)));

        var actions = el('div', 'lite-hero-actions');
        var btnPlay = el('span', 'lite-btn lite-btn-primary is-focused');
        btnPlay.appendChild(iconNode('play', 18));
        btnPlay.appendChild(document.createTextNode('Смотреть'));
        var btnDetails = el('span', 'lite-btn', 'Подробнее');
        actions.appendChild(btnPlay);
        actions.appendChild(btnDetails);
        body.appendChild(actions);
        hero.appendChild(body);
        show(hero);
        return [btnPlay, btnDetails];
    }

    function renderShelf(title, cards) {
        var shelf = el('div', 'lite-shelf');
        shelf.appendChild(el('div', 'lite-shelf-title', title));
        var windowNode = el('div', 'lite-shelf-window');
        var track = el('div', 'lite-shelf-track');
        var items = [];
        for (var i = 0; i < cards.length; i++) {
            var item;
            if (cards[i].more) {
                item = moreTileNode(cards[i]);
            } else {
                item = el('div', 'lite-card');
                item.appendChild(posterNode(cards[i]));
                item.appendChild(el('div', 'lite-card-title', cards[i].title));
            }
            track.appendChild(item);
            items.push(item);
        }
        windowNode.appendChild(track);
        shelf.appendChild(windowNode);
        $('lite-shelves').appendChild(shelf);
        return { node: shelf, track: track, items: items };
    }

    /* 0.4.0: withQuick adds the site's quick categories under the hero; a shelf with `more` ends with a
       «Смотреть все →» tile that opens the full grid (TorrentCatalogView rails do the same). */
    /* 0.4.13: the working quick buttons in the top-right corner of the home screens (Поиск, Кинотека; no
       decorative bell). They are the first browse row: ↑ from the hero reaches them, ← goes to the sidebar. */
    function topToolsRow() {
        var box = $('lite-topbar-tools');
        var items = [$('lite-top-search'), $('lite-top-library')];
        removeClass(items[0], 'is-focused');
        removeClass(items[1], 'is-focused');
        show(box);
        return { id: 'top', node: box, items: items, cards: [{ action: 'top:search' }, { action: 'top:library' }], track: null, col: 0, noWrap: true };
    }

    /* the row a home screen starts on (and Back returns to): the hero, not the corner buttons */
    function homeFirstRow() {
        for (var i = 0; i < state.rows.length; i++) if (state.rows[i].id !== 'top') return i;
        return 0;
    }

    /* a home screen is rebuilt from its cache: the «Продолжить просмотр» row is read again (it changes after
       every film) and the account history is refreshed in the background */
    function refreshContinueRow() {
        if (!state.shelfLayout || (state.view !== 'home' && state.view !== 'torrents')) return;
        var at = -1;
        for (var i = 0; i < state.rows.length; i++) if (state.rows[i].id === 'continue') at = i;
        var fresh = renderContinueRow();
        if (at >= 0) {
            var old = state.rows[at];
            if (old.node.parentNode) {
                if (fresh) old.node.parentNode.insertBefore(fresh.node, old.node);
                old.node.parentNode.removeChild(old.node);
            }
            if (fresh) {
                fresh.col = Math.min(old.col || 0, fresh.items.length - 1);
                state.rows[at] = fresh;
            } else {
                state.rows.splice(at, 1);
                if (state.row > at) state.row -= 1;
                else if (state.row === at) state.row = homeFirstRow();
            }
        } else if (fresh) {
            var after = 0;
            for (var r = 0; r < state.rows.length; r++) if (state.rows[r].id === 'hero' || state.rows[r].id === 'top') after = r + 1;
            var before = state.rows[after] ? state.rows[after].node : null;
            if (before && before.parentNode === $('lite-shelves')) $('lite-shelves').insertBefore(fresh.node, before);
            state.rows.splice(after, 0, fresh);
            if (state.row >= after) state.row += 1;
        } else {
            return;
        }
        if (state.row >= state.rows.length) state.row = state.rows.length - 1;
        syncRowFlags();
        if (state.mode === 'browse' || state.mode === 'menu') applyFocus();
    }


    function buildHomeRows(heroCard, shelves, withQuick) {
        state.rows = [];
        state.shelfLayout = true;
        resetFlagNodes();
        $('lite-shelves').innerHTML = '';
        var heroBtns = renderHero(heroCard);
        if (heroBtns && heroBtns.length) {
            state.rows.push({ id: 'hero', node: $('lite-hero'), items: heroBtns, cards: [heroCard, heroCard], track: null, col: 0 });
        }
        var cw = renderContinueRow();
        if (cw) state.rows.push(cw);
        if (withQuick) state.rows.push(renderQuickRow());
        for (var i = 0; i < shelves.length; i++) {
            if (!shelves[i].cards.length) continue;
            var shelfCards = shelves[i].cards;
            if (shelves[i].more) shelfCards = shelfCards.concat([{ more: shelves[i].more, title: shelves[i].more.title || shelves[i].title }]);
            var view = renderShelf(shelves[i].title, shelfCards);
            state.rows.push({ id: shelves[i].id, node: view.node, items: view.items, cards: shelfCards, track: view.track, col: 0 });
        }
        if (state.rows.length) state.rows.unshift(topToolsRow());
        state.row = homeFirstRow();
        syncRowFlags();
        var status = $('lite-status');
        if (state.rows.length) {
            hide(status);
            applyFocus();
        } else {
            setText(status, 'Подборки сейчас недоступны. Нажмите OK, чтобы повторить.');
            show(status);
        }
        if (portal.mode !== 'torrents') refreshContinueHistory(refreshContinueRow);
    }

    var loadingHome = false;
    var HERO_ENRICH_MS = 1500;
    function loadHome() {
        if (loadingHome) return null;
        loadingHome = true;
        var status = $('lite-status');
        setText(status, 'Загружаем подборки…');
        show(status);

        /* 0.4.0 = MainCatalogView.vue: Hero → QuickCategories → «Новинки» first → by_genre (merged aliases).
           0.4.1: «Главная» is the Telegram portal: the hero is a Telegram title, nothing torrent is requested. */
        return settleAll([api.home()]).then(function (results) {
            var home = results[0].ok && results[0].value ? results[0].value : {};
            var heroItem = home.hero || (home.popular && home.popular[0]) || (home.newest && home.newest[0]) || null;
            var shelves = [{ id: 'newest', title: 'Новинки на KINOSOTA', cards: mapList(home.newest, catalogCard) }];
            var byGenre = mergeHomeGenreCollections(home.by_genre || []);
            for (var b = 0; b < byGenre.length; b++) {
                var genre = byGenre[b].genre;
                shelves.push({ id: 'genre-' + (genre.slug || genre.id), title: genre.name, cards: mapList(byGenre[b].movies, catalogCard), more: genre.slug ? { genre: genre.slug, name: genre.name, title: 'Жанр: ' + genre.name } : null });
            }
            var finish = function (heroCard) {
                loadingHome = false;
                state.hero = heroCard;
                state.homeBuild = { hero: state.hero, shelves: shelves };
                if (state.view !== 'home') return;
                buildHomeRows(state.hero, shelves, true);
            };
            if (!heroItem) { finish(null); return null; }
            /* the home is not held back by a slow detail record: the banner waits for its wide picture at most
               HERO_ENRICH_MS (the card object is filled in later and used on the next render) */
            var heroCard = catalogCard(heroItem);
            var settled = false;
            var timer = setTimeout(function () { if (!settled) { settled = true; finish(heroCard); } }, HERO_ENRICH_MS);
            enrichCatalogHero(heroCard).then(function (card) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                finish(card);
            });
            return null;
        });
    }

    /* the wide picture, overview and genres of a Telegram hero come from its detail record */
    function enrichCatalogHero(card) {
        var request = card.play.kind === 'series' ? api.seriesDetail(card.play.id) : api.movieDetail(card.play.id);
        return settleAll([request]).then(function (results) {
            var res = results[0] && results[0].ok ? results[0].value : null;
            if (res) {
                var wide = res.backdrop || res.backdrop_url || '';
                card.backdrop = tmdbSize(wide, 'w780');
                card.backdropHd = tmdbSize(wide, 'w1280');
                if (res.overview) card.overview = res.overview;
                card.genres = genreNamesOf(res.genres);
                if (res.runtime) card.runtime = res.runtime;
            }
            return card;
        });
    }

    /* ── 0.4.0 Кинотека: a bookmark flag on every poster (PUT/DELETE /account/library/{kind}/{tmdb}) ──
       Keys follow the site: 'movie:<tmdb>' / 'tv:<tmdb>'. TG movies carry tmdb_id, TG series get it from
       SeriesSummarySchema.tmdb_id, torrent cards from the catalogue item. Grey outline = not saved, gold = saved. */
    var FLAG_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18l-6-4.5L6 21z" stroke-linejoin="round"></path></svg>';
    var MEMBERSHIP_CHUNK = 60;
    var CATALOG_MEMBERSHIP_CHUNK = 40;  /* 40 * 43 characters stay below the 2000 of the backend */
    var libraryFlags = { nodes: {}, saved: {}, asked: {}, busy: {}, owner: '' };

    /* Torrent titles: key 'movie:<tmdb>' / 'tv:<tmdb>' (TMDB Kinoteka). Telegram titles: key 'catalog:movie:<uuid>' /
       'catalog:series:<uuid>' (the separate catalogue Kinoteka, works without any tmdb_id). The caches never mix. */
    var CATALOG_KEY_PREFIX = 'catalog:';
    var UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

    function refKey(ref) {
        if (!ref || !ref.id) return '';
        return (ref.source === 'catalog' ? CATALOG_KEY_PREFIX : '') + ref.kind + ':' + ref.id;
    }

    function catalogRefOf(kind, id) {
        var text = String(id || '');
        return UUID_RE.test(text) ? { kind: kind === 'series' ? 'series' : 'movie', id: text, source: 'catalog' } : null;
    }

    function libraryKeyOf(card) {
        return card && card.lib && card.lib.id ? refKey(card.lib) : '';
    }

    /* the Kinoteka record of the open title card */
    function detLibRef() {
        var card = det.card;
        if (!card) return null;
        if (isTorrentCard(card)) return det.tmdb ? libraryRefOf(det.tmdbKind, det.tmdb) : null;
        return card.lib && card.lib.source === 'catalog' ? card.lib : (card.play ? catalogRefOf(card.play.kind, card.play.id) : null);
    }

    function libraryRefOf(kind, id) {
        var n = Number(id);
        return n > 0 && n <= 2147483647 && Math.floor(n) === n ? { kind: kind === 'tv' ? 'tv' : 'movie', id: n } : null;
    }

    /* A new login (or a logout) must not show the previous account's gold flags. */
    function libraryOwnerCheck() {
        var owner = readToken() || '';
        if (owner === libraryFlags.owner) return;
        libraryFlags.owner = owner;
        libraryFlags.saved = {};
        libraryFlags.asked = {};
        for (var key in libraryFlags.nodes) {
            if (!Object.prototype.hasOwnProperty.call(libraryFlags.nodes, key)) continue;
            var list = libraryFlags.nodes[key];
            for (var i = 0; i < list.length; i++) removeClass(list[i], 'is-on');
        }
    }

    function resetFlagNodes() { libraryFlags.nodes = {}; }

    function flagNode(card) {
        var key = libraryKeyOf(card);
        if (!key) return null;
        var node = el('span', 'lite-card-flag' + (libraryFlags.saved[key] ? ' is-on' : ''));
        node.innerHTML = FLAG_SVG;
        node.liteCard = card;
        if (!libraryFlags.nodes[key]) libraryFlags.nodes[key] = [];
        libraryFlags.nodes[key].push(node);
        return node;
    }

    function setLibrarySaved(key, saved) {
        if (!key) return;
        libraryFlags.saved[key] = !!saved;
        libraryFlags.asked[key] = true;
        var list = libraryFlags.nodes[key] || [];
        for (var i = 0; i < list.length; i++) {
            if (saved) addClass(list[i], 'is-on'); else removeClass(list[i], 'is-on');
        }
    }

    function askMembership(keys) {
        var i;
        for (i = 0; i < keys.length; i++) libraryFlags.asked[keys[i]] = true;
        var torrent = [];
        var catalog = [];
        for (i = 0; i < keys.length; i++) (keys[i].indexOf(CATALOG_KEY_PREFIX) === 0 ? catalog : torrent).push(keys[i]);
        askMembershipGroup(torrent, '');
        askMembershipGroup(catalog, 'catalog');
    }

    function askMembershipGroup(keys, source) {
        if (!keys.length) return;
        var wire = [];
        var i;
        for (i = 0; i < keys.length; i++) wire.push(source === 'catalog' ? keys[i].slice(CATALOG_KEY_PREFIX.length) : keys[i]);
        api.favoriteState(wire.join(','), source).then(function (res) {
            var saved = res && res.saved ? res.saved : [];
            for (var j = 0; j < keys.length; j++) setLibrarySaved(keys[j], saved.indexOf(wire[j]) !== -1);
        })['catch'](function () {
            for (var k = 0; k < keys.length; k++) libraryFlags.asked[keys[k]] = false;
        });
    }

    /* One membership request per chunk of unknown keys. The backend accepts <= 100 keys and <= 2000 characters: a
       catalogue key carries a UUID (about 43 characters), so its chunk is smaller than the torrent one. */
    function syncLibraryFlags(cards) {
        libraryOwnerCheck();
        if (!readToken() || !cards || !cards.length) return;
        var torrent = [];
        var catalog = [];
        for (var i = 0; i < cards.length; i++) {
            var key = libraryKeyOf(cards[i]);
            if (!key || libraryFlags.asked[key]) continue;
            var bucket = key.indexOf(CATALOG_KEY_PREFIX) === 0 ? catalog : torrent;
            if (bucket.indexOf(key) === -1) bucket.push(key);
        }
        var s;
        for (s = 0; s < torrent.length; s += MEMBERSHIP_CHUNK) askMembership(torrent.slice(s, s + MEMBERSHIP_CHUNK));
        for (s = 0; s < catalog.length; s += CATALOG_MEMBERSHIP_CHUNK) askMembership(catalog.slice(s, s + CATALOG_MEMBERSHIP_CHUNK));
    }

    function syncRowFlags() {
        var all = [];
        for (var r = 0; r < state.rows.length; r++) {
            var cards = state.rows[r].cards || [];
            for (var c = 0; c < cards.length; c++) if (cards[c] && cards[c].lib) all.push(cards[c]);
        }
        syncLibraryFlags(all);
    }

    function libraryChanged(key, saved) {
        var openRef = detLibRef();
        if (openRef && refKey(openRef) === key) {
            det.saved = saved;
            if (state.detailsOpen) renderWatchCard();
        }
        if (state.view === 'library' && !saved && state.detailsOpen) libraryView.dirty = true;
        if (state.view === 'library' && !saved && !state.detailsOpen && state.mode === 'browse') {
            var row = state.rows[state.row];
            loadLibraryView({ row: state.row, col: row ? row.col : 0 });
        }
    }

    function toggleLibrary(ref, done) {
        var key = refKey(ref);
        if (!key) { toast('Этот фильм пока нельзя сохранить в Кинотеку'); return; }
        libraryOwnerCheck();
        if (!readToken()) { toast('Войдите в аккаунт KINOSOTA, чтобы пользоваться Кинотекой'); return; }
        if (libraryFlags.busy[key]) return;
        var adding = !libraryFlags.saved[key];
        libraryFlags.busy[key] = true;
        setLibrarySaved(key, adding);
        (adding ? api.favoriteAdd(ref.kind, ref.id, ref.source) : api.favoriteRemove(ref.kind, ref.id, ref.source)).then(function () {
            libraryFlags.busy[key] = false;
            toast(adding ? 'Добавлено в Кинотеку' : 'Убрано из Кинотеки');
            libraryChanged(key, adding);
            if (done) done(true, adding);
        })['catch'](function (error) {
            libraryFlags.busy[key] = false;
            setLibrarySaved(key, !adding);
            toast(error && (error.status === 401 || error.status === 403) ? 'Войдите в аккаунт KINOSOTA' : 'Не удалось изменить Кинотеку');
            if (done) done(false, !adding);
        });
    }

    function toggleCardFlag(card) {
        if (!card || !card.lib) { toast('Этот фильм пока нельзя сохранить в Кинотеку'); return; }
        toggleLibrary(card.lib);
    }

    function flagOfNode(node) {
        while (node && node.nodeType === 1 && node !== document.body) {
            if (hasClass(node, 'lite-card-flag')) return node;
            if (hasClass(node, 'lite-card')) return null;
            node = node.parentNode;
        }
        return null;
    }

    /* ── 0.4.0 Home 1-to-1 with the site: Hero → quick categories → «Новинки» → by_genre shelves ── */
    var QUICK_CATEGORIES = [
        { id: 'new', label: 'Новинки' }, { id: 'popular', label: 'Популярное' }, { id: 'movies', label: 'Фильмы' },
        { id: 'series', label: 'Сериалы' }, { id: 'boevik', label: 'Боевик' }, { id: 'komedija', label: 'Комедия' },
        { id: 'fantastika', label: 'Фантастика' }, { id: 'uzhasy', label: 'Ужасы' }, { id: 'triller', label: 'Триллер' },
        { id: 'genres', label: 'Все жанры' }
    ];
    /* 0.4.1: the «Торренты» front page carries the same chip row; every chip leads into the torrent portal (TMDB genre ids) */
    var TORRENT_QUICK_CATEGORIES = [
        { id: 'popular', label: 'Популярное' }, { id: 'new', label: 'Новинки' }, { id: 'movies', label: 'Фильмы' },
        { id: 'series', label: 'Сериалы' }, { id: 'boevik', label: 'Боевик' }, { id: 'komedija', label: 'Комедия' },
        { id: 'fantastika', label: 'Фантастика' }, { id: 'uzhasy', label: 'Ужасы' }, { id: 'triller', label: 'Триллер' },
        { id: 'genres', label: 'Все жанры' }
    ];
    var TORRENT_QUICK_GENRES = {
        boevik: { id: 28, name: 'Боевик' }, komedija: { id: 35, name: 'Комедия' }, fantastika: { id: 878, name: 'Фантастика' },
        uzhasy: { id: 27, name: 'Ужасы' }, triller: { id: 53, name: 'Триллер' }
    };
    var QUICK_GENRE_NAMES = { boevik: 'Боевик', komedija: 'Комедия', fantastika: 'Фантастика', uzhasy: 'Ужасы', triller: 'Триллер' };
    var NEW_RELEASE_YEAR = new Date().getFullYear();
    var SHELF_ROW_H = 348;  /* .lite-shelf height 334 + margin 14 */
    var HERO_ROW_H = 312;   /* 0.4.13: .lite-hero 300 + margin 12 */
    var CONTINUE_ROW_H = 220; /* .lite-cw 206 + margin 14 */
    var QUICK_ROW_H = 108;  /* 0.4.14: .lite-quick 104 + margin 4 */
    /* 0.4.14: one SVG icon per quick tile (both portals use the same ids) */
    var QUICK_ICONS = {
        'new': 'q-new', popular: 'q-popular', movies: 'q-film', series: 'q-tv', boevik: 'q-action',
        komedija: 'q-comedy', fantastika: 'q-scifi', uzhasy: 'q-horror', triller: 'q-thriller', genres: 'q-genres'
    };

    /* ES5 port of frontend/src/utils/homeGenres.ts mergeHomeGenreCollections: legacy aliases with the same
       display name are merged, the first genre link and the API order stay, duplicate titles are dropped. */
    function mergeHomeGenreCollections(rows) {
        var groups = {};
        var order = [];
        for (var i = 0; rows && i < rows.length; i++) {
            var row = rows[i];
            if (!row || !row.genre) continue;
            var name = String(row.genre.name || '').replace(/^\s+|\s+$/g, '').replace(/\s+/g, ' ');
            var key = name.toLowerCase() || row.genre.slug || String(row.genre.id);
            var group = groups[key];
            if (!group) {
                group = { collection: { genre: { id: row.genre.id, slug: row.genre.slug, name: name }, movies: [] }, seen: {} };
                groups[key] = group;
                order.push(key);
            }
            var movies = row.movies || [];
            for (var m = 0; m < movies.length; m++) {
                var movieKey = (movies[m].type || 'movie') + ':' + movies[m].id;
                if (group.seen[movieKey]) continue;
                group.seen[movieKey] = true;
                group.collection.movies.push(movies[m]);
            }
        }
        var out = [];
        for (var o = 0; o < order.length; o++) out.push(groups[order[o]].collection);
        return out;
    }

    /* /movies/home rows may hold series (type 'series'): they open as series, like on the site. */
    function catalogCard(item) {
        if (item && item.type === 'series') {
            return seriesCard({
                id: item.id, title: item.title, year: item.year, rating: item.rating,
                poster_url: item.poster_url || item.poster, overview: item.overview, tmdb_id: item.tmdb_id, genres: item.genres
            });
        }
        return movieCard(item);
    }

    function renderQuickRow() {
        var line = el('div', 'lite-quick');
        var row = { id: 'quick', node: line, items: [], cards: [], track: null, col: 0, noWrap: true };
        var chips = portal.mode === 'torrents' ? TORRENT_QUICK_CATEGORIES : QUICK_CATEGORIES;
        /* 0.4.14: ten equal tiles, 10 x 104 + 9 x 8 = 1112px, flush with the hero and the shelves */
        for (var i = 0; i < chips.length; i++) {
            var tile = el('div', 'lite-quick-tile' + (i === chips.length - 1 ? ' is-last' : ''));
            tile.appendChild(iconNode(QUICK_ICONS[chips[i].id] || 'q-genres', 30));
            tile.appendChild(el('span', 'lite-quick-label', chips[i].label));
            line.appendChild(tile);
            row.items.push(tile);
            row.cards.push({ quick: chips[i].id });
        }
        $('lite-shelves').appendChild(line);
        return row;
    }

    function leaveShelvesFor(view, backTo) {
        hide($('lite-view-home'));
        state.view = view;
        state.backTo = backTo || '';
        state.shelfLayout = false;
    }

    /* the torrent chips never leave the torrent portal */
    function openTorrentQuickCategory(id) {
        if (id === 'movies' || id === 'series' || id === 'genres') { switchView(id); return; }
        leaveShelvesFor('movies', 'torrents');
        state.filters = defaultFilters();
        if (id === 'new') {
            state.filters.year = String(NEW_RELEASE_YEAR);
            state.filters.sort = 'date';
            loadCatalogGrid('torrents', 'Новинки', api.torrents, torrentCard, true);
        } else if (id === 'popular') {
            loadCatalogGrid('torrents', 'Популярное', api.torrents, torrentCard, true);
        } else if (TORRENT_QUICK_GENRES[id]) {
            var genre = TORRENT_QUICK_GENRES[id];
            loadCatalogGrid('torrents', 'Жанр: ' + genre.name, torrentGenreFetch({ movie: genre.id, tv: 0 }), torrentCard);
        }
    }

    function openQuickCategory(id) {
        if (portal.mode === 'torrents') { openTorrentQuickCategory(id); return; }
        if (id === 'movies' || id === 'series' || id === 'genres') { switchView(id); return; }
        leaveShelvesFor('movies', 'home');
        state.filters = defaultFilters();
        if (id === 'new') {
            state.filters.year = String(NEW_RELEASE_YEAR);
            state.filters.sort = 'date';
            loadCatalogGrid('movies', 'Новинки', api.movies, movieCard, true);
        } else if (id === 'popular') {
            loadCatalogGrid('movies', 'Популярное', api.movies, movieCard, true);
        } else if (QUICK_GENRE_NAMES[id]) {
            loadCatalogGrid('genre-' + id, 'Жанр: ' + QUICK_GENRE_NAMES[id], function () { return api.genreContent(id); }, catalogCard);
        }
    }

    /* Shelf layouts (home and the «Торренты» front page): rows of different heights; the focused row is
       kept fully visible at the bottom of the 660px viewport, as the old fixed formula did. */
    function shelfRowHeight(row) {
        if (!row) return SHELF_ROW_H;
        if (row.id === 'top') return 0;
        if (row.id === 'hero') return HERO_ROW_H;
        if (row.id === 'continue') return CONTINUE_ROW_H;
        if (row.id === 'quick') return QUICK_ROW_H;
        return SHELF_ROW_H;
    }

    function shelfScrollTop() {
        if (state.row <= 1) return 0;
        var offset = 0;
        for (var r = 0; r < state.row; r++) offset += shelfRowHeight(state.rows[r]);
        return Math.max(0, offset + shelfRowHeight(state.rows[state.row]) - 648);
    }

    function moreTileNode(card) {
        var item = el('div', 'lite-card lite-card-more');
        var box = el('div', 'lite-card-poster');
        box.appendChild(el('div', 'lite-card-more-text', 'Смотреть все →'));
        item.appendChild(box);
        item.appendChild(el('div', 'lite-card-title', card.title));
        return item;
    }

    function openMoreShelf(more) {
        var from = state.view;
        leaveShelvesFor(more.genre ? 'movies' : 'torrents', from);
        state.filters = defaultFilters();
        if (more.genre) {
            loadCatalogGrid('genre-' + more.genre, 'Жанр: ' + more.name, function () { return api.genreContent(more.genre); }, catalogCard);
            return;
        }
        if (more.year) state.filters.year = String(more.year);
        if (more.year) state.filters.sort = 'date';
        loadCatalogGrid('torrents', more.title, more.kind === 'tv' ? api.torrentsTv : api.torrents, torrentCard, true);
    }

    /* ── 0.4.0 «Торренты» front page = TorrentCatalogView: Hero → Популярное → Новинки <year> → Сериалы ── */
    function loadTorrentHome() {
        var myLoad = ++gridLoadId;
        show($('lite-view-home'));
        state.rows = [];
        state.row = 0;
        $('lite-shelves').innerHTML = '';
        hide($('lite-hero'));
        var status = $('lite-status');
        setText(status, 'Загружаем торренты…');
        show(status);
        settleAll([api.spotlight(), api.torrents(1, null), api.torrents(1, { year: String(NEW_RELEASE_YEAR), sort: 'date' }), api.torrentsTv(1, null), api.torrentGenres()]).then(function (results) {
            if (myLoad !== gridLoadId || state.view !== 'torrents') return;
            var genreList = results[4] && results[4].ok && results[4].value && results[4].value.items ? results[4].value.items : [];
            for (var g = 0; g < genreList.length; g++) state.genreNames[genreList[g].id] = genreList[g].name;
            function itemsOf(r) { return r && r.ok && r.value && r.value.items ? r.value.items : []; }
            var spotlight = itemsOf(results[0])[0];
            buildHomeRows(spotlight ? torrentCard(spotlight) : null, [
                { id: 't-popular', title: 'Популярное', cards: mapList(itemsOf(results[1]), torrentCard), more: { kind: 'movie', title: 'Популярное' } },
                { id: 't-new', title: 'Новинки ' + NEW_RELEASE_YEAR, cards: mapList(itemsOf(results[2]), torrentCard), more: { kind: 'movie', year: NEW_RELEASE_YEAR, title: 'Новинки ' + NEW_RELEASE_YEAR } },
                { id: 't-tv', title: 'Сериалы', cards: mapList(itemsOf(results[3]), torrentCard), more: { kind: 'tv', title: 'Сериалы' } }
            ], true);
        });
    }

    /* ── 0.4.0 «Кинотека» (as LibraryView.vue): Все / Фильмы / Сериалы with counters + 3 sort orders ── */
    var LIBRARY_KINDS = [{ id: 'all', label: 'Все' }, { id: 'movie', label: 'Фильмы' }, { id: 'tv', label: 'Сериалы' }];
    var LIBRARY_SORTS = [{ id: 'added', label: 'Сначала новые' }, { id: 'rating', label: 'По рейтингу' }, { id: 'title', label: 'По названию' }];
    var libraryView = { kind: 'all', sort: 'added', counts: null };

    function libraryCount(kind) {
        var counts = libraryView.counts;
        if (!counts) return null;
        var movie = Number(counts.movie) || 0;
        var tv = Number(counts.series != null ? counts.series : counts.tv) || 0;  /* catalogue: counts.series, torrents: counts.tv */
        return kind === 'movie' ? movie : (kind === 'tv' ? tv : movie + tv);
    }

    function buildLibraryRows(box) {
        box.innerHTML = '';
        var first = el('div', 'lite-filter-line');
        var second = el('div', 'lite-filter-line');
        var rowA = { id: 'filters-0', node: first, items: [], cards: [], track: null, col: 0, noWrap: true };
        var rowB = { id: 'filters-1', node: second, items: [], cards: [], track: null, col: 0, noWrap: true };
        first.appendChild(el('span', 'lite-filter-label', 'ТИП'));
        for (var i = 0; i < LIBRARY_KINDS.length; i++) {
            var opt = LIBRARY_KINDS[i];
            var pill = el('span', 'lite-pill' + (opt.id === libraryView.kind ? ' is-active' : ''), opt.label);
            var count = libraryCount(opt.id);
            if (count !== null) pill.appendChild(el('span', 'lite-pill-count', String(count)));
            first.appendChild(pill);
            rowA.items.push(pill);
            rowA.cards.push({ filter: 'libkind', value: opt.id });
        }
        second.appendChild(el('span', 'lite-filter-label', 'СОРТИРОВКА'));
        for (var j = 0; j < LIBRARY_SORTS.length; j++) {
            var so = LIBRARY_SORTS[j];
            var sPill = el('span', 'lite-pill' + (so.id === libraryView.sort ? ' is-active' : ''), so.label);
            second.appendChild(sPill);
            rowB.items.push(sPill);
            rowB.cards.push({ filter: 'libsort', value: so.id });
        }
        box.appendChild(first);
        box.appendChild(second);
        return [rowA, rowB];
    }

    function libraryNotice(container, title, text, button, action) {
        var box = el('div', 'lite-library-empty');
        box.appendChild(el('div', 'lite-library-empty-title', title));
        if (text) box.appendChild(el('div', 'lite-library-empty-text', text));
        var btn = el('span', 'lite-btn lite-btn-primary', button);
        box.appendChild(el('br'));
        box.appendChild(btn);
        container.appendChild(box);
        state.rows.push({ id: 'library-action', node: box, items: [btn], cards: [{ action: action }], track: null, col: 0 });
    }

    function appendGridRows(viewId, cards, container) {
        var items = [];
        var COLS = 6;
        for (var i = 0; i < cards.length; i++) {
            var cardNode = el('div', 'lite-card');
            cardNode.appendChild(posterNode(cards[i]));
            cardNode.appendChild(el('div', 'lite-card-title', cards[i].title));
            container.appendChild(cardNode);
            items.push(cardNode);
        }
        for (var r = 0; r < Math.ceil(items.length / COLS); r++) {
            state.rows.push({ id: viewId + '-' + r, node: items[r * COLS], items: items.slice(r * COLS, (r + 1) * COLS), cards: cards.slice(r * COLS, (r + 1) * COLS), track: null, col: 0 });
        }
    }

    function loadLibraryView(keep) {
        var myLoad = ++gridLoadId;
        state.grid = null;
        state.shelfLayout = false;
        libraryOwnerCheck();
        resetFlagNodes();
        show($('lite-view-grid'));
        setText($('lite-grid-title'), 'Кинотека · ' + portalLabel());
        var container = $('lite-grid-cards');
        container.innerHTML = '';
        var box = $('lite-filters');
        var status = $('lite-status');
        hide(status);
        state.rows = [];
        state.row = 0;
        if (!readToken()) {
            box.innerHTML = '';
            hide(box);
            state.hasFilters = false;
            state.filterRowCount = 0;
            libraryNotice(container, 'Войдите, чтобы открыть Кинотеку', 'Нажмите на флажок у фильма или сериала, чтобы сохранить его.', 'Войти', 'auth');
            if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */
            applyFocus();
            return;
        }
        var filterRows = buildLibraryRows(box);
        show(box);
        state.hasFilters = true;
        state.filterRowCount = filterRows.length;
        state.rows = filterRows.slice(0);
        state.row = keep && keep.row < filterRows.length ? keep.row : 0;
        if (keep && state.rows[state.row]) state.rows[state.row].col = keep.col;
        setText(status, 'Загружаем Кинотеку…');
        show(status);
        applyFocus();
        /* the Kinoteka of the ACTIVE portal only; series are 'series' in the catalogue one and 'tv' in the torrent one */
        var catalogMode = portal.mode === 'tg';
        var apiKind = libraryView.kind === 'tv' && catalogMode ? 'series' : libraryView.kind;
        api.library(apiKind, libraryView.sort, catalogMode ? 'catalog' : 'torrent').then(function (res) {
            if (myLoad !== gridLoadId || state.view !== 'library') return;
            hide(status);
            if (res && res.counts) {
                libraryView.counts = res.counts;
                var fresh = buildLibraryRows(box);
                for (var f = 0; f < fresh.length; f++) { fresh[f].col = state.rows[f].col; state.rows[f] = fresh[f]; }
            }
            var cards = [];
            var list = res && res.items ? res.items : [];
            for (var i = 0; i < list.length; i++) {
                var card = catalogMode ? (list[i] && list[i].type === 'series' ? seriesCard(list[i]) : movieCard(list[i])) : torrentCard(list[i]);
                if (!card) continue;
                cards.push(card);
                setLibrarySaved(libraryKeyOf(card), true);
            }
            if (!cards.length) {
                var empty = libraryView.kind === 'movie' ? 'Фильмов в Кинотеке пока нет' : (libraryView.kind === 'tv' ? 'Сериалов в Кинотеке пока нет' : 'Здесь будет ваша Кинотека');
                libraryNotice(container, empty, 'Нажмите на флажок у фильма или сериала, чтобы сохранить его.', 'Выбрать фильм', 'catalog');
            } else {
                appendGridRows('library', cards, container);
            }
            if (keep && keep.row >= filterRows.length) {
                state.row = Math.min(keep.row, state.rows.length - 1);
                if (state.rows[state.row]) state.rows[state.row].col = keep.col;
            } else if (!keep) {
                state.row = filterRows.length;
            }
            if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */
            applyFocus();
        })['catch'](function (error) {
            if (myLoad !== gridLoadId) return;
            if (error && (error.status === 401 || error.status === 403)) {
                setText(status, 'Сессия завершилась. Войдите в аккаунт KINOSOTA ещё раз.');
            } else {
                setText(status, 'Не удалось загрузить Кинотеку. Нажмите OK, чтобы повторить.');
            }
            show(status);
        });
    }

    function applyLibraryChoice(choice) {
        var keepRow = state.row;
        var keepCol = state.rows[state.row] ? state.rows[state.row].col : 0;
        if (choice.filter === 'libkind') libraryView.kind = choice.value;
        else libraryView.sort = choice.value;
        loadLibraryView({ row: keepRow, col: keepCol });
    }

    /* ── 0.4.0 Series: watched episodes (grey), new ones (yellow) and the one the viewer stopped on. ──
       Kept on the TV (localStorage), per series: { w: {'1:2': 1}, last: '1:3', at: ms }. */
    var WATCHED_KEY = 'kinosota.tv.watched.v1';
    var WATCHED_MAX_SERIES = 80;

    function seriesWatchKey(card) {
        return card && card.play ? String(card.play.src || 'tg') + ':' + card.play.kind + ':' + card.play.id : '';
    }

    function readWatchedMap() {
        var map = null;
        try { map = JSON.parse(window.localStorage.getItem(WATCHED_KEY) || '{}'); } catch (e) { map = null; }
        return map && typeof map === 'object' ? map : {};
    }

    function writeWatchedMap(map) {
        var keys = [];
        for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k)) keys.push(k);
        if (keys.length > WATCHED_MAX_SERIES) {
            keys.sort(function (a, b) { return (map[b].at || 0) - (map[a].at || 0); });
            for (var i = WATCHED_MAX_SERIES; i < keys.length; i++) delete map[keys[i]];
        }
        try { window.localStorage.setItem(WATCHED_KEY, JSON.stringify(map)); } catch (e) {}
    }

    function watchedOf(card) {
        var key = seriesWatchKey(card);
        var entry = key ? readWatchedMap()[key] : null;
        return entry && typeof entry === 'object' ? entry : { w: {}, last: '', at: 0 };
    }

    function noteEpisode(card, pick, finished) {
        var key = seriesWatchKey(card);
        if (!key || !pick || !pick.season && pick.season !== 0) return;
        var map = readWatchedMap();
        var entry = map[key] && typeof map[key] === 'object' ? map[key] : { w: {}, last: '', at: 0 };
        if (!entry.w || typeof entry.w !== 'object') entry.w = {};
        var epKey = pick.season + ':' + pick.episode;
        entry.last = epKey;
        if (finished) entry.w[epKey] = 1;
        entry.at = new Date().getTime();
        map[key] = entry;
        writeWatchedMap(map);
    }

    function episodeStateClass(watched, ep) {
        var epKey = ep.season + ':' + ep.episode;
        if (watched.last === epKey) return 'is-ep-last';
        if (watched.w && watched.w[epKey]) return 'is-ep-seen';
        return 'is-ep-new';
    }

    function lastWatchedEpisode(card, list) {
        var last = watchedOf(card).last;
        if (!last) return null;
        for (var i = 0; i < list.length; i++) if (list[i].season + ':' + list[i].episode === last) return list[i];
        return null;
    }

    /* Film phase reached → this is the episode the viewer is on; 90% or the end → it counts as watched. */
    function trackEpisodeProgress(finished) {
        var card = player.card;
        if (!card || !isSeriesCard(card) || !card.play.pick || player.phase !== 'film') return;
        if (finished) {
            if (player.episodeDone) return;
            player.episodeDone = true;
        }
        noteEpisode(card, card.play.pick, !!finished);
    }

    /* ── Catalog Grid View ── */
    var gridLoadId = 0;

    function filterPill(group, option, active) {
        return { node: el('span', 'lite-pill' + (active ? ' is-active' : ''), option.label), card: { filter: group, value: option.id } };
    }

    function buildFilterRows(box) {
        box.innerHTML = '';
        var f = state.filters;
        var first = el('div', 'lite-filter-line');
        var second = el('div', 'lite-filter-line');
        var rowA = { id: 'filters-0', node: first, items: [], cards: [], track: null, col: 0, noWrap: true };
        var rowB = { id: 'filters-1', node: second, items: [], cards: [], track: null, col: 0, noWrap: true };
        function fill(line, row, group, options, current) {
            for (var i = 0; i < options.length; i++) {
                var pill = filterPill(group, options[i], options[i].id === current);
                line.appendChild(pill.node);
                row.items.push(pill.node);
                row.cards.push(pill.card);
            }
        }
        first.appendChild(el('span', 'lite-filter-label', 'РЕЙТИНГ'));
        fill(first, rowA, 'rating', RATING_OPTS, f.rating);
        first.appendChild(el('span', 'lite-filter-gap'));
        first.appendChild(el('span', 'lite-filter-label', 'ГОД'));
        fill(first, rowA, 'year', YEAR_OPTS, f.year);
        second.appendChild(el('span', 'lite-filter-label', 'СОРТИРОВКА'));
        fill(second, rowB, 'sort', SORT_OPTS, f.sort);
        box.appendChild(first);
        box.appendChild(second);
        return [rowA, rowB];
    }

    function applyFilterChoice(choice) {
        if (!state.grid) return;
        var keepRow = state.row;
        var keepCol = state.rows[state.row] ? state.rows[state.row].col : 0;
        state.filters[choice.filter] = choice.value;
        var g = state.grid;
        loadCatalogGrid(g.viewId, g.title, g.fetchFn, g.mapper, g.filterable, { row: keepRow, col: keepCol });
    }

    function loadCatalogGrid(viewId, title, fetchFn, mapper, filterable, keep) {
        var myLoad = ++gridLoadId;
        state.grid = { viewId: viewId, title: title, fetchFn: fetchFn, mapper: mapper, filterable: !!filterable };
        state.shelfLayout = false;
        resetFlagNodes();
        show($('lite-view-grid'));
        setText($('lite-grid-title'), title);
        var container = $('lite-grid-cards');
        container.innerHTML = '';
        var filterBox = $('lite-filters');
        var filterRows = [];
        if (filterable) {
            filterRows = buildFilterRows(filterBox);
            show(filterBox);
        } else {
            filterBox.innerHTML = '';
            hide(filterBox);
        }
        state.hasFilters = !!filterable;
        state.filterRowCount = filterRows.length;
        state.rows = filterRows.slice(0);
        state.row = keep && keep.row < filterRows.length ? keep.row : 0;
        if (keep && state.rows[state.row]) state.rows[state.row].col = keep.col;
        var status = $('lite-status');
        setText(status, 'Загрузка каталога…');
        show(status);
        if (filterRows.length) applyFocus();

        fetchFn(1, state.filters).then(function (res) {
            if (myLoad !== gridLoadId) return;
            hide(status);
            var list = res && res.items ? res.items : (Array.isArray(res) ? res : []);
            var cards = mapList(list, mapper);
            if (filterable) {
                var kept = [];
                for (var k = 0; k < cards.length; k++) if (passesFilters(cards[k], state.filters)) kept.push(cards[k]);
                cards = kept;
            }
            if (!cards.length) {
                setText(status, 'Ничего не найдено. Измените фильтры.');
                show(status);
                return;
            }
            var items = [];
            var COLS = 6;
            for (var i = 0; i < cards.length; i++) {
                var cardNode = el('div', 'lite-card');
                cardNode.appendChild(posterNode(cards[i]));
                cardNode.appendChild(el('div', 'lite-card-title', cards[i].title));
                container.appendChild(cardNode);
                items.push(cardNode);
            }
            for (var r = 0; r < Math.ceil(items.length / COLS); r++) {
                var rowItems = items.slice(r * COLS, (r + 1) * COLS);
                var rowCards = cards.slice(r * COLS, (r + 1) * COLS);
                state.rows.push({ id: viewId + '-' + r, node: rowItems[0], items: rowItems, cards: rowCards, track: null, col: 0 });
            }
            if (!keep) state.row = filterRows.length;
            if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */
            syncRowFlags();
            applyFocus();
        })['catch'](function () {
            if (myLoad !== gridLoadId) return;
            setText(status, 'Ошибка загрузки. Нажмите OK, чтобы повторить.');
            show(status);
        });
    }

    /* Movies and series of a torrent genre (the same genre has one TMDB id per kind), interleaved. */
    function interleaveLists(lists) {
        var merged = [];
        var longest = 0;
        var i;
        for (i = 0; i < lists.length; i++) if (lists[i].length > longest) longest = lists[i].length;
        for (var n = 0; n < longest; n++) for (i = 0; i < lists.length; i++) if (n < lists[i].length) merged.push(lists[i][n]);
        return merged;
    }

    function torrentGenreFetch(ids) {
        return function (page) {
            var calls = [];
            if (ids.movie) calls.push(api.torrentsGenre('movie', ids.movie, page));
            if (ids.tv) calls.push(api.torrentsGenre('tv', ids.tv, page));
            return settleAll(calls).then(function (results) {
                var lists = [];
                for (var i = 0; i < results.length; i++) if (results[i].ok && results[i].value && results[i].value.items) lists.push(results[i].value.items);
                if (!lists.length) throw new Error('genre');
                return { items: interleaveLists(lists) };
            });
        };
    }

    /* «Жанры» of the torrent portal: TMDB genres of movies and series merged by name */
    function loadTorrentGenreTiles() {
        return settleAll([api.torrentGenreList('movie'), api.torrentGenreList('tv')]).then(function (results) {
            var byName = {};
            var order = [];
            var any = false;
            var kinds = ['movie', 'tv'];
            for (var k = 0; k < kinds.length; k++) {
                var items = results[k] && results[k].ok && results[k].value && results[k].value.items ? results[k].value.items : [];
                if (results[k] && results[k].ok) any = true;
                for (var i = 0; i < items.length; i++) {
                    var key = String(items[i].name || '').toLowerCase();
                    if (!key) continue;
                    if (!byName[key]) { byName[key] = { name: items[i].name, torrentGenre: { movie: 0, tv: 0 } }; order.push(key); }
                    byName[key].torrentGenre[kinds[k]] = items[i].id;
                }
            }
            if (!any) throw new Error('genres');
            var tiles = [];
            for (var o = 0; o < order.length; o++) tiles.push(byName[order[o]]);
            return tiles;
        });
    }

    /* ── Genres View ── */
    function loadGenresView() {
        show($('lite-view-genres'));
        var container = $('lite-genres-grid');
        container.innerHTML = '';
        var status = $('lite-status');
        setText(status, 'Загрузка жанров…');
        show(status);

        var request = portal.mode === 'torrents' ? loadTorrentGenreTiles() : api.genres();
        request.then(function (genres) {
            hide(status);
            var list = Array.isArray(genres) ? genres : (genres && genres.items ? genres.items : []);
            state.rows = [];
            var items = [];
            var COLS = 4;
            for (var i = 0; i < list.length; i++) {
                var g = list[i];
                var tile = el('div', 'lite-genre-tile');
                tile.appendChild(el('div', 'lite-genre-name', g.name));
                tile.appendChild(el('div', 'lite-genre-sub', 'Смотреть подборку →'));
                container.appendChild(tile);
                items.push(tile);
            }
            for (var r = 0; r < Math.ceil(items.length / COLS); r++) {
                var rowItems = items.slice(r * COLS, (r + 1) * COLS);
                var rowData = list.slice(r * COLS, (r + 1) * COLS);
                state.rows.push({ id: 'genre-row-' + r, node: rowItems[0], items: rowItems, cards: rowData, track: null, col: 0 });
            }
            state.row = 0;
            if (state.mode !== 'menu') state.mode = 'browse'; /* a late load never closes the open sidebar */
            applyFocus();
        })['catch'](function () {
            setText(status, 'Не удалось загрузить жанры.');
            show(status);
        });
    }

    /* ── Search View with On-Screen Keyboard ── */
    function openSearchView(keepMenu) {
        show($('lite-view-search'));
        setTransform($('lite-scroll'), 0, 0);
        setText($('lite-search-note'), '');
        searchGen += 1;
        state.searchQuery = '';
        state.searchFocus = 'kb';
        state.searchCards = [];
        state.searchNodes = [];
        state.resIndex = 0;
        state.kbLayout = 'ru';
        state.searchDone = '';
        state.searchJump = false;
        KB_ROWS = buildKeyboard('ru');
        updateSearchInput();
        renderKeyboard();
        $('lite-search-results').innerHTML = '';
        renderSearchHead('', 0);
        state.mode = keepMenu ? 'menu' : 'search';
        state.kbRow = 0;
        state.kbCol = 0;
        applyKeyboardFocus();
    }

    /* 0.4.14: the typed text with a gold caret, the clear cross while something is typed */
    function updateSearchInput() {
        var input = $('lite-search-input');
        if (!input) return;
        input.innerHTML = '';
        if (state.searchQuery) {
            input.appendChild(el('span', 'lite-search-text', state.searchQuery));
            input.appendChild(el('span', 'lite-search-caret'));
        } else {
            input.appendChild(el('span', 'lite-search-caret'));
            input.appendChild(el('span', 'lite-search-placeholder', 'Введите название фильма или сериала'));
        }
        var clear = $('lite-search-clear');
        if (clear) {
            if (!clear.firstChild) clear.appendChild(iconNode('close', 18));
            if (state.searchQuery) removeClass(clear, 'is-hidden');
            else addClass(clear, 'is-hidden');
        }
    }

    /* 0.4.14: service keys are drawn with SVG icons: the Orsay font has no glyphs for
       the backspace / space symbols (they used to show as empty squares). */
    var KB_SERVICE = {
        LANG_RU: { icon: 'globe', label: 'RU', cls: 'is-lang' },
        LANG_EN: { icon: '', label: 'EN', cls: 'is-lang is-lang-en' },
        CLEAR: { icon: 'trash', label: 'Очистить', cls: 'is-clear' },
        SPACE: { icon: 'space', label: 'Пробел', cls: 'is-space' },
        BKSP: { icon: 'backspace', label: '', cls: 'is-bksp' },
        FIND: { icon: 'search', label: 'Найти', cls: 'is-find' }
    };
    function kbKeyNode(keyChar) {
        var spec = KB_SERVICE.hasOwnProperty(keyChar) ? KB_SERVICE[keyChar] : null;
        if (!spec) return el('span', /^[0-9]$/.test(keyChar) ? 'lite-kb-key is-digit' : 'lite-kb-key', keyChar);
        var node = el('span', 'lite-kb-key is-service ' + spec.cls);
        if ((keyChar === KB_RU && state.kbLayout !== 'en') || (keyChar === KB_EN && state.kbLayout === 'en')) addClass(node, 'is-active');
        if (spec.icon) node.appendChild(iconNode(spec.icon, spec.label ? 20 : 24));
        if (spec.label) node.appendChild(el('span', spec.icon ? 'lite-kb-label' : 'lite-kb-label is-bare', spec.label));
        return node;
    }

    /* Up / Down on the keyboard land on the key straight above / below (rows have different widths) */
    function kbNearestCol(fromRow, fromCol, toRow) {
        var fallback = Math.min(fromCol, KB_ROWS[toRow].length - 1);
        var rows = $('lite-keyboard') ? $('lite-keyboard').querySelectorAll('.lite-kb-row') : [];
        if (!rows[fromRow] || !rows[toRow]) return fallback;
        var from = rows[fromRow].querySelectorAll('.lite-kb-key')[fromCol];
        var keys = rows[toRow].querySelectorAll('.lite-kb-key');
        if (!from || !keys.length || !from.offsetWidth) return fallback;
        var x = from.offsetLeft + from.offsetWidth / 2;
        var best = fallback;
        var bestGap = -1;
        for (var k = 0; k < keys.length; k++) {
            var gap = Math.abs(keys[k].offsetLeft + keys[k].offsetWidth / 2 - x);
            if (bestGap < 0 || gap < bestGap) { bestGap = gap; best = k; }
        }
        return best;
    }

    function renderKeyboard() {
        var kb = $('lite-keyboard');
        kb.innerHTML = '';
        for (var r = 0; r < KB_ROWS.length; r++) {
            var rowEl = el('div', 'lite-kb-row');
            for (var c = 0; c < KB_ROWS[r].length; c++) {
                var keyChar = KB_ROWS[r][c];
                var keyEl = kbKeyNode(keyChar);
                rowEl.appendChild(keyEl);
            }
            kb.appendChild(rowEl);
        }
    }

    function applyKeyboardFocus() {
        var rows = $('lite-keyboard').querySelectorAll('.lite-kb-row');
        for (var r = 0; r < rows.length; r++) {
            var keys = rows[r].querySelectorAll('.lite-kb-key');
            for (var c = 0; c < keys.length; c++) {
                if (r === state.kbRow && c === state.kbCol) addClass(keys[c], 'is-focused');
                else removeClass(keys[c], 'is-focused');
            }
        }
    }

    function onSearchKeySelect() {
        var char = KB_ROWS[state.kbRow][state.kbCol];
        if (char === KB_FIND) { searchNow(); return; }
        state.searchJump = false;
        if (char === KB_BKSP) {
            if (state.searchQuery.length > 0) state.searchQuery = state.searchQuery.slice(0, -1);
        } else if (char === KB_SPACE) {
            state.searchQuery += ' ';
        } else if (char === KB_CLEAR) {
            state.searchQuery = '';
        } else if (char === KB_RU || char === KB_EN) {
            state.kbLayout = char === KB_EN ? 'en' : 'ru';
            KB_ROWS = buildKeyboard(state.kbLayout);
            renderKeyboard();
            state.kbCol = Math.min(state.kbCol, KB_ROWS[state.kbRow].length - 1);
            applyKeyboardFocus();
            return;
        } else {
            state.searchQuery += char;
        }
        updateSearchInput();
        performSearch();
    }

    /* «Найти»: no debounce wait, then the focus goes straight to the results (when there are any) */
    function searchNow() {
        var q = state.searchQuery.replace(/^\s+|\s+$/g, '');
        if (!q) return;
        if (state.searchDone === q && state.searchCards && state.searchCards.length) {
            focusFirstResult();
            return;
        }
        state.searchJump = true;
        performSearch(true);
    }

    function focusFirstResult() {
        state.searchJump = false;
        state.searchFocus = 'results';
        state.resIndex = 0;
        applySearchResultFocus();
    }

    var searchTimer = null;
    var searchGen = 0;

    /* torrent portal: movies and series searched in parallel, interleaved; the server says how it read the query */
    function searchTorrents(q) {
        return settleAll([api.torrentsSearch('movie', q), api.torrentsSearch('tv', q)]).then(function (results) {
            if (!results[0].ok && !results[1].ok) throw new Error('search');
            var movies = results[0].ok && results[0].value && results[0].value.items ? results[0].value.items : [];
            var series = results[1].ok && results[1].value && results[1].value.items ? results[1].value.items : [];
            var said = (results[0].ok && results[0].value && results[0].value.interpreted_as) || (results[1].ok && results[1].value && results[1].value.interpreted_as) || '';
            return { items: interleaveLists([movies, series]), interpreted_as: said };
        });
    }

    function renderSearchHead(q, count) {
        var head = $('lite-search-head');
        if (!head) return;
        head.innerHTML = '';
        if (!count) { addClass(head, 'is-hidden'); return; }
        removeClass(head, 'is-hidden');
        var title = el('span', 'lite-search-head-title', 'Результаты поиска: ');
        title.appendChild(el('span', 'lite-search-head-query', '«' + clip(q, 40) + '»'));
        head.appendChild(title);
        head.appendChild(el('span', 'lite-search-head-count', 'Найдено: ' + count));
    }

    function performSearch(now) {
        clearTimeout(searchTimer);
        var q = state.searchQuery.replace(/^\s+|\s+$/g, '');
        var gen = ++searchGen;  /* an answer of an older query is dropped */
        setText($('lite-search-note'), '');
        state.searchDone = '';
        if (!q) {
            $('lite-search-results').innerHTML = '';
            renderSearchHead('', 0);
            state.searchCards = [];
            state.searchNodes = [];
            state.searchJump = false;
            return;
        }
        searchTimer = setTimeout(function () {
            var torrents = portal.mode === 'torrents';
            (torrents ? searchTorrents(q) : api.search(q)).then(function (res) {
                if (gen !== searchGen) return; /* a newer query is pending */
                var list = res && res.items ? res.items : [];
                var cards = torrents
                    ? mapList(list, torrentCard)
                    : mapList(list, function (x) { return x && x.type === 'series' ? seriesCard(x) : movieCard(x); });
                if (torrents && res && res.interpreted_as) setText($('lite-search-note'), 'Ищем «' + clip(res.interpreted_as, 40) + '»');
                var container = $('lite-search-results');
                container.innerHTML = '';
                state.searchCards = cards;
                syncLibraryFlags(cards);
                state.searchNodes = [];
                state.resIndex = 0;
                state.searchDone = q;
                if (state.view === 'search') {
                    if (state.searchFocus === 'results') { state.searchFocus = 'kb'; applyKeyboardFocus(); }
                    setTransform($('lite-scroll'), 0, 0);
                    state.searchScrollY = 0;
                }
                renderSearchHead(q, cards.length);
                if (!cards.length) {
                    state.searchJump = false;
                    container.appendChild(el('p', 'lite-status', 'По запросу «' + q + '» ничего не найдено.'));
                    return;
                }
                /* 0.4.14: the header lives outside the grid; the 6th card of every row is marked
                   explicitly, so the row width stays 6 x 167 + 5 x 22 = 1112px whatever follows */
                for (var i = 0; i < cards.length; i++) {
                    var cardNode = el('div', i % SEARCH_COLS === SEARCH_COLS - 1 ? 'lite-card is-row-end' : 'lite-card');
                    cardNode.appendChild(posterNode(cards[i]));
                    cardNode.appendChild(el('div', 'lite-card-title', cards[i].title));
                    container.appendChild(cardNode);
                    state.searchNodes.push(cardNode);
                }
                if (cards.length > SEARCH_COLS) {
                    /* the compact «more» plate right under the first row, in the gap before the second one */
                    var more = el('div', 'lite-search-more');
                    more.appendChild(iconNode('chevron-down', 18));
                    more.appendChild(el('span', 'lite-search-more-label', 'Показать ещё результаты (' + (cards.length - SEARCH_COLS) + ')'));
                    container.appendChild(more);
                }
                if (state.searchJump && state.mode === 'search' && state.view === 'search') focusFirstResult();
                state.searchJump = false;
                scheduleLazy();
            })['catch'](function () {
                if (gen !== searchGen) return;
                state.searchJump = false;
                renderSearchHead('', 0);
                var failed = $('lite-search-results');
                failed.innerHTML = '';
                failed.appendChild(el('p', 'lite-status', 'Не удалось выполнить поиск. Попробуйте ещё раз.'));
            });
        }, now ? 0 : SEARCH_DEBOUNCE);
    }

    function applySearchResultFocus() {
        var nodes = state.searchNodes || [];
        for (var i = 0; i < nodes.length; i++) {
            if (state.searchFocus === 'results' && i === state.resIndex) addClass(nodes[i], 'is-focused');
            else removeClass(nodes[i], 'is-focused');
        }
        if (state.searchFocus === 'results') {
            var kbKeys = $('lite-keyboard').querySelectorAll('.lite-kb-key');
            for (var k = 0; k < kbKeys.length; k++) removeClass(kbKeys[k], 'is-focused');
        }
        scrollSearchView();
        scheduleLazy();
    }

    function pageTop(node) {
        var y = 0;
        while (node) { y += node.offsetTop || 0; node = node.offsetParent; }
        return y;
    }

    /* 0.4.14: the whole search view moves (like the shelves), so every lower row of results
       can be reached. Row 1 stays under the keyboard; from row 2 on two full rows are on screen:
       the focused one and the one above it (38 + 282 + 52 + 282 = 654 <= 660px; the 38px lead
       is the 30px results header + its 6px margin + 2px of air, so on row 2 the header stands
       whole right under the opaque topbar and no clipped strip of it ever shows there).
       Up / Back on row 1 bring the keyboard back. Only a translate of #lite-scroll: no scrollTop. */
    var SEARCH_ROW_LEAD = 38;
    function scrollSearchView() {
        var scroller = $('lite-scroll');
        if (!scroller) return;
        var y = 0;
        var nodes = state.searchNodes || [];
        var row = Math.floor(state.resIndex / SEARCH_COLS);
        if (state.searchFocus === 'results' && row >= 1 && nodes[(row - 1) * SEARCH_COLS]) {
            y = Math.max(0, pageTop(nodes[(row - 1) * SEARCH_COLS]) - pageTop(scroller) - SEARCH_ROW_LEAD);
        }
        state.searchScrollY = y;
        setTransform(scroller, 0, -y);
        var more = $('lite-search-results') ? $('lite-search-results').querySelector('.lite-search-more') : null;
        if (more) {
            if (y > 0) addClass(more, 'is-hidden');
            else removeClass(more, 'is-hidden');
        }
    }

    function onSearchResultsKey(action) {
        var n = (state.searchCards || []).length;
        var i = state.resIndex;
        if (action === 'flag') { if (state.searchCards[i]) toggleCardFlag(state.searchCards[i]); return true; }
        if (action === 'left') {
            if (i % SEARCH_COLS > 0) state.resIndex = i - 1;
            else { state.mode = 'menu'; renderMenu(); return true; }
        } else if (action === 'right') {
            if (i < n - 1) state.resIndex = i + 1; /* last column wraps to the next row */
        } else if (action === 'up') {
            if (i >= SEARCH_COLS) state.resIndex = i - SEARCH_COLS;
            else { state.searchFocus = 'kb'; applySearchResultFocus(); applyKeyboardFocus(); return true; }
        } else if (action === 'down') {
            if (i + SEARCH_COLS < n) state.resIndex = i + SEARCH_COLS;
            else if (Math.floor(i / SEARCH_COLS) < Math.floor((n - 1) / SEARCH_COLS)) state.resIndex = n - 1;
        } else if (action === 'select') {
            if (state.searchCards[i]) openDetailsModal(state.searchCards[i]);
            return true;
        } else if (action === 'back') {
            state.searchFocus = 'kb';
            applySearchResultFocus();
            applyKeyboardFocus();
            return true;
        } else {
            return false;
        }
        applySearchResultFocus();
        return true;
    }

    /* ── Movie details screen (poster, backdrop, watch card) ── */
    var LANGS = [
        { code: 'ru', api: 'ru', label: 'RU', name: 'русский' },
        { code: 'ua', api: 'uk', label: 'UA', name: 'украинский' },
        { code: 'en', api: 'en', label: 'EN', name: 'английский' }
    ];
    var det = {
        episodes: [], epStart: -1, ssStart: -1, fileSize: 0,
        card: null, token: 0, tmdb: null, tmdbKind: null, info: null, view: null, sources: [],
        selected: null, quality: null, lang: null, saved: false, busy: false,
        /* 0.4.0: preparation polling on «Смотреть», the audio track / voice picked in the «Аудио» popup */
        prep: { active: false, timer: null, token: -1, autoplay: false, prepared: {} }, audioTrack: null, voice: '',
        rows: [], row: 1, col: 0,
        /* v15: frame of the catalogue file the TV would play ('1924x1082') and, on Orsay when it is above
           1920x1080, a ready <= 1080p torrent of the same title ({ tmdb, source }) offered before the ads. */
        sourceRes: '', hdAlt: null,
        /* 0.4.2: tracks of the Telegram file and the vertical shift of the sheet.
           0.4.13: signature of section 2 (description + facts), the computed top of the info column and the
           control row the viewer left for section 2 (restored by ↑ / Back) */
        catalogAudio: null, scrollY: 0, moreSig: '', infoTop: -1, moreFrom: null
    };

    function genreNamesOf(list) {
        var out = [];
        for (var i = 0; list && i < list.length; i++) {
            var name = typeof list[i] === 'string' ? list[i] : (list[i] && list[i].name);
            if (name) out.push(name);
        }
        return out;
    }

    function formatRuntime(minutes) {
        if (!minutes || minutes < 1) return '';
        var h = Math.floor(minutes / 60);
        var m = minutes % 60;
        return (h < 10 ? '0' + h : String(h)) + ':' + (m < 10 ? '0' + m : String(m));
    }

    function formatSize(bytes) {
        if (!bytes || bytes < 1) return '';
        var gb = bytes / 1073741824;
        if (gb >= 1) return (Math.round(gb * 10) / 10) + ' ГБ';
        return Math.round(bytes / 1048576) + ' МБ';
    }

    function qualityLabel(source) {
        var parts = [];
        if (source.quality) parts.push(source.quality);
        if (source.source_type) parts.push(source.source_type);
        return parts.length ? parts.join(' ') : 'Источник';
    }

    function resolutionOf(label) {
        var m = String(label || '').match(/(\d{3,4})p/i);
        if (m) return parseInt(m[1], 10);
        if (/4k|uhd/i.test(label)) return 2160;
        return 0;
    }

    function langCodeOf(source) {
        var langs = source && source.languages ? source.languages : [];
        for (var i = 0; i < LANGS.length; i++) {
            for (var j = 0; j < langs.length; j++) if (langs[j] === LANGS[i].api) return LANGS[i].code;
        }
        return null;
    }

    function hasLang(source, code) {
        for (var i = 0; i < LANGS.length; i++) {
            if (LANGS[i].code !== code) continue;
            var langs = source.languages || [];
            for (var j = 0; j < langs.length; j++) if (langs[j] === LANGS[i].api) return true;
        }
        return false;
    }

    /* ── 0.4.0 unified details card: torrent quality grid / languages (+UND) / seeds / preparation / audio ── */
    var QUALITY_GRID = ['2160p', '1080p', '720p', '480p'];
    var QUALITY_OTHER = 'Другое';
    var LANG_UND = { code: 'und', api: 'und', label: 'UND', name: 'язык не указан' };
    var PREP_POLL_MS = 2500;
    var PREP_STAGE_LABELS = { idle: '', queued: 'В очереди...', searching: 'Поиск источников...', checking: 'Проверка потока...', ready: 'Готово', not_found: 'Надёжный источник не найден', failed: 'Подготовка временно не удалась', locked: '' };
    var PREP_STATUS_STAGE = { not_queued: 'idle', queued: 'queued', retrying: 'queued', searching: 'searching', loading: 'checking', partial: 'ready', playable: 'ready', unavailable: 'not_found' };
    var PREP_PROGRESS = { not_queued: 0, unavailable: 0, queued: 10, retrying: 10, searching: 35, loading: 75, partial: 100, playable: 100 };
    var PREP_HINT = 'Готовим раздачу — кнопка станет активной автоматически';

    function qualityBucket(source) {
        var res = resolutionOf(qualityLabel(source));
        if (res >= 1500) return '2160p';
        if (res >= 900) return '1080p';
        if (res >= 600) return '720p';
        if (res > 0) return '480p';
        return QUALITY_OTHER;
    }

    function matchLang(source, code) {
        if (!code) return true;
        if (code === 'und') return !langCodeOf(source);
        return hasLang(source, code);
    }

    function langOf(source) { return source ? (langCodeOf(source) || 'und') : null; }

    function anySourceWithQuality(bucket) {
        for (var i = 0; i < det.sources.length; i++) if (qualityBucket(det.sources[i]) === bucket) return true;
        return false;
    }

    /* «сид» / «сида» / «сидов» */
    function seedsText(n) {
        n = Math.max(0, Math.floor(Number(n) || 0));
        var mod10 = n % 10;
        var mod100 = n % 100;
        var word = 'сидов';
        if (mod10 === 1 && mod100 !== 11) word = 'сид';
        else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) word = 'сида';
        return n + ' ' + word;
    }

    function seedsLow(source) {
        return !source || (Number(source.seeders) || 0) < 5 || source.health === 'degraded';
    }

    function prepStageOf(status) {
        if (!status) return 'idle';
        return status.stage || PREP_STATUS_STAGE[status.status] || 'idle';
    }

    function prepPercent(status, sel) {
        if (sel && sel.state === 'loading' && typeof sel.progress === 'number') {
            return Math.max(0, Math.min(100, Math.round(sel.progress * (sel.progress > 1 ? 1 : 100))));
        }
        if (!status) return 0;
        if (typeof status.progress === 'number') return Math.max(0, Math.min(100, Math.round(status.progress)));
        return PREP_PROGRESS[status.status] || 0;
    }

    /* No release yet, or one the server reports as not ready (candidate / queued / loading / failed). A release
       without a state (legacy payloads) keeps the 0.3.x path: straight to the ticket. */
    function torrentNeedsPreparation(sel) {
        if (!sel) return true;
        return sel.state === 'candidate' || sel.state === 'queued' || sel.state === 'loading' || sel.state === 'failed';
    }

    function selectedIsReady(sel) {
        return !!(sel && (sel.state === 'ready' || typeof sel.start_ms === 'number'));
    }

    /* 0.4.1: the server is already preparing / rebuilding this title (queued, searching, checking, loading, rebuilding,
       discovering) — also when somebody else started it. */
    function viewIsBusy(view) {
        if (!view) return false;
        if (view.rebuilding || view.discovering) return true;
        var stage = prepStageOf(view.status);
        if (stage === 'queued' || stage === 'searching' || stage === 'checking') return true;
        var list = view.sources || [];
        for (var i = 0; i < list.length; i++) if (list[i] && (list[i].state === 'queued' || list[i].state === 'loading')) return true;
        return false;
    }

    /* 0.4.1: opening a title (or picking another quality / voice / episode) that is already queued / loading /
       rebuilding on the server starts the live bar and the 2.5 s poll by itself. It never starts the player. */
    function resumeActivePrep() {
        if (!det.card || !isTorrentCard(det.card)) return;
        var sel = det.selected;
        var selBusy = !!(sel && (sel.state === 'queued' || sel.state === 'loading'));
        if (det.prep && det.prep.active) return;
        if (!selBusy && !viewIsBusy(det.view)) return;
        det.prep = { active: true, timer: null, token: det.token, autoplay: false, rebuild: !!(det.view && det.view.rebuilding), prepared: {}, sourceId: sel && sel.source_id ? sel.source_id : null };
        renderWatchCard();
        schedulePrepPoll();
    }

    /* The bar under the poster (TorrentProgress.vue): stage label + percent over a green→amber bar. */
    function renderPrepBar() {
        var box = $('lite-details-prep');
        if (!box) return;
        var card = det.card;
        var sel = det.selected;
        var status = det.view && det.view.status ? det.view.status : null;
        var stage = prepStageOf(status);
        /* 0.4.3: a rebuild runs for the whole title: its bar shows even while the current (ready) release is selected */
        var rebuilding = !!(det.view && det.view.rebuilding) || !!(det.prep && det.prep.active && det.prep.rebuild);
        var active = !!(det.prep && det.prep.active) || (sel && (sel.state === 'queued' || sel.state === 'loading')) ||
            !!(det.view && (det.view.discovering || det.view.rebuilding)) || stage === 'queued' || stage === 'searching' || stage === 'checking';
        if (!card || !isTorrentCard(card) || (selectedIsReady(sel) && !rebuilding) || !active) {
            hide(box);
            return;
        }
        var pct = prepPercent(status, rebuilding ? null : sel);
        if (rebuilding && (stage === 'ready' || stage === 'idle')) pct = PREP_PROGRESS.queued || 5;
        if (det.prep && det.prep.active && pct < 5) pct = 5;
        var label = (status && status.label) || PREP_STAGE_LABELS[stage] || (sel && sel.state === 'loading' ? PREP_STAGE_LABELS.checking : PREP_STAGE_LABELS.queued);
        if (det.view && (det.view.discovering || det.view.rebuilding) && !(status && status.label)) label = PREP_STAGE_LABELS.searching;
        setText($('lite-details-prep-label'), label);
        setText($('lite-details-prep-pct'), pct + '%');
        $('lite-details-prep-fill').style.width = pct + '%';
        show(box);
    }

    /* ── Automatic preparation on «Смотреть» (useTorrentWatch): library → discover → prepare + poll 2500 ms ── */
    function stopPrepPoll() {
        if (det.prep && det.prep.timer) clearTimeout(det.prep.timer);
        det.prep = { active: false, timer: null, token: -1, autoplay: false, rebuild: false, prepared: {} };
    }

    /* 0.4.2: a running (non-rebuild) preparation belongs to ONE release. Picking another quality / voice stops it, so the
       finished 2160p can never start the player in place of the chosen 1080p. */
    function abandonForeignPrep(next) {
        var p = det.prep;
        /* also the early discover phase (no release picked yet, sourceId null) is dropped by a new choice */
        if (!p || !p.active || p.rebuild) return false;
        if (next && p.sourceId && next.source_id === p.sourceId) return false;
        stopPrepPoll();
        return true;
    }

    function schedulePrepPoll() {
        var token = det.token;
        if (det.prep.timer) clearTimeout(det.prep.timer);
        det.prep.timer = setTimeout(function () {
            det.prep.timer = null;
            if (token !== det.token || !state.detailsOpen || !det.prep.active) return;
            api.torrentSources(det.card.play.kind, det.card.play.id).then(function (view) {
                if (token !== det.token || !det.prep.active) return;
                applySources(view, true);
                afterPrepTick(token);
            })['catch'](function () {
                if (token === det.token && det.prep.active) schedulePrepPoll();
            });
        }, PREP_POLL_MS);
    }

    function afterPrepTick(token) {
        if (token !== det.token) return;
        var sel = det.selected;
        if (!det.prep.rebuild && det.prep.sourceId && sel && sel.source_id !== det.prep.sourceId) {
            stopPrepPoll();
            renderWatchCard();
            return;
        }
        if (selectedIsReady(sel) && !(det.prep.rebuild && det.view && det.view.rebuilding)) {
            var autoplay = det.prep.autoplay;
            var wasRebuild = !!det.prep.rebuild;
            stopPrepPoll();
            renderWatchCard();
            if (wasRebuild && sel) toast('Подобран новый источник: ' + qualityLabel(sel));
            if (autoplay && state.detailsOpen && state.mode === 'details') {
                toast('Раздача готова — запускаем');
                playSelected();
            }
            return;
        }
        var stage = prepStageOf(det.view && det.view.status);
        if (!det.sources.length && !(det.view && (det.view.discovering || det.view.rebuilding)) && (stage === 'not_found' || stage === 'failed')) {
            stopPrepPoll();
            renderWatchCard();
            toast(PREP_STAGE_LABELS[stage]);
            return;
        }
        if (sel && (sel.state === 'candidate' || sel.state === 'failed') && !det.prep.prepared[sel.source_id]) {
            det.prep.prepared[sel.source_id] = true;
            api.torrentPrepare(sel.source_id)['catch'](function () {});
        }
        schedulePrepPoll();
    }

    function startTorrentPreparation() {
        var card = det.card;
        var token = det.token;
        var view = det.view;
        if (view && view.allowed === false) { openProModal(); return; }
        stopPrepPoll();
        var sel = det.selected;
        det.prep = { active: true, timer: null, token: token, autoplay: true, prepared: {}, sourceId: sel && sel.source_id ? sel.source_id : null };
        renderWatchCard();
        var kind = card.play.kind;
        var id = card.play.id;
        var chain;
        if (sel && (sel.state === 'queued' || sel.state === 'loading')) {
            chain = null;
        } else if (sel && sel.source_id) {
            det.prep.prepared[sel.source_id] = true;
            chain = api.torrentPrepare(sel.source_id);
        } else {
            /* nothing to prepare yet: the title joins Кинотека (as on the site) and the trackers are searched */
            var ref = libraryRefOf(kind, id);
            var lib = view && view.in_library === false && readToken() && ref ? api.favoriteAdd(ref.kind, ref.id).then(function () {
                setLibrarySaved(ref.kind + ':' + ref.id, true);
                if (det.tmdb && det.tmdbKind + ':' + det.tmdb === ref.kind + ':' + ref.id) det.saved = true;
            })['catch'](function () {}) : null;
            chain = lib ? lib.then(function () { return api.torrentDiscover(kind, id); }) : api.torrentDiscover(kind, id);
        }
        var next = function () {
            if (token !== det.token || !det.prep.active) return;
            schedulePrepPoll();
        };
        if (chain) chain.then(next)['catch'](function (error) {
            if (token !== det.token) return;
            if (error && error.status === 403) { stopPrepPoll(); renderWatchCard(); openProModal(); return; }
            next();
        });
        else next();
    }

    /* ── «Аудио»: the central popup (voiceOptions / pickVoice of useTorrentWatch) ── */
    var audioModal = { open: false, options: [], nodes: [], index: 0 };

    function trackLangCode(track) {
        var raw = String((track && (track.language || track.lang)) || '').toLowerCase();
        if (raw === 'rus' || raw === 'ru') return 'ru';
        if (raw === 'ukr' || raw === 'uk' || raw === 'ua') return 'ua';
        if (raw === 'eng' || raw === 'en') return 'en';
        return '';
    }

    function cleanTrackTitle(title, lang, index) {
        var raw = String(title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
        var code = String(lang || '').toLowerCase();
        var hadOrg = /(?:^|[\s([,/|-])(org\.?|orig\.?|original)(?:$|[\s)\],/|-])/i.test(raw);
        var cleaned = raw.replace(/\(\s*core\s*:[^)]*\)|\[\s*core\s*:[^\]]*\]/gi, ' ');
        cleaned = cleaned.replace(/\s*~\s*[A-Za-z0-9._-]{2,}$/, '');
        cleaned = cleaned.replace(/(^|[\s([,/|+·:-])(?:dolby\s+atmos|dts-?hd\s*(?:ma|hr)?|dts\s*:\s*x|true\s*hd|e-?ac-?3|ac-?3|dd\+?p?|dd\+?|dts|aac(?:\s*lc)?|opus|flac|vorbis|lpcm|pcm|mp[23]|\d+(?:\.\d+)?\s*(?:k|kb|kbps|mbps|hz|khz)|(?:\d+(?:\.\d+)?\s*)?ch|\d+(?:\.\d+)?\s*кан\.?|\d+-?bit|[1257]\.[01]|2\.0|\d{2,}\s*k|atms|amzn|nf|dsnp|atvp|hmax)(?=$|[\s)\],/+·|:-])/gi, '$1 ');
        if (cleaned !== raw) {
            cleaned = cleaned.replace(/(^|[\s([,/|-])(?:org\.?|orig\.?|original)(?=$|[\s)\],/|-])/gi, '$1 ');
        }
        for (var pass = 0; pass < 3; pass++) {
            cleaned = cleaned.replace(/\(\s*[,/+|·\s-]*\s*\)|\[\s*[,/+|·\s-]*\s*\]/g, ' ');
        }
        cleaned = cleaned.replace(/\s*[/|·]+\s*/g, ' / ');
        cleaned = cleaned.replace(/^(?:\s*[/|·,+:@-]+\s*)+|(?:\s*[/|·,+:@-]+\s*)+$/g, '');
        cleaned = cleaned.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
        if (!cleaned || /^(?:amzn|nf|dsnp|atvp|hmax|rus|ru|eng|en|ukr|uk|ua)$/i.test(cleaned)) {
            if (hadOrg && (!code || code === 'und')) return 'Оригинал';
            if (code === 'ru') return 'Русская озвучка';
            if (code === 'uk') return 'Украинская озвучка';
            if (code === 'en') return 'Английская дорожка';
            if (hadOrg) return 'Оригинал';
            return typeof index === 'number' && index > 0 ? ('Аудио ' + index) : 'Аудио';
        }
        return cleaned;
    }

    function audioOptions() {
        var out = [];
        var sel = det.selected;
        var tracks = sel && sel.audio_tracks ? sel.audio_tracks : [];
        for (var t = 0; t < tracks.length; t++) {
            var tr = tracks[t] || {};
            var langCode = trackLangCode(tr);
            var langName = langCode === 'ru' ? 'Русский' : (langCode === 'uk' ? 'Украинский' : (langCode === 'en' ? 'Английский' : ''));
            var index = typeof tr.index === 'number' ? tr.index : t;
            out.push({ kind: 'track', source: sel, track: index, lang: langCode, title: cleanTrackTitle(tr.title, langCode, t + 1), meta: langName,
                active: det.audioTrack === index || (det.audioTrack === null && t === 0) });
        }
        for (var i = 0; i < det.sources.length; i++) {
            var s = det.sources[i];
            if (det.quality && qualityBucket(s) !== det.quality) continue;
            if (s === sel && tracks.length) continue;
            var m = [];
            var code = langOf(s);
            m.push(code === 'und' ? 'UND' : code.toUpperCase());
            m.push(seedsText(s.seeders));
            var size = formatSize(s.size_bytes);
            if (size) m.push(size);
            out.push({ kind: 'voice', source: s, track: null, lang: code, title: voiceNameOf(s) + ' — ' + qualityLabel(s), meta: m.join(' · '), active: s === sel });
        }
        /* 0.4.2: the chosen release itself is always offered, even before its tracks / the release list are known */
        if (sel && !tracks.length) {
            var present = false;
            for (var p = 0; p < out.length; p++) if (out[p].source === sel) present = true;
            if (!present) out.push({ kind: 'voice', source: sel, track: null, lang: langOf(sel), title: voiceNameOf(sel) + ' — ' + qualityLabel(sel), meta: seedsText(sel.seeders), active: true });
        }
        return out;
    }

    /* 0.4.2: «Аудио» of a Telegram-catalogue card: the real tracks of the file (GET /movies/{id}/audio) or the one honest default */
    function catalogAudioOptions() {
        var out = [];
        var tracks = det.catalogAudio || [];
        for (var t = 0; t < tracks.length; t++) {
            var tr = tracks[t] || {};
            var langCode = trackLangCode(tr);
            var langName = langCode === 'ru' ? 'Русский' : (langCode === 'uk' ? 'Украинский' : (langCode === 'en' ? 'Английский' : ''));
            var index = typeof tr.track_index === 'number' ? tr.track_index : t;
            out.push({ kind: 'catalog', source: null, track: index, lang: langCode, title: cleanTrackTitle(tr.title, langCode, t + 1), meta: langName,
                active: det.audioTrack === index || (det.audioTrack === null && (tr.is_default || (t === 0 && !hasDefaultTrack(tracks)))) });
        }
        if (!out.length) out.push({ kind: 'catalog', source: null, track: null, lang: '', title: 'Встроенная звуковая дорожка', meta: 'Дорожки можно переключить во время просмотра', active: true });
        return out;
    }

    function hasDefaultTrack(tracks) {
        for (var i = 0; i < tracks.length; i++) if (tracks[i] && tracks[i].is_default) return true;
        return false;
    }

    function openAudioModal() {
        if (!det.card) return;
        var options = isTorrentCard(det.card) ? audioOptions() : catalogAudioOptions();
        if (!options.length) { toast('Звуковые дорожки этого релиза пока неизвестны'); return; }
        audioModal.open = true;
        audioModal.options = options;
        audioModal.nodes = [];
        audioModal.index = 0;
        var list = $('lite-audio-list');
        list.innerHTML = '';
        for (var i = 0; i < options.length; i++) {
            /* 0.4.14: two lines (title, then meta) instead of a floated meta over the title */
            var node = el('div', 'lite-audio-item' + (options[i].active ? ' is-active' : ''));
            var head = el('div', 'lite-audio-name');
            if (options[i].active) head.appendChild(iconNode('check', 18));
            head.appendChild(document.createTextNode(clip(cleanTvTitle(options[i].title) || String(options[i].title || ''), 60)));
            node.appendChild(head);
            if (options[i].meta) node.appendChild(el('div', 'lite-audio-meta', options[i].meta));
            list.appendChild(node);
            audioModal.nodes.push(node);
            if (options[i].active) audioModal.index = i;
        }
        setText($('lite-audio-sub'), (det.quality ? 'Качество ' + det.quality + ' · ' : '') + options.length + ' вариант(ов)');
        show($('lite-audio-modal'));
        applyAudioFocus();
    }

    function applyAudioFocus() {
        for (var i = 0; i < audioModal.nodes.length; i++) {
            if (i === audioModal.index) addClass(audioModal.nodes[i], 'is-focused'); else removeClass(audioModal.nodes[i], 'is-focused');
        }
        var list = $('lite-audio-list');
        var node = audioModal.nodes[audioModal.index];
        if (!list || !node) return;
        /* scroll by the real item geometry: the focused item is always fully inside the list */
        var top = node.offsetTop;
        var bottom = top + (node.offsetHeight || 60);
        var view = list.clientHeight || 340;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + view) list.scrollTop = bottom - view;
    }

    function closeAudioModal(silent) {
        if (!audioModal.open) return;
        audioModal.open = false;
        hide($('lite-audio-modal'));
        if (!silent) applyDetailsFocus();
    }

    function chooseAudioOption() {
        var option = audioModal.options[audioModal.index];
        if (!option) return;
        if (option.kind === 'catalog') {
            det.audioTrack = option.track;
            det.lang = option.lang || null;
            det.voice = option.track === null ? '' : option.title;
            closeAudioModal(true);
            renderWatchCard('audio');
            toast('Аудио: ' + clip(option.title, 60));
            return;
        }
        det.selected = option.source;
        det.quality = qualityBucket(option.source);
        det.lang = option.lang || langOf(option.source);
        det.audioTrack = option.kind === 'track' ? option.track : null;
        det.voice = option.kind === 'voice' ? voiceNameOf(option.source) : option.title;
        closeAudioModal(true);
        abandonForeignPrep(det.selected);
        renderWatchCard('audio');
        resumeActivePrep();
        toast('Аудио: ' + clip(option.title, 60));
    }

    function onAudioModalKey(action) {
        if (action === 'up') { if (audioModal.index > 0) audioModal.index -= 1; applyAudioFocus(); return true; }
        if (action === 'down') { if (audioModal.index < audioModal.nodes.length - 1) audioModal.index += 1; applyAudioFocus(); return true; }
        if (action === 'select') { chooseAudioOption(); return true; }
        if (action === 'back' || action === 'left' || action === 'right') { closeAudioModal(); return true; }
        return true;
    }

    function isTorrentCard(card) { return !!(card && card.play && card.play.src === 'torrent'); }

    /* ── v15: catalogue files above 1920x1080 on Orsay ──
       The Orsay decoder refuses anything above Full HD, even an encoder-padded 1924x1082, with
       RENDER_ERROR 6:4 — and only after the intro and the pre-roll. The details learn the frame of the TV
       pick (/movies/{id}?tv=1) and, when it is still too big, look for a READY <= 1080p torrent of the
       same title (listed only to users allowed to play torrents): «Открыть 1080p (торрент)» is offered
       and focused in the details, and again on the 6:4 error screen. */
    function frameOf(width, height) {
        var w = Number(width) || 0;
        var h = Number(height) || 0;
        return w && h ? w + 'x' + h : '';
    }

    function frameText(res) { return String(res || '').replace(/\s*[x|]\s*/, '×'); }

    function pickHdAlternative(view) {
        var list = view && view.allowed !== false && view.sources ? view.sources : [];
        var best = null;
        var bestRes = 0;
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (!item || !item.source_id || item.state !== 'ready' || item.health === 'dead') continue;
            var res = resolutionOf(qualityLabel(item));
            /* the best frame <= 1080p; equal frames keep the backend's order (language, health) */
            if (!res || res > 1080 || res <= bestRes) continue;
            best = item;
            bestRes = res;
        }
        return best;
    }

    function lookupHdAlternative(tmdb, done) {
        if (!IS_ORSAY || !tmdb) return;
        api.torrentSources('movie', tmdb).then(function (view) {
            var source = pickHdAlternative(view);
            if (source) done({ tmdb: Number(tmdb), source: source });
        })['catch'](function () {});
    }

    function hdAlternativeCard(card, alt) {
        var copy = {};
        for (var key in card) if (Object.prototype.hasOwnProperty.call(card, key)) copy[key] = card[key];
        copy.play = { src: 'torrent', kind: 'movie', id: String(alt.tmdb), sourceId: alt.source.source_id };
        copy.release = alt.source;
        copy.tmdbId = alt.tmdb;
        copy.quality = qualityLabel(alt.source);
        copy.sourceRes = '';
        copy.hdAlt = null;
        return copy;
    }

    function qualityOptions() {
        /* 0.4.0: the fixed grid 2160p / 1080p / 720p / 480p (missing ones are struck through) */
        var out = QUALITY_GRID.slice(0);
        if (anySourceWithQuality(QUALITY_OTHER)) out.push(QUALITY_OTHER);
        return out;
    }

    function anySourceWithLang(code) {
        for (var i = 0; i < det.sources.length; i++) if (matchLang(det.sources[i], code)) return true;
        return false;
    }

    /* Best release for the chosen quality (and language when one release has both). */
    function pickSource(quality, lang) {
        var byQuality = null;
        for (var i = 0; i < det.sources.length; i++) {
            var s = det.sources[i];
            if (quality && qualityBucket(s) !== quality) continue;
            if (!byQuality) byQuality = s;
            if (!lang || matchLang(s, lang)) return s;
        }
        return byQuality;
    }

    /* ── 0.4.13: «Продолжить просмотр» (TZ §2.4) ──
       A local list on the TV (localStorage CONTINUE_KEY, the CONTINUE_LIMIT latest titles, newest first) for every
       kind of title: TG films and series, torrent films and series. It is written while a film plays — at most once
       per CONTINUE_TICK_MS, and on pause / seek / end / close — through small non-blocking hooks; the player core is
       not changed. For a signed-in viewer the account history of TG films (GET /api/v1/account/history, read only)
       is merged in memory, the fresher record of a title wins. Nothing secret is stored: titles, picture paths and
       positions only. Picture URLs are kept relative to the bridge base path (see continueHealArt). */
    var CONTINUE_KEY = 'kinosota:tv-continue:v1';
    var CONTINUE_LIMIT = 20;
    var CONTINUE_MIN_POS = 15;        /* seconds: less than that from the very start is noise, not «started» */
    var CONTINUE_DONE = 0.92;         /* a film watched to 92% is finished */
    var CONTINUE_TICK_MS = 10000;
    var CONTINUE_SEEK_MS = 1500;
    var CONTINUE_HISTORY_MS = 60000;
    var continueState = { savedAt: 0, seekTimer: 0, doneCard: null, history: [], historyAt: 0, historyBusy: false, healed: {} };

    function continueKeyOf(card) {
        var play = card && card.play;
        if (!play || !play.src || play.id === undefined || play.id === null || play.id === '') return '';
        return play.src + ':' + (play.kind || '') + ':' + play.id;
    }

    var CONTINUE_BASE = BRIDGE ? String(BRIDGE.basePath) : '';

    function continueUrlOut(url) {
        url = url ? String(url) : '';
        if (CONTINUE_BASE && url.indexOf(CONTINUE_BASE + '/') === 0) return '@' + url.slice(CONTINUE_BASE.length);
        return url;
    }

    function continueUrlIn(url) {
        url = url ? String(url) : '';
        return url.charAt(0) === '@' ? CONTINUE_BASE + url.slice(1) : url;
    }

    /* Pictures reach the TV through the bridge's media registry, whose ids live as long as the bridge runs: a card
       whose stored picture is gone (404 after a restart) asks for its title once and keeps the new picture. */
    function continueHealArt(entry, img) {
        if (continueState.healed[entry.key]) { img.style.display = 'none'; return; }
        continueState.healed[entry.key] = true;
        var series = entry.kind === 'series' || entry.kind === 'tv';
        var load = entry.src === 'catalog'
            ? (series ? api.seriesDetail(entry.id) : api.movieDetail(entry.id))
            : api.torrentDetail(entry.kind, entry.id);
        load.then(function (data) {
            var poster = data && data.poster ? tmdbSize(data.poster, 'w342') : '';
            var backdrop = data && data.backdrop ? tmdbSize(data.backdrop, 'w780') : '';
            if (!(backdrop || poster)) { img.style.display = 'none'; return; }
            img.src = backdrop || poster;
            var list = readContinue();
            var at = continueIndex(list, entry.key);
            if (at < 0) return;
            if (poster) list[at].poster = continueUrlOut(poster);
            if (backdrop) list[at].backdrop = continueUrlOut(backdrop);
            writeContinue(list);
        }, function () { img.style.display = 'none'; });
    }

    function readContinue() {
        var list = null;
        try {
            var raw = window.localStorage ? window.localStorage.getItem(CONTINUE_KEY) : null;
            list = raw ? JSON.parse(raw) : null;
        } catch (e) { list = null; }
        var out = [];
        if (!list || typeof list.length !== 'number') return out;
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].key && list[i].src && list[i].id !== undefined) out.push(list[i]);
        }
        return out;
    }

    function sortContinue(list) {
        list.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
        if (list.length > CONTINUE_LIMIT) list.length = CONTINUE_LIMIT;
        return list;
    }

    function writeContinue(list) {
        sortContinue(list);
        try { if (window.localStorage) window.localStorage.setItem(CONTINUE_KEY, JSON.stringify(list)); } catch (e) { /* quota / private mode */ }
        return list;
    }

    function continueIndex(list, key) {
        for (var i = 0; i < list.length; i++) if (list[i].key === key) return i;
        return -1;
    }

    function sameEpisode(entry, ep) {
        if (!entry || !ep) return false;
        return String(entry.season) === String(ep.season) && String(entry.episode) === String(ep.episode);
    }

    /* What the viewer stopped at, from the local list and the account history (the fresher record wins). */
    function continueEntries() {
        var list = readContinue();
        var hist = continueState.history || [];
        for (var h = 0; h < hist.length; h++) {
            var at = continueIndex(list, hist[h].key);
            if (at < 0) list.push(hist[h]);
            else if ((hist[h].updatedAt || 0) > (list[at].updatedAt || 0)) list[at] = hist[h];
        }
        return sortContinue(list);
    }

    function continueEntryOf(card) {
        var key = continueKeyOf(card);
        if (!key) return null;
        var list = continueEntries();
        var at = continueIndex(list, key);
        return at < 0 ? null : list[at];
    }

    /* Seconds to resume `card` at (0 = from the start). A series resumes only the episode it was stopped at. */
    function continueResumeFor(card, ep) {
        var entry = continueEntryOf(card);
        if (!entry || !(entry.position >= CONTINUE_MIN_POS)) return 0;
        if (entry.season !== null && entry.season !== undefined && ep && !sameEpisode(entry, ep)) return 0;
        return Math.floor(entry.position);
    }

    /* Called by the player hooks. reason: 'tick' (throttled), 'pause', 'seek', 'ended', 'close'. Never throws. */
    function continueNote(reason) {
        try {
            var card = player.card;
            if (!card || player.phase !== 'film' || !card.play) return;
            if (continueState.doneCard === card) return;
            var now = new Date().getTime();
            if (reason === 'tick' && now - continueState.savedAt < CONTINUE_TICK_MS) return;
            var key = continueKeyOf(card);
            if (!key) return;
            continueState.savedAt = now;
            var pos = Math.floor(player.currentTime || 0);
            var dur = Math.floor(player.duration || 0);
            var pick = card.play.pick || null;
            var list = readContinue();
            var at = continueIndex(list, key);
            var old = at >= 0 ? list[at] : null;
            var finished = reason === 'ended' || (dur > 0 && pos >= dur * CONTINUE_DONE);
            var entry = {
                key: key, src: card.play.src, kind: card.play.kind || '', id: card.play.id,
                title: card.title || (old && old.title) || '', year: card.year || (old && old.year) || null,
                poster: continueUrlOut(card.posterHd || card.poster || (old && continueUrlIn(old.poster))),
                backdrop: continueUrlOut(card.backdrop || (old && continueUrlIn(old.backdrop))),
                tmdbId: card.tmdbId || (old && old.tmdbId) || null,
                season: pick ? pick.season : null, episode: pick ? pick.episode : null, eid: pick && pick.id ? pick.id : null,
                position: pos, duration: dur, updatedAt: now
            };
            if (finished) {
                continueState.doneCard = card;
                var next = pick ? nextEpisodeOf(card) : null;
                if (at >= 0) list.splice(at, 1);
                if (next) {
                    /* the series goes on: the next episode from its start */
                    entry.season = next.season; entry.episode = next.episode; entry.eid = next.id || null;
                    entry.position = 0; entry.duration = 0;
                    list.push(entry);
                }
                writeContinue(list);
                return;
            }
            /* a few seconds from the very start is noise — unless the viewer switched to another episode */
            if (pos < CONTINUE_MIN_POS && !(pick && old && !sameEpisode(old, pick))) return;
            if (at >= 0) list.splice(at, 1);
            list.push(entry);
            writeContinue(list);
        } catch (e) {
            debugLog('warn', 'continue: ' + (e && e.message ? e.message : e));
        }
    }

    /* seeks come in bursts (held arrows): one write when they settle */
    function continueSoon() {
        if (continueState.seekTimer) clearTimeout(continueState.seekTimer);
        continueState.seekTimer = setTimeout(function () {
            continueState.seekTimer = 0;
            continueNote('seek');
        }, CONTINUE_SEEK_MS);
    }

    /* a new start of a film (also a replay of the same card) is recorded again */
    function continueRestart() {
        continueState.doneCard = null;
        continueState.savedAt = 0;
    }

    function parseIsoMs(text) {
        var m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?/.exec(text ? String(text) : '');
        if (!m) return 0;
        var ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
        var tz = /([+-])(\d\d):?(\d\d)$/.exec(String(text));
        if (tz && !/Z$/.test(String(text))) ms -= (tz[1] === '-' ? -1 : 1) * ((+tz[2]) * 60 + (+tz[3])) * 60000;
        return ms;
    }

    function continueFromHistory(item) {
        var movie = item && item.movie;
        if (!movie || movie.id === undefined || movie.id === null) return null;
        if (item.completed || !item.available || !(item.position > CONTINUE_MIN_POS)) return null;
        return {
            key: 'catalog:movie:' + movie.id, src: 'catalog', kind: 'movie', id: String(movie.id),
            title: movie.title || '', year: movie.year || null,
            poster: continueUrlOut(tmdbSize(movie.poster || '', 'w342')), backdrop: '', tmdbId: null,
            season: null, episode: null, eid: null,
            position: Math.floor(item.position), duration: Math.floor(item.duration || 0),
            updatedAt: parseIsoMs(item.last_watched_at), remote: true
        };
    }

    /* The account history of TG films (signed-in viewers only), cached for a minute; `done` runs when it changed. */
    function refreshContinueHistory(done) {
        if (!readToken() || continueState.historyBusy) return;
        var now = new Date().getTime();
        if (continueState.historyAt && now - continueState.historyAt < CONTINUE_HISTORY_MS) return;
        continueState.historyBusy = true;
        api.history().then(function (data) {
            continueState.historyBusy = false;
            continueState.historyAt = new Date().getTime();
            var items = data && data.items ? data.items : [];
            var out = [];
            for (var i = 0; i < items.length; i++) {
                var entry = continueFromHistory(items[i]);
                if (entry) out.push(entry);
            }
            var changed = JSON.stringify(out) !== JSON.stringify(continueState.history || []);
            continueState.history = out;
            if (changed && done) done();
        }, function () {
            continueState.historyBusy = false;
            continueState.historyAt = new Date().getTime();
        });
    }

    /* A card to open from the shelf: the same title card, plus where to resume. */
    function continueCardOf(entry) {
        var series = entry.kind === 'series' || entry.kind === 'tv';
        var card = {
            key: 'cw-' + entry.key,
            title: cleanTvTitle(entry.title) || 'Без названия',
            year: entry.year || null,
            rating: null,
            poster: continueUrlIn(entry.poster),
            posterHd: continueUrlIn(entry.poster),
            backdrop: continueUrlIn(entry.backdrop),
            tmdbId: entry.tmdbId || null,
            play: {
                src: entry.src, kind: entry.kind, id: entry.id,
                pick: entry.season !== null && entry.season !== undefined
                    ? { season: entry.season, episode: entry.episode, id: entry.eid || null, size: 0 } : null
            },
            fromContinue: true,
            resumeAt: entry.position >= CONTINUE_MIN_POS ? entry.position : 0
        };
        if (entry.src === 'catalog') card.lib = catalogRefOf(series ? 'series' : 'movie', entry.id);
        else if (entry.tmdbId) card.lib = libraryRefOf(series ? 'tv' : 'movie', entry.tmdbId);
        return card;
    }

    function continueSubtitle(entry) {
        var left = entry.duration > 0 ? Math.max(0, entry.duration - entry.position) : 0;
        if (entry.season !== null && entry.season !== undefined) {
            var ep = 'S' + entry.season + ' · Серия ' + entry.episode;
            if (entry.position < CONTINUE_MIN_POS) return ep + ' · с начала';
            return left > 0 ? ep + ' · осталось ' + formatTime(left) : ep;
        }
        if (entry.duration > 0) return formatTime(entry.position) + ' / ' + formatTime(entry.duration);
        return 'с ' + formatTime(entry.position);
    }

    /* The entries of the current portal: the KINOSOTA (TG) home shows TG titles, the torrent home torrent ones. */
    function continueForPortal() {
        var list = continueEntries();
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var tg = list[i].src === 'catalog';
            if ((portal.mode === 'torrents') !== tg) out.push(list[i]);
        }
        return out;
    }

    var CONTINUE_VISIBLE = 4;
    var CONTINUE_STEP = 284;          /* 260px card + 24px gap: 4 cards = 1112px, the poster shelves' width */

    function continueTileNode(entry) {
        var item = el('div', 'lite-cw-card');
        var url = continueUrlIn(entry.backdrop) || continueUrlIn(entry.poster);
        if (url) {
            var img = document.createElement('img');
            img.className = 'lite-lazy';
            img.alt = '';
            img.setAttribute('data-src', url);
            img.onload = function () { fitCover(img, 260, 146); addClass(img, 'is-loaded'); };
            img.onerror = function () { continueHealArt(entry, img); };
            item.appendChild(img);
            lazyImages.push(img);
        }
        item.appendChild(el('div', 'lite-cw-shade'));
        var play = el('span', 'lite-cw-play');
        play.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 4.5v15l12-7.5z"/></svg>';
        item.appendChild(play);
        var text = el('div', 'lite-cw-text');
        text.appendChild(el('div', 'lite-cw-title', cleanTvTitle(entry.title) || 'Без названия'));
        text.appendChild(el('div', 'lite-cw-sub', continueSubtitle(entry)));
        item.appendChild(text);
        var bar = el('div', 'lite-cw-bar');
        var fill = el('div', 'lite-cw-fill');
        var pct = entry.duration > 0 ? Math.max(2, Math.min(100, Math.round(entry.position * 100 / entry.duration))) : 0;
        fill.style.width = pct + '%';
        bar.appendChild(fill);
        item.appendChild(bar);
        return item;
    }

    /* The «Продолжить просмотр» shelf (null when the portal has nothing to continue). */
    function renderContinueRow() {
        var entries = continueForPortal();
        if (!entries.length) return null;
        var node = el('div', 'lite-cw');
        node.appendChild(el('div', 'lite-shelf-title', 'Продолжить просмотр'));
        var win = el('div', 'lite-cw-window');
        var track = el('div', 'lite-cw-track');
        var items = [];
        var cards = [];
        for (var i = 0; i < entries.length; i++) {
            var tile = continueTileNode(entries[i]);
            track.appendChild(tile);
            items.push(tile);
            cards.push({ cw: entries[i] });
        }
        win.appendChild(track);
        node.appendChild(win);
        var arrow = el('div', 'lite-cw-arrow', '›');
        if (entries.length <= CONTINUE_VISIBLE) addClass(arrow, 'is-hidden');
        node.appendChild(arrow);
        $('lite-shelves').appendChild(node);
        return { id: 'continue', node: node, items: items, cards: cards, track: track, col: 0,
            visible: CONTINUE_VISIBLE, step: CONTINUE_STEP, arrow: arrow };
    }

    /* OK on a «Продолжить просмотр» card: a TG film starts right away at its position; a series or a torrent title
       opens its card on the right episode (a torrent source may need choosing / preparing), and «Продолжить с …»
       there resumes it. */
    function openContinueEntry(entry) {
        var card = continueCardOf(entry);
        if (card.play.src === 'catalog' && card.play.kind === 'movie') openPlayer(card);
        else openDetailsModal(card);
    }

    /* ── Series: season / episode choice (as on the site). The chosen episode lives on card.play.pick. ── */
    var EP_WINDOW = 7;
    /* 0.4.14: seasons page like episodes, so 7-15 seasons stay inside the card frame */
    var SEASON_WINDOW = 5;

    function isSeriesCard(card) {
        return !!(card && card.play && (card.play.kind === 'tv' || card.play.kind === 'series'));
    }

    function normalizeEpisodes(list) {
        var out = [];
        for (var i = 0; list && i < list.length; i++) {
            var e = list[i];
            if (!e || e.is_playable === false) continue;
            var season = e.season !== undefined ? e.season : e.season_number;
            var number = e.episode !== undefined ? e.episode : e.episode_number;
            if (typeof season !== 'number' || typeof number !== 'number') continue;
            out.push({ season: season, episode: number, id: e.id || null, size: typeof e.file_size === 'number' ? e.file_size : 0 });
        }
        out.sort(function (a, b) { return a.season - b.season || a.episode - b.episode; });
        return out;
    }

    function episodesFromSeriesDetail(detail) {
        var flat = [];
        var seasons = detail && detail.seasons ? detail.seasons : [];
        for (var i = 0; i < seasons.length; i++) {
            var eps = seasons[i].episodes || [];
            for (var j = 0; j < eps.length; j++) {
                var e = eps[j];
                flat.push({ season: seasons[i].season_number, episode: e.episode_number, id: e.id, is_playable: e.is_playable, file_size: e.file_size });
            }
        }
        return normalizeEpisodes(flat);
    }

    function seasonNumbers() {
        var seen = {};
        var out = [];
        for (var i = 0; i < det.episodes.length; i++) {
            if (!seen[det.episodes[i].season]) { seen[det.episodes[i].season] = true; out.push(det.episodes[i].season); }
        }
        return out;
    }

    function episodesOfSeason(season) {
        var out = [];
        for (var i = 0; i < det.episodes.length; i++) if (det.episodes[i].season === season) out.push(det.episodes[i]);
        return out;
    }

    function pickedEpisode() {
        var pick = det.card && det.card.play ? det.card.play.pick : null;
        if (!pick) return null;
        for (var i = 0; i < det.episodes.length; i++) {
            if (det.episodes[i].season === pick.season && det.episodes[i].episode === pick.episode) return det.episodes[i];
        }
        return null;
    }

    function setEpisodes(list) {
        det.episodes = list || [];
        if (!det.episodes.length) return;
        /* 0.4.0: the card opens on the episode the viewer stopped on (season + episode window follow it) */
        var current = (det.card.fromContinue ? pickedEpisode() : null) || lastWatchedEpisode(det.card, det.episodes) || pickedEpisode();
        if (!current) current = det.episodes[0];
        det.card.play.pick = current;
        det.epStart = -1;
        det.ssStart = -1;
    }

    function episodeLabel(ep) { return 'S' + ep.season + ' · Серия ' + ep.episode; }

    function selectSeason(season) {
        var list = episodesOfSeason(season);
        if (!list.length) return;
        det.card.play.pick = list[0];
        det.epStart = -1;
        renderWatchCard('s:' + season);
        resumeActivePrep();
    }

    function selectEpisode(season, episode) {
        var list = episodesOfSeason(season);
        for (var i = 0; i < list.length; i++) {
            if (list[i].episode === episode) { det.card.play.pick = list[i]; break; }
        }
        renderWatchCard('e:' + season + ':' + episode);
        resumeActivePrep();
    }

    function pageEpisodes(delta) {
        var pick = pickedEpisode();
        var list = pick ? episodesOfSeason(pick.season) : [];
        var start = (det.epStart >= 0 ? det.epStart : 0) + delta * EP_WINDOW;
        det.epStart = Math.max(0, Math.min(Math.max(0, list.length - 1), start));
        renderWatchCard(delta < 0 ? 'ep:prev' : 'ep:next');
    }

    /* first season of the visible page: det.ssStart, else the page of the picked season */
    function seasonPageStart(seasons, picked, start) {
        if (start >= 0 && start < seasons.length) return start;
        var at = 0;
        for (var i = 0; i < seasons.length; i++) if (seasons[i] === picked) at = i;
        return Math.floor(at / SEASON_WINDOW) * SEASON_WINDOW;
    }

    function pageSeasons(delta) {
        var count = seasonNumbers().length;
        var last = Math.max(0, Math.floor((count - 1) / SEASON_WINDOW) * SEASON_WINDOW);
        var start = (det.ssStart >= 0 ? det.ssStart : 0) + delta * SEASON_WINDOW;
        det.ssStart = Math.max(0, Math.min(last, start));
        renderWatchCard(delta < 0 ? 'ss:prev' : 'ss:next');
    }

    /* Next episode of the same season, else the first of the next season; null at the end. */
    function nextEpisodeOf(card) {
        if (!card || !card.play || !card.play.pick || !det.episodes.length || !det.card || !det.card.play) return null;
        /* The player holds a copy of the card (playSelected), so match the same title rather than the same object. */
        if (det.card !== card && (det.card.play.id !== card.play.id || det.card.play.src !== card.play.src || det.card.play.kind !== card.play.kind)) return null;
        for (var i = 0; i < det.episodes.length; i++) {
            var e = det.episodes[i];
            if (e.season === card.play.pick.season && e.episode === card.play.pick.episode) return det.episodes[i + 1] || null;
        }
        return null;
    }

    function renderEpisodePickers() {
        var seasonWrap = $('lite-season-pills');
        var epWrap = $('lite-episode-pills');
        seasonWrap.innerHTML = '';
        epWrap.innerHTML = '';
        var seasonNodes = [];
        var epNodes = [];
        var pick = pickedEpisode();
        if (!isSeriesCard(det.card) || !det.episodes.length || !pick) {
            hide($('lite-season-row'));
            hide($('lite-episode-row'));
            return { seasons: seasonNodes, episodes: epNodes };
        }
        var seasons = seasonNumbers();
        var sStart = seasonPageStart(seasons, pick.season, det.ssStart);
        det.ssStart = sStart;
        if (sStart > 0) {
            var sPrev = pillNode('‹', false, false);
            seasonWrap.appendChild(sPrev);
            seasonNodes.push({ node: sPrev, id: 'ss:prev' });
        }
        for (var i = sStart; i < Math.min(seasons.length, sStart + SEASON_WINDOW); i++) {
            var sNode = pillNode('Сезон ' + seasons[i], seasons[i] === pick.season, false);
            seasonWrap.appendChild(sNode);
            seasonNodes.push({ node: sNode, id: 's:' + seasons[i] });
        }
        if (sStart + SEASON_WINDOW < seasons.length) {
            var sNext = pillNode('›', false, false);
            seasonWrap.appendChild(sNext);
            seasonNodes.push({ node: sNext, id: 'ss:next' });
        }
        var list = episodesOfSeason(pick.season);
        var start = det.epStart;
        if (start < 0) {
            var at = 0;
            for (var k = 0; k < list.length; k++) if (list[k].episode === pick.episode) at = k;
            start = Math.floor(at / EP_WINDOW) * EP_WINDOW;
        }
        det.epStart = start;
        if (start > 0) {
            var prev = pillNode('‹', false, false);
            epWrap.appendChild(prev);
            epNodes.push({ node: prev, id: 'ep:prev' });
        }
        /* 0.4.0: watched = grey, not watched = yellow, the episode the viewer stopped on = a solid play-mark button */
        var watched = watchedOf(det.card);
        for (var m = start; m < Math.min(list.length, start + EP_WINDOW); m++) {
            var epState = episodeStateClass(watched, list[m]);
            var eNode = pillNode(String(list[m].episode), list[m].episode === pick.episode, false, epState === 'is-ep-last' ? iconNode('play', 14) : null);
            addClass(eNode, epState);
            epWrap.appendChild(eNode);
            epNodes.push({ node: eNode, id: 'e:' + list[m].season + ':' + list[m].episode });
        }
        if (start + EP_WINDOW < list.length) {
            var next = pillNode('›', false, false);
            epWrap.appendChild(next);
            epNodes.push({ node: next, id: 'ep:next' });
        }
        show($('lite-season-row'));
        show($('lite-episode-row'));
        return { seasons: seasonNodes, episodes: epNodes };
    }

    function applySources(view, keepSelection) {
        det.view = view || null;
        if (det.card && det.card.play && det.card.play.kind === 'tv') setEpisodes(normalizeEpisodes(view && view.episodes));
        det.sources = [];
        var list = view && view.sources ? view.sources : [];
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].state !== 'failed' && list[i].health !== 'dead') det.sources.push(list[i]);
        }
        var sel = null;
        /* 0.4.0: while the preparation is polled the viewer's own choice (quality / voice) stays */
        var keepId = keepSelection && det.selected ? det.selected.source_id : null;
        for (var h = 0; h < det.sources.length && keepId && !sel; h++) if (det.sources[h].source_id === keepId) sel = det.sources[h];
        var kept = !!sel;
        for (var j = 0; j < det.sources.length && !sel; j++) {
            if (view && view.selected_source_id && det.sources[j].source_id === view.selected_source_id) sel = det.sources[j];
        }
        for (var k = 0; k < det.sources.length && !sel; k++) if (det.sources[k]['default']) sel = det.sources[k];
        if (!sel && det.sources.length) sel = det.sources[0];
        if (!kept) sel = orsayFullHdSource(sel);
        det.selected = sel;
        det.quality = sel ? qualityBucket(sel) : null;
        det.lang = sel ? langOf(sel) : null;
        if (!kept) det.audioTrack = null;
        renderWatchCard();
    }

    /* v15: Orsay (2014) decodes at most 1920x1080 — its default torrent is the best <= 1080p release in the
       backend's order (same audio language first), even when a 2160p one is listed first. The quality pills
       still allow an explicit choice. */
    function orsayFullHdSource(sel) {
        if (!IS_ORSAY || !sel || resolutionOf(qualityLabel(sel)) <= 1080) return sel;
        var lang = langCodeOf(sel);
        var fallback = null;
        for (var i = 0; i < det.sources.length; i++) {
            var item = det.sources[i];
            var res = resolutionOf(qualityLabel(item));
            if (res > 1080) continue;
            if (res > 0 && (!lang || langCodeOf(item) === lang)) return item;
            if (!fallback || (res > 0 && resolutionOf(qualityLabel(fallback)) === 0)) fallback = item;
        }
        return fallback || sel;
    }

    function selectQuality(label) {
        if (!anySourceWithQuality(label)) { toast('Релиза в качестве ' + label + ' нет'); return; }
        det.quality = label;
        var next = pickSource(label, det.lang);
        if (next && det.lang && !matchLang(next, det.lang)) det.lang = langOf(next);
        det.selected = next;
        det.audioTrack = null;
        det.voice = '';
        abandonForeignPrep(next);
        renderWatchCard('q:' + label);
        resumeActivePrep();
    }

    function selectLang(code) {
        if (!anySourceWithLang(code)) { toast('Озвучка на этом языке не найдена'); return; }
        var next = pickSource(det.quality, code);
        if (!next || !matchLang(next, code)) next = pickSource(null, code);
        if (next) { det.selected = next; det.quality = qualityBucket(next); }
        det.lang = code;
        det.audioTrack = null;
        det.voice = '';
        abandonForeignPrep(det.selected);
        renderWatchCard('l:' + code);
        resumeActivePrep();
    }

    function voiceNameOf(source) {
        if (source.voices && source.voices.length) return source.voices[0];
        var tracks = source.audio_tracks || [];
        for (var i = 0; i < tracks.length; i++) if (tracks[i].title) return cleanTrackTitle(tracks[i].title, trackLangCode(tracks[i]), i + 1);
        var code = langCodeOf(source);
        for (var j = 0; j < LANGS.length; j++) if (LANGS[j].code === code) return LANGS[j].name;
        return 'оригинал';
    }

    /* The «Аудио» pill walks through the other releases of the chosen quality, one voice-over at a time. */
    /* 0.4.0: «Аудио» opens the central popup instead of cycling blindly */
    function cycleAudio() {
        openAudioModal();
    }

    function pillNode(label, active, disabled, lead) {
        var node = el('span', 'lite-pill' + (active ? ' is-active' : '') + (disabled ? ' is-disabled' : ''));
        if (lead) node.appendChild(lead);
        node.appendChild(document.createTextNode(label));
        return node;
    }

    function renderWatchCard(focusId) {
        var card = det.card;
        if (!card) return;
        var prevFocusId = det.rows && det.rows[det.row] && det.rows[det.row][det.col] ? det.rows[det.row][det.col].id : '';
        var torrent = isTorrentCard(card);
        var sel = det.selected;
        var fav = $('lite-act-fav');
        var rebuild = $('lite-act-rebuild');
        var hd = $('lite-act-hd');
        var hdAlt = !torrent && det.hdAlt ? det.hdAlt : null;
        var libRef = detLibRef();
        if (libRef) show(fav); else hide(fav);
        if (torrent && det.tmdbKind) show(rebuild); else hide(rebuild);
        if (hdAlt) show(hd); else hide(hd);
        if (det.saved) addClass(fav, 'is-on'); else removeClass(fav, 'is-on');
        /* 0.4.1: visible texts instead of guessing an icon (TV has no hover tooltip) */
        setText($('lite-act-fav-label'), det.saved ? 'В Кинотеке' : 'В Кинотеку');
        setText($('lite-act-rebuild-label'), det.prep && det.prep.active && det.prep.rebuild ? 'Пересобираем…' : 'Пересобрать источник');

        var line = $('lite-details-selected');
        line.innerHTML = '';
        var chosen = isSeriesCard(card) ? pickedEpisode() : null;
        if (chosen) {
            var epMark = el('span', 'is-episode');
            epMark.appendChild(iconNode('play', 14));
            epMark.appendChild(document.createTextNode(episodeLabel(chosen) + '   '));
            line.appendChild(epMark);
        }
        var ready = $('lite-details-ready');
        removeClass(ready, 'is-ok');
        if (torrent) {
            if (sel) {
                line.appendChild(document.createTextNode('✓ Выбрано: ' + qualityLabel(sel)));
                line.appendChild(document.createTextNode(' • '));
                line.appendChild(el('span', 'is-seeds' + (seedsLow(sel) ? ' is-low' : ''), '▲ ' + seedsText(sel.seeders)));
                if (det.voice) line.appendChild(document.createTextNode(' • Аудио: ' + clip(det.voice, 40)));
                var size = formatSize(sel.size_bytes);
                if (size) line.appendChild(document.createTextNode(' • ' + size));
                if (sel.warning) line.appendChild(el('span', 'is-warn', '  ' + clip(sel.warning, 90)));
                if (typeof sel.start_ms === 'number') {
                    setText(ready, 'Готово: старт ' + sel.start_ms + ' мс');
                    addClass(ready, 'is-ok');
                } else if (sel.state === 'ready') {
                    setText(ready, 'Готово к просмотру');
                    addClass(ready, 'is-ok');
                } else if (det.prep.active || sel.state === 'loading' || sel.state === 'queued') {
                    setText(ready, PREP_HINT);
                } else {
                    setText(ready, 'Источник найден — нажмите «Смотреть»');
                }
            } else if (det.prep.active) {
                line.appendChild(document.createTextNode('Подбираем раздачу…'));
                setText(ready, PREP_HINT);
            } else if (det.view) {
                line.appendChild(document.createTextNode((det.view.discovering || det.view.rebuilding) ? 'Подбираем раздачу…' : 'Раздача пока не найдена. Нажмите «Пересобрать источник», чтобы подобрать заново.'));
                setText(ready, (det.view.discovering || det.view.rebuilding) ? 'Подбираем раздачу…' : 'Раздача не найдена');
            } else {
                line.appendChild(document.createTextNode('Проверяем раздачи…'));
                setText(ready, 'Проверяем доступность…');
            }
        } else {
            /* Telegram catalogue: one real file, so the same panel as a torrent card but with no quality / language choice. */
            var fileBytes = chosen && chosen.size ? chosen.size : (det.fileSize || 0);
            var fileSize = fileBytes ? formatSize(fileBytes) : '';
            line.appendChild(document.createTextNode('✓ Источник: каталог KINOSOTA' + (!chosen && card.quality ? ' • ' + card.quality : '') + (fileSize ? ' • ' + fileSize : '')));
            if (IS_ORSAY && exceedsFullHd(det.sourceRes)) {
                line.appendChild(el('span', 'is-warn', '  Видео ' + frameText(det.sourceRes) + ' больше 1920×1080 — этот телевизор его не откроет.'));
                setText(ready, hdAlt ? 'Есть версия ' + qualityLabel(hdAlt.source) + ' (торрент)' : 'Видео больше 1080p');
                if (hdAlt) addClass(ready, 'is-ok');
            } else {
                /* nothing to prepare: the TG file is ready at once */
                setText(ready, 'Готово к просмотру');
                addClass(ready, 'is-ok');
            }
        }
        renderPrepBar();

        /* quality and language pills (torrent releases only) */
        var qWrap = $('lite-quality-pills');
        var lWrap = $('lite-lang-pills');
        qWrap.innerHTML = '';
        lWrap.innerHTML = '';
        var qNodes = [];
        var lNodes = [];
        /* 0.4.0: one layout for TG and torrents. Torrent: the 2160/1080/720/480 grid + RU/UA/EN (+UND) with the
           missing ones struck through and skipped by the focus, and a working «Аудио». TG: the real file quality
           and an empty, inactive «Аудио» — nothing is invented. */
        var qLabels = torrent ? (det.sources.length ? qualityOptions() : []) : (card.quality ? [card.quality] : []);
        var q;
        var qShown = 0;
        for (q = 0; q < qLabels.length; q++) {
            var qMissing = torrent && !anySourceWithQuality(qLabels[q]);
            var qNode = pillNode(qLabels[q], torrent ? qLabels[q] === det.quality : true, false);
            if (qMissing) addClass(qNode, 'is-missing');
            qWrap.appendChild(qNode);
            qShown += 1;
            if (torrent && !qMissing) qNodes.push({ node: qNode, id: 'q:' + qLabels[q] });
        }
        if (qShown) show($('lite-quality-row')); else hide($('lite-quality-row'));
        if (torrent && det.sources.length) {
            var langs = LANGS.slice(0);
            if (anySourceWithLang('und')) langs.push(LANG_UND);
            for (var l = 0; l < langs.length; l++) {
                var lMissing = !anySourceWithLang(langs[l].code);
                var lNode = pillNode(langs[l].label, det.lang === langs[l].code, false, langFlagNode(langs[l].code));
                if (lMissing) addClass(lNode, 'is-missing');
                lWrap.appendChild(lNode);
                if (!lMissing) lNodes.push({ node: lNode, id: 'l:' + langs[l].code });
            }
            var audioNode = pillNode('Аудио', !!det.voice, false, iconNode('speaker', 18));
            lWrap.appendChild(audioNode);
            lNodes.push({ node: audioNode, id: 'audio' });
            show($('lite-lang-row'));
        } else if (!torrent) {
            var tgAudio = pillNode('Аудио', !!det.voice, false, iconNode('speaker', 18));
            lWrap.appendChild(tgAudio);
            lNodes.push({ node: tgAudio, id: 'audio' });
            show($('lite-lang-row'));
        } else {
            hide($('lite-lang-row'));
        }

        var pickers = renderEpisodePickers();
        /* 0.4.13: the top row is «← Назад» plus the working header actions (Поиск, Кинотека) */
        var rows = [[{ node: $('lite-act-back'), id: 'back' }, { node: $('lite-dtop-search'), id: 'top:search' },
            { node: $('lite-dtop-library'), id: 'top:library' }]];
        renderPlayLabel();
        var actions = [{ node: $('lite-act-play'), id: 'play' }];
        if (hdAlt) actions.push({ node: hd, id: 'hd' });
        if (libRef) actions.push({ node: fav, id: 'fav' });
        if (torrent && det.tmdbKind) actions.push({ node: rebuild, id: 'rebuild' });
        rows.push(actions);
        if (pickers.seasons.length) rows.push(pickers.seasons);
        if (pickers.episodes.length) rows.push(pickers.episodes);
        if (qNodes.length) rows.push(qNodes);
        if (lNodes.length) rows.push(lNodes);
        /* 0.4.13: the double chevron (pointer target) and section 2 with the description */
        var moreNode = renderMoreSection();
        if (moreNode) {
            rows.push([{ node: $('lite-act-more'), id: 'more' }]);
            rows.push([{ node: moreNode, id: 'overview' }]);
        }
        det.rows = rows;
        /* 0.4.2: an async re-render never moves the focus: the logical id under the cursor is restored */
        if (!focusId && prevFocusId) focusId = prevFocusId;
        if (focusId) {
            for (var r = 0; r < rows.length; r++) {
                for (var c = 0; c < rows[r].length; c++) if (rows[r][c].id === focusId) { det.row = r; det.col = c; }
            }
        }
        if (det.row >= rows.length) det.row = rows.length - 1;
        if (det.col >= rows[det.row].length) det.col = rows[det.row].length - 1;
        layoutDetailsInfo();
        applyDetailsFocus();
    }

    /* ── 0.4.13: two-section details (refs/02-ref-details.jpg) ──
       Screen 1 is exactly one 1280x720 screen: the poster in a gold frame on the left, the backdrop on the
       right, and one even control block (title, rating, actions, pickers) with no description and no gaps.
       The double chevron at the bottom leads to section 2 (the description and the facts), which starts right
       below screen 1; ↓ pages it on to its very last line, ↑ at its top or Back brings screen 1 back. */
    var DETAILS_VIEW_H = 720;
    var DETAILS_MORE_TOP = 720;
    var DETAILS_SCROLL_STEP = 280;
    var DETAILS_POSTER_TOP = 64;      /* poster box inside the frame */
    var DETAILS_POSTER_H = 486;       /* 480 + the 3px gold frame */
    var DETAILS_INFO_MIN_TOP = 22;
    var DETAILS_INFO_MAX_BOTTOM = 548; /* stays above the double chevron (top 554 in the frame) */

    function ruPlural(n, one, few, many) {
        var m10 = n % 10, m100 = n % 100;
        if (m10 === 1 && m100 !== 11) return one;
        if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
        return many;
    }

    function detailsFacts() {
        var info = det.info || {};
        var facts = [];
        if (info.year) facts.push(['Год', String(info.year)]);
        if (info.countries && info.countries.length) facts.push(['Страна', info.countries.slice(0, 3).join(', ')]);
        if (info.genres && info.genres.length) facts.push(['Жанры', info.genres.slice(0, 5).join(', ')]);
        if (info.directors && info.directors.length) facts.push([info.directors.length > 1 ? 'Режиссёры' : 'Режиссёр', info.directors.slice(0, 3).join(', ')]);
        var runtime = formatRuntime(info.runtime);
        if (runtime) facts.push(['Длительность', runtime]);
        if (info.seasons) facts.push(['Сезоны', info.seasons + ' ' + ruPlural(info.seasons, 'сезон', 'сезона', 'сезонов')]);
        if (info.rating) facts.push(['Рейтинг', info.rating.toFixed(1) + ' TMDB']);
        return facts;
    }

    /* fills section 2 and returns its focusable body, or null (no section 2, no chevron) */
    function renderMoreSection() {
        var more = $('lite-details-more');
        var chevron = $('lite-act-more');
        if (!more || !chevron) return null;
        var text = det.info && det.info.overview ? String(det.info.overview) : '';
        var facts = detailsFacts();
        if (!text && !facts.length) {
            hide(more);
            hide(chevron);
            det.moreSig = '';
            return null;
        }
        var sig = (det.card ? det.card.title : '') + '|' + text + '|' + facts.join(';');
        if (sig !== det.moreSig) {
            det.moreSig = sig;
            setText($('lite-details-more-name'), det.card ? det.card.title : '');
            setText($('lite-details-overview'), text || 'Описание пока не добавлено.');
            var box = $('lite-details-facts');
            box.innerHTML = '';
            for (var i = 0; i < facts.length; i++) {
                var line = el('div', 'lite-details-fact');
                line.appendChild(el('span', 'lite-details-fact-k', facts[i][0]));
                line.appendChild(el('span', 'lite-details-fact-v', facts[i][1]));
                box.appendChild(line);
            }
        }
        show(more);
        show(chevron);
        return $('lite-details-more-body');
    }

    /* the info column is centred on the poster: films (fewer rows) stay balanced, a series starts at the top,
       and nothing ever reaches the double chevron */
    function layoutDetailsInfo() {
        var info = $('lite-details-info');
        if (!info) return;
        var h = info.offsetHeight;
        if (!h) return;
        var top = DETAILS_POSTER_TOP + Math.round((DETAILS_POSTER_H - h) / 2);
        if (top + h > DETAILS_INFO_MAX_BOTTOM) top = DETAILS_INFO_MAX_BOTTOM - h;
        if (top < DETAILS_INFO_MIN_TOP) top = DETAILS_INFO_MIN_TOP;
        if (top !== det.infoTop) {
            det.infoTop = top;
            info.style.top = top + 'px';
        }
    }

    function detailsMaxScroll() {
        var more = $('lite-details-more');
        if (!more || hasClass(more, 'is-hidden')) return 0;
        var max = more.offsetTop + more.offsetHeight - DETAILS_VIEW_H;
        return max > 0 ? max : 0;
    }

    function applyDetailsScroll() {
        var sheet = document.getElementById('lite-details-sheet');
        if (!sheet) return;
        var max = detailsMaxScroll();
        if (det.scrollY > max) det.scrollY = max;
        if (det.scrollY < 0) det.scrollY = 0;
        var v = 'translate3d(0, ' + (-det.scrollY) + 'px, 0)';
        sheet.style.webkitTransform = v;
        sheet.style.transform = v;
    }

    function detailsFocusId() {
        var row = det.rows[det.row];
        return row && row[det.col] ? row[det.col].id : '';
    }

    function detailsRowIndex(id) {
        for (var r = 0; r < det.rows.length; r++) if (det.rows[r][0] && det.rows[r][0].id === id) return r;
        return -1;
    }

    /* screen 1 rows keep the sheet at the top; the description row shows section 2 from its first line */
    function followDetailsFocus() {
        if (detailsFocusId() === 'overview') {
            var top = Math.min(DETAILS_MORE_TOP, detailsMaxScroll());
            if (det.scrollY < top) det.scrollY = top;
        } else {
            det.scrollY = 0;
        }
        applyDetailsScroll();
    }

    /* ↓ / ↑ inside section 2 page a long description to its last line; true when the key was used */
    function scrollOverview(dir) {
        if (detailsFocusId() !== 'overview') return false;
        var max = detailsMaxScroll();
        var top = Math.min(DETAILS_MORE_TOP, max);
        if (dir > 0) {
            if (det.scrollY < max) {
                det.scrollY = Math.min(max, det.scrollY + DETAILS_SCROLL_STEP);
                applyDetailsScroll();
            }
            return true;
        }
        if (det.scrollY > top) {
            det.scrollY = Math.max(top, det.scrollY - DETAILS_SCROLL_STEP);
            applyDetailsScroll();
            return true;
        }
        return false;
    }

    /* the chevron (OK / click) or ↓ from the last picker row: section 2 */
    function openMoreSection() {
        var r = detailsRowIndex('overview');
        if (r < 0) return;
        var from = detailsRowIndex('more') - 1;
        det.moreFrom = det.row <= from ? { row: det.row, col: det.col } : { row: from, col: 0 };
        det.row = r;
        det.col = 0;
        applyDetailsFocus();
    }

    /* ↑ at the top of section 2 or Back: screen 1 again, on the control row the viewer came from */
    function closeMoreSection() {
        var from = detailsRowIndex('more') - 1;
        var back = det.moreFrom && det.moreFrom.row <= from ? det.moreFrom : { row: from > 0 ? from : 1, col: 0 };
        det.row = back.row;
        det.col = back.col < det.rows[back.row].length ? back.col : 0;
        det.scrollY = 0;
        applyDetailsFocus();
    }

    /* «Продолжить просмотр»: the play button tells where the film starts */
    function renderPlayLabel() {
        var label = $('lite-act-play-label');
        if (!label) return;
        var at = det.card && det.card.fromContinue ? continueResumeFor(det.card, pickedEpisode()) : 0;
        var text = at > 0 ? 'Продолжить с ' + formatTime(at) : 'Смотреть';
        if (label.textContent !== text) setText(label, text);
    }

    function detailsTopAction(view) {
        closeDetailsModal();
        state.menuIndex = MENU_ITEMS.indexOf(view);
        switchView(view);
    }

    function applyDetailsFocus() {
        var all = det.rows;
        for (var r = 0; r < all.length; r++) {
            for (var c = 0; c < all[r].length; c++) {
                if (state.mode === 'details' && r === det.row && c === det.col) addClass(all[r][c].node, 'is-focused');
                else removeClass(all[r][c].node, 'is-focused');
            }
        }
        if (state.mode === 'details') followDetailsFocus();
    }

    function renderDetails() {
        var card = det.card;
        var info = det.info;
        var kicker = [];
        if (info.year) kicker.push(String(info.year));
        if (info.countries.length) kicker.push(info.countries.slice(0, 2).join(', '));
        setText($('lite-details-orig'), kicker.join(', '));
        setText($('lite-details-title'), card.title);
        setText($('lite-details-tagline'), info.tagline ? '«' + info.tagline + '»' : '');
        var rating = $('lite-details-rating');
        var ratingSrc = $('lite-details-ratingsrc');
        if (info.rating) { setText(rating, info.rating.toFixed(1)); show(ratingSrc); } else { setText(rating, ''); hide(ratingSrc); }
        var meta = [];
        var runtime = formatRuntime(info.runtime);
        if (runtime) meta.push(runtime);
        if (info.seasons) meta.push(info.seasons + ' ' + ruPlural(info.seasons, 'сезон', 'сезона', 'сезонов'));
        if (info.genres.length) meta.push(info.genres.slice(0, 3).join(' | '));
        setText($('lite-details-meta'), meta.join(' • '));
        renderMoreSection();
        var poster = $('lite-details-poster');
        var posterUrl = card.posterHd || card.poster || '';
        if (poster.getAttribute('src') !== posterUrl) poster.setAttribute('src', posterUrl);
        $('lite-details-bg').style.backgroundImage = info.backdrop ? 'url(' + info.backdrop + ')' : '';
    }

    function mergeInfo(patch) {
        var info = det.info;
        if (!patch) return;
        if (patch.year) info.year = patch.year;
        if (patch.tagline) info.tagline = patch.tagline;
        if (patch.countries && patch.countries.length) info.countries = patch.countries;
        if (patch.genres && patch.genres.length) info.genres = patch.genres;
        if (patch.runtime) info.runtime = patch.runtime;
        if (patch.seasons) info.seasons = patch.seasons;
        if (patch.overview) info.overview = patch.overview;
        if (patch.directors && patch.directors.length) info.directors = patch.directors;
        if (patch.backdrop) info.backdrop = patch.backdrop;
        if (patch.rating) info.rating = patch.rating;
        if (patch.mime) det.card.mime = patch.mime;
        renderDetails();
        renderWatchCard();
    }

    function torrentInfo(res) {
        return {
            tagline: res.tagline || '', countries: res.countries || [], genres: genreNamesOf(res.genres),
            runtime: res.runtime || 0, seasons: res.seasons || 0, overview: res.overview || '',
            backdrop: tmdbSize(res.backdrop, 'w1280'), rating: ratingOf(res.rating), year: res.year || null,
            directors: namesOf(res.directors)
        };
    }

    /* ['Name', …] from the detail payload (strings only; anything else is skipped) */
    function namesOf(list) {
        var out = [];
        if (!list || typeof list.length !== 'number' || typeof list === 'string') return out;
        for (var i = 0; i < list.length; i++) {
            if (typeof list[i] === 'string' && list[i]) out.push(list[i]);
        }
        return out;
    }

    function openDetailsModal(card) {
        if (!card) return;
        det.token += 1;
        stopPrepPoll();
        det.audioTrack = null;
        det.voice = '';
        var token = det.token;
        det.card = card;
        state.detailsCard = card;
        state.detailsOpen = true;
        /* v15: warm-up before Play — Orsay MEDIA source switched while the user reads the details (one
           async tvWindow call, no-op once active; ?orsaywin=late restores the old timing) and the intro
           config / poster fetched if the boot prefetch has not landed yet. */
        if (IS_ORSAY && ORSAY_EARLY_WIN_SRC) ensureOrsayMediaSource(function () {});
        if (!readIntroCache()) refreshIntroConfig();
        state.mode = 'details';
        var torrent = isTorrentCard(card);
        det.tmdb = card.tmdbId || (torrent ? Number(card.play.id) : null) || null;
        /* 0.4.0: a TG series is saved as 'tv:<tmdb>' (SeriesSummarySchema.tmdb_id), a TG movie as 'movie:<tmdb>' */
        det.tmdbKind = torrent ? card.play.kind : (det.tmdb ? (card.play.kind === 'series' ? 'tv' : 'movie') : null);
        det.info = {
            year: card.year || null, countries: [], genres: (card.genres || []).slice(0), tagline: '', runtime: card.runtime || 0,
            seasons: 0, overview: card.overview || '', backdrop: card.backdropHd || card.backdrop || '', rating: card.rating || null,
            directors: []
        };
        det.view = null;
        det.sources = [];
        det.selected = null;
        det.quality = null;
        det.lang = null;
        det.saved = false;
        det.busy = false;
        det.sourceRes = '';
        det.hdAlt = null;
        det.episodes = [];
        det.epStart = -1;
        det.ssStart = -1;
        det.fileSize = 0;
        det.catalogAudio = null;
        det.moreSig = '';
        det.moreFrom = null;
        det.infoTop = -1;
        det.scrollY = 0;
        applyDetailsScroll();
        det.row = 1;
        det.col = 0;
        renderDetails();
        show($('lite-details'));
        renderWatchCard('play');

        if (torrent) {
            api.torrentDetail(card.play.kind, card.play.id).then(function (res) {
                if (token === det.token && res) mergeInfo(torrentInfo(res));
            })['catch'](function () {});
            api.torrentSources(card.play.kind, card.play.id).then(function (view) {
                if (token === det.token) { applySources(view); resumeActivePrep(); }
            })['catch'](function () {
                if (token === det.token) { det.view = { sources: [], discovering: false }; renderWatchCard(); }
            });
        } else if (card.play && card.play.kind === 'series') {
            api.seriesDetail(card.play.id).then(function (res) {
                if (token !== det.token || !res) return;
                mergeInfo({ overview: res.overview || '', backdrop: tmdbSize(res.backdrop_url, 'w1280'), genres: genreNamesOf(res.genres), seasons: res.seasons ? res.seasons.length : 0 });
                if (res.tmdb_id && !det.tmdb) { det.tmdb = res.tmdb_id; det.tmdbKind = 'tv'; }
                setEpisodes(episodesFromSeriesDetail(res));
                renderWatchCard();
            })['catch'](function () {});
        } else {
            api.movieDetail(card.play.id).then(function (res) {
                if (token !== det.token || !res) return;
                if (res.tmdb_id && !det.tmdb) { det.tmdb = res.tmdb_id; det.tmdbKind = 'movie'; renderWatchCard(); }
                det.fileSize = typeof res.file_size === 'number' ? res.file_size : 0;
                api.movieAudio(card.play.id).then(function (tracks) {
                    if (token !== det.token) return;
                    det.catalogAudio = tracks && tracks.length ? tracks : [];
                    renderWatchCard();
                })['catch'](function () { if (token === det.token) det.catalogAudio = []; });
                mergeInfo({ overview: res.overview || '', backdrop: tmdbSize(res.backdrop, 'w1280'), runtime: res.runtime || 0, genres: genreNamesOf(res.genres), mime: res.mime_type || '' });
                det.sourceRes = frameOf(res.resolution_width, res.resolution_height);
                if (IS_ORSAY && exceedsFullHd(det.sourceRes)) {
                    debugLog('warn', 'catalogue file ' + det.sourceRes + ' > 1920x1080: looking for a 1080p torrent');
                    renderWatchCard();
                    lookupHdAlternative(res.tmdb_id, function (alt) {
                        if (token !== det.token) return;
                        det.hdAlt = alt;
                        /* the playable version takes the focus unless the user has already moved on */
                        var onPlay = state.mode === 'details' && det.rows[det.row] && det.rows[det.row][det.col] && det.rows[det.row][det.col].id === 'play';
                        renderWatchCard(onPlay ? 'hd' : undefined);
                    });
                }
                if (res.tmdb_id) {
                    api.torrentDetail('movie', res.tmdb_id).then(function (extra) {
                        if (token === det.token && extra) mergeInfo({ tagline: extra.tagline || '', countries: extra.countries || [], rating: ratingOf(extra.rating) });
                    })['catch'](function () {});
                }
            })['catch'](function () {});
        }
        loadFavoriteState(token);
    }

    function loadFavoriteState(token) {
        var ref = detLibRef();
        if (!ref || !readToken()) return;
        var key = refKey(ref);
        var wire = ref.source === 'catalog' ? ref.kind + ':' + ref.id : key;
        api.favoriteState(wire, ref.source).then(function (res) {
            if (token !== det.token) return;
            var saved = res && res.saved ? res.saved : [];
            det.saved = saved.indexOf(wire) !== -1;
            setLibrarySaved(key, det.saved);
            renderWatchCard();
        })['catch'](function () {});
    }

    function closeDetailsModal() {
        det.token += 1;
        state.detailsOpen = false;
        stopPrepPoll();
        closeAudioModal(true);
        hide($('lite-details'));
        restoreFocus();
        refreshContinueRow();
        if (state.view === 'library' && libraryView.dirty) {
            libraryView.dirty = false;
            var at = state.rows[state.row];
            loadLibraryView({ row: state.row, col: at ? at.col : 0 });
        }
    }

    /* 0.4.0: the details flag and the poster flags are one Кинотека state (toggleLibrary). */
    function toggleFavorite() {
        var ref = detLibRef();
        if (!ref || det.busy) return;
        var token = det.token;
        det.busy = true;
        toggleLibrary(ref, function (ok, saved) {
            det.busy = false;
            if (token !== det.token) return;
            det.saved = saved;
            renderWatchCard('fav');
        });
        if (!libraryFlags.busy[refKey(ref)]) det.busy = false;
    }

    var REBUILD_TEXT = {
        rebuilding: 'Раздача пересобирается, это займёт около минуты',
        cooldown: 'Раздачу уже недавно пересобирали, подождите немного',
        busy: 'Подбор раздачи уже идёт',
        no_source: 'Нет раздачи, которую можно пересобрать'
    };

    function rebuildSelected() {
        if (!det.tmdb || !det.tmdbKind || det.busy) return;
        det.busy = true;
        var token = det.token;
        /* the bar opens at once and is polled every 2.5 s: it never stands still until a re-entry */
        stopPrepPoll();
        det.prep = { active: true, timer: null, token: token, autoplay: false, rebuild: true, prepared: {} };
        renderWatchCard();
        toast('Пересобираем раздачу…');
        api.torrentRebuild(det.tmdbKind, det.tmdb, det.selected && det.selected.source_id).then(function (res) {
            det.busy = false;
            if (token !== det.token) return;
            var outcome = res && res.rebuild;
            if (res && res.sources) applySources(res, true);
            else if (res) det.view = res;
            /* busy / cooldown with a build already running on the server keep the live bar going */
            if (outcome !== 'rebuilding' && !viewIsBusy(res)) {
                stopPrepPoll();
                renderWatchCard();
                toast(REBUILD_TEXT[outcome] || 'Готово');
                return;
            }
            if (outcome === 'busy' || outcome === 'cooldown') toast(REBUILD_TEXT[outcome]);
            renderWatchCard();
            schedulePrepPoll();
        })['catch'](function (error) {
            det.busy = false;
            if (token === det.token) { stopPrepPoll(); renderWatchCard(); }
            toast(error && (error.status === 401 || error.status === 403) ? 'Войдите в аккаунт KINOSOTA' : 'Не удалось пересобрать раздачу');
        });
    }

    function playSelected() {
        var card = det.card;
        if (!card) return;
        /* 0.4.0: a torrent that is not ready yet is prepared automatically (the button stays «Смотреть») */
        if (isTorrentCard(card) && torrentNeedsPreparation(det.selected)) {
            var wantId = det.selected && det.selected.source_id ? det.selected.source_id : null;
            if (det.prep.active && !det.prep.rebuild && det.prep.sourceId && det.prep.sourceId !== wantId) stopPrepPoll();
            if (!det.prep.active) startTorrentPreparation();
            else { if (!det.prep.rebuild) det.prep.autoplay = true; toast(PREP_HINT); }
            return;
        }
        stopPrepPoll();
        var copy = {};
        for (var key in card) if (Object.prototype.hasOwnProperty.call(card, key)) copy[key] = card[key];
        var picked = card.play.pick;
        copy.play = {
            src: card.play.src, kind: card.play.kind, id: card.play.id,
            sourceId: det.selected && det.selected.source_id ? det.selected.source_id : null,
            pick: picked ? { season: picked.season, episode: picked.episode, id: picked.id || null, size: picked.size || 0 } : null
        };
        copy.release = det.selected || null;
        /* 0.4.0: the voice / track chosen in «Аудио» goes to the player (applied on the first track list) */
        copy.audioPref = (isTorrentCard(card) && (det.audioTrack !== null || det.lang)) || (!isTorrentCard(card) && det.audioTrack !== null)
            ? { index: det.audioTrack, lang: det.lang && det.lang !== 'und' ? det.lang : '' } : null;
        /* 0.4.7 (TZ 057): what the in-player «Аудио» popup lists — the film's metadata tracks (ordinal = the Media
           Node's a=N) and, for a torrent title, the other releases that play right away. */
        copy.audioMeta = playerAudioMeta(isTorrentCard(card), det.selected);
        if (copy.audioPref && typeof det.audioTrack === 'number') {
            copy.audioPref.ordinal = isTorrentCard(card) ? det.audioTrack : det.audioTrack + 1;
        }
        copy.releases = [];
        if (isTorrentCard(card) && !picked) {
            for (var rs = 0; det.sources && rs < det.sources.length; rs++) {
                if (det.sources[rs] && det.sources[rs].source_id && !torrentNeedsPreparation(det.sources[rs])) copy.releases.push(det.sources[rs]);
            }
        }
        copy.sourceRes = isTorrentCard(card) ? '' : det.sourceRes;
        copy.hdAlt = isTorrentCard(card) ? null : det.hdAlt;
        /* 0.4.13: opened from «Продолжить просмотр»: start where the viewer stopped (this episode only) */
        copy.resumeAt = card.fromContinue ? continueResumeFor(card, picked) : 0;
        openPlayer(copy);
    }

    function playHdAlternative() {
        if (!det.card || !det.hdAlt) return;
        debugLog('info', 'open the ' + qualityLabel(det.hdAlt.source) + ' torrent instead of the ' + det.sourceRes + ' catalogue file');
        openPlayer(hdAlternativeCard(det.card, det.hdAlt));
    }

    function activateDetails(id) {
        if (id === 'back') closeDetailsModal();
        else if (id === 'play') playSelected();
        else if (id === 'hd') playHdAlternative();
        else if (id === 'fav') toggleFavorite();
        else if (id === 'rebuild') rebuildSelected();
        else if (id === 'audio') cycleAudio();
        else if (id === 'more') openMoreSection();
        else if (id === 'overview') scrollOverview(1);
        else if (id === 'top:search') detailsTopAction('search');
        else if (id === 'top:library') detailsTopAction('library');
        else if (id === 'ep:prev') pageEpisodes(-1);
        else if (id === 'ep:next') pageEpisodes(1);
        else if (id === 'ss:prev') pageSeasons(-1);
        else if (id === 'ss:next') pageSeasons(1);
        else if (id.indexOf('s:') === 0) selectSeason(Number(id.slice(2)));
        else if (id.indexOf('e:') === 0) { var parts = id.split(':'); selectEpisode(Number(parts[1]), Number(parts[2])); }
        else if (id.indexOf('q:') === 0) selectQuality(id.slice(2));
        else if (id.indexOf('l:') === 0) selectLang(id.slice(2));
    }

    /* ── Player (Unified Native TV Engine + Ad/Intro Queue + Track Switcher) ── */
    var orsayProvenEngine = '';
    var player = {
        card: null, sessionId: null, heartbeat: null, barTimer: null, loadId: 0,
        ready: false, stallTimer: null, firstFrame: false, problem: false, focusAct: 0,
        phase: 'film', /* intro | ad | film */
        engineKind: 'html5',
        lastNativeErr: '', lastNativeRes: '', orsaySefTried: false, orsayTried: {}, winSrcLogged: false, winSrcMedia: false, currentOpenUrl: '',
        paused: true, currentTime: 0, duration: 0,
        adTimer: null, adStartedAt: 0, adElapsed: 0, adDeliveryId: null, adSkipAfter: null, adCanSkip: false,
        adImpressionSent: false, adPlanStarted: false, adPrepDone: false, adPrepared: null, adPrepPromise: null,
        introTimer: null, introConfig: null, introDone: false, waitingForStream: false,
        adPlan: null, stream: null, streamDone: false, streamError: null,
        tracks: [], trackOpen: false, trackFocus: 0, engineTime: 0, resumeAt: -1, audioOrdinal: 1,
        audioSwitching: false, baseStreamUrl: '', seekBad: {}, seekLogs: 0, durationLogged: false,
        stallDeadline: 0, stallBumpAt: 0, seekLogged: false,
        /* engineSeq invalidates every native callback of a released engine; the timers are the only
           deferred opens and are cancelled on every new stage, rescue or close. */
        engineSeq: 0, openTimer: null, rescueTimer: null, echoTimer: null, nativeReleasedAt: 0,
        /* v15 hand-over state: Intro >= MIN_INTRO_MS, film first bytes (probe), veil / Ambient Hold. */
        introShownAt: 0, introClipEnded: false, handoffTimer: null, handoffStarted: false,
        filmBytesReady: false, probeTimedOut: false, probeFirstAt: 0, probeXhr: null, probeTimer: null, introFullClip: undefined,
        adWaitSince: 0, adWaitExpired: false, scrubbing: false, scrubTime: 0, scrubRepeat: 0, scrubAt: 0, adWarmDone: true, adWarmSince: 0, adWarmExpired: false, warmXhrs: [], warmPolls: [], probeBridge: null, bridgeWarmOff: false, introVideoAt: 0, preFaded: false, ev7: false, clickAt: 0, veilTimer: null, veilFullAt: 0, fades: {}, opened: false, clockLastMs: 0, clockRises: 0, bufferNoticeTimer: null, bufferNoticeText: '', bufferNoticeCur: 0, bufferNoticeSeq: 0, posterTimer: null, filmNoticeTimer: null,
        lastReleaseClean: false, volumeTimer: null, volumeBefore: -1,
        /* v15: the 6:4 error screen offers the ready 1080p torrent instead of «Выбрать другой источник». */
        hdOffer: false
    };

    var ORSAY_LANGS = {
        6384738: 'Albanian', 7565673: 'Albanian', 6647399: 'English', 6388325: 'Azerbaijani',
        6386285: 'Armenian', 6448492: 'Belarusian', 6452588: 'Bulgarian', 6514793: 'Chinese',
        6776178: 'German', 6911073: 'Italian', 7565409: 'Spanish', 7037306: 'Kazakh',
        7040882: 'Korean', 7368562: 'Portuguese', 7501171: 'Russian', 7564399: 'Slovak',
        7564406: 'Slovenian', 7565936: 'Serbian', 7632242: 'Turkish', 7699042: 'Uzbek',
        7695218: 'Ukrainian', 8026747: 'Ukrainian', 6713957: 'French', 7567205: 'Swedish',
        6975598: 'Japanese'
    };

    function orsayLangName(num) {
        num = Number(num) || 0;
        if (ORSAY_LANGS[num]) return ORSAY_LANGS[num];
        if (num < 0x610000) return '';
        try {
            var hex = Number(num).toString(16);
            while (hex.length < 6) hex = '0' + hex;
            var code = String.fromCharCode(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)).replace(/\0/g, '');
            if (code) return code.toUpperCase();
        } catch (e) {}
        return '';
    }

    /* The TV contour runs over plain HTTP: https:// links to our own hosts are played over http://.
       Media Node links stay https:// (the nodes have no port 80, their RSA certificates suit old TVs). */
    function normalizeTvUrl(url) {
        if (!url || typeof url !== 'string') return url || '';
        var loc = window.location;
        if (!loc || loc.protocol !== 'http:') return url;
        var m = url.match(/^https:\/\/([^\/:?#]+)(?::443)?([\/?#].*)?$/i);
        if (m && !MEDIA_NODE_HOST.test(m[1]) && TV_HTTP_HOSTS[m[1].toLowerCase()]) return 'http://' + m[1] + (m[2] || '/');
        return url;
    }

    /* 409 TV_MEDIA_UNSUPPORTED: a file this TV cannot decode (or above its Full-HD ceiling). */
    function tvMediaDetail(error) {
        var detail = error && error.status === 409 && error.data ? error.data.detail : null;
        return detail && typeof detail === 'object' && detail.code === 'TV_MEDIA_UNSUPPORTED' ? detail : null;
    }

    function tvMediaAlternative(error) {
        var detail = tvMediaDetail(error);
        return detail && typeof detail.alternative_source_id === 'string' ? detail.alternative_source_id : '';
    }

    function toAbsoluteUrl(url) {
        if (!url || typeof url !== 'string') return '';
        url = normalizeTvUrl(url);
        var loc = window.location;
        var proto = (loc && loc.protocol === 'https:') ? 'https:' : 'http:';
        var host = (loc && loc.host) ? loc.host : '';
        if (url.charAt(0) === '/' && url.charAt(1) !== '/') {
            return host ? (proto + '//' + host + url) : url;
        }
        var m = url.match(/^(https?):\/\/([^\/]+)(\/.*)?$/i);
        if (m && loc && loc.hostname && m[2].toLowerCase().split(':')[0] === loc.hostname.toLowerCase()) {
            return proto + '//' + host + (m[3] || '/');
        }
        return url;
    }

    function setNativePlane(active) {
        var htmlEl = document.documentElement;
        var bodyEl = document.body;
        var appEl = $('lite-app');
        var plEl = $('lite-player');
        var bg = active ? 'transparent' : '';
        if (active) {
            addClass(htmlEl, 'lite-native-plane');
            addClass(bodyEl, 'lite-native-plane');
        } else {
            removeClass(htmlEl, 'lite-native-plane');
            removeClass(bodyEl, 'lite-native-plane');
        }
        try { if (htmlEl && htmlEl.style) htmlEl.style.backgroundColor = bg; } catch (e0) {}
        try { if (bodyEl && bodyEl.style) bodyEl.style.backgroundColor = bg; } catch (e1) {}
        try { if (appEl && appEl.style) appEl.style.backgroundColor = bg; } catch (e2) {}
        try { if (plEl && plEl.style) plEl.style.backgroundColor = bg; } catch (e3) {}
    }

    function setEngineLabel(text) {
        var node = $('lite-player-engine');
        if (node) setText(node, text || '');
    }

    /* create === false only looks the object up: capability checks must never attach a player object. */
    function orsaySefNode(create) {
        var node = create === false ? $('pluginObjectSef') : ensureOrsayPluginObject('pluginObjectSef', 'SAMSUNG-INFOLINK-SEF');
        return (node && isCallableNative(node.Open) && isCallableNative(node.Execute)) ? node : null;
    }

    function orsayPlayerNode(create) {
        var node = create === false ? $('pluginObjectPlayer') : ensureOrsayPluginObject('pluginObjectPlayer', 'SAMSUNG-INFOLINK-PLAYER');
        return (node && isCallableNative(node.InitPlayer) && isCallableNative(node.StartPlayback)) ? node : null;
    }

    function canUseOrsayAvplay() {
        return IS_ORSAY && !!(window.webapis && window.webapis.avplay && isCallableNative(window.webapis.avplay.getAVPlay));
    }

    function canUseOrsaySef() {
        return IS_ORSAY && !!orsaySefNode(false);
    }

    function canUseOrsayPlayer() {
        return IS_ORSAY && !!orsayPlayerNode(false);
    }

    function canUseTizenAvplay() {
        return !canUseOrsayAvplay() && !!(window.webapis && window.webapis.avplay && isCallableNative(window.webapis.avplay.open));
    }

    var nativeSession = { kind: 'html5', phase: 'film', av: null, plugin: null, sef: null, pl: null, activeTrack: 0, trail: '', openedAt: 0, tracksLogged: false };

    /* Compact per-session event trail for tvdiag: "9,12,13*4,14=0*6" (repeats of the last type are counted;
       14+ = CURRENT_PLAYBACK_TIME with ms > 0, 14=0 = the clock ticks but stays at 0). */
    function noteNativeEvent(type, data) {
        if (type === 11 || type === 13) seekNoteBuffering();
        var key = String(type);
        if (type === 14) key = (Number(data) || 0) > 0 ? '14+' : '14=0';
        var trail = nativeSession.trail;
        var parts = trail ? trail.split(',') : [];
        var last = parts.length ? parts[parts.length - 1] : '';
        var m = last.match(/^(.+?)\*(\d+)$/);
        var lastKey = m ? m[1] : last;
        if (lastKey === key) parts[parts.length - 1] = key + '*' + ((m ? Number(m[2]) : 1) + 1);
        else if (parts.length < 24) parts.push(key);
        nativeSession.trail = parts.join(',');
    }

    function errText(err) {
        if (!err) return '-';
        if (typeof err === 'object') return String(err.code !== undefined ? err.code : '') + ':' + String(err.message || err.name || '');
        return String(err);
    }

    function waitNativePlatform(callback) {
        if (nativePlatformReady || canUseOrsayAvplay() || canUseOrsaySef() || canUseOrsayPlayer() || (!IS_ORSAY && !IS_TIZEN)) {
            callback();
            return;
        }
        var attempts = 0;
        var limit = IS_ORSAY ? 50 : 20;
        var timer = setInterval(function () {
            attempts += 1;
            if (nativePlatformReady || canUseOrsayAvplay() || canUseOrsaySef() || canUseOrsayPlayer() || canUseTizenAvplay() || attempts >= limit) {
                clearInterval(timer);
                callback();
            }
        }, 100);
    }

    /* Orsay drivers expose the same stream API under different call shapes:
       AVPlay av.getTotalNumOfStreamID(1), SEF Execute('GetTotalNumOfStreamID', 1), Player GetTotalNumOfStreamID(1). */
    function orsayStreamCaller() {
        var kind = nativeSession.kind;
        if ((kind === 'orsay' || kind === 'orsay-sdk') && (nativeSession.av || nativeSession.plugin)) {
            var av = nativeSession.av;
            var plugin = nativeSession.plugin;
            return function (name, a, b) {
                var fn = av ? av[name.charAt(0).toLowerCase() + name.slice(1)] : null;
                if (typeof fn === 'function') {
                    try {
                        return b === undefined ? fn.call(av, a) : fn.call(av, a, b);
                    } catch (eAv) {
                        if (!plugin || typeof plugin.Execute !== 'function') throw eAv;
                    }
                }
                /* 0.4.0: the AVPlay JS wrapper of 2013-2014 firmwares has no stream-ID methods — the same commands
                   go through the player plugin: nativeSession.plugin.Execute('GetTotalNumOfStreamID', 1) and
                   nativeSession.plugin.Execute('SetStreamID', 1, index). */
                if (plugin && typeof plugin.Execute === 'function') {
                    return b === undefined ? plugin.Execute(name, a) : plugin.Execute(name, a, b);
                }
                return null;
            };
        }
        if (kind === 'orsay-sef' && nativeSession.sef) {
            var sef = nativeSession.sef;
            return function (name, a, b) {
                return b === undefined ? sef.Execute(name, a) : sef.Execute(name, a, b);
            };
        }
        if (kind === 'orsay-player' && nativeSession.pl) {
            var pl = nativeSession.pl;
            return function (name, a, b) {
                var fn = pl[name];
                if (typeof fn !== 'function') return null;
                return b === undefined ? fn.call(pl, a) : fn.call(pl, a, b);
            };
        }
        return null;
    }

    var ORSAY_TRACK_MAX = 32;

    function readOrsayTracks(call) {
        var list = [];
        var total = 0;
        try { total = Number(call('GetTotalNumOfStreamID', 1)) || 0; } catch (e0) { total = 0; }
        /* 0.4.15: a 20-track film lists all 20 (0.4.14 cut at 16); the cap still guards against a junk number */
        if (total > ORSAY_TRACK_MAX) total = ORSAY_TRACK_MAX;
        for (var i = 0; i < total; i++) {
            var lang = '';
            try { lang = orsayLangName(call('GetStreamLanguageInfo', 1, i)); } catch (e1) {}
            // 0.4.4: language only; codecs / channels are not viewer content.
            list.push({ index: i, label: lang ? ('Аудио ' + (i + 1) + ' (' + lang + ')') : ('Аудио ' + (i + 1)), active: i === nativeSession.activeTrack });
        }
        return list;
    }

    function readEngineTracks() {
        var list = [];
        var i;
        var orsayCall = orsayStreamCaller();
        if (orsayCall) {
            list = readOrsayTracks(orsayCall);
            if (!nativeSession.tracksLogged) {
                nativeSession.tracksLogged = true;
                reportTvDiag('tracks', nativeSession.kind + '|n=' + list.length);
            }
            if (list.length) debugLog('info', 'audio tracks: ' + list.length);
        } else if (nativeSession.kind === 'tizen' && window.webapis && window.webapis.avplay) {
            try {
                var all = window.webapis.avplay.getTotalTrackInfo() || [];
                var pos = 0;
                for (i = 0; i < all.length; i++) {
                    if (all[i].type !== 'AUDIO') continue;
                    var tIdx = parseInt(all[i].index, 10);
                    var tLang = '';
                    try {
                        var tExtra = JSON.parse(all[i].extra_info || '{}');
                        tLang = tExtra.language ? String(tExtra.language).toUpperCase() : '';
                    } catch (e4) {}
                    list.push({ index: tIdx, label: tLang ? ('Аудио ' + (pos + 1) + ' (' + tLang + ')') : ('Аудио ' + (pos + 1)), active: tIdx === nativeSession.activeTrack || (nativeSession.activeTrack === 0 && pos === 0) });
                    pos += 1;
                }
            } catch (e5) {}
        } else {
            var video = $('lite-video');
            var audio = video && video.audioTracks ? video.audioTracks : null;
            if (audio && audio.length) {
                for (i = 0; i < audio.length; i++) {
                    var label = (audio[i].label || audio[i].language || '').trim();
                    list.push({ index: i, label: label || ('Аудио ' + (i + 1)), active: !!audio[i].enabled });
                }
            }
        }
        player.tracks = list;
        renderTrackStatus();
        applyAudioPreference();
    }

    /* 0.4.0: the voice / track picked in the details «Аудио» popup is applied once per film, on the first
       track list that has more than one track (by the release track index, else by language). */
    function applyAudioPreference() {
        var pref = player.card && player.card.audioPref;
        if (!pref || player.audioPrefDone || player.tracks.length < 2) return;
        player.audioPrefDone = true;
        var target = -1;
        var i;
        /* 0.4.7: the details choice is a 1-based ordinal among the audio tracks (torrent index, catalog
           track_index + 1) = the position in the engine list (0.4.x compared it with the 0-based stream id). */
        if (typeof pref.ordinal === 'number' && pref.ordinal >= 1 && pref.ordinal <= player.tracks.length) target = pref.ordinal - 1;
        if (target < 0 && typeof pref.index === 'number') {
            for (i = 0; i < player.tracks.length && target < 0; i++) if (player.tracks[i].index === pref.index) target = i;
        }
        if (target < 0 && pref.lang) {
            var want = pref.lang === 'ua' ? ['UKR', 'UK', 'UA'] : (pref.lang === 'en' ? ['ENG', 'EN'] : ['RUS', 'RU']);
            for (i = 0; i < player.tracks.length && target < 0; i++) {
                var label = String(player.tracks[i].label || '').toUpperCase();
                for (var w = 0; w < want.length; w++) if (label.indexOf(want[w]) !== -1) { target = i; break; }
            }
        }
        if (target >= 0 && !player.tracks[target].active) {
            try { selectEngineTrack(target); } catch (e) { debugLog('warn', 'audio pref: ' + (e && e.message)); }
        }
    }

    /* 0.4.7: the engine sees one track (Orsay cannot list / switch them) but the film has several and the details
       popup chose another one: the same film through the Media Node's ?a=N, from the same second. */
    function applyNodeAudioPreference() {
        var pref = player.card && player.card.audioPref;
        if (!pref || player.audioPrefDone || player.tracks.length >= 2 || player.phase !== 'film') return;
        var ordinal = typeof pref.ordinal === 'number' ? pref.ordinal : 0;
        var meta = (player.card && player.card.audioMeta) || [];
        if (ordinal <= 1 || meta.length < 2 || (player.audioOrdinal || 1) === ordinal || !audioVariantCapable()) return;
        player.audioPrefDone = true;
        var title = '';
        for (var i = 0; i < meta.length; i++) if (meta[i].ordinal === ordinal) title = meta[i].title;
        switchAudioNode(ordinal, title || ('Аудио ' + ordinal));
    }

    /* 0.4.0: RENDERING_START (7) re-reads the tracks; some Orsay firmwares only fill the stream table a moment
       later, so an empty list is read once more. */
    function rereadTracksOnRendering() {
        readEngineTracks();
        var cardRef = player.card;
        if (player.tracks.length) { applyNodeAudioPreference(); return; }
        setTimeout(function () {
            if (!cardRef || player.card !== cardRef || player.phase !== 'film') return;
            if (!player.tracks.length) readEngineTracks();
            applyNodeAudioPreference();
        }, 1500);
    }

    /* Switches the engine's own audio track at the current second; false when the engine refused. */
    function selectEngineTrack(listIndex, quiet) {
        var picked = player.tracks[listIndex];
        if (!picked) return false;
        var ok = true;
        var ret = '-';
        var orsayCall = orsayStreamCaller();
        if (orsayCall) {
            try {
                ret = orsayCall('SetStreamID', 1, picked.index);
                ok = !nativeFailed(ret);
                if (ok) nativeSession.activeTrack = picked.index;
                debugLog('info', 'SetStreamID(1, ' + picked.index + ') = ' + String(ret));
            } catch (e) {
                ok = false;
                ret = clip(errText(e), 60);
                debugLog('error', 'SetStreamID failed: ' + debugStringify(e));
            }
        } else if (nativeSession.kind === 'tizen' && window.webapis && window.webapis.avplay) {
            try {
                window.webapis.avplay.setSelectTrack('AUDIO', picked.index);
                nativeSession.activeTrack = picked.index;
            } catch (e2) { ok = false; ret = clip(errText(e2), 60); }
        } else {
            var video = $('lite-video');
            var audio = video && video.audioTracks ? video.audioTracks : null;
            if (audio) {
                for (var i = 0; i < audio.length; i++) audio[i].enabled = (i === picked.index);
            } else {
                ok = false;
            }
        }
        reportTvDiag('aud_sw', nativeSession.kind + '|engine|' + listIndex + '|ok=' + (ok ? 1 : 0) + '|r=' + String(ret));
        readEngineTracks();
        if (ok && !quiet) toast('Аудио: ' + picked.label);
        return ok;
    }

    /* ── 0.4.7 (TZ 057): «Аудио» in the player — a central popup instead of the strip under the bar ──
       The 0.4.x strip of track pills hung below the 138 px bar and left the screen. Now «Аудио» (pointer) or
       ▼ (remote) opens a centred translucent card over the picture with every voice-over of the film:
       - the engine's own tracks — switched natively at the same second (SetStreamID / setSelectTrack / audioTracks);
       - a single-track engine with several tracks in the metadata — the Media Node's ?a=N: the PC bridge registers
         the same upstream with a=N (bridge/media-variant) and the film reopens on it at the same second;
       - the other ready releases of a torrent title — the other release reopens at the same second.
       A pick applies at once and closes the card. Orsay WebKit 537 has no backdrop-filter (and HTML cannot blur the
       native video plane): the card is a solid translucent plate there, @supports gives the blur to engines that
       have it. Names come from the metadata (cleanTrackTitle: no codecs / kbps). */
    var TRACK_VISIBLE = 6;
    var trackModal = { options: [], nodes: [], index: 0, top: 0 };

    function renderTrackStatus() {
        var badge = $('lite-player-audio');
        var hint = $('lite-player-hint');
        if (!badge || !hint) return;
        if (player.phase !== 'film') {
            hide(badge);
            setText(hint, 'Реклама · Назад — выход');
            return;
        }
        var options = playerAudioOptions();
        var active = null;
        for (var i = 0; i < options.length; i++) if (options[i].active) { active = options[i]; break; }
        setText(badge, 'Аудио' + (active && active.short ? ': ' + clip(active.short, 22) : '') + (options.length > 1 ? ' (' + options.length + ')' : ''));
        show(badge);
        setText(hint, 'OK — пауза · ← → — перемотка · ▲ — точная · ▼ — озвучка · Назад — выход');
    }

    function isGenericTrackLabel(label) {
        var text = String(label == null ? '' : label).replace(/^\s+|\s+$/g, '');
        if (!text || /^Аудио \d+/.test(text)) return true;
        /* 0.4.15: an engine label that is only a language (Russian, English, und, RUS) or a track number */
        if (/^[A-Za-z]{2,3}$/.test(text) || /^(?:audio|track|stream)\s*\d*$/i.test(text)) return true;
        if (/^(?:undetermined|undefined|unknown|russian|english|ukrainian|русский|английский|украинский)$/i.test(text)) return true;
        var lower = text.toLowerCase();
        for (var key in ORSAY_LANGS) {
            if (Object.prototype.hasOwnProperty.call(ORSAY_LANGS, key) && String(ORSAY_LANGS[key]).toLowerCase() === lower) return true;
        }
        return false;
    }

    /* metadata tracks in the order the running stream plays them (?a=N puts track N first) */
    function metaInPlayOrder(meta, ordinal) {
        if (!(ordinal > 1)) return meta.slice(0);
        var first = [];
        var rest = [];
        for (var i = 0; i < meta.length; i++) {
            if (meta[i].ordinal === ordinal) first.push(meta[i]); else rest.push(meta[i]);
        }
        return first.length ? first.concat(rest) : meta.slice(0);
    }

    function audioVariantCapable() {
        var url = player.baseStreamUrl || (player.stream && player.stream.url) || '';
        if (!url) return false;
        if (BRIDGE && bridgeMediaId(url)) return true;
        return /\/stream\/[^\/?#]+(?:[?#]|$)/.test(url);
    }

    function withAudioParam(url, ordinal) {
        var hashAt = url.indexOf('#');
        var base = hashAt >= 0 ? url.slice(0, hashAt) : url;
        var queryAt = base.indexOf('?');
        var path = queryAt >= 0 ? base.slice(0, queryAt) : base;
        var params = queryAt >= 0 ? base.slice(queryAt + 1).split('&') : [];
        var kept = [];
        for (var i = 0; i < params.length; i++) if (params[i] && params[i].split('=')[0] !== 'a') kept.push(params[i]);
        if (ordinal > 1) kept.push('a=' + ordinal);
        return path + (kept.length ? '?' + kept.join('&') : '');
    }

    function releaseMetaText(source) {
        var meta = [];
        var code = langOf(source);
        meta.push(code === 'und' ? 'UND' : String(code).toUpperCase());
        if (source.seeders !== undefined && source.seeders !== null) meta.push(seedsText(source.seeders));
        var size = formatSize(source.size_bytes);
        if (size) meta.push(size);
        return meta.join(' · ');
    }

    /* metadata of the film's audio tracks: ordinal = the Media Node's a=N (torrent index / catalog track_index + 1) */
    function playerAudioMeta(isTorrent, release) {
        var out = [];
        var tracks = isTorrent ? ((release && release.audio_tracks) || []) : (det.catalogAudio || []);
        for (var i = 0; i < tracks.length; i++) {
            var tr = tracks[i] || {};
            var ordinal = isTorrent ? tr.index : (typeof tr.track_index === 'number' ? tr.track_index + 1 : 0);
            if (typeof ordinal !== 'number' || ordinal < 1 || ordinal !== Math.floor(ordinal)) continue;
            var lang = trackLangCode(tr);
            out.push({ ordinal: ordinal, title: cleanTrackTitle(tr.title, lang, ordinal), lang: lang ? lang.toUpperCase() : '' });
        }
        return out;
    }

    function playerAudioOptions() {
        var out = [];
        var card = player.card || {};
        var meta = card.audioMeta || [];
        var engine = player.tracks || [];
        var ordinal = player.audioOrdinal || 1;
        var ordered = metaInPlayOrder(meta, ordinal);
        var i;
        if (engine.length >= 2) {
            /* 0.4.15: engine track i is metadata track i in play order even when the engine lists fewer tracks
               (an Orsay sees 16 of 20): a generic engine label takes the real voice-over name */
            for (i = 0; i < engine.length; i++) {
                var m = i < ordered.length ? ordered[i] : null;
                var label = m && m.title && isGenericTrackLabel(engine[i].label) ? m.title : engine[i].label;
                out.push({ kind: 'engine', listIndex: i, title: label, short: label, meta: m ? m.lang : '', active: !!engine[i].active });
            }
            /* the tracks the engine does not list are reached through the Media Node's ?a=N */
            if (ordered.length > engine.length && audioVariantCapable()) {
                for (i = engine.length; i < ordered.length; i++) {
                    out.push({ kind: 'node', ordinal: ordered[i].ordinal, title: ordered[i].title, short: ordered[i].title, meta: ordered[i].lang, active: false });
                }
            }
        } else if (meta.length >= 2 && audioVariantCapable()) {
            for (i = 0; i < meta.length; i++) {
                out.push({ kind: 'node', ordinal: meta[i].ordinal, title: meta[i].title, short: meta[i].title, meta: meta[i].lang, active: meta[i].ordinal === ordinal });
            }
        } else if (meta.length || engine.length) {
            var one = meta.length ? meta[0].title : engine[0].label;
            out.push({ kind: 'none', title: one, short: one, meta: meta.length ? meta[0].lang : '', active: true });
        }
        var releases = card.releases || [];
        var currentId = card.play && card.play.sourceId;
        if (releases.length >= 2) {
            for (i = 0; i < releases.length; i++) {
                var s = releases[i];
                if (!s || !s.source_id) continue;
                var isCurrent = s.source_id === currentId;
                if (isCurrent && out.length) continue;
                out.push({ kind: isCurrent ? 'none' : 'source', source: s, title: voiceNameOf(s) + ' — ' + qualityLabel(s), short: voiceNameOf(s),
                    meta: isCurrent ? 'Сейчас' : releaseMetaText(s), active: isCurrent });
            }
        }
        if (!out.length) out.push({ kind: 'none', title: 'Встроенная звуковая дорожка', short: '', meta: 'Других дорожек у этого файла нет', active: true });
        return out;
    }

    function openTrackModal() {
        if (player.phase !== 'film' || player.problem || !player.card) { showBar(); return; }
        if (player.scrubbing) scrubEnd();
        if (seekSeries.pending) seekCommitSeries();
        readEngineTracks();
        trackModal.options = playerAudioOptions();
        trackModal.index = 0;
        for (var i = 0; i < trackModal.options.length; i++) if (trackModal.options[i].active) { trackModal.index = i; break; }
        trackModal.top = 0;
        player.trackOpen = true;
        renderTrackModal();
        showBar();
        reportTvDiag('aud_menu', nativeSession.kind + '|n=' + trackModal.options.length + '|eng=' + player.tracks.length);
    }

    function closeTrackModal() {
        player.trackOpen = false;
        renderTrackModal();
        showBar();
    }

    function renderTrackModal() {
        var modal = $('lite-track-modal');
        var list = $('lite-track-list');
        if (!modal || !list) return;
        if (!player.trackOpen) { hide(modal); return; }
        var options = trackModal.options;
        var count = options.length;
        if (trackModal.index >= count) trackModal.index = count - 1;
        if (trackModal.index < 0) trackModal.index = 0;
        if (trackModal.index < trackModal.top) trackModal.top = trackModal.index;
        if (trackModal.index >= trackModal.top + TRACK_VISIBLE) trackModal.top = trackModal.index - TRACK_VISIBLE + 1;
        list.innerHTML = '';
        trackModal.nodes = [];
        var end = Math.min(count, trackModal.top + TRACK_VISIBLE);
        for (var i = trackModal.top; i < end; i++) {
            var option = options[i];
            var item = el('div', 'lite-track-item' + (option.active ? ' is-active' : '') + (i === trackModal.index ? ' is-focused' : ''));
            item.appendChild(el('span', 'lite-track-name', clip(option.title, 44)));
            if (option.meta) item.appendChild(el('span', 'lite-track-meta', clip(option.meta, 30)));
            item.liteTrackIndex = i;
            list.appendChild(item);
            trackModal.nodes.push(item);
        }
        setText($('lite-track-more'), count > TRACK_VISIBLE ? (trackModal.index + 1) + ' из ' + count : '');
        var card = $('lite-track-card');
        if (card) card.style.top = Math.max(40, Math.round((720 - (138 + (end - trackModal.top) * 60)) / 2)) + 'px';
        show(modal);
    }

    function focusTrackItem(index) {
        trackModal.index = index;
        for (var i = 0; i < trackModal.nodes.length; i++) {
            if (trackModal.nodes[i].liteTrackIndex === index) addClass(trackModal.nodes[i], 'is-focused');
            else removeClass(trackModal.nodes[i], 'is-focused');
        }
    }

    function onTrackModalKey(action) {
        if (action === 'up') { if (trackModal.index > 0) { trackModal.index -= 1; renderTrackModal(); } return true; }
        if (action === 'down') { if (trackModal.index < trackModal.options.length - 1) { trackModal.index += 1; renderTrackModal(); } return true; }
        if (action === 'select' || action === 'playpause') { chooseTrackOption(trackModal.options[trackModal.index]); return true; }
        if (action === 'back' || action === 'left' || action === 'right' || action === 'stop') { closeTrackModal(); return true; }
        return true;
    }

    /* A pick applies at once, at the current second, and the card folds away. */
    function chooseTrackOption(option) {
        closeTrackModal();
        if (!option) return;
        if (option.active || option.kind === 'none') { toast('Аудио: ' + clip(option.title, 60)); return; }
        if (option.kind === 'engine') { switchAudioEngine(option); return; }
        if (option.kind === 'node') { switchAudioNode(option.ordinal, option.title); return; }
        if (option.kind === 'source') switchAudioSource(option.source, option.title);
    }

    function switchAudioEngine(option) {
        if (selectEngineTrack(option.listIndex, false)) { renderTrackStatus(); return; }
        /* the engine refused: the same track through the Media Node's ?a=N, reopened at the same second */
        var card = player.card || {};
        var meta = metaInPlayOrder(card.audioMeta || [], player.audioOrdinal || 1);
        var same = option.listIndex < meta.length ? meta[option.listIndex] : null;
        if (same && audioVariantCapable()) switchAudioNode(same.ordinal, option.title);
        else toast('Телевизор не переключил дорожку');
    }

    function beginAudioSwitch(title) {
        player.audioSwitching = true;
        clearTimeout(seekSeries.timer);
        seekSeries.pending = false;
        hideSeekOsd();
        toast('Аудио: ' + clip(title || '', 60) + ' — переключаем');
    }

    function failAudioSwitch(reason) {
        player.audioSwitching = false;
        reportTvDiag('aud_sw_err', clip(String(reason || '?'), 80));
        playerMessage('');
        toast('Не удалось переключить озвучку');
    }

    function switchAudioNode(ordinal, title) {
        var at = player.currentTime || 0;
        var base = player.baseStreamUrl || (player.stream && player.stream.url) || '';
        if (!base) { failAudioSwitch('node-no-url'); return; }
        beginAudioSwitch(title);
        var id = player.loadId;
        var done = function (url) {
            if (id !== player.loadId || !player.card) return;
            reportTvDiag('aud_sw', nativeSession.kind + '|node|a=' + ordinal + '|at=' + Math.round(at));
            player.audioOrdinal = ordinal;
            restartFilmAt({ url: url, sessionId: player.sessionId, expiresAt: (player.stream && player.stream.expiresAt) || 0 }, at);
        };
        var mediaId = BRIDGE ? bridgeMediaId(base) : null;
        if (mediaId) {
            api.bridgeMediaVariant(mediaId, ordinal).then(function (data) {
                if (id !== player.loadId) return;
                if (data && data.video_url) done(data.video_url); else failAudioSwitch('variant-empty');
            }, function (err) { if (id === player.loadId) failAudioSwitch('variant:' + ((err && err.status) || '?')); });
        } else {
            done(withAudioParam(base, ordinal));
        }
    }

    function switchAudioSource(source, title) {
        var card = player.card;
        if (!card || !card.play || !source || !source.source_id) return;
        var at = player.currentTime || 0;
        beginAudioSwitch(title);
        var id = player.loadId;
        var play = { src: card.play.src, kind: card.play.kind, id: card.play.id, sourceId: source.source_id, pick: card.play.pick };
        endSession();
        resolveStream(play).then(function (stream) {
            if (id !== player.loadId || player.card !== card) {
                if (stream && stream.sessionId) api.stopPlayback(stream.sessionId)['catch'](function () {});
                return;
            }
            if (!stream || !stream.url) { failAudioSwitch('source-empty'); return; }
            reportTvDiag('aud_sw', nativeSession.kind + '|source|at=' + Math.round(at));
            card.play.sourceId = source.source_id;
            card.release = source;
            card.audioMeta = playerAudioMeta(true, source);
            card.audioPref = null;
            player.audioOrdinal = 1;
            player.baseStreamUrl = stream.url;
            restartFilmAt(stream, at);
        }, function (error) {
            if (id === player.loadId) failAudioSwitch('source:' + ((error && error.status) || '?'));
        });
    }

    /* The same film reopened on another stream (?a=N variant / another release) at the same second: the film
       stage again (bytes probe + engine open, no intro / pre-roll); the jump follows the first frame. */
    /* the playback session of a resolved stream: its id + the heartbeat (the concurrent-stream limit counts it) */
    function adoptStreamSession(stream) {
        if (!stream || !stream.sessionId) return;
        clearInterval(player.heartbeat);
        player.sessionId = stream.sessionId;
        var every = (stream.heartbeat > 0 ? stream.heartbeat : 30) * 1000;
        player.heartbeat = setInterval(function () {
            /* 0.4.9: a lapsed lease is renewed by the next reconnect (a fresh ticket at once), never a closed film */
            if (player.sessionId) api.heartbeat(player.sessionId).then(function (result) {
                if (result && result.ok === false) StreamRecovery.leaseLost();
            }, function () {});
        }, every);
    }

    /* 0.4.9 (TZ playback-resilience-all-players): StreamRecovery, the film never closes silently in the middle.
       Every engine (HTML5 <video>, Tizen AVPlay, webOS, Orsay SEF / plugin, NetCast) reports a dropped media
       connection as a premature 'ended', an error or a frozen clock.  After the first frame of the film:
       - a premature end (ended_early: more than STREAM_RECOVERY_MARGIN_S before the known duration) never calls
         closePlayer();
       - errors and stalls (clock frozen STREAM_RECOVERY_STALL_MS while not paused / seeking) reopen the film at
         the same second with the same voice through restartFilmAt(); from the 2nd attempt (or after a lapsed
         lease, an expired ticket, or a Media Node 401/403) the old lease is finished first and a fresh ticket is asked;
       - backoff 1-2-4-8-15-30 s, at most 6 attempts per 15 min, a fresh budget after 2 min of healthy play;
       - a damaged spot that fails again and again is stepped over (+10 s) instead of looping on it.
       Before the first frame of a viewer's launch the existing start rescue (engine fallback) stays in charge. */
    var STREAM_RECOVERY_MARGIN_S = 45;
    var STREAM_TOKEN_REFRESH_MARGIN_MS = 60000;
    var STREAM_RECOVERY_STALL_MS = 45000;
    var STREAM_RECOVERY_TICK_MS = 2000;
    var STREAM_RECOVERY_MAX = 6;
    var STREAM_RECOVERY_WINDOW_MS = 900000;
    var STREAM_RECOVERY_HEALTHY_MS = 120000;
    var STREAM_RECOVERY_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
    function isStreamTokenExpired(stream, nowMs) {
        var exp = stream && Number(stream.expiresAt) || 0;
        if (!(exp > 0)) return false;
        var current = typeof nowMs === 'number' ? nowMs : new Date().getTime();
        return current >= exp - STREAM_TOKEN_REFRESH_MARGIN_MS;
    }
    var StreamRecovery = (function () {
        var st = { attempts: [], timer: null, watch: null, pending: false, active: false, lastPos: -1, movedAt: 0,
                   armedAt: 0, resumeAt: -1, stuck: 0, leaseLost: false, giveUp: false };
        function now() { return new Date().getTime(); }
        function clock() {
            var t = Number(player.engineTime);
            if (!(t >= 0)) t = Number(player.currentTime) || 0;
            return t;
        }
        function stopWatch() { if (st.watch) { clearInterval(st.watch); st.watch = null; } }
        function reset() {
            if (st.timer) { clearTimeout(st.timer); st.timer = null; }
            stopWatch();
            st.attempts = []; st.pending = false; st.active = false; st.lastPos = -1; st.movedAt = 0; st.armedAt = 0;
            st.resumeAt = -1; st.stuck = 0; st.leaseLost = false; st.giveUp = false;
        }
        function expectedFilmDuration() {
            /* 0.4.16: guard against missing (0), stale pre-roll (< 120 s on a >= 10 min title), or broken MKV
               duration smaller than current playback time so a mid-movie drop never closes the player. */
            var d = Number(player.duration) || 0, t = Number(player.currentTime) || 0;
            var rt = player.card && Number(player.card.runtime) > 0 ? Number(player.card.runtime) * 60 : 0;
            var bogus = !(d > 0) || d < t - 5 || (d < 120 && rt >= 600);
            if (!bogus) return d;
            if (rt > 0) return rt;
            return 0;
        }
        function endedEarly() {
            var d = expectedFilmDuration(), t = Number(player.currentTime) || 0;
            if (d > 0) return t < d - STREAM_RECOVERY_MARGIN_S;
            return t >= 1 || isStreamTokenExpired(player.stream, now());
        }
        function nextDelay() {
            var t = now(), kept = [], i;
            for (i = 0; i < st.attempts.length; i++) if (t - st.attempts[i] < STREAM_RECOVERY_WINDOW_MS) kept.push(st.attempts[i]);
            st.attempts = kept;
            if (kept.length >= STREAM_RECOVERY_MAX) return -1;
            var delay = STREAM_RECOVERY_BACKOFF_MS[Math.min(kept.length, STREAM_RECOVERY_BACKOFF_MS.length - 1)];
            st.attempts.push(t);
            return delay;
        }
        function resumePoint() {
            var at = Number(player.currentTime) || 0;
            if (at < 1 && st.active && st.resumeAt >= 0) at = st.resumeAt;   /* failed before the reopened film's first frame */
            var target = Math.max(0, at - 3);
            if (st.resumeAt > 0 && Math.abs(at - st.resumeAt) <= 5) {
                st.stuck += 1;   /* the last reconnect did not get past this spot */
                if (st.stuck >= 2) target = st.resumeAt + 10;
            } else {
                st.stuck = 0;
            }
            var d = expectedFilmDuration();
            if (d > 0 && target > d - 1) target = Math.max(0, d - 1);
            return Math.floor(target);
        }
        function voice(stream, done) {
            var ordinal = player.audioOrdinal;
            if (!(ordinal > 0) || !audioVariantCapable()) { done(stream); return; }
            var mediaId = BRIDGE ? bridgeMediaId(stream.url) : null;
            if (mediaId) {
                api.bridgeMediaVariant(mediaId, ordinal).then(function (data) {
                    done(data && data.video_url ? { url: data.video_url, sessionId: stream.sessionId, heartbeat: stream.heartbeat, expiresAt: stream.expiresAt || 0 } : stream);
                }, function () { done(stream); });
                return;
            }
            done({ url: withAudioParam(stream.url, ordinal), sessionId: stream.sessionId, heartbeat: stream.heartbeat, expiresAt: stream.expiresAt || 0 });
        }
        function obtain(refresh, ok, fail) {
            var card = player.card, old = player.sessionId;
            function askFresh() {
                function ask() {
                    resolveStream(card.play).then(function (stream) {
                        if (!stream || !stream.url) { fail(new Error('no stream')); return; }
                        player.baseStreamUrl = stream.url;
                        adoptStreamSession(stream);
                        st.leaseLost = false;
                        voice(stream, ok);
                    }, fail);
                }
                if (old) {
                    /* finish the old lease first: the server never counts the reconnect as a second stream */
                    clearInterval(player.heartbeat);
                    player.sessionId = null;
                    api.stopPlayback(old).then(ask, ask);
                } else {
                    ask();
                }
            }
            if (!refresh && player.stream && player.stream.url) {
                /* 0.4.16: even when the TV clock is skewed, ask the PC bridge if the Media Node rejected
                   this media_id with 401/403 so an expired ticket is replaced on attempt #1. */
                var mediaId = BRIDGE && typeof bridgeMediaId === 'function' ? bridgeMediaId(player.stream.url) : '';
                if (mediaId && api && typeof api.bridgeWarmStatus === 'function') {
                    api.bridgeWarmStatus(mediaId).then(function (info) {
                        var code = info && (Number(info.upstream_status) || Number(info.status) || 0);
                        if (code === 401 || code === 403) {
                            reportTvDiag('rec_auth', 'http_' + code);
                            askFresh();
                        } else {
                            ok(player.stream);
                        }
                    }, function () { ok(player.stream); });
                    return;
                }
                ok(player.stream);
                return;
            }
            askFresh();
        }
        function recover(reason) {
            if (!player.card || player.phase !== 'film') return false;
            if (st.giveUp) return false;   /* the viewer sees the problem screen; «Повторить» starts afresh */
            if (!player.firstFrame && !st.active) return false;   /* a viewer's launch: the start rescue decides */
            if (st.pending) return true;
            var delay = nextDelay();
            if (delay < 0) {
                reportTvDiag('rec_give_up', String(reason) + '|n=' + st.attempts.length);
                st.active = false; st.giveUp = true;
                return false;
            }
            var tokenExpired = isStreamTokenExpired(player.stream, now());
            var at = resumePoint(), id = player.loadId, refresh = st.attempts.length >= 2 || st.leaseLost || tokenExpired;
            st.pending = true; st.active = true; st.resumeAt = at;
            stopWatch();
            reportTvDiag('rec', String(reason) + '|at=' + at + '|n=' + st.attempts.length + '|d=' + delay + (refresh ? '|fresh' : '') + (tokenExpired ? '|exp' : ''));
            stageMessage('Связь прервалась — переподключаемся…', 'film_reconnect');
            st.timer = setTimeout(function () {
                st.timer = null;
                if (id !== player.loadId || !player.card) { st.pending = false; return; }
                obtain(refresh, function (stream) {
                    st.pending = false;
                    if (id !== player.loadId || !player.card) return;
                    player.stream = stream;
                    restartFilmAt(stream, at);
                }, function (err) {
                    st.pending = false;
                    if (id !== player.loadId || !player.card) return;
                    reportTvDiag('rec_fail', String(err && (err.status || err.message) || err));
                    var status = err && err.status;
                    if (status === 400 || status === 401 || status === 403 || status === 404 || status === 410 || status === 422) {
                        st.active = false; st.giveUp = true;   /* signed out / no access / gone: no point retrying */
                    }
                    if (!recover('reconnect_failed')) playerProblem('error', err);
                });
            }, delay);
            return true;
        }
        function tick() {
            if (!player.card || player.phase !== 'film' || !player.firstFrame) { stopWatch(); return; }
            var t = now(), pos = clock();
            if (st.armedAt && t - st.armedAt >= STREAM_RECOVERY_HEALTHY_MS && st.attempts.length) { st.attempts = []; st.stuck = 0; st.active = false; }
            if (player.paused || player.audioSwitching || st.pending || (typeof seekCtl !== 'undefined' && (seekCtl.busy || (seekCtl.holdTarget >= 0 && t < seekCtl.holdUntil)))) {
                st.movedAt = t; st.lastPos = pos; return;
            }
            if (st.lastPos < 0 || Math.abs(pos - st.lastPos) > 0.3) { st.movedAt = t; st.lastPos = pos; return; }
            if (t - st.movedAt >= STREAM_RECOVERY_STALL_MS) recover('stall');
        }
        function armed() {
            /* the film (or a reconnect of it) shows its first frame */
            stopWatch();
            st.armedAt = now(); st.movedAt = st.armedAt; st.lastPos = -1;
            st.watch = setInterval(tick, STREAM_RECOVERY_TICK_MS);
        }
        return {
            reset: reset,
            armed: armed,
            tick: tick,
            recover: recover,
            endedEarly: endedEarly,
            leaseLost: function () { st.leaseLost = true; },
            ended: function () { return player.firstFrame && endedEarly() ? recover('ended_early') : false; },
            problem: function (kind) { return recover(kind || 'error'); },
            state: function () { return st; }
        };
    })();

    function restartFilmAt(stream, at) {
        if (!player.card || !stream || !stream.url) return;
        var id = ++player.loadId;
        clearStall();
        clearTimeout(player.filmNoticeTimer);
        player.filmNoticeTimer = null;
        cancelFilmProbe();
        detachVideo(true, IS_ORSAY || IS_TIZEN, true);
        if (stream.sessionId && stream.sessionId !== player.sessionId) adoptStreamSession(stream);
        player.problem = false;
        player.firstFrame = false;
        player.ready = false;
        player.opened = true;
        player.phase = 'film';
        player.stream = stream;
        player.streamDone = true;
        player.streamError = null;
        player.filmBytesReady = false;
        player.probeTimedOut = false;
        player.probeFirstAt = 0;
        player.filmWaitSince = 0;
        player.filmWaiting = false;
        player.audioPrefDone = true;
        player.audioSwitching = true;
        player.resumeAt = at > 0 ? at : 0;
        startFilmStage(id);
    }

    /* after the first frame of the reopened film: back to the second the audio switch started at */
    function resumeAfterSwitch() {
        var at = player.resumeAt;
        var id = player.loadId;
        player.resumeAt = -1;
        player.audioSwitching = false;
        playerMessage('');
        if (!(at > SEEK_MIN_DELTA)) return;
        seekCtl.holdTarget = at;
        seekCtl.holdUntil = new Date().getTime() + SEEK_HOLD_MAX_MS;
        var tries = 0;
        var attempt = function () {
            if (id !== player.loadId || player.phase !== 'film') return;
            tries += 1;
            refreshDuration();
            if (seekTo(at, 'resume')) return;
            if (tries < RESUME_SEEK_TRIES) setTimeout(attempt, RESUME_SEEK_DELAY_MS);
            else toast('Не удалось вернуться к ' + formatTime(at));
        };
        setTimeout(attempt, RESUME_SEEK_DELAY_MS);
    }

    function engineBusy() {
        if (nativeSession.kind !== 'html5') return true;
        var video = $('lite-video');
        return !!(video && video.getAttribute && video.getAttribute('src'));
    }

    function noop() {}

    function clearEngineTimers() {
        clearTimeout(player.openTimer);
        player.openTimer = null;
        clearTimeout(player.rescueTimer);
        player.rescueTimer = null;
        clearTimeout(player.echoTimer);
        player.echoTimer = null;
    }

    function videoHasSource(video) {
        return !!(video && video.getAttribute && video.getAttribute('src'));
    }

    /* ROOT CAUSE of «9 -> 12 -> no frame» on Orsay (v8 SEF, v9/v10 AVPlay): every engine switch ran
       video.pause() + video.removeAttribute('src') + video.load() on the sourceless <video id="lite-video">.
       In WebKit 537 both pause() on an empty element and load() run the media load algorithm, which creates
       the platform MediaPlayer; on Maple that is Samsung's hardware player. It was created right before
       AVPlay/SEF opened the stream, so the native player demuxed (9), buffered (12) and reached STARTED
       (status 4) but never got the decoders: no RENDERING_START (7), no clock (14) and, on teardown,
       RENDER_ERROR 6:2 + 6:3 (video + audio decoder never initialised). Lampa has no <video> at all in
       Orsay mode. A sourceless element is now left alone; a used one on Orsay is swapped for a fresh clone
       instead of load(), so no WebKit player stays behind. */
    function releaseHtml5Video(video) {
        if (!videoHasSource(video)) return;
        try { video.pause(); } catch (e0) {}
        try { video.removeAttribute('src'); } catch (e1) {}
        if (IS_ORSAY) { recycleOrsayVideo(video); return; }
        try { video.load(); } catch (e2) {}
    }

    function recycleOrsayVideo(video) {
        var parent = video && video.parentNode;
        if (!parent) return;
        try {
            var fresh = video.cloneNode(false);
            fresh.removeAttribute('src');
            fresh.setAttribute('preload', 'none');
            parent.replaceChild(fresh, video);
            bindVideo();
            reportTvDiag('v_recycle', player.phase);
        } catch (e) {}
    }

    /* Callbacks are detached before destroy()/Close()/Stop(): a released engine must not drive the next stage. */
    function muteNativeCallbacks() {
        if (nativeSession.kind === 'orsay' && nativeSession.av) { try { nativeSession.av.onEvent = noop; } catch (e0) {} }
        if (nativeSession.sef) { try { nativeSession.sef.OnEvent = noop; } catch (e1) {} }
        var pl = nativeSession.pl;
        if (pl) {
            var names = ['OnStreamInfoReady', 'OnRenderingComplete', 'OnCurrentPlayTime', 'OnBufferingStart', 'OnBufferingComplete',
                'OnConnectionFailed', 'OnNetworkDisconnected', 'OnRenderError', 'OnStreamNotFound'];
            for (var i = 0; i < names.length; i++) { try { pl[names[i]] = noop; } catch (e2) {} }
        }
    }

    /* 0.3.7 (F5) reused AVPlay: a clean stage hand-over (intro -> pre-roll -> film) only stop()s the Orsay AVPlay and
       keeps the instance (and its <object>) for the next stage's open(); destroy() + getAVPlay() + init() are skipped.
       Anything else (close, error, another engine, a failed reuse) drops it. ?orsayreuse=0 turns it off. */
    var orsayKeep = null;

    function dropOrsayKeep(why) {
        if (!orsayKeep) return;
        var kept = orsayKeep;
        orsayKeep = null;
        try { kept.av.onEvent = noop; } catch (e0) {}
        try { kept.av.destroy(); } catch (e1) {}
        reportTvDiag('av_reuse', 'drop|' + why);
    }

    function engineDetach(stopStream, keepNativeUi, reuse, keepHost) {
        var kind = nativeSession.kind;
        player.engineSeq += 1;
        clearEngineTimers();
        clearStall();
        if (engineBusy()) {
            player.lastReleaseAt = Date.now();
            /* v15: clean = the stage rendered (7), saw no error event (1-4, 6) and is stopped on purpose. */
            player.lastReleaseClean = !!(stopStream && player.firstFrame && !/(^|,)[12346](\*\d+)?(,|$)/.test(nativeSession.trail || ''));
        }
        var keepAv = !!(reuse && stopStream && ORSAY_REUSE && !player.reuseOff && IS_ORSAY && kind === 'orsay' && nativeSession.av && player.lastReleaseClean);
        if (!keepHost) dropOrsayKeep(reuse ? 'unclean' : 'detach');
        if (kind !== 'html5' && kind !== 'tizen') {
            player.nativeReleasedAt = Date.now();
            reportTvDiag('rel', kind + '|' + (nativeSession.phase || player.phase) + '|ev=' + (nativeSession.trail || '-'));
        }
        muteNativeCallbacks();
        if (keepAv) {
            try { nativeSession.av.stop(); } catch (e0) {}
            orsayKeep = { av: nativeSession.av, plugin: nativeSession.plugin, at: Date.now(), from: nativeSession.phase || player.phase };
            reportTvDiag('av_reuse', 'keep|' + orsayKeep.from);
        } else if ((kind === 'orsay' || kind === 'orsay-sdk') && nativeSession.av) {
            if (stopStream) { try { nativeSession.av.stop(); } catch (e1) {} }
            try { nativeSession.av.destroy(); } catch (e2) {}
        } else if (kind === 'orsay-sef' && nativeSession.sef) {
            try { nativeSession.sef.Execute('Stop'); } catch (e3) {}
            try { nativeSession.sef.Close(); } catch (e4) {}
        } else if (kind === 'orsay-player' && nativeSession.pl) {
            try { nativeSession.pl.Stop(); } catch (e5) {}
        } else if (kind === 'tizen' && window.webapis && window.webapis.avplay) {
            try { window.webapis.avplay.stop(); } catch (e6) {}
            try { window.webapis.avplay.close(); } catch (e7) {}
        }
        if (kind !== 'html5') debugLog('info', 'released ' + kind);
        nativeSession.kind = 'html5';
        nativeSession.av = null;
        nativeSession.plugin = null;
        nativeSession.sef = null;
        nativeSession.pl = null;
        nativeSession.activeTrack = 0;
        nativeSession.trail = '';
        nativeSession.openedAt = 0;
        nativeSession.tracksLogged = false;
        /* 0.3.6: lite-native-plane stays across intro -> pre-roll -> film (no transparent-to-black flash on the seam);
           it is removed only by closePlayer(), openHtml5Fallback(), the problem screen and the API stop(). */
        if (!keepNativeUi) setEngineLabel('');
        var host = $('lite-native-host');
        if (host && !keepAv && !keepHost) host.innerHTML = '';
        var video = $('lite-video');
        if (video) {
            if (keepNativeUi || IS_ORSAY || IS_TIZEN) hide(video); else show(video);
            releaseHtml5Video(video);
        }
        player.paused = true;
        player.currentTime = 0;
        player.duration = 0;
        player.tracks = [];
        player.trackOpen = false;
        seekReset();
        renderTrackModal();
        renderTrackStatus();
    }

    function enginePlayPause(force) {
        var wantPlay = force === 'play' || (force !== 'pause' && player.paused);
        if ((nativeSession.kind === 'orsay' || nativeSession.kind === 'orsay-sdk') && nativeSession.av) {
            try {
                if (wantPlay) {
                    if (String(nativeSession.av.status) === '5' && nativeSession.av.resume) nativeSession.av.resume();
                    else nativeSession.av.play(function () {}, function () {});
                    player.paused = false;
                } else {
                    nativeSession.av.pause();
                    player.paused = true;
                }
            } catch (e) {}
            updateProgress();
            showBar();
            return;
        }
        if (nativeSession.kind === 'orsay-sef' && nativeSession.sef) {
            try {
                nativeSession.sef.Execute(wantPlay ? 'Resume' : 'Pause');
                player.paused = !wantPlay;
            } catch (eSef) {}
            updateProgress();
            showBar();
            return;
        }
        if (nativeSession.kind === 'orsay-player' && nativeSession.pl) {
            try {
                if (wantPlay) nativeSession.pl.Resume();
                else nativeSession.pl.Pause();
                player.paused = !wantPlay;
            } catch (ePl) {}
            updateProgress();
            showBar();
            return;
        }
        if (nativeSession.kind === 'tizen' && window.webapis && window.webapis.avplay) {
            try {
                if (wantPlay) { window.webapis.avplay.play(); player.paused = false; }
                else { window.webapis.avplay.pause(); player.paused = true; }
            } catch (e2) {}
            updateProgress();
            showBar();
            return;
        }
        var video = $('lite-video');
        /* Orsay: play()/pause() on a sourceless <video> would create the WebKit (hardware) media player. */
        if (IS_ORSAY && !videoHasSource(video)) { updateProgress(); showBar(); return; }
        try {
            if (wantPlay) {
                var started = video.play();
                if (started && typeof started.then === 'function') started.then(null, function () {});
                player.paused = false;
            } else {
                video.pause();
                player.paused = true;
            }
        } catch (e3) {}
        updateProgress();
        showBar();
    }

    /* ── 0.4.7 (TZ 057): seeking in the native decoder ──
       Stage 0, bridge.diag of a real Orsay (Player 0.4.6, AVPlay through webapis): every ← / → / FF / RW ended in
       seek_err orsay|:'null' is not an object (evaluating 'iCurrentPlayTime.millisecond').
       webapis.avplay.jumpForward()/jumpBackward() read the private iCurrentPlayTime that only webapis' own onEvent
       fills; tv-lite replaced av.onEvent, so the wrapper threw, the throw skipped the plugin fallback of the same
       try and neither the picture nor the HUD moved. Now:
       - the clock (14) and stream info (9) events also reach webapis' original handler (orsayForwardEvent);
       - every method runs in its own try: the player plugin Execute('JumpForward'|'JumpBackward', s) first (a
         synchronous answer), then the webapis wrapper; a method that never lands is skipped for the rest of the film;
       - one jump at a time: a newer target replaces the queued one and the next jump starts from the position the
         decoder confirmed (Orsay jumps are relative and the player refuses a jump while one is buffering);
       - SeekHold: the timeline keeps the target until the decoder clock gets there (or SEEK_HOLD_MAX_MS);
       - every jump is logged (seek / seek_ok / seek_miss / seek_q) for ?debug=1 and bridge.diag. */
    var SEEK_STEPS = [10, 30, 60, 180, 300];
    var SEEK_LEVEL_PRESSES = 3;
    var SEEK_SERIES_MS = 700;
    var SEEK_COMMIT_MS = 650;
    var SEEK_CONFIRM_MS = 9000;
    var SEEK_CONFIRM_MAX_MS = 45000;
    var SEEK_HOLD_MAX_MS = 20000;
    var SEEK_TOLERANCE = 12;
    var SEEK_MIN_DELTA = 2;
    var SEEK_DIAG_MAX = 40;
    var RESUME_SEEK_DELAY_MS = 1200;
    var RESUME_SEEK_TRIES = 3;
    var seekCtl = { busy: false, target: -1, from: 0, queued: -1, sentAt: 0, method: '', via: '', buffering: false, sawBuffering: false, retried: false, timer: null, holdTarget: -1, holdUntil: 0 };
    var seekSeries = { dir: 0, count: 0, last: 0, pending: false, target: 0, delta: 0, timer: null, osdTimer: null };
    /* 0.4.15: soft seek recovery. A jump the Orsay / Tizen engine refuses (JumpForward fails while a cold Range
       of a heavy file buffers) or one that never lands no longer leaves a frozen film: the running stream is
       reopened at the target second through restartFilmAt (the audio-switch path: no intro, no pre-roll, no ad
       counters), at most SEEK_RECOVER_MAX times per seek gesture and never twice within SEEK_RECOVER_GAP_MS. */
    var SEEK_RECOVER_MAX = 2;
    var SEEK_RECOVER_GAP_MS = 4000;
    var seekRecover = { gesture: 0, owner: -1, count: 0, at: 0, active: false };

    function seekRecoverReset() {
        seekRecover.gesture = 0;
        seekRecover.owner = -1;
        seekRecover.count = 0;
        seekRecover.at = 0;
        seekRecover.active = false;
    }

    /* a viewer's seek of the running film on a native engine (a plain resume after an audio switch or of
       «Продолжить просмотр» is not a gesture; the resume of a seek recovery is) */
    function seekRecoverable(via) {
        if (via === 'resume' && !seekRecover.active) return false;
        var kind = nativeSession.kind;
        if (!kind || kind === 'html5') return false;
        return !!(player.card && player.phase === 'film' && !player.problem && player.stream && player.stream.url);
    }

    function seekRecoverTo(target, via, reason) {
        if (!seekRecoverable(via)) return false;
        var now = new Date().getTime();
        if (seekRecover.owner !== seekRecover.gesture) {
            seekRecover.owner = seekRecover.gesture;
            seekRecover.count = 0;
        }
        if (seekRecover.count >= SEEK_RECOVER_MAX || (seekRecover.at && now - seekRecover.at < SEEK_RECOVER_GAP_MS)) {
            seekDiag('seek_rec_stop', reason + '|n=' + seekRecover.count);
            seekRecover.active = false;
            return false;
        }
        seekRecover.count += 1;
        seekRecover.at = now;
        seekRecover.active = true;
        clearTimeout(seekCtl.timer);
        seekCtl.timer = null;
        seekCtl.busy = false;
        seekCtl.queued = -1;
        /* a jump refused while the stream buffered says nothing about the method: the reopened film tries all */
        player.seekBad = {};
        var stream = {};
        for (var key in player.stream) if (Object.prototype.hasOwnProperty.call(player.stream, key)) stream[key] = player.stream[key];
        stream.sessionId = player.sessionId;
        seekDiag('seek_rec', nativeSession.kind + '|' + reason + '|to=' + Math.round(target) + '|n=' + seekRecover.count);
        toast('Перемотка: переоткрываем поток на ' + formatTime(target));
        restartFilmAt(stream, target);
        seekCtl.holdTarget = target;
        seekCtl.holdUntil = now + SEEK_HOLD_MAX_MS;
        player.currentTime = target;
        updateProgress();
        return true;
    }

    function seekDiag(tag, detail) {
        if (player.seekLogs >= SEEK_DIAG_MAX) return;
        player.seekLogs += 1;
        reportTvDiag(tag, detail);
        debugLog('info', tag + ' ' + detail);
    }

    /* 10 s for the first presses of a series, then 30 s, 1, 3 and 5 min (SEEK_LEVEL_PRESSES presses per step) */
    function seekStepFor(pressIndex) {
        var level = Math.floor(pressIndex / SEEK_LEVEL_PRESSES);
        return SEEK_STEPS[level < SEEK_STEPS.length ? level : SEEK_STEPS.length - 1];
    }

    function seekClamp(target) {
        if (!(target > 0)) return 0;
        var duration = player.duration || 0;
        if (duration > 1 && target > duration - 1) return duration - 1;
        return target;
    }

    function seekable() {
        return !!(player.ready && player.phase === 'film' && !player.problem && !player.audioSwitching);
    }

    function seekReset() {
        clearTimeout(seekCtl.timer);
        seekCtl.timer = null;
        seekCtl.busy = false;
        seekCtl.target = -1;
        seekCtl.queued = -1;
        seekCtl.holdTarget = -1;
        seekCtl.holdUntil = 0;
        seekCtl.buffering = false;
        seekCtl.retried = false;
        clearTimeout(seekSeries.timer);
        seekCtl.sawBuffering = false;
        seekSeries.timer = null;
        seekSeries.pending = false;
        seekSeries.dir = 0;
        seekSeries.count = 0;
        seekSeries.delta = 0;
        progressDrag.active = false;
        progressDrag.touch = false;
        player.engineTime = 0;
        player.durationLogged = false;
        player.durationTryAt = 0;
        hideSeekOsd();
    }

    /* The clock crossed the middle between the old position and the target, and is near the target. */
    function seekReached(sec, from, target) {
        if (Math.abs(sec - target) > SEEK_TOLERANCE) return false;
        var mid = (from + target) / 2;
        return target >= from ? sec >= mid : sec <= mid;
    }

    /* Every engine clock goes through here: it confirms the jump in flight, keeps the held target on the
       timeline and learns a duration that only became known after RENDERING_START (7). */
    function engineClock(sec) {
        sec = Number(sec) || 0;
        if (sec < 0) sec = 0;
        player.engineTime = sec;
        var now = new Date().getTime();
        if (seekCtl.busy && now - seekCtl.sentAt > 200 && seekReached(sec, seekCtl.from, seekCtl.target)) seekLanded(sec);
        if (seekCtl.holdTarget >= 0) {
            var settled = !seekCtl.busy && seekCtl.queued < 0 && Math.abs(sec - seekCtl.holdTarget) <= SEEK_TOLERANCE;
            if (settled || now > seekCtl.holdUntil) seekCtl.holdTarget = -1;
        }
        player.currentTime = seekCtl.holdTarget >= 0 ? seekCtl.holdTarget : sec;
        /* at most every 3 s: Orsay plugin calls are slow, and the clock comes twice a second */
        if (player.phase === 'film' && (!(player.duration > 0) || sec > player.duration + 1) && now - (player.durationTryAt || 0) > 3000) {
            player.durationTryAt = now;
            refreshDuration();
        }
    }

    function seekNoteBuffering() {
        if (seekCtl.busy) { seekCtl.buffering = true; seekCtl.sawBuffering = true; }
    }

    function seekLanded(sec) {
        clearTimeout(seekCtl.timer);
        seekCtl.timer = null;
        seekDiag('seek_ok', seekCtl.method + '|to=' + Math.round(seekCtl.target) + '|at=' + Math.round(sec) + '|t=' + (new Date().getTime() - seekCtl.sentAt));
        seekCtl.busy = false;
        seekCtl.buffering = false;
        if (seekCtl.method && player.seekBad[seekCtl.method]) delete player.seekBad[seekCtl.method];   /* it lands again */
        seekRecover.active = false;
        if (seekCtl.queued >= 0) {
            var next = seekCtl.queued;
            seekCtl.queued = -1;
            seekDispatch(next, 'queue', false);
        }
    }

    function seekWatchdog() {
        seekCtl.timer = null;
        if (!seekCtl.busy) return;
        var now = new Date().getTime();
        /* a jump that is buffering (11 / 13 after it) gets more time: a cold Range of a torrent can take long */
        if (seekCtl.buffering && now < seekCtl.sentAt + SEEK_CONFIRM_MAX_MS) {
            seekCtl.buffering = false;
            seekCtl.timer = setTimeout(seekWatchdog, SEEK_CONFIRM_MS);
            return;
        }
        var at = player.engineTime || 0;
        var moved = Math.abs(at - seekCtl.from) > SEEK_TOLERANCE + (now - seekCtl.sentAt) / 1000;
        seekDiag('seek_miss', seekCtl.method + '|to=' + Math.round(seekCtl.target) + '|at=' + Math.round(at) + '|moved=' + (moved ? 1 : 0));
        /* 0.4.15: a jump that buffered (a cold Range, a dropped connection) does not mark its method bad for the film */
        if (!moved && seekCtl.method && !seekCtl.sawBuffering) player.seekBad[seekCtl.method] = true;
        seekCtl.busy = false;
        var queued = seekCtl.queued;
        seekCtl.queued = -1;
        if (queued >= 0) { seekDispatch(queued, 'queue', false); return; }
        if (!moved && !seekCtl.retried && seekMethodsLeft() > 0) { seekDispatch(seekCtl.target, 'retry', true); return; }
        if (!moved && seekRecoverTo(seekCtl.target, seekCtl.via, 'stuck')) return;
        seekCtl.holdTarget = -1;
        player.currentTime = at;
        updateProgress();
        if (!moved) {
            seekRecover.active = false;
            toast('Телевизор не перемотал этот поток');
        }
    }

    /* One absolute seek for every input: the remote series, the ▲ cursor, a click / drag on the timeline, the HUD
       buttons and the jump back to the same second after an audio switch. */
    function seekTo(target, via) {
        if (!seekable()) return false;
        target = seekClamp(target);
        if (via !== 'resume') {
            /* 0.4.15: a new seek gesture of the viewer: a fresh seek-recovery budget */
            seekRecover.gesture += 1;
            seekRecover.active = false;
        }
        var ok = true;
        if (seekCtl.busy) {
            seekCtl.queued = target;
            seekDiag('seek_q', nativeSession.kind + '|' + via + '|to=' + Math.round(target));
        } else {
            ok = seekDispatch(target, via, false);
        }
        if (ok) {
            seekCtl.holdTarget = target;
            seekCtl.holdUntil = new Date().getTime() + SEEK_HOLD_MAX_MS;
            player.currentTime = target;
            if (typeof continueSoon === 'function') continueSoon();   /* 0.4.13 */
        }
        updateProgress();
        showBar();
        return ok;
    }

    /* Where the decoder really is: its last clock; before the first clock, the time on the timeline. */
    function seekBase() {
        if (nativeSession.kind === 'html5') {
            var video = $('lite-video');
            return video ? (video.currentTime || 0) : 0;
        }
        return player.engineTime > 0 ? player.engineTime : (player.currentTime || 0);
    }

    function seekDispatch(target, via, isRetry) {
        var from = seekBase();
        var delta = target - from;
        if (Math.abs(delta) < SEEK_MIN_DELTA) { seekCtl.holdTarget = -1; return true; }
        var res = engineJump(target, delta);
        seekDiag('seek', nativeSession.kind + '|' + via + '|' + Math.round(from) + '>' + Math.round(target) + '|m=' + (res.method || '-') +
            '|ok=' + (res.ok ? 1 : 0) + '|r=' + res.ret + (res.err ? '|e=' + res.err : ''));
        if (!res.ok) {
            seekCtl.holdTarget = -1;
            player.currentTime = from;
            /* 0.4.15: no frozen film: the same stream reopens at the target (bounded), else an honest message */
            if (seekRecoverTo(target, via, 'refused')) return true;
            seekCtl.busy = false;
            seekRecover.active = false;
            if (via !== 'resume') toast('Перемотка недоступна для этого потока');
            return false;
        }
        if (res.sync) { player.engineTime = target; return true; }
        seekCtl.busy = true;
        seekCtl.retried = !!isRetry;
        if (!isRetry) seekCtl.via = via;
        seekCtl.target = target;
        seekCtl.from = from;
        seekCtl.method = res.method;
        seekCtl.buffering = false;
        seekCtl.sawBuffering = false;
        seekCtl.sentAt = new Date().getTime();
        clearTimeout(seekCtl.timer);
        seekCtl.timer = setTimeout(seekWatchdog, SEEK_CONFIRM_MS);
        return true;
    }

    /* The jump methods of the running engine, best first. */
    function seekMethods(fwd, secs) {
        var kind = nativeSession.kind;
        var out = [];
        if ((kind === 'orsay' || kind === 'orsay-sdk') && (nativeSession.av || nativeSession.plugin)) {
            var av = nativeSession.av;
            var plugin = nativeSession.plugin;
            if (plugin && isCallableNative(plugin.Execute)) {
                out.push({ name: 'plugin', run: function () { return plugin.Execute(fwd ? 'JumpForward' : 'JumpBackward', secs); } });
            }
            if (av && isCallableNative(fwd ? av.jumpForward : av.jumpBackward)) {
                out.push({ name: 'webapis', run: function () { return fwd ? av.jumpForward(secs, noop, noop) : av.jumpBackward(secs, noop, noop); } });
            }
        } else if (kind === 'orsay-sef' && nativeSession.sef) {
            var sef = nativeSession.sef;
            out.push({ name: 'sef', run: function () { return sef.Execute(fwd ? 'JumpForward' : 'JumpBackward', secs); } });
        } else if (kind === 'orsay-player' && nativeSession.pl) {
            var pl = nativeSession.pl;
            if (isCallableNative(fwd ? pl.JumpForward : pl.JumpBackward)) {
                out.push({ name: 'player', run: function () { return fwd ? pl.JumpForward(secs) : pl.JumpBackward(secs); } });
            }
        }
        return out;
    }

    function seekMethodsLeft() {
        var all = seekMethods(true, 1);
        var left = 0;
        for (var i = 0; i < all.length; i++) if (!player.seekBad[all[i].name]) left += 1;
        return left;
    }

    /* One method throwing never skips the next (0.4.6 lost the plugin fallback that way). */
    function engineJump(target, delta) {
        var kind = nativeSession.kind;
        if (kind === 'tizen' && window.webapis && window.webapis.avplay) {
            try {
                window.webapis.avplay.seekTo(Math.round(target * 1000));
                return { ok: true, sync: true, method: 'seekTo', ret: '-', err: '' };
            } catch (eTz) { return { ok: false, sync: false, method: 'seekTo', ret: '-', err: clip(errText(eTz), 60) }; }
        }
        if (kind === 'html5' || !kind) {
            var video = $('lite-video');
            try {
                video.currentTime = target;
                return { ok: true, sync: true, method: 'html5', ret: '-', err: '' };
            } catch (eV) { return { ok: false, sync: false, method: 'html5', ret: '-', err: clip(errText(eV), 60) }; }
        }
        var tries = seekMethods(delta >= 0, Math.max(1, Math.round(Math.abs(delta))));
        var ordered = [];
        var errs = [];
        var i;
        for (i = 0; i < tries.length; i++) if (!player.seekBad[tries[i].name]) ordered.push(tries[i]);
        for (i = 0; i < tries.length; i++) if (player.seekBad[tries[i].name]) ordered.push(tries[i]);
        for (i = 0; i < ordered.length; i++) {
            var ret;
            try {
                ret = ordered[i].run();
            } catch (e) {
                errs.push(ordered[i].name + ':' + clip(errText(e), 60));
                continue;
            }
            if (nativeFailed(ret)) { errs.push(ordered[i].name + '=' + String(ret)); continue; }
            return { ok: true, sync: false, method: ordered[i].name, ret: String(ret), err: errs.join(',') };
        }
        return { ok: false, sync: false, method: '', ret: '-', err: errs.join(',') || 'no-method' };
    }

    /* ←/→ and FF/RW: the first press moves the cursor 10 s, a series (held key / quick presses) speeds up to
       30 s, 1, 3 and 5 min; the decoder gets ONE jump when the remote has been quiet for SEEK_COMMIT_MS. */
    function seekPress(dir) {
        if (!seekable()) { showBar(); return; }
        var now = new Date().getTime();
        var continues = seekSeries.pending && seekSeries.dir === dir && now - seekSeries.last <= SEEK_SERIES_MS;
        if (!seekSeries.pending) {
            seekSeries.pending = true;
            seekSeries.delta = 0;
            seekSeries.target = seekCtl.holdTarget >= 0 ? seekCtl.holdTarget : (player.currentTime || 0);
        }
        seekSeries.count = continues ? seekSeries.count + 1 : 0;
        seekSeries.dir = dir;
        seekSeries.last = now;
        var from = seekSeries.target;
        var next = seekClamp(from + dir * seekStepFor(seekSeries.count));
        seekSeries.delta += next - from;
        seekSeries.target = next;
        renderSeekOsd();
        updateProgress();
        showBar();
        clearTimeout(seekSeries.timer);
        seekSeries.timer = setTimeout(seekCommitSeries, SEEK_COMMIT_MS);
    }

    function seekCommitSeries() {
        clearTimeout(seekSeries.timer);
        seekSeries.timer = null;
        if (!seekSeries.pending) return;
        var target = seekSeries.target;
        var delta = seekSeries.delta;
        seekSeries.pending = false;
        seekSeries.dir = 0;
        seekSeries.count = 0;
        if (Math.abs(delta) >= 1) seekTo(target, 'remote');
        clearTimeout(seekSeries.osdTimer);
        seekSeries.osdTimer = setTimeout(hideSeekOsd, 900);
        updateProgress();
    }

    function formatSeekDelta(delta) {
        var sign = delta < 0 ? '−' : '+';
        var value = Math.abs(Math.round(delta));
        if (value < 60) return sign + value + ' с';
        var minutes = Math.floor(value / 60);
        var seconds = value % 60;
        return sign + minutes + ' мин' + (seconds ? ' ' + seconds + ' с' : '');
    }

    function renderSeekOsd() {
        var osd = $('lite-seek-osd');
        if (!osd) return;
        clearTimeout(seekSeries.osdTimer);
        osd.innerHTML = '';
        osd.appendChild(el('strong', 'lite-seek-delta', formatSeekDelta(seekSeries.delta)));
        osd.appendChild(el('span', 'lite-seek-at', formatTime(seekSeries.target) + (player.duration > 0 ? ' / ' + formatTime(player.duration) : '')));
        show(osd);
    }

    function hideSeekOsd() {
        var osd = $('lite-seek-osd');
        if (osd) hide(osd);
    }

    /* 0.4.7: the duration of the running film from whichever API the engine has; on Orsay it can be 0 until
       RENDERING_START (7) / the first clock, and a seek before that must not clamp to 0. */
    function refreshDuration() {
        var kind = nativeSession.kind;
        var ms = 0;
        try {
            if ((kind === 'orsay' || kind === 'orsay-sdk') && (nativeSession.av || nativeSession.plugin)) {
                var av = nativeSession.av;
                if (av && typeof av.getDuration === 'function') ms = Number(av.getDuration()) || 0;
                if (!(ms > 0) && nativeSession.plugin && isCallableNative(nativeSession.plugin.Execute)) ms = Number(nativeSession.plugin.Execute('GetDuration')) || 0;
            } else if (kind === 'orsay-sef' && nativeSession.sef) {
                ms = Number(nativeSession.sef.Execute('GetDuration')) || 0;
            } else if (kind === 'orsay-player' && nativeSession.pl && isCallableNative(nativeSession.pl.GetDuration)) {
                ms = Number(nativeSession.pl.GetDuration()) || 0;
            } else if (kind === 'tizen' && window.webapis && window.webapis.avplay) {
                ms = Number(window.webapis.avplay.getDuration()) || 0;
            }
        } catch (e) { ms = 0; }
        if (ms > 0 && Math.abs(ms / 1000 - (player.duration || 0)) > 1) {
            player.duration = ms / 1000;
            if (player.phase === 'film' && !player.durationLogged) {
                player.durationLogged = true;
                reportTvDiag('dur', kind + '|' + Math.round(ms));
            }
        }
        return player.duration || 0;
    }

    /* 0.4.7: webapis' own onEvent of an AVPlay object (kept once per object): it fills the private
       iCurrentPlayTime that jumpForward()/jumpBackward() read. */
    function orsayWebapisHandler(av) {
        try {
            if (!av.kinoWebapisOnEvent && typeof av.onEvent === 'function' && av.onEvent !== noop && !av.onEvent.kinoOwn) {
                av.kinoWebapisOnEvent = av.onEvent;
            }
            return av.kinoWebapisOnEvent || null;
        } catch (e) { return null; }
    }

    /* Only the clock (14) and the stream info (9) are forwarded: errors / EOS stay with tv-lite alone. */
    function orsayForwardEvent(handler, av, type, data) {
        if (!handler || (type !== 14 && type !== 9)) return;
        try {
            handler.call(av, type, data);
        } catch (e) {
            if (!player.fwdErrLogged) {
                player.fwdErrLogged = true;
                reportTvDiag('av_fwd_err', type + '|' + clip(errText(e), 80));
            }
        }
    }

    function formatTime(seconds) {
        if (!seconds || seconds < 0 || seconds !== seconds || seconds === Infinity) seconds = 0;
        var total = Math.floor(seconds);
        var h = Math.floor(total / 3600);
        var m = Math.floor((total % 3600) / 60);
        var s = total % 60;
        var mm = h ? (m < 10 ? '0' + m : String(m)) : String(m);
        return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' + s : s);
    }

    function playerMessage(text) {
        if (!text) cancelBufferNotice();
        var node = $('lite-player-message');
        setText(node, text || '');
        if (text) show(node); else hide(node);
    }

    /* v15: buffering states (11 / 13 / 5 and their plugin / HTML5 twins) never surface during the
       commercial stages — the intro poster / veil covers them and the stall watchdog keeps running
       (extendStall). Only the film shows them. */
    /* Stage 0 diagnostics: does this firmware offer a hardware volume control that could fade the sound with the picture? */
    var volumeProbed = false;
    var orsayPluginApi = null;
    /* 0.3.7 (F3) seam audio: saved = the viewer's volume before our fade (-1: nothing of ours is pending). It is also
       kept in localStorage (VOL_RESTORE_KEY) so a widget killed mid-seam gives the volume back on the next start. */
    var seamAudio = { saved: -1, last: -1, timer: null, until: 0, method: 'none', muted: false, banner: 1 };

    function orsayAudioControl() {
        if (!IS_ORSAY) return null;
        var ac = window.webapis && window.webapis.audiocontrol;
        if (!ac || typeof ac.getVolume !== 'function') return null;
        if (typeof ac.setVolume !== 'function' && typeof ac.setMute !== 'function') return null;
        return ac;
    }

    function audioMethod() {
        return seamAudio.method;
    }

    /* The system volume / OSD banner: muted during a seam unless ?orsayadbanner=1 (the 0.3.6 behaviour). */
    function seamBanner(state, why) {
        if (!IS_ORSAY || seamAudio.banner === state) return;
        if (state === 0 && ORSAY_AD_BANNER === '1') return;
        var api = orsayPluginApi;
        var ok = 0;
        try {
            if (api && typeof api.SetBannerState === 'function') { api.SetBannerState(state); ok = 1; }
        } catch (e) { ok = 0; }
        seamAudio.banner = state;
        reportTvDiag('banner', state + '|' + why + '|ok=' + ok);
    }

    function readVolume(ac) {
        try { var v = Number(ac.getVolume()); return isNaN(v) ? -1 : v; } catch (e) { return -1; }
    }

    function writeVolume(ac, v) {
        try { ac.setVolume(v); seamAudio.last = v; return true; } catch (e) { return false; }
    }

    function stopAudioTimer() {
        clearTimeout(seamAudio.timer);
        seamAudio.timer = null;
        seamAudio.until = 0;
    }

    /* ms until the running audio fade-out reaches its floor (0: none running) */
    function audioFadeLeft() {
        return seamAudio.until ? Math.max(0, seamAudio.until - new Date().getTime()) : 0;
    }

    function forgetSavedVolume() {
        seamAudio.saved = -1;
        seamAudio.last = -1;
        try { window.localStorage.removeItem(VOL_RESTORE_KEY); } catch (e) {}
    }

    /* Volume down in integer steps over ms (synchronously with the veil). The viewer pressing VOL+/- during the fade
       wins: the fade stops and nothing of ours is ever restored over their choice. */
    function audioFadeOut(ms, why) {
        var ac = orsayAudioControl();
        if (!ac) { seamAudio.method = 'none'; return; }
        var canStep = typeof ac.setVolume === 'function';
        var cur = readVolume(ac);
        if (cur < 0) return;
        if (seamAudio.saved < 0) {
            if (cur <= AUDIO_FLOOR) return;
            seamAudio.saved = cur;
            seamAudio.last = cur;
            try { window.localStorage.setItem(VOL_RESTORE_KEY, String(cur)); } catch (e) {}
        } else if (seamAudio.last >= 0 && cur !== seamAudio.last) {
            reportTvDiag('audio_fade', 'user|' + why + '|vol=' + cur);
            stopAudioTimer();
            forgetSavedVolume();
            seamBanner(1, 'user');
            return;
        }
        if (seamAudio.timer && seamAudio.method === 'out') return;   /* already going down: its schedule stands */
        stopAudioTimer();
        seamBanner(0, 'fade_out');
        if (!canStep) {
            /* (3) no setVolume: mute right before the decoder stops */
            seamAudio.method = 'mute';
            try { ac.setMute(true); seamAudio.muted = true; } catch (e2) {}
            reportTvDiag('audio_fade', 'out|mute|' + why);
            return;
        }
        seamAudio.method = 'out';
        var from = cur;
        var levels = Math.max(1, from - AUDIO_FLOOR);
        var total = Math.max(0, ms);
        var every = Math.max(AUDIO_STEP_MIN_MS, levels > 0 ? Math.floor(total / levels) : total);
        var steps = Math.max(1, Math.min(levels, Math.floor(total / every) || 1));
        var start = new Date().getTime();
        seamAudio.until = start + total;
        reportTvDiag('audio_fade', 'out|' + from + '>' + AUDIO_FLOOR + '|ms=' + total + '|steps=' + steps + '|' + why);
        var n = 0;
        function step() {
            seamAudio.timer = null;
            var now = readVolume(ac);
            if (now >= 0 && seamAudio.last >= 0 && now !== seamAudio.last) {
                reportTvDiag('audio_fade', 'user|out|vol=' + now);
                seamAudio.until = 0;
                forgetSavedVolume();
                seamBanner(1, 'user');
                return;
            }
            n += 1;
            var v = n >= steps ? AUDIO_FLOOR : Math.round(from - (from - AUDIO_FLOOR) * n / steps);
            writeVolume(ac, v);
            if (n >= steps) { seamAudio.until = 0; return; }
            seamAudio.timer = setTimeout(step, every);
        }
        if (total <= 0) { n = steps - 1; step(); return; }
        seamAudio.timer = setTimeout(step, every);
    }

    /* The viewer's volume back over ms, on the next stage's first frame. */
    function audioFadeIn(ms, why) {
        var ac = orsayAudioControl();
        if (!ac || seamAudio.saved < 0) return;
        stopAudioTimer();
        var target = seamAudio.saved;
        if (seamAudio.muted) {
            try { ac.setMute(false); } catch (e) {}
            seamAudio.muted = false;
        }
        if (typeof ac.setVolume !== 'function') {
            forgetSavedVolume();
            seamBanner(1, 'fade_in');
            reportTvDiag('audio_fade', 'in|unmute|' + why);
            return;
        }
        var from = readVolume(ac);
        if (from < 0) from = AUDIO_FLOOR;
        if (seamAudio.last >= 0 && from !== seamAudio.last) {
            /* the viewer changed it while the screen was black: their choice stands */
            reportTvDiag('audio_fade', 'user|in|vol=' + from);
            forgetSavedVolume();
            seamBanner(1, 'user');
            return;
        }
        seamAudio.method = 'in';
        var levels = Math.max(1, target - from);
        var every = Math.max(AUDIO_STEP_MIN_MS, Math.floor(ms / levels));
        var steps = Math.max(1, Math.min(levels, Math.floor(ms / every) || 1));
        reportTvDiag('audio_fade', 'in|' + from + '>' + target + '|ms=' + ms + '|steps=' + steps + '|' + why);
        var n = 0;
        function step() {
            seamAudio.timer = null;
            var now = readVolume(ac);
            if (now >= 0 && seamAudio.last >= 0 && now !== seamAudio.last) {
                reportTvDiag('audio_fade', 'user|in|vol=' + now);
                forgetSavedVolume();
                seamBanner(1, 'user');
                return;
            }
            n += 1;
            writeVolume(ac, n >= steps ? target : Math.round(from + (target - from) * n / steps));
            if (n >= steps) {
                forgetSavedVolume();
                seamBanner(1, 'fade_in');
                return;
            }
            seamAudio.timer = setTimeout(step, every);
        }
        step();
    }

    /* Immediate restore: close, error screen, Return / Exit, pagehide / unload, widget destroy. */
    function audioRestore(why) {
        stopAudioTimer();
        var ac = orsayAudioControl();
        if (seamAudio.saved >= 0 && ac) {
            if (seamAudio.muted) { try { ac.setMute(false); } catch (e) {} seamAudio.muted = false; }
            var cur = readVolume(ac);
            if (seamAudio.last < 0 || cur === seamAudio.last || cur < 0) {
                if (typeof ac.setVolume === 'function') { try { ac.setVolume(seamAudio.saved); } catch (e2) {} }
                reportTvDiag('audio_fade', 'restore|' + seamAudio.saved + '|' + why);
            }
        }
        forgetSavedVolume();
        seamBanner(1, why);
    }

    /* A widget killed mid-seam left our faded volume behind: give the saved one back on the next start. */
    function restorePendingVolume(why) {
        var saved = null;
        try { saved = window.localStorage.getItem(VOL_RESTORE_KEY); } catch (e) { saved = null; }
        if (saved === null || saved === undefined || saved === '') return;
        var v = Number(saved);
        var ac = orsayAudioControl();
        if (ac && !isNaN(v) && v >= 0 && v <= 100) {
            try { if (typeof ac.setMute === 'function') ac.setMute(false); } catch (e1) {}
            try { if (typeof ac.setVolume === 'function') ac.setVolume(v); } catch (e2) {}
            reportTvDiag('audio_fade', 'boot_restore|' + v + '|' + why);
        }
        try { window.localStorage.removeItem(VOL_RESTORE_KEY); } catch (e3) {}
        if (orsayPluginApi) { try { orsayPluginApi.SetBannerState(1); } catch (e4) {} }
    }

    function onSeamAudioExit() {
        audioRestore('unload');
    }
    function probeOrsayVolume() {
        if (volumeProbed || !IS_ORSAY) return;
        volumeProbed = true;
        var info = [];
        try {
            var ac = window.webapis && window.webapis.audiocontrol;
            info.push('audiocontrol=' + (ac ? 1 : 0));
            if (ac && typeof ac.getVolume === 'function') info.push('vol=' + ac.getVolume());
            info.push('setVolume=' + (ac && typeof ac.setVolume === 'function' ? 1 : 0));
        } catch (e) { info.push('err'); }
        reportTvDiag('vol_probe', info.join('|'));
    }

    function bufferNotice(text) {
        reportTvDiag(player.phase + '_buf', text);
        /* 0.3.6: nothing is written over the veil - no «Буферизация…» before the stage's first frame (player.ready is set
           only there), none over intro / pre-roll, and a film stall must outlive BUFFER_NOTICE_DEBOUNCE_MS. */
        if (player.phase === 'intro' || player.phase === 'ad' || !player.firstFrame || !player.ready) { msgDiag(text, false, 'buf_' + player.phase); return; }
        player.bufferNoticeText = text;
        if (player.bufferNoticeTimer) return;
        var noticeId = player.loadId;
        var seq = player.bufferNoticeSeq || 0;
        player.bufferNoticeCur = player.currentTime || 0;
        player.bufferNoticeTimer = setTimeout(function () {
            player.bufferNoticeTimer = null;
            if (seq !== (player.bufferNoticeSeq || 0) || noticeId !== player.loadId || player.phase !== 'film') return;
            if (!player.ready || player.problem || (player.currentTime || 0) > player.bufferNoticeCur + 0.3) return;
            stageMessage(player.bufferNoticeText, 'film_stall');
        }, BUFFER_NOTICE_DEBOUNCE_MS);
    }

    function cancelBufferNotice() {
        if (player.bufferNoticeTimer) clearTimeout(player.bufferNoticeTimer);
        player.bufferNoticeTimer = null;
        player.bufferNoticeSeq = (player.bufferNoticeSeq || 0) + 1;
    }

    /* 0.3.7 the single gate for every non-error line over the player (§F4). Allowed only:
       - film_wait: the intro is over, no pre-roll is ahead, the film's first bytes are NOT ready, no frame yet and the
         quiet wait has lasted FILM_WAIT_LABEL_MS;
       - a film stall after the film's own first frame (bufferNotice, already debounced).
       Never over the intro, the pre-roll or a seam. Every decision is logged as tvdiag `msg`. Error screens
       (playerProblem / abortStreamError) do not go through here. */
    function hasAdAhead() {
        if (player.phase === 'film') return false;
        if (player.adPrepared && player.adPrepared.media_url) return true;
        return !!(player.adPrepPromise && !player.adPrepDone && !player.adWaitExpired);
    }

    function msgDiag(text, shown, reason) {
        var key = String(text).slice(0, 24) + '|' + (shown ? 1 : 0) + '|' + reason;
        if (player.lastMsgDiag === key) return;
        player.lastMsgDiag = key;
        reportTvDiag('msg', String(text).slice(0, 24) + '|' + player.phase + '|ready_bytes=' + (player.filmBytesReady ? 1 : 0) + '|shown=' + (shown ? 1 : 0) + '|' + reason);
    }

    function stageMessage(text, reason) {
        if (!text) { playerMessage(''); return false; }
        var now = new Date().getTime();
        var allowed = false;
        if (!player.problem) {
            if (reason === 'film_reconnect') {
                /* 0.4.9: StreamRecovery reopens the film after its first frame; never over the intro / pre-roll / a seam */
                allowed = player.phase === 'film';
            } else if (player.phase === 'film' && player.firstFrame && player.ready) {
                allowed = reason === 'film_stall';
            } else if (player.filmWaitSince > 0 && player.phase !== 'ad' && !hasAdAhead() && !player.filmBytesReady && !player.firstFrame) {
                allowed = now - player.filmWaitSince >= FILM_WAIT_LABEL_MS;
            }
        }
        msgDiag(text, allowed, reason);
        if (!allowed) return false;
        player.seamLabel = true;
        playerMessage(text);
        return true;
    }

    /* film_wait label: armed once, shown (through stageMessage) only after FILM_WAIT_LABEL_MS of quiet waiting. */
    function armFilmWaitLabel(loadId, text, reason) {
        var now = new Date().getTime();
        if (!player.filmWaitSince) player.filmWaitSince = now;
        var left = player.filmWaitSince + FILM_WAIT_LABEL_MS - now;
        clearTimeout(player.filmLabelTimer);
        player.filmLabelTimer = null;
        if (left > 0) {
            player.filmLabelTimer = setTimeout(function () {
                player.filmLabelTimer = null;
                if (loadId === player.loadId) stageMessage(text, reason);
            }, left);
            return;
        }
        stageMessage(text, reason);
    }

    /* The film's first bytes arrived: a pending film_wait label never appears, a shown one goes away. */
    function clearFilmWaitLabel() {
        clearTimeout(player.filmLabelTimer);
        player.filmLabelTimer = null;
        if (!player.problem && player.phase !== 'film') playerMessage('');
        else if (!player.problem && !player.firstFrame) playerMessage('');
    }

    /* The controls (bar + Back button) show on any key / pointer move and fade together while the picture plays
       (film, intro and pre-roll alike): nothing stays over the movie. */
    function showBar() {
        var bar = $('lite-player-bar');
        var back = $('lite-player-back');
        removeClass(bar, 'is-faded');
        if (back) removeClass(back, 'is-faded');
        clearTimeout(player.barTimer);
        player.barTimer = setTimeout(function () {
            player.barTimer = null;
            if (player.paused || player.trackOpen || player.scrubbing || player.problem || seekSeries.pending || progressDrag.active) return;
            var playing = player.phase === 'film' ? player.ready : (player.phase === 'intro' || player.phase === 'ad');
            if (!playing) return;
            addClass(bar, 'is-faded');
            if (back) addClass(back, 'is-faded');
        }, BAR_HIDE_MS);
    }

    /* Fine scrubbing for a D-pad: Up arms the timeline, Left/Right move a cursor (10 s, faster when held), OK jumps there. */
    var SCRUB_STEPS = [10, 30, 60, 180, 300];
    function renderScrub() {
        var cursor = $('lite-progress-cursor');
        var duration = player.duration || 0;
        if (!player.scrubbing || !duration) {
            if (cursor) addClass(cursor, 'is-hidden');
            return;
        }
        if (cursor) {
            cursor.style.left = Math.max(0, Math.min(1180, Math.round(player.scrubTime / duration * 1184) - 2)) + 'px';
            removeClass(cursor, 'is-hidden');
        }
        setText($('lite-player-time'), formatTime(player.scrubTime) + ' / ' + formatTime(duration) + '  ▸ перемотка');
    }

    function scrubBegin() {
        if (seekSeries.pending) seekCommitSeries();
        if (seekable() && !(player.duration > 0)) refreshDuration();
        if (seekable() && !(player.duration > 0)) { toast('Длительность ещё неизвестна — перематывайте ← →'); showBar(); return; }
        if (!(seekable() && player.duration > 0)) { showBar(); return; }
        player.scrubbing = true;
        player.scrubTime = player.currentTime || 0;
        player.scrubRepeat = 0;
        player.scrubAt = 0;
        renderScrub();
        showBar();
    }

    function scrubMove(direction) {
        var now = new Date().getTime();
        player.scrubRepeat = now - player.scrubAt < 500 ? Math.min(player.scrubRepeat + 1, SCRUB_STEPS.length - 1) : 0;
        player.scrubAt = now;
        var target = player.scrubTime + direction * SCRUB_STEPS[player.scrubRepeat];
        player.scrubTime = Math.max(0, Math.min(Math.max(0, (player.duration || 0) - 1), target));
        renderScrub();
        showBar();
    }

    function scrubEnd() {
        player.scrubbing = false;
        renderScrub();
        updateProgress();
        showBar();
    }

    function scrubCommit() {
        var target = player.scrubTime;
        scrubEnd();
        seekTo(target, 'scrub');
    }

    function updateProgress() {
        if (player.bufferNoticeTimer && (player.currentTime || 0) > player.bufferNoticeCur + 0.3) cancelBufferNotice();
        if (nativeSession.kind === 'html5') {
            var video = $('lite-video');
            if (video) {
                player.duration = video.duration && video.duration !== Infinity ? video.duration : 0;
                engineClock(video.currentTime || 0);
                player.paused = !!video.paused;
            }
        }
        var duration = player.duration || 0;
        /* 0.4.0: an episode counts as watched at 90% or within the last 60 s */
        if (!player.episodeDone && player.phase === 'film' && duration > 120 &&
            ((player.currentTime || 0) >= duration * 0.9 || duration - (player.currentTime || 0) <= 60)) {
            trackEpisodeProgress(true);
        }
        var current = player.currentTime || 0;
        $('lite-progress-fill').style.width = duration ? Math.min(1184, Math.round(current / duration * 1184)) + 'px' : '0';
        renderProgressCursor();
        if (!player.scrubbing) setText($('lite-player-time'), formatTime(current) + ' / ' + formatTime(duration));
        if (!player.barTimer && !hasClass($('lite-player-bar'), 'is-faded')) showBar();  /* controls always get their auto-hide timer */
        setIcon($('lite-player-state'), player.paused ? 'pause' : 'play', 22);
        if (player.phase === 'ad') updateAdOverlay(current, duration);
        /* v15: within 0.25 s of the intro's end its still frame takes over (no black EOS frame). */
        if (player.phase === 'intro' && !player.introClipEnded && !player.introDone && duration > 1 && current >= duration - 0.25) {
            var eosId = player.loadId;
            setTimeout(function () { if (eosId === player.loadId) onIntroClipEnded('eos'); }, 0);
        }
        /* 0.3.7 (F5): the pre-roll too - its last 0.25 s are never waited for as an av_ev:8 that may come late */
        if (player.phase === 'ad' && !player.adEnding && player.firstFrame && duration > 1 && current >= duration - 0.25) {
            var adId = player.loadId;
            reportTvDiag('ad_eos', 'cur=' + Math.round(current * 1000) + '|dur=' + Math.round(duration * 1000));
            setTimeout(function () { if (adId === player.loadId && player.phase === 'ad') endAfterFade(function () {}); }, 0);
        }
        if (player.phase === 'intro' || player.phase === 'ad') schedulePreEos();
        if (typeof continueNote === 'function') continueNote('tick');   /* 0.4.13: throttled to CONTINUE_TICK_MS */
    }

    function failText(error) {
        var status = error && error.status;
        var tvCode = tvErrorCode(error);
        if (tvCode === 'TV_DEVICE_LIMIT_REACHED') return 'К аккаунту уже привязано 2 телевизора. Отвяжите один в Профиле или в KINOSOTA Player.';
        if (tvCode === 'TV_DEVICE_REVOKED') { forgetTvToken(); return 'Этот телевизор отвязан от аккаунта. Подключите его заново по коду из KINOSOTA Player.'; }
        if (tvCode === 'TV_PIN_INVALID') return 'Неверный код. Посмотрите код в окне KINOSOTA Player на компьютере.';
        if (tvCode === 'TV_PIN_RATE_LIMITED') return 'Слишком много попыток. Подождите минуту.';
        if (tvCode === 'TV_PAIRING_REQUIRED') return 'Телевизор не привязан к аккаунту. Введите код из окна KINOSOTA Player.';
        if (tvCode === 'CONCURRENT_STREAM_LIMIT') return 'Превышен лимит одновременных просмотров на аккаунте. Остановите другой просмотр.';
        if (BRIDGE && status === 401) return 'Войдите в аккаунт в KINOSOTA Player на ПК и повторите.';
        if (status === 401 || status === 403) return 'Для просмотра нужен вход в аккаунт KINOSOTA.';
        if (tvMediaDetail(error)) return 'Этот файл не поддерживается телевизором. Выберите другой источник.';
        if (status === 404 || status === 409 || status === 425) return 'Видео ещё готовится. Попробуйте чуть позже.';
        return 'Не удалось запустить видео. Нажмите OK, чтобы повторить.';
    }

    function noStream() {
        var error = new Error('NO_STREAM');
        error.status = 409;
        return error;
    }

    function firstSeriesEpisode(detail) {
        var seasons = (detail && detail.seasons ? detail.seasons : []).slice(0);
        seasons.sort(function (a, b) { return a.season_number - b.season_number; });
        for (var i = 0; i < seasons.length; i++) {
            var episodes = (seasons[i].episodes || []).slice(0);
            episodes.sort(function (a, b) { return a.episode_number - b.episode_number; });
            for (var j = 0; j < episodes.length; j++) {
                if (episodes[j].is_playable !== false) return episodes[j];
            }
        }
        return null;
    }

    /* 0.4.16: Orsay-safe ISO-8601 UTC timestamp parser (old WebKit rejects 6-digit fractional seconds / +00:00). */
    function parseIsoUtcMs(raw) {
        if (typeof raw === 'number' && isFinite(raw) && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
        if (typeof raw !== 'string' || !raw) return 0;
        var m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(raw.replace(/^\s+|\s+$/g, ''));
        if (!m) {
            var parsed = Date.parse(raw);
            return isFinite(parsed) && parsed > 0 ? parsed : 0;
        }
        var ms = m[7] ? Number((m[7] + '000').slice(0, 3)) : 0;
        var utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms);
        var tz = m[8];
        if (tz && tz !== 'Z') {
            var sign = tz.charAt(0) === '-' ? -1 : 1;
            var clean = tz.slice(1).replace(':', '');
            var offsetMin = Number(clean.slice(0, 2)) * 60 + Number(clean.slice(2, 4));
            utc -= sign * offsetMin * 60000;
        }
        return isFinite(utc) && utc > 0 ? utc : 0;
    }

    function parseStreamExpiresAt(data) {
        if (!data || typeof data !== 'object') return 0;
        var at = parseIsoUtcMs(data.expires_at || data.stream_expires_at);
        if (at > 0) return at;
        var sec = Number(data.expires_in);
        if (isFinite(sec) && sec > 0) return new Date().getTime() + Math.floor(sec * 1000);
        return 0;
    }

    function resolveStream(play) {
        if (play.src === 'torrent') {
            var tmdbId = Number(play.id);
            if (play.kind === 'tv') {
                return api.torrentSources('tv', play.id).then(function (view) {
                    var episode = view && view.episodes && view.episodes.length ? view.episodes[0] : null;
                    if (play.pick) {
                        for (var pi = 0; view && view.episodes && pi < view.episodes.length; pi++) {
                            if (view.episodes[pi].season === play.pick.season && view.episodes[pi].episode === play.pick.episode) episode = view.episodes[pi];
                        }
                    }
                    if (!episode) throw noStream();
                    var tvChoice = { kind: 'tv', tmdb_id: tmdbId, season: episode.season, episode: episode.episode };
                    var tvAuto = { kind: 'tv', tmdb_id: tmdbId, season: episode.season, episode: episode.episode };
                    if (play.sourceId) tvChoice.source_id = play.sourceId;
                    var tvDone = function (ticket) { return { url: ticket && ticket.stream_url, adEpisode: episode, expiresAt: parseStreamExpiresAt(ticket) }; };
                    if (!play.sourceId) return api.torrentTicket(tvChoice).then(tvDone);
                    /* The chosen release may lack this episode (file_not_found): fall back to the server's automatic pick. */
                    return api.torrentTicket(tvChoice).then(tvDone, function () { return api.torrentTicket(tvAuto).then(tvDone); });
                });
            }
            var movieChoice = { kind: 'movie', tmdb_id: tmdbId };
            if (play.sourceId) movieChoice.source_id = play.sourceId;
            return api.torrentTicket(movieChoice).then(function (ticket) { return { url: ticket && ticket.stream_url, expiresAt: parseStreamExpiresAt(ticket) }; });
        }
        if (play.kind === 'series') {
            return api.seriesDetail(play.id).then(function (detail) {
                var episode = firstSeriesEpisode(detail);
                if (play.pick && play.pick.id) {
                    var all = episodesFromSeriesDetail(detail);
                    for (var ai = 0; ai < all.length; ai++) if (all[ai].id === play.pick.id) episode = all[ai];
                }
                if (!episode) throw noStream();
                return api.startSeriesPlayback(episode.id).then(function (res) {
                    return { url: res && res.media_url, adEpisode: episode, sessionId: res && res.session_id, heartbeat: res && res.heartbeat_interval_seconds, expiresAt: parseStreamExpiresAt(res) };
                });
            });
        }
        return api.startPlayback(play.id).then(function (res) {
            return { url: res && res.media_url, sessionId: res && res.session_id, heartbeat: res && res.heartbeat_interval_seconds, expiresAt: parseStreamExpiresAt(res) };
        });
    }

    function endSession() {
        clearInterval(player.heartbeat);
        player.heartbeat = null;
        if (player.sessionId) {
            var sessionId = player.sessionId;
            player.sessionId = null;
            api.stopPlayback(sessionId)['catch'](function () {});
        }
    }

    function clearAdTimers() {
        clearTimeout(player.adTimer);
        player.adTimer = null;
        clearTimeout(player.introTimer);
        player.introTimer = null;
        hide($('lite-ad-badge'));
        hide($('lite-ad-skip'));
    }

    function detachVideo(stopStream, keepNativeUi, reuse) {
        clearAdTimers();
        engineDetach(stopStream, keepNativeUi, reuse);
    }

    /* A TV that never reaches the first frame must not spin forever: after STALL_MS the spinner turns into
       a diagnosis with «Повторить» / «Выбрать другой источник». On Orsay, a silent stall cascades across
       untried native drivers (avplay -> avsdk -> sef -> player) before declaring failure. */
    var STALL_MS = 10000;

    function orsayEngineKeyOf(kind) {
        if (kind === 'orsay') return 'avplay';
        if (kind === 'orsay-sdk') return 'avsdk';
        if (kind === 'orsay-sef') return 'sef';
        if (kind === 'orsay-player') return 'player';
        return '';
    }

    function markOrsayEngineTried(kindOrKey) {
        var key = orsayEngineKeyOf(kindOrKey) || kindOrKey;
        if (key && player.orsayTried) player.orsayTried[key] = true;
    }

    function pickOrsayEngine() {
        if (ORSAY_FORCE_ENGINE) return ORSAY_FORCE_ENGINE;
        if (orsayProvenEngine && !player.orsayTried[orsayProvenEngine]) {
            if ((orsayProvenEngine !== 'avplay' && orsayProvenEngine !== 'avsdk') || canUseOrsayAvplay()) return orsayProvenEngine;
        }
        var order = canUseOrsayAvplay() ? ['avplay', 'sef', 'avsdk', 'player'] : ['sef', 'player'];
        for (var i = 0; i < order.length; i++) {
            if (!player.orsayTried[order[i]]) return order[i];
        }
        return '';
    }

    function clearStall() {
        clearTimeout(player.stallTimer);
        player.stallTimer = null;
    }

    function extendStall(stepMs) {
        if (!player.card || player.firstFrame || !player.stallDeadline) return;
        var now = Date.now();
        if (now - player.stallBumpAt < 1000) return;
        player.stallBumpAt = now;
        var left = player.stallDeadline - now;
        if (left <= 500) return;
        armStall(Math.min(stepMs || 10000, left), false);
    }

    function armStall(ms, resetDeadline) {
        clearStall();
        var waitMs = ms || STALL_MS;
        if (resetDeadline !== false || !player.stallDeadline) {
            var isCom = (player.phase === 'ad' || player.phase === 'intro');
            player.stallDeadline = Date.now() + (isCom ? 24000 : 28000);
            player.stallBumpAt = 0;
        }
        player.stallTimer = setTimeout(function () {
            if (!player.card || player.firstFrame) return;
            var extra = '';
            if ((nativeSession.kind === 'orsay' || nativeSession.kind === 'orsay-sdk') && nativeSession.av) {
                try { extra += '|st=' + nativeSession.av.status; } catch (eS) {}
                try { extra += '|dur=' + (nativeSession.av.getDuration ? nativeSession.av.getDuration() : (nativeSession.av.duration !== undefined ? nativeSession.av.duration : '-')); } catch (eD) {}
                try { extra += '|res=' + (nativeSession.av.getVideoResolution ? nativeSession.av.getVideoResolution() : '-'); } catch (eR) {}
            } else if (nativeSession.kind === 'orsay-sef' && nativeSession.sef) {
                try { extra += '|dur=' + nativeSession.sef.Execute('GetDuration'); } catch (eSd) {}
            }
            if (nativeSession.kind !== 'html5') {
                extra += '|ev=' + (nativeSession.trail || '-') + '|t=' + (nativeSession.openedAt ? (Date.now() - nativeSession.openedAt) : -1);
                extra += '|' + mediaGuardInfo();
            }
            reportTvDiag('stall', player.engineKind + '|' + player.phase + extra);
            /* Never poison orsayTried during commercial stages (intro/ad) — film still gets primary AVPlay. */
            if (player.phase === 'ad' || player.phase === 'intro') { advanceFromCommercial('timeout'); return; }
            markOrsayEngineTried(nativeSession.kind);
            if (IS_ORSAY && !ORSAY_FORCE_ENGINE) {
                var nextEng = pickOrsayEngine();
                var retryUrl = player.currentOpenUrl || (player.stream && player.stream.url) || '';
                if (nextEng && retryUrl) {
                    reportTvDiag('stall_rescue', nativeSession.kind + '>' + nextEng);
                    clearStall();
                    engineDetach(false, true);
                    scheduleOrsayRescueEngine(retryUrl, player.loadId, nextEng, function () { playerProblem('stall'); });
                    return;
                }
            }
            playerProblem('stall');
        }, waitMs);
    }

    function sendAdImpression() {
        if (player.phase !== 'ad' || !player.adDeliveryId || player.adImpressionSent) return;
        player.adImpressionSent = true;
        api.adEvent(player.adDeliveryId, 'impression')['catch'](function () {});
    }

    function markFrame() {
        player.firstFrame = true;
        player.ready = true;     /* 0.3.6: "ready" means a real picture, not an open() that returned */
        player.opened = true;
        player.problem = false;
        player.stallDeadline = 0;
        reportTvDiag(player.phase + (player.ev7 ? '_ev7_frame' : '_t14_first'), 'cur=' + Math.round(player.currentTime * 1000));
        if (player.phase === 'intro' && !player.introVideoAt) player.introVideoAt = new Date().getTime();
        var okKey = orsayEngineKeyOf(nativeSession.kind);
        if (okKey) orsayProvenEngine = okKey;
        clearStall();
        if (player.phase === 'film') StreamRecovery.armed();   /* 0.4.9: watch the film for a frozen clock */
        clearTimeout(player.filmNoticeTimer);
        player.filmNoticeTimer = null;
        if (player.phase === 'intro') {
            var introId = player.loadId;
            var introLimit = player.duration > 0 ? Math.min(35000, Math.max(8000, Math.ceil(player.duration * 1000) + 3000)) : 18000;
            clearTimeout(player.introTimer);
            player.introTimer = setTimeout(function () {
                if (introId === player.loadId && player.phase === 'intro') onIntroClipEnded('limit');
            }, introLimit);
            /* The intro poster dissolves into the running clip (400 ms) — no black frame in between. */
            if (!player.introClipEnded) {
                fadeIntroPoster();
                setVeil(false, false, false);
            }
            if (VEIL_TEST && !player.veilTestDone) {
                player.veilTestDone = true;
                setTimeout(function () { runVeilTest(introId); }, 3000);
            } else if (AUDIO_TEST && !player.audioTestDone) {
                player.audioTestDone = true;
                setTimeout(function () { runAudioTest(introId); }, 3000);
            }
        } else {
            /* Pre-roll / film rendered under the veil: lift it (RENDERING_START (7) on Orsay). */
            hideIntroPoster();
            setVeil(false, isHtml5Stage(), false);
        }
        /* 0.3.7 (F3): the sound comes back with the picture, over VEIL_IN_MS */
        audioFadeIn(VEIL_IN_MS, 'frame');
        if (player.seamFrom) {
            reportTvDiag('seam', player.seamFrom + '->' + player.phase + '|black_ms=' + Math.max(0, new Date().getTime() - (player.seamFullAt || 0)) + '|audio=' + audioMethod() + '|veil=' + (player.veilModeNow || VEIL_MODE) + '|label=' + (player.seamLabel ? 1 : 0));
            player.seamFrom = '';
        }
        clearTimeout(player.filmLabelTimer);
        player.filmLabelTimer = null;
        playerMessage('');
        hide($('lite-player-actions'));
        sendAdImpression();
        /* 0.4.0: RENDERING_START (7) → re-read the audio streams (plugin Execute fallback on Orsay) */
        rereadTracksOnRendering();
        trackEpisodeProgress(false);
        if (player.phase === 'film' && player.resumeAt >= 0) resumeAfterSwitch();
    }

    function codecHint(card) {
        if (player.engineKind !== 'html5') return '';
        var video = $('lite-video');
        var mime = card && card.mime ? String(card.mime).toLowerCase() : '';
        var release = card && card.release ? card.release : null;
        var name = release && release.file_name ? String(release.file_name).toLowerCase() : '';
        var mkv = mime.indexOf('matroska') !== -1 || /\.mkv$/.test(name);
        var mkvOk = false;
        try { mkvOk = !!(video.canPlayType && video.canPlayType('video/x-matroska')); } catch (e) { mkvOk = false; }
        if (mkv && !mkvOk) return 'Файл в контейнере MKV, который этот браузер не открывает.';
        var tracks = release && release.audio_tracks ? release.audio_tracks : [];
        for (var i = 0; i < tracks.length; i++) {
            var codec = String(tracks[i].codec || '').toLowerCase();
            if (codec === 'ac3' || codec === 'eac3' || codec === 'dts' || codec === 'truehd') {
                return 'В раздаче звук ' + codec.toUpperCase() + ', браузер может его не воспроизвести.';
            }
        }
        return '';
    }

    function renderPlayerActions() {
        var retry = $('lite-player-retry');
        var other = $('lite-player-other');
        setText(other, player.hdOffer ? 'Открыть 1080p (торрент)' : 'Выбрать другой источник');
        if (player.focusAct === 0) { addClass(retry, 'is-focused'); removeClass(other, 'is-focused'); }
        else { addClass(other, 'is-focused'); removeClass(retry, 'is-focused'); }
    }

    function exceedsFullHd(resStr) {
        if (!resStr) return false;
        var m = String(resStr).match(/(\d+)\s*[x|]\s*(\d+)/);
        if (!m) return false;
        return (Number(m[1]) || 0) > 1920 || (Number(m[2]) || 0) > 1080;
    }

    function isUnsupportedResolutionErr(errMsg, resStr) {
        if (errMsg && String(errMsg).indexOf('UnsupportedVideoResolution') !== -1) return true;
        return exceedsFullHd(resStr) && String(errMsg).indexOf('6:4') !== -1;
    }

    function playerProblem(kind) {
        clearStall();
        var prevKind = player.engineKind;
        var nativeErr = player.lastNativeErr;
        var nativeRes = player.lastNativeRes;
        reportTvDiag('prob', kind + '|' + prevKind + '|' + player.phase + (nativeErr ? '|' + nativeErr : '') + (nativeRes ? '|' + nativeRes : ''));
        if (player.phase === 'ad' || player.phase === 'intro') {
            debugLog('warn', player.phase + ' ' + kind + ': skipping to the next stage');
            advanceFromCommercial('error');
            return;
        }
        /* 0.4.9: an error / stall of the playing film (or of its reconnect) reopens it at the same second */
        if (player.phase === 'film' && StreamRecovery.problem(kind)) return;
        audioRestore('problem');
        var card = player.card;
        debugLog('error', 'playback ' + kind + ' · engine ' + prevKind + (nativeErr ? ' (' + nativeErr + ')' : ''));
        if (IS_TV && (kind === 'error' || kind === 'stall')) debugOpen();
        player.problem = true;
        player.ready = false;
        player.opened = false;
        player.focusAct = 0;
        detachVideo(false, prevKind !== 'html5');
        setNativePlane(false);
        var hint = codecHint(card);
        var tooBig = isUnsupportedResolutionErr(nativeErr, nativeRes || (card && card.sourceRes));
        player.hdOffer = false;
        if (!hint && tooBig) {
            hint = 'Разрешение этого видео (' + (nativeRes || frameText(card && card.sourceRes) || 'больше 1080p') + ') превышает ограничение этого телевизора (1920×1080).';
        }
        if (!hint && nativeErr) {
            var errParts = String(nativeErr).split(':');
            if (errParts[0] === '6' && errParts[1] === '2') hint = 'Декодер ТВ (6:2): неподдерживаемый видеокодек.';
            else if (errParts[0] === '6' && errParts[1] === '3') hint = 'Декодер ТВ (6:3): неподдерживаемый аудиокодек.';
            else hint = 'Код ошибки декодера ТВ: ' + nativeErr + '.';
        }
        var head = kind === 'error' ? 'Телевизор не смог воспроизвести это видео.' : 'Видео не запустилось за 10 секунд.';
        playerMessage(head + ' ' + (hint || 'Проверьте сеть или выберите другой источник.'));
        if (tooBig && card && !isTorrentCard(card)) offerHdAlternative(card);
        show($('lite-player-actions'));
        renderPlayerActions();
        showBar();
    }

    /* 6:4 on a catalogue file: «Выбрать другой источник» becomes «Открыть 1080p (торрент)» (focused) as soon
       as a ready <= 1080p release is known — from the details or looked up now. */
    function offerHdAlternative(card) {
        var apply = function (alt) {
            if (player.card !== card || !player.problem) return;
            card.hdAlt = alt;
            player.hdOffer = true;
            player.focusAct = 1;
            renderPlayerActions();
        };
        if (card.hdAlt) { apply(card.hdAlt); return; }
        var sameAsDetails = det.card && det.card.play && card.play && det.card.play.id === card.play.id;
        var tmdb = card.tmdbId || (sameAsDetails ? det.tmdb : null);
        if (tmdb) { lookupHdAlternative(tmdb, apply); return; }
        if (!IS_ORSAY || !card.play || card.play.kind !== 'movie') return;
        api.movieDetail(card.play.id).then(function (res) {
            if (res && res.tmdb_id) lookupHdAlternative(res.tmdb_id, apply);
        })['catch'](function () {});
    }

    function playerChooseOther() {
        var card = player.card;
        if (player.hdOffer && card && card.hdAlt) {
            var alt = hdAlternativeCard(card, card.hdAlt);
            closePlayer();
            openPlayer(alt);
            return;
        }
        var wasOpen = state.detailsOpen;
        closePlayer();
        if (!wasOpen && card) openDetailsModal(card);
        toast('Выберите другое качество, озвучку или раздачу');
        for (var r = 2; r < det.rows.length; r++) { det.row = r; det.col = 0; break; }
        applyDetailsFocus();
    }

    function orsayPlayUrl(rawUrl) {
        var playUrl = toAbsoluteUrl(rawUrl);
        if (/\.m3u8(\?|$)/i.test(playUrl) && playUrl.toUpperCase().indexOf('|COMPONENT=HLS') === -1) playUrl += '|COMPONENT=HLS';
        else if (/\.mpd(\?|$)/i.test(playUrl) && playUrl.toUpperCase().indexOf('|COMPONENT=HAS') === -1) playUrl += '|COMPONENT=HAS';
        return playUrl;
    }

    function nativeOk(result) {
        return result !== false && result !== 0 && result !== '0' && result !== -1 && result !== '-1' && result !== null && result !== undefined;
    }

    function nativeFailed(result) {
        return result === false || result === 0 || result === '0' || result === -1 || result === '-1';
    }

    function enterNativePlane(kind, label) {
        nativeSession.kind = kind;
        nativeSession.phase = player.phase;
        player.engineKind = kind;
        player.lastNativeErr = '';
        player.lastNativeRes = '';
        setEngineLabel(label);
        var video = $('lite-video');
        if (video) {
            releaseHtml5Video(video);
            video = $('lite-video');
            if (video) hide(video);
        }
        nativeSession.trail = '';
        nativeSession.openedAt = Date.now();
        setNativePlane(true);
        debugLog('info', 'engine: ' + label);
        reportTvDiag('eng', kind + '|' + player.phase + '|' + mediaGuardInfo());
    }

    /* Driver A.1 — SEF Player (clsid:SAMSUNG-INFOLINK-SEF), the primary engine on Orsay E/F/H and late D. */
    function sefOpenPlayer(sef) {
        var trace = [];
        for (var v = 0; v < SEF_PLAYER_VERSIONS.length; v++) {
            var opened = false;
            try { opened = sef.Open('Player', SEF_PLAYER_VERSIONS[v], 'Player'); } catch (e) { opened = 'ERR:' + debugStringify(e); }
            debugLog('info', "SEF Open('Player', '" + SEF_PLAYER_VERSIONS[v] + "') -> " + opened);
            trace.push(SEF_PLAYER_VERSIONS[v] + '=' + opened);
            if (nativeOk(opened)) return SEF_PLAYER_VERSIONS[v];
        }
        reportTvDiag('sef_open_fail', trace.join(','));
        return '';
    }

    /* Orsay AVPlay grid: curWidget (Lampa changeScale parity), 960x540 outside the widget engine. */
    function orsayGridSize() {
        if (ORSAY_GRID_MODE === '960') return { width: ORSAY_GRID_W, height: ORSAY_GRID_H };
        var cw = (typeof window.curWidget !== 'undefined' && window.curWidget) ? window.curWidget : null;
        var w = cw && Number(cw.width) > 0 ? Number(cw.width) : ORSAY_GRID_W;
        var h = cw && Number(cw.height) > 0 ? Number(cw.height) : ORSAY_GRID_H;
        return { width: w, height: h };
    }

    /* SEF / legacy Player grid: the plugins' own 960x540 space even inside the 1280x720 MSX widget
       (v8-v10 sent 1280x720 there). ?orsaygrid=widget restores the curWidget grid for A/B on a TV. */
    function orsayPluginGrid() {
        if (ORSAY_GRID_MODE === 'widget') {
            var cw = (typeof window.curWidget !== 'undefined' && window.curWidget) ? window.curWidget : null;
            if (cw && Number(cw.width) > 0 && Number(cw.height) > 0) return { width: Number(cw.width), height: Number(cw.height) };
        }
        return { width: ORSAY_GRID_W, height: ORSAY_GRID_H };
    }

    /* Who else could hold the decoder right now: <video> src, SEF / Player objects (a = auto-created). */
    function mediaGuardInfo() {
        var video = $('lite-video');
        var sef = $('pluginObjectSef');
        var pl = $('pluginObjectPlayer');
        function tag(node) { return node ? ((node.getAttribute && node.getAttribute('data-lite-auto') === '1') ? 'a' : 's') : '0'; }
        var rel = player.nativeReleasedAt ? (Date.now() - player.nativeReleasedAt) : -1;
        return 'vid=' + (videoHasSource(video) ? 'src' : (video ? 'idle' : '0')) + ',sef=' + tag(sef) + ',pl=' + tag(pl) + ',rel=' + rel;
    }

    /* A type-6 RENDER_ERROR before STREAM_INFO_READY shortly after a release is most likely the echo of
       the previous session (see ORSAY_ECHO_MS). It is held back for ORSAY_ECHO_GRACE_MS and dropped if the
       new session reaches STREAM_INFO_READY meanwhile. */
    function isOrsayEcho(type, gotInfo) {
        if (!IS_ORSAY || type !== 6 || gotInfo || !player.nativeReleasedAt) return false;
        return (Date.now() - player.nativeReleasedAt) < ORSAY_ECHO_MS;
    }

    function deferOrsayEcho(tag, err, act) {
        var seq = player.engineSeq;
        reportTvDiag(tag + '_echo', err + '|rel=' + (Date.now() - player.nativeReleasedAt));
        clearTimeout(player.echoTimer);
        player.echoTimer = setTimeout(function () {
            player.echoTimer = null;
            if (seq !== player.engineSeq) return;
            act();
        }, ORSAY_ECHO_GRACE_MS);
    }

    function orsayStallMs(key) {
        if (player.phase === 'ad' || player.phase === 'intro') return 14000;
        if (IS_ORSAY && !ORSAY_FORCE_ENGINE) {
            var remaining = 0;
            var order = canUseOrsayAvplay() ? ['avplay', 'sef', 'avsdk', 'player'] : ['sef', 'player'];
            for (var i = 0; i < order.length; i++) {
                if (order[i] !== key && !player.orsayTried[order[i]]) remaining += 1;
            }
            if (remaining > 0) return 12000;
        }
        return 18000;
    }

    function orsayObjectDiag() {
        var objs = document.getElementsByTagName ? document.getElementsByTagName('object') : [];
        var out = [];
        for (var i = 0; i < objs.length && out.length < 8; i++) {
            var o = objs[i];
            var oid = o.id || o.className || 'obj';
            var cls = (o.getAttribute && o.getAttribute('classid')) ? o.getAttribute('classid').replace('clsid:SAMSUNG-INFOLINK-', '') : '';
            var par = (o.parentNode && o.parentNode.id) ? o.parentNode.id : '-';
            out.push(oid + (cls ? '@' + cls : '') + '/' + par);
        }
        return out.join(',');
    }

    function ensureOrsayMediaSource(done) {
        /* 0.3.6: the TV source is MEDIA once per launch: intro -> ad -> film never ask (and wait for) it again */
        if (player.winSrcMedia) { done(); return; }
        var called = false;
        var timer = null;
        function finish() {
            if (called) return;
            called = true;
            if (timer) { clearTimeout(timer); timer = null; }
            done();
        }
        try {
            var tvWin = window.webapis && window.webapis.tv && window.webapis.tv.window ? window.webapis.tv.window : null;
            if (tvWin && isCallableNative(tvWin.getSource) && isCallableNative(tvWin.setSource)) {
                var cur = tvWin.getSource();
                var curTag = cur ? (String(cur.type) + (cur.number !== undefined && cur.number !== null ? ':' + cur.number : '')) : 'null';
                var target = tvWin.SOURCE_MODE_MEDIA !== undefined ? tvWin.SOURCE_MODE_MEDIA : 43;
                if (cur && cur.type === target) {
                    player.winSrcMedia = true;
                    if (!player.winSrcLogged) { player.winSrcLogged = true; reportTvDiag('win_src', 'ok=' + curTag); }
                    finish();
                    return;
                }
                timer = setTimeout(function () {
                    if (!called) reportTvDiag('win_src', curTag + '>timeout');
                    finish();
                }, 1200);
                tvWin.setSource({ type: target, number: null }, function () {
                    player.winSrcMedia = true;
                    reportTvDiag('win_src', curTag + '>ok');
                    finish();
                }, function (err) {
                    reportTvDiag('win_src', curTag + '>err:' + errText(err));
                    finish();
                });
                return;
            }
        } catch (eWin) {
            reportTvDiag('win_src', 'exc:' + errText(eWin));
        }
        finish();
    }

    function ensureSefWindowMediaSource() {
        if (player.winSrcMedia) return;
        var winNode = null;
        try {
            var host = $('lite-orsay-plugins') || document.body || document.documentElement;
            if (!host || !document.createElement) return;
            winNode = document.createElement('object');
            winNode.setAttribute('border', '0');
            winNode.setAttribute('classid', 'clsid:SAMSUNG-INFOLINK-SEF');
            winNode.style.position = 'absolute';
            winNode.style.left = '-1000px';
            winNode.style.top = '-1000px';
            winNode.style.width = '1px';
            winNode.style.height = '1px';
            host.appendChild(winNode);
            if (isCallableNative(winNode.Open) && isCallableNative(winNode.Execute)) {
                var ok = winNode.Open('Window', '1.000', 'Window');
                if (nativeOk(ok)) {
                    var src = winNode.Execute('GetSource');
                    if (src !== 43 && src !== '43') {
                        var setRet = winNode.Execute('SetSource', 43);
                        reportTvDiag('sef_src', String(src) + '>' + String(setRet));
                    } else {
                        reportTvDiag('sef_src', 'ok=' + String(src));
                    }
                    try { winNode.Close(); } catch (eC) {}
                }
            }
        } catch (eSefWin) {
            reportTvDiag('sef_src', 'exc:' + errText(eSefWin));
        } finally {
            try { if (winNode && winNode.parentNode) winNode.parentNode.removeChild(winNode); } catch (eR) {}
        }
    }

    function mountOrsayPluginNode(node) {
        if (!node || !node.getAttribute || node.getAttribute('data-lite-auto') !== '1') return;
        var hostNative = $('lite-native-host');
        if (!hostNative) return;
        try {
            hostNative.appendChild(node);
            node.style.display = 'block';
            node.style.position = 'absolute';
            node.style.left = '0px';
            node.style.top = '0px';
            node.style.width = '1280px';
            node.style.height = '720px';
            node.style.opacity = '1';
            node.style.zIndex = '1';
        } catch (e) {}
    }

    function tryOrsaySef(rawUrl, loadId) {
        ensureSefWindowMediaSource();
        var sef = orsaySefNode();
        if (!sef) return false;
        var playUrl = orsayPlayUrl(rawUrl);
        var grid = orsayPluginGrid();
        try {
            engineDetach();
            releaseAutoOrsayPlugins('pluginObjectSef');
            mountOrsayPluginNode(sef);
            var seq = player.engineSeq;
            var version = sefOpenPlayer(sef);
            if (!version) return false;
            enterNativePlane('orsay-sef', 'Orsay SEF');
            nativeSession.sef = sef;
            var timeLogged = false;
            var zeroLogged = false;
            var gotInfo = false;
            var areaAppliedOnEvent = false;
            var sefError = function (type, data1) {
                if (seq !== player.engineSeq) return;
                player.orsayTried.sef = true;
                player.lastNativeErr = type + (data1 !== undefined ? ':' + data1 : '');
                if (!player.firstFrame && !ORSAY_FORCE_ENGINE && player.phase === 'film' && !isUnsupportedResolutionErr(player.lastNativeErr, player.lastNativeRes)) {
                    var nextEng = pickOrsayEngine();
                    if (nextEng) {
                        clearStall();
                        engineDetach(false, true);
                        scheduleOrsayRescueEngine(rawUrl, loadId, nextEng, function () { playerProblem('error'); });
                        return;
                    }
                }
                playerProblem('error');
            };
            sef.OnEvent = function (event, data1) {
                if (loadId !== player.loadId || seq !== player.engineSeq) return;
                var type = Number(event);
                noteNativeEvent(type, data1);
                if (type !== 14) {
                    debugLog(type >= 1 && type <= 6 ? 'warn' : 'info', 'SEF OnEvent(' + type + (data1 !== undefined ? ', ' + data1 : '') + ')');
                    if (type <= 9 || type === 12) reportTvDiag('sef_ev', type + ':' + (data1 !== undefined ? data1 : ''));
                }
                if (type === 9) { reportTvDiag(player.phase + '_ev9', '');
                    /* STREAM_INFO_READY: duration and audio tracks are known now */
                    gotInfo = true;
                    extendStall();
                    var area9 = 'n/a';
                    try { area9 = sef.Execute('SetDisplayArea', 0, 0, grid.width, grid.height); } catch (eArea9) { area9 = 'ERR:' + errText(eArea9); }
                    var res9 = '-';
                    try { res9 = sef.Execute('GetVideoResolution') || '-'; } catch (eRes9) {}
                    var dims9 = parseOrsayResolution(res9);
                    if (dims9) player.lastNativeRes = dims9.width + 'x' + dims9.height;
                    reportTvDiag('sef_area9', String(area9) + '|g=' + grid.width + 'x' + grid.height + '|r=' + String(res9));
                    try { player.duration = (Number(sef.Execute('GetDuration')) || 0) / 1000; } catch (eDur) {}
                    readEngineTracks();
                    playerMessage('');
                    updateProgress();
                    showBar();
                } else if (type === 7) {
                    /* RENDERING_START: the first frame is on the video plane */
                    if (!areaAppliedOnEvent) {
                        areaAppliedOnEvent = true;
                        try { sef.Execute('SetDisplayArea', 0, 0, grid.width, grid.height); } catch (eArea7) { reportTvDiag('sef_area_err', errText(eArea7)); }
                    }
                    player.paused = false;
                    player.ev7 = true;
                    markFrame();
                    updateProgress();
                    showBar();
                } else if (type === 12) {
                    /* BUFFERING_COMPLETE */
                    extendStall();
                    player.paused = false;
                    playerMessage('');
                    updateProgress();
                    showBar();
                } else if (type === 11) {
                    /* BUFFERING_START */
                    extendStall();
                    bufferNotice('Буферизация…');
                } else if (type === 13) {
                    /* BUFFERING_PROGRESS (percent) */
                    extendStall();
                    if (!player.firstFrame) bufferNotice('Буферизация… ' + (Number(data1) || 0) + '%');
                } else if (type === 14) {
                    /* CURRENT_PLAYBACK_TIME (ms); 14 with 0 is reported too: the clock runs, the picture does not */
                    var ms = Number(data1) || 0;
                    if (ms <= 0 && !zeroLogged) {
                        zeroLogged = true;
                        reportTvDiag('sef_t14_0', 'ev=' + nativeSession.trail);
                    }
                    if (ms > 0 && !timeLogged) {
                        timeLogged = true;
                        debugLog('info', 'SEF OnEvent(14, ' + ms + ') — playback time running');
                        reportTvDiag('sef_t14', String(ms));
                    }
                    engineClock(ms / 1000);
                    if (!player.duration) {
                        try { player.duration = (Number(sef.Execute('GetDuration')) || 0) / 1000; } catch (eDur2) {}
                    }
                    if (!player.firstFrame && clockFrameOk(ms)) markFrame();
                            preEosFade();
                    updateProgress();
                } else if (type === 8) {
                    /* RENDERING_COMPLETE: end of the clip */
                    endAfterFade(function () { try { sef.Execute('Stop'); } catch (eS) {} });
                } else if (type === 5) {
                    /* NETWORK_SLOW: not fatal, the stall timer still guards the first frame */
                    bufferNotice('Медленная сеть, буферизация…');
                } else if (type >= 1 && type <= 6) {
                    /* CONNECTION_FAILED / AUTHENTICATION_FAILED / STREAM_NOT_FOUND / NETWORK_DISCONNECTED / RENDER_ERROR */
                    var errCode = type + (data1 !== undefined ? ':' + data1 : '');
                    if (isOrsayEcho(type, gotInfo)) {
                        deferOrsayEcho('sef', errCode, function () { if (!gotInfo) sefError(type, data1); });
                        return;
                    }
                    sefError(type, data1);
                }
            };
            try { sef.Execute('Stop'); } catch (eStop) {}
            var inited = sef.Execute('InitPlayer', playUrl);
            debugLog('info', 'SEF InitPlayer -> ' + inited);
            if (!nativeFailed(inited)) {
                var area = 'n/a';
                try { area = sef.Execute('SetDisplayArea', 0, 0, grid.width, grid.height); } catch (eArea) { area = 'ERR:' + errText(eArea); }
                var started = sef.Execute('StartPlayback', 0);
                debugLog('info', 'SEF StartPlayback(0) -> ' + started);
                reportTvDiag('sef_open', 'v=' + version + '|init=' + inited + '|area=' + area + '|start=' + started + '|g=' + grid.width + 'x' + grid.height + '|obj=' + orsayObjectDiag());
                if (!nativeFailed(started)) {
                    player.opened = true;
                    player.paused = false;
                    armStall(orsayStallMs('sef'));
                    showBar();
                    return true;
                }
                reportTvDiag('sef_start_fail', 'v=' + version + '|init=' + inited + '|start=' + started);
            } else {
                reportTvDiag('sef_init_fail', 'v=' + version + '|init=' + inited);
            }
            try { sef.OnEvent = noop; } catch (eMute) {}
            try { sef.Execute('Stop'); } catch (eStop2) {}
            try { sef.Close(); } catch (eClose) {}
            nativeSession.kind = 'html5';
            nativeSession.sef = null;
            setNativePlane(false);
        } catch (eSef) {
            debugLog('error', 'SEF failed: ' + debugStringify(eSef));
            reportTvDiag('sef_exc', debugStringify(eSef));
            nativeSession.kind = 'html5';
            nativeSession.sef = null;
            setNativePlane(false);
        }
        return false;
    }

    /* Driver A.3 — Legacy Player (clsid:SAMSUNG-INFOLINK-PLAYER) for C/D series. */
    function tryOrsayLegacyPlayer(rawUrl, loadId) {
        var pl = orsayPlayerNode();
        if (!pl) return false;
        var playUrl = orsayPlayUrl(rawUrl);
        var grid = orsayPluginGrid();
        try {
            engineDetach();
            releaseAutoOrsayPlugins('pluginObjectPlayer');
            mountOrsayPluginNode(pl);
            var seq = player.engineSeq;
            var live = function () { return loadId === player.loadId && seq === player.engineSeq; };
            enterNativePlane('orsay-player', 'Orsay Player');
            nativeSession.pl = pl;
            var timeLogged = false;
            pl.OnStreamInfoReady = function () {
                if (!live()) return;
                noteNativeEvent(9);
                extendStall();
                debugLog('info', 'Player OnStreamInfoReady');
                reportTvDiag('pl_ev', 'ready');
                try { pl.SetDisplayArea(0, 0, grid.width, grid.height); } catch (ePa9) { reportTvDiag('pl_area_err', errText(ePa9)); }
                try { player.duration = (Number(pl.GetDuration()) || 0) / 1000; } catch (ePd0) {}
                readEngineTracks();
                playerMessage('');
                updateProgress();
                showBar();
            };
            pl.OnRenderingComplete = function () { if (live()) { debugLog('info', 'Player OnRenderingComplete'); endAfterFade(function () { try { pl.Stop(); } catch (eP) {} }); } };
            pl.OnCurrentPlayTime = function (ms) {
                if (!live()) return;
                var msVal = Number(ms) || 0;
                noteNativeEvent(14, msVal);
                if (msVal > 0 && !timeLogged) { timeLogged = true; reportTvDiag('pl_t14', String(msVal)); }
                engineClock(msVal / 1000);
                if (!player.duration) {
                    try { player.duration = (Number(pl.GetDuration()) || 0) / 1000; } catch (ePd) {}
                }
                if (!player.firstFrame && clockFrameOk(msVal)) markFrame();
                preEosFade();
                updateProgress();
            };
            pl.OnBufferingStart = function () { if (live()) { extendStall(); bufferNotice('Буферизация…'); } };
            pl.OnBufferingComplete = function () { if (live()) { noteNativeEvent(12); extendStall(); player.paused = false; playerMessage(''); updateProgress(); showBar(); } };
            pl.OnConnectionFailed = pl.OnNetworkDisconnected = pl.OnRenderError = pl.OnStreamNotFound = function (code) {
                if (!live()) return;
                player.lastNativeErr = 'pl:' + (code !== undefined ? code : 'err');
                debugLog('error', 'Player stream error (' + player.lastNativeErr + ')');
                reportTvDiag('pl_ev', 'err|' + (code !== undefined ? code : '-'));
                playerProblem('error');
            };
            var inited = pl.InitPlayer(playUrl);
            debugLog('info', 'Player InitPlayer -> ' + inited);
            if (!nativeFailed(inited)) {
                try { pl.SetDisplayArea(0, 0, grid.width, grid.height); } catch (ePa) { reportTvDiag('pl_area_err', errText(ePa)); }
                var started = pl.StartPlayback(0);
                debugLog('info', 'Player StartPlayback(0) -> ' + started);
                if (!nativeFailed(started)) {
                    player.opened = true;
                    player.paused = false;
                    armStall(orsayStallMs('player'));
                    showBar();
                    return true;
                }
            }
            reportTvDiag('pl_fail', 'init=' + inited);
        } catch (ePl) {
            debugLog('error', 'Player failed: ' + debugStringify(ePl));
            reportTvDiag('pl_exc', debugStringify(ePl));
        }
        muteNativeCallbacks();
        nativeSession.kind = 'html5';
        nativeSession.pl = null;
        setNativePlane(false);
        return false;
    }

    function openOrsayByKey(key, rawUrl, loadId) {
        if (key === 'avplay') {
            if (!canUseOrsayAvplay()) return false;
            openOrsayAvplay(rawUrl, loadId);
            return true;
        }
        if (key === 'avsdk') {
            if (!canUseOrsayAvplay()) return false;
            openOrsayAvSdk(rawUrl, loadId);
            return true;
        }
        if (key === 'sef') return tryOrsaySef(rawUrl, loadId);
        if (key === 'player') return tryOrsayLegacyPlayer(rawUrl, loadId);
        return false;
    }

    function scheduleOrsayRescueEngine(rawUrl, loadId, engineKey, lastResort) {
        if (engineKey === 'sef') orsaySefNode();
        else if (engineKey === 'player') orsayPlayerNode();
        var seq = player.engineSeq;
        clearTimeout(player.rescueTimer);
        player.rescueTimer = setTimeout(function () {
            player.rescueTimer = null;
            if (loadId !== player.loadId || seq !== player.engineSeq) return;
            markOrsayEngineTried(engineKey);
            if (openOrsayByKey(engineKey, rawUrl, loadId)) return;
            var nextEng = pickOrsayEngine();
            if (nextEng) {
                scheduleOrsayRescueEngine(rawUrl, loadId, nextEng, lastResort);
                return;
            }
            if (lastResort) { lastResort(); return; }
            playerProblem('error');
        }, DECODER_RELEASE_MS);
    }

    /* AVPlay -> SEF rescue on the same stream. The SEF object is attached now (lazily, it does not exist next
       to AVPlay any more) and opened DECODER_RELEASE_MS later; a just-created plugin that is not callable yet
       gets up to two more attempts. */
    function scheduleOrsayRescue(rawUrl, loadId, attempt, lastResort) {
        orsaySefNode();
        var seq = player.engineSeq;
        clearTimeout(player.rescueTimer);
        player.rescueTimer = setTimeout(function () {
            player.rescueTimer = null;
            if (loadId !== player.loadId || seq !== player.engineSeq) return;
            markOrsayEngineTried('sef');
            if (tryOrsaySef(rawUrl, loadId)) return;
            if (!orsaySefNode(false) && attempt < 2) {
                reportTvDiag('sef_wait', String(attempt));
                scheduleOrsayRescue(rawUrl, loadId, attempt + 1, lastResort);
                return;
            }
            markOrsayEngineTried('player');
            if (tryOrsayLegacyPlayer(rawUrl, loadId)) return;
            var nextEng = pickOrsayEngine();
            if (nextEng && openOrsayByKey(nextEng, rawUrl, loadId)) return;
            if (lastResort) { lastResort(); return; }
            playerProblem('error');
        }, DECODER_RELEASE_MS);
    }

    function parseOrsayResolution(raw) {
        if (!raw) return null;
        if (typeof raw === 'object' && Number(raw.width) > 0 && Number(raw.height) > 0) {
            return { width: Number(raw.width), height: Number(raw.height) };
        }
        var parts = String(raw).split('|');
        if (parts.length >= 2) {
            var w = Number(parts[0]) || 0;
            var h = Number(parts[1]) || 0;
            if (w > 0 && h > 0) return { width: w, height: h };
        }
        return null;
    }

    function applyOrsayAvScale(av, grid) {
        var rawRes = '';
        try { rawRes = typeof av.getVideoResolution === 'function' ? av.getVideoResolution() : ''; } catch (e0) { rawRes = ''; }
        var res = parseOrsayResolution(rawRes);
        var aX = 0, aY = 0, aW = grid.width, aH = grid.height;
        var cW = res ? res.width : 0;
        var cH = res ? res.height : 0;
        if (cW > 0 && cH > 0) {
            player.lastNativeRes = cW + 'x' + cH;
            if (cW / cH < (grid.width / grid.height) + 0.02) {
                aW = Math.round(grid.height * cW / cH);
                aX = Math.round((grid.width - aW) / 2);
            } else {
                aH = Math.round(grid.width * cH / cW);
                aY = Math.round((grid.height - aH) / 2);
            }
        }
        /* v10 hid these failures behind empty catch blocks; they are reported now. */
        var areaRet = 'na';
        var areaFailed = false;
        try {
            areaRet = av.setDisplayArea({ left: aX, top: aY, width: aW, height: aH });
            if (nativeFailed(areaRet)) areaFailed = true;
        } catch (eArea) {
            areaFailed = true;
            areaRet = 'ERR';
            debugLog('warn', 'AVPlay setDisplayArea threw: ' + debugStringify(eArea));
            reportTvDiag('av_area_err', errText(eArea) + '|' + aW + 'x' + aH);
        }
        if (areaFailed && grid.width > ORSAY_GRID_W) {
            var sW = cW > 0 && cH > 0 && (cW / cH < (ORSAY_GRID_W / ORSAY_GRID_H) + 0.02) ? Math.round(ORSAY_GRID_H * cW / cH) : ORSAY_GRID_W;
            var sH = cW > 0 && cH > 0 && (cW / cH >= (ORSAY_GRID_W / ORSAY_GRID_H) + 0.02) ? Math.round(ORSAY_GRID_W * cH / cW) : ORSAY_GRID_H;
            var sX = Math.round((ORSAY_GRID_W - sW) / 2);
            var sY = Math.round((ORSAY_GRID_H - sH) / 2);
            var ret960 = 'na';
            try { ret960 = av.setDisplayArea({ left: sX, top: sY, width: sW, height: sH }); } catch (e960) { ret960 = 'ERR'; }
            reportTvDiag('av_area_960', String(areaRet) + '>' + String(ret960));
            areaRet = String(areaRet) + '>960:' + String(ret960);
        }
        try {
            if (typeof av.setCropArea === 'function') {
                var cropRect = (cW > 0 && cH > 0) ? { left: 0, top: 0, width: cW, height: cH } : { left: 0, top: 0, width: 0, height: 0 };
                av.setCropArea(function () {}, function (eCb) { reportTvDiag('av_crop_err', 'cb|' + errText(eCb)); }, cropRect);
            }
        } catch (eCrop) {
            debugLog('warn', 'AVPlay setCropArea threw: ' + debugStringify(eCrop));
            reportTvDiag('av_crop_err', errText(eCrop));
        }
        return (cW > 0 && cH > 0) ? (cW + 'x' + cH + '|a=' + String(areaRet)) : ('none|a=' + String(areaRet));
    }

    /* Driver A.1 — Orsay AVPlay ($MANAGER_WIDGET webapis.avplay.getAVPlay), Lampa's primary Orsay driver. */
    function openOrsayAvplay(rawUrl, loadId) {
        var kept = ORSAY_REUSE && !player.reuseOff && orsayKeep && !engineBusy() ? orsayKeep : null;
        if (kept) orsayKeep = null;
        engineDetach(false, true, false, !!kept);
        /* Lampa parity: AVPlay is the only player object on the page. */
        releaseAutoOrsayPlugins('');
        var seq = player.engineSeq;
        player.engineKind = 'orsay';
        setEngineLabel('Orsay AVPlay');
        var hostOrsay = $('lite-native-host');
        if (hostOrsay && !kept) hostOrsay.innerHTML = '<object id="lite-orsay-video" class="lite-avplayer" style="visibility:hidden;"></object>';
        var grid = orsayGridSize();
        var streamToken = (player.streamToken || 0) + 1;
        player.streamToken = streamToken;
        function live() { return loadId === player.loadId && seq === player.engineSeq; }
        /* the kept instance did not take the new stream: a fresh AVPlay, never a dead seam */
        function reuseFallback(why) {
            if (!live()) return;
            reportTvDiag('av_reuse', 'fallback|' + why + '|' + player.phase);
            player.reuseOff = true;
            clearStall();
            engineDetach(false, true);
            var phase = player.phase;
            player.openTimer = setTimeout(function () {
                player.openTimer = null;
                if (loadId === player.loadId && phase === player.phase) openOrsayAvplay(rawUrl, loadId);
            }, ORSAY_CLEAN_RELEASE_MS);
        }
        function fallback() {
            if (!live()) return;
            markOrsayEngineTried('avplay');
            clearStall();
            engineDetach(false, true);
            player.orsaySefTried = true;
            if (tryOrsaySef(rawUrl, loadId)) return;
            /* The SEF object was attached just now: give the plugin time to come up before giving in. */
            if (!orsaySefNode(false)) {
                scheduleOrsayRescue(rawUrl, loadId, 1, function () { openHtml5Fallback(rawUrl, loadId, 'Orsay plugins did not open the stream'); });
                return;
            }
            if (tryOrsayLegacyPlayer(rawUrl, loadId)) return;
            var nextEng = pickOrsayEngine();
            if (nextEng && openOrsayByKey(nextEng, rawUrl, loadId)) return;
            openHtml5Fallback(rawUrl, loadId, 'Orsay plugins did not open the stream');
        }
        function begin(av, reused) {
                    nativeSession.av = av;
                    enterNativePlane('orsay', 'Orsay AVPlay');
                    var playUrl = orsayPlayUrl(rawUrl);
                    var timeLogged = false;
                    var zeroLogged = false;
                    var scaleDone = false;
                    var gotInfo = false;
                    var openAt = Date.now();
                    if (reused) {
                        nativeSession.plugin = reused.plugin;
                        reportTvDiag('av_reuse', 'open|' + reused.from + '>' + player.phase + '|since_stop=' + (openAt - reused.at) + '|tok=' + streamToken);
                        setTimeout(function () {
                            if (live() && !gotInfo && !player.ev7 && !player.firstFrame) reuseFallback('noev');
                        }, ORSAY_REUSE_WATCH_MS);
                    } else {
                        try { av.init(); } catch (eInit) { reportTvDiag('av_init_err', errText(eInit)); }
                        try { nativeSession.plugin = av.setPlayerPluginObject(); } catch (ePlug) { nativeSession.plugin = null; }
                        reportTvDiag('av_plug', !!nativeSession.plugin + '|t=' + typeof nativeSession.plugin + '|st=' + av.status + '|obj=' + orsayObjectDiag());
                    }
                    /* 0.3.7 (R6) echo guard: until this stream's own 9 / 7, an 8 / 6 within ORSAY_ECHO_MS of open() is taken
                       for the previous stage's echo (logged as av_echo) and only acted on if nothing of ours follows. */
                    function isStreamEcho(type) {
                        return IS_ORSAY && (type === 8 || type === 6) && !gotInfo && !player.ev7 && (Date.now() - openAt) < ORSAY_ECHO_MS;
                    }
                    var avError = function (type, data) {
                        if (!live()) return;
                        markOrsayEngineTried('avplay');
                        player.lastNativeErr = type + (data !== undefined ? ':' + data : '');
                        if (!player.firstFrame && !player.orsaySefTried && player.phase === 'film' && !isUnsupportedResolutionErr(player.lastNativeErr, player.lastNativeRes)) {
                            player.orsaySefTried = true;
                            var st = '-';
                            try { st = String(av.status); } catch (eSt) {}
                            reportTvDiag('av_to_sef', player.lastNativeErr + '|st=' + st + '|ev=' + nativeSession.trail);
                            clearStall();
                            engineDetach(false, true);
                            scheduleOrsayRescue(rawUrl, loadId, 0, null);
                            return;
                        }
                        playerProblem('error');
                    };
                    var webapisOnEvent = orsayWebapisHandler(av);
                    av.onEvent = function (type, data) {
                        if (!live()) return;
                        type = Number(type);
                        orsayForwardEvent(webapisOnEvent, av, type, data);
                        noteNativeEvent(type, data);
                        if (type !== 14) {
                            debugLog(type >= 1 && type <= 6 ? 'warn' : 'info', 'AVPlay onEvent(' + type + (data !== undefined ? ', ' + data : '') + ')');
                            if (type <= 9 || type === 12) reportTvDiag('av_ev', type + ':' + (data !== undefined ? data : ''));
                        }
                        if (type === 9) { reportTvDiag(player.phase + '_ev9', '');
                            gotInfo = true;
                            extendStall();
                            setNativePlane(true);
                            var resInfo = applyOrsayAvScale(av, grid);
                            scaleDone = !!(resInfo && resInfo.indexOf('none|') !== 0);
                            reportTvDiag('av_res', resInfo + '|g=' + grid.width + 'x' + grid.height);
                            try { player.duration = (Number(av.getDuration()) || 0) / 1000; } catch (eDur9) {}
                            readEngineTracks();
                            playerMessage('');
                            updateProgress();
                            showBar();
                        } else if (type === 7) {
                            if (!scaleDone) { var s7 = applyOrsayAvScale(av, grid); scaleDone = !!(s7 && s7.indexOf('none|') !== 0); }
                            player.paused = false;
                            player.ev7 = true;
                            if (!(player.duration > 0)) refreshDuration();
                            markFrame();
                            updateProgress();
                            showBar();
                        } else if (type === 12) {
                            extendStall();
                            if (!scaleDone) { var s12 = applyOrsayAvScale(av, grid); scaleDone = !!(s12 && s12.indexOf('none|') !== 0); }
                            player.paused = false;
                            playerMessage('');
                            updateProgress();
                            showBar();
                        } else if (type === 11) {
                            extendStall();
                            bufferNotice('Буферизация…');
                        } else if (type === 13) {
                            extendStall();
                            if (!player.firstFrame) bufferNotice('Буферизация… ' + (Number(data) || 0) + '%');
                        } else if (type === 14) {
                            var ms = Number(data) || 0;
                            if (ms <= 0 && !zeroLogged) {
                                zeroLogged = true;
                                reportTvDiag('av_t14_0', 'st=' + av.status + '|ev=' + nativeSession.trail);
                            }
                            if (ms > 0 && !scaleDone) { var s14 = applyOrsayAvScale(av, grid); scaleDone = !!(s14 && s14.indexOf('none|') !== 0); }
                            if (ms > 0 && !timeLogged) {
                                timeLogged = true;
                                debugLog('info', 'AVPlay onEvent(14, ' + ms + ') — playback time running');
                                reportTvDiag('av_t14', String(ms));
                            }
                            engineClock(ms / 1000);
                            if (!player.duration) {
                                try { player.duration = (Number(av.getDuration()) || 0) / 1000; } catch (eDur) {}
                            }
                            if (!player.firstFrame && clockFrameOk(ms)) markFrame();
                            preEosFade();
                            updateProgress();
                        } else if (type === 8) {
                            if (isStreamEcho(8)) {
                                reportTvDiag('av_echo', '8|tok=' + streamToken + '|t=' + (Date.now() - openAt) + '|' + player.phase);
                                deferOrsayEcho('av', '8', function () {
                                    if (gotInfo || player.ev7) return;
                                    if (reused) { reuseFallback('ev8'); return; }
                                    endAfterFade(function () { try { av.stop(); } catch (eStop0) {} });
                                });
                                return;
                            }
                            endAfterFade(function () { try { av.stop(); } catch (eStop) {} });
                        } else if (type === 5) {
                            bufferNotice('Медленная сеть, буферизация…');
                        } else if (type >= 1 && type <= 6) {
                            var errCode = type + (data !== undefined ? ':' + data : '');
                            if (isStreamEcho(type) || isOrsayEcho(type, gotInfo)) {
                                reportTvDiag('av_echo', errCode + '|tok=' + streamToken + '|t=' + (Date.now() - openAt) + '|' + player.phase);
                                deferOrsayEcho('av', errCode, function () {
                                    if (gotInfo) return;
                                    if (reused) { reuseFallback('ev' + type); return; }
                                    avError(type, data);
                                });
                                return;
                            }
                            if (reused && !gotInfo && !player.firstFrame) { reuseFallback('ev' + type); return; }
                            avError(type, data);
                        }
                    };
                    var opened = false;
                    var openThrew = false;
                    try { opened = av.open(playUrl); } catch (eOpen) { openThrew = true; debugLog('warn', 'AVPlay open() threw: ' + debugStringify(eOpen)); reportTvDiag('av_open_err', errText(eOpen)); }
                    var openOk = !openThrew && !nativeFailed(opened);
                    debugLog('info', 'AVPlay open -> ' + opened + ' (ok=' + openOk + ')');
                    reportTvDiag('av_open', String(opened) + '|ok=' + openOk + '|cw=' + grid.width + 'x' + grid.height);
                    if (openOk) {
                        player.opened = true;
                        player.paused = false;
                        armStall(orsayStallMs('avplay'));
                        av.play(function () {}, function (err) {
                            if (!live()) return;
                            debugLog('error', 'AVPlay play() failed: ' + debugStringify(err));
                            reportTvDiag('av_play_fail', player.phase + '|' + errText(err));
                            if (!player.firstFrame) {
                                if (reused) { reuseFallback('play'); return; }
                                fallback();
                                return;
                            }
                            playerProblem('error');
                        });
                    } else if (reused) {
                        reuseFallback('open');
                    } else {
                        fallback();
                    }
        }
        if (kept) {
            if (!live()) { orsayKeep = kept; dropOrsayKeep('stale'); return; }
            begin(kept.av, kept);
            return;
        }
        ensureOrsayMediaSource(function () {
            if (!live()) return;
            try {
                window.webapis.avplay.getAVPlay(function (av) {
                    if (!live()) { try { av.destroy(); } catch (e0) {} return; }
                    begin(av, null);
                }, function (err) {
                    debugLog('warn', 'getAVPlay error callback');
                    reportTvDiag('av_get_fail', 'cb|' + errText(err));
                    fallback();
                });
            } catch (eOrsay) {
                debugLog('error', 'getAVPlay failed: ' + debugStringify(eOrsay));
                reportTvDiag('av_get_fail', debugStringify(eOrsay));
                fallback();
            }
        });
    }

    /* Driver A.1b — Orsay AVPlay SDK options mode (av.init({ zIndex: -1, playCallback, bufferingCallback }), MSX tvx-app parity). */
    function openOrsayAvSdk(rawUrl, loadId) {
        engineDetach(false, true);
        releaseAutoOrsayPlugins('');
        var seq = player.engineSeq;
        player.engineKind = 'orsay-sdk';
        setEngineLabel('Orsay AVPlay SDK');
        var hostOrsay = $('lite-native-host');
        if (hostOrsay) hostOrsay.innerHTML = '';
        function live() { return loadId === player.loadId && seq === player.engineSeq; }
        function failSdk(tag, errMsg) {
            if (!live()) return;
            markOrsayEngineTried('avsdk');
            player.lastNativeErr = errMsg || tag;
            reportTvDiag(tag, player.phase + '|' + (errMsg || 'fail'));
            if (!player.firstFrame && !ORSAY_FORCE_ENGINE && !isUnsupportedResolutionErr(player.lastNativeErr, player.lastNativeRes)) {
                var nextEng = pickOrsayEngine();
                if (nextEng) {
                    clearStall();
                    engineDetach(false, true);
                    scheduleOrsayRescueEngine(rawUrl, loadId, nextEng, function () { playerProblem('error'); });
                    return;
                }
            }
            playerProblem('error');
        }
        ensureOrsayMediaSource(function () {
            if (!live()) return;
            try {
                window.webapis.avplay.getAVPlay(function (av) {
                    if (!live()) { try { av.destroy(); } catch (e0) {} return; }
                    nativeSession.av = av;
                    enterNativePlane('orsay-sdk', 'Orsay AVPlay SDK');
                    var playUrl = orsayPlayUrl(rawUrl);
                    var zeroLogged = false;
                    var timeLogged = false;
                    var initOk = true;
                    try {
                        av.init({
                            zIndex: -1,
                            playCallback: {
                                oncurrentplaytime: function (t) {
                                    if (!live()) return;
                                    var ms = (typeof t === 'object' && t !== null && t.millisecond !== undefined) ? (Number(t.millisecond) || 0) : (Number(t) || 0);
                                    noteNativeEvent(14, ms);
                                    if (ms <= 0 && !zeroLogged) {
                                        zeroLogged = true;
                                        reportTvDiag('avsdk_t0', 'st=' + av.status + '|ev=' + nativeSession.trail);
                                    }
                                    if (ms > 0 && !timeLogged) {
                                        timeLogged = true;
                                        debugLog('info', 'AVPlay SDK time running: ' + ms);
                                        reportTvDiag('avsdk_t14', String(ms));
                                    }
                                    engineClock(ms / 1000);
                                    if (!player.duration) {
                                        try { player.duration = (Number(av.getDuration ? av.getDuration() : av.duration) || 0) / 1000; } catch (eD) {}
                                    }
                                    if (!player.firstFrame && clockFrameOk(ms)) markFrame();
                            preEosFade();
                                    updateProgress();
                                },
                                onstreamcompleted: function () {
                                    if (!live()) return;
                                    noteNativeEvent(8);
                                    try { av.stop(); } catch (eS) {}
                                    onPlaybackEnded();
                                },
                                onerror: function (err) {
                                    if (!live()) return;
                                    var txt = errText(err);
                                    noteNativeEvent(6, txt);
                                    failSdk('avsdk_err', txt);
                                }
                            },
                            bufferingCallback: {
                                onbufferingstart: function () {
                                    if (!live()) return;
                                    noteNativeEvent(11);
                                    extendStall();
                                    bufferNotice('Буферизация…');
                                },
                                onbufferingprogress: function (pct) {
                                    if (!live()) return;
                                    noteNativeEvent(13, pct);
                                    extendStall();
                                },
                                onbufferingcomplete: function () {
                                    if (!live()) return;
                                    noteNativeEvent(12);
                                    extendStall();
                                    player.paused = false;
                                    playerMessage('');
                                    try { if (!player.duration) player.duration = (Number(av.getDuration ? av.getDuration() : av.duration) || 0) / 1000; } catch (eD2) {}
                                    updateProgress();
                                    showBar();
                                }
                            }
                        });
                    } catch (eInit) {
                        initOk = false;
                        reportTvDiag('avsdk_init_err', errText(eInit));
                    }
                    reportTvDiag('avsdk_init', (initOk ? 'ok' : 'err') + '|st=' + av.status + '|obj=' + orsayObjectDiag());
                    if (!initOk) { failSdk('avsdk_init_fail', 'init'); return; }
                    var opened = false;
                    var openThrew = false;
                    try { opened = av.open(playUrl); } catch (eOpen) { openThrew = true; reportTvDiag('avsdk_open_err', errText(eOpen)); }
                    var openOk = !openThrew && !nativeFailed(opened);
                    reportTvDiag('avsdk_open', String(opened) + '|ok=' + openOk);
                    if (openOk) {
                        player.opened = true;
                        player.paused = false;
                        armStall(orsayStallMs('avsdk'));
                        try {
                            av.play(function () {}, function (err) { failSdk('avsdk_play_err', errText(err)); });
                        } catch (ePlay) {
                            failSdk('avsdk_play_exc', errText(ePlay));
                        }
                    } else {
                        failSdk('avsdk_open_fail', String(opened));
                    }
                }, function (err) {
                    failSdk('avsdk_get_fail', errText(err));
                });
            } catch (eGet) {
                failSdk('avsdk_get_exc', errText(eGet));
            }
        });
    }

    /* Driver B (reserve in /tv/lite) — Tizen AVPlay for Tizen 2.x–4.x that land on the lite portal. */
    function openTizenAvplay(rawUrl, loadId) {
        var absUrl = toAbsoluteUrl(rawUrl);
        engineDetach();
        var host = $('lite-native-host');
        if (host) host.innerHTML = '<object id="lite-avplayer" class="lite-avplayer" type="application/avplayer"></object>';
        enterNativePlane('tizen', 'Tizen AVPlay');
        var avp = window.webapis.avplay;
        try {
            try { avp.close(); } catch (eClose) {}
            avp.open(absUrl);
            avp.setDisplayRect(0, 0, TIZEN_GRID_W, TIZEN_GRID_H);
            avp.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
            try { if (avp.setSilentSubtitle) avp.setSilentSubtitle(false); } catch (eS) {}
            avp.setListener({
                onbufferingstart: function () { if (loadId === player.loadId) bufferNotice('Буферизация…'); },
                onbufferingcomplete: function () { if (loadId === player.loadId) { player.paused = false; markFrame(); updateProgress(); } },
                oncurrentplaytime: function () {
                    if (loadId !== player.loadId) return;
                    try { engineClock((avp.getCurrentTime() || 0) / 1000); } catch (eT) {}
                    try { player.duration = (avp.getDuration() || 0) / 1000; } catch (eD) {}
                    updateProgress();
                },
                onstreamcompleted: function () {
                    if (loadId !== player.loadId) return;
                    try { avp.stop(); } catch (eC) {}
                    onPlaybackEnded();
                },
                onerror: function (code) {
                    if (loadId !== player.loadId) return;
                    debugLog('error', 'Tizen onerror: ' + code);
                    playerProblem('error');
                }
            });
            player.opened = true;
            armStall(15000);
            avp.prepareAsync(function () {
                if (loadId !== player.loadId) return;
                debugLog('info', 'Tizen prepareAsync ok -> play()');
                avp.play();
                player.paused = false;
                player.ev7 = true;
                markFrame();
                updateProgress();
                showBar();
            }, function (err) {
                if (loadId !== player.loadId) return;
                debugLog('error', 'Tizen prepareAsync failed: ' + debugStringify(err));
                playerProblem('error');
            });
            return true;
        } catch (eTizen) {
            debugLog('error', 'Tizen AVPlay failed: ' + debugStringify(eTizen));
            try { avp.close(); } catch (eClose2) {}
            nativeSession.kind = 'html5';
            setNativePlane(false);
            return false;
        }
    }

    /* Player factory. Every stage (intro → pre-roll → film) goes through here: the previous stream is
       stopped and closed first and, on a TV, the next open() waits DECODER_RELEASE_MS for the decoder.
       orsayTried resets per stage so a buffer timeout in intro/ad never burns primary AVPlay for film. */
    function openWithEngine(rawUrl, loadId) {
        if (loadId !== player.loadId) return;
        /* v10 race: a pending open of the previous stage (intro) fired after the film had started and
           re-opened intro.video_url under the film flag. Only one deferred open may exist. */
        clearEngineTimers();
        player.orsayTried = {};
        player.orsaySefTried = false;
        player.stallDeadline = 0;
        player.stallBumpAt = 0;
        if (engineBusy()) engineDetach(player.firstFrame, false, true);
        if (IS_TV && player.lastReleaseAt) {
            var since = new Date().getTime() - player.lastReleaseAt;
            var wait = IS_ORSAY ? (orsayKeep ? ORSAY_REUSE_RELEASE_MS : (player.lastReleaseClean ? ORSAY_CLEAN_RELEASE_MS : ORSAY_STAGE_RELEASE_MS)) : DECODER_RELEASE_MS;
            if (since >= 0 && since < wait) {
                /* lastReleaseAt is kept until the open really happens: a superseding stage still waits. */
                var seq = player.engineSeq;
                var phase = player.phase;
                player.openTimer = setTimeout(function () {
                    player.openTimer = null;
                    if (loadId !== player.loadId || seq !== player.engineSeq || phase !== player.phase) {
                        reportTvDiag('open_drop', phase + '>' + player.phase);
                        return;
                    }
                    player.lastReleaseAt = 0;
                    openWithEngineNow(rawUrl, loadId);
                }, wait - since);
                return;
            }
            player.lastReleaseAt = 0;
        }
        openWithEngineNow(rawUrl, loadId);
    }

    function openWithEngineNow(rawUrl, loadId) {
        if (loadId !== player.loadId) return;
        player.currentOpenUrl = rawUrl;
        debugEnv(rawUrl);
        reportTvDiag(player.phase + '_open', player.engineKind || '');
        player.firstFrame = false;
        player.ev7 = false;
        player.clockLastMs = 0;
        player.clockRises = 0;
        player.preFaded = false;
        player.ready = false;
        player.opened = false;
        player.lastNativeErr = '';
        player.orsaySefTried = false;
        player.duration = 0;
        player.currentTime = 0;
        if (IS_ORSAY) {
            if (ORSAY_FORCE_ENGINE) {
                reportTvDiag('force', ORSAY_FORCE_ENGINE);
                if (openOrsayByKey(ORSAY_FORCE_ENGINE, rawUrl, loadId)) return;
            } else {
                var chosen = pickOrsayEngine();
                if (chosen) {
                    if (chosen === 'sef' || chosen === 'player') markOrsayEngineTried(chosen);
                    if (openOrsayByKey(chosen, rawUrl, loadId)) return;
                }
            }
            if (!ORSAY_FORCE_ENGINE) {
                if (!player.orsayTried.sef) { markOrsayEngineTried('sef'); if (tryOrsaySef(rawUrl, loadId)) return; }
                if (!player.orsayTried.player) { markOrsayEngineTried('player'); if (tryOrsayLegacyPlayer(rawUrl, loadId)) return; }
            }
            openHtml5Fallback(rawUrl, loadId, 'no Orsay plugin answered');
            return;
        }
        if (canUseTizenAvplay() && openTizenAvplay(rawUrl, loadId)) return;
        openHtml5Fallback(rawUrl, loadId, IS_TIZEN ? 'no Tizen AVPlay' : '');
    }

    function openHtml5Fallback(rawUrl, loadId, reason) {
        if (loadId !== player.loadId) return;
        engineDetach();
        setNativePlane(false);
        player.engineKind = 'html5';
        nativeSession.kind = 'html5';
        setEngineLabel(IS_ORSAY ? 'HTML5 (no Orsay API)' : IS_TIZEN ? 'HTML5 (no Tizen API)' : 'HTML5');
        debugLog(reason ? 'warn' : 'info', 'engine: HTML5 <video>' + (reason ? ' — ' + reason : ''));
        reportTvDiag('html5', (reason || 'default') + '|' + player.phase);
        if (IS_TV && reason) debugOpen();
        var video = $('lite-video');
        show(video);
        video.src = normalizeTvUrl(rawUrl);
        try { video.load(); } catch (e) {}
        try {
            var started = video.play();
            if (started && typeof started.then === 'function') started.then(null, function () {});
        } catch (e2) {}
        player.opened = true;
        player.paused = false;
        armStall();
        showBar();
    }

    function updateAdOverlay(current, duration) {
        var badge = $('lite-ad-badge');
        var skip = $('lite-ad-skip');
        var rem = duration > 0 ? Math.max(0, Math.ceil(duration - current)) : '';
        if (badge) {
            setText(badge, rem !== '' ? ('Реклама · ' + rem + ' сек') : 'Реклама');
            show(badge);
        }
        if (skip && player.adSkipAfter !== null && player.adSkipAfter !== undefined) {
            if (current >= player.adSkipAfter) {
                player.adCanSkip = true;
                setText(skip, 'Пропустить рекламу');
                addClass(skip, 'is-focused');
            } else {
                player.adCanSkip = false;
                setText(skip, 'Пропустить через ' + Math.max(1, Math.ceil(player.adSkipAfter - current)) + ' сек');
                removeClass(skip, 'is-focused');
            }
            show(skip);
        } else if (skip) {
            hide(skip);
        }
    }

    var AD_PREPARE_WAIT_MS = 2500;

    /* ---------- v15 cinema pipeline: intro cache, poster / veil, film first-bytes probe, hand-over ---------- */

    var introCache = { cfg: null, pending: null, images: [] };

    function introCacheValid(cfg) {
        return !!cfg && typeof cfg === 'object' && typeof cfg.enabled === 'boolean';
    }

    /* Only a Media Node intro URL is played: https, a host other than this portal, the node route and its token. */
    function isBridgeMediaUrl(url) {
        return !!BRIDGE && typeof url === 'string' && url.indexOf(String(BRIDGE.basePath) + '/media/') === 0;
    }

    function safeIntroUrl(url) {
        if (!url || typeof url !== 'string') return '';
        if (BRIDGE) return isBridgeMediaUrl(url) ? url : '';
        var m = url.match(NODE_INTRO_URL);
        if (!m) return '';
        var loc = window.location;
        if (loc && loc.hostname && m[1].toLowerCase() === String(loc.hostname).toLowerCase()) return '';
        return url;
    }

    /* No usable node URL = no intro (the film is never blocked, nothing is fetched from this portal). */
    function sanitizeIntroConfig(cfg) {
        if (!introCacheValid(cfg)) return null;
        var out = {};
        for (var k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) out[k] = cfg[k];
        out.video_url = safeIntroUrl(cfg.video_url);
        out.webm_url = safeIntroUrl(cfg.webm_url) || null;
        out.still_url = safeIntroUrl(cfg.still_url);
        out.poster_url = safeIntroUrl(cfg.poster_url) || out.still_url;
        if (!out.video_url) out.enabled = false;
        return out;
    }

    function readIntroCache() {
        if (introCache.cfg) return introCache.cfg;
        /* Bridge mode: /tv/<key>/media/<id> links die with the player's MediaRegistry, so the intro config lives only in this page. */
        if (BRIDGE) return introCache.cfg;
        try {
            var raw = window.localStorage ? window.localStorage.getItem(INTRO_CACHE_KEY) : null;
            var parsed = raw ? JSON.parse(raw) : null;
            var cached = parsed ? sanitizeIntroConfig(parsed.cfg) : null;
            if (cached) introCache.cfg = cached;
        } catch (e) {}
        return introCache.cfg;
    }

    function storeIntroCache(cfg) {
        if (!introCacheValid(cfg)) return;
        introCache.cfg = cfg;
        if (BRIDGE) return;
        try {
            if (window.localStorage) window.localStorage.setItem(INTRO_CACHE_KEY, JSON.stringify({ at: new Date().getTime(), cfg: cfg }));
        } catch (e) {}
    }

    /* Poster / still are decoded before Play, so #lite-intro-poster paints at 0 ms. */
    function preloadIntroImages(cfg) {
        if (!cfg || !cfg.enabled || typeof window.Image !== 'function') return;
        var urls = [cfg.poster_url, cfg.still_url];
        for (var i = 0; i < urls.length; i++) {
            if (!urls[i]) continue;
            try {
                var img = new window.Image();
                img.src = normalizeTvUrl(urls[i]);
                introCache.images.push(img);
            } catch (e) {}
        }
        if (introCache.images.length > 6) introCache.images = introCache.images.slice(introCache.images.length - 4);
    }

    /* Boot prefetch + background revalidation; resolves with the freshest known config (or null). */
    function refreshIntroConfig() {
        if (introCache.pending) return introCache.pending;
        introCache.pending = api.introConfig().then(function (cfg) {
            introCache.pending = null;
            cfg = sanitizeIntroConfig(cfg);
            if (introCacheValid(cfg)) {
                storeIntroCache(cfg);
                preloadIntroImages(cfg);
                return cfg;
            }
            return readIntroCache();
        }, function () {
            introCache.pending = null;
            return readIntroCache();
        });
        return introCache.pending;
    }

    function isHtml5Stage() {
        return nativeSession.kind === 'html5' && !IS_ORSAY && !IS_TIZEN;
    }

    function showIntroPoster(url, hold) {
        var img = $('lite-intro-poster');
        var src = url ? normalizeTvUrl(url) : '';
        if (!img || !src) return false;
        clearTimeout(player.posterTimer);
        player.posterTimer = null;
        if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        removeClass(img, 'is-faded');
        fadeOpacity('poster', img, 1, 1, 0, null);
        if (hold) addClass(img, 'is-hold'); else removeClass(img, 'is-hold');
        show(img);
        var vignette = $('lite-hold-vignette');
        if (vignette) { if (hold) show(vignette); else hide(vignette); }
        return true;
    }

    function fadeIntroPoster() {
        var img = $('lite-intro-poster');
        if (!img || hasClass(img, 'is-hidden')) return;
        hide($('lite-hold-vignette'));
        clearTimeout(player.posterTimer);
        player.posterTimer = null;
        var posterId = player.loadId;
        /* 0.3.6: stepped JS dissolve into the clip's first frame (VEIL_IN_MS), then the poster leaves the layout */
        fadeOpacity('poster', img, opacityLevel('poster', 1), 0, VEIL_IN_MS, function () {
            if (posterId === player.loadId) hideIntroPoster();
        });
    }

    function hideIntroPoster() {
        clearTimeout(player.posterTimer);
        player.posterTimer = null;
        stopFade('poster');
        var img = $('lite-intro-poster');
        if (img) {
            hide(img);
            addClass(img, 'is-faded');
            removeClass(img, 'is-hold');
        }
        hide($('lite-hold-vignette'));
    }

    function veilIsOn() {
        var veil = $('lite-transition-veil');
        return !!veil && hasClass(veil, 'is-on');
    }

    /* 0.3.6 stepped opacity driver. Maple WebKit 537 (Orsay) drops a bare CSS opacity transition over the native video
       plane when nothing reflows, so the veil and the intro poster jumped instead of fading. Both are now faded by JS in
       VEIL_STEP_MS steps (inline opacity, CSS transition off via .is-instant); done() runs once the target is reached and
       never for a superseded fade. */
    function fadeOpacity(slot, node, from, to, ms, done, ease) {
        var fades = player.fades || (player.fades = {});
        var prev = fades[slot];
        if (prev && prev.timer) clearTimeout(prev.timer);
        var anim = { level: from, to: to, timer: null };
        fades[slot] = anim;
        addClass(node, 'is-instant');
        var start = new Date().getTime();
        var steps = 0;
        var firstMs = -1;
        function step() {
            if (fades[slot] !== anim) return;
            var spent = new Date().getTime() - start;
            var t = ms > 0 ? spent / ms : 1;
            if (!(t < 1)) t = 1;
            if (t < 0) t = 0;
            /* 0.3.7: ease-in-out (smoothstep) for the long mid-clip cut; linear otherwise */
            var k = ease ? t * t * (3 - 2 * t) : t;
            anim.level = from + (to - from) * k;
            paintLevel(slot, node, anim.level);
            steps += 1;
            if (steps === 2) firstMs = spent;
            if (t >= 1) {
                anim.timer = null;
                if (slot === 'veil' && ms > 0) reportTvDiag('veil_steps', VEIL_MODE + '|' + to + '|' + steps + '|' + firstMs + '|' + spent);
                if (done) done();
                return;
            }
            anim.timer = setTimeout(step, VEIL_STEP_MS);
        }
        step();
    }

    /* 0.3.7 (F2): how a level reaches the screen. Maple WebKit 537 over the AVPlay plane has shown the veil fading as a
       hard cut with plain opacity; 'rgba' keeps opacity 1 and fades the background's alpha on a composited layer,
       'dither' draws 0 / 25 / 50 / 75 / 100 % as ordered-dither tiles (no alpha blending at all). Each step forces a
       reflow (offsetHeight). The intro poster is always faded by opacity. */
    var VEIL_DITHER = {
        25: 'url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFUlEQVR42mNg5+b7zwAEMBoTEFQBAMH8BH31bYWoAAAAAElFTkSuQmCC)',
        50: 'url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAGElEQVR42mNg5+b7zwAEMJoBmQOmCaoAACWXCPkxRr6wAAAAAElFTkSuQmCC)',
        75: 'url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAF0lEQVR42mNg5+b7j4wZQADGANMEVQAA1V8NdRdFm3UAAAAASUVORK5CYII=)'
    };

    function paintLevel(slot, node, level, mode) {
        if (!node || !node.style) return;
        var how = slot === 'veil' ? (mode || player.veilModeNow || VEIL_MODE) : 'alpha';
        var value = Math.round(level * 1000) / 1000;
        try {
            if (how === 'rgba') {
                node.style.backgroundImage = 'none';
                node.style.opacity = '1';
                node.style.backgroundColor = 'rgba(7, 11, 14, ' + value + ')';
                if (!node.style.webkitTransform) node.style.webkitTransform = 'translate3d(0, 0, 0)';
            } else if (how === 'dither') {
                var q = Math.round(level * 4) * 25;
                node.style.opacity = '1';
                node.style.backgroundColor = q >= 100 ? '#070b0e' : 'transparent';
                node.style.backgroundImage = q > 0 && q < 100 ? VEIL_DITHER[q] : 'none';
            } else {
                if (slot === 'veil') { node.style.backgroundImage = 'none'; node.style.backgroundColor = '#070b0e'; }
                node.style.opacity = String(value);
            }
            if (slot === 'veil') void node.offsetHeight;
        } catch (e) {}
    }

    function opacityLevel(slot, fallback) {
        var anim = player.fades && player.fades[slot];
        return anim ? anim.level : fallback;
    }

    function stopFade(slot) {
        var anim = player.fades && player.fades[slot];
        if (anim && anim.timer) clearTimeout(anim.timer);
        if (player.fades) player.fades[slot] = null;
    }

    /* #lite-transition-veil: on = #070b0e cover. Rises in VEIL_OUT_MS (DISSOLVE_MS in HTML5), lifts in VEIL_IN_MS;
       instant = at once. player.veilFullAt = the moment it is fully opaque (see veilReadyIn). */
    function setVeil(on, dissolve, instant, spanMs, ease) {
        var veil = $('lite-transition-veil');
        if (!veil) return;
        var wasOn = hasClass(veil, 'is-on');
        var level = opacityLevel('veil', wasOn ? 1 : 0);
        var now = new Date().getTime();
        var target = on ? 1 : 0;
        removeClass(veil, 'is-dissolve');
        /* 0.3.7: the current level is painted (inline) before .is-on is set: no frame of full black at a fade's start */
        addClass(veil, 'is-instant');
        paintLevel('veil', veil, instant ? target : level);
        if (on) addClass(veil, 'is-on'); else removeClass(veil, 'is-on');
        if (instant) {
            player.veilFullAt = on ? now - VEIL_HOLD_MS : 0;
            fadeOpacity('veil', veil, target, target, 0, null);
            return;
        }
        if (on && wasOn) return;   /* already rising / up: its schedule stands, a second call never restarts the fade */
        var span = spanMs > 0 ? spanMs : (dissolve ? DISSOLVE_MS : (on ? VEIL_OUT_MS : VEIL_IN_MS));
        var ms = Math.max(0, Math.round(span * Math.abs(target - level)));
        player.veilFullAt = on ? now + ms : 0;
        fadeOpacity('veil', veil, level, target, ms, null, !!ease);
    }

    /* ms until the veil has been fully up for VEIL_HOLD_MS (0: the decoder may be switched now); -1: the veil is not up. */
    function veilReadyIn() {
        if (!veilIsOn()) return -1;
        return Math.max(0, (player.veilFullAt || 0) + VEIL_HOLD_MS - new Date().getTime());
    }

    /* HTML5 only: the outgoing stage's sound fades with the picture. Orsay keeps its hardware volume. */
    function fadeVideoVolume(ms) {
        var video = $('lite-video');
        if (!video) return;
        clearInterval(player.volumeTimer);
        var start = 1;
        try { if (typeof video.volume === 'number' && !isNaN(video.volume)) start = video.volume; } catch (e) {}
        if (player.volumeBefore < 0) player.volumeBefore = start;
        var steps = Math.max(1, Math.round(ms / 60));
        var step = 0;
        player.volumeTimer = setInterval(function () {
            step += 1;
            try { video.volume = Math.max(0, start * (1 - step / steps)); } catch (e2) {}
            if (step >= steps) {
                clearInterval(player.volumeTimer);
                player.volumeTimer = null;
            }
        }, 60);
    }

    function restoreVideoVolume() {
        clearInterval(player.volumeTimer);
        player.volumeTimer = null;
        if (player.volumeBefore < 0) return;
        var video = $('lite-video');
        try { if (video) video.volume = player.volumeBefore; } catch (e) {}
        player.volumeBefore = -1;
    }

    /* Covers the outgoing stage with the veil (400 ms on native planes, 900 ms dissolve + volume fade in
       HTML5) and runs next() underneath it: the decoder re-initialisation between Intro, Pre-roll and Film
       is never seen. The veil lifts on the next stage's first frame (markFrame / RENDERING_START 7). */
    /* ?veiltest=1 (F2): from the intro's 3rd second the veil is held at 25 / 50 / 75 % for VEIL_TEST_HOLD_MS each, in the
       order alpha, rgba, dither (9 holds), every hold logged as veil_test. The owner names the mode that looked right. */
    var VEIL_TEST_HOLD_MS = 1000;

    function runVeilTest(loadId) {
        var veil = $('lite-transition-veil');
        if (!veil || loadId !== player.loadId || player.phase !== 'intro') return;
        var modes = ['alpha', 'rgba', 'dither'];
        var levels = [25, 50, 75];
        var i = 0;
        player.veilTestActive = true;
        reportTvDiag('veil_test', 'start|default=' + VEIL_MODE);
        function next() {
            if (loadId !== player.loadId || player.phase !== 'intro') { player.veilTestActive = false; player.veilModeNow = ''; return; }
            if (i >= modes.length * levels.length) {
                player.veilModeNow = '';
                paintLevel('veil', veil, 0, 'alpha');
                paintLevel('veil', veil, 0);
                removeClass(veil, 'is-on');
                player.veilTestActive = false;
                reportTvDiag('veil_test', 'end');
                if (AUDIO_TEST && !player.audioTestDone) { player.audioTestDone = true; runAudioTest(loadId); return; }
                evaluateIntroHandoff(loadId);
                return;
            }
            var mode = modes[Math.floor(i / levels.length)];
            var pct = levels[i % levels.length];
            player.veilModeNow = mode;
            addClass(veil, 'is-instant');
            paintLevel('veil', veil, 0, 'alpha');
            paintLevel('veil', veil, pct / 100, mode);
            reportTvDiag('veil_test', mode + '|' + pct);
            i += 1;
            setTimeout(next, VEIL_TEST_HOLD_MS);
        }
        next();
    }

    /* ?audiotest=1 (F6): the volume methods this TV offers, a stepped fade to AUDIO_FLOOR and back on the intro, the
       volume read back after each half (audio_test). The owner watches the Volume OSD and reports what it showed. */
    var AUDIO_TEST_FADE_MS = 2000;

    function runAudioTest(loadId) {
        if (loadId !== player.loadId || player.phase !== 'intro') return;
        var ac = window.webapis && window.webapis.audiocontrol;
        var names = [];
        if (ac) {
            for (var name in ac) {
                try { if (typeof ac[name] === 'function') names.push(name); } catch (e) {}
            }
        }
        var api = orsayPluginApi;
        reportTvDiag('audio_test', 'methods=' + (names.length ? names.sort().join(',') : 'none') + '|banner=' + (api && typeof api.SetBannerState === 'function' ? 1 : 0));
        var control = orsayAudioControl();
        if (!control) { reportTvDiag('audio_test', 'skip|no_audiocontrol'); return; }
        var before = readVolume(control);
        player.audioTestActive = true;
        reportTvDiag('audio_test', 'start|vol=' + before + '|floor=' + AUDIO_FLOOR);
        audioFadeOut(AUDIO_TEST_FADE_MS, 'audiotest');
        setTimeout(function () {
            reportTvDiag('audio_test', 'down|vol=' + readVolume(control) + '|banner_state=' + seamAudio.banner);
            audioFadeIn(AUDIO_TEST_FADE_MS, 'audiotest');
            setTimeout(function () {
                var after = readVolume(control);
                reportTvDiag('audio_test', 'end|vol=' + after + '|restored=' + (after === before ? 1 : 0) + '|banner_state=' + seamAudio.banner);
                player.audioTestActive = false;
                if (loadId === player.loadId) evaluateIntroHandoff(loadId);
            }, AUDIO_TEST_FADE_MS + 500);
        }, AUDIO_TEST_FADE_MS + 500);
    }

    function coverStage(loadId, next) {
        if (loadId !== player.loadId) return;
        clearTimeout(player.veilTimer);
        player.veilTimer = null;
        if (!$('lite-transition-veil')) {
            hideIntroPoster();
            next();
            return;
        }
        /* 0.3.6: a veil that is already rising (pre-EOS fade) is waited for too: the switch happens only after it has been
           fully up for VEIL_HOLD_MS, never half-way through the fade. */
        var cut = !!player.veilCut;
        player.veilCut = false;
        if (!veilIsOn()) {
            var html5 = isHtml5Stage();
            if (cut && !html5) setVeil(true, false, false, VEIL_OUT_CUT_MS, true);
            else setVeil(true, html5, false);
            if (html5) fadeVideoVolume(DISSOLVE_MS);
        }
        var wait = veilReadyIn();
        /* 0.3.7 (F3): the sound goes down together with the picture; the decoder stops only after both */
        audioFadeOut(Math.max(0, wait - VEIL_HOLD_MS), 'cover');
        wait = Math.max(wait, audioFadeLeft());
        reportTvDiag('veil_fade', player.phase + '|cover|wait=' + wait + (cut ? '|cut' : ''));
        var from = player.phase;
        function go() {
            player.veilTimer = null;
            if (loadId !== player.loadId) return;
            player.seamFrom = from;
            player.seamFullAt = player.veilFullAt || new Date().getTime();
            player.seamLabel = false;
            hideIntroPoster();
            next();
        }
        if (wait <= 0) go();
        else player.veilTimer = setTimeout(go, wait);
    }

    /* ---- 0.3.5: the PC bridge pre-fetches into its RAM; the TV only polls how far it is ---- */
    function bridgeMediaId(rawUrl) {
        if (!BRIDGE || player.bridgeWarmOff || !rawUrl) return '';
        var m = /\/media\/([A-Za-z0-9_\-]{8,40})(?:[?#].*)?$/.exec(String(rawUrl));
        return m ? m[1] : '';
    }

    /* onState(status) -> true when the watch is over. Returns a handle with stop(). */
    function bridgeWarmStart(role, mediaId, loadId, onState) {
        var stopped = false;
        var ctl = { timer: null, stop: function () { stopped = true; clearTimeout(ctl.timer); } };
        function poll() {
            if (stopped || loadId !== player.loadId) return;
            api.bridgeWarmStatus(mediaId).then(function (st) {
                if (stopped || loadId !== player.loadId) return;
                if (!onState(st || {})) ctl.timer = setTimeout(poll, BRIDGE_WARM_POLL_MS);
            }, function () {
                if (stopped || loadId !== player.loadId) return;
                ctl.timer = setTimeout(poll, BRIDGE_WARM_POLL_MS * 2);
            });
        }
        api.bridgeWarm(role, mediaId).then(function (answer) {
            if (stopped || loadId !== player.loadId) return;
            var item = answer && answer.items && answer.items[0];
            if (!item || !item.accepted) { onState({ done: true, error: 'warm_refused', status: 0 }); return; }
            poll();
        }, function () {
            if (!stopped && loadId === player.loadId) onState({ done: true, error: 'warm_refused', status: 0 });
        });
        return ctl;
    }

    function bridgeWarmClear(role) {
        if (!BRIDGE) return;
        try { api.bridgeWarmClear(role)['catch'](function () {}); } catch (e) {}
    }

    function warmViaBridge(mediaId, role, loadId, name, onDone) {
        var startedAt = new Date().getTime();
        player.warmPolls.push(bridgeWarmStart(role, mediaId, loadId, function (st) {
            var spent = new Date().getTime() - startedAt;
            if (st.ready) { reportTvDiag(name + '_warm', 'ok|bytes=' + st.bytes + '|t=' + spent); if (onDone) onDone('ok'); return true; }
            if (st.error === 'warm_refused') { reportTvDiag(name + '_warm', 'refused'); if (onDone) onDone('none'); return true; }
            if ((st.done && st.error) || spent > FILM_WAIT_LIMIT_MS) { reportTvDiag(name + '_warm', 'st' + (st.status || 0) + '|t=' + spent); if (onDone) onDone('st' + (st.status || 0)); return true; }
            return false;
        }));
    }

    function probeViaBridge(rawUrl, loadId, mediaId) {
        cancelFilmProbe(true);
        player.filmBytesReady = false;
        player.probeTimedOut = false;
        var startedAt = new Date().getTime();
        if (!player.probeFirstAt) player.probeFirstAt = startedAt;
        player.probeBridge = bridgeWarmStart('film', mediaId, loadId, function (st) {
            var now = new Date().getTime();
            if (st.error === 'warm_refused') {
                /* The bridge would not hold it (limits): the old first-bytes probe still works. */
                player.probeBridge = null;
                player.bridgeWarmOff = true;
                probeStreamFirstBytes(rawUrl, loadId);
                return true;
            }
            if (st.ready) {
                player.probeBridge = null;
                player.filmBytesReady = true;
                reportTvDiag('film_probe', 'bridge_ready|bytes=' + st.bytes + '|t=' + (now - startedAt) + '|source=' + playSource(player.card));
                onFilmBytes(loadId);
                return true;
            }
            /* The bridge itself retries a cold node for FILM_WAIT_LIMIT_MS; only its final failure kills the start. */
            if ((st.done && st.error) || now - player.probeFirstAt > FILM_WAIT_LIMIT_MS + 5000) {
                player.probeBridge = null;
                var deadError = new Error('FILM_UNAVAILABLE');
                deadError.status = st.done && st.status >= 400 ? 502 : 504;
                reportTvDiag('film_probe', 'dead|' + (st.error || 'timeout') + '|t=' + (now - startedAt));
                player.streamError = deadError;
                if (player.phase === 'ad') return true;   /* 0.3.7: the pre-roll plays out, startFilmStage reports it */
                abortStreamError(deadError, loadId);
                return true;
            }
            return false;
        });
    }

    function probeBusy() {
        return !!(player.probeXhr || player.probeTimer || player.probeBridge);
    }

    /* A clock tick (14, ms > 0) is only a stand-in for RENDERING_START (7): it counts after 7 or after enough playback time. */
    function clockFrameOk(ms) {
        if (!(ms > 0)) return false;
        if (player.ev7) return true;
        /* 0.3.6: two ticks with a real rise of the clock, past ORSAY_CLOCK_FRAME_MS * 3: one stray tick is not a picture */
        if (player.clockLastMs > 0 && ms > player.clockLastMs) player.clockRises = (player.clockRises || 0) + 1;
        player.clockLastMs = ms;
        return (player.clockRises || 0) >= 2 && ms >= ORSAY_CLOCK_FRAME_MS * 3;
    }

    /* The veil starts rising PRE_EOS_FADE_MS before the clip's end, while its last frames still play: by the time the
       decoder is stopped the picture is already gone. */
    function preEosFade() {
        if ((player.phase !== 'intro' && player.phase !== 'ad') || player.preFaded || !(player.duration > PRE_FADE_MIN_DURATION_S)) return;
        if (!(player.currentTime >= player.duration - PRE_EOS_FADE_MS / 1000) || veilIsOn() || !$('lite-transition-veil')) return;
        player.preFaded = true;
        var left = Math.round((player.duration - player.currentTime) * 1000);
        /* 0.3.7: up (and held VEIL_HOLD_MS) by the clip's last frame, whatever is left of PRE_EOS_FADE_MS */
        var span = Math.max(VEIL_OUT_MS, Math.min(PRE_EOS_FADE_MS, left) - VEIL_HOLD_MS);
        setVeil(true, false, false, span);
        audioFadeOut(span, 'pre_eos');
        reportTvDiag('veil_fade', player.phase + '|pre_eos|left=' + left + '|ready_in=' + veilReadyIn());
    }

    /* 0.3.7 (F5): the pre-EOS fade is scheduled from every clock tick (14) instead of waiting for the next one, which
       on Orsay may come only after the clip is already over. */
    function schedulePreEos() {
        if ((player.phase !== 'intro' && player.phase !== 'ad') || player.preFaded || !(player.duration > PRE_FADE_MIN_DURATION_S)) return;
        var due = Math.round((player.duration - player.currentTime) * 1000) - PRE_EOS_FADE_MS;
        clearTimeout(player.preEosTimer);
        player.preEosTimer = null;
        if (due <= 0) { preEosFade(); return; }
        if (due > 3000) return;
        var id = player.loadId;
        var phase = player.phase;
        var anchorCur = player.currentTime;
        player.preEosTimer = setTimeout(function () {
            player.preEosTimer = null;
            if (id !== player.loadId || phase !== player.phase || player.preFaded) return;
            /* the clock is extrapolated from the last tick: the clip keeps playing between ticks */
            if (player.currentTime < anchorCur + due / 1000) player.currentTime = anchorCur + due / 1000;
            preEosFade();
        }, due);
    }

    /* End of clip from the engine: the veil is (or goes) fully up and holds VEIL_HOLD_MS, only then the decoder stops. */
    function endAfterFade(stopNative) {
        var id = player.loadId;
        var commercial = player.phase === 'intro' || player.phase === 'ad';
        if (player.phase === 'ad') {
            if (player.adEnding) return;
            player.adEnding = true;
        }
        if (!commercial || !$('lite-transition-veil')) {
            stopNative();
            onPlaybackEnded();
            return;
        }
        if (!veilIsOn()) setVeil(true, false, false);
        var wait = veilReadyIn();
        audioFadeOut(Math.max(0, wait - VEIL_HOLD_MS), 'end');
        wait = Math.max(wait, audioFadeLeft());
        if (wait <= 0) {
            stopNative();
            onPlaybackEnded();
            return;
        }
        setTimeout(function () {
            if (id !== player.loadId) return;
            stopNative();
            onPlaybackEnded();
        }, wait);
    }

    /* Reads the first bytes of the next stage in the background (never blocks, never throws). onDone(tag) fires once. */
    function warmMedia(rawUrl, bytes, loadId, name, onDone) {
        var bridgeId = bridgeMediaId(rawUrl);
        if (bridgeId) {
            warmViaBridge(bridgeId, name === 'ad' ? 'ad' : 'film', loadId, name, onDone);
            return;
        }
        var url = rawUrl ? normalizeTvUrl(rawUrl) : '';
        var xhr = null;
        if (url && window.XMLHttpRequest) {
            try { xhr = new window.XMLHttpRequest(); } catch (e) { xhr = null; }
        }
        if (!xhr) {
            if (onDone) onDone('none');
            return;
        }
        var startedAt = new Date().getTime();
        var settled = false;
        var timer = null;
        function settle(tag) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            for (var i = player.warmXhrs.length - 1; i >= 0; i--) {
                if (player.warmXhrs[i] === xhr) player.warmXhrs.splice(i, 1);
            }
            try { xhr.onreadystatechange = null; } catch (e1) {}
            if (xhr.readyState !== 4) {
                try { xhr.abort(); } catch (e2) {}
            }
            reportTvDiag(name + '_warm', tag + '|t=' + (new Date().getTime() - startedAt));
            if (loadId === player.loadId && onDone) onDone(tag);
        }
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4) return;
            var status = 0;
            try { status = xhr.status; } catch (e3) {}
            settle(status === 200 || status === 206 ? 'ok' : 'st' + status);
        };
        timer = setTimeout(function () { settle('timeout'); }, WARM_MAX_MS);
        player.warmXhrs.push(xhr);
        try {
            xhr.open('GET', url, true);
            xhr.setRequestHeader('Range', 'bytes=0-' + (bytes - 1));
            if (xhr.overrideMimeType) xhr.overrideMimeType('text/plain; charset=x-user-defined');
            xhr.send(null);
        } catch (e4) {
            settle('open');
        }
    }

    function cancelWarmups() {
        var polls = player.warmPolls || [];
        player.warmPolls = [];
        for (var pi = 0; pi < polls.length; pi++) polls[pi].stop();
        var list = player.warmXhrs || [];
        player.warmXhrs = [];
        for (var i = 0; i < list.length; i++) {
            try { list[i].onreadystatechange = null; } catch (e) {}
            try { list[i].abort(); } catch (e2) {}
        }
    }

    function cancelFilmProbe(keepWarm) {
        if (!keepWarm) cancelWarmups();
        clearTimeout(player.probeTimer);
        player.probeTimer = null;
        if (player.probeBridge) { player.probeBridge.stop(); player.probeBridge = null; }
        var xhr = player.probeXhr;
        player.probeXhr = null;
        if (!xhr) return;
        try { xhr.onreadystatechange = null; } catch (e) {}
        try { xhr.abort(); } catch (e2) {}
    }

    /* Film first bytes while the intro plays: one plain XHR GET with Range bytes=0-65535 (no second
       decoder, nothing for Orsay to contend with). 200 / 206 with body bytes -> filmBytesReady; any other
       outcome, or FILM_PREPROBE_MAX_WAIT_MS, ends the wait (the film's own engine then reports problems).
       The request is aborted as soon as bytes arrive, so the media node / torrent worker slot is free long
       before AVPlay opens the film. */
    function probeStreamFirstBytes(rawUrl, loadId) {
        var bridgeId = bridgeMediaId(rawUrl);
        if (bridgeId) { probeViaBridge(rawUrl, loadId, bridgeId); return; }
        cancelFilmProbe(true);  /* a re-probe must not abort the pre-roll warm-up */
        player.filmBytesReady = false;
        player.probeTimedOut = false;
        var url = rawUrl ? normalizeTvUrl(rawUrl) : '';
        var xhr = null;
        if (url && window.XMLHttpRequest) {
            try { xhr = new window.XMLHttpRequest(); } catch (e) { xhr = null; }
        }
        if (!xhr) {
            player.probeTimedOut = true;
            return;
        }
        var startedAt = new Date().getTime();
        if (!player.probeFirstAt) player.probeFirstAt = startedAt;
        var settled = false;
        function settle(ok, tag) {
            if (settled) return;
            settled = true;
            clearTimeout(player.probeTimer);
            player.probeTimer = null;
            if (player.probeXhr === xhr) player.probeXhr = null;
            try { xhr.onreadystatechange = null; } catch (e) {}
            if (xhr.readyState !== 4) {
                try { xhr.abort(); } catch (e2) {}
            }
            if (loadId !== player.loadId) return;
            var failStatus = 0;
            if (!ok && tag.indexOf('st') === 0) failStatus = parseInt(tag.slice(2), 10) || 0;
            /* A cold node / torrent worker answers 5xx, 408, 425 or 429 while it warms up: not dead, ask again. */
            var transient = tag === 'timeout' || failStatus >= 500 || failStatus === 408 || failStatus === 425 || failStatus === 429;
            var withinLimit = new Date().getTime() - player.probeFirstAt < FILM_WAIT_LIMIT_MS;
            if (!ok && transient && withinLimit) {
                reportTvDiag('film_probe', 'retry|' + tag + '|t=' + (new Date().getTime() - startedAt));
                if (tag === 'timeout') probeStreamFirstBytes(rawUrl, loadId);
                else player.probeTimer = setTimeout(function () { player.probeTimer = null; probeStreamFirstBytes(rawUrl, loadId); }, FILM_PROBE_RETRY_MS);
                return;
            }
            /* A really dead source (an explicit HTTP error, or nothing at all for the whole limit): the viewer gets the
               error message at once, never a frozen intro and a hand-over into emptiness. */
            if (!ok && (transient || failStatus >= 400)) {
                var deadError = new Error('FILM_UNAVAILABLE');
                deadError.status = tag === 'timeout' ? 504 : 502;
                reportTvDiag('film_probe', 'dead|' + tag + '|t=' + (new Date().getTime() - startedAt));
                player.streamError = deadError;
                abortStreamError(deadError, loadId);
                return;
            }
            if (ok) player.filmBytesReady = true; else player.probeTimedOut = true;
            reportTvDiag('film_probe', tag + '|t=' + (new Date().getTime() - startedAt) + '|source=' + playSource(player.card));
            onFilmBytes(loadId);
        }
        xhr.onreadystatechange = function () {
            var state = xhr.readyState;
            if (state < 3) return;
            var status = 0;
            try { status = xhr.status; } catch (e) {}
            if (status === 200 || status === 206) {
                settle(true, 'st' + status + '|rs' + state);
                return;
            }
            if (state === 4) settle(false, 'st' + status);
        };
        player.probeXhr = xhr;
        player.probeTimer = setTimeout(function () { settle(false, 'timeout'); }, FILM_PREPROBE_MAX_WAIT_MS);
        try {
            xhr.open('GET', url, true);
            xhr.setRequestHeader('Range', FILM_PROBE_RANGE);
            if (xhr.overrideMimeType) xhr.overrideMimeType('text/plain; charset=x-user-defined');
            xhr.send(null);
        } catch (e3) {
            settle(false, 'open');
        }
    }

    function holdNotice() {
        /* A long cold-torrent hold gets one quiet line over the still — never over the running clip, never while a
           pre-roll is ahead, never in the first FILM_WAIT_LABEL_MS (0.3.7: through stageMessage). */
        if (!player.introClipEnded || player.problem) return;
        if (hasAdAhead()) { msgDiag('Подготовка потока…', false, 'hold_ad'); return; }
        armFilmWaitLabel(player.loadId, 'Подготовка потока…', 'hold');
    }

    /* 0.3.7: the film's first bytes are in (or the probe gave up) - a film stage waiting under the veil goes on. */
    function onFilmBytes(loadId) {
        if (player.filmBytesReady) clearFilmWaitLabel();
        evaluateIntroHandoff(loadId);
        if (loadId === player.loadId && player.phase === 'film' && player.filmWaiting) startFilmStage(loadId);
    }

    /* The single gate between the intro and the next stage (1:1 with VideoPlayer.vue / TorrentPlayer.vue):
       never before MIN_INTRO_MS since the poster / first frame was shown, only once the film's stream is
       resolved and its first bytes arrived (or the probe gave up), and after the pre-roll is prepared or
       AD_PREPARE_WAIT_MS passed since the 5 s mark. A stream error exits through abortStreamError(). */
    function evaluateIntroHandoff(loadId) {
        if (loadId !== player.loadId || player.phase !== 'intro' || player.introDone || player.handoffStarted) return;
        if (player.streamError) return;
        clearTimeout(player.handoffTimer);
        player.handoffTimer = null;
        /* ?veiltest=1: the owner's eye test of the veil modes owns the intro until it is over */
        if (player.veilTestActive || player.audioTestActive) {
            player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, 250);
            return;
        }
        /* Nothing to hand over from until the intro is actually on screen (runIntro / poster). */
        if (!player.introShownAt) return;
        var now = new Date().getTime();
        var elapsed = now - player.introShownAt;
        /* The film's first bytes are asked for as soon as the stream is known: the 5 s mark must see the true state. */
        if (player.streamDone && player.stream && player.stream.url && !player.filmBytesReady && !player.probeTimedOut && !probeBusy()) {
            probeStreamFirstBytes(player.stream.url, loadId);
            if (loadId !== player.loadId || player.handoffStarted || player.introDone) return;
        }
        /* 0.3.6 honest gate: the 5 s are the viewer's - counted from the intro clip's own live first frame (introVideoAt)
           plus INTRO_REVEAL_MS of poster dissolve, never from the poster / the click. */
        var countFrom = player.introVideoAt;
        var need = MIN_INTRO_MS + INTRO_REVEAL_MS;
        var shown = -1;
        if (!countFrom) {
            if (!player.introClipEnded) {
                if (elapsed < INTRO_START_FAILSAFE_MS) {
                    player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, 250);
                    return;
                }
                /* not a single live frame: a failed clip (stall), not a shown one - the Ambient Hold then waits for the film only */
                reportTvDiag('intro_nostart', 'poster=' + elapsed);
                onIntroClipEnded('stall');
                return;
            }
        } else {
            shown = now - countFrom;
            if (shown < need) {
                player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, need - shown);
                return;
            }
        }
        /* Latched once, at the mark: film bytes not ready then => the 5 s minimum no longer applies and the clip
           plays to its end (its Ambient Hold) before the intro may give way; an ended / failed clip already counts. */
        if (player.introFullClip === undefined) {
            player.introFullClip = !(player.filmBytesReady || player.probeTimedOut);
            reportTvDiag('handoff_eval', 'film_ready=' + (player.filmBytesReady ? 1 : 0) + '|full_clip=' + (player.introFullClip ? 1 : 0) + '|shown=' + shown);
        }
        if (player.introFullClip && !player.introClipEnded) return;
        /* 0.3.7 (F1): a full intro clip that has ended hands over to a ready / still-preparing pre-roll at once - the
           film's stream and first bytes are waited for during the pre-roll, not on a frozen still. */
        var adFirst = player.introClipEnded && hasAdAhead();
        if (!adFirst && !filmGateOpen(loadId)) return;
        if (player.adPrepPromise && !player.adPrepDone && !player.adWaitExpired) {
            if (!player.adWaitSince) {
                player.adWaitSince = now;
                player.adPrepPromise.then(function () { evaluateIntroHandoff(loadId); }, function () { evaluateIntroHandoff(loadId); });
            }
            var waited = now - player.adWaitSince;
            if (waited < AD_PREPARE_WAIT_MS) {
                player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, AD_PREPARE_WAIT_MS - waited);
                return;
            }
            player.adWaitExpired = true;
        }
        /* the pre-roll turned out to be none: the film gate applies after all */
        if (adFirst && !(player.adPrepared && player.adPrepared.media_url) && !filmGateOpen(loadId)) return;
        /* The pre-roll lives on the node: its first MB is read while the intro plays, so it starts at once after the hand-over. */
        if (player.adPrepared && player.adPrepared.media_url && !player.adWarmDone && !player.adWarmExpired) {
            /* 0.3.6: the intro keeps playing rather than cutting into a pre-roll that would buffer; once the clip is over
               the hand-over waits AD_WARM_WAIT_MS more at most. */
            if (!player.introClipEnded) {
                player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, 250);
                return;
            }
            if (!player.adWarmSince) player.adWarmSince = now;
            if (now - player.adWarmSince < AD_WARM_WAIT_MS) {
                player.handoffTimer = setTimeout(function () { evaluateIntroHandoff(loadId); }, 250);
                return;
            }
            player.adWarmExpired = true;
        }
        player.handoffStarted = true;
        playerMessage('');
        reportTvDiag('handoff', 't=' + shown + '|poster=' + elapsed + '|bytes=' + (player.filmBytesReady ? 1 : 0) + '|ad=' + (player.adPrepared ? 1 : 0) + '|full=' + (player.introFullClip ? 1 : 0) + '|ended=' + (player.introClipEnded ? 1 : 0) + '|ad_first=' + (adFirst ? 1 : 0));
        /* a cut into the running clip (Telegram, 5 s + reveal) fades longer and eased (VEIL_OUT_CUT_MS) */
        player.veilCut = !player.introClipEnded;
        coverStage(loadId, function () { finishIntroStage(loadId); });
    }

    /* The film's own gate (stream resolved + first bytes, or the probe gave up); false = keep holding. */
    function filmGateOpen(loadId) {
        if (!player.streamDone || !player.stream || !player.stream.url) {
            holdNotice();
            return false;
        }
        if (!player.filmBytesReady && !player.probeTimedOut) {
            if (!probeBusy()) probeStreamFirstBytes(player.stream.url, loadId);
            if (loadId !== player.loadId || player.handoffStarted) return false;
            if (!player.filmBytesReady && !player.probeTimedOut) {
                holdNotice();
                return false;
            }
        }
        return true;
    }

    /* Ambient Hold: the intro clip reached its end (av_ev:8 / 0.25 s before duration), failed or stalled
       before the hand-over is allowed. Its final picture (still_url, else poster_url) covers the plane with
       a soft vignette, the decoder is released cleanly underneath and evaluateIntroHandoff() decides when
       the veil leads into the next stage. */
    function onIntroClipEnded(reason) {
        var id = player.loadId;
        if (player.phase !== 'intro' || player.introDone || player.introClipEnded || player.handoffStarted) return;
        player.introClipEnded = true;
        clearTimeout(player.introTimer);
        player.introTimer = null;
        reportTvDiag('intro_end', reason + '|t=' + (player.introVideoAt ? new Date().getTime() - player.introVideoAt : -1));
        var cfg = player.introConfig || readIntroCache() || {};
        var clean = reason === 'ended' || reason === 'eos' || reason === 'limit';
        /* 0.3.6: every end (eos / ended / limit / error / stall) fades first; the decoder is released only once the veil
           has been fully up for VEIL_HOLD_MS - no 0 ms race with a pre-EOS fade that is still rising. */
        function settle() {
            if (id !== player.loadId || player.phase !== 'intro' || player.introDone || player.handoffStarted) return;
            var still = showIntroPoster(cfg.still_url || cfg.poster_url, true);
            detachVideo(clean, IS_ORSAY || IS_TIZEN, clean);
            evaluateIntroHandoff(id);
            if (id !== player.loadId || player.handoffStarted || player.introDone) return;
            /* Held for the film: the veil lifts softly onto the final picture (black when there is none). */
            setVeil(!still, false, false);
        }
        if (!$('lite-transition-veil')) {
            settle();
            return;
        }
        if (!veilIsOn()) setVeil(true, false, false);
        var wait = veilReadyIn();
        reportTvDiag('intro_fade', reason + '|wait=' + wait);
        if (wait <= 0) settle();
        else setTimeout(settle, wait);
    }

    function advanceFromCommercial(reason) {
        var id = player.loadId;
        clearAdTimers();
        if (player.phase === 'intro') {
            /* v15: the clip ending / failing / stalling never cuts the intro stage short — Ambient Hold on
               still_url until evaluateIntroHandoff() lets the next stage in (MIN_INTRO_MS + film bytes). */
            onIntroClipEnded(reason);
            return;
        }
        if (player.phase === 'ad') {
            if (player.adDeliveryId && (reason === 'ended' || reason === 'skip')) {
                sendAdImpression();
                api.adEvent(player.adDeliveryId, reason === 'skip' ? 'skip' : 'completion')['catch'](function () {});
            }
            player.adDeliveryId = null;
            player.adSkipAfter = null;
            player.adCanSkip = false;
            player.adImpressionSent = false;
            /* The veil covers the last pre-roll frame, then the film opens underneath it. */
            coverStage(id, function () { startFilmStage(id); });
        }
    }

    function onPlaybackEnded() {
        /* 0.4.9: a premature 'ended' (the media connection dropped) is never a closed player */
        if (player.phase === 'film' && typeof StreamRecovery !== 'undefined' && StreamRecovery.ended()) return;
        if (player.phase === 'film') trackEpisodeProgress(true);
        if (player.phase === 'film') { if (typeof continueNote === 'function') continueNote('ended'); }   /* 0.4.13 */
        if (player.phase === 'intro' || player.phase === 'ad') {
            advanceFromCommercial('ended');
            return;
        }
        var upcoming = nextEpisodeOf(player.card);
        closePlayer();
        if (upcoming) {
            /* The next episode is already chosen in the card: one press of «Смотреть» continues the series. */
            if (det.card && det.card.play) {
                det.card.play.pick = upcoming;
                det.epStart = -1;
                det.ssStart = -1;
                renderWatchCard('play');
            }
            toast('Следующая серия: ' + episodeLabel(upcoming) + ' — нажмите «Смотреть»');
            return;
        }
        toast('Просмотр завершён');
    }

    function introEnabledForCard(intro, card) {
        if (!intro || !intro.enabled || !intro.video_url) return false;
        /* Smart TV targets; configs saved before them follow the browser counterpart (as the backend does). */
        var key = isTorrentCard(card) ? 'tv_torrent' : 'tv_telegram';
        var parent = isTorrentCard(card) ? 'browser_torrents' : 'browser_telegram';
        if (intro.targets && typeof intro.targets[key] === 'boolean') return intro.targets[key];
        if (intro.targets && typeof intro.targets[parent] === 'boolean') return intro.targets[parent];
        return true;
    }

    function abortStreamError(error, loadId) {
        if (loadId !== player.loadId) return;
        audioRestore('stream_error');
        clearAdTimers();
        clearStall();
        bridgeWarmClear();
        cancelWarmups();  /* a failed stream must not leave warm-up sockets open on the Orsay pool */
        detachVideo(true);
        player.phase = 'film';
        player.waitingForStream = false;
        player.ready = false;
        player.opened = false;
        var st = error && error.status;
        var card = player.card;
        var slotCode = tvErrorCode(error);
        if (slotCode === 'TV_PAIRING_REQUIRED' || slotCode === 'TV_DEVICE_REVOKED' || slotCode === 'TV_DEVICE_LIMIT_REACHED') {
            /* A TV-slot problem is never a subscription problem: explain it, and send an unbound TV back to pairing. */
            var slotText = failText(error);
            if (slotCode === 'TV_DEVICE_LIMIT_REACHED') {
                player.needsAuth = false;
                playerMessage(slotText);
                showBar();
                return;
            }
            forgetTvToken();
            closePlayer();
            showPairOverlay();
            setPairStatus(slotText);
            return;
        }
        if (st === 403) {
            var isProError = error && error.data && (error.data.detail === 'Нужна подписка PRO' || String(error.data.detail).indexOf('подписк') !== -1);
            var hasToken = !!readToken();
            if (card && card.play && card.play.src === 'torrent' && (isProError || hasToken)) {
                closePlayer();
                openProModal();
                return;
            }
            player.needsAuth = true;
        } else if (st === 401) {
            player.needsAuth = true;
        }
        playerMessage(failText(error));
        showBar();
    }

    function beginBackgroundAds(loadId, play, episode) {
        if (player.adPlanStarted) return;
        player.adPlanStarted = true;
        player.adPrepPromise = api.adPlan(play, episode)['catch'](function () { return null; }).then(function (plan) {
            if (loadId !== player.loadId) return null;
            player.adPlan = plan;
            var preCue = null;
            if (plan && plan.plan_token && plan.cue_points && plan.cue_points.length) {
                for (var c = 0; c < plan.cue_points.length; c++) {
                    if (plan.cue_points[c] && plan.cue_points[c].kind === 'pre') { preCue = plan.cue_points[c]; break; }
                }
            }
            if (!preCue || !plan.plan_token) {
                player.adPrepared = null;
                player.adPrepDone = true;
                return null;
            }
            return api.adPrepare(plan.plan_token, preCue.id)['catch'](function () { return null; }).then(function (prep) {
                if (loadId !== player.loadId) return null;
                var ad = prep && prep.ad && prep.ad.media_url ? prep.ad : null;
                player.adPrepared = ad;
                player.adPrepDone = true;
                if (ad) {
                    player.adWarmDone = false;
                    warmMedia(ad.media_url, AD_WARM_BYTES, loadId, 'ad', function () {
                        player.adWarmDone = true;
                        evaluateIntroHandoff(loadId);
                    });
                }
                return ad;
            });
        });
    }

    function startAdStage(loadId, ad) {
        if (loadId !== player.loadId) return;
        clearAdTimers();
        player.phase = 'ad';
        player.adEnding = false;
        player.adDeliveryId = ad.delivery_id;
        player.adSkipAfter = ad.skip_after;
        player.adCanSkip = false;
        player.adImpressionSent = false;
        renderTrackStatus();
        updateAdOverlay(0, ad.duration_sec || 0);
        var adLimit = ad.duration_sec ? Math.min(35000, Math.max(12000, (Number(ad.duration_sec) + 5) * 1000)) : 30000;
        player.adTimer = setTimeout(function () {
            if (loadId === player.loadId && player.phase === 'ad') advanceFromCommercial('timeout');
        }, adLimit);
        openWithEngine(ad.media_url, loadId);
        /* While the pre-roll plays the film's first MB is read: no gap and no buffering after the ad. */
        if (player.stream && player.stream.url) warmMedia(player.stream.url, FILM_WARM_BYTES, loadId, 'film', null);
    }

    function proceedAfterIntro(loadId) {
        if (loadId !== player.loadId) return;
        if (player.streamError) { abortStreamError(player.streamError, loadId); return; }
        /* 0.3.7 (F1): the pre-roll starts whether or not the film's stream is resolved yet; the film stage itself
           waits for it under the veil (film_wait). */
        if (player.adPrepDone) {
            if (player.adPrepared && player.adPrepared.media_url) { startAdStage(loadId, player.adPrepared); return; }
            startFilmStage(loadId);
            return;
        }
        if (player.adPrepPromise && !player.adWaitExpired) {
            var settled = false;
            var waitAd = setTimeout(function () {
                if (settled || loadId !== player.loadId) return;
                settled = true;
                startFilmStage(loadId);
            }, AD_PREPARE_WAIT_MS);
            player.adPrepPromise.then(function (ad) {
                clearTimeout(waitAd);
                if (settled || loadId !== player.loadId) return;
                settled = true;
                if (ad && ad.media_url) { startAdStage(loadId, ad); return; }
                startFilmStage(loadId);
            }, function () {
                clearTimeout(waitAd);
                if (settled || loadId !== player.loadId) return;
                settled = true;
                startFilmStage(loadId);
            });
            return;
        }
        startFilmStage(loadId);
    }

    function finishIntroStage(loadId) {
        if (loadId !== player.loadId || player.introDone) return;
        player.introDone = true;
        clearAdTimers();
        proceedAfterIntro(loadId);
    }

    function startFilmStage(loadId) {
        if (loadId !== player.loadId) return;
        clearAdTimers();
        if (player.streamError) { player.filmWaiting = false; abortStreamError(player.streamError, loadId); return; }
        var enteredFilm = player.phase !== 'film';
        player.phase = 'film';
        if (enteredFilm) {
            /* a pre-roll / intro decoder never stays live while the film waits (its late av_ev:8 would end the film) */
            if (engineBusy()) detachVideo(player.firstFrame, IS_ORSAY || IS_TIZEN, true);
            bridgeWarmClear('ad');
            renderTrackStatus();
            playerMessage('');
        }
        if (!veilIsOn()) setVeil(true, false, true);
        if (!player.filmWaitSince) player.filmWaitSince = new Date().getTime();
        /* 0.3.7 (F1) film_wait: the stream is not resolved yet - the veil stays, the decoder stays closed, no text for
           FILM_WAIT_LABEL_MS; the resolve callback comes back here. */
        if (!player.streamDone) {
            player.filmWaiting = true;
            player.waitingForStream = true;
            if (enteredFilm) reportTvDiag('film_wait', 'stream');
            armFilmWaitLabel(loadId, 'Подготовка потока…', 'film_wait');
            showBar();
            return;
        }
        var stream = player.stream;
        if (!stream || !stream.url) { player.filmWaiting = false; playerProblem('error'); return; }
        player.waitingForStream = false;
        /* ...and its first bytes: AVPlay is opened only on a stream the bridge already holds (or the probe gave up). */
        if (!player.filmBytesReady && !player.probeTimedOut) {
            if (!probeBusy()) probeStreamFirstBytes(stream.url, loadId);
            if (loadId !== player.loadId || player.phase !== 'film') return;
            if (!player.filmBytesReady && !player.probeTimedOut) {
                if (!player.filmWaiting) reportTvDiag('film_wait', 'bytes');
                player.filmWaiting = true;
                armFilmWaitLabel(loadId, 'Подготовка потока…', 'film_wait');
                return;
            }
        }
        player.filmWaiting = false;
        cancelFilmProbe();
        clearTimeout(player.filmNoticeTimer);
        player.filmNoticeTimer = setTimeout(function () {
            player.filmNoticeTimer = null;
            if (loadId === player.loadId && player.phase === 'film' && !player.firstFrame && !player.problem) stageMessage('Запускаем поток…', 'film_notice');
        }, player.filmBytesReady ? FILM_NOTICE_READY_MS : FILM_NOTICE_MS);
        openWithEngine(stream.url, loadId);
    }

    /* Strict website playback sequence: Intro -> Pre-roll Ad (if planned & prepared) -> Film.
       The intro starts as soon as /cinema/intro permits it while stream resolution and pre-roll
       preparation happen concurrently in the background without touching a second decoder. */
    function startStream() {
        var card = player.card;
        if (!card) return;
        var id = ++player.loadId;
        StreamRecovery.reset();   /* 0.4.9: a viewer's launch / «Повторить» starts a fresh reconnect budget */
        endSession();
        detachVideo();
        clearStall();
        hide($('lite-player-actions'));
        player.problem = false;
        player.firstFrame = false;
        player.ready = false;
        player.opened = false;
        player.lastNativeErr = '';
        player.lastNativeRes = '';
        player.orsaySefTried = false;
        player.orsayTried = {};
        player.winSrcLogged = false;
        player.winSrcMedia = false;
        player.currentOpenUrl = '';
        player.needsAuth = false;
        player.phase = 'intro';
        player.stream = null;
        player.baseStreamUrl = '';
        player.audioOrdinal = 1;
        player.audioSwitching = false;
        player.resumeAt = -1;
        /* 0.4.13 «Продолжить просмотр»: resume where the viewer stopped (applied on the first film frame) */
        if (card && card.resumeAt > 0) player.resumeAt = card.resumeAt;
        if (typeof continueRestart === 'function') continueRestart();
        player.seekBad = {};
        player.seekLogs = 0;
        seekRecoverReset();
        player.fwdErrLogged = false;
        player.streamDone = false;
        player.streamError = null;
        player.introConfig = null;
        player.introDone = false;
        player.waitingForStream = false;
        player.adPlan = null;
        player.adPlanStarted = false;
        player.adPrepDone = false;
        player.adPrepared = null;
        player.adPrepPromise = null;
        player.adDeliveryId = null;
        player.adSkipAfter = null;
        player.adCanSkip = false;
        player.adImpressionSent = false;
        cancelFilmProbe();
        clearTimeout(player.handoffTimer);
        clearTimeout(player.veilTimer);
        clearTimeout(player.filmNoticeTimer);
        player.handoffTimer = null;
        player.veilTimer = null;
        player.filmNoticeTimer = null;
        player.introShownAt = 0;
        player.introVideoAt = 0;
        player.introClipEnded = false;
        player.handoffStarted = false;
        player.filmBytesReady = false;
        player.introFullClip = undefined;
        player.probeTimedOut = false;
        player.probeFirstAt = 0;
        player.adWaitSince = 0;
        player.adWaitExpired = false;
        player.adWarmDone = true;
        player.adWarmSince = 0;
        player.adWarmExpired = false;
        player.scrubbing = false;
        player.filmWaitSince = 0;
        player.filmWaiting = false;
        player.seamLabel = false;
        player.veilCut = false;
        player.lastMsgDiag = '';
        player.reuseOff = false;
        player.veilTestDone = false;
        player.veilTestActive = false;
        player.audioTestDone = false;
        player.audioTestActive = false;
        player.veilModeNow = '';
        player.adEnding = false;
        clearTimeout(player.preEosTimer);
        player.preEosTimer = null;
        clearTimeout(player.filmLabelTimer);
        player.filmLabelTimer = null;
        restoreVideoVolume();
        /* v15: the intro config comes from the boot cache, so the poster is on screen at 0 ms (no
           'Загружаем видео…' over it) and the intro never waits for the network; a background refresh
           keeps the cache current for the next Play. */
        var cachedIntro = readIntroCache();
        if (introEnabledForCard(cachedIntro, card)) {
            /* 0.4.14: no static still frame at Play: the dark veil holds until RENDERING_START
               (event 7) and lifts there, so the intro fades in straight into live video */
            hideIntroPoster();
            setVeil(true, false, true);
            player.introShownAt = new Date().getTime();
            reportTvDiag('poster_shown', '');
            playerMessage('');
        } else {
            hideIntroPoster();
            setVeil(true, false, true);
            playerMessage('');
            if (cachedIntro) armFilmWaitLabel(id, 'Загружаем видео…', 'no_intro');
        }
        showBar();

        if (card.play.kind !== 'series' && card.play.kind !== 'tv') {
            beginBackgroundAds(id, card.play, null);
        }

        var introReq = cachedIntro ? null : refreshIntroConfig();
        if (cachedIntro) refreshIntroConfig();
        resolveStream(card.play).then(function (stream) {
            if (id !== player.loadId) {
                if (stream && stream.sessionId) api.stopPlayback(stream.sessionId)['catch'](function () {});
                return;
            }
            if (!stream || !stream.url) {
                var emptyErr = noStream();
                player.streamError = emptyErr;
                player.streamDone = true;
                abortStreamError(emptyErr, id);
                return;
            }
            player.stream = stream;
            player.baseStreamUrl = stream.url;
            player.streamDone = true;
            adoptStreamSession(stream);
            if ((card.play.kind === 'series' || card.play.kind === 'tv') && !player.adPlanStarted) {
                beginBackgroundAds(id, card.play, stream.adEpisode || null);
            }
            if (player.waitingForStream && player.phase === 'film') {
                player.waitingForStream = false;
                startFilmStage(id);
                return;
            }
            /* v15: warm the film's first bytes while the intro is on screen (one XHR Range request);
               0.3.7: also while the pre-roll plays (the intro may have handed over before the stream was known). */
            if ((player.phase === 'intro' && !player.introDone) || player.phase === 'ad') probeStreamFirstBytes(stream.url, id);
            evaluateIntroHandoff(id);
        }, function (error) {
            if (id !== player.loadId) return;
            player.streamError = error || noStream();
            player.streamDone = true;
            if (player.phase === 'ad') return;   /* 0.3.7: the pre-roll plays out, startFilmStage reports it */
            abortStreamError(player.streamError, id);
        });

        function runIntro(intro) {
            if (id !== player.loadId || player.streamError) return;
            player.introConfig = intro;
            var enabled = introEnabledForCard(intro, card);
            if (enabled && !player.introShownAt) {
                /* 0.4.14: no static still frame at Play: the dark veil holds until RENDERING_START
                   (event 7) and lifts there, so the intro fades in straight into live video */
                hideIntroPoster();
                setVeil(true, false, true);
                player.introShownAt = new Date().getTime();
                playerMessage('');
            } else if (!enabled) {
                hideIntroPoster();
                setVeil(true, false, true);
            }
            waitNativePlatform(function () {
                if (id !== player.loadId || player.streamError) return;
                if (enabled) {
                    player.phase = 'intro';
                    renderTrackStatus();
                    playerMessage('');
                    player.introTimer = setTimeout(function () {
                        if (id === player.loadId && player.phase === 'intro') onIntroClipEnded('limit');
                    }, 28000);
                    openWithEngine(intro.video_url, id);
                    evaluateIntroHandoff(id);
                    return;
                }
                finishIntroStage(id);
            });
        }

        if (cachedIntro) runIntro(cachedIntro);
        else introReq.then(runIntro, function () { runIntro(null); });
    }

    /* 0.3.7 (F7): tg (catalog, Telegram nodes) | torrent | direct, for click_play / film_probe */
    function playSource(card) {
        var src = card && card.play ? card.play.src : '';
        return src === 'torrent' ? 'torrent' : (src === 'catalog' ? 'tg' : 'direct');
    }

    function openPlayer(card) {
        if (!card) return;
        player.card = card;
        player.audioPrefDone = false;  /* 0.4.0: «Аудио» choice is applied once per film */
        player.episodeDone = false;    /* 0.4.0: watched-episode mark, once per film */
        player.clickAt = new Date().getTime();
        player.bridgeWarmOff = false;
        bridgeWarmClear();
        reportTvDiag('click_play', 'source=' + playSource(card));
        probeOrsayVolume();
        state.mode = 'player';
        setText($('lite-player-title'), card.title + (card.year ? ' (' + card.year + ')' : ''));
        $('lite-progress-fill').style.width = '0';
        setText($('lite-player-time'), '0:00 / 0:00');
        if (IS_ORSAY || IS_TIZEN) hide($('lite-video'));
        show($('lite-player'));
        startStream();
    }

    function closePlayer() {
        if (typeof continueNote === 'function') continueNote('close');   /* 0.4.13: before the card is dropped */
        player.loadId += 1;
        StreamRecovery.reset();
        /* v15: «Назад» during the intro aborts the film first-bytes probe and every hand-over timer. */
        cancelFilmProbe();
        bridgeWarmClear();
        clearTimeout(player.handoffTimer);
        clearTimeout(player.veilTimer);
        clearTimeout(player.filmNoticeTimer);
        player.handoffTimer = null;
        player.veilTimer = null;
        player.filmNoticeTimer = null;
        clearTimeout(player.filmLabelTimer);
        player.filmLabelTimer = null;
        player.filmWaiting = false;
        endSession();
        detachVideo(true);
        setNativePlane(false);
        hideIntroPoster();
        setVeil(false, false, true);
        restoreVideoVolume();
        audioRestore('close');
        clearTimeout(player.barTimer);
        clearStall();
        player.card = null;
        player.ready = false;
        player.opened = false;
        player.problem = false;
        player.hdOffer = false;
        player.phase = 'film';
        hide($('lite-player-actions'));
        hide($('lite-player'));
        if (state.detailsOpen) {
            state.mode = 'details';
            if (typeof renderPlayLabel === 'function') renderPlayLabel();   /* 0.4.13 */
            applyDetailsFocus();
        } else {
            state.mode = 'browse';
            if (typeof refreshContinueRow === 'function') refreshContinueRow();   /* 0.4.13 */
            applyFocus();
        }
    }

    function seek(delta) {
        seekTo((seekCtl.holdTarget >= 0 ? seekCtl.holdTarget : (player.currentTime || 0)) + delta, 'api');
    }

    function togglePlay(force) {
        if (!player.opened) { startStream(); return; }
        if (player.phase === 'ad' || player.phase === 'intro') return;
        enginePlayPause(force);
        if (typeof continueNote === 'function') continueNote('pause');   /* 0.4.13 */
    }

    function onPlayerKey(action) {
        if (action === 'back') {
            if (player.scrubbing) { scrubEnd(); return true; }
            if (player.trackOpen) { closeTrackModal(); return true; }
            closePlayer();
            return true;
        }
        if (player.problem) {
            if (action === 'left' || action === 'right') { player.focusAct = player.focusAct ? 0 : 1; renderPlayerActions(); return true; }
            if (action === 'select') {
                if (player.focusAct === 0) startStream(); else playerChooseOther();
                return true;
            }
            return true;
        }
        if (player.phase === 'ad') {
            if (action === 'select' && player.adCanSkip) { advanceFromCommercial('skip'); return true; }
            return true;
        }
        if (player.phase === 'intro') return true;
        if (player.trackOpen) return onTrackModalKey(action);
        if (seekSeries.pending && (action === 'select' || action === 'playpause')) { seekCommitSeries(); return true; }
        if (player.scrubbing) {
            if (action === 'left' || action === 'rewind') { scrubMove(-1); return true; }
            if (action === 'right' || action === 'forward') { scrubMove(1); return true; }
            if (action === 'select' || action === 'playpause') { scrubCommit(); return true; }
            scrubEnd();
            return true;
        }
        if (action === 'select') {
            if (!player.ready && player.needsAuth) {
                closePlayer();
                openAuthModal(player.card);
                return true;
            }
            togglePlay();
            return true;
        }
        if (action === 'stop') { closePlayer(); return true; }
        if (action === 'playpause') { togglePlay(); return true; }
        if (action === 'play' || action === 'pause') { togglePlay(action); return true; }
        if (action === 'left' || action === 'rewind') { seekPress(-1); return true; }
        if (action === 'right' || action === 'forward') { seekPress(1); return true; }
        if (action === 'down') { openTrackModal(); return true; }
        if (action === 'up') { scrubBegin(); return true; }
        return false;
    }

    /* ── Auth / Device Pairing ── */
    var authPolling = null;
    var currentDeviceCode = null;

    var PAIRING_BOT = 'kino_publisher_bot';
    var PAIRING_POLL_MS = 3000;
    function pairingQrUrl(userCode) {
        return API_BASE + '/desktop/pairing/qr?code=' + encodeURIComponent(String(userCode || '').replace(/-/g, ''));
    }

    function openAuthModal(onSuccessPlayCard) {
        if (BRIDGE) {
            if (BRIDGE.authenticated && !tvToken) showPairOverlay(); else toast('Вход выполняется в KINOSOTA Player на ПК');
            return;
        }
        state.mode = 'auth';
        state.authFocus = 'cancel';
        state.pendingPlayCard = onSuccessPlayCard || null;
        renderAuthActions();
        show($('lite-auth'));
        fetchPairing();
    }

    function closeAuthModal() {
        if (authPolling) { clearInterval(authPolling); authPolling = null; }
        currentDeviceCode = null;
        state.pendingPlayCard = null;
        hide($('lite-auth'));
        restoreFocus();
    }

    function renderAuthActions() {
        var btnRefresh = $('lite-auth-refresh');
        var btnCancel = $('lite-auth-cancel');
        removeClass(btnRefresh, 'is-focused');
        removeClass(btnCancel, 'is-focused');
        if (state.authFocus === 'refresh') addClass(btnRefresh, 'is-focused');
        else addClass(btnCancel, 'is-focused');
    }

    function fetchPairing() {
        if (authPolling) { clearInterval(authPolling); authPolling = null; }
        var statusEl = $('lite-auth-status');
        var codeEl = $('lite-auth-code');
        var qrEl = $('lite-auth-qr');
        var urlEl = $('lite-auth-url');
        setText(statusEl, 'Запрашиваем код привязки…');
        setText(codeEl, '····-····');

        api.startPairing().then(function (res) {
            if (!res || !res.device_code) {
                setText(statusEl, 'Не удалось получить код. Нажмите «Обновить код».');
                return;
            }
            currentDeviceCode = res.device_code;
            var uCode = res.user_code || '';
            var formatted = uCode.length === 8 ? uCode.slice(0, 4) + '-' + uCode.slice(4) : uCode;
            setText(codeEl, formatted);
            setText(urlEl, '@' + PAIRING_BOT);
            if (qrEl) {
                /* QR is rendered locally by the backend: https://t.me/<bot>?start=pair_<CODE> */
                qrEl.src = pairingQrUrl(uCode);
            }
            setText(statusEl, 'Ожидаем подтверждение в Telegram…');

            var delay = PAIRING_POLL_MS;
            authPolling = setInterval(function () {
                if (state.mode !== 'auth' || !currentDeviceCode) {
                    clearInterval(authPolling);
                    authPolling = null;
                    return;
                }
                api.pollPairing(currentDeviceCode).then(function (pollRes) {
                    if (pollRes && pollRes.access_token) {
                        clearInterval(authPolling);
                        authPolling = null;
                        try { window.localStorage.setItem(TOKEN_KEY, pollRes.access_token); } catch (e) {}
                        setText(statusEl, '✓ Вход выполнен успешно!');
                        toast('Телевизор успешно привязан!');
                        renderAuthMenuLabel();
                        var toPlay = state.pendingPlayCard;
                        setTimeout(function () {
                            closeAuthModal();
                            if (toPlay) openPlayer(toPlay);
                        }, 1000);
                    }
                })['catch'](function () {});
            }, delay);
        })['catch'](function () {
            setText(statusEl, 'Ошибка сети. Нажмите «Обновить код».');
        });
    }

    function onAuthKey(action) {
        if (action === 'left' || action === 'right') {
            state.authFocus = state.authFocus === 'cancel' ? 'refresh' : 'cancel';
            renderAuthActions();
            return true;
        }
        if (action === 'select') {
            if (state.authFocus === 'refresh') {
                fetchPairing();
            } else {
                closeAuthModal();
            }
            return true;
        }
        if (action === 'back') {
            closeAuthModal();
            return true;
        }
        return false;
    }

    /* ── PRO Subscription Modal ── */
    function openProModal() {
        state.mode = 'pro-modal';
        var qr = $('lite-pro-qr');
        if (qr) qr.src = API_BASE + '/billing/qr?format=png';
        var btn = $('lite-pro-close');
        if (btn) addClass(btn, 'is-focused');
        show($('lite-pro-modal'));
    }

    function closeProModal() {
        hide($('lite-pro-modal'));
        restoreFocus();
    }

    function onProKey(action) {
        if (action === 'select' || action === 'back') {
            closeProModal();
            return true;
        }
        return false;
    }

    /* ── Exit Dialog ── */
    var exiting = false;
    function exitToLauncher() {
        if (exiting) return;
        exiting = true;
        var startUrl = window.location.href;
        try {
            if (window.TVXInteractionPlugin && window.TVXInteractionPlugin.executeAction) window.TVXInteractionPlugin.executeAction('back');
        } catch (e) {}
        try {
            var steps = 1 - window.history.length;
            if (steps < 0) window.history.go(steps);
        } catch (e2) {}
        setTimeout(function () {
            exiting = false;
            if (window.location.href !== startUrl) return;
            if (BRIDGE) return;
            try { window.location.replace(LAUNCHER_URL); } catch (e3) { window.location.href = LAUNCHER_URL; }
        }, EXIT_FALLBACK_MS);
    }

    function renderExit() {
        var leave = $('lite-exit-leave');
        var stay = $('lite-exit-stay');
        if (state.exitFocus === 'exit') { addClass(leave, 'is-focused'); removeClass(stay, 'is-focused'); } else { addClass(stay, 'is-focused'); removeClass(leave, 'is-focused'); }
    }

    function openExit() {
        state.mode = 'exit';
        state.exitFocus = 'stay';
        renderExit();
        show($('lite-exit'));
    }

    function closeExit() {
        hide($('lite-exit'));
        state.mode = 'browse';
        applyFocus();
    }

    function onExitKey(action) {
        if (action === 'left') { state.exitFocus = 'exit'; renderExit(); return true; }
        if (action === 'right') { state.exitFocus = 'stay'; renderExit(); return true; }
        if (action === 'back') { closeExit(); return true; }
        if (action === 'select') {
            if (state.exitFocus === 'exit') { hide($('lite-exit')); state.mode = 'browse'; exitToLauncher(); } else { closeExit(); }
            return true;
        }
        return action !== '';
    }

    /* ── Keyboard / Search Key Handling ── */
    function onSearchKey(action) {
        if (state.searchFocus === 'results') return onSearchResultsKey(action);
        if (action === 'left') {
            if (state.kbCol > 0) {
                state.kbCol -= 1;
                applyKeyboardFocus();
            } else {
                state.mode = 'menu';
                renderMenu();
            }
            return true;
        }
        if (action === 'right') {
            if (state.kbCol < KB_ROWS[state.kbRow].length - 1) {
                state.kbCol += 1;
                applyKeyboardFocus();
            }
            return true;
        }
        if (action === 'up') {
            if (state.kbRow > 0) {
                state.kbCol = kbNearestCol(state.kbRow, state.kbCol, state.kbRow - 1);
                state.kbRow -= 1;
                applyKeyboardFocus();
            }
            return true;
        }
        if (action === 'down') {
            if (state.kbRow < KB_ROWS.length - 1) {
                state.kbCol = kbNearestCol(state.kbRow, state.kbCol, state.kbRow + 1);
                state.kbRow += 1;
                applyKeyboardFocus();
            } else if (state.searchCards && state.searchCards.length) {
                /* Down from the last keyboard row jumps straight to the first result */
                state.searchFocus = 'results';
                state.resIndex = 0;
                applySearchResultFocus();
            }
            return true;
        }
        if (action === 'select') {
            onSearchKeySelect();
            return true;
        }
        if (action === 'back') {
            switchView('home');
            return true;
        }
        return false;
    }

    /* ── Details Screen Key Handling ── */
    function onDetailsKey(action) {
        var rows = det.rows;
        if (audioModal.open) return onAudioModalKey(action);
        if (action === 'flag') { toggleFavorite(); return true; }
        if (action === 'back') {
            if (detailsFocusId() === 'overview') { closeMoreSection(); return true; }
            closeDetailsModal();
            return true;
        }
        if (!rows.length) return false;
        if (action === 'left') {
            if (det.col > 0) det.col -= 1;
        } else if (action === 'right') {
            if (det.col < rows[det.row].length - 1) det.col += 1;
        } else if (action === 'up') {
            if (scrollOverview(-1)) return true;
            if (detailsFocusId() === 'overview') { closeMoreSection(); return true; }
            if (det.row > 0) det.row -= 1;
            if (rows[det.row][0].id === 'more' && det.row > 0) det.row -= 1;
            if (det.row === 0) det.col = 0;
            if (det.col >= rows[det.row].length) det.col = rows[det.row].length - 1;
        } else if (action === 'down') {
            if (scrollOverview(1)) return true;
            if (rows[det.row][0].id === 'more' || (det.row + 1 < rows.length && rows[det.row + 1][0].id === 'more')) {
                openMoreSection();
                return true;
            }
            if (det.row === 0) det.col = 0;
            if (det.row < rows.length - 1) det.row += 1;
            if (det.col >= rows[det.row].length) det.col = rows[det.row].length - 1;
        } else if (action === 'select') {
            activateDetails(rows[det.row][det.col].id);
            return true;
        } else {
            return false;
        }
        applyDetailsFocus();
        return true;
    }

    /* ── Side Menu Key Handling ── */
    function onMenuKey(action) {
        if (action === 'up') {
            if (state.menuIndex > 0) state.menuIndex -= 1;
            renderMenu();
            return true;
        }
        if (action === 'down') {
            if (state.menuIndex < MENU_ITEMS.length - 1) state.menuIndex += 1;
            renderMenu();
            return true;
        }
        if (action === 'right' || action === 'back') {
            restoreFocus();
            return true;
        }
        if (action === 'select') {
            var item = MENU_ITEMS[state.menuIndex];
            if (item === 'auth') {
                openAuthModal();
                return true;
            }
            if (item === 'exit') {
                openExit();
                return true;
            }
            if (item === 'portal') {
                togglePortal();
                return true;
            }
            if (item === 'home' && portal.mode === 'torrents') item = 'torrents';
            switchView(item);
            return true;
        }
        return false;
    }

    /* ── Browse Key Handling (Home / Shelves / Grids) ── */
    function onBrowseKey(action) {
        if (action === 'left' || action === 'right' || action === 'up' || action === 'down') {
            moveFocus(action);
            return true;
        }
        if (action === 'select') {
            if (!state.rows.length) { loadHome(); return true; }
            var row = state.rows[state.row];
            if (!row || !row.cards || !row.cards[row.col]) return true;
            var chosen = row.cards[row.col];
            if (chosen.filter === 'libkind' || chosen.filter === 'libsort') {
                applyLibraryChoice(chosen);
            } else if (chosen.filter) {
                applyFilterChoice(chosen);
            } else if (chosen.quick) {
                openQuickCategory(chosen.quick);
            } else if (chosen.more) {
                openMoreShelf(chosen.more);
            } else if (chosen.action === 'auth') {
                openAuthModal();
            } else if (chosen.action === 'catalog') {
                /* an empty Kinoteka leads to the films of the SAME portal (Telegram or torrents) */
                state.menuIndex = MENU_ITEMS.indexOf('movies');
                switchView('movies');
            } else if (chosen.action === 'top:search' || chosen.action === 'top:library') {
                state.menuIndex = MENU_ITEMS.indexOf(chosen.action === 'top:search' ? 'search' : 'library');
                switchView(chosen.action === 'top:search' ? 'search' : 'library');
            } else if (chosen.cw) {
                openContinueEntry(chosen.cw);
            } else if (row.id === 'hero') {
                if (row.col === 0) {
                    openPlayer(chosen);
                } else {
                    openDetailsModal(chosen);
                }
            } else if (chosen.play) {
                // Open Movie Details Sheet / Modal
                openDetailsModal(chosen);
            } else if (chosen.torrentGenre) {
                // torrent genre tile: movies and series of this genre, torrents only
                hide($('lite-view-genres'));
                state.view = 'movies';
                state.backTo = 'genres';
                loadCatalogGrid('torrents', 'Жанр: ' + chosen.name, torrentGenreFetch(chosen.torrentGenre), torrentCard);
            } else if (chosen.slug) {
                // Genre tile clicked: open movies of this genre
                hide($('lite-view-genres'));
                state.view = 'movies';
                state.backTo = 'genres';
                loadCatalogGrid('genre-' + chosen.slug, 'Жанр: ' + chosen.name, function () { return api.genreContent(chosen.slug); }, catalogCard);
            }
            return true;
        }
        if (action === 'flag') {
            /* 0.4.0: the yellow key (or a click on the flag) adds / removes the focused poster in Кинотека */
            var fRow = state.rows[state.row];
            var fCard = fRow && fRow.cards ? fRow.cards[fRow.col] : null;
            if (fCard && fCard.play) toggleCardFlag(fCard);
            return true;
        }
        if (action === 'back') {
            if (state.backTo) {
                var backTo = state.backTo;
                state.backTo = '';
                switchView(backTo);
            } else if (state.view !== 'home' && state.view !== 'torrents') {
                switchView(portal.mode === 'torrents' ? 'torrents' : 'home');
            } else if (state.row !== homeFirstRow()) {
                state.row = homeFirstRow();
                applyFocus();
            } else {
                openExit();
            }
            return true;
        }
        return false;
    }

    /* ── Mouse / pointer remotes (LG Magic Remote, Samsung Smart Remote pointer, air mouse) ──
       Hover moves the same amber focus the D-pad uses; a click runs the same «select» action.
       Only mousemove + click are used: every pointer remote fires them, and pointer events would
       fire a second click on the engines that map both. */
    var pointer = { x: -1, y: -1, wheelAt: 0, keyAt: 0 };

    function isInteractive(node) {
        return hasClass(node, 'lite-card') || hasClass(node, 'lite-menu-item') || hasClass(node, 'lite-btn') ||
            hasClass(node, 'lite-pill') || hasClass(node, 'lite-quick-tile') || hasClass(node, 'lite-back') || hasClass(node, 'lite-kb-key') ||
            hasClass(node, 'lite-genre-tile') || hasClass(node, 'lite-progress') || hasClass(node, 'lite-player-audio') ||
            hasClass(node, 'lite-audio-item') || hasClass(node, 'lite-track-item') || hasClass(node, 'lite-cw-card') ||
            hasClass(node, 'lite-icon-btn') || hasClass(node, 'lite-details-chevron');
    }

    function interactiveOf(node) {
        while (node && node !== document.body && node.nodeType === 1) {
            if (typeof node.className === 'string' && isInteractive(node)) return node;
            node = node.parentNode;
        }
        return null;
    }

    function indexIn(list, node) {
        for (var i = 0; list && i < list.length; i++) if (list[i] === node) return i;
        return -1;
    }

    function dialogTarget(node) {
        var id = node.id;
        if (state.mode === 'player') {
            if (id === 'lite-player-back' || id === 'lite-player-retry' || id === 'lite-player-other' ||
                id === 'lite-ad-skip' || id === 'lite-player-rw' || id === 'lite-player-state' ||
                id === 'lite-player-ff' || id === 'lite-player-audio' || id === 'lite-progress') return { kind: 'player', id: id };
            if (player.trackOpen && hasClass(node, 'lite-track-item') && typeof node.liteTrackIndex === 'number') {
                return { kind: 'track', index: node.liteTrackIndex };
            }
            return null;
        }
        if (state.mode === 'auth') {
            if (id === 'lite-auth-refresh') return { kind: 'auth', id: 'refresh' };
            if (id === 'lite-auth-cancel') return { kind: 'auth', id: 'cancel' };
            return null;
        }
        if (state.mode === 'exit') {
            if (id === 'lite-exit-leave') return { kind: 'exit', id: 'exit' };
            if (id === 'lite-exit-stay') return { kind: 'exit', id: 'stay' };
            return null;
        }
        if (state.mode === 'pro-modal') return id === 'lite-pro-close' ? { kind: 'pro' } : null;
        return null;
    }

    function locateTarget(node) {
        var overlay = state.mode === 'player' || state.mode === 'auth' || state.mode === 'exit' || state.mode === 'pro-modal';
        if (overlay) return dialogTarget(node);
        if (state.mode === 'details') {
            for (var dr = 0; dr < det.rows.length; dr++) {
                for (var dc = 0; dc < det.rows[dr].length; dc++) if (det.rows[dr][dc].node === node) return { kind: 'details', row: dr, col: dc };
            }
            return null;
        }
        if (hasClass(node, 'lite-menu-item')) {
            var items = $('lite-menu').querySelectorAll('.lite-menu-item');
            var mi = indexIn(items, node);
            return mi < 0 ? null : { kind: 'menu', index: mi };
        }
        if (hasClass(node, 'lite-kb-key')) {
            var rows = $('lite-keyboard').querySelectorAll('.lite-kb-row');
            for (var kr = 0; kr < rows.length; kr++) {
                var kc = indexIn(rows[kr].querySelectorAll('.lite-kb-key'), node);
                if (kc >= 0) return { kind: 'kb', row: kr, col: kc };
            }
            return null;
        }
        if (state.view === 'search') {
            var ri = indexIn(state.searchNodes, node);
            return ri < 0 ? null : { kind: 'result', index: ri };
        }
        for (var r = 0; r < state.rows.length; r++) {
            var c = indexIn(state.rows[r].items, node);
            if (c >= 0) return { kind: 'row', row: r, col: c };
        }
        return null;
    }

    function focusTarget(t) {
        if (t.kind === 'details') {
            det.row = t.row;
            det.col = t.col;
            applyDetailsFocus();
        } else if (t.kind === 'menu') {
            state.menuIndex = t.index;
            state.mode = 'menu';
            renderMenu();
        } else if (t.kind === 'kb') {
            state.kbRow = t.row;
            state.kbCol = t.col;
            state.searchFocus = 'kb';
            if (state.mode !== 'search') { state.mode = 'search'; renderMenu(); }
            applySearchResultFocus();
            applyKeyboardFocus();
        } else if (t.kind === 'result') {
            state.searchFocus = 'results';
            state.resIndex = t.index;
            if (state.mode !== 'search') { state.mode = 'search'; renderMenu(); }
            applySearchResultFocus();
        } else if (t.kind === 'row') {
            state.row = t.row;
            state.rows[t.row].col = t.col;
            state.mode = 'browse';
            applyFocus(true);
        } else if (t.kind === 'auth') {
            state.authFocus = t.id;
            renderAuthActions();
        } else if (t.kind === 'exit') {
            state.exitFocus = t.id;
            renderExit();
        } else if (t.kind === 'player') {
            if (t.id === 'lite-player-retry') { player.focusAct = 0; renderPlayerActions(); }
            else if (t.id === 'lite-player-other') { player.focusAct = 1; renderPlayerActions(); }
        } else if (t.kind === 'track') {
            focusTrackItem(t.index);
        }
    }

    /* ── 0.4.7 (TZ 057): the timeline under a pointer — a click anywhere, a drag with a time bubble, a hover preview ──
       fitScreen() scales #lite-app with CSS zoom; WebKit 537 may report the bar's rect in layout px while clientX is
       in screen px, so the ratio is computed in whichever space the rect came in. A drag jumps once, on release. */
    var PROGRESS_W = 1184;
    var screenScale = 1;
    var progressDrag = { active: false, moved: false, time: 0, endedAt: 0, touch: false, touchAt: 0 };
    var PROGRESS_CLICK_COOLDOWN_MS = 500;
    var PROGRESS_TOUCH_MOUSE_MS = 800;

    /* 0.4.7 (TZ 057 §1.4.1): the browser follows a drag's mouseup with a click on the nearest common ancestor of
       the mousedown / mouseup targets. Released off #lite-progress, that click has no target and used to pause the
       film like a click on the picture; the release already jumped, so such a click must do nothing. */
    function progressDragJustEnded() {
        return progressDrag.endedAt > 0 && new Date().getTime() - progressDrag.endedAt < PROGRESS_CLICK_COOLDOWN_MS;
    }

    function progressRatioAt(node, clientX) {
        if (!node || typeof clientX !== 'number' || !node.getBoundingClientRect) return -1;
        var rect = node.getBoundingClientRect();
        if (!rect || !(rect.width > 0)) return -1;
        var x = clientX;
        var scale = screenScale > 0 ? screenScale : 1;
        if (Math.abs(scale - 1) > 0.01 && Math.abs(rect.width - PROGRESS_W) < Math.abs(rect.width - PROGRESS_W * scale)) x = clientX / scale;
        var ratio = (x - rect.left) / rect.width;
        return ratio < 0 ? 0 : (ratio > 1 ? 1 : ratio);
    }

    function progressTimeAt(event) {
        var duration = player.duration || 0;
        if (!(duration > 0) || !event) return -1;
        var ratio = progressRatioAt($('lite-progress'), event.clientX);
        return ratio < 0 ? -1 : ratio * duration;
    }

    function nodeWithin(node, id) {
        while (node && node !== document.body && node.nodeType === 1) {
            if (node.id === id) return true;
            node = node.parentNode;
        }
        return false;
    }

    function hudHidden() {
        return hasClass($('lite-player-bar'), 'is-faded');
    }

    function renderProgressCursor() {
        if (player.scrubbing) return;
        var cursor = $('lite-progress-cursor');
        if (!cursor) return;
        var duration = player.duration || 0;
        var at = progressDrag.active ? progressDrag.time : (seekSeries.pending ? seekSeries.target : -1);
        if (at < 0 || !(duration > 0)) { addClass(cursor, 'is-hidden'); return; }
        cursor.style.left = Math.max(0, Math.min(PROGRESS_W - 4, Math.round(at / duration * PROGRESS_W) - 2)) + 'px';
        removeClass(cursor, 'is-hidden');
    }

    function renderProgressPreview(at) {
        var preview = $('lite-progress-preview');
        if (!preview) return;
        var duration = player.duration || 0;
        if (!(at >= 0) || !(duration > 0)) { addClass(preview, 'is-hidden'); return; }
        var x = Math.round(at / duration * PROGRESS_W);
        preview.style.left = Math.max(48, Math.min(PROGRESS_W - 48, x)) + 'px';
        setText(preview, formatTime(at));
        removeClass(preview, 'is-hidden');
    }

    function onProgressPointer(event) {
        if (progressDrag.active) {
            var at = progressTimeAt(event);
            if (at >= 0) {
                progressDrag.time = at;
                progressDrag.moved = true;
                renderProgressPreview(at);
                renderProgressCursor();
                showBar();
            }
            return;
        }
        if (seekable() && !player.trackOpen && !hudHidden() && nodeWithin(event.target || event.srcElement, 'lite-progress')) {
            renderProgressPreview(progressTimeAt(event));
        } else {
            renderProgressPreview(-1);
        }
    }

    function onPointerDown(event) {
        if (state.mode !== 'player' || player.trackOpen || !seekable() || hudHidden()) return;
        /* the compatibility mousedown a browser may still synthesise after a timeline touch must not jump twice */
        if (!event.liteTouch && new Date().getTime() - progressDrag.touchAt < PROGRESS_TOUCH_MOUSE_MS) return;
        if (!nodeWithin(event.target || event.srcElement, 'lite-progress')) return;
        var at = progressTimeAt(event);
        if (at < 0) return;
        if (seekSeries.pending) { clearTimeout(seekSeries.timer); seekSeries.pending = false; hideSeekOsd(); }
        progressDrag.active = true;
        progressDrag.moved = false;
        progressDrag.touch = !!event.liteTouch;
        progressDrag.time = at;
        renderProgressPreview(at);
        renderProgressCursor();
        showBar();
        if (event.preventDefault) event.preventDefault();
    }

    function onPointerUp(event) {
        if (!progressDrag.active) return;
        /* a touch drag ends on touchend only: a stray mouseup must not cut it short */
        if (progressDrag.touch && !event.liteTouch) return;
        progressDrag.active = false;
        progressDrag.touch = false;
        var at = progressTimeAt(event);
        if (at < 0) at = progressDrag.time;
        progressDrag.endedAt = new Date().getTime();
        renderProgressCursor();
        if (event.liteTouch || !nodeWithin(event.target || event.srcElement, 'lite-progress')) renderProgressPreview(-1);
        seekTo(at, progressDrag.moved ? 'drag' : 'click');
    }

    /* 0.4.7 (TZ 057 §1.4.2): touch screens (tablets, touch TVs) drive the same timeline drag as the pointer.
       The listeners sit on #lite-progress itself (element listeners are not passive, so preventDefault() keeps the
       page from scrolling and cancels the compatibility mouse events + click); touches always target the element
       they started on, so touchmove / touchend reach it even when the finger leaves the bar. ES5 only. */
    function touchPointer(event, ended) {
        var list = event ? (ended ? event.changedTouches : event.touches) : null;
        var touch = list && list.length ? list[0] : null;
        return {
            liteTouch: true,
            clientX: touch ? touch.clientX : undefined,
            clientY: touch ? touch.clientY : undefined,
            target: event ? (event.target || event.srcElement) : null,
            preventDefault: function () { if (event && event.preventDefault) event.preventDefault(); }
        };
    }

    function onProgressTouchStart(event) {
        if (progressDrag.active || (event.touches && event.touches.length > 1)) return;
        onPointerDown(touchPointer(event, false));
    }

    function onProgressTouchMove(event) {
        if (!progressDrag.active || !progressDrag.touch) return;
        onProgressPointer(touchPointer(event, false));
        if (event.preventDefault) event.preventDefault();
    }

    function onProgressTouchEnd(event) {
        if (!progressDrag.active || !progressDrag.touch) return;
        progressDrag.touchAt = new Date().getTime();
        onPointerUp(touchPointer(event, true));
        if (event.preventDefault) event.preventDefault();
    }

    function onProgressTouchCancel() {
        if (!progressDrag.active || !progressDrag.touch) return;
        progressDrag.active = false;
        progressDrag.touch = false;
        progressDrag.moved = false;
        progressDrag.touchAt = new Date().getTime();
        renderProgressCursor();
        renderProgressPreview(-1);
    }

    function bindProgressTouch(on) {
        var bar = $('lite-progress');
        if (!bar || !bar.addEventListener) return;
        var method = on ? 'addEventListener' : 'removeEventListener';
        bar[method]('touchstart', onProgressTouchStart, false);
        bar[method]('touchmove', onProgressTouchMove, false);
        bar[method]('touchend', onProgressTouchEnd, false);
        bar[method]('touchcancel', onProgressTouchCancel, false);
    }

    function onPointerMove(event) {
        if (state.mode === 'player') onProgressPointer(event);
        var x = event.clientX;
        var y = event.clientY;
        if (x === pointer.x && y === pointer.y) return;
        /* 0.4.2: a re-render under a resting cursor or a D-pad press must not steal the focus */
        if (new Date().getTime() - pointer.keyAt < 700) { pointer.x = x; pointer.y = y; return; }
        if (pointer.x >= 0 && Math.abs(x - pointer.x) < 4 && Math.abs(y - pointer.y) < 4) return;
        pointer.x = x;
        pointer.y = y;
        var node = interactiveOf(event.target || event.srcElement);
        if (!node) return;
        var t = locateTarget(node);
        if (t) focusTarget(t);
    }

    function onPointerClick(event) {
        /* Some TVs follow OK on the D-pad with a synthetic click at the last pointer position: the key already acted. */
        if (new Date().getTime() - pointer.keyAt < 400) return;
        /* 0.4.7 (TZ 057 §1.4.1): the click after a timeline drag / tap (even one released off the bar) never pauses */
        if (state.mode === 'player' && (progressDrag.active || progressDragJustEnded())) { showBar(); return; }
        /* 0.4.0: a click on the bookmark flag of a poster toggles Кинотека and does not open the card */
        var flagHit = state.mode !== 'player' ? flagOfNode(event.target || event.srcElement) : null;
        if (flagHit && flagHit.liteCard) { toggleCardFlag(flagHit.liteCard); return; }
        if (state.mode === 'player' && player.trackOpen) {
            var trackHit = interactiveOf(event.target || event.srcElement);
            if (trackHit && hasClass(trackHit, 'lite-track-item') && typeof trackHit.liteTrackIndex === 'number') {
                trackModal.index = trackHit.liteTrackIndex;
                chooseTrackOption(trackModal.options[trackModal.index]);
            } else if (!nodeWithin(event.target || event.srcElement, 'lite-track-card')) {
                closeTrackModal();
            }
            return;
        }
        /* 0.4.7: wake-HUD-first — a click while the film HUD is hidden only shows it (no pause, no jump) */
        if (state.mode === 'player' && player.phase === 'film' && !player.problem && hudHidden()) { showBar(); return; }
        if (audioModal.open) {
            var audioHit = interactiveOf(event.target || event.srcElement);
            if (audioHit && hasClass(audioHit, 'lite-audio-item')) {
                for (var ai = 0; ai < audioModal.nodes.length; ai++) if (audioModal.nodes[ai] === audioHit) { audioModal.index = ai; chooseAudioOption(); }
            } else {
                closeAudioModal();
            }
            return;
        }
        var node = interactiveOf(event.target || event.srcElement);
        var t = node ? locateTarget(node) : null;
        if (!t) {
            /* a click on the picture (HUD shown) pauses / resumes, like OK on the D-pad */
            if (state.mode === 'player' && !player.problem) { onPlayerKey('select'); }
            return;
        }
        focusTarget(t);
        if (t.kind === 'player' && t.id === 'lite-player-back') { closePlayer(); return; }
        if (t.kind === 'player' && t.id === 'lite-ad-skip') { if (player.adCanSkip) advanceFromCommercial('skip'); return; }
        if (t.kind === 'player' && t.id === 'lite-player-rw') { if (player.phase === 'film' && !player.problem) seekPress(-1); showBar(); return; }
        if (t.kind === 'player' && t.id === 'lite-player-ff') { if (player.phase === 'film' && !player.problem) seekPress(1); showBar(); return; }
        if (t.kind === 'player' && t.id === 'lite-player-state') { if (!player.problem) togglePlay(); showBar(); return; }
        if (t.kind === 'player' && t.id === 'lite-player-audio') { if (!player.problem) { if (player.trackOpen) closeTrackModal(); else openTrackModal(); } return; }
        if (t.kind === 'player' && t.id === 'lite-progress') {
            /* the drag (mousedown → mouseup) already jumped; a remote that only sends click jumps here */
            if (new Date().getTime() - progressDrag.endedAt > 500 && seekable()) {
                var clickAt = progressTimeAt(event);
                if (clickAt >= 0) seekTo(clickAt, 'click');
            }
            showBar();
            return;
        }
        if (t.kind === 'track') { chooseTrackOption(trackModal.options[t.index]); return; }
        if (t.kind === 'pro') { onProKey('select'); return; }
        dispatchKey('select');
    }

    function onPointerWheel(event) {
        if (state.mode === 'player' || state.mode === 'auth' || state.mode === 'exit' || state.mode === 'pro-modal') return;
        var delta = event.deltaY || (event.wheelDelta ? -event.wheelDelta : 0);
        if (!delta) return;
        var now = new Date().getTime();
        if (now - pointer.wheelAt < 160) return;
        pointer.wheelAt = now;
        dispatchKey(delta > 0 ? 'down' : 'up');
        if (event.preventDefault) event.preventDefault();
    }

    function dispatchKey(action) {
        var handled;
        if (state.mode === 'player') handled = onPlayerKey(action);
        else if (state.mode === 'auth') handled = onAuthKey(action);
        else if (state.mode === 'pro-modal') handled = onProKey(action);
        else if (state.mode === 'exit') handled = onExitKey(action);
        else if (state.mode === 'details') handled = onDetailsKey(action);
        else if (state.mode === 'search') handled = onSearchKey(action);
        else if (state.mode === 'menu') handled = onMenuKey(action);
        else handled = onBrowseKey(action);
        return handled;
    }

    function onKeyDown(event) {
        var raw = event ? (event.keyCode || event.which || 0) : 0;
        if (seamAudio.saved >= 0 && (raw === 45 || raw === 88 || raw === 10182 || raw === 10009)) audioRestore('key_' + raw);
        if (debugKey(event)) {
            if (event.preventDefault) event.preventDefault();
            return;
        }
        var action = resolveKey(event);
        if (!action) return;
        pointer.keyAt = new Date().getTime();
        var handled = dispatchKey(action);
        if (handled) {
            if (event.preventDefault) event.preventDefault();
            if (event.stopPropagation) event.stopPropagation();
        }
    }

    function bindVideo() {
        var video = $('lite-video');
        video.addEventListener('timeupdate', updateProgress, false);
        video.addEventListener('play', function () { updateProgress(); showBar(); }, false);
        video.addEventListener('pause', function () { updateProgress(); showBar(); }, false);
        video.addEventListener('waiting', function () { if (player.ready) { bufferNotice('Буферизация…'); if (!player.stallTimer && !player.problem) armStall(STALL_MS + 5000); } }, false);
        video.addEventListener('playing', function () { reportTvDiag('v_play', player.phase); markFrame(); }, false);
        video.addEventListener('canplay', function () { if (player.card && video.getAttribute('src')) markFrame(); }, false);
        video.addEventListener('loadeddata', function () { if (player.card && video.getAttribute('src')) markFrame(); }, false);
        video.addEventListener('ended', function () { onPlaybackEnded(); }, false);
        video.addEventListener('error', function () {
            if (!player.card || !video.getAttribute('src')) return;
            reportTvDiag('v_err', (video.error ? video.error.code : '?') + '|' + player.phase);
            playerProblem('error');
        }, false);
    }

    var bootDiagTimer = null;

    function onVisibilityChange() {
        var hidden = document.hidden || document.webkitHidden;
        if (!hidden) return;
        if (state.mode === 'player' && nativeSession.kind !== 'html5') {
            debugLog('info', 'page hidden: releasing ' + nativeSession.kind);
            closePlayer();
        }
    }

    /* PlayerAdapter contract shared with /tv (tvNativePlayer.ts): open / play / pause / resume / seek /
       getTracks / setAudio / setSubtitle / stop over whichever engine the factory picked. */
    var adapter = {
        open: function (url) { openWithEngine(url, player.loadId); },
        play: function () { enginePlayPause('play'); },
        pause: function () { enginePlayPause('pause'); },
        resume: function () { enginePlayPause('play'); },
        seek: function (seconds) { seekTo(Number(seconds) || 0, 'adapter'); },
        getTracks: function () { return { audio: player.tracks.slice(0), text: [] }; },
        setAudio: function (index) { return selectEngineTrack(index, false); },
        setSubtitle: function () { return false; },
        stop: function () { engineDetach(); setNativePlane(false); },
        engine: function () { return nativeSession.kind; }
    };

    /* ---- TV slot (bridge mode only) ---- */
    function tvErrorCode(error) {
        var detail = error && error.data && error.data.detail;
        return detail && typeof detail === 'object' && typeof detail.code === 'string' ? detail.code : '';
    }

    function storeTvToken(token) {
        tvToken = String(token || '');
        try {
            if (window.localStorage) {
                if (tvToken) window.localStorage.setItem(TV_TOKEN_KEY, tvToken); else window.localStorage.removeItem(TV_TOKEN_KEY);
            }
        } catch (e) {}
    }

    function forgetTvToken() { storeTvToken(''); }

    /* The Launcher passes the token in the URL fragment (never in a server log); keep it and clear the address bar. */
    var launcherDevice = '';

    /* The Launcher also passes its device id in the query (LAN only): one TV = one id everywhere, and a lost fragment can be resumed. */
    function captureLauncherDevice() {
        var query = String((window.location && window.location.search) || '');
        var found = query.match(/[?&]d=([A-Za-z0-9_.:-]{8,128})(?:&|$)/);
        if (!found) return;
        launcherDevice = found[1];
        tvMemoryDeviceId = launcherDevice;
        try { if (window.localStorage) window.localStorage.setItem(TV_DEVICE_KEY, launcherDevice); } catch (e) {}
    }

    function captureTvToken() {
        if (!BRIDGE) return;
        captureLauncherDevice();
        var hash = String((window.location && window.location.hash) || '');
        var match = hash.match(/[#&]tv_token=([^&]+)/);
        if (match && match[1]) {
            var decoded = '';
            try { decoded = decodeURIComponent(match[1]); } catch (e) { decoded = ''; }
            if (/^[A-Za-z0-9_.\-]{20,2048}$/.test(decoded)) storeTvToken(decoded);
            try {
                if (window.history && window.history.replaceState) window.history.replaceState(null, '', window.location.pathname + window.location.search);
                else window.location.hash = '';
            } catch (e2) {}
        } else {
            try { tvToken = (window.localStorage && window.localStorage.getItem(TV_TOKEN_KEY)) || ''; } catch (e3) { tvToken = ''; }
        }
    }

    function tvDeviceId() {
        var id = '';
        try { id = (window.localStorage && window.localStorage.getItem(TV_DEVICE_KEY)) || ''; } catch (e) { id = ''; }
        if (/^[A-Za-z0-9_.:-]{8,128}$/.test(id)) return id;
        id = tvMemoryDeviceId;
        if (!id) {
            id = 'tv-';
            while (id.length < 31) id += Math.floor(Math.random() * 16).toString(16);
            tvMemoryDeviceId = id;
        }
        try { if (window.localStorage) window.localStorage.setItem(TV_DEVICE_KEY, id); } catch (e2) {}
        return id;
    }

    var pairOverlay = null;
    var pairBusy = false;
    var pairPin = '';
    var ORSAY_PIN_KEYS = { 101: '1', 98: '2', 6: '3', 9: '5', 10: '6', 12: '7', 14: '9', 17: '0' };
    /* On-screen keypad (3 columns x 4 rows) for remotes without digits; Orsay KEY_4 / KEY_8 collide with Backspace / Enter. */
    var PAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'];
    var PAD_LABELS = { back: 'Стереть', ok: 'OK' };
    var pairFocus = -1;

    function setPairStatus(text) {
        var node = document.getElementById('lite-pair-status');
        if (node) node.innerHTML = '';
        if (node && text) node.appendChild(document.createTextNode(text));
    }

    function renderPairPin() {
        var node = document.getElementById('lite-pair-pin');
        if (!node) return;
        var out = [];
        for (var i = 0; i < 6; i++) out.push(i < pairPin.length ? pairPin.charAt(i) : '_');
        node.innerHTML = '';
        node.appendChild(document.createTextNode(out.join(' ')));
    }

    function renderPad() {
        for (var i = 0; i < PAD_KEYS.length; i++) {
            var key = document.getElementById('lite-pair-key-' + i);
            if (!key) continue;
            var on = i === pairFocus;
            key.style.background = on ? '#00d2ff' : '#16253a';
            key.style.color = on ? '#060d16' : '#e2e8f0';
        }
    }

    function padPress(index) {
        var key = PAD_KEYS[index];
        if (pairBusy) return;
        if (key === 'back') { pairPin = pairPin.slice(0, -1); renderPairPin(); setPairStatus(''); }
        else if (key === 'ok') pairNow();
        else if (pairPin.length < 6) { pairPin += key; renderPairPin(); setPairStatus(''); }
    }

    function padMove(dx, dy) {
        if (pairFocus < 0) pairFocus = 4;
        else {
            var col = Math.max(0, Math.min(2, (pairFocus % 3) + dx));
            var row = Math.max(0, Math.min(3, Math.floor(pairFocus / 3) + dy));
            pairFocus = row * 3 + col;
        }
        renderPad();
    }

    function padDirection(code, orsay) {
        if (code === 37 || (orsay && code === 4)) return [-1, 0];
        if (code === 39 || (orsay && code === 5)) return [1, 0];
        if (code === 38 || code === 29460) return [0, -1];
        if (code === 40 || code === 29461) return [0, 1];
        return null;
    }

    function closePairOverlay() {
        if (!pairOverlay) return;
        document.removeEventListener('keydown', onPairKey, true);
        try { pairOverlay.parentNode.removeChild(pairOverlay); } catch (e) {}
        pairOverlay = null;
        pairBusy = false;
        pairPin = '';
        pairFocus = -1;
    }

    /* A TV the Launcher just confirmed but whose token did not arrive (the fragment was dropped) takes it from the bridge once. */
    function resumeOrPair() {
        if (!launcherDevice) { showPairOverlay(); return; }
        request('POST', '/desktop/tv-bridge/resume', { device_id: launcherDevice }).then(function (data) {
            if (data && typeof data.tv_token === 'string' && /^[A-Za-z0-9_.\-]{20,2048}$/.test(data.tv_token)) {
                storeTvToken(data.tv_token);
                toast('Телевизор привязан к аккаунту');
            } else {
                showPairOverlay();
            }
        }, function () { showPairOverlay(); });
    }

    function pairNow() {
        if (pairBusy) return;
        if (pairPin.length !== 6) { setPairStatus('Введите 6 цифр из окна KINOSOTA Player'); return; }
        pairBusy = true;
        setPairStatus('Проверяем код…');
        var ua = String((window.navigator && window.navigator.userAgent) || '').toLowerCase();
        var name = (ua.indexOf('maple') !== -1 || ua.indexOf('smarthub') !== -1) ? 'Samsung Orsay TV' : 'Smart TV';
        request('POST', '/desktop/tv-bridge/local-pair', { pin: pairPin, device_id: tvDeviceId(), device_name: name }).then(function (data) {
            pairBusy = false;
            if (data && typeof data.tv_token === 'string') {
                storeTvToken(data.tv_token);
                closePairOverlay();
                toast('Телевизор привязан к аккаунту');
            } else {
                pairPin = '';
                renderPairPin();
                setPairStatus('Не удалось привязать телевизор. Введите код ещё раз.');
            }
        }, function (error) {
            pairBusy = false;
            pairPin = '';
            renderPairPin();
            setPairStatus(failText(error));
        });
    }

    function isOrsayTv() {
        var ua = String((window.navigator && window.navigator.userAgent) || '').toLowerCase();
        return ua.indexOf('maple') !== -1 || ua.indexOf('smarthub') !== -1;
    }

    function pairDigit(e) {
        var key = e.key;
        if (key && key.length === 1 && key >= '0' && key <= '9') return key;
        var code = e.keyCode || e.which || 0;
        var ua = String((window.navigator && window.navigator.userAgent) || '').toLowerCase();
        var orsay = ua.indexOf('maple') !== -1 || ua.indexOf('smarthub') !== -1;
        if (orsay && ORSAY_PIN_KEYS.hasOwnProperty(code)) return ORSAY_PIN_KEYS[code];
        if (code >= 48 && code <= 57) return String(code - 48);
        if (code >= 96 && code <= 105) return String(code - 96);
        return '';
    }

    function onPairKey(e) {
        var code = e.keyCode || e.which || 0;
        var digit = pairDigit(e);
        if (digit) {
            if (!pairBusy && pairPin.length < 6) { pairPin += digit; renderPairPin(); setPairStatus(''); }
        } else if (padDirection(code, isOrsayTv())) {
            var dir = padDirection(code, isOrsayTv());
            padMove(dir[0], dir[1]);
        } else if (code === 8 || e.key === 'Backspace') {
            if (!pairBusy) { pairPin = pairPin.slice(0, -1); renderPairPin(); setPairStatus(''); }
        } else if (code === 13 || code === 29443 || code === 195 || code === 23 || code === 66) {
            /* OK presses the highlighted key once the arrows were used; before that it sends a code typed on the remote. */
            if (pairFocus >= 0) padPress(pairFocus); else pairNow();
        } else if (code === 27 || code === 10009 || code === 461 || code === 196 || code === 145 || code === 88 || code === 45 || (code === 4 && !isOrsayTv())) closePairOverlay();
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
    }

    /* A TV that opened the bridge by IP:port has no token: it must type the 6-digit code shown in the KINOSOTA Player window
       (the code is checked by the bridge on the PC). Nobody on the home network can bind a TV with a single OK. */
    function showPairOverlay() {
        if (!BRIDGE || pairOverlay || !document.body) return;
        var box = document.createElement('div');
        box.id = 'lite-pair-overlay';
        box.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:99999;background:#060d16;color:#e2e8f0;text-align:center;padding:24px 60px;font-size:22px;line-height:1.3;font-family:Arial,sans-serif;';
        var title = document.createElement('div');
        title.style.cssText = 'font-size:34px;font-weight:bold;color:#00d2ff;margin-bottom:8px;';
        title.appendChild(document.createTextNode('KINOSOTA'));
        var text = document.createElement('div');
        text.id = 'lite-pair-text';
        text.appendChild(document.createTextNode('Введите 6-значный код из окна KINOSOTA Player (раздел «ТВ»): цифрами пульта или стрелками и OK.'));
        var pin = document.createElement('div');
        pin.id = 'lite-pair-pin';
        pin.style.cssText = 'font-size:48px;letter-spacing:8px;font-weight:bold;margin:10px 0;';
        var status = document.createElement('div');
        status.id = 'lite-pair-status';
        status.style.cssText = 'min-height:28px;color:#94a3b8;';
        var pad = document.createElement('div');
        pad.id = 'lite-pair-pad';
        pad.style.cssText = 'width:408px;margin:6px auto 0;';
        for (var i = 0; i < PAD_KEYS.length; i++) {
            var cell = document.createElement('div');
            cell.id = 'lite-pair-key-' + i;
            cell.style.cssText = 'display:inline-block;width:124px;height:48px;line-height:48px;margin:4px;border-radius:8px;font-size:26px;font-weight:bold;background:#16253a;color:#e2e8f0;';
            cell.appendChild(document.createTextNode(PAD_LABELS[PAD_KEYS[i]] || PAD_KEYS[i]));
            pad.appendChild(cell);
        }
        box.appendChild(title);
        box.appendChild(text);
        box.appendChild(pin);
        box.appendChild(status);
        box.appendChild(pad);
        document.body.appendChild(box);
        pairOverlay = box;
        pairPin = '';
        pairFocus = -1;
        renderPairPin();
        document.addEventListener('keydown', onPairKey, true);
    }

    function boot() {
        if (window.KinosotaLite && window.KinosotaLite.destroy) window.KinosotaLite.destroy();
        captureTvToken();
        var match = (window.location.search || '').match(/[?&]token=([^&]+)/);
        if (match && match[1] && !BRIDGE) {
            try { window.localStorage.setItem(TOKEN_KEY, decodeURIComponent(match[1])); } catch (e) {}
        }
        renderAuthMenuLabel();
        registerTvKeys();
        initNativePlatform();
        if (IS_TV) bootDiagTimer = setTimeout(function () { debugEnv('(boot)'); }, 2500);
        fitScreen();
        bindVideo();
        document.addEventListener('keydown', onKeyDown, false);
        if (BRIDGE && BRIDGE.authenticated && !tvToken) resumeOrPair();
        document.addEventListener('mousemove', onPointerMove, false);
        document.addEventListener('click', onPointerClick, false);
        document.addEventListener('mousedown', onPointerDown, false);
        document.addEventListener('mouseup', onPointerUp, false);
        bindProgressTouch(true);
        document.addEventListener('mousewheel', onPointerWheel, false);
        document.addEventListener('wheel', onPointerWheel, false);
        window.addEventListener('resize', fitScreen, false);
        window.addEventListener('pagehide', endSession, false);
        window.addEventListener('beforeunload', endSession, false);
        window.addEventListener('pagehide', onSeamAudioExit, false);
        window.addEventListener('unload', onSeamAudioExit, false);
        window.addEventListener('beforeunload', onSeamAudioExit, false);
        if (IS_ORSAY) restorePendingVolume('init');
        document.addEventListener('visibilitychange', onVisibilityChange, false);
        document.addEventListener('webkitvisibilitychange', onVisibilityChange, false);
        /* v15: the intro config / poster / still are prefetched at boot, so Play paints the poster at 0 ms. */
        readIntroCache();
        refreshIntroConfig();
        loadHome();
    }

    function destroy() {
        liteDestroyed = true;
        if (authPolling) { clearInterval(authPolling); authPolling = null; }
        clearTimeout(bootDiagTimer);
        bootDiagTimer = null;
        document.removeEventListener('keydown', onKeyDown, false);
        audioRestore('destroy');
        window.removeEventListener('pagehide', onSeamAudioExit, false);
        window.removeEventListener('unload', onSeamAudioExit, false);
        window.removeEventListener('beforeunload', onSeamAudioExit, false);
        document.removeEventListener('mousemove', onPointerMove, false);
        document.removeEventListener('click', onPointerClick, false);
        document.removeEventListener('mousedown', onPointerDown, false);
        document.removeEventListener('mouseup', onPointerUp, false);
        bindProgressTouch(false);
        document.removeEventListener('mousewheel', onPointerWheel, false);
        document.removeEventListener('wheel', onPointerWheel, false);
        clearAdTimers();
        cancelFilmProbe();
        clearTimeout(player.handoffTimer);
        clearTimeout(player.veilTimer);
        clearTimeout(player.filmNoticeTimer);
        clearTimeout(player.posterTimer);
        clearInterval(player.volumeTimer);
        clearTimeout(player.stallTimer);
        engineDetach();
        setNativePlane(false);
        window.removeEventListener('resize', fitScreen, false);
        window.removeEventListener('pagehide', endSession, false);
        window.removeEventListener('beforeunload', endSession, false);
        document.removeEventListener('visibilitychange', onVisibilityChange, false);
        document.removeEventListener('webkitvisibilitychange', onVisibilityChange, false);
        if (debugState.restore) { debugState.restore(); debugState.restore = null; }
        player.loadId += 1;
        endSession();
        clearTimeout(player.barTimer);
        clearTimeout(toastTimer);
    }

    var hook = {
        resolveKey: resolveKey,
        tmdbSize: tmdbSize,
        pairingQrUrl: pairingQrUrl,
        loadVisiblePosters: loadVisiblePosters,
        buildKeyboard: buildKeyboard,
        formatTime: formatTime,
        state: state,
        player: player,
        details: det,
        playerProblem: playerProblem,
        adapter: adapter,
        debug: { log: debugLog, open: debugOpen, close: debugClose, lines: function () { return debugState.lines; } },
        normalizeTvUrl: normalizeTvUrl,
        failText: failText,
        pointer: pointer,
        filterQuery: filterQuery,
        passesFilters: passesFilters,
        dispatchKey: dispatchKey,
        openAuth: openAuthModal,
        reload: loadHome,
        destroy: destroy,
        LitePromise: LitePromise
    };

    boot();
    window.KinosotaLite = hook;
})(window, document);
