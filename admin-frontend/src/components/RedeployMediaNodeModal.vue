<script setup lang="ts">
// 0.4.5 final (TZ 045 resilient nodes): safe in-place Redeploy of an existing
// media node. Same backend contract as the Add wizard
// (POST /api/v1/admin/media/nodes/{id}/deploy), but for a node that already
// exists: no Remove -> Add, no new node row, named volumes (TorrServer cache
// and settings, TLS) and the per-node signing secret stay; the node keeps its
// routing role while the release is replaced. The SSH key is used for this
// deployment only and never stored.
import { ref, computed, onMounted, onUnmounted } from 'vue'
import axios from 'axios'
import { addToast } from '../toast'
import { versionAtLeast } from '../lib/torrentTuning'

const props = defineProps<{
  node: {
    id: string
    node_id: string
    name: string
    hostname: string | null
    status: string
    profile?: string | null
    node_version?: string | null
    node_commit?: string | null
    provisioned?: boolean
    ssh_username?: string | null
    ssh_port?: number | null
    ssh_host_key_fingerprint?: string | null
    deployment_status?: string | null
  }
}>()

const emit = defineEmits<{
  close: []
  redeployed: []
}>()

// Admin session: the HttpOnly cookie + CSRF header (httpClient interceptor drops
// the 'cookie-session' marker). Never send 'Bearer null' when the marker is absent.
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token') || 'cookie-session'}` } })

type Phase = 'form' | 'progress' | 'completed' | 'failed'
const phase = ref<Phase>('form')
const releases = ref<Array<{ version: string; commit: string; profiles?: string[] }>>([])
const loadingReleases = ref(true)
const selectedVersion = ref('')
// 0.4.9: 1.x (TorrServer) -> 2.0.0+ (built-in libtorrent) on a torrent node.
const engineSwitch = computed(() => (props.node.profile || 'telegram') === 'torrent'
  && versionAtLeast(selectedVersion.value, '2.0.0') && !versionAtLeast(props.node.node_version, '2.0.0'))
const sshPrivateKey = ref('')
const hostFingerprint = ref('')
const starting = ref(false)
const formError = ref('')
const deployment = ref<any>(null)
let pollInterval: number | null = null
let disposed = false

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}=?$/
const profile = computed(() => props.node.profile || 'telegram')
const pinned = computed(() => Boolean(props.node.ssh_host_key_fingerprint))
const sshTarget = computed(() => `${props.node.ssh_username || 'root'}@${props.node.hostname || '—'}:${props.node.ssh_port || 22}`)
const inProgress = computed(() => props.node.deployment_status === 'DEPLOYING')
const selected = computed(() => releases.value.find(r => r.version === selectedVersion.value) || null)

const blockers = computed(() => {
  const out: string[] = []
  if (!props.node.provisioned) out.push('Нода ещё не установлена: используйте мастер «Add Node».')
  if (!props.node.hostname) out.push('У ноды нет адреса хоста.')
  if (inProgress.value) out.push('Развёртывание этой ноды уже идёт.')
  if (!selected.value) out.push('Выберите релиз ноды.')
  if (!sshPrivateKey.value.trim()) out.push('Вставьте SSH-ключ (используется только для этого обновления).')
  if (!pinned.value && !FINGERPRINT.test(hostFingerprint.value.trim())) out.push('Укажите отпечаток SSH-ключа хоста (SHA256:…).')
  return out
})
const canStart = computed(() => blockers.value.length === 0 && !starting.value)

async function loadReleases() {
  loadingReleases.value = true
  try {
    const resp = await axios.get('/api/v1/admin/media/node-releases', auth())
    if (disposed) return
    const list = Array.isArray(resp.data) ? resp.data : []
    releases.value = list.filter((r: any) => (r.profiles || ['telegram']).includes(profile.value))
    const latest = releases.value.length ? releases.value[releases.value.length - 1].version : ''
    selectedVersion.value = latest
  } catch {
    if (!disposed) addToast('Failed to load releases', 'error')
  } finally {
    if (!disposed) loadingReleases.value = false
  }
}

