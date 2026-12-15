// 0.5.6 dynamic session balancing: Media Sessions lease fields, Authorize by
// reauth_available and the pool distribution — rendered from backend fields only.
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
const toCjs = (code) => ts.transpileModule(code, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const lib = {}
vm.runInNewContext(toCjs(read('../src/lib/mediaSessionView.ts')), { exports: lib, require })

const NOW = Date.parse('2026-12-15T06:00:00Z')
const base = {
  id: 's', name: null, account_identifier: 'acc', telegram_phone: null, status: 'ACTIVE', health_status: 'HEALTHY',
  enabled: true, max_streams: 25, active_streams: 0, error_count: 0, last_error: null, last_heartbeat_at: null,
  node_id: null, node_name: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
}
const sess = (over) => ({ ...base, ...over })

test('Authorize follows the backend reauth_available, with the request-code rule as fallback', () => {
  assert.equal(lib.canAuthorize(sess({ reauth_available: false })), false)
  assert.equal(lib.canAuthorize(sess({ status: 'ACTIVE', health_status: 'UNHEALTHY', reauth_available: true })), true)
  assert.equal(lib.canAuthorize(sess({ status: 'AUTHORIZING', reauth_available: true })), true)
  // Older backend without the field: only a provably healthy ACTIVE + LIVE session hides it.
  assert.equal(lib.canAuthorize(sess({ telemetry_status: 'LIVE' })), false)
  assert.equal(lib.canAuthorize(sess({ telemetry_status: 'STALE' })), true)
  assert.equal(lib.canAuthorize(sess({ status: 'ERROR', health_status: 'UNHEALTHY' })), true)
})

test('lease labels, fencing pause and hints', () => {
  const leased = sess({ lease_state: 'ASSIGNED', lease_epoch: 3, node_id: 'n', node_name: 'media-01' })
  assert.equal(lib.leaseLabel(leased), 'ASSIGNED · epoch 3 · media-01')
  assert.equal(lib.leaseClass('ASSIGNED'), 'st-h')
  assert.equal(lib.leaseState(sess({ lease_state: 'BOGUS' })), 'FREE')
  assert.equal(lib.leaseState(sess({})), 'FREE')
  const fenced = sess({ lease_state: 'FREE', lease_epoch: 4, lease_fence_until: '2026-12-15T06:00:30Z' })
  assert.equal(lib.fenceRemainingSeconds(fenced, NOW), 30)
  assert.match(lib.leaseHint(fenced, NOW), /fencing-пауза ещё 30 с/)
  assert.equal(lib.fenceRemainingSeconds(sess({ lease_fence_until: '2026-12-15T05:00:00Z' }), NOW), 0)
  assert.equal(lib.fenceRemainingSeconds(sess({ lease_fence_until: 'garbage' }), NOW), 0)
  assert.match(lib.leaseHint(sess({ lease_state: 'RELEASING', lease_target_node_id: 'n2' })), /запланированную ноду/)
  assert.match(lib.leaseHint(sess({ lease_state: 'FREE', enabled: false })), /отключена/)
})

test('QR replacement is only offered for a Worker out of the pool', () => {
  assert.equal(lib.replacementAllowed(sess({ status: 'AUTH_REQUIRED', lease_state: 'FREE' })), true)
  assert.equal(lib.replacementAllowed(sess({ status: 'AUTH_REQUIRED', lease_state: 'ASSIGNED', node_id: 'n' })), false)
  assert.equal(lib.replacementAllowed(sess({ status: 'ERROR', lease_state: 'RELEASING' })), false)
  assert.equal(lib.replacementAllowed(sess({ status: 'ERROR', active_streams: 2 })), false)
  assert.equal(lib.replacementAllowed(sess({ status: 'ACTIVE' })), false)
  assert.equal(lib.replacementAllowed(null), false)
  assert.match(lib.replacementBlockedReason(sess({ status: 'ACTIVE' })), /Disable/)
  assert.equal(lib.replacementBlockedReason(sess({ status: 'AUTH_REQUIRED' })), '')
})

test('distribution helpers split the pool reserve from the nodes', () => {
  const dist = [
    { node_id: 'n1', node_name: 'media-01', session_count: 2, releasing_count: 1, session_slots: 2 },
    { node_id: '_pool', node_name: 'Pool reserve', session_count: 3, fenced_count: 1, total_max_streams: 75 },
  ]
  assert.equal(lib.poolReserve(dist).session_count, 3)
  assert.deepEqual(lib.distributionNodes(dist).map(d => d.node_id), ['n1'])
  assert.equal(lib.poolReserve([]), null)
})

// ── SSR render of the Media Sessions page ──
const pageSource = read('../src/views/MediaSessions.vue')
const { descriptor } = parse(pageSource)
const scriptJs = toCjs(compileScript(descriptor, { id: 'ms' }).content)
const templateJs = toCjs(compileTemplate({ source: descriptor.template.content, filename: 'MediaSessions.vue', id: 'ms', compilerOptions: { bindingMetadata: compileScript(descriptor, { id: 'ms' }).bindings } }).code)
const stub = (name) => ({ __esModule: true, default: { name, render: () => null } })

async function renderSessions(sessions, distribution) {
  const requests = []
  const axios = {
    get: async (url) => {
      requests.push(url)
      if (url.endsWith('/sessions/distribution')) {
        if (distribution instanceof Error) throw distribution
        return { data: { distribution } }
      }
      if (url.endsWith('/sessions')) return { data: sessions }
      return { data: [] }
    },
  }
  const sandboxRequire = (name) => {
    if (name === 'vue') return vue
    if (name === 'axios') return { __esModule: true, default: axios }
    if (name === 'vue-router') return { useRouter: () => ({ push: () => {} }) }
    if (name === '../toast') return { addToast: () => {} }
    if (name === '../lib/mediaSessionView') return lib
    if (name.endsWith('.vue')) return stub(name)
    return require(name)
  }
  const sandbox = {
    exports: {}, require: sandboxRequire,
    localStorage: { getItem: () => 'jwt' },
    window: { setInterval: () => 1, clearInterval: () => {} }, setInterval: () => 1, clearInterval: () => {},
  }
  vm.runInNewContext(scriptJs, sandbox)
  const tpl = { exports: {} }
  vm.runInNewContext(templateJs, { exports: tpl.exports, require: sandboxRequire })
  const comp = sandbox.exports.default
  let bindings
  const app = vue.createSSRApp({
    ...comp,
    async setup(props, ctx) { bindings = comp.setup(props, ctx); await bindings.fetchAll(); return bindings },
    render: tpl.exports.render,
  })
  app.config.warnHandler = () => {}
  const html = await renderToString(app)
  const text = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  return { html, text, bindings, requests }
}

test('Media Sessions shows lease badges, the Authorize rule and the pool distribution', async () => {
  const sessions = [
    sess({ id: 'a', account_identifier: 'healthy', reauth_available: false, lease_state: 'ASSIGNED', lease_epoch: 2, node_id: 'n1', node_name: 'media-01' }),
    sess({ id: 'b', account_identifier: 'broken', health_status: 'UNHEALTHY', reauth_available: true, lease_state: 'ASSIGNED', lease_epoch: 5, node_id: 'n1', node_name: 'media-01' }),
    sess({ id: 'c', account_identifier: 'leaving', reauth_available: false, lease_state: 'RELEASING', lease_epoch: 1, node_id: 'n1', node_name: 'media-01' }),
  ]
  const distribution = [
    { node_id: 'n1', node_name: 'media-01', session_count: 2, releasing_count: 1, session_slots: 2, accepts_sessions: true },
    { node_id: '_pool', node_name: 'Pool reserve', session_count: 4, releasing_count: 0, session_slots: 0, fenced_count: 1, total_max_streams: 100 },
  ]
  const { html, text, requests } = await renderSessions(sessions, distribution)
  assert.ok(requests.includes('/api/v1/admin/media/sessions/distribution'))
  assert.equal(html.split('>Authorize<').length - 1, 1, 'only the re-authorizable session offers Authorize')
  assert.equal(html.split('data-test="session-lease"').length - 1, 3)
  assert.ok(text.includes('ASSIGNED · epoch 5 · media-01'))
  assert.ok(text.includes('RELEASING · epoch 1 · media-01'))
  assert.ok(html.includes('data-test="lease-distribution-row"'))
  assert.ok(text.includes('2 сесс. · 2 слотов'))
  assert.ok(text.includes('1 на fencing-паузе'))
  assert.ok(text.includes('Pool reserve · 1 fenced'))
})

test('a failing distribution request never hides the sessions', async () => {
  const { html, bindings } = await renderSessions([sess({ id: 'a', reauth_available: true })], new Error('500'))
  assert.equal(bindings.sessions.value.length, 1)
  assert.ok(!html.includes('data-test="lease-distribution-row"'))
  assert.equal(html.split('>Authorize<').length - 1, 1)
})

test('session pages use the backend rule and pass the lease to the auth wizard', () => {
  const detail = read('../src/views/MediaSessionDetail.vue')
  const d = parse(detail).descriptor
  assert.deepEqual(compileTemplate({ source: d.template.content, filename: 'MediaSessionDetail.vue', id: 'msd' }).errors, [])
  for (const src of [pageSource, detail]) {
    assert.match(src, /v-if="canAuthorize\((s|session)\)"/)
    assert.doesNotMatch(src, /status === 'AUTH_REQUIRED' \|\| [a-z]+\.status === 'PENDING'/)
  }
  assert.match(detail, /:session="session"/)
  assert.match(pageSource, /:session="wizardMode === 'authorize' \? authSession : null"/)
  for (const marker of ['data-test="session-lease"', 'data-test="session-lease-hint"', 'data-test="session-telemetry"']) assert.ok(detail.includes(marker), marker)
  // "+ Add Session" never reuses the id of a previously authorized session.
  assert.match(pageSource, /const openCreateWizard = \(\) => \{\s*authSessionId\.value = ''/)
})
