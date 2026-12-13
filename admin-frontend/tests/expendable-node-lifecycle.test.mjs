// Expendable Media Nodes (1 node = 1 VPS): "VPS lost" removal without SSH and
// rebind of a never-live node to its replacement VPS (EXPENDABLE_NODE_REMOVAL_TZ).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const modal = read('../src/components/RemoveMediaNodeModal.vue')
const wizard = read('../src/components/AddMediaNodeWizard.vue')
const guide = read('../src/components/TorrentVpsGuide.vue')

test('lost-VPS removal is an explicit, confirmed control-plane request without an SSH key', () => {
  assert.match(modal, /type Phase = [^\n]*'lost_vps'/)
  const body = modal.slice(modal.indexOf("const body = mode === 'control_plane'"), modal.indexOf("const resp = await axios.post(\n      `/api/v1/admin/media/nodes/${props.node.id}/remove`"))
  assert.match(body, /mode, confirm_node_id: confirmNodeId\.value\.trim\(\), vps_lost_confirmed: vpsLostConfirmed\.value/)
  assert.match(body, /acknowledge_live_traffic: liveTrafficAck\.value/)
  const controlPlaneBranch = body.slice(0, body.indexOf(': { ssh_private_key'))
  assert.doesNotMatch(controlPlaneBranch, /ssh_private_key|sshKey/)
  assert.match(modal, /@click="startRemoval\('control_plane'\)"/)
})

test('forget button stays disabled until VPS loss, node id and live-traffic cut are confirmed', () => {
  const canForget = modal.slice(modal.indexOf('const canForget = computed'), modal.indexOf('const silenceText'))
  assert.match(canForget, /lostVpsAvailable\.value && vpsLostConfirmed\.value/)
  assert.match(canForget, /confirmNodeId\.value\.trim\(\) === props\.node\.node_id/)
  assert.match(canForget, /\(!needsLiveAck\.value \|\| liveTrafficAck\.value\)/)
  assert.match(modal, /data-test="forget-node" :disabled="!canForget \|\| submitting"/)
  assert.match(modal, /data-test="vps-lost-confirm"/)
  assert.match(modal, /v-if="needsLiveAck"[^>]*>\s*<input type="checkbox" v-model="liveTrafficAck"/)
})