async function startRedeploy() {
  formError.value = ''
  if (!canStart.value) return
  starting.value = true
  const payload: Record<string, unknown> = {
    ssh_private_key: sshPrivateKey.value,
    target_version: selected.value?.version || '',
    target_commit: selected.value?.commit || '',
    rotate_signing_secret: false,
  }
  if (!pinned.value) payload.ssh_host_key_fingerprint = hostFingerprint.value.trim()
  try {
    const resp = await axios.post(`/api/v1/admin/media/nodes/${props.node.id}/deploy`, payload, auth())
    deployment.value = resp.data
    phase.value = 'progress'
    pollInterval = window.setInterval(pollDeployment, 3000)
  } catch (err: any) {
    const detail = err?.response?.data?.detail
    formError.value = typeof detail === 'string' && detail ? detail : 'Не удалось начать обновление ноды. Проверьте данные и повторите попытку.'
    addToast(formError.value, 'error')
  } finally {
    sshPrivateKey.value = ''   // never kept in memory after the request
    starting.value = false
  }
}

async function pollDeployment() {
  try {
    const resp = await axios.get(`/api/v1/admin/media/nodes/${props.node.id}/deployment`, auth())
    if (disposed) return
    deployment.value = resp.data
    if (resp.data?.status === 'COMPLETED' || resp.data?.status === 'FAILED') {
      if (pollInterval) clearInterval(pollInterval)
      pollInterval = null
      phase.value = resp.data.status === 'COMPLETED' ? 'completed' : 'failed'
      if (phase.value === 'completed') emit('redeployed')
    }
  } catch {
    // transient polling error: keep trying
  }
}

function retry() {
  phase.value = 'form'
  deployment.value = null
}

const stageLabels: Record<string, string> = {
  provision_dns: 'Cloudflare DNS', connect: 'SSH Connection', preflight: 'System Preflight',
  install_docker: 'Docker', prepare_control_connection: 'Control Connection',
  configure_wireguard_remote: 'WireGuard — Remote', configure_wireguard_local: 'WireGuard — Local',
  verify_wireguard: 'WireGuard Verification', upload_release: 'Release Upload',
  configure_node: 'Node Configuration', issue_tls: 'TLS Certificate', start_node: 'Start Containers',
  configure_tls: 'TLS Renewal', register_node: 'Registration', verify_health: 'Health Verification',
  verify_media_endpoint: 'Public HTTPS / Health', finalize: 'Finalize',
}
const stageOrder = Object.keys(stageLabels)
function stageMark(stage: string): string {
  const s = deployment.value?.stages?.[stage]
  if (!s) return deployment.value?.current_stage === stage ? '⏳' : '○'
  return s.status === 'ok' ? '✓' : '✗'
}

onMounted(loadReleases)
onUnmounted(() => {
  disposed = true
  if (pollInterval) clearInterval(pollInterval)
  sshPrivateKey.value = ''
})

defineExpose({ phase, blockers, startRedeploy, pollDeployment, selectedVersion, sshPrivateKey, hostFingerprint })
</script>

