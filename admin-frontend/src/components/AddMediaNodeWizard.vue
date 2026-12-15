<script setup lang="ts">
import { ref, computed, onUnmounted, watch } from 'vue'
import axios from 'axios'
import { addToast } from '../toast'
import MediaVpsGuide from './MediaVpsGuide.vue'
import TorrentVpsGuide from './TorrentVpsGuide.vue'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'deployed'): void
}>()

const step = ref(1)
const deploying = ref(false)
const deploymentId = ref<string | null>(null)
const deploymentStatus = ref<any>(null)
let pollInterval: number | null = null

// Step 1 — Target
const nodeName = ref('')
const nodeProfile = ref<'telegram'|'torrent'>('telegram')
const region = ref('')
const cacheL1 = ref(512)
const cacheL2 = ref(10)
const host = ref('')
const sshPort = ref(22)
const sshUsername = ref('ubuntu')
const hostError = ref('')

// Step 2 — Canonical Node
const releases = ref<any[]>([])
const selectedVersion = ref('')
const loadingReleases = ref(false)

// Step 3 — Deploy
const sshPrivateKey = ref('')
const hostFingerprint = ref('')
const identityVerified = ref(false)
const identityChecking = ref(false)
const identityError = ref('')
const deploymentError = ref('')
let identityGeneration = 0
let disposed = false
watch([host, sshPort, hostFingerprint], () => {
  identityGeneration += 1
  identityVerified.value = false
  identityError.value = ''
}, { flush: 'sync' })
async function verifyIdentity() {
  if (identityChecking.value || disposed) return
  const generation = ++identityGeneration
  identityVerified.value = false
  identityChecking.value = true
  identityError.value = ''
  const target = { host: canonicalizeHost(host.value), port: sshPort.value, fingerprint: hostFingerprint.value.trim() }
  try {
    const resp = await axios.post('/api/v1/admin/media/nodes/ssh/verify', target, { ...auth(), timeout: 15000 })
    if (!disposed && generation === identityGeneration && target.host === canonicalizeHost(host.value) && target.port === sshPort.value && target.fingerprint === hostFingerprint.value.trim()) {
      identityVerified.value = resp.data.verified === true
      if (!identityVerified.value) identityError.value = 'Сервер не подтвердил совпадение отпечатка. Установка не запущена.'
    } else if (!disposed) {
      identityError.value = 'Адрес или отпечаток изменился во время проверки. Повторите проверку для текущего VPS.'
    }
  } catch (err: any) {
    if (disposed) return
    identityError.value = typeof err.response?.data?.detail === 'string' ? err.response.data.detail : 'Не удалось проверить ключ сервера. Проверьте адрес, порт и SHA256-отпечаток.'
  } finally { identityChecking.value = false }
}

