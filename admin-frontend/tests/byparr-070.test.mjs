// 0.7.0: the solver slot (API id 'flaresolverr') is Byparr; the Admin never shows the old name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (name) => readFileSync(new URL(`../src/components/${name}`, import.meta.url), 'utf8')
const FILES = ['ServiceVersion.vue', 'JackettSettings.vue', 'IndexerProxyModal.vue', 'JackettCapacity.vue']

test('solver texts name Byparr, API ids stay flaresolverr', () => {
  for (const name of FILES) assert.equal(/FlareSolverr/.test(read(name)), false, `${name} still says FlareSolverr`)
  const sv = read('ServiceVersion.vue')
  assert.match(sv, /props\.service === 'flaresolverr' \? 'Byparr'/)
  // The card title comes from /admin/services/versions (svc.title), 'Byparr' is the fallback.
  assert.match(sv, /const title = computed\(\(\) => serverTitle\.value \|\| \(/)
  assert.match(sv, /serverTitle\.value = typeof svc\?\.title === 'string' && TITLE\.test\(svc\.title\) \? svc\.title : ''/)
  assert.match(sv, /flaresolverr_unavailable: 'Byparr не отвечает — текущая версия неизвестна'/)
})

test('one more instance needs 2560 MB (Jackett 512 MiB + Byparr 2 GiB)', () => {
  const cap = read('JackettCapacity.vue')
  assert.equal(/1536/.test(cap), false)
  assert.equal((cap.match(/memory_required_mb \?\? 2560/g) || []).length, 2)
})
