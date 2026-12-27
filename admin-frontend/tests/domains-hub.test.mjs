// 0.6.6 Domain Center hub: six cards, reversible pauses, keys without restart, checklists, badge.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const vue = require('vue')
const { renderToString } = require('vue/server-renderer')
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const toCjs = (code) => ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const lib = {}
vm.runInNewContext(toCjs(read('../src/lib/servicesHub.ts')), { exports: lib, require })

function compileSfc(rel, id) {
  const { descriptor } = parse(read(rel))
  const script = compileScript(descriptor, { id })
  const template = compileTemplate({ source: descriptor.template.content, filename: rel, id, compilerOptions: { bindingMetadata: script.bindings } })
  assert.deepEqual(template.errors, [])
  return { scriptJs: toCjs(script.content), templateJs: toCjs(template.code) }
}
const hubSfc = compileSfc('../src/components/DomainServicesHub.vue', 'hub-066')
const SECRETS = ['0x4AAAA-secret-DO-NOT-SHOW', 're_live_DO_NOT_SHOW', 'cf-token-DO-NOT-SHOW', '123:tg-DO-NOT-SHOW']

const pulseT = { window_15m: { verify_ok: 12, verify_failed: 1, verify_unavailable: 0, client_errors: 2, client_unique_ips: 2 },
  window_60m: { verify_ok: 40, verify_failed: 3, verify_unavailable: 0, client_errors: 2, client_unique_ips: 2 }, alert_level: 'warning' }
const health = (over = {}) => ({
  checked_at: '2026-12-27T20:00:00Z', overall: 'warning', counts: { ok: 4, warning: 1, error: 0, total: 6 }, cached: false,
  restart_required: true, restart_reasons: ['AUTH_PUBLIC_URL (old.example.com) не совпадает с доменом витрины (watch.scenrix.com)'],
  services: [
    { id: 'cloudflare_dns', title: 'Cloudflare API и DNS', status: 'ok', summary: 'Токен активен', configured: true, source: 'database', revision: 3,
      zones: [{ id: 'z', name: 'scenrix.com', status: 'active' }], proxied_warnings: [], records_checked: true, migration_hint: 'hint-cf' },
    { id: 'showcase', title: 'Публичная Витрина · VPS 2', status: 'ok', summary: 'DNS ok', primary_domain: 'watch.scenrix.com', mirrors: [],
      expected_ip: '203.0.113.20', dns_ips: ['203.0.113.20'], dns_matches_ip: true, dns_proxied: false, auth_public_url: 'https://old.example.com', auth_url_matches_domain: false },
    { id: 'media_nodes', title: 'Медиа-Ноды · DNS и TLS', status: 'ok', summary: 'ok', base_domain: 'scenrix.com',
      nodes: [{ node_id: 'tg-node-1', hostname: 'tg-node-1.scenrix.com', public_ip: '198.51.100.1', dns_ok: true, dns_only: true, pinned: true }] },
    { id: 'turnstile', title: 'Cloudflare Turnstile', status: 'paused', summary: 'Защита на паузе', configured: true, source: 'database', revision: 5,
      site_key_preview: '0x4AAAAAAA…abcd', paused: true, paused_until: null, pause_reason: 'CF incident', server_reachable: true, pulse: pulseT },
    { id: 'email_resend', title: 'Почта и Resend', status: 'warning', summary: 'замечания', provider: 'resend', configured: true, source: 'database', revision: 2,
      from_address: 'noreply@scenrix.com', from_name: 'KINOSOTA', from_domain: 'scenrix.com', resend_api_ok: true, resend_domain_status: 'verified',
      dns_records: { dkim: { ok: true }, spf_rsend: { ok: false }, spf_send: { ok: true }, dmarc: { ok: null } }, verification_effective: true,
      verification_paused: false, pulse: { send_ok_60m: 5, send_failed_60m: 1, last_error_code: 'quota_429' } },
    { id: 'telegram_bot', title: 'Telegram Bot', status: 'ok', summary: 'ok', configured: true, bot_username: 'kinosota_bot', api_ok: true,
      webhook_clean: true, domain_note: 'От аккаунта Cloudflare не зависит. При смене домена витрины обновите /setdomain в @BotFather.' },
  ],
  checklists: [
    { id: 'cloudflare_migration', title: 'Переезд на новый аккаунт Cloudflare', steps: [
      { id: 'a', title: 'Токен', detail: 'd', done: true, target_card: 'cloudflare_dns' }, { id: 'b', title: 'Hostname', detail: 'd', done: null, target_card: 'turnstile' }] },
    { id: 'domain_migration', title: 'Смена домена витрины', steps: [{ id: 'c', title: 'AUTH_PUBLIC_URL', detail: 'd', done: false, target_card: 'showcase' }] },
    { id: 'resend_migration', title: 'Переезд на новый аккаунт Resend', steps: [{ id: 'e', title: 'Ключ', detail: 'd', done: true, target_card: 'email_resend' }] },
  ], ...over,
})