const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` } })

/**
 * Canonicalize hostname for UX: trim whitespace, strip trailing dot.
 * Backend is the source of truth for full validation.
 */
function canonicalizeHost(raw: string): string {
  let h = raw.trim()
  if (h.endsWith('.')) h = h.replace(/\.+$/, '')
  return h
}

/**
 * Client-side hostname validation — UX guard, not source of truth.
 * Returns error message or empty string if valid.
 */
function validateHost(raw: string): string {
  const h = raw.trim()
  if (!h) return 'Hostname or IP address is required.'
  if (/^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//.test(h)) return 'Enter a hostname or IP, not a URL.'
  if (/\s/.test(h)) return 'Hostname must not contain spaces.'
  if (h.includes('/')) return 'Enter a hostname or IP, not a path.'
  // Simple port detection for non-IPv6
  if (!h.startsWith('[') && /^.+:\d+$/.test(h) && (h.match(/:/g) || []).length === 1) {
    return 'Enter hostname without port. Specify SSH port separately.'
  }
  return ''
}

const canGoStep2 = computed(() => {
  return nodeName.value.trim() && host.value.trim() && !validateHost(host.value) && Number.isInteger(sshPort.value) && sshPort.value > 0 && sshPort.value <= 65535 && /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}[$]?$/.test(sshUsername.value)
})
const canGoStep3 = computed(() => Boolean(selectedVersion.value))
const fingerprintValid = computed(() => /^SHA256:[A-Za-z0-9+/]{43}=?$/.test(hostFingerprint.value.trim()))
const keyEntered = computed(() => sshPrivateKey.value.trim().length > 50)
const releaseSelected = computed(() => releases.value.some(r => r.version === selectedVersion.value && r.commit))
const deploymentBlockers = computed(() => [
  !canGoStep2.value ? 'Проверьте название узла, адрес VPS, SSH-порт и пользователя на шаге 1.' : '',
  !releaseSelected.value ? 'Выберите доступный релиз на шаге 2.' : '',
  !fingerprintValid.value ? 'Введите полный SHA256-отпечаток сервера из консоли хостера.' : '',
  !keyEntered.value ? 'Вставьте полный приватный SSH-ключ для входа на этот VPS.' : '',
].filter(Boolean))
const canStartDeploy = computed(() => deploymentBlockers.value.length === 0 && !identityChecking.value && !deploying.value)
// Final trust gate: no node writes before successful identity verification.
const canDeploy = computed(() => Boolean(identityVerified.value && deploymentBlockers.value.length === 0))

let releaseGeneration = 0
watch(nodeProfile, () => {
  releaseGeneration += 1
  releases.value = []
  selectedVersion.value = ''
  loadingReleases.value = false
}, {flush:'sync'})
async function loadReleases() {
  const generation = ++releaseGeneration
  const profile = nodeProfile.value
  releases.value = []
  selectedVersion.value = ''
  loadingReleases.value = true
  try {
    const resp = await axios.get('/api/v1/admin/media/node-releases', auth())
    if (disposed || generation !== releaseGeneration || profile !== nodeProfile.value) return
    releases.value = resp.data.filter((r: any) => (r.profiles || ["telegram"]).includes(profile))
    if (releases.value.length > 0) selectedVersion.value = releases.value[releases.value.length - 1].version
  } catch {
    if (!disposed && generation === releaseGeneration) addToast('Failed to load releases', 'error')
  } finally {
    if (!disposed && generation === releaseGeneration) loadingReleases.value = false
  }
}

async function goToStep2() {
  // Canonicalize host before proceeding
  const err = validateHost(host.value)
  if (err) {
    hostError.value = err
    return
  }
  host.value = canonicalizeHost(host.value)
  hostError.value = ''
  if (!(await checkNameConflict()) || disposed) return
  step.value = 2
  await loadReleases()
}

// ── Step 1 name / profile pre-check (0.5.6) ──
// The backend derives node_id from the name; a slug owned by a node of the
// other profile can never be deployed or rebound, so say so on Step 1 instead
// of after SSH trust and key entry. The deploy-time 409 handling below stays
// authoritative; a failed pre-check request never blocks the wizard.
const nameConflict = ref('')
const nameNotice = ref('')
const nameChecking = ref(false)
watch([nodeName, nodeProfile], () => { nameConflict.value = ''; nameNotice.value = '' })
async function checkNameConflict(): Promise<boolean> {
  nameConflict.value = ''
  nameNotice.value = ''
  const slug = nodeSlugFromName(nodeName.value)
  nameChecking.value = true
  try {
    const resp = await axios.get('/api/v1/admin/media/nodes', auth())
    const owner = (Array.isArray(resp.data) ? resp.data : []).find((n: any) => n.node_id === slug)
    if (!owner) return true
    const ownerProfile = owner.profile || 'telegram'
    if (ownerProfile !== nodeProfile.value) {
      nameConflict.value = `Имя «${nodeName.value}» уже занято нодой ${slug} профиля `
        + `${ownerProfile === 'torrent' ? 'Торренты' : 'Telegram'} (${owner.hostname || '—'}). `
        + 'Выберите другое имя: перепривязка не меняет профиль ноды.'
      return false
    }
    nameNotice.value = owner.hostname === canonicalizeHost(host.value)
      ? `Нода ${slug} уже зарегистрирована на этом адресе: установка продолжит её развёртывание.`
      : `Нода ${slug} зарегистрирована на ${owner.hostname || 'другом адресе'}: перед установкой будет предложена перепривязка к новому VPS.`
    return true
  } catch {
    return true
  } finally {
    nameChecking.value = false
  }
}

async function startDeploy() {
  if (!canStartDeploy.value || disposed) return
  deploymentError.value = ''
  rebindOffer.value = null
  if (!identityVerified.value) await verifyIdentity()
  if (disposed || !canDeploy.value || deploying.value) return
  deploying.value = true
  step.value = 4

  try {
    // 1. Create or find node
    let nodeId = ''
    let nodeSlug = ''
    try {
      const canonicalHost = canonicalizeHost(host.value)
      const createResp = await axios.post('/api/v1/admin/media/nodes', {
        name: nodeName.value,
        profile: nodeProfile.value,
        for_provisioning: true,
        cache_l1_max_mb: cacheL1.value,
        cache_l2_max_gb: cacheL2.value,
        region: region.value.trim() || null,
        hostname: canonicalHost,
        // The backend derives the DNS name from the stable node slug + MEDIA_DOMAIN.
      }, auth())
      nodeId = createResp.data.id
      nodeSlug = createResp.data.node_id || nodeId

      // Update SSH info
      await axios.patch(`/api/v1/admin/media/nodes/${nodeId}`, {
        hostname: canonicalHost,
      }, auth())
    } catch (err: any) {
      if (err.response?.status === 409) {
        // The 409 is about the node slug the backend derives from the name, so the
        // owner is matched by slug (whatever its display name), then by profile.
        const slug = nodeSlugFromName(nodeName.value)
        const nodes = await axios.get('/api/v1/admin/media/nodes', auth())
        const sameSlug = nodes.data.find((n: any) => n.node_id === slug)
        const ownerProfile = sameSlug ? (sameSlug.profile || 'telegram') : ''
        if (sameSlug && ownerProfile !== nodeProfile.value) {
          // A rebind never changes the profile: the name belongs to another kind of node.
          startFailed(`Имя «${nodeName.value}» уже занято нодой ${slug} профиля `
            + `${ownerProfile === 'torrent' ? 'Торренты' : 'Telegram'} (${sameSlug.hostname || '—'}). `
            + 'Выберите другое имя.')
          return
        }
        const existing = sameSlug && sameSlug.hostname === canonicalizeHost(host.value) ? sameSlug : null
        if (!existing && sameSlug) {
          // VPS replaced with a new IP: offer an explicit rebind instead of a dead end.
          offerRebind(sameSlug, 'host')
          return
        }
        if (existing) {
          nodeId = existing.id
          nodeSlug = existing.node_id || existing.id
          await axios.patch(`/api/v1/admin/media/nodes/${nodeId}`, {
            cache_l1_max_mb: cacheL1.value,
            cache_l2_max_gb: cacheL2.value,
            ...(region.value.trim() ? { region: region.value.trim() } : {}),
          }, auth())
        } else {
          throw err
        }
      } else {
        throw err
      }
    }

    // 2. Start deployment
    lastNodeRef.value = { id: nodeId, node_id: nodeSlug, hostname: canonicalizeHost(host.value) }
    const selected = releases.value.find((r: any) => r.version === selectedVersion.value)
    const resp = await axios.post(`/api/v1/admin/media/nodes/${nodeId}/deploy`, {
      ssh_private_key: sshPrivateKey.value,
      ssh_host_key_fingerprint: hostFingerprint.value.trim(),
      ssh_port: sshPort.value,
      ssh_username: sshUsername.value,
      target_version: selected?.version || '',
      target_commit: selected?.commit || '',
    }, auth())

    deploymentId.value = resp.data.deployment_id
    deploymentStatus.value = resp.data

    // Clear credential from memory immediately
    sshPrivateKey.value = ''

    // Start polling
    pollInterval = window.setInterval(() => pollDeployment(nodeId), 3000)
  } catch (err: any) {
    const detail = typeof err.response?.data?.detail === 'string' ? err.response.data.detail : ''
    if (err.response?.status === 409 && /identity changed/i.test(detail) && lastNodeRef.value) {
      // Same IP, recreated VPS: the old TOFU pin no longer matches. Offer a rebind.
      offerRebind(lastNodeRef.value, 'pin')
      return
    }
    startFailed(detail || 'Не удалось начать установку. Проверьте данные и повторите попытку.')
  }
}

function startFailed(message: string) {
  sshPrivateKey.value = ''
  deploying.value = false
  deploymentError.value = message
  addToast(message, 'error')
  step.value = 3
}

// Mirrors the backend: node_id = name.lower().replace(" ", "-").
function nodeSlugFromName(name: string): string {
  return name.toLowerCase().split(' ').join('-')
}

// ── Replacement VPS (1 node = 1 expendable VPS) ──
// A node that never went live can be pointed at its replacement VPS: the
// backend resets the stale SSH pin and half-built tunnel, then the deploy runs.
// A node that served traffic is refused by the backend with a clear message
// (remove it as "VPS lost" first).
interface RebindOffer { nodeId: string; confirmId: string; status: string; oldHost: string; newHost: string; reason: 'host' | 'pin' }
const rebindOffer = ref<RebindOffer | null>(null)
const rebinding = ref(false)
const lastNodeRef = ref<any>(null)

function offerRebind(node: any, reason: 'host' | 'pin') {
  rebindOffer.value = {
    nodeId: node.id, confirmId: node.node_id || node.id, status: node.status || '',
    oldHost: node.hostname || '—', newHost: canonicalizeHost(host.value), reason,
  }
  // The key stays only in this open form, as before submission.
  deploying.value = false
  step.value = 3
}

async function confirmRebind() {
  const offer = rebindOffer.value
  if (!offer || rebinding.value) return
  rebinding.value = true
  try {
    await axios.post(`/api/v1/admin/media/nodes/${offer.nodeId}/rebind`, {
      hostname: offer.newHost, confirm_node_id: offer.confirmId,
      ssh_port: sshPort.value, ssh_username: sshUsername.value,
    }, auth())
    addToast(`${nodeName.value}: перепривязана к ${offer.newHost}`, 'success')
    rebindOffer.value = null
    identityVerified.value = false
    await startDeploy()
  } catch (err: any) {
    rebindOffer.value = null
    deploymentError.value = typeof err.response?.data?.detail === 'string'
      ? err.response.data.detail : 'Не удалось перепривязать ноду к новому VPS.'
    addToast(deploymentError.value, 'error')
  } finally {
    rebinding.value = false
  }
}

function cancelRebind() {
  rebindOffer.value = null
  sshPrivateKey.value = ''
}

async function pollDeployment(nodeId: string) {
  try {
    const resp = await axios.get(
      `/api/v1/admin/media/nodes/${nodeId}/deployment`, auth()
    )
    deploymentStatus.value = resp.data

    if (resp.data.status === 'COMPLETED' || resp.data.status === 'FAILED') {
      if (pollInterval) clearInterval(pollInterval)
      deploying.value = false
      if (resp.data.status === 'COMPLETED') {
        step.value = 5
        emit('deployed')
      }
    }
  } catch {
    // polling error — keep trying
  }
}

onUnmounted(() => {
  disposed = true
  releaseGeneration += 1
  identityGeneration += 1
  if (pollInterval) clearInterval(pollInterval)
  sshPrivateKey.value = ''
})

const stageLabels: Record<string, string> = {
  connect: 'SSH Connection',
  preflight: 'System Preflight',
  install_docker: 'Docker Installation',
  provision_dns: 'Cloudflare DNS (DNS Only)',
  issue_tls: 'TLS Certificate (DNS-01)',
  configure_tls: 'Automatic TLS Renewal',
  verify_media_endpoint: 'Public HTTPS / TLS / Health',
  prepare_control_connection: 'Control Connection Setup',
  configure_wireguard_remote: 'WireGuard — Remote',
  configure_wireguard_local: 'WireGuard — Local',
  verify_wireguard: 'WireGuard Verification',
  upload_release: 'Canonical Node Upload',
  configure_node: 'Node Configuration',
  start_node: 'Start Containers',
  register_node: 'Registration',
  verify_health: 'Health Verification',
  finalize: 'Finalize',
}

const allStages = [
  'provision_dns', 'connect', 'preflight', 'install_docker',
  'prepare_control_connection', 'configure_wireguard_remote',
  'configure_wireguard_local', 'verify_wireguard',
  'upload_release', 'configure_node', 'issue_tls', 'start_node', 'configure_tls',
  'register_node', 'verify_health', 'verify_media_endpoint', 'finalize',
]

function stageIcon(stage: string): string {
  const stages = deploymentStatus.value?.stages || {}
  const s = stages[stage]
  if (!s) {
    if (deploymentStatus.value?.current_stage === stage) return '⏳'
    return '○'
  }
  return s.status === 'ok' ? '✓' : '✗'
}

function stageClass(stage: string): string {
  const stages = deploymentStatus.value?.stages || {}
  const s = stages[stage]
  if (!s) {
    if (deploymentStatus.value?.current_stage === stage) return 'stage-active'
    return 'stage-pending'
  }
  return s.status === 'ok' ? 'stage-ok' : 'stage-failed'
}
</script>

<template>
  <div class="wizard-overlay" @click.self="emit('close')">
    <div class="wizard-modal">
      <div class="wizard-header">
        <h2>Add Media Node</h2>
        <button class="wizard-close" @click="emit('close')">×</button>
      </div>

      <div class="wizard-steps">
        <span v-for="s in [1,2,3,4,5]" :key="s"
              :class="['wstep', { active: step === s, done: step > s }]">
          {{ s === 5 ? '✓' : s }}
        </span>
      </div>

      <!-- Step 1: Target -->
      <div v-if="step === 1" class="wizard-body">
        <label v-if="nodeProfile==='telegram'">L1-кэш, МиБ<input v-model.number="cacheL1" type="number" min="0" max="65536" /></label>
        <label v-if="nodeProfile==='telegram'">L2-кэш, ГиБ<input v-model.number="cacheL2" type="number" min="0" max="65536" /></label>
        <MediaVpsGuide v-if="nodeProfile==='telegram'" />
        <h3>Target VPS</h3>
        <label>Назначение VPS
          <select v-model="nodeProfile" aria-label="Назначение VPS"><option value="telegram">Telegram — действующий профиль</option><option value="torrent">Торренты — PRO и администратор</option></select>
        </label>
        <p v-if="nodeProfile==='torrent'" class="form-hint">Отдельный VPS: Media Nginx и torrent-worker со встроенным libtorrent и NVMe-кэшем (kinomap-node ≥ 2.0.0; релизы 1.x ставят TorrServer). Префлайт: ≥ 2 vCPU, ≥ 3 ГиБ RAM (тариф «4 ГБ» проходит), ≥ 15 ГиБ свободного диска. Сразу после установки нода включает безопасный режим Min, а на её странице появятся подсказки Min / Mid / Max под реальное железо. Общий закрытый Jackett устанавливается отдельно и не копируется на каждую ноду. Telegram-сессии и доступ к БД не передаются. Индексаторы настраиваются отдельно; установка сервисов не означает готовность воспроизведения.</p>
        <TorrentVpsGuide v-if="nodeProfile==='torrent'" />
        <label>Node Name
          <input v-model="nodeName" placeholder="media-02" />
          <span v-if="nameConflict" class="field-error" role="alert" data-test="name-conflict">{{ nameConflict }}</span>
        </label>
        <label>Region (optional)
          <input v-model="region" placeholder="Configured node region" />
        </label>
        <label>Host / IP
          <input v-model="host" placeholder="203.0.113.12"
                 @blur="hostError = validateHost(host)" />
          <span v-if="hostError" class="field-error">{{ hostError }}</span>
        </label>
        <label>SSH Port
          <input v-model.number="sshPort" type="number" />
        </label>
        <label>SSH Username
          <input v-model="sshUsername" placeholder="ubuntu" />
        </label>
        <div class="wizard-actions">
          <button @click="emit('close')">Cancel</button>
          <button :disabled="!canGoStep2 || nameChecking || Boolean(nameConflict)" class="btn-primary" @click="goToStep2">{{ nameChecking ? 'Проверяем имя…' : 'Next →' }}</button>
        </div>
      </div>

      <!-- Step 2: Canonical Node -->
      <div v-if="step === 2" class="wizard-body">
        <h3>Canonical Node Version</h3>
        <p v-if="nameNotice" class="form-hint" data-test="name-notice">{{ nameNotice }}</p>
        <div v-if="loadingReleases" class="wiz-loading">Loading releases...</div>
        <div v-else-if="releases.length === 0" class="wiz-empty">
          No releases found. Run <code>scripts/build_node_release.sh</code> first.
        </div>
        <div v-else>
          <label>Version
            <select v-model="selectedVersion">
              <option v-for="r in releases" :key="r.commit" :value="r.version">
                {{ r.version }} ({{ r.commit.slice(0, 8) }})
              </option>
            </select>
          </label>
        </div>
        <p class="wiz-hint">Media URL is derived by the backend from the node ID and MEDIA_DOMAIN.</p>
        <div class="wizard-actions">
          <button @click="step = 1">← Back</button>
          <button :disabled="!canGoStep3" class="btn-primary" @click="step = 3">Next →</button>
        </div>
      </div>

      <!-- Step 3: SSH Key & Deploy -->
      <div v-if="step === 3" class="wizard-body">
        <h3>SSH-доступ и запуск</h3>
        <p class="wiz-hint">Paste the SSH private key for <strong>{{ sshUsername }}@{{ host }}</strong>.
          It is used only for this deployment and never stored.</p>
        <section class="identity-check" aria-label="Проверка ключа сервера">
          <h4>1. Подтвердите личность VPS</h4>
          <p class="wiz-hint">Это ключ самого сервера, а не ваш приватный SSH-ключ. Получите отпечаток через доверенную консоль хостера на этом VPS:</p>
          <pre>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256</pre>
          <label>Доверенный SHA256-отпечаток сервера
            <input v-model="hostFingerprint" placeholder="SHA256:…" spellcheck="false" autocomplete="off" />
          </label>
          <button :disabled="identityChecking || !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(hostFingerprint.trim())" @click="verifyIdentity">
            {{ identityChecking ? 'Проверяем…' : 'Проверить ключ сервера' }}
          </button>
          <p v-if="identityVerified" class="identity-ok" role="status">✓ Ключ сервера подтверждён. Вход по вашему SSH-ключу будет проверен при установке.</p>
          <p v-if="identityError" class="field-error" role="alert">{{ identityError }}</p>
        </section>
        <h4>2. Укажите ключ для входа</h4>
        <section v-if="rebindOffer" class="rebind-offer" role="alertdialog" aria-live="assertive" data-test="rebind-offer">
          <strong v-if="rebindOffer.reason === 'host'">
            Нода «{{ nodeName }}» уже зарегистрирована на старом адресе {{ rebindOffer.oldHost }}<span v-if="rebindOffer.status"> ({{ rebindOffer.status }})</span>.
          </strong>
          <strong v-else>VPS {{ rebindOffer.newHost }} пересоздан: его SSH-ключ не совпадает с запомненным.</strong>
          <p>
            Если это замена VPS для ноды, которая ещё не начинала работать, её можно перепривязать к
            {{ rebindOffer.newHost }}: старый SSH-отпечаток и незавершённый WireGuard-туннель будут сброшены,
            установка продолжится. Ноду, которая уже обслуживала трафик, сначала удалите на странице Media Nodes
            («VPS утерян — удалить без SSH») или выберите другое имя.
          </p>
          <div class="wizard-actions">
            <button :disabled="rebinding" @click="cancelRebind">Отмена</button>
            <button class="btn-primary" data-test="confirm-rebind" :disabled="rebinding" @click="confirmRebind">
              {{ rebinding ? 'Перепривязываем…' : 'Перепривязать и установить' }}
            </button>
          </div>
        </section>
        <p v-if="deploymentError" class="field-error" role="alert">{{ deploymentError }}</p>
        <label>SSH Private Key (PEM)
          <textarea v-model="sshPrivateKey" rows="6" placeholder="-----BEGIN RSA PRIVATE KEY-----
...
-----END RSA PRIVATE KEY-----" spellcheck="false" />
        </label>
        <section id="deployment-readiness" class="deployment-readiness" aria-live="polite" :aria-busy="identityChecking">
          <strong>{{ identityChecking ? 'Проверяем подлинность VPS… Установка ещё не началась.' : 'Готовность к запуску' }}</strong>
          <p :class="{ 'identity-ok': identityVerified }">{{ identityVerified ? '✓ Личность VPS подтверждена' : '○ Личность VPS будет проверена перед установкой' }}</p>
          <p :class="{ 'identity-ok': keyEntered }">{{ keyEntered ? '✓ SSH-ключ введён · доступ проверится при подключении' : '○ Приватный SSH-ключ ещё не введён полностью' }}</p>
          <ul v-if="deploymentBlockers.length" class="readiness-blockers">
            <li v-for="reason in deploymentBlockers" :key="reason">{{ reason }}</li>
          </ul>
          <p v-else-if="!identityChecking">{{ identityVerified ? 'Можно запускать установку.' : 'Нажмите кнопку ниже: сначала проверим ключ сервера. При несовпадении установка не запустится.' }}</p>
        </section>
        <div class="wizard-actions">
          <button :disabled="identityChecking || deploying" @click="step = 2">← Назад</button>
          <button :disabled="!canStartDeploy" :aria-busy="identityChecking" aria-describedby="deployment-readiness" class="btn-primary btn-deploy" @click="startDeploy">
            {{ identityChecking ? 'Проверяем VPS…' : identityVerified ? 'Развернуть Media Node' : 'Проверить VPS и развернуть' }}
          </button>
        </div>
      </div>

      <!-- Step 4: Deployment Progress -->
      <div v-if="step === 4" class="wizard-body">
        <h3>Deploying {{ nodeName }} to {{ host }}</h3>
        <div v-if="deploymentStatus?.status === 'FAILED'" class="deploy-error" role="alert">
          <strong>FAILED</strong> at {{ stageLabels[deploymentStatus.error_stage] || deploymentStatus.error_stage }}
          <p>{{ deploymentStatus.error_reason }}</p>
          <p>Исправьте указанную причину и повторите установку этого узла. Backend и Витрина не переустанавливаются. Для повторной попытки введите SSH-ключ заново.</p>
        </div>
        <div v-if="deploymentStatus?.status === 'FAILED'" class="wizard-actions">
          <button @click="step = 3">← Исправить и повторить</button>
          <button @click="emit('close')">Close</button>
        </div>
        <div class="deploy-stages">
          <div v-for="s in allStages" :key="s" :class="['deploy-stage', stageClass(s)]">
            <span class="stage-icon">{{ stageIcon(s) }}</span>
            <span class="stage-label">{{ stageLabels[s] || s }}</span>
          </div>
        </div>

      </div>

      <!-- Step 5: Success -->
      <div v-if="step === 5" class="wizard-body wizard-success">
        <div class="success-icon">✓</div>
        <h3>{{ nodeName }}</h3>
        <p class="success-status">ACTIVE · HEALTHY</p>
        <p v-if="nodeProfile==='torrent'">Сервисы установлены. Готовность воспроизведения проверяется отдельно: нужны индексаторы, источник и разрешённый поток.</p>
        <p class="success-wg">✓ Control Connection: WireGuard</p>
        <p>Node version: {{ deploymentStatus?.target_version }}</p>
        <p>Commit: {{ deploymentStatus?.target_commit?.slice(0, 12) }}</p>
        <div class="wizard-actions">
          <button class="btn-primary" @click="emit('close')">Done</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.deployment-readiness { margin-top: 20px; padding: 16px; border: 1px solid var(--k-border-strong, var(--ui-border)); border-radius: 10px; background: var(--k-surface, var(--ui-raised)); }
.deployment-readiness p { margin: 10px 0 0; line-height: 1.5; }
.readiness-blockers { margin: 12px 0 0; padding-left: 20px; color: var(--ui-warning, #fbbf24); line-height: 1.6; }
.wizard-modal .btn-deploy:disabled { background: var(--k-surface, var(--ui-raised)); color: var(--k-text-secondary, var(--ui-muted)); border-color: var(--k-border-strong, var(--ui-border)); opacity: .65; box-shadow: none; cursor: not-allowed; }

.wizard-overlay {
  position: fixed; top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(0,0,0,0.6); z-index: 1000;
  display: flex; align-items: center; justify-content: center;
}
.wizard-modal {
  background: var(--k-surface, var(--ui-raised)); border: 1px solid var(--k-border-strong, var(--ui-border));
  border-radius: var(--ui-radius); width: 520px; max-width: 95vw; text-align: left;
  max-height: 90vh; overflow-y: auto; color: var(--k-text-secondary, var(--ui-text));
  box-shadow: 0 8px 32px rgba(0,0,0,0.4);
}
.wizard-header {
  display: flex; justify-content: space-between; align-items: center;
  padding: 20px 24px 12px; border-bottom: 1px solid var(--k-border, var(--ui-border));
}
.wizard-header h2 { margin: 0; font-size: 1.2rem; font-weight: 700; color: var(--k-text, var(--ui-text)); }
.wizard-close {
  background: none; border: none; color: var(--ui-muted); font-size: 1.5rem;
  cursor: pointer; padding: 0 4px;
}
.wizard-steps {
  display: flex; justify-content: center; gap: 12px; padding: 16px 0;
}
.wstep {
  width: 28px; height: 28px; border-radius: 50%; display: flex;
  align-items: center; justify-content: center; font-size: 0.8rem;
  background: var(--ui-raised); color: var(--k-text-muted, var(--ui-link));
}
.wstep.active { background: var(--ui-primary); color: var(--ui-on-primary); }
.wstep.done { background: var(--ui-success-bg); color: white; }
.wizard-body { padding: 0 24px 24px; }
.wizard-body h3 { margin: 0 0 16px; font-size: 1rem; font-weight: 600; color: var(--k-text, var(--ui-text)); }
.wizard-body label {
  display: block; margin-bottom: 12px; font-size: 0.85rem; color: var(--k-text-muted, var(--ui-link)); text-align: left;
}
.wizard-body input, .wizard-body select, .wizard-body textarea {
  width: 100%; margin-top: 4px; padding: 8px 12px; border-radius: var(--ui-radius);
  border: 1px solid var(--k-border-strong, var(--ui-control)); background: var(--k-surface-sunken, var(--ui-bg)); color: var(--k-text, var(--ui-text));
  font-size: 0.9rem; font-family: var(--ui-font); box-sizing: border-box;
}
.wizard-body textarea { font-family:var(--ui-font); font-size: 0.8rem; resize: vertical; }
.wizard-actions {
  display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px;
}
.wizard-actions button {
  padding: 8px 20px; border-radius: var(--ui-radius); border: 1px solid var(--k-border-strong, var(--ui-border));
  background: var(--ui-raised); color: var(--k-text-secondary, var(--ui-text)); cursor: pointer;
  font-size: 0.85rem; font-weight: 600; font-family: var(--ui-font);
}
.btn-primary { background: var(--ui-primary) !important; border-color: var(--ui-control) !important; color: var(--ui-on-primary) !important; }
.btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
.identity-check { border: 1px solid var(--ui-border); padding: 16px; border-radius: 8px; margin-bottom: 16px; }
.identity-check pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.identity-ok { color: var(--ui-success); font-weight: 600; }
.btn-deploy { background: var(--ui-success-bg) !important; border-color: var(--ui-success) !important; }
.wiz-hint { font-size: 0.85rem; color: var(--ui-muted); margin-bottom: 12px; line-height: 1.4; }
.wiz-loading, .wiz-empty { color: var(--ui-muted); font-size: 0.9rem; padding: 12px 0; }
.deploy-stages { display: flex; flex-direction: column; gap: 8px; }
.deploy-stage {
  display: flex; align-items: center; gap: 10px; padding: 8px 12px;
  border-radius: var(--ui-radius); background: var(--k-surface-sunken, var(--ui-bg)); font-size: 0.9rem;
}
.stage-icon { font-size: 1rem; width: 20px; text-align: center; }
.stage-ok { color: var(--ui-success); }
.stage-ok .stage-icon { color: var(--ui-success); }
.stage-failed { color: var(--ui-danger); }
.stage-active { color: var(--ui-warning); }
.stage-active .stage-icon { animation: pulse 1s infinite; }
.stage-pending { color: var(--ui-on-primary); }
@keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }
.deploy-error {
  margin-top: 16px; padding: 12px; background: var(--ui-bg); border: 1px solid var(--ui-danger);
  border-radius: var(--ui-radius); color: var(--ui-danger); font-size: 0.85rem;
}
.deploy-error p { color: var(--ui-secondary); margin: 8px 0 0; }
.wizard-success { text-align: center; padding-top: 20px; }
.success-icon {
  font-size: 3rem; color: var(--ui-success); margin-bottom: 12px;
  width: 64px; height: 64px; border-radius: 50%; background: var(--ui-success-bg);
  display: flex; align-items: center; justify-content: center; margin: 0 auto 16px;
}
.success-status { color: var(--ui-success); font-weight: bold; font-size: 1rem; }
.success-wg { color: var(--ui-link); font-size: 0.9rem; margin-top: 4px; }
.field-error { display: block; color: var(--ui-danger); font-size: 0.8rem; margin-top: 4px; }
.rebind-offer { border: 1px solid var(--ui-warning); padding: 14px 16px; border-radius: 8px; margin: 0 0 14px; line-height: 1.5; }
.rebind-offer p { margin: 8px 0 0; font-size: 0.85rem; color: var(--ui-muted); }
</style>