<template>
  <div class="rd-overlay" @click.self="phase !== 'progress' && emit('close')">
    <div class="rd-modal" role="dialog" aria-modal="true" aria-labelledby="rd-title" data-test="redeploy-modal">
      <h2 id="rd-title" class="rd-title">Redeploy {{ node.name }}</h2>

      <template v-if="phase === 'form'">
        <p class="rd-text" data-test="redeploy-safety">
          Обновление на месте: контейнеры ноды перезапускаются из выбранного релиза.
          Нода не удаляется и не добавляется заново, тома (кэш и настройки TorrServer, TLS)
          и ключ подписи сохраняются, подготовленные тайтлы продолжают работать.
        </p>
        <p v-if="engineSwitch" class="rd-text" data-test="redeploy-libtorrent-switch">
          Переход на kinomap-node {{ selectedVersion }}: TorrServer заменяется встроенным движком libtorrent с NVMe-кэшем.
          Контейнер, образ и тома TorrServer удаляются, его кэш не переносится — новый кэш наполняется при просмотрах.
          После деплоя на странице ноды появятся ресурсы и подсказки Min / Mid / Max; нода стартует в безопасном режиме Min.
        </p>
        <dl class="rd-facts">
          <dt>SSH</dt><dd data-test="redeploy-ssh">{{ sshTarget }}</dd>
          <dt>Ключ хоста</dt>
          <dd v-if="pinned" data-test="redeploy-pin">закреплён · {{ node.ssh_host_key_fingerprint }}</dd>
          <dd v-else><input v-model="hostFingerprint" class="rd-input" placeholder="SHA256:…" autocomplete="off" /></dd>
          <dt>Сейчас</dt><dd>{{ node.node_version || '—' }} <span v-if="node.node_commit">({{ node.node_commit.slice(0, 8) }})</span></dd>
        </dl>
        <label class="rd-label">Релиз
          <select v-model="selectedVersion" class="rd-input" :disabled="loadingReleases">
            <option v-for="r in releases" :key="r.version" :value="r.version">{{ r.version }} · {{ r.commit.slice(0, 8) }}</option>
          </select>
        </label>
        <label class="rd-label">SSH private key
          <textarea v-model="sshPrivateKey" class="rd-input rd-key" rows="5" spellcheck="false" autocomplete="off"
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
        </label>
        <p class="rd-hint">Ключ используется только для этого обновления и нигде не сохраняется.</p>
        <ul v-if="blockers.length" class="rd-blockers" data-test="redeploy-blockers">
          <li v-for="b in blockers" :key="b">{{ b }}</li>
        </ul>
        <p v-if="formError" class="rd-error" role="alert">{{ formError }}</p>
        <div class="rd-actions">
          <button class="rd-btn rd-btn-sec" @click="emit('close')">Cancel</button>
          <button class="rd-btn rd-btn-pri" :disabled="!canStart" data-test="redeploy-start" @click="startRedeploy">Redeploy</button>
        </div>
      </template>

      <template v-else>
        <p v-if="phase === 'progress'" class="rd-text" aria-live="polite">Обновление идёт… нода остаётся в работе.</p>
        <p v-if="phase === 'completed'" class="rd-ok" data-test="redeploy-done">
          ✓ Готово: {{ deployment?.target_version }} ({{ (deployment?.target_commit || '').slice(0, 12) }}). Кэш и настройки сохранены.
        </p>
        <div v-if="phase === 'failed'" class="rd-error" role="alert" data-test="redeploy-failed">
          <strong>FAILED</strong> at {{ stageLabels[deployment?.error_stage] || deployment?.error_stage }}
          <p>{{ deployment?.error_reason }}</p>
          <p>Нода не удалена и не выведена из работы. Исправьте причину и повторите Redeploy (SSH-ключ нужно ввести заново).</p>
        </div>
        <div class="rd-stages">
          <div v-for="s in stageOrder" :key="s" class="rd-stage">
            <span class="rd-mark">{{ stageMark(s) }}</span><span>{{ stageLabels[s] }}</span>
          </div>
        </div>
        <div class="rd-actions">
          <button v-if="phase === 'failed'" class="rd-btn rd-btn-sec" @click="retry">← Повторить</button>
          <button class="rd-btn rd-btn-pri" :disabled="phase === 'progress'" @click="emit('close')">Close</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.rd-overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55); display: flex; align-items: center; justify-content: center; z-index: 1000; }
.rd-modal { background: var(--ui-surface, var(--k-surface, #1c1f26)); color: var(--ui-text, var(--k-text, #e8e8e8)); border-radius: 12px; padding: 1.5rem; width: min(560px, 94vw); max-height: 90vh; overflow-y: auto; text-align: left; }
.rd-title { margin: 0 0 0.75rem; font-size: 1.2rem; }
.rd-text { margin: 0 0 0.9rem; line-height: 1.45; }
.rd-facts { display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 0.8rem; margin: 0 0 0.9rem; font-size: 0.9rem; }
.rd-facts dt { opacity: 0.7; }
.rd-facts dd { margin: 0; word-break: break-all; }
.rd-label { display: flex; flex-direction: column; gap: 0.3rem; margin-bottom: 0.7rem; font-size: 0.9rem; }
.rd-input { width: 100%; box-sizing: border-box; padding: 0.45rem 0.55rem; border-radius: 6px; border: 1px solid var(--ui-border, #3a3f4b); background: var(--ui-input, #12141a); color: inherit; }
.rd-key { font-family: monospace; font-size: 0.8rem; }
.rd-hint { font-size: 0.8rem; opacity: 0.7; margin: 0 0 0.6rem; }
.rd-blockers { margin: 0 0 0.6rem; padding-left: 1.1rem; font-size: 0.85rem; color: var(--ui-warning, #e0b050); }
.rd-error { color: var(--ui-danger, #e06060); margin: 0 0 0.6rem; }
.rd-ok { color: var(--ui-success, #5fc77a); margin: 0 0 0.6rem; }
.rd-stages { display: grid; grid-template-columns: 1fr 1fr; gap: 0.25rem 1rem; font-size: 0.85rem; margin: 0.6rem 0; }
.rd-mark { display: inline-block; width: 1.3rem; }
.rd-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 1rem; }
.rd-btn { padding: 0.45rem 1rem; border-radius: 6px; border: 1px solid transparent; cursor: pointer; }
.rd-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.rd-btn-sec { background: transparent; border-color: var(--ui-border, #3a3f4b); color: inherit; }
.rd-btn-pri { background: var(--ui-accent, #3b82f6); color: #fff; }
</style>