test('live-traffic guard is surfaced with an in-place disable action, never bypassed client-side', () => {
  assert.match(modal, /lostVpsBlockers = computed\(\(\) => precheck\.value\?\.control_plane_removal_blockers \|\| \[\]\)/)
  assert.match(modal, /axios\.post\(`\/api\/v1\/admin\/media\/nodes\/\$\{props\.node\.id\}\/disable`/)
  assert.match(modal, /data-test="disable-node"/)
  // Server-side 409 guards refresh the facts instead of falling into the SSH flow.
  assert.match(modal, /if \(mode === 'control_plane'\) \{\s*\/\/ Guards are re-evaluated server-side[\s\S]*?await runPrecheck\(\)\s*phase\.value = 'lost_vps'/)
})

test('lost-VPS path is offered where the old flow dead-ended: blocked precheck, SSH step, UNCERTAIN and failures', () => {
  assert.ok((modal.match(/data-test="open-lost-vps"/g) || []).length >= 3)
  assert.match(modal, /data-test="switch-lost-vps"/)
  assert.doesNotMatch(modal, /Manual investigation is required before removal\./)
  assert.match(modal, /lostVpsRecommended = computed\(\(\) => precheck\.value\?\.recommended_mode === 'control_plane'\)/)
})

test('progress shows only Control Plane stages for a lost VPS, also after resume', () => {
  assert.match(modal, /const LOST_VPS_STAGES = \['remove_wireguard', 'remove_dns', 'control_plane_cleanup'\]/)
  assert.match(modal, /\(stages\.value\.verify_identity\?\.message \|\| ''\)\.startsWith\('VPS_LOST'\)/)
  assert.match(modal, /v-for="stage in visibleStages"/)
  assert.doesNotMatch(modal, /v-for="stage in orderedStages"/)
  assert.match(modal, /'🔒 Remove WireGuard peer on VPS 1 \(wg0\)'/)
})

test('a retry after a failed lost-VPS removal stays on the no-SSH path', () => {
  const retry = modal.slice(modal.indexOf('const retryRemoval = () => {'), modal.indexOf('const switchToLostVps'))
  assert.match(retry, /const wasLost = lostMode\.value/)
  assert.match(retry, /runPrecheck\(\)\.then\(\(\) => openLostVps\(\)\)/)
})

test('wizard turns the create/deploy 409 dead end into an explicit rebind offer', () => {
  assert.match(wizard, /if \(!existing && sameSlug\) \{[\s\S]*?offerRebind\(sameSlug, 'host'\)\s*return/)
  assert.match(wizard, /err\.response\?\.status === 409 && \/identity changed\/i\.test\(detail\) && lastNodeRef\.value/)
  assert.match(wizard, /offerRebind\(lastNodeRef\.value, 'pin'\)/)
  const confirm = wizard.slice(wizard.indexOf('async function confirmRebind()'), wizard.indexOf('function cancelRebind()'))
  assert.match(confirm, /axios\.post\(`\/api\/v1\/admin\/media\/nodes\/\$\{offer\.nodeId\}\/rebind`/)
  assert.match(confirm, /hostname: offer\.newHost, confirm_node_id: offer\.confirmId/)
  assert.match(confirm, /await startDeploy\(\)/)
  assert.match(wizard, /data-test="confirm-rebind"/)
  // Cancelling wipes the key; a successful deploy start wipes it as before.
  assert.match(wizard, /function cancelRebind\(\) \{\s*rebindOffer\.value = null\s*sshPrivateKey\.value = ''/)
})

test('rebind owner is matched by the backend slug, then by profile', () => {
  const conflict = wizard.slice(wizard.indexOf('if (err.response?.status === 409) {'), wizard.indexOf('// 2. Start deployment'))
  // The 409 is about node_id = name.lower().replace(" ", "-"), not the display name.
  assert.match(wizard, /function nodeSlugFromName\(name: string\): string \{\s*return name\.toLowerCase\(\)\.split\(' '\)\.join\('-'\)/)
  assert.match(conflict, /const slug = nodeSlugFromName\(nodeName\.value\)/)
  assert.match(conflict, /nodes\.data\.find\(\(n: any\) => n\.node_id === slug\)/)
  assert.doesNotMatch(conflict, /n\.name === nodeName\.value/)
  // Another profile owns the slug: no rebind offer (it never changes the profile), a clear error instead.
  const mismatch = conflict.slice(conflict.indexOf('if (sameSlug && ownerProfile !== nodeProfile.value) {'), conflict.indexOf('const existing ='))
  assert.match(mismatch, /startFailed\(`Имя «\$\{nodeName\.value\}» уже занято нодой \$\{slug\} профиля /)
  assert.match(mismatch, /return\s*\}/)
  assert.doesNotMatch(mismatch, /offerRebind/)
  // Same slug + profile + host: the registration is reused as before.
  assert.match(conflict, /const existing = sameSlug && sameSlug\.hostname === canonicalizeHost\(host\.value\) \? sameSlug : null/)
  // A failed start always wipes the key from the form.
  assert.match(wizard, /function startFailed\(message: string\) \{\s*sshPrivateKey\.value = ''\s*deploying\.value = false/)
})

test('torrent RAM hints match the preflight gates', () => {
  assert.match(guide, /MemTotal &lt; 3 ГиБ \(3072 МиБ\)/)
  assert.match(guide, /свободной RAM &lt; 2,25 ГиБ/)
  assert.match(guide, /При Redeploy память, занятая самой нодой, не мешает/)
  assert.match(wizard, /Префлайт: ≥ 2 vCPU, ≥ 3 ГиБ RAM \(тариф «4 ГБ» проходит\), ≥ 15 ГиБ свободного диска/)
})
