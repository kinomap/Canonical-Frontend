// 0.6.9: route probe + proxy_error vs Cloudflare + solver isolation status. No network: axios is a fake.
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
const modal = load('IndexerProxyModal.vue', 'probe-modal-test')
const settings = load('JackettSettings.vue', 'probe-settings-test')
const PROBE = { mode: 'proxy', proxy_id: 'p-de', exit_ip: '185.220.101.5', direct_exit_ip: '95.217.0.10', routed_via_proxy: true,
 country_code: 'DE', flag: '🇩🇪', proxy_routing: 'egress', solver_isolated: true, route: 'proxy:p-de', tracker_host: 'rutracker.org',
 tracker_http_status: 200, cf_challenge_detected: false, proxy_error_code: null, latency_ms: 812 }
function mount(probe, fail) {
 const requests = []
 const axios = {
  get: async (url) => { requests.push({ method: 'GET', url }); return { data: { proxies: [], geoip: { available: true } } } },
  post: async (url, body, cfg) => {
   requests.push({ method: 'POST', url, body, timeout: cfg?.timeout })
   if (fail) throw { response: { status: 409, data: { code: fail } } }
   return { data: { probe } }
  },
  put: async () => ({ data: {} }), delete: async () => ({ data: {} }),
 }
 const sandbox = { exports: {}, localStorage: { getItem: () => 'synthetic-admin' }, navigator: { clipboard: { writeText: async () => {} } },
  require: n => n === 'vue' ? { ...vue, onMounted: () => {} } : { default: axios, __esModule: true } }
 vm.runInNewContext(modal.code, sandbox)
 const state = sandbox.exports.default.setup({ instance: 'shared', indexer: { id: 'rutracker', name: 'RuTracker', configured: true, proxy: { mode: 'proxy', id: 'p-de' } }, routing: 'egress' },
  { expose: () => {}, emit: () => {} })
 return { state, requests }
}

test('probe button posts to the per-indexer probe endpoint and renders a confirmed route', async () => {
 const tpl = modal.descriptor.template.content
 assert.deepEqual(compileTemplate({ source: tpl, filename: 'IndexerProxyModal.vue', id: 'm' }).errors, [])
 assert.match(tpl, /Проверить маршрут/)
 assert.match(tpl, /data-probe/)
 const { state, requests } = mount(PROBE)
 await state.runProbe()
 assert.equal(requests.at(-1).url, '/api/v1/admin/torrent-search/instances/shared/indexers/rutracker/proxy/probe')
 assert.equal(requests.at(-1).timeout, 60000)
 assert.equal(state.probeOk.value, true)
 assert.match(state.probeVerdict.value, /через прокси/)
})

test('a proxy failure is reported as a proxy error, never as Cloudflare', async () => {
 const { state } = mount({ ...PROBE, exit_ip: null, routed_via_proxy: false, proxy_error_code: 'proxy_connect_failed' })
 await state.runProbe()
 assert.equal(state.probeOk.value, false)
 assert.doesNotMatch(state.probeVerdict.value, /Cloudflare/)
 const busy = mount(null, 'probe_in_progress')
 await busy.state.runProbe()
 assert.match(busy.state.error.value, /уже идёт/)
 assert.match(modal.source, /proxy_error: 'Ошибка соединения с прокси/)
 assert.match(settings.source, /proxy_error: 'Ошибка соединения с прокси/)
})

test('settings show the solver isolation state and the modal hints at sticky residential proxies', () => {
 const tpl = settings.descriptor.template.content
 assert.deepEqual(compileTemplate({ source: tpl, filename: 'JackettSettings.vue', id: 'j' }).errors, [])
 assert.match(tpl, /data-proxy-routing="egress"/)
 assert.match(tpl, /data-proxy-routing="egress_legacy"/)
 assert.match(modal.descriptor.template.content, /sticky residential/)
 assert.doesNotMatch(modal.source, /v-html|console\.(log|error)|localStorage\.setItem/)
})
