import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'
import ts from 'typescript'
const require = createRequire(import.meta.url), vue = require('vue')
const source = readFileSync(new URL('../src/components/JackettSettings.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source)
const script = compileScript(descriptor, { id: 'jackett-test' })
const compiled = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const row = { id: 'tracker', name: 'Tracker', configured: true, type: 'private', language: 'ru-RU' }
const form = { revision: 'revision', unsupported: [], fields: [
 { id: 'password', label: 'Password', type: 'inputstring', secret: true, saved: true, value: '' },
 { id: 'username', label: 'Username', type: 'inputstring', secret: false, saved: true, value: 'saved-user' },
 { id: 'cookie', label: 'Cookie', type: 'inputstring', secret: true, saved: true, value: '' },
 { id: 'apikey', label: 'API key', type: 'inputstring', secret: true, saved: false, value: '' },
 { id: 'searchbyuploader', label: 'Search by uploader', type: 'inputstring', secret: false, saved: false, value: '' },
 { id: 'captchaimage', label: 'CAPTCHA', type: 'displayimage', value: 'data:image/png;base64,AAAA' },
 { id: 'captchatext', label: 'Captcha text', type: 'inputstring', secret: false, saved: false, value: '' },
 { id: 'proxyurl', label: 'Proxy', type: 'inputstring', secret: false, saved: false, value: '' },
 { id: 'flag', type: 'inputbool', value: true },
 { id: 'sitelink', type: 'inputstring', value: 'https://tracker.example/' }] }
function setup(opts = {}) {
 const requests = [], hooks = {}, response = { error: null, wait: null, asyncJobs: !!opts.asyncJobs, configJobResult: null, saveJobResult: null }
 let seq = 0
 const jobResults = {}
 const axios = {
  get: async (url) => {
   requests.push({ method: 'GET', url })
   if (url.includes('/indexers/jobs/')) {
    const id = url.split('/').pop()
    const item = jobResults[id]
    if (typeof item === 'function') return { data: item() }
    return { data: structuredClone(item) }
   }
   if (url.endsWith('/config')) return { data: structuredClone(response.form || form) }
   if (url.endsWith('/indexers')) return { data: { indexers: structuredClone(response.indexers || [row]), observed_at: '2026-11-01T00:00:00Z' } }
   return { data: { instances: [{ id: 'primary', name: 'Shared' }] } }
  },
  post: async (url, body, config) => {
   if (!response.asyncJobs && (url.endsWith('/config-jobs') || url.endsWith('/save-jobs'))) throw { response: { status: 404, data: {} } }
   requests.push({ method: 'POST', url, body: structuredClone(body), signal: config?.signal })
   if (response.wait) await response.wait
   if (url.endsWith('/config-jobs')) {
    const id = `cfg-${++seq}`
    jobResults[id] = response.configJobResult || { status: 'ok', result: { step: 'succeeded', elapsed_ms: 1200, ...structuredClone(response.form || form) } }
    return { data: { status: 'pending', job_id: id, step: 'requesting_jackett', elapsed_ms: 1, queued: true } }
   }
   if (url.endsWith('/save-jobs')) {
    const id = `save-${++seq}`
    jobResults[id] = response.saveJobResult || { status: 'ok', result: { step: 'succeeded', elapsed_ms: 1500, result_status: 200, ...structuredClone(response.save || { ok: true, action: 'save' }) } }
    return { data: { status: 'pending', job_id: id, step: 'saving_jackett', elapsed_ms: 1, queued: true } }
   }
   if (response.error) throw response.error
   if (url.endsWith('/check')) return { data: { check: structuredClone(response.check || null), throttled: false } }
   return { data: structuredClone(response.save || { ok: true }) }
  },
  delete: async (url, config) => { requests.push({ method: 'DELETE', url, body: config.data }); return { data: { ok: true } } },
 }
 const fastTimeout = opts.fastPoll ? (cb) => globalThis.setTimeout(cb, 0) : globalThis.setTimeout
 const sandbox = {
  exports: {},
  require: n => n === 'vue' ? { ...vue, onMounted: cb => { hooks.mount = cb }, onBeforeUnmount: cb => { hooks.unmount = cb } } : { default: axios, __esModule: true },
  localStorage: { getItem: () => 'synthetic-admin' },
  document: { querySelector: () => ({ focus() {}, scrollIntoView() {} }) },
  setTimeout: fastTimeout,
  setInterval: opts.fastPoll ? () => 0 : globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  AbortController: globalThis.AbortController,
  fetch: async (url, init) => { requests.push({ method: init?.method || 'GET', url, keepalive: !!init?.keepalive }); return { ok: true } },
 }
 vm.runInNewContext(compiled, sandbox)
 const state = sandbox.exports.default.setup({}, { expose: () => {} })
 state.selected.value = 'primary'
 return { state, requests, hooks, response, jobResults }
}
test('settings compiles without HTML injection, raw errors or direct Jackett UI', () => {
 assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: 'JackettSettings.vue', id: 'j' }).errors, [])
 assert.doesNotMatch(source, /v-html|iframe|response\.data\.error|console\.(log|error)|localStorage\.setItem/)
 const obs = readFileSync(new URL('../src/views/MediaInfrastructure.vue', import.meta.url), 'utf8')
 const at = obs.indexOf('<JackettSettings ref="jackettSettings" />')
 assert.ok(at >= 0 && at < obs.indexOf('<template v-if="data">'))
})
test('mount lists instances and configured indexers', async () => {
 const { state, hooks } = setup(); await hooks.mount()
 assert.equal(state.indexers.value.length, 1); assert.equal(state.connected.value, 1); assert.equal(state.loading.value, false)
})
test('omitted saved password stays omitted; boolean fields remain typed', async () => {
 const { state, requests } = setup(); await state.open(row); await state.save()
 const sent = requests.find(x => x.method === 'POST').body
 assert.equal('password' in sent.changes, false); assert.equal('sitelink' in sent.changes, false)
 // Untouched ordinary values, captcha image and locked connection fields are not sent either.
 assert.deepEqual(Object.keys(sent.changes), ['flag'])
 assert.equal(sent.changes.flag.value, true); assert.equal(state.form.value, null)
 assert.deepEqual(Object.keys(state.draft.value), [])
})
test('new password and explicit clear have distinct semantics', async () => {
 const { state, requests } = setup(); await state.open(row)
 state.draft.value.password = 'new-private'; state.cleared.value.cookie = true; await state.save()
 const changes = requests.find(x => x.method === 'POST').body.changes
 assert.equal(changes.password.mode, 'replace'); assert.equal(changes.password.value, 'new-private'); assert.deepEqual(changes.cookie, { mode: 'clear' })
})
test('failed save keeps the open form and typed fields, shows the error inside the row and never re-fetches', async () => {
 const { state, requests, response } = setup(); await state.open(row); state.draft.value.password = 'new-private'; state.draft.value.username = 'edited-user'
 response.error = { response: { status: 502, data: { code: 'invalid_jackett_response', reload_required: false, error: 'raw-upstream-secret' } } }
 await state.save()
 assert.equal(requests.filter(x => x.method === 'POST').length, 1)
 assert.ok(state.form.value && state.editing.value.id === row.id)       // no collapse
 assert.equal(state.draft.value.username, 'edited-user'); assert.equal(state.draft.value.password, 'new-private')  // valid token: plain retry
 assert.equal(state.formStale.value, false); assert.equal(state.noteRow.value, row.id)
 assert.ok(state.error.value); assert.doesNotMatch(state.error.value, /raw-upstream/); assert.equal(state.notice.value, '')
 assert.equal(Object.keys(state.busyRows.value).length, 0)
})
test('tracker_auth_failed with a consumed form: no automatic reload, secrets dropped, edits and mirror kept, manual reload keeps them', async () => {
 const { state, requests, response } = setup(); await state.open(row); state.draft.value.password = 'new-private'; state.draft.value.username = 'edited-user'
 response.error = { response: { status: 502, data: { code: 'tracker_auth_failed', reload_required: true } } }
 const fetchesAfterOpen = requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length
 await state.save()
 assert.equal(requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length, fetchesAfterOpen)   // no ~72 s auto loop
 assert.ok(state.form.value); assert.equal(state.formStale.value, true)
 assert.equal(state.draft.value.password, ''); assert.equal(state.draft.value.username, 'edited-user')
 await state.reloadForm()
 assert.equal(requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length, fetchesAfterOpen + 1)
 assert.equal(state.formStale.value, false); assert.equal(state.draft.value.username, 'edited-user'); assert.equal(state.draft.value.password, '')
})
test('captcha rejection carries the fresh form: shown at once, no second config fetch, typed fields kept, secrets not', async () => {
 const { state, requests, response } = setup(); await state.open(row); state.draft.value.username = 'edited-user'; state.draft.value.password = 'p'
 const fresh = { ...structuredClone(form), revision: 'fresh-revision' }
 response.error = { response: { status: 409, data: { code: 'captcha_required', reload_required: true, fresh_config: fresh } } }
 const before = requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length
 await state.save()
 assert.equal(requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length, before)
 assert.equal(state.form.value.revision, 'fresh-revision'); assert.equal(state.formStale.value, false)
 assert.equal(state.draft.value.username, 'edited-user'); assert.equal(state.draft.value.password, '')
 assert.equal(state.notice.value, state.messages?.captcha_required ?? state.notice.value)
})
test('double submit cannot create concurrent writes', async () => {
 const { state, requests, response } = setup(); await state.open(row)
 let resolve; response.wait = new Promise(r => { resolve = r }); const first = state.save(); await state.save()
 assert.equal(requests.filter(x => x.method === 'POST').length, 1); resolve(); await first
})
test('delete is a fixed authenticated action with explicit tracker confirmation', async () => {
 const { state, requests } = setup(); await state.action(row, 'delete')
 const sent = requests.find(x => x.method === 'DELETE'); assert.equal(sent.body.confirm, 'tracker'); assert.ok(sent.url.endsWith('/indexers/tracker'))
})
test('unmount clears credentials and rejects late form response', async () => {
 const { state, hooks } = setup(); const pending = state.open(row); hooks.unmount(); await pending
 assert.equal(state.editing.value, null); assert.deepEqual(Object.keys(state.draft.value), [])
})

