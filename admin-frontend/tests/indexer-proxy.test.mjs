// 0.6.8: per-indexer proxy UI (Dolphin Anty style). No network: axios and clipboard are fakes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'
import ts from 'typescript'
const require = createRequire(import.meta.url), vue = require('vue')
const load = (file, id) => {
 const source = readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
 const { descriptor } = parse(source)
 const script = compileScript(descriptor, { id })
 return { source, descriptor, code: ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText }
}
const modal = load('IndexerProxyModal.vue', 'proxy-modal-test')
const settings = load('JackettSettings.vue', 'proxy-settings-test')
const DE = { id: 'p-de', name: 'DE one', protocol: 'http', host: 'proxy.example', port: 3128, masked: 'http://alice:***@proxy.example:3128', has_auth: true,
 status: 'ok', exit_ip: '185.220.101.5', country_code: 'DE', country_name: 'Germany', region: 'Hesse', city: 'Frankfurt am Main', timezone: 'Europe/Berlin',
 flag: '🇩🇪', latency_ms: 420, error_code: null, checked_at: '2026-12-29T20:00:00Z', created_at: '2026-12-29T19:00:00Z', bound_indexers: 1 }
const NL = { ...DE, id: 'p-nl', name: null, protocol: 'socks5', masked: 'socks5://bob:***@socks.example:1080', exit_ip: '91.198.174.192', country_code: 'NL',
 country_name: 'Netherlands', city: 'Amsterdam', flag: '🇳🇱', bound_indexers: 0 }
function fakeAxios(response = {}) {
 const requests = []
 const fail = (code, status = 409) => { throw { response: { status, data: { code } } } }
 const axios = {
  get: async (url) => { requests.push({ method: 'GET', url }); return { data: { proxies: structuredClone(response.pool || [DE, NL]), geoip: { available: true } } } },
  post: async (url, body) => {
   requests.push({ method: 'POST', url, body: structuredClone(body) })
   if (response.postError) fail(response.postError, 400)
   if (url.endsWith('/proxies/check')) return { data: { check: { ok: true, status: 'ok', exit_ip: '185.220.101.5', country_code: 'DE', country_name: 'Germany', region: 'Hesse', city: 'Frankfurt am Main', flag: '🇩🇪', latency_ms: 300, error_code: null } } }
   if (url.endsWith('/reveal')) return { data: { url: 'http://alice:http-secret-1@proxy.example:3128' } }
   if (url.endsWith('/check')) return { data: { proxy: { ...DE, status: 'error', error_code: 'proxy_auth_failed' }, check: { ok: false, error_code: 'proxy_auth_failed' } } }
   if (url.endsWith('/proxies')) return { data: { proxy: { ...DE, id: 'p-new', name: body.name }, check: null } }
   return { data: {} }
  },
  put: async (url, body) => {
   requests.push({ method: 'PUT', url, body: structuredClone(body) })
   if (response.putError && !body.replace_instance_proxy) fail(response.putError)
   return { data: { proxy: body.proxy_id ? { mode: 'proxy', ...DE, id: body.proxy_id } : { mode: 'direct' }, changed: true } }
  },
  delete: async (url) => { requests.push({ method: 'DELETE', url }); return { data: { deleted: true, unbound_indexers: 1 } } },
 }
 return { axios, requests }
}
function mountModal(props, response) {
 const { axios, requests } = fakeAxios(response), hooks = {}, emitted = [], clipboard = []
 const sandbox = { exports: {}, localStorage: { getItem: () => 'synthetic-admin' },
  navigator: { clipboard: { writeText: async (text) => { clipboard.push(text) } } },
  require: n => n === 'vue' ? { ...vue, onMounted: cb => { hooks.mount = cb } } : { default: axios, __esModule: true } }
 vm.runInNewContext(modal.code, sandbox)
 const state = sandbox.exports.default.setup(props, { expose: () => {}, emit: (...a) => emitted.push(a) })
 return { state, requests, hooks, emitted, clipboard }
}
const plain = (x) => JSON.parse(JSON.stringify(x))
const lastPut = (requests) => requests.filter(r => r.method === 'PUT').at(-1)
const rutracker = { id: 'rutracker', name: 'RuTracker', configured: true, proxy: { mode: 'direct' } }

