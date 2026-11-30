'use strict';
// Runs the packaged tv-lite.js in a fake TV runtime with a bridge config and prints what it requested.
// usage: node tv_lite_runtime.js <path to tv-lite.js> <authenticated: 0|1> [nobridge]
// The /cinema/intro request is answered with an intro config; localStorage is seeded with a stale intro cache
// (links of a previous bridge run) so a read of it would be visible in `getKeys`.
var fs = require('fs');
var vm = require('vm');
var src = fs.readFileSync(process.argv[2], 'utf8');
var authenticated = process.argv[3] === '1';
var bridgeMode = process.argv[4] !== 'nobridge';
var INTRO_KEY = 'kinosota.tv.cinema-intro.v2';
var sent = [];
var pending = [];
var queue = [];
var getKeys = [];
var setKeys = [];

function El() {
  return {
    style: {}, className: '', children: [], childNodes: [], innerHTML: '', textContent: '', id: '', value: '', src: '', href: '',
    offsetWidth: 100, offsetHeight: 100, scrollTop: 0, scrollLeft: 0, nodeType: 1,
    classList: { add: function () {}, remove: function () {}, contains: function () { return false; } },
    appendChild: function (c) { return c; }, removeChild: function (c) { return c; }, insertBefore: function (c) { return c; }, replaceChild: function (c) { return c; },
    setAttribute: function () {}, getAttribute: function () { return null; }, removeAttribute: function () {}, hasAttribute: function () { return false; },
    addEventListener: function () {}, removeEventListener: function () {}, dispatchEvent: function () { return true; },
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 100, height: 100 }; },
    querySelector: function () { return null; }, querySelectorAll: function () { return []; }, getElementsByTagName: function () { return []; },
    focus: function () {}, blur: function () {}, pause: function () {}, load: function () {}, play: function () {}, cloneNode: function () { return El(); }
  };
}

function XHR() { this.headers = {}; this.readyState = 0; this.status = 0; this.responseText = ''; }
XHR.prototype.open = function (method, url) { this.method = method; this.url = url; };
XHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
XHR.prototype.send = function () { sent.push({ method: this.method, url: this.url, auth: this.headers.Authorization || null }); pending.push(this); };
XHR.prototype.abort = function () {};
XHR.prototype.getResponseHeader = function () { return null; };

// Short timers (promise polyfill ticks) run on flush(); long ones (request time-outs) are dropped.
function fakeSetTimeout(fn, ms) { if (typeof fn === 'function' && (!ms || ms <= 50)) queue.push(fn); return queue.length; }
function flush() { var guard = 0; while (queue.length && guard++ < 2000) { var fn = queue.shift(); try { fn(); } catch (e) {} } }

var loc = { search: '', href: 'http://192.168.1.2:18470/tv/KEY/lite/', protocol: 'http:', host: '192.168.1.2:18470', hostname: '192.168.1.2', pathname: '/tv/KEY/lite/', replace: function () {} };
var store = {};
var stale = { at: new Date().getTime(), cfg: { enabled: true, video_url: '/tv/OLDKEY/media/stalevideo1', still_url: '/tv/OLDKEY/media/stalestill01', poster_url: '/tv/OLDKEY/media/stalestill01' } };
store[INTRO_KEY] = JSON.stringify(stale);
var win = {
  location: loc,
  navigator: { userAgent: 'Mozilla/5.0 (SmartHub; SMART-TV; U; Linux/SmartTV; Maple2012) AppleWebKit/534.7 (KHTML, like Gecko) SmartTV Safari/534.7', appVersion: 'Maple' },
  localStorage: {
    getItem: function (k) { getKeys.push(k); return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem: function (k, v) { setKeys.push(k); store[k] = String(v); },
    removeItem: function (k) { delete store[k]; }
  },
  XMLHttpRequest: XHR, innerWidth: 1280, innerHeight: 720, history: { length: 1, go: function () {}, back: function () {} },
  addEventListener: function () {}, removeEventListener: function () {},
  setTimeout: fakeSetTimeout, clearTimeout: function () {}, setInterval: function () { return 1; }, clearInterval: function () {},
  Image: function () { return El(); }, atob: function (s) { return Buffer.from(s, 'base64').toString('binary'); }
};
if (bridgeMode) win.KINOSOTA_TV_BRIDGE = { basePath: '/tv/KEY', apiBase: '/tv/KEY/api/v1', authenticated: authenticated };
var doc = {
  readyState: 'complete', body: El(), documentElement: El(), head: El(), location: loc,
  createElement: function () { return El(); }, createTextNode: function () { return El(); }, createDocumentFragment: function () { return El(); },
  getElementById: function () { return El(); }, querySelector: function () { return El(); }, querySelectorAll: function () { return []; }, getElementsByTagName: function () { return []; },
  addEventListener: function () {}, removeEventListener: function () {}
};
win.document = doc;
win.window = win;
var ctx = vm.createContext({
  window: win, document: doc, navigator: win.navigator, location: loc, XMLHttpRequest: XHR, localStorage: win.localStorage,
  setTimeout: fakeSetTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval,
  console: { log: function () {}, error: function () {}, warn: function () {} }, Date: Date, JSON: JSON, Math: Math, parseInt: parseInt, parseFloat: parseFloat,
  isNaN: isNaN, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent, escape: escape, unescape: unescape
});
var bootError = '';
try {
  vm.runInContext(src, ctx, { filename: 'tv-lite.js', timeout: 8000 });
  flush();
  // Answer the intro config request (the page then stores / reuses it).
  var intro = { enabled: true, video_url: '/tv/KEY/media/freshvideo01', webm_url: null, still_url: '/tv/KEY/media/freshstill001', poster_url: '/tv/KEY/media/freshstill001' };
  for (var i = 0; i < pending.length; i++) {
    var x = pending[i];
    if (/cinema\/intro$/.test(x.url)) {
      x.readyState = 4; x.status = 200; x.responseText = JSON.stringify(intro);
      if (x.onreadystatechange) x.onreadystatechange();
    }
  }
  flush();
} catch (e) {
  bootError = String(e && e.message || e);
}
process.stdout.write(JSON.stringify({
  bootError: bootError, api: !!win.KinosotaLite, requests: sent,
  storageKeys: Object.keys(store).filter(function (k) { return k !== INTRO_KEY; }),
  introReads: getKeys.filter(function (k) { return k === INTRO_KEY; }).length,
  introWrites: setKeys.filter(function (k) { return k === INTRO_KEY; }).length,
  introAnswered: sent.some(function (r) { return /cinema\/intro$/.test(r.url); })
}) + '\n');
process.exit(0);
