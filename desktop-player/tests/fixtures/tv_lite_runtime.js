'use strict';
// Runs the packaged tv-lite.js in a fake TV runtime and prints what it did.
// usage: node tv_lite_runtime.js <tv-lite.js> <authenticated 0|1> [bridge|nobridge] [location hash] [stored|none] [scenario]
//   scenario: pair | pad | padstd | resume-ok | resume-no | fail:<CODE>:<STATUS>   (argv[8] = location.search)
// The /cinema/intro request is answered with an intro config; localStorage is seeded with a stale intro cache
// (links of a previous bridge run) so a read of it would be visible in `introReads`.
var fs = require('fs');
var vm = require('vm');
var src = fs.readFileSync(process.argv[2], 'utf8');
var authenticated = process.argv[3] === '1';
var bridgeMode = process.argv[4] !== 'nobridge';
var hashArg = process.argv[5] || '';
var preseed = process.argv[6] === 'stored';
var scenario = process.argv[7] || '';
var searchArg = process.argv[8] || '';
var INTRO_KEY = 'kinosota.tv.cinema-intro.v2';
var TOKEN_KEY = 'kinosota_tv_token';
var DEVICE_KEY = 'kinosota_tv_device_id';
var TV_TOKEN = 'eyJ0dl90b2tlbiI6dHJ1ZX0.' + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
var sent = [];
var pending = [];
var queue = [];
var getKeys = [];
var setKeys = [];
var appended = [];
var removed = [];
var hashCleared = false;
var docListeners = [];

function El() {
  var node = {
    style: {}, className: '', children: [], childNodes: [], innerHTML: '', textContent: '', id: '', value: '', src: '', href: '', parentNode: null,
    offsetWidth: 100, offsetHeight: 100, scrollTop: 0, scrollLeft: 0, nodeType: 1,
    classList: { add: function () {}, remove: function () {}, contains: function () { return false; } },
    appendChild: function (c) { appended.push(c && c.id); if (c) c.parentNode = node; return c; },
    removeChild: function (c) { removed.push(c && c.id); return c; }, insertBefore: function (c) { return c; }, replaceChild: function (c) { return c; },
    setAttribute: function () {}, getAttribute: function () { return null; }, removeAttribute: function () {}, hasAttribute: function () { return false; },
    addEventListener: function () {}, removeEventListener: function () {}, dispatchEvent: function () { return true; },
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 100, height: 100 }; },
    querySelector: function () { return null; }, querySelectorAll: function () { return []; }, getElementsByTagName: function () { return []; },
    focus: function () {}, blur: function () {}, pause: function () {}, load: function () {}, play: function () {}, cloneNode: function () { return El(); }
  };
  return node;
}

function XHR() { this.headers = {}; this.readyState = 0; this.status = 0; this.responseText = ''; }
XHR.prototype.open = function (method, url) { this.method = method; this.url = url; };
XHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
XHR.prototype.send = function (body) {
  this.body = body;
  sent.push({ method: this.method, url: this.url, auth: this.headers.Authorization || null, tvToken: this.headers['X-TV-Token'] || null, body: body || null });
  pending.push(this);
};
XHR.prototype.abort = function () {};
XHR.prototype.getResponseHeader = function () { return null; };

// Short timers (promise polyfill ticks) run on flush(); long ones (request time-outs) are dropped.
function fakeSetTimeout(fn, ms) { if (typeof fn === 'function' && (!ms || ms <= 50)) queue.push(fn); return queue.length; }
function flush() { var guard = 0; while (queue.length && guard++ < 2000) { var fn = queue.shift(); try { fn(); } catch (e) { if (process.env.LITE_DEBUG) process.stderr.write(String(e && e.stack) + "\n"); } } }