test('modal has exactly the three Dolphin-style tabs, no Buy proxies, no raw HTML or secrets in storage', () => {
 assert.deepEqual(compileTemplate({ source: modal.descriptor.template.content, filename: 'IndexerProxyModal.vue', id: 'm' }).errors, [])
 const tabs = [...modal.descriptor.template.content.matchAll(/role="tab"[^>]*>([^<]+)</g)].map(m => m[1].trim())
 assert.deepEqual(tabs, ['Без прокси', 'Новый прокси', 'Сохранённые'])
 assert.doesNotMatch(modal.source, /Buy proxies|Купить|v-html|iframe|localStorage\.setItem|sessionStorage|console\.(log|error)/i)
 assert.match(modal.source, /COPY PROXY/)
 assert.match(modal.descriptor.template.content, /placeholder="host:port:login:password или socks5:\/\/login:password@host:port"/)
})

test('every indexer row (connected and available) shows Proxy status, IP, flag, city, ⇄ and ✏️', () => {
 const tpl = settings.descriptor.template.content
 assert.deepEqual(compileTemplate({ source: tpl, filename: 'JackettSettings.vue', id: 'j' }).errors, [])
 const block = tpl.slice(tpl.indexOf('class="jackett-proxy"'), tpl.indexOf('<div class="jackett-actions">', tpl.indexOf('class="jackett-proxy"')))
 for (const part of ['jackett-proxy-dot', 'jackett-proxy-flag', 'jackett-proxy-ip', 'jackett-proxy-city', '⇄', '✏️', 'DIRECT · без прокси', 'recheckProxy(row)', 'proxyTarget = row'])
  assert.ok(block.includes(part), part)
 // The block lives in the shared row template used by both «Подключённые» and «Все доступные».
 assert.equal((tpl.match(/class="jackett-proxy"/g) || []).length, 1)
 assert.match(tpl, /<IndexerProxyModal v-if="proxyTarget"/)
 assert.match(settings.source, /import IndexerProxyModal from '\.\/IndexerProxyModal\.vue'/)
})

test('saved tab: pool with flag/IP/city, COPY PROXY uses audited reveal straight into the clipboard', async () => {
 const { state, requests, hooks, clipboard } = mountModal({ instance: 'primary', indexer: { ...rutracker, proxy: { mode: 'proxy', ...DE } } })
 await hooks.mount()
 assert.equal(state.tab.value, 'saved'); assert.equal(state.chosen.value, 'p-de'); assert.equal(state.pool.value.length, 2)
 assert.equal(requests[0].url, '/api/v1/admin/torrent-search/proxies')
 await state.copy(state.pool.value[0])
 assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/v1/admin/torrent-search/proxies/p-de/reveal', body: {} })
 assert.deepEqual(clipboard, ['http://alice:http-secret-1@proxy.example:3128'])
 assert.equal(state.notice.value, 'Прокси скопирован в буфер обмена.')
 // The plain string is never kept in component state.
 assert.doesNotMatch(JSON.stringify(state.pool.value), /http-secret-1/)
})

test('new tab: check, then save-and-apply binds the indexer; direct tab unbinds', async () => {
 const { state, requests, hooks, emitted } = mountModal({ instance: 'primary', indexer: rutracker })
 await hooks.mount()
 assert.equal(state.tab.value, 'new')
 state.line.value = 'proxy.example:3128:alice:http-secret-1'; state.protocol.value = 'socks5'; state.name.value = 'DE one'
 await state.checkNew()
 assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/v1/admin/torrent-search/proxies/check', body: { line: 'proxy.example:3128:alice:http-secret-1', protocol: 'socks5' } })
 assert.equal(state.tested.value.city, 'Frankfurt am Main')
 await state.saveNew()
 const [create, bind] = requests.slice(-2)
 assert.deepEqual(create, { method: 'POST', url: '/api/v1/admin/torrent-search/proxies', body: { line: 'proxy.example:3128:alice:http-secret-1', protocol: 'socks5', name: 'DE one' } })
 assert.deepEqual(bind, { method: 'PUT', url: '/api/v1/admin/torrent-search/instances/primary/indexers/rutracker/proxy', body: { proxy_id: 'p-new' } })
 assert.equal(state.line.value, ''); assert.equal(emitted.at(-1)[0], 'saved'); assert.equal(emitted.at(-1)[1].mode, 'proxy')
 const direct = mountModal({ instance: 'primary', indexer: { ...rutracker, proxy: { mode: 'proxy', ...DE } } })
 direct.state.select('direct'); await direct.state.applyDirect()
 assert.deepEqual(plain(lastPut(direct.requests).body), { proxy_id: null }); assert.deepEqual(plain(direct.emitted.at(-1)), ['saved', { mode: 'direct' }])
})

