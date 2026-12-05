// 0.4.5 final (TZ 045 resilient nodes): safe in-place Redeploy of an existing
// media node from the node pages (no Remove -> Add, no cache reset).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const modal = readFileSync(new URL('../src/components/RedeployMediaNodeModal.vue', import.meta.url), 'utf8')
const detail = readFileSync(new URL('../src/views/MediaNodeDetail.vue', import.meta.url), 'utf8')
const list = readFileSync(new URL('../src/views/MediaNodes.vue', import.meta.url), 'utf8')

test('redeploy uses the existing node deploy contract and never rotates the signing secret', () => {
  assert.match(modal, /\/api\/v1\/admin\/media\/nodes\/\$\{props\.node\.id\}\/deploy/)
  assert.match(modal, /rotate_signing_secret: false/)
  assert.match(modal, /\/api\/v1\/admin\/media\/nodes\/\$\{props\.node\.id\}\/deployment/)
  assert.doesNotMatch(modal, /decommission|DELETE|axios\.delete|\/cleanup/i)
})

test('redeploy keeps the SSH key out of storage and memory', () => {
  assert.doesNotMatch(modal, /localStorage\.setItem|sessionStorage/)
  assert.match(modal, /sshPrivateKey\.value = ''/)
  assert.match(modal, /никогда|нигде не сохраняется/)
})

test('redeploy is offered only for installed nodes and only once at a time', () => {
  assert.match(modal, /Нода ещё не установлена/)
  assert.match(modal, /deployment_status === 'DEPLOYING'/)
  assert.match(modal, /SHA256/)
  for (const page of [detail, list]) {
    assert.match(page, /RedeployMediaNodeModal/)
    assert.match(page, /data-test="redeploy-node"/)
    assert.match(page, /node\.provisioned/)
    assert.match(page, /Redeploy<\/button>/)
  }
})

test('redeploy explains that cache, TLS and signing secret are kept', () => {
  assert.match(modal, /кэш и настройки TorrServer/)
  assert.match(modal, /ключ подписи сохраняются/)
  assert.match(modal, /Нода не удалена и не выведена из работы/)
})

test('redeploy authenticates with the admin cookie session, never a missing token', () => {
  assert.match(modal, /localStorage\.getItem\('admin_token'\) \|\| 'cookie-session'/)
  assert.doesNotMatch(modal, /Authorization: `Bearer \$\{localStorage\.getItem\('admin_token'\)\}`/)
  const http = readFileSync(new URL('../src/httpClient.ts', import.meta.url), 'utf8')
  assert.match(http, /Bearer cookie-session/)
  assert.match(http, /X-CSRF-Token/)
})