var loc = { search: searchArg, hash: hashArg, href: 'http://192.168.1.2:18470/tv/KEY/lite/' + hashArg, protocol: 'http:', host: '192.168.1.2:18470', hostname: '192.168.1.2', pathname: '/tv/KEY/lite/', replace: function () {} };
var store = {};
var stale = { at: new Date().getTime(), cfg: { enabled: true, video_url: '/tv/OLDKEY/media/stalevideo1', still_url: '/tv/OLDKEY/media/stalestill01', poster_url: '/tv/OLDKEY/media/stalestill01' } };
store[INTRO_KEY] = JSON.stringify(stale);
if (preseed) store[TOKEN_KEY] = TV_TOKEN;
var win = {
  location: loc,
  navigator: { userAgent: 'Mozilla/5.0 (SmartHub; SMART-TV; U; Linux/SmartTV; Maple2012) AppleWebKit/534.7 (KHTML, like Gecko) SmartTV Safari/534.7', appVersion: 'Maple' },
  localStorage: {
    getItem: function (k) { getKeys.push(k); return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem: function (k, v) { setKeys.push(k); store[k] = String(v); },
    removeItem: function (k) { delete store[k]; }
  },
  XMLHttpRequest: XHR, innerWidth: 1280, innerHeight: 720,
  history: { length: 1, go: function () {}, back: function () {}, replaceState: function () { hashCleared = true; loc.hash = ''; } },
  addEventListener: function () {}, removeEventListener: function () {},
  setTimeout: fakeSetTimeout, clearTimeout: function () {}, setInterval: function () { return 1; }, clearInterval: function () {},
  Image: function () { return El(); }, atob: function (s) { return Buffer.from(s, 'base64').toString('binary'); }
};
if (bridgeMode) win.KINOSOTA_TV_BRIDGE = { basePath: '/tv/KEY', apiBase: '/tv/KEY/api/v1', authenticated: authenticated };
var body = El();
var doc = {
  readyState: 'complete', body: body, documentElement: El(), head: El(), location: loc,
  createElement: function () { return El(); }, createTextNode: function () { return El(); }, createDocumentFragment: function () { return El(); },
  getElementById: function () { return El(); }, querySelector: function () { return El(); }, querySelectorAll: function () { return []; }, getElementsByTagName: function () { return []; },
  addEventListener: function (type, fn, capture) { docListeners.push({ type: type, fn: fn, capture: !!capture }); },
  removeEventListener: function (type, fn, capture) { docListeners = docListeners.filter(function (l) { return !(l.type === type && l.fn === fn && l.capture === !!capture); }); }
};
win.document = doc;
win.window = win;
var ctx = vm.createContext({
  window: win, document: doc, navigator: win.navigator, location: loc, XMLHttpRequest: XHR, localStorage: win.localStorage,
  setTimeout: fakeSetTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval,
  console: { log: function () {}, error: function () {}, warn: function () {} }, Date: Date, JSON: JSON, Math: Math, parseInt: parseInt, parseFloat: parseFloat,
  isNaN: isNaN, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent, escape: escape, unescape: unescape
});

function answer(x, status, data) {
  x.readyState = 4; x.status = status; x.responseText = typeof data === 'string' ? data : JSON.stringify(data);
  if (x.onreadystatechange) x.onreadystatechange();
}

var bootError = '';
var extra = {};
var deferred = false;  // async scenarios (native promises) emit the report themselves
try {
  vm.runInContext(src, ctx, { filename: 'tv-lite.js', timeout: 8000 });
  flush();
  if (scenario.indexOf('resume') === 0) {
    var resumeReq = null;
    for (var r0 = 0; r0 < pending.length; r0++) if (/tv-bridge\/resume$/.test(pending[r0].url)) resumeReq = pending[r0];
    extra.resumeSent = resumeReq ? JSON.parse(resumeReq.body) : null;
    if (resumeReq) answer(resumeReq, scenario === 'resume-ok' ? 200 : 404, scenario === 'resume-ok' ? { tv_token: TV_TOKEN } : { detail: { code: 'TV_NOT_CONFIRMED' } });
    flush();
  }
  var overlayAtBoot = appended.indexOf('lite-pair-overlay') !== -1;
  // Answer the intro config request (the page then stores / reuses it).
  var intro = { enabled: true, video_url: '/tv/KEY/media/freshvideo01', webm_url: null, still_url: '/tv/KEY/media/freshstill001', poster_url: '/tv/KEY/media/freshstill001' };
  for (var i = 0; i < pending.length; i++) {
    if (/cinema\/intro$/.test(pending[i].url)) answer(pending[i], 200, intro);
  }
  flush();
  extra.pairOverlay = overlayAtBoot;
  if (scenario === 'pad' || scenario === 'padstd') {
    // Only the arrows and OK: the on-screen keypad (3x4: 1-9, Стереть, 0, OK) types 4 8 2 9 1 7 and sends it.
    var std = scenario === 'padstd';
    var codes = std ? { left: 37, right: 39, up: 38, down: 40, ok: 13 } : { left: 4, right: 5, up: 29460, down: 29461, ok: 29443 };
    var padPress = function (code) { docListeners.filter(function (l) { return l.type === 'keydown' && l.capture; }).forEach(function (l) { l.fn({ keyCode: code, which: code, preventDefault: function () {}, stopPropagation: function () {} }); }); };
    var walk = function (moves) { moves.split(' ').forEach(function (m) { padPress(codes[m]); }); };
    walk('down');  // the first arrow only lights the keypad on 5
    walk('left ok');                // 4
    walk('down right ok');          // 8
    walk('up up ok');               // 2
    walk('right down down ok');     // 9
    walk('left left up up ok');     // 1
    walk('down down ok');          // 7
    walk('down right right');       // the OK key
    padPress(codes.down); padPress(codes.right); padPress(codes.right); // edges are clamped
    extra.padSentBeforeOk = pending.filter(function (p) { return /local-pair$/.test(p.url); }).length;
    padPress(codes.ok);
    var padReq = null;
    for (var q = 0; q < pending.length; q++) if (/local-pair$/.test(pending[q].url)) padReq = pending[q];
    if (padReq) {
      extra.localPair = { url: padReq.url, pin: JSON.parse(padReq.body).pin };
      answer(padReq, 200, { ok: true, tv_token: TV_TOKEN, device: { id: 'x' } });
      flush();
    }
    extra.padShown = appended.indexOf('lite-pair-pad') !== -1 && appended.indexOf('lite-pair-key-11') !== -1;
    extra.pairOverlayAfter = appended.indexOf('lite-pair-overlay') !== -1 && removed.indexOf('lite-pair-overlay') === -1;
  }
  if (scenario === 'pair') {
    // The viewer types the code from the Player window and presses OK.
    function press(code, key) { docListeners.filter(function (l) { return l.type === 'keydown' && l.capture; }).forEach(function (l) { l.fn({ keyCode: code, which: code, key: key, preventDefault: function () {}, stopPropagation: function () {} }); }); }
    press(13);  // OK with no digits: nothing is sent
    extra.sentBeforeCode = pending.filter(function (p) { return /local-pair$/.test(p.url); }).length;
    ['4', '8', '2', '9', '1', '7'].forEach(function (d) { press(48 + Number(d), d); });
    press(13);
    var req = null;
    for (var j = 0; j < pending.length; j++) if (/local-pair$/.test(pending[j].url)) req = pending[j];
    if (req) {
      var parsed = JSON.parse(req.body);
      extra.localPair = { url: req.url, method: req.method, auth: req.headers.Authorization || null, tvToken: req.headers['X-TV-Token'] || null, deviceId: parsed.device_id, deviceName: parsed.device_name, pin: parsed.pin };
      answer(req, 200, { ok: true, tv_token: TV_TOKEN, device: { id: 'x' } });
      flush();
    }
    extra.pairOverlayAfter = appended.indexOf('lite-pair-overlay') !== -1 && removed.indexOf('lite-pair-overlay') === -1;
  }
  if (scenario === 'portal') {
    // 0.4.0: home = hero → quick categories → «Новинки» → by_genre; the yellow key flags the hero in Кинотека.
    var answerAll = function () {
      var list = pending.slice(0);
      for (var p0 = 0; p0 < list.length; p0++) {
        var u = list[p0].url;
        if (list[p0].readyState === 4) continue;
        if (/collection=spotlight/.test(u)) answer(list[p0], 200, { items: [{ tmdb_id: 603, kind: 'movie', title: 'Матрица', year: 1999 }] });
        else if (/movies\/home/.test(u)) answer(list[p0], 200, { popular: [], newest: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Новый', tmdb_id: 11 }], by_genre: [
          { genre: { id: 1, slug: 'boevik', name: 'Боевик' }, movies: [{ id: '22222222-2222-4222-8222-222222222222', title: 'Боевик 1', tmdb_id: 12 }] },
          { genre: { id: 9, slug: 'action', name: 'Боевик' }, movies: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Боевик 2', type: 'series', tmdb_id: 1399 }] }] });
        else if (/torrents\/genres/.test(u)) answer(list[p0], 200, { items: [] });
        else if (/account\/library\/membership/.test(u)) answer(list[p0], 200, { saved: ['movie:22222222-2222-4222-8222-222222222222'] });
        else if (/\/movies\/[0-9a-f-]{36}/.test(u)) answer(list[p0], 200, { backdrop: null, overview: '', genres: [] });
        else if (/account\/library\//.test(u)) answer(list[p0], 200, { ok: true });
      }
      flush();
    };
    deferred = true;
    var tick = function (n, done) { if (!n) { done(); return; } setImmediate(function () { answerAll(); tick(n - 1, done); }); };
    tick(8, function () {
    extra.membership = sent.filter(function (r) { return /account\/library\/membership/.test(r.url); }).map(function (r) { return decodeURIComponent(r.url.split('keys=')[1] || ''); });
    docListeners.filter(function (l) { return l.type === 'keydown'; }).forEach(function (l) { l.fn({ keyCode: 405, which: 405, preventDefault: function () {}, stopPropagation: function () {} }); });
    flush();
    tick(6, function () {
    extra.flagRequests = sent.filter(function (r) { return /account\/library\/(catalog\/)?(movie|tv|series)\//.test(r.url); }).map(function (r) { return r.method + ' ' + r.url.replace(/^.*account\/library\//, ''); });
    extra.torrentRequests = sent.filter(function (r) { return /\/torrents\//.test(r.url); }).map(function (r) { return r.url; });
    emit();
    });
    });
  }
  if (scenario.indexOf('fail:') === 0) {
    var parts = scenario.split(':');
    var error = new Error('HTTP ' + parts[2]);
    error.status = Number(parts[2]);
    error.data = { detail: { code: parts[1], message: 'server text' } };
    extra.failText = win.KinosotaLite.failText(error);
  }
} catch (e) {
  bootError = String(e && e.message || e);
}
function emit() {
var report = {
  bootError: bootError, api: !!win.KinosotaLite, requests: sent.map(function (r) { return { method: r.method, url: r.url, auth: r.auth, tvToken: r.tvToken }; }),
  storageKeys: Object.keys(store).filter(function (k) { return k !== INTRO_KEY && k !== TOKEN_KEY && k !== DEVICE_KEY; }),
  introReads: getKeys.filter(function (k) { return k === INTRO_KEY; }).length,
  introWrites: setKeys.filter(function (k) { return k === INTRO_KEY; }).length,
  introAnswered: sent.some(function (r) { return /cinema\/intro$/.test(r.url); }),
  tvTokenStored: store[TOKEN_KEY] || '', deviceIdStored: store[DEVICE_KEY] || '', hashCleared: hashCleared
};
for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) report[key] = extra[key];
if (report.pairOverlay === undefined) report.pairOverlay = appended.indexOf('lite-pair-overlay') !== -1;
process.stdout.write(JSON.stringify(report) + '\n');
process.exit(0);
}
if (!deferred) emit();

