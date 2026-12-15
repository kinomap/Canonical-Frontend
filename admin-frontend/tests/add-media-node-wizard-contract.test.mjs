import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse, compileTemplate } from '@vue/compiler-sfc'

const page = readFileSync(fileURLToPath(new URL('../src/views/MediaNodes.vue', import.meta.url)), 'utf8')
const wizard = readFileSync(fileURLToPath(new URL('../src/components/AddMediaNodeWizard.vue', import.meta.url)), 'utf8')
const { descriptor } = parse(page)

test('Add Media Node is the sole user-facing creation flow', () => {
  assert.equal((descriptor.template.content.match(/Add Media Node/g) || []).length, 2)
  assert.doesNotMatch(page, /Register Node|showCreateModal|createdToken|createNode\s*=/)
  assert.match(page, /<AddMediaNodeWizard/)
  assert.match(wizard, /axios\.post\('\/api\/v1\/admin\/media\/nodes'/)
  assert.match(wizard, /axios\.post\(`\/api\/v1\/admin\/media\/nodes\/\$\{nodeId\}\/deploy`/)
  assert.match(wizard, /region:\s*region\.value\.trim\(\)/)
  assert.match(wizard, /v-model="region"/)
  assert.match(wizard, /for_provisioning:\s*true/)
  assert.doesNotMatch(wizard, /mediaPublicUrl|media_endpoint:\s*publicUrl|public_url:\s*publicUrl/)
  assert.match(wizard, /Media URL is derived by the backend/)
  assert.doesNotMatch(wizard, /axios\.patch\(`\/api\/v1\/admin\/media\/nodes\/\$\{nodeId\}`,\s*\{[^}]*media_endpoint:/)
  assert.doesNotMatch(wizard, /`http:\/\/\$\{(?:canonicalHost|host\.value)\}`/)
  assert.match(wizard, /const canGoStep3 = computed\(\(\) => Boolean\(selectedVersion\.value\)\)/)
  assert.deepEqual(compileTemplate({ source: descriptor.template.content, filename: 'MediaNodes.vue', id: 'nodes' }).errors, [])
})


test('failure reason and explicit retry are above pending deployment stages', () => {
  const { descriptor: flow } = parse(wizard)
  const progress = flow.template.content.split('<!-- Step 4: Deployment Progress -->')[1].split('<!-- Step 5: Success -->')[0]
  assert.ok(progress.indexOf('class="deploy-error" role="alert"') < progress.indexOf('class="deploy-stages"'))
  assert.ok(progress.indexOf('← Исправить и повторить') < progress.indexOf('class="deploy-stages"'))
  assert.match(progress, /deploymentStatus.error_reason/)
  assert.match(progress, /Backend и Витрина не переустанавливаются/)
  assert.match(progress, /@click="step = 3"/)
  assert.deepEqual(compileTemplate({ source: flow.template.content, filename: 'AddMediaNodeWizard.vue', id: 'wizard' }).errors, [])
})

// ── 0.5.6: name / profile conflict is reported on Step 1, before SSH trust ──
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { compileScript } from '@vue/compiler-sfc'
import ts from 'typescript'

function mountWizard(nodes) {
  const require = createRequire(import.meta.url)
  const vue = require('vue')
  const { descriptor: wd } = parse(wizard)
  const js = ts.transpileModule(compileScript(wd, { id: 'wizard-step1' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const gets = []
  const axios = {
    get: async (url) => {
      gets.push(url)
      if (url === '/api/v1/admin/media/nodes') {
        if (nodes instanceof Error) throw nodes
        return { data: nodes }
      }
      return { data: [] }
    },
    post: async () => { throw new Error('no writes on Step 1') },
  }
  const sandbox = {
    exports: {},
    localStorage: { getItem: () => 'jwt' },
    require: (name) => name === 'vue' ? vue
      : name === 'axios' ? { __esModule: true, default: axios }
      : name === '../toast' ? { addToast: () => {} }
      : name.endsWith('.vue') ? { __esModule: true, default: {} }
      : require(name),
  }
  vm.runInNewContext(js, sandbox)
  const warn = console.warn; console.warn = () => {}
  try {
    const state = sandbox.exports.default.setup({}, { expose: () => {}, emit: () => {} })
    state.host.value = '203.0.113.12'
    return { state, gets }
  } finally { console.warn = warn }
}

test('Step 1 blocks a name already owned by a node of the other profile', async () => {
  const { state, gets } = mountWizard([{ id: 'u1', node_id: 'media-02', profile: 'torrent', hostname: '198.51.100.7' }])
  state.nodeName.value = 'Media 02'
  await state.goToStep2()
  assert.equal(state.step.value, 1)
  assert.deepEqual(gets, ['/api/v1/admin/media/nodes'])
  assert.match(state.nameConflict.value, /Имя «Media 02» уже занято нодой media-02 профиля Торренты \(198\.51\.100\.7\)/)
  // Editing the name clears the conflict (the button is re-enabled).
  state.nodeName.value = 'media-03'
  await Promise.resolve()
  assert.equal(state.nameConflict.value, '')
})

test('Step 1 lets the same profile through and announces the rebind early', async () => {
  const { state, gets } = mountWizard([{ id: 'u1', node_id: 'media-02', profile: 'telegram', hostname: '198.51.100.7' }])
  state.nodeName.value = 'media-02'
  await state.goToStep2()
  assert.equal(state.step.value, 2)
  assert.equal(state.nameConflict.value, '')
  assert.match(state.nameNotice.value, /зарегистрирована на 198\.51\.100\.7: перед установкой будет предложена перепривязка/)
  assert.deepEqual(gets, ['/api/v1/admin/media/nodes', '/api/v1/admin/media/node-releases'])
})

test('a failed Step 1 pre-check never blocks the wizard', async () => {
  const { state } = mountWizard(new Error('500'))
  state.nodeName.value = 'media-09'
  await state.goToStep2()
  assert.equal(state.step.value, 2)
  assert.equal(state.nameConflict.value, '')
  assert.match(wizard, /data-test="name-conflict"/)
  assert.match(wizard, /:disabled="!canGoStep2 \|\| nameChecking \|\| Boolean\(nameConflict\)"/)
})