function instantiate(routes) {
  const requests = []
  const axios = {
    get: async (url, cfg) => { requests.push({ method: 'GET', url, params: cfg?.params, auth: cfg?.headers?.Authorization }); return { data: routes[url.replace('/api/v1/admin/domains/', '')] } },
    put: async (url, body) => { requests.push({ method: 'PUT', url, body }); return { data: { revision: 9, source: 'database' } } },
    post: async (url, body) => { requests.push({ method: 'POST', url, body }); return { data: { revision: 9, source: 'database', verified: true } } },
  }
  const sandboxRequire = (name) => name === 'vue' ? vue : name === 'axios' ? { __esModule: true, default: axios } : name === '../lib/servicesHub' ? lib : require(name)
  const confirms = []
  const sandbox = { exports: {}, require: sandboxRequire, localStorage: { getItem: () => 'tok-066' },
    window: { confirm: (m) => { confirms.push(m); return true } }, document: { hidden: false, getElementById: () => null }, setTimeout: () => 1, setInterval: () => 1, clearInterval: () => {} }
  vm.runInNewContext(hubSfc.scriptJs, sandbox)
  const tpl = { exports: {} }
  vm.runInNewContext(hubSfc.templateJs, { exports: tpl.exports, require: sandboxRequire })
  return { base: sandbox.exports.default, render: tpl.exports.render, requests, confirms }
}

async function renderHub(view, routes, after) {
  const { base, render, requests, confirms } = instantiate(routes)
  let b
  const app = vue.createSSRApp({ ...base, async setup(p, c) { b = base.setup(p, c); await b.loadHub(); if (after) await after(b); return b }, render }, { view })
  const warnings = []
  app.config.warnHandler = (m) => warnings.push(m)
  const html = await renderToString(app)
  const unexpected = warnings.filter((w) => !/(onMounted|onBeforeUnmount|onUnmounted) is called/.test(w))
  assert.deepEqual(unexpected, [], unexpected.join(' | '))
  return { html, text: html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), requests, confirms }
}

test('lib: counts text, statuses, badges, pause text', () => {
  assert.equal(lib.countsText({ ok: 4, warning: 1, error: 1, total: 6 }), '6 служб: 4 в норме, 1 замечание, 1 ошибка')
  assert.equal(lib.countsText({ ok: 6, warning: 0, error: 0, total: 6 }), '6 служб: 6 в норме')
  assert.equal(lib.countsText({ ok: 1, warning: 2, error: 3, total: 6 }), '6 служб: 1 в норме, 2 замечания, 3 ошибки')
  assert.equal(lib.statusMeta('paused').label, 'Пауза')
  assert.equal(lib.statusMeta('weird').label, 'Замечание')
  assert.equal(lib.stepIcon(true) + lib.stepIcon(false) + lib.stepIcon(null), '✓✗?')
  assert.equal(lib.pauseText(null), 'до ручного включения')
  assert.match(lib.pauseText('2026-12-27T21:00:00Z', new Date('2026-12-27T20:00:00Z')), /осталось 1 ч 0 мин/)
  assert.equal(lib.domainStatusLabel('verified'), 'Verified ✓')
  assert.equal(lib.badgeClass('error'), 'hub-badge-error')
  assert.equal(lib.isSecretFree(health()), true)
  assert.equal(lib.isSecretFree({ secret_key: 'x' }), false)
})

test('hub renders six cards, banners, pauses, DNS badges and no secrets', async () => {
  const { html, text, requests } = await renderHub('hub', { 'services-health': health(), turnstile: { revision: 5, source: 'database' }, email: { revision: 2, provider: 'resend' } })
  for (const t of ['6 служб: 4 в норме, 1 замечание', 'Cloudflare API и DNS', 'Публичная Витрина · VPS 2', 'Медиа-Ноды · DNS и TLS', 'Cloudflare Turnstile', 'Почта и Resend', 'Telegram Bot',
    'Нужен перезапуск backend с новым env', 'Turnstile на паузе', 'до ручного включения', 'CF incident', 'Включить защиту сейчас', 'Hostname Management', 'watch.scenrix.com',
    'DKIM ✓', 'SPF rsend ✗', 'DMARC ?', 'Verified ✓', 'quota_429', '@BotFather', 'Сменить Cloudflare API Token', 'tg-node-1.scenrix.com', 'Сменить ключи Turnstile', 'Отправить тест'])
    assert.ok(text.includes(t), t)
  assert.match(html, /type="password"[^>]*autocomplete="new-password"/)
  for (const s of SECRETS) assert.ok(!html.includes(s))
  assert.ok(requests.every((r) => r.auth === undefined || r.auth === 'Bearer tok-066'))
  assert.deepEqual(requests.filter((r) => r.method === 'GET').map((r) => r.url).sort(), ['/api/v1/admin/domains/services-health'])
})