test('connected count stays global and switching to connected clears stale search', async () => {
 const { state, hooks } = setup(); await hooks.mount()
 state.indexers.value = [row, { ...row, id: 'other', name: 'NoNaMe Club' }, { ...row, id: 'available', configured: false }]
 state.filter.value = 'all'; state.query.value = 'Tracker'; state.page.value = 3
 assert.equal(state.connected.value, 2); assert.equal(state.matched.value.length, 2)
 state.filter.value = 'configured'; state.changeFilter()
 assert.equal(state.query.value, ''); assert.equal(state.page.value, 1)
 assert.equal(state.matched.value.length, 2); assert.equal(state.connected.value, 2)
})
test('successful save keeps filter and search (soft link to connected); failure preserves filter', async () => {
 const { state, response } = setup(); state.filter.value = 'all'; state.query.value = 'tracker'; await state.open(row); await state.save()
 // The list under the admin's hands does not jump: filter and search stay, a soft link offers the connected view.
 assert.equal(state.filter.value, 'all'); assert.equal(state.query.value, 'tracker'); assert.equal(state.offerConnected.value, true)
 state.showConnected(); assert.equal(state.filter.value, 'configured'); assert.equal(state.query.value, ''); assert.equal(state.page.value, 1)
 state.filter.value = 'all'; state.query.value = 'tracker'; await state.open(row); response.error = {}; await state.save()
 assert.equal(state.filter.value, 'all'); assert.equal(state.query.value, 'tracker')
})
test('ordinary fields show saved values, send only real edits and may be emptied', async () => {
 const { state, requests } = setup(); await state.open(row)
 assert.equal(state.draft.value.username, 'saved-user'); assert.equal(state.draft.value.password, '')
 state.draft.value.username = ''; state.draft.value.captchatext = 'x7k2'; await state.save()
 const changes = requests.find(x => x.method === 'POST').body.changes
 assert.deepEqual(changes.username, { mode: 'replace', value: '' }); assert.deepEqual(changes.captchatext, { mode: 'replace', value: 'x7k2' })
 assert.equal('searchbyuploader' in changes, false); assert.equal('proxyurl' in changes, false)
})
test('clear control exists only for saved real secrets', async () => {
 const { state, requests } = setup(); await state.open(row)
 state.cleared.value.username = true; state.cleared.value.apikey = true; state.cleared.value.searchbyuploader = true; await state.save()
 const changes = requests.find(x => x.method === 'POST').body.changes
 assert.equal('username' in changes, false); assert.equal('apikey' in changes, false); assert.equal('searchbyuploader' in changes, false)
 assert.match(source, /v-if="field\.secret && field\.saved" class="jackett-clear"/)
 assert.match(source, /:type="field\.secret \? 'password' : 'text'"/)
 assert.match(source, /:autocomplete="field\.secret \? 'new-password' : 'off'"/)
 assert.match(source, /:readonly="locked\(field\)"/)
})
test('captcha_required asks for the new image on a fresh form, keeps typed login, never secrets', async () => {
 const { state, requests, response } = setup(); await state.open(row)
 state.draft.value.username = 'new-user'; state.draft.value.password = 'typed-secret'; state.draft.value.captchatext = 'old'
 response.error = { response: { status: 409, data: { code: 'captcha_required', reload_required: true } } }
 await state.save()
 assert.equal(requests.filter(x => x.method === 'POST').length, 1)
 assert.equal(requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length, 2)
 assert.match(state.notice.value, /^Введите символы с новой картинки/); assert.equal(state.error.value, '')
 assert.ok(state.form.value); assert.equal(state.draft.value.username, 'new-user')
 assert.equal(state.draft.value.password, ''); assert.equal(state.draft.value.captchatext, '')
 // The kept login is sent with the next attempt; nothing is retried automatically.
 response.error = null; state.draft.value.captchatext = 'new'; await state.save()
 const second = requests.filter(x => x.method === 'POST')[1].body.changes
 assert.deepEqual(second.username, { mode: 'replace', value: 'new-user' }); assert.equal('password' in second, false)
})
test('changed settings reload without replaying typed values', async () => {
 const { state, response } = setup(); await state.open(row); state.draft.value.username = 'stale'
 response.error = { response: { status: 409, data: { code: 'config_changed_reload' } } }
 await state.save()
 assert.equal(state.draft.value.username, 'saved-user'); assert.match(state.error.value, /Форма обновлена/)
})
test('Cloudflare block has an explicit operator message', async () => {
 const { state, response } = setup(); await state.open(row)
 response.error = { response: { status: 502, data: { code: 'cloudflare_challenge', error: 'Just a moment... raw' } } }
 await state.save()
 assert.equal(state.error.value, 'Сайт закрыт проверкой Cloudflare / требуется FlareSolverr или прокси.')
})