test('instance proxy conflict needs the explicit replace action; errors are mapped, not raw', async () => {
 const { state, requests, hooks } = mountModal({ instance: 'primary', indexer: rutracker }, { putError: 'instance_has_own_proxy' })
 await hooks.mount(); state.select('saved'); state.chosen.value = 'p-nl'
 await state.applySaved()
 assert.equal(state.needsReplace.value, true); assert.match(state.error.value, /собственный прокси/)
 await state.replaceAndApply()
 assert.deepEqual(plain(lastPut(requests).body), { proxy_id: 'p-nl', replace_instance_proxy: true }); assert.equal(state.error.value, '')
 const bad = mountModal({ instance: 'primary', indexer: rutracker }, { postError: 'proxy_not_public' })
 bad.state.line.value = '127.0.0.1:8080'; await bad.state.checkNew()
 assert.match(bad.state.error.value, /публичным/)
})

test('re-check (⇄) refreshes status; delete asks for confirmation and reports DIRECT fallback', async () => {
 const { state, requests, hooks, emitted } = mountModal({ instance: 'primary', indexer: { ...rutracker, proxy: { mode: 'proxy', ...DE } } })
 await hooks.mount()
 await state.recheck(state.pool.value[0])
 assert.equal(requests.at(-1).url, '/api/v1/admin/torrent-search/proxies/p-de/check')
 assert.equal(state.pool.value[0].status, 'error'); assert.match(state.error.value, /логин или пароль/)
 assert.match(modal.descriptor.template.content, /confirmDelete\?\.id === p\.id/)
 await state.remove(state.pool.value[0])
 assert.deepEqual(requests.at(-1), { method: 'DELETE', url: '/api/v1/admin/torrent-search/proxies/p-de' })
 assert.match(state.notice.value, /DIRECT индексаторов: 1/); assert.deepEqual(plain(emitted.at(-1)), ['saved', { mode: 'direct' }])
})

test('0.6.8 layout: one-line proxy capsule (long city ellipsized, ✏️/row actions never wrap) and a compact modal close button', () => {
 const css = settings.source.slice(settings.source.indexOf('<style'))
 assert.match(css, /\.jackett-proxy\{[^}]*flex-wrap:nowrap/)
 assert.doesNotMatch(css, /\.jackett-proxy\{[^}]*flex-wrap:wrap/)
 assert.match(css, /\.jackett-proxy \.jackett-proxy-city\{[^}]*max-width:\d+px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap/)
 assert.match(css, /\.jackett-proxy \.jackett-icon,#app \.jackett-proxy \.jackett-icon\{flex-shrink:0;white-space:nowrap\}/)
 assert.match(css, /\.jackett-row-main>\.jackett-actions\{flex:0 0 auto;flex-wrap:nowrap\}\.jackett-row-main>\.jackett-actions button,#app \.jackett-row-main>\.jackett-actions button\{flex-shrink:0;white-space:nowrap\}/)
 // Phones keep the stacked layout and may wrap the row buttons.
 assert.match(css, /@media\(max-width:640px\)\{[^@]*\.jackett-row-main>\.jackett-actions\{flex-wrap:wrap\}/)
 const mcss = modal.source.slice(modal.source.indexOf('<style'))
 // `#app button` (admin-theme.css) has min-width:44px/min-height:40px: the #app selector must win.
 assert.match(mcss, /\.ipx-x,#app \.ipx-x\{align-self:flex-start;[^}]*width:38px;height:38px;min-width:36px;min-height:36px;padding:0/)
})