test('pause / resume / keys send expected_revision and confirm before pausing', async () => {
  const routes = { 'services-health': health({ restart_required: false, restart_reasons: [] }) }
  const { requests, confirms } = await renderHub('hub', routes, async (b) => {
    b.ts.revision = 5; b.em.revision = 2
    await b.pauseTurnstile(60); await b.pauseTurnstile(null); await b.resumeTurnstile()
    b.ts.siteKey = ' 0x4AAAA-site '; b.ts.secretKey = ' 0x4AAAA-secret '; await b.saveTurnstile()
    await b.pauseVerification(360)
    b.em.fromAddress = 'noreply@scenrix.com'; b.em.fromName = 'KINOSOTA'; await b.saveEmail()
  })
  const writes = JSON.parse(JSON.stringify(requests.filter((r) => r.method !== 'GET')))  // vm realm -> plain objects
  assert.deepEqual(writes[0], { method: 'POST', url: '/api/v1/admin/domains/turnstile/pause', body: { expected_revision: 5, paused: true, duration_minutes: 60, reason: '' } })
  assert.equal(writes[1].body.duration_minutes, null)
  assert.deepEqual(writes[2].body, { expected_revision: 9, paused: false })
  assert.deepEqual(writes[3].body, { expected_revision: 9, site_key: '0x4AAAA-site', secret_key: '0x4AAAA-secret' })
  assert.equal(writes[4].url, '/api/v1/admin/domains/email/verification-pause')
  assert.equal(writes[4].body.duration_minutes, 360)
  assert.equal(writes[5].method, 'PUT'); assert.equal('api_key' in writes[5].body, false)
  assert.equal(confirms.length, 3)
  assert.match(confirms[0], /без проверки «я не робот»/)
})

test('checklist view renders three scenarios with ✓ ✗ ? steps', async () => {
  const { text } = await renderHub('checklist', { 'services-health': health() })
  for (const t of ['Переезд на новый аккаунт Cloudflare', 'Смена домена витрины', 'Переезд на новый аккаунт Resend', '✓ Токен', '? Hostname', '✗ AUTH_PUBLIC_URL', 'К карточке'])
    assert.ok(text.includes(t), t)
  assert.ok(!text.includes('Cloudflare Turnstile'))
})

test('Domains page: three tabs, hub first, Cloudflare token form moved into card 1', () => {
  const src = read('../src/views/Domains.vue')
  for (const t of ['Обзор служб и ключи', 'Чек-лист переезда', 'Смена доменов (VPS 2 и Ноды)', '<DomainServicesHub', '#cloudflare-token', 'data-test="cf-token-form"'])
    assert.ok(src.includes(t), t)
  assert.ok(src.indexOf('<DomainServicesHub') < src.indexOf('data-test="domains-tab"'))
})

test('sidebar badge polls /health-badge every 60 s and only shows warning/error', () => {
  const app = read('../src/App.vue')
  assert.match(app, /\/api\/v1\/admin\/domains\/health-badge/)
  assert.match(app, /setInterval\(loadHealthBadge, 60000\)/)
  assert.match(app, /healthBadge\.level !== 'ok'/)
  assert.match(app, /data-test="domains-health-badge"/)
})

test('Security Center shows Turnstile / verification pauses in yellow and points to Domain Center', () => {
  const sec = read('../src/views/SecurityCenter.vue')
  assert.match(sec, /overview\.email\.turnstile_paused/)
  assert.match(sec, /overview\.email\.verification_paused/)
  assert.match(sec, /stateMeta\('DEGRADED'\)/)
  assert.match(sec, /«Домены и Cloudflare»/)
})

test('existing VPS 2 showcase and Node Cutover forms are preserved in the third tab', () => {
  const src = read('../src/views/Domains.vue')
  const tab = src.slice(src.indexOf('data-test="domains-tab"'))
  for (const t of ['<h2>Домены публичной Витрины · VPS 2</h2>', '<h2>Базовый домен Медиа-Нод · Cutover</h2>'])
    assert.ok(tab.includes(t), t)
  assert.ok(!src.slice(0, src.indexOf('data-test="domains-tab"')).includes('<h2>Домены публичной Витрины'))
})