const AT = '2026-11-04T09:05:00Z'
const checks = requests => requests.filter(x => x.method === 'POST' && x.url.endsWith('/check'))
const settle = () => new Promise(resolve => setTimeout(resolve, 0))
test('indexer status is the last real search, never just "connected"', () => {
 const { state } = setup()
 const ok = n => state.status({ ...row, check: { checked_at: AT, ok: true, result_count: n, error_code: null } })
 assert.match(ok(17), /^✓ Работает \(тест OK, раздач: 17\) · проверено \d\d\.\d\d, \d\d:\d\d$/)
 for (const [n, text] of [[0, '0'], [1, '1'], [99, '99'], [100, '100+'], [250, '100+']]) assert.ok(ok(n).startsWith(`✓ Работает (тест OK, раздач: ${text}) · `), ok(n))
 const bad = (code, use) => state.status({ ...row, search_use: use, check: { checked_at: AT, ok: false, result_count: null, error_code: code } })
 assert.match(bad('cloudflare_403'), /^✕ Ошибка: Cloudflare 403 — сайт закрыт проверкой Cloudflare · проверено \d\d\.\d\d, \d\d:\d\d$/)
 assert.match(bad('auth_failed'), /^✕ Ошибка: Ошибка авторизации на трекере · /)
 assert.match(bad('captcha_required'), /^✕ Ошибка: Ошибка авторизации: трекер требует ввести капчу · /)
 assert.match(bad('timeout'), /^✕ Ошибка: Timeout /); assert.match(bad('surprise'), /^✕ Ошибка: Ошибка проверки · /)
 // A recent failure keeps the tracker out of viewer searches; the list says so.
 assert.match(bad('auth_failed', 'skipped'), / · исключён из поиска раздач до успешной проверки \(не дольше 24 ч\)$/)
 assert.doesNotMatch(bad('auth_failed', 'used'), /исключён/); assert.doesNotMatch(source, /Подключён \(/)
 assert.equal(state.status({ ...row, check: null }), 'Ещё не проверялся'); assert.equal(state.status({ ...row, configured: false }), 'Не подключён')
 assert.equal(state.statusKind({ ...row, check: { ok: false } }), 'bad'); assert.equal(state.statusKind({ ...row, check: null }), 'unknown')
 assert.doesNotMatch(source, /\/test`|'Подключён' :/); assert.ok(source.includes(`@click="check(row, 'manual')"`))
})
test('«Проверить» runs one real check per click and shows its result', async () => {
 const { state, requests, response } = setup(); state.indexers.value = [{ ...row }]
 response.check = { checked_at: AT, ok: true, result_count: 42, error_code: null, duration_ms: 900, source: 'manual' }
 let resolve; response.wait = new Promise(r => { resolve = r })
 const first = state.check(state.indexers.value[0], 'manual'); await state.check(state.indexers.value[0], 'manual')
 assert.equal(checks(requests).length, 1); assert.match(state.status(state.indexers.value[0]), / · проверяется…$/)
 resolve(); await first
 const [sent] = checks(requests)
 assert.ok(sent.url.endsWith('/instances/primary/indexers/tracker/check')); assert.deepEqual(sent.body, { source: 'manual' })
 assert.match(state.status(state.indexers.value[0]), /^✓ Работает \(тест OK, раздач: 42\) · проверено /)
})
test('opening the list re-checks only stale trackers, one at a time', async () => {
 const { requests, response, hooks } = setup()
 response.indexers = [
  { ...row, id: 'fresh', check: { checked_at: new Date().toISOString(), ok: true, result_count: 5, error_code: null } },
  { ...row, id: 'old', check: { checked_at: new Date(Date.now() - 31 * 60 * 1000).toISOString(), ok: false, result_count: null, error_code: 'timeout' } },
  { ...row, id: 'never', check: null }, { ...row, id: 'off', configured: false, check: null }]
 let resolve; response.wait = new Promise(r => { resolve = r })
 await hooks.mount()
 assert.deepEqual(checks(requests).map(x => [x.url.split('/').at(-2), x.body.source]), [['old', 'auto']])
 resolve(); await settle()
 assert.deepEqual(checks(requests).map(x => x.url.split('/').at(-2)), ['old', 'never'])
})
test('background check failures stay quiet; manual ones explain', async () => {
 const { state, response } = setup(); state.indexers.value = [{ ...row }]
 response.error = { response: { status: 409, data: { code: 'check_in_progress' } } }
 await state.check(state.indexers.value[0], 'auto'); assert.equal(state.notice.value, ''); assert.equal(state.error.value, '')
 await state.check(state.indexers.value[0], 'manual'); assert.match(state.notice.value, /проверка уже выполняется/)
 response.error = { response: { status: 503, data: { code: 'jackett_auth_failed', error: 'raw-upstream' } } }
 await state.check(state.indexers.value[0], 'manual'); assert.match(state.error.value, /^Backend не смог авторизоваться/)
 assert.equal(state.status(state.indexers.value[0]), 'Ещё не проверялся')
})
test('«Проверить все» checks every connected tracker sequentially', async () => {
 const { state, requests } = setup(); state.indexers.value = [{ ...row, id: 'a' }, { ...row, id: 'b' }, { ...row, id: 'c', configured: false }]
 await state.checkAll()
 assert.deepEqual(checks(requests).map(x => [x.url.split('/').at(-2), x.body.source]), [['a', 'manual'], ['b', 'manual']])
 assert.equal(state.checkingAll.value, false)
})
const now = () => new Date().toISOString()
test('save is confirmed by the real check returned with it', async () => {
 const { state, requests, response } = setup(); await state.open(row)
 const verified = { checked_at: now(), ok: true, result_count: 57, error_code: null, duration_ms: 1200, source: 'manual' }
 response.save = { ok: true, action: 'save', playback_ready: false, check: verified }
 response.indexers = [{ ...row, check: verified, search_use: 'used' }]
 await state.save(); await settle()
 // The check came with the save: no second tracker search.
 assert.equal(checks(requests).length, 0); assert.equal(state.error.value, '')
 assert.equal(state.notice.value, 'Tracker: настройки сохранены и подтверждены проверочным поиском — ✓ Работает (тест OK, раздач: 57). Индексатор автоматически используется поиском раздач.')
 assert.match(state.status(state.indexers.value[0]), /^✓ Работает \(тест OK, раздач: 57\) · проверено /)
})
test('a save Jackett accepted but the tracker search failed is an error, not «Подключён»', async () => {
 const { state, response } = setup(); await state.open(row)
 const failed = { checked_at: now(), ok: false, result_count: null, error_code: 'auth_failed', duration_ms: 800, source: 'manual' }
 response.save = { ok: true, action: 'save', playback_ready: false, check: failed }
 response.indexers = [{ ...row, check: failed, search_use: 'skipped' }]
 await state.save()
 assert.equal(state.notice.value, '')
 assert.equal(state.error.value, 'Tracker: Jackett сохранил настройки, но проверочный поиск не прошёл — ✕ Ошибка: Ошибка авторизации на трекере. Поиск раздач не использует индексатор, пока проверка не пройдёт (не дольше 24 ч).')
 assert.match(state.status(state.indexers.value[0]), /^✕ Ошибка: Ошибка авторизации на трекере · проверено .* · исключён из поиска раздач/)
})
test('check_pending: the page runs the one real check itself and reports it', async () => {
 const { state, requests, response } = setup(); await state.open(row)
 response.save = { ok: true, action: 'save', playback_ready: false, check: null, check_pending: true }
 response.check = { checked_at: now(), ok: true, result_count: 250, error_code: null, duration_ms: 3000, source: 'manual' }
 await state.save(); await settle()
 assert.equal(checks(requests).length, 1)
 assert.match(state.notice.value, /^Tracker: настройки сохранены и подтверждены проверочным поиском — ✓ Работает \(тест OK, раздач: 100\+\)/)
 assert.match(state.status(state.indexers.value[0]), /^✓ Работает \(тест OK, раздач: 100\+\) · /)
 // A check that cannot finish is said plainly; the tracker is not called working.
 const second = setup(); await second.state.open(row)
 second.response.save = { ok: true, action: 'save', playback_ready: false, check: null, check_pending: true }
 await second.state.save(); await settle()
 assert.match(second.state.notice.value, /проверочный поиск не завершился/); assert.equal(second.state.status(second.state.indexers.value[0]), 'Ещё не проверялся')
})
test('rejected save puts the tracker reason into the list and the message', async () => {
 const { state, hooks, response } = setup()
 response.indexers = [{ ...row, check: { checked_at: now(), ok: true, result_count: 9, error_code: null }, search_use: 'used' }]
 await hooks.mount(); await state.open(state.indexers.value[0])
 const failed = { checked_at: now(), ok: false, result_count: null, error_code: 'auth_failed', duration_ms: 700, source: 'manual' }
 response.error = { response: { status: 502, data: { code: 'tracker_auth_failed', reload_required: true, check: failed } } }
 await state.save()
 assert.equal(state.error.value, 'Трекер отклонил вход: проверьте логин и пароль. Подключение не считается успешным. Статус: ✕ Ошибка: Ошибка авторизации на трекере.')
 assert.match(state.status(state.indexers.value[0]), /^✕ Ошибка: Ошибка авторизации на трекере · проверено .* · исключён из поиска раздач/)
 assert.ok(state.form.value)
 // Captcha: a fresh image in the form, the list says why the tracker is not working.
 await state.close(); await state.open(state.indexers.value[0])
 response.error = { response: { status: 409, data: { code: 'captcha_required', reload_required: true, check: { ...failed, error_code: 'captcha_required' } } } }
 await state.save()
 assert.match(state.notice.value, /^Введите символы с новой картинки/); assert.equal(state.error.value, '')
 assert.ok(state.form.value.fields.some(x => x.type === 'displayimage'))
 assert.match(state.status(state.indexers.value[0]), /^✕ Ошибка: Ошибка авторизации: трекер требует ввести капчу · /)
})
test('a tracker checked meanwhile is not searched again by the background pass', async () => {
 const { state, requests, response, hooks } = setup()
 response.indexers = [{ ...row, id: 'a', check: null }, { ...row, id: 'b', check: null }]
 let resolve; response.wait = new Promise(r => { resolve = r })
 await hooks.mount()
 response.check = { checked_at: now(), ok: true, result_count: 3, error_code: null }
 const manual = state.check(state.indexers.value[1], 'manual')
 resolve(); await manual; await settle(); await settle()
 assert.deepEqual(checks(requests).map(x => [x.url.split('/').at(-2), x.body.source]), [['a', 'auto'], ['b', 'manual']])
})
test('cookie-only tracker (NoNaMe ClubL): Jackett notes stay text, a Cookie hint is shown, no orphaned «Show password»', async () => {
 const { state, requests, response } = setup()
 response.form = { revision: 'cookie-revision', unsupported: [], fields: [
  { id: 'sitelink', label: 'Site Link', type: 'inputstring', secret: false, saved: true, value: 'https://nnmclub.to/' },
  { id: 'info_cookie', label: 'How to get the Cookie', type: 'displayinfo', value: '• Login to this tracker with your browser\n• Open the DevTools panel by pressing F12' },
  { id: 'cookie', label: 'Cookie', type: 'inputstring', secret: true, saved: false, value: '' },
  { id: 'showpassword', label: 'Show password', type: 'inputbool', value: false }] }
 await state.open(row)
 assert.equal(state.cookieOnly.value, true); assert.equal(state.hasPassword.value, false)
 assert.deepEqual(state.form.value.fields.filter(f => !state.hiddenField(f)).map(f => f.id), ['sitelink', 'info_cookie', 'cookie'])
 assert.equal('info_cookie' in state.draft.value, false)
 state.draft.value.cookie = 'uid=1; pass=2'; await state.save()
 assert.deepEqual(requests.find(x => x.method === 'POST').body.changes, { cookie: { mode: 'replace', value: 'uid=1; pass=2' } })
 assert.match(source, /Этот трекер использует авторизацию через Cookie \(без логина и пароля\)\. Войдите на сайт трекера в браузере, скопируйте Cookie из инструментов разработчика \(F12\) и вставьте в поле Cookie\./)
 assert.match(descriptor.template.content, /v-if="isNote\(field\)" class="jackett-info" role="note"/)
 assert.match(descriptor.template.content, /v-else-if="!hiddenField\(field\)" class="jackett-field"/)
})
test('login trackers keep «Show password» and get no Cookie hint', async () => {
 const { state, response } = setup()
 response.form = { ...structuredClone(form), fields: [...structuredClone(form.fields), { id: 'showpassword', label: 'Show password', type: 'inputbool', value: false }] }
 await state.open(row)
 assert.equal(state.cookieOnly.value, false); assert.equal(state.hasPassword.value, true)
 assert.equal(state.hiddenField(state.form.value.fields.at(-1)), false)
})
test('async config-jobs and save-jobs poll progress without hitting long sync HTTP requests', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 let polls = 0
 response.configJobResult = () => (++polls < 2
  ? { status: 'pending', step: 'requesting_jackett', elapsed_ms: 6000 }
  : { status: 'ok', result: { step: 'succeeded', elapsed_ms: 8200, warnings: ['upstream_tracker_unreachable'], ...structuredClone(form) } })
 const verified = { checked_at: now(), ok: true, result_count: 15, error_code: null, duration_ms: 700, source: 'manual' }
 response.save = { ok: true, action: 'save', playback_ready: false, check: verified }
 await state.open(row)
 assert.ok(state.form.value)
 assert.match(state.siteWarning.value, /Error 522/)
 assert.equal(requests.some(x => x.method === 'GET' && x.url.endsWith('/config')), false)
 assert.ok(requests.some(x => x.method === 'POST' && x.url.endsWith('/config-jobs')))
 await state.save()
 assert.ok(requests.some(x => x.method === 'POST' && x.url.endsWith('/save-jobs')))
 assert.equal(state.error.value, '')
 assert.match(state.notice.value, /раздач: 15/)
})
test('upstream 522 failure shows manual reload button and never auto-refetches GET config', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 const failed = { checked_at: now(), ok: false, result_count: null, error_code: 'indexer_error', duration_ms: 1200, source: 'manual' }
 response.saveJobResult = { status: 'ok', result: { step: 'failed', code: 'upstream_tracker_unreachable', result_status: 502, reload_required: true, check: failed } }
 await state.open(row)
 const opensBeforeSave = requests.filter(x => x.url.endsWith('/config-jobs')).length
 await state.save()
 assert.equal(requests.filter(x => x.method === 'GET' && x.url.endsWith('/config')).length, 0)
 assert.equal(requests.filter(x => x.url.endsWith('/config-jobs')).length, opensBeforeSave)
 assert.ok(state.form.value)            // the open form is not destroyed by a 522
 assert.equal(state.formStale.value, true); assert.equal(state.reloadTarget.value, null)
 assert.match(state.error.value, /Error 522/)
})
test('cancelWait aborts active job polling, sends DELETE for config job, and unlocks the UI', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 let ticks = 0
 response.configJobResult = () => ({ status: 'pending', step: 'requesting_jackett', elapsed_ms: ++ticks * 1000 })
 const opening = state.open(row)
 await settle(); await settle()
 assert.equal(state.busyRows.value[row.id], 'config'); assert.equal(state.activeJob.value.indexerId, row.id)
 assert.ok(state.activeJob.value.jobId)
 const startedJobId = state.activeJob.value.jobId
 state.cancelWait()
 await opening
 assert.deepEqual({ ...state.busyRows.value }, {}); assert.equal(state.activeJob.value, null)
 assert.match(state.notice.value, /остановлено/)
 assert.ok(requests.find(x => x.url.endsWith('/config-jobs')).signal.aborted)
 assert.ok(requests.some(x => x.method === 'DELETE' && x.url.endsWith(`/indexers/jobs/${startedJobId}`)))
})
test('official sitelink mirrors are selectable while proxy/url fields stay locked', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 response.form = {
  ...structuredClone(form),
  fields: [
   ...structuredClone(form.fields.filter(f => f.id !== 'sitelink')),
   { id: 'sitelink', label: 'Site Link', type: 'inputstring', secret: false, saved: true, value: 'https://rutracker.org/', mirrors: ['https://rutracker.org/', 'https://rutracker.net/'] },
  ],
 }
 await state.open(row)
 const siteField = state.form.value.fields.find(f => f.id === 'sitelink')
 const proxyField = state.form.value.fields.find(f => f.id === 'proxyurl')
 assert.deepEqual(state.sitelinkOptions(siteField), ['https://rutracker.org/', 'https://rutracker.net/'])
 assert.equal(state.locked(siteField), false)
 assert.equal(state.locked(proxyField), true)
 assert.match(descriptor.template.content, /v-else-if="sitelinkOptions\(field\)"/)
 state.draft.value.sitelink = 'https://rutracker.net/'
 await state.save()
 const saveReq = requests.find(x => x.url.endsWith('/save-jobs'))
 assert.deepEqual(saveReq.body.changes.sitelink, { mode: 'replace', value: 'https://rutracker.net/' })
})
test('async save unlocks UI immediately while check_pending runs in background', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 await state.open(row)
 let finishCheck
 response.saveJobResult = { status: 'ok', result: { step: 'succeeded', elapsed_ms: 800, result_status: 200, ok: true, action: 'save', check: null, check_pending: true } }
 await state.save()
 assert.equal(state.busy.value, false)
 assert.equal(state.form.value, null)
 response.wait = new Promise(r => { finishCheck = r })
 await settle()
 assert.equal(checks(requests).length, 1)
 if (finishCheck) finishCheck()
})
test('autoCheck skips background checks while opening or editing an indexer form', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 state.indexers.value = [{ ...row, id: 'stale', check: null }]
 state.editing.value = row
 await state.autoCheck()
 assert.equal(checks(requests).length, 0)
})
test('unmount sends keepalive DELETE for active config job, delete confirmation sits inline, and upstream_unreachable is mapped', async () => {
 const { state, requests, hooks, response } = setup({ asyncJobs: true, fastPoll: true })
 let ticks = 0
 response.configJobResult = () => ({ status: 'pending', step: 'requesting_jackett', elapsed_ms: ++ticks * 1000 })
 const opening = state.open(row)
 await settle(); await settle()
 const jobId = state.activeJob.value.jobId
 hooks.unmount()
 await opening
 const delKeepalive = requests.find(x => x.method === 'DELETE' && x.keepalive && x.url.endsWith(`/indexers/jobs/${jobId}`))
 assert.ok(delKeepalive)
 assert.match(descriptor.template.content, /v-if="confirming\?\.id === row\.id" class="jackett-confirm"/)
 assert.match(source, /upstream_unreachable:/)
})

// ---- no-collapse / no-jump / per-row busy / server-side active jobs ----
const rowB = { id: 'other', name: 'Other', configured: true, type: 'public', language: 'en-US' }
test('list is replaced in place: never emptied while reloading, no async scroll, stable field keys', async () => {
 const { state, hooks } = setup(); await hooks.mount()
 const full = state.loadIndexers(); assert.equal(state.indexers.value.length, 1); await full; assert.equal(state.indexers.value.length, 1)
 const quiet = state.loadIndexers(false, true); assert.equal(state.indexers.value.length, 1); await quiet
 assert.doesNotMatch(source, /scrollIntoView/); assert.match(source, /focus\(\{ preventScroll: true \}\)/)
 const loader = source.slice(source.indexOf('async function loadIndexers'), source.indexOf('// Resolves when the check already running'))
 assert.ok(loader.length > 100); assert.doesNotMatch(loader, /indexers\.value = \[\]/)   // reload never goes through an empty list
 const deleter = source.slice(source.indexOf('async function action('), source.indexOf('// After an Admin add/remove'))
 assert.doesNotMatch(deleter, /indexers\.value = \[\]/)
 assert.match(source, /:key="field\.id"/); assert.doesNotMatch(source, /:key="`\$\{i\}:/)
})
test('a slow tracker locks only its own row: other trackers can be checked and deleted meanwhile', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 response.indexers = [row, rowB]
 let ticks = 0; response.configJobResult = () => ({ status: 'pending', step: 'requesting_jackett', elapsed_ms: ++ticks * 1000 })
 const opening = state.open(row); await settle(); await settle()
 assert.deepEqual({ ...state.busyRows.value }, { [row.id]: 'config' })
 await state.check(rowB, 'manual'); assert.ok(requests.some(x => x.method === 'POST' && x.url.endsWith('/indexers/other/check')))
 await state.action(rowB, 'delete'); assert.ok(requests.some(x => x.method === 'DELETE' && x.url.endsWith('/indexers/other')))
 const posts = requests.length; await state.open(row); assert.equal(requests.length, posts)   // same row is locked, no duplicate job
 state.cancelWait(); await opening
})
test('delete during an active config-job cancels that job and goes through at once', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 let ticks = 0; response.configJobResult = () => ({ status: 'pending', step: 'requesting_jackett', elapsed_ms: ++ticks * 1000 })
 const opening = state.open(row); await settle(); await settle()
 const jobId = state.activeJob.value.jobId
 await state.action(row, 'delete'); await opening
 assert.ok(requests.some(x => x.method === 'DELETE' && x.url.endsWith(`/indexers/jobs/${jobId}`)))
 assert.ok(requests.some(x => x.method === 'DELETE' && x.url.endsWith('/indexers/tracker')))
 assert.deepEqual({ ...state.busyRows.value }, {}); assert.equal(state.error.value, ''); assert.match(state.notice.value, /удалено/)
})
test('after F5 a server-side save locks its row, blocks delete, and unlocks itself when the job ends', async () => {
 const { state, requests, response, hooks, jobResults } = setup({ asyncJobs: true, fastPoll: true })
 let done = false
 jobResults['save-9'] = () => ({ status: done ? 'ok' : 'pending', step: 'saving_jackett' })
 response.indexers = [{ ...row, active_job: { kind: 'save', step: 'saving_jackett', elapsed_ms: 5000, own: true, job_id: 'save-9' } }]
 await hooks.mount()
 assert.equal(state.busyRows.value[row.id], 'save'); assert.match(state.serverJobText(state.indexers.value[0]), /сохранение/)
 await state.action(row, 'delete'); assert.equal(requests.some(x => x.method === 'DELETE'), false)   // no pointless 409
 response.indexers = [row]; done = true
 for (let i = 0; i < 8; i++) await settle()
 assert.deepEqual({ ...state.busyRows.value }, {}); assert.match(state.notice.value, /завершена/)
})
test('«Отменить ожидание» on a save keeps the row locked until the server finishes (no false 409)', async () => {
 const { state, response, jobResults } = setup({ asyncJobs: true, fastPoll: true })
 await state.open(row)
 let done = false; response.saveJobResult = () => ({ status: done ? 'ok' : 'pending', step: 'saving_jackett', elapsed_ms: 1000 })
 const saving = state.save(); await settle(); await settle()
 assert.equal(state.busyRows.value[row.id], 'save'); state.cancelWait(); await saving
 assert.equal(state.busyRows.value[row.id], 'save'); assert.match(state.notice.value, /завершается на сервере/)
 done = true; for (let i = 0; i < 8; i++) await settle()
 assert.equal(state.busyRows.value[row.id], undefined)
})
test('chosen mirror and login survive a manual form reload; HTTP-only trackers are flagged before saving', async () => {
 const mirrored = { ...structuredClone(form), fields: form.fields.map(f => f.id === 'sitelink' ? { ...f, mirrors: ['https://tracker.example/', 'https://mirror.example/'] } : f) }
 const { state, response } = setup(); response.form = mirrored; await state.open(row)
 state.draft.value.sitelink = 'https://mirror.example/'; state.draft.value.username = 'edited-user'
 response.error = { response: { status: 502, data: { code: 'tracker_auth_failed', reload_required: true } } }
 await state.save(); await state.reloadForm()
 assert.equal(state.draft.value.sitelink, 'https://mirror.example/'); assert.equal(state.draft.value.username, 'edited-user')
 assert.equal(state.httpOnly({ https_supported: false, site_link_scheme: 'http' }), true)
 assert.equal(state.httpOnly({ https_supported: true, site_link_scheme: 'https', mirrors: ['https://a/', 'https://b/'] }), false)
 assert.match(source, /Этот трекер не поддерживает HTTPS/); assert.match(source, /Официальные HTTPS-зеркала/)
})
test('save never starts the stale-list pass in parallel with its own post-save check', async () => {
 const { state, requests, response } = setup({ asyncJobs: true, fastPoll: true })
 await state.open(row)
 response.saveJobResult = { status: 'ok', result: { step: 'succeeded', elapsed_ms: 800, result_status: 200, ok: true, action: 'save', check: null, check_pending: true } }
 await state.save(); for (let i = 0; i < 4; i++) await settle()
 assert.equal(requests.filter(x => x.method === 'POST' && x.url.endsWith('/indexers/tracker/check')).length, 1)
})
