<script setup lang="ts">
import { ref, computed, onUnmounted } from 'vue'
import axios from 'axios'
import { addToast } from '../toast'

const props = defineProps<{
  node: {
    id: string
    node_id: string
    name: string
    hostname: string | null
    status: string
    provisioned?: boolean
  }
}>()

const emit = defineEmits<{
  close: []
  removed: []
}>()

const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` } })

// ── State Machine ──
// lost_vps: expendable node (1 node = 1 VPS) whose VPS was destroyed or
// recreated — the Control Plane forgets it without any SSH to the old address.
type Phase = 'precheck' | 'confirm' | 'ssh_key' | 'lost_vps' | 'progress' | 'completed' | 'failed' | 'not_found' | 'status_unavailable'
const phase = ref<Phase>('precheck')

// ── Precheck ──
interface PrecheckResult {
  node_id: string; node_name: string; hostname: string | null
  status: string; provisioned: boolean; requires_ssh: boolean; safe_to_remove: boolean
  active_streams: number; active_playback_sessions: number
  assigned_telegram_sessions: number; pending_deployments: number
  warnings: string[]; blockers: string[]
  profile?: string; enabled?: boolean; classification?: string
  recommended_mode?: 'standard' | 'control_plane'
  control_plane_removal_available?: boolean
  control_plane_removal_blockers?: string[]
  control_plane_removal_warnings?: string[]
  requires_live_traffic_ack?: boolean
  heartbeat_age_seconds?: number | null
}
const precheck = ref<PrecheckResult | null>(null)
const precheckLoading = ref(true)
const precheckError = ref<string | null>(null)
const recheckKey = ref('')
const recheckingIdentity = ref(false)
const identityRecheck = ref<{ status: string; reason: string; lifecycle_state: string; remote_state: Record<string, unknown> } | null>(null)

// The backend classification, not the provisioned flag, determines SSH access.
const needsSsh = computed(() => precheck.value?.requires_ssh === true)

// ── VPS lost (control-plane removal, never SSH) ──
const removalMode = ref<'standard' | 'control_plane'>('standard')
const vpsLostConfirmed = ref(false)
const liveTrafficAck = ref(false)
const confirmNodeId = ref('')
const disabling = ref(false)
const lostVpsAvailable = computed(() => precheck.value?.control_plane_removal_available === true)
const lostVpsRecommended = computed(() => precheck.value?.recommended_mode === 'control_plane')
const lostVpsBlockers = computed(() => precheck.value?.control_plane_removal_blockers || [])
const needsLiveAck = computed(() => precheck.value?.requires_live_traffic_ack === true)
const canForget = computed(() =>
  lostVpsAvailable.value && vpsLostConfirmed.value &&
  confirmNodeId.value.trim() === props.node.node_id &&
  (!needsLiveAck.value || liveTrafficAck.value)
)
const silenceText = computed(() => {
  const age = precheck.value?.heartbeat_age_seconds
  if (age === null || age === undefined) return 'нода ни разу не присылала heartbeat'
  if (age < 120) return `последний heartbeat ${Math.round(age)} с назад`
  if (age < 7200) return `нода молчит ${Math.round(age / 60)} мин`
  return `нода молчит ${Math.round(age / 3600)} ч`
})

const openLostVps = async () => {
  vpsLostConfirmed.value = false
  liveTrafficAck.value = false
  confirmNodeId.value = ''
  if (!precheck.value) await runPrecheck()
  phase.value = 'lost_vps'
}

// The live-traffic guard asks to stop routing first; offer it in place.
const disableNode = async () => {
  disabling.value = true
  try {
    await axios.post(`/api/v1/admin/media/nodes/${props.node.id}/disable`, {}, auth())
    addToast(`${props.node.name}: excluded from routing`, 'success')
    await runPrecheck()
    phase.value = 'lost_vps'
  } catch (err: any) {
    addToast(err.response?.data?.detail || 'Failed to disable the node', 'error')
  } finally {
    disabling.value = false
  }
}

const runPrecheck = async () => {
  precheckLoading.value = true
  precheckError.value = null
  try {
    const resp = await axios.post(
      `/api/v1/admin/media/nodes/${props.node.id}/remove/precheck`, {}, auth()
    )
    precheck.value = resp.data
    if (resp.data.safe_to_remove && phase.value === 'precheck') {
      phase.value = 'confirm'
    }
  } catch (err: any) {
    precheckError.value = err.response?.data?.detail || 'Precheck failed'
  } finally {
    precheckLoading.value = false
  }
}

// This is deliberately not another DB-only precheck.  It asks the backend to
// open SSH and inspect the host key plus NODE_ID, without changing the VPS.
const runIdentityRecheck = async () => {
  if (!recheckKey.value.trim()) {
    addToast('Provide the SSH private key to perform remote identity Re-check.', 'error')
    return
  }
  recheckingIdentity.value = true
  identityRecheck.value = null
  try {
    const resp = await axios.post(
      `/api/v1/admin/media/nodes/${props.node.id}/identity/recheck`,
      { ssh_private_key: recheckKey.value }, auth(),
    )
    identityRecheck.value = resp.data
    // Do not retain credential after the request.  A verified identity is
    // persisted by the backend only after NODE_ID proof, so the next precheck
    // can select the normal protected removal path.
    recheckKey.value = ''
    if (resp.data.status === 'verified') {
      addToast('Remote identity verified. Refreshing the cleanup precheck…', 'success')
      await runPrecheck()
    } else {
      addToast(`Remote identity result: ${resp.data.status}`, 'error')
    }
  } catch (err: any) {
    identityRecheck.value = {
      status: 'unreachable', lifecycle_state: 'unknown', remote_state: {},
      reason: err.response?.data?.detail || 'Remote identity Re-check failed',
    }
  } finally {
    recheckingIdentity.value = false
  }
}

// ── SSH Key ──
const sshKey = ref('')
const submitting = ref(false)

// ── Progress ──
const operationId = ref<string | null>(null)
const removalStatus = ref<string>('')
const currentStage = ref<string | null>(null)
const stages = ref<Record<string, { status: string; message?: string }>>({})
const errorStage = ref<string | null>(null)
const errorReason = ref<string | null>(null)
const pollError = ref<string | null>(null)
let consecutivePollErrors = 0
const maxPollErrors = 5
let pollInterval: number | null = null
let autoCloseTimer: number | null = null

const isUncertain = computed(() =>
  errorStage.value === 'verify_identity' &&
  errorReason.value?.includes('identity could not be verified')
)

const stageLabels: Record<string, string> = {
  connect: '🔌 SSH Connect',
  verify_identity: '🔍 Verify Identity',
  stop_services: '⏹ Stop Services',
  remove_containers: '🗑 Remove Containers',
  remove_volumes: '💾 Remove Volumes',
  remove_images: '🖼 Remove Images',
  remove_docker: '🐳 Remove Provisioned Docker',
  remove_wireguard: '🔒 Remove WireGuard',
  remove_config: '📁 Remove Config',
  remove_tls: '🔒 Remove TLS Certificate and Renewal Hooks',
  remove_dns: 'Remove Media DNS Records',
  verify_clean: '✅ Verify Clean',
  control_plane_cleanup: '🧹 Control Plane Cleanup',
}

// A resumed operation does not know its mode: the journal tells it.
const lostMode = computed(() =>
  removalMode.value === 'control_plane' ||
  (stages.value.verify_identity?.message || '').startsWith('VPS_LOST')
)
const LOST_VPS_STAGES = ['remove_wireguard', 'remove_dns', 'control_plane_cleanup']
const stageLabel = (stage: string): string =>
  lostMode.value && stage === 'remove_wireguard'
    ? '🔒 Remove WireGuard peer on VPS 1 (wg0)'
    : stageLabels[stage] || stage

const orderedStages = [
  'connect', 'verify_identity', 'stop_services', 'remove_containers',
  'remove_volumes', 'remove_images', 'remove_wireguard', 'remove_config', 'remove_tls', 'remove_docker',
  'verify_clean', 'remove_dns', 'control_plane_cleanup',
]
// Remote stages of a lost VPS are journaled as skipped (VPS_LOST); show only
// what the Control Plane actually does.
const visibleStages = computed(() => lostMode.value ? LOST_VPS_STAGES : orderedStages)

const stageIcon = (stage: string): string => {
  const s = stages.value[stage]
  if (!s) return currentStage.value === stage ? '⏳' : '⬜'
  if (s.status === 'ok') return '✅'
  if (s.status === 'failed') return '❌'
  if (s.status === 'skipped') return '⏭'
  return '⬜'
}

const stageClass = (stage: string): string => {
  const s = stages.value[stage]
  if (!s) return currentStage.value === stage ? 'rm-stage-active' : ''
  if (s.status === 'ok') return 'rm-stage-ok'
  if (s.status === 'failed') return 'rm-stage-fail'
  if (s.status === 'skipped') return 'rm-stage-skip'
  return ''
}

const startRemoval = async (mode: 'standard' | 'control_plane' = 'standard') => {
  submitting.value = true
  removalMode.value = mode
  const body = mode === 'control_plane'
    ? {
        mode, confirm_node_id: confirmNodeId.value.trim(), vps_lost_confirmed: vpsLostConfirmed.value,
        acknowledge_live_traffic: liveTrafficAck.value,
      }
    : { ssh_private_key: sshKey.value || '' }
  try {
    const resp = await axios.post(
      `/api/v1/admin/media/nodes/${props.node.id}/remove`,
      body,
      auth()
    )
    operationId.value = resp.data.operation_id
    localStorage.setItem(`node-removal:${props.node.id}`, resp.data.operation_id)
    localStorage.setItem(`node-removal-target:${props.node.id}`, JSON.stringify({
      id: props.node.id, node_id: props.node.node_id, name: props.node.name,
      hostname: props.node.hostname, status: props.node.status,
    }))
    phase.value = 'progress'
    // Clear SSH key from memory immediately
    sshKey.value = ''
    startPolling()
  } catch (err: any) {
    const detail = err.response?.data?.detail || 'Failed to start removal'
    if (mode === 'control_plane') {
      // Guards are re-evaluated server-side: show why and refresh the facts.
      addToast(detail, 'error')
      await runPrecheck()
      phase.value = 'lost_vps'
      return
    }
    // Check if this is an UNCERTAIN error from the backend classification
    if (err.response?.status === 409 && detail.includes('identity could not be verified')) {
      addToast('Remote identity uncertain: ' + detail, 'error')
      // Show as failed phase with the uncertain explanation
      errorStage.value = 'verify_identity'
      errorReason.value = detail
      removalStatus.value = 'DECOMMISSION_FAILED'
      phase.value = 'failed'
    } else {
      addToast(detail, 'error')
    }
  } finally {
    submitting.value = false
  }
}

const pollStatus = async () => {
  if (!operationId.value) return
  try {
    const resp = await axios.get(
      `/api/v1/admin/media/nodes/${operationId.value}/removal`, auth()
    )
    pollError.value = null
    consecutivePollErrors = 0
    removalStatus.value = resp.data.status
    currentStage.value = resp.data.current_stage
    stages.value = resp.data.stages || {}
    errorStage.value = resp.data.error_stage
    errorReason.value = resp.data.error_reason

    if (resp.data.status === 'COMPLETED') {
      phase.value = 'completed'
      stopPolling()
      // Auto-close after 1.5s so user sees success flash, then list refreshes
      autoCloseTimer = window.setTimeout(() => {
        localStorage.removeItem(`node-removal:${props.node.id}`)
        localStorage.removeItem(`node-removal-target:${props.node.id}`)
        emit('removed')
        emit('close')
      }, 1500)
    } else if (resp.data.status === 'DECOMMISSION_FAILED') {
      phase.value = 'failed'
      stopPolling()
    }
  } catch (err: any) {
    if (err.response?.status === 404) {
      errorStage.value = currentStage.value
      errorReason.value = 'Removal operation not found. Refresh or contact an administrator.'
      phase.value = 'not_found'
      stopPolling()
    } else {
      // Network/API errors are transient: keep polling but show an explicit warning.
      pollError.value = 'Cannot reach removal status API. Retrying…'
      if (++consecutivePollErrors >= maxPollErrors) {
        phase.value = 'status_unavailable'
        stopPolling()
      }
    }
  }
}

const startPolling = () => {
  consecutivePollErrors = 0
  pollInterval = window.setInterval(pollStatus, 2000)
  pollStatus()
}

const stopPolling = () => {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null }
  if (autoCloseTimer) { clearTimeout(autoCloseTimer); autoCloseTimer = null }
}

const retryRemoval = () => {
  localStorage.removeItem(`node-removal:${props.node.id}`)
  localStorage.removeItem(`node-removal-target:${props.node.id}`)
  operationId.value = null
  precheck.value = null
  const wasLost = lostMode.value
  removalMode.value = 'standard'
  stages.value = {}
  phase.value = 'precheck'
  if (wasLost) {
    // Same operator declaration, same path: re-confirm and retry without SSH.
    runPrecheck().then(() => openLostVps())
  } else {
    runPrecheck()
  }
}

const switchToLostVps = () => {
  localStorage.removeItem(`node-removal:${props.node.id}`)
  localStorage.removeItem(`node-removal-target:${props.node.id}`)
  operationId.value = null
  precheck.value = null
  stages.value = {}
  phase.value = 'precheck'
  runPrecheck().then(() => openLostVps())
}

const goToConfirm = () => {
  // If not provisioned, skip SSH key step and submit directly
  if (!needsSsh.value) {
    startRemoval()
  } else {
    phase.value = 'ssh_key'
  }
}

const handleClose = () => {
  sshKey.value = ''
  recheckKey.value = ''
  confirmNodeId.value = ''
  stopPolling()
  if (phase.value === 'completed') {
    localStorage.removeItem(`node-removal:${props.node.id}`)
    localStorage.removeItem(`node-removal-target:${props.node.id}`)
    emit('removed')
  }
  emit('close')
}

// Resume the specific operation, even if the registration has been deleted.
const previousOperation = localStorage.getItem(`node-removal:${props.node.id}`)
if (previousOperation) {
  operationId.value = previousOperation
  phase.value = 'progress'
  startPolling()
} else {
  runPrecheck()
}

onUnmounted(() => {
  sshKey.value = ''
  stopPolling() // also clears autoCloseTimer
})
</script>

<template>
  <div class="rm-overlay" @click.self="handleClose">
    <div class="rm-modal">
      <!-- ── Header ── -->
      <div class="rm-header">
        <h2 class="rm-title">
          <span v-if="phase === 'completed'">✅</span>
          <span v-else-if="phase === 'failed'">❌</span>
          <span v-else>🗑</span>
          Remove Media Node
        </h2>
        <button class="rm-close" @click="handleClose">✕</button>
      </div>

      <div class="rm-node-info">
        <span class="rm-node-name">{{ node.name }}</span>
        <span class="rm-node-host" v-if="node.hostname">{{ node.hostname }}</span>
        <span class="rm-node-id">{{ node.node_id }}</span>
      </div>

      <!-- ── Phase: Precheck Loading ── -->
      <div v-if="phase === 'precheck' && precheckLoading" class="rm-loading">
        <div class="rm-spinner"></div>
        Running safety precheck...
      </div>

      <!-- ── Phase: Precheck Error ── -->
      <div v-if="phase === 'precheck' && precheckError" class="rm-error-box">
        <p>{{ precheckError }}</p>
        <button class="rm-btn-sec" @click="runPrecheck">Retry</button>
      </div>

      <!-- ── Phase: Precheck Result (with blockers) ── -->
      <div v-if="phase === 'precheck' && precheck && !precheck.safe_to_remove" class="rm-precheck">
        <div class="rm-blockers" v-if="precheck.blockers.length">
          <h3 class="rm-section-title rm-danger">⛔ Removal Blocked</h3>
          <ul>
            <li v-for="b in precheck.blockers" :key="b">{{ b }}</li>
          </ul>
        </div>
        <div class="rm-warnings" v-if="precheck.warnings.length">
          <h3 class="rm-section-title rm-warn">⚠ Warnings</h3>
          <ul>
            <li v-for="w in precheck.warnings" :key="w">{{ w }}</li>
          </ul>
        </div>
        <div class="rm-identity-recheck">
          <h3 class="rm-section-title">Remote identity Re-check</h3>
          <p>Uses SSH to verify the host key and KINOSOTA NODE_ID, then reports containers, WireGuard, TLS and deployment residue. It does not modify the VPS.</p>
          <textarea v-model="recheckKey" class="rm-ssh-input" rows="5"
            placeholder="SSH private key (used once; never stored)"></textarea>
          <p v-if="identityRecheck" :class="identityRecheck.status === 'verified' ? 'rm-success' : 'rm-danger'">
            <strong>{{ identityRecheck.status }}</strong>: {{ identityRecheck.reason }}
          </p>
          <button class="rm-btn-sec" :disabled="recheckingIdentity || !recheckKey.trim()" @click="runIdentityRecheck">
            {{ recheckingIdentity ? 'Checking remote identity…' : 'Re-check remote identity' }}
          </button>
        </div>
        <div v-if="lostVpsAvailable" class="rm-lost-offer" data-test="lost-vps-offer">
          <h3 class="rm-section-title">💀 VPS уничтожен или пересоздан?</h3>
          <p>
            Расходную ноду можно забыть без SSH на старый адрес ({{ silenceText }}): Control Plane сам снимет
            WireGuard-peer на wg0, DNS, секрет и все ссылки на ноду.
          </p>
          <button class="rm-btn-danger" data-test="open-lost-vps" @click="openLostVps">VPS утерян — удалить без SSH</button>
        </div>
        <div class="rm-actions">
          <button class="rm-btn-sec" @click="handleClose">Close</button>
          <button class="rm-btn-sec" @click="runPrecheck">Re-check</button>
        </div>
      </div>

      <!-- ── Phase: Confirm ── -->
      <div v-if="phase === 'confirm' && precheck" class="rm-confirm">
        <div class="rm-warnings" v-if="precheck.warnings.length">
          <h3 class="rm-section-title rm-warn">⚠ Warnings</h3>
          <ul>
            <li v-for="w in precheck.warnings" :key="w">{{ w }}</li>
          </ul>
        </div>

        <div class="rm-summary">
          <h3 class="rm-section-title">Precheck Summary</h3>
          <div class="rm-summary-grid">
            <div class="rm-sum-item"><span>Status</span><span>{{ precheck.status }}</span></div>
            <div class="rm-sum-item">
              <span>Removal Path</span>
              <span v-if="needsSsh">🔒 VPS decommission (SSH required)</span>
              <span v-else class="rm-db-only">⚡ DB-only cleanup (no SSH needed)</span>
            </div>
            <div class="rm-sum-item"><span>Active Streams</span><span>{{ precheck.active_streams }}</span></div>
            <div class="rm-sum-item"><span>Telegram Sessions</span><span>{{ precheck.assigned_telegram_sessions }} (will be detached)</span></div>
          </div>
        </div>

        <div class="rm-destructive-warn" v-if="needsSsh">
          <strong>⚠ This will clean the Media Node provisioning resources on {{ node.hostname }}.</strong>
          <p>Node-owned resources will be removed from the VPS. For pre-release deployments this includes Docker installed during provisioning.</p>
          <p>Telegram sessions, movies, sources, and user data will NOT be affected.</p>
        </div>
        <div class="rm-info-box" v-else>
          <strong>ℹ This node was never provisioned on a remote VPS.</strong>
          <p>Only Control Plane records will be cleaned up. No VPS access is needed.</p>
          <p>Telegram sessions, movies, sources, and user data will NOT be affected.</p>
        </div>

        <div v-if="needsSsh && lostVpsAvailable" class="rm-lost-offer" :class="{ 'rm-lost-recommended': lostVpsRecommended }"
          data-test="lost-vps-offer">
          <strong v-if="lostVpsRecommended">💀 Похоже, VPS уже нет: {{ silenceText }}.</strong>
          <strong v-else>VPS уничтожен или пересоздан с новым IP?</strong>
          <p>SSH на старый адрес будет только ждать таймаутов. Удалите ноду без SSH — Control Plane очистит всё на своей стороне.</p>
          <button class="rm-btn-sec" data-test="open-lost-vps" @click="openLostVps">VPS утерян — удалить без SSH</button>
        </div>

        <div class="rm-actions">
          <button class="rm-btn-sec" @click="handleClose">Cancel</button>
          <button class="rm-btn-danger" @click="goToConfirm">
            {{ needsSsh ? 'Proceed to Decommission' : '⚡ Remove (DB-only)' }}
          </button>
        </div>
      </div>

      <!-- ── Phase: VPS lost (control-plane removal, no SSH) ── -->
      <div v-if="phase === 'lost_vps' && precheck" class="rm-lost" data-test="lost-vps">
        <h3 class="rm-section-title">💀 Удаление без SSH: VPS утерян</h3>
        <p class="rm-ssh-info">
          Старый адрес <strong>{{ node.hostname || '—' }}</strong> не будет затронут ни одним подключением.
          Control Plane выполнит и проверит:
        </p>
        <ul class="rm-lost-list">
          <li>снимет WireGuard-peer и маршрут ноды с <code>wg0</code> на VPS 1;</li>
          <li>удалит DNS-записи ноды в Cloudflare и отзовёт её секрет;</li>
          <li>вернёт Telegram-сессии в свободный пул, закроет playback-сессии ноды, очистит intro-кэш и торрент-верификации;</li>
          <li>сохранит историю деплоев и аудит.</li>
        </ul>
        <p class="rm-muted-note">Если старый VPS всё-таки жив, его содержимое останется на нём — уничтожьте сервер у провайдера.</p>

        <div class="rm-blockers" v-if="lostVpsBlockers.length" data-test="lost-vps-blockers">
          <h3 class="rm-section-title rm-danger">⛔ Нельзя забыть ноду сейчас</h3>
          <ul><li v-for="b in lostVpsBlockers" :key="b">{{ b }}</li></ul>
          <button v-if="precheck.enabled" class="rm-btn-sec" data-test="disable-node" :disabled="disabling" @click="disableNode">
            {{ disabling ? 'Отключаю…' : 'Отключить ноду (убрать из маршрутизации)' }}
          </button>
        </div>
        <div class="rm-warnings" v-if="precheck.control_plane_removal_warnings?.length">
          <ul><li v-for="w in precheck.control_plane_removal_warnings" :key="w">{{ w }}</li></ul>
        </div>

        <template v-if="lostVpsAvailable">
          <label class="rm-check">
            <input type="checkbox" v-model="vpsLostConfirmed" data-test="vps-lost-confirm" />
            Подтверждаю: VPS этой ноды уничтожен или пересоздан, нода больше не нужна.
          </label>
          <label v-if="needsLiveAck" class="rm-check rm-danger">
            <input type="checkbox" v-model="liveTrafficAck" data-test="live-traffic-ack" />
            Нода ещё выглядит живой — принудительно оборвать её трафик.
          </label>
          <label class="rm-confirm-id">
            Введите <code>{{ node.node_id }}</code> для подтверждения
            <input v-model="confirmNodeId" class="rm-text-input" data-test="confirm-node-id" autocomplete="off" spellcheck="false" />
          </label>
        </template>

        <div class="rm-actions">
          <button class="rm-btn-sec" @click="phase = precheck.safe_to_remove ? 'confirm' : 'precheck'">Back</button>
          <button class="rm-btn-danger" data-test="forget-node" :disabled="!canForget || submitting"
            @click="startRemoval('control_plane')">
            {{ submitting ? 'Starting…' : '💀 Удалить без SSH' }}
          </button>
        </div>
      </div>

      <!-- ── Phase: SSH Key Input (only for provisioned nodes) ── -->
      <div v-if="phase === 'ssh_key'" class="rm-ssh">
        <h3 class="rm-section-title">SSH Access for VPS Decommission</h3>
        <p class="rm-ssh-info">
          Provide the SSH private key to connect to <strong>{{ node.hostname }}</strong>.
          The key is used only for this operation and is never stored.
        </p>
        <textarea
          v-model="sshKey"
          class="rm-ssh-input"
          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;...&#10;-----END OPENSSH PRIVATE KEY-----"
          rows="8"
          spellcheck="false"
        ></textarea>
        <div class="rm-actions">
          <button class="rm-btn-sec" @click="phase = 'confirm'">Back</button>
          <button
            class="rm-btn-danger"
            :disabled="!sshKey.trim() || submitting"
            @click="startRemoval()"
          >
            {{ submitting ? 'Starting...' : '🗑 Remove Node' }}
          </button>
        </div>
        <p v-if="lostVpsAvailable" class="rm-muted-note">
          Нет доступа, VPS уже уничтожен или пересоздан?
          <button class="rm-link" data-test="open-lost-vps" @click="openLostVps">Удалить без SSH</button>
        </p>
      </div>

      <!-- ── Phase: Progress ── -->
      <div v-if="phase === 'progress'" class="rm-progress">
        <h3 class="rm-section-title">{{ lostMode ? 'Control Plane cleanup (VPS lost, no SSH)' : 'Decommissioning in Progress' }}</h3>
        <p v-if="pollError" class="rm-danger">{{ pollError }}</p>
        <div class="rm-stages">
          <div
            v-for="stage in visibleStages"
            :key="stage"
            class="rm-stage"
            :class="stageClass(stage)"
          >
            <span class="rm-stage-icon">
              <span v-if="stageClass(stage) === 'rm-stage-active'" class="rm-spinner-sm"></span>
              <span v-else>{{ stageIcon(stage) }}</span>
            </span>
            <span class="rm-stage-label">{{ stageLabel(stage) }}</span>
            <span class="rm-stage-badge" v-if="stages[stage]?.status === 'skipped'">SKIPPED</span>
            <span class="rm-stage-msg" v-if="stages[stage]?.message && stages[stage]?.status !== 'skipped'">
              {{ stages[stage].message }}
            </span>
          </div>
        </div>
      </div>

      <!-- ── Phase: Completed ── -->
      <div v-if="phase === 'completed'" class="rm-completed">
        <h3 class="rm-section-title rm-success">✅ Node Successfully Removed</h3>
        <p>
          <strong>{{ node.name }}</strong> ({{ node.node_id }}) has been decommissioned.
          Closing automatically…
        </p>
        <div class="rm-result-grid">
          <div class="rm-result-item rm-result-ok">Control plane cleaned up</div>
          <div class="rm-result-item rm-result-safe">Telegram sessions preserved</div>
          <div class="rm-result-item rm-result-safe">Movies &amp; data preserved</div>
        </div>

        <!-- Verification details (only for full SSH decommission) -->
        <div v-if="stages['verify_clean']?.message && stages['verify_clean']?.status === 'ok'" class="rm-verify-detail">
          <h4>VPS Verification</h4>
          <pre>{{ stages['verify_clean'].message }}</pre>
        </div>

        <div class="rm-actions">
          <button class="rm-btn-primary" @click="handleClose">Done</button>
        </div>
      </div>

      <div v-if="phase === 'status_unavailable'" class="rm-error-box">
        <p>Removal status is temporarily unavailable. The backend operation may still be running.</p>
        <button class="rm-btn-sec" @click="phase = 'progress'; startPolling()">Retry status check</button>
        <button class="rm-btn-sec" @click="handleClose">Close</button>
      </div>

      <div v-if="phase === 'not_found'" class="rm-error-box">
        <p>Removal operation not found. The server could not confirm its outcome.</p>
        <button class="rm-btn-sec" @click="retryRemoval">Re-check node</button>
        <button class="rm-btn-sec" @click="handleClose">Close</button>
      </div>

      <!-- ── Phase: Failed ── -->
      <div v-if="phase === 'failed'" class="rm-failed">
        <h3 class="rm-section-title rm-danger">Decommission Failed</h3>

        <!-- UNCERTAIN: special explanation -->
        <div v-if="isUncertain" class="rm-uncertain-box">
          <h4 class="rm-uncertain-title">🔍 Remote Identity Could Not Be Verified</h4>
          <p>Remote node identity could not be confirmed. <strong>No destructive cleanup was performed.</strong></p>
          <p>This can happen when:</p>
          <ul>
            <li>The VPS was repurposed and the IP now belongs to a different host</li>
            <li>The SSH host key fingerprint doesn't match the registered node</li>
            <li>The node was partially provisioned without a verifiable identity anchor</li>
          </ul>
          <p class="rm-uncertain-action">
            Если VPS уничтожен или пересоздан, это ожидаемо: удалите ноду без SSH — Control Plane забудет её
            и очистит свою сторону, старый адрес не будет затронут.
          </p>
        </div>

        <!-- Normal failure details -->
        <div v-else class="rm-error-detail" v-if="errorStage || errorReason">
          <p v-if="errorStage"><strong>Failed at:</strong> {{ stageLabel(errorStage) }}</p>
          <p v-if="errorReason"><strong>Reason:</strong> {{ errorReason }}</p>
        </div>

        <div class="rm-stages" v-if="!isUncertain">
          <div
            v-for="stage in visibleStages"
            :key="stage"
            class="rm-stage"
            :class="stageClass(stage)"
          >
            <span class="rm-stage-icon">{{ stageIcon(stage) }}</span>
            <span class="rm-stage-label">{{ stageLabel(stage) }}</span>
            <span class="rm-stage-badge" v-if="stages[stage]?.status === 'skipped'">SKIPPED</span>
          </div>
        </div>

        <p class="rm-fail-info" v-if="!isUncertain">
          The node is in DECOMMISSION_FAILED state and nothing was forgotten. You can retry the removal{{
            lostMode ? ' without SSH' : '' }}.
        </p>
        <div class="rm-actions">
          <button class="rm-btn-sec" @click="handleClose">Close</button>
          <button v-if="!lostMode" class="rm-btn-sec" data-test="switch-lost-vps" @click="switchToLostVps">
            VPS утерян — удалить без SSH
          </button>
          <button v-if="!isUncertain" class="rm-btn-danger" @click="retryRemoval">
            {{ lostMode ? 'Повторить без SSH' : 'Retry Removal' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rm-overlay {
  position: fixed; inset: 0; background: rgba(0,0,0,0.7);
  display: flex; align-items: center; justify-content: center;
  z-index: 1000; backdrop-filter: none;
}
.rm-modal {
  background: var(--ui-raised); border: 1px solid var(--ui-danger-bg);
  border-radius: var(--ui-radius-panel); padding: 1.5rem 2rem; max-width: 640px;
  width: 95%; max-height: 90vh; overflow-y: auto;
}
.rm-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.5rem; }
.rm-title { font-size: 1.2rem; font-weight: 700; color: var(--ui-text); margin: 0; }
.rm-close { background: none; border: none; color: var(--ui-link); font-size: 1.2rem; cursor: pointer; padding: 0.2rem; }
.rm-close:hover { color: var(--ui-link); }

.rm-node-info {
  display: flex; gap: 0.6rem; align-items: center; flex-wrap: wrap;
  margin-bottom: 1.2rem; padding-bottom: 0.8rem;
  border-bottom: 1px solid var(--ui-border);
}
.rm-node-name { font-weight: 600; color: var(--ui-text); }
.rm-node-host { font-family:var(--ui-font); font-size: 0.82rem; color: var(--ui-link); }
.rm-node-id { font-family:var(--ui-font); font-size: 12px; color: var(--ui-link); }

.rm-loading { display: flex; align-items: center; gap: 0.75rem; padding: 2rem; justify-content: center; color: var(--ui-link); }
.rm-spinner { width: 18px; height: 18px; border: 2px solid var(--ui-border); border-top-color: var(--ui-control); border-radius: 50%; animation: rmspin 0.8s linear infinite; }
.rm-spinner-sm { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--ui-warning-bg); border-top-color: var(--ui-warning); border-radius: 50%; animation: rmspin 0.8s linear infinite; }
@keyframes rmspin { to { transform: rotate(360deg); } }

.rm-error-box { background: var(--ui-danger-bg); border: 1px solid var(--ui-danger-bg); border-radius: var(--ui-radius); padding: 1rem; color: var(--ui-danger); text-align: center; }
.rm-error-box p { margin: 0 0 0.8rem; }

.rm-section-title { font-size: 0.85rem; font-weight: 600; color: var(--ui-link); margin: 0 0 0.6rem; text-transform: uppercase; letter-spacing: 0.03em; }
.rm-section-title.rm-danger { color: var(--ui-danger); }
.rm-section-title.rm-warn { color: var(--ui-warning); }
.rm-section-title.rm-success { color: var(--ui-success); }

.rm-blockers ul, .rm-warnings ul { margin: 0; padding-left: 1.2rem; }
.rm-blockers li { color: var(--ui-danger); margin-bottom: 0.3rem; font-size: 0.85rem; }
.rm-warnings li { color: var(--ui-warning); margin-bottom: 0.3rem; font-size: 0.85rem; }
.rm-blockers, .rm-warnings { margin-bottom: 1rem; }

.rm-summary { margin-bottom: 1rem; }
.rm-summary-grid { display: grid; gap: 0.4rem; }
.rm-sum-item { display: flex; justify-content: space-between; padding: 0.4rem 0.6rem; background: var(--ui-surface); border-radius: 5px; font-size: 0.82rem; }
.rm-sum-item span:first-child { color: var(--ui-link); }
.rm-sum-item span:last-child { color: var(--ui-secondary); }
.rm-db-only { color: var(--ui-success) !important; }

.rm-destructive-warn {
  background: var(--ui-danger-bg); border: 1px solid var(--ui-danger-bg);
  border-radius: var(--ui-radius); padding: 1rem; margin-bottom: 1rem;
}
.rm-destructive-warn strong { color: var(--ui-danger); font-size: 0.88rem; display: block; margin-bottom: 0.4rem; }
.rm-destructive-warn p { color: var(--ui-link); font-size: 0.82rem; margin: 0.2rem 0; }

.rm-info-box {
  background: var(--ui-success-bg); border: 1px solid var(--ui-success-bg);
  border-radius: var(--ui-radius); padding: 1rem; margin-bottom: 1rem;
}
.rm-info-box strong { color: var(--ui-success); font-size: 0.88rem; display: block; margin-bottom: 0.4rem; }
.rm-info-box p { color: var(--ui-link); font-size: 0.82rem; margin: 0.2rem 0; }

.rm-ssh { margin-top: 0.5rem; }
.rm-ssh-info { font-size: 0.82rem; color: var(--ui-link); margin-bottom: 0.8rem; }
.rm-ssh-input {
  width: 100%; padding: 0.7rem; border-radius: var(--ui-radius); font-family:var(--ui-font);
  font-size: 12px; background: var(--ui-surface); color: var(--ui-text);
  border: 1px solid var(--ui-control); resize: vertical;
}
.rm-ssh-input:focus { border-color: var(--ui-control); outline: none; }
.rm-identity-recheck {
  margin-top: 1rem; padding: .85rem; border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); color: var(--ui-secondary); font-size: .82rem;
}
.rm-identity-recheck .rm-ssh-input { margin: .65rem 0; }

.rm-actions { display: flex; justify-content: flex-end; gap: 0.75rem; margin-top: 1.2rem; }
.rm-btn-sec {
  padding: 0.45rem 1rem; border-radius: var(--ui-radius); font-size: 0.85rem; font-weight: 500;
  background: var(--ui-raised); color: var(--ui-link); border: 1px solid var(--ui-border);
  cursor: pointer;
}
.rm-btn-danger {
  padding: 0.45rem 1.2rem; border-radius: var(--ui-radius); font-size: 0.85rem; font-weight: 600;
  background: var(--ui-danger-bg); color: var(--ui-danger); border: 1px solid var(--ui-danger-bg);
  cursor: pointer;
}
.rm-btn-danger:disabled { opacity: 0.5; cursor: not-allowed; }
.rm-btn-primary {
  padding: 0.45rem 1.2rem; border-radius: var(--ui-radius); font-size: 0.85rem; font-weight: 600;
  background: var(--ui-surface); color: var(--ui-text); border: none;
  cursor: pointer;
}

/* ── Progress stages ── */
.rm-stages { display: flex; flex-direction: column; gap: 0.4rem; }
.rm-stage {
  display: flex; align-items: center; gap: 0.5rem; padding: 0.4rem 0.6rem;
  border-radius: var(--ui-radius); font-size: 0.82rem; color: var(--ui-link);
  background: var(--ui-surface);
}
.rm-stage-ok { color: var(--ui-success); background: var(--ui-success-bg); }
.rm-stage-fail { color: var(--ui-danger); background: var(--ui-danger-bg); }
.rm-stage-skip { color: var(--ui-link); background: var(--ui-surface); font-style: italic; }
.rm-stage-active { color: var(--ui-warning); background: var(--ui-warning-bg); }
.rm-stage-icon { width: 20px; text-align: center; flex-shrink: 0; }
.rm-stage-label { font-weight: 500; }
.rm-stage-badge {
  margin-left: auto; font-size: 12px; font-weight: 600; letter-spacing: 0.04em;
  color: var(--ui-link); background: var(--ui-raised);
  padding: 0.1rem 0.4rem; border-radius: 4px; text-transform: uppercase;
}
.rm-stage-msg { font-size: 12px; color: var(--ui-link); margin-left: auto; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ── Completed ── */
.rm-completed p { color: var(--ui-link); font-size: 0.85rem; margin-bottom: 1rem; }
.rm-result-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.4rem; margin-bottom: 1rem; }
.rm-result-item { padding: 0.4rem 0.6rem; border-radius: 5px; font-size: 0.8rem; }
.rm-result-ok { color: var(--ui-success); background: var(--ui-success-bg); }
.rm-result-safe { color: var(--ui-link); background: var(--ui-raised); }

.rm-verify-detail { margin-bottom: 1rem; }
.rm-verify-detail h4 { font-size: 12px; color: var(--ui-link); margin: 0 0 0.3rem; text-transform: uppercase; }
.rm-verify-detail pre {
  font-size: 12px; color: var(--ui-secondary); background: var(--ui-surface);
  padding: 0.6rem; border-radius: var(--ui-radius); white-space: pre-wrap; overflow-x: auto;
}

/* ── Failed / Uncertain ── */
.rm-error-detail { background: var(--ui-danger-bg); border-radius: var(--ui-radius); padding: 0.8rem; margin-bottom: 1rem; }
.rm-error-detail p { color: var(--ui-danger); font-size: 0.82rem; margin: 0.2rem 0; }
.rm-fail-info { color: var(--ui-link); font-size: 0.82rem; margin-top: 0.8rem; }

.rm-uncertain-box {
  background: var(--ui-warning-bg); border: 1px solid var(--ui-warning-bg);
  border-radius: var(--ui-radius); padding: 1.1rem; margin-bottom: 1rem;
}
.rm-uncertain-title {
  color: var(--ui-warning); font-size: 0.9rem; font-weight: 700; margin: 0 0 0.7rem;
}
.rm-uncertain-box p { color: var(--ui-link); font-size: 0.82rem; margin: 0.3rem 0; }
.rm-uncertain-box ul { color: var(--ui-link); font-size: 0.82rem; margin: 0.4rem 0; padding-left: 1.2rem; }
.rm-uncertain-box li { margin-bottom: 0.25rem; }
.rm-uncertain-action { color: var(--ui-warning) !important; font-weight: 600 !important; margin-top: 0.6rem !important; }

/* VPS lost: control-plane removal without SSH */
.rm-lost-offer {
  margin-top: 1rem; padding: .85rem 1rem; border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); font-size: .82rem; color: var(--ui-link);
}
.rm-lost-offer strong { display: block; margin-bottom: .35rem; color: var(--ui-text); }
.rm-lost-offer p { margin: .2rem 0 .65rem; }
.rm-lost-recommended { background: var(--ui-warning-bg); border-color: var(--ui-warning-bg); }
.rm-lost-recommended strong { color: var(--ui-warning); }
.rm-lost { margin-top: .5rem; font-size: .82rem; color: var(--ui-link); }
.rm-lost-list { margin: .3rem 0 .7rem; padding-left: 1.2rem; }
.rm-lost-list li { margin-bottom: .25rem; }
.rm-muted-note { font-size: .78rem; color: var(--ui-secondary); margin: .6rem 0; }
.rm-check { display: flex; gap: .5rem; align-items: flex-start; margin: .7rem 0; font-size: .82rem; color: var(--ui-text); cursor: pointer; }
.rm-check input { margin-top: .15rem; }
.rm-confirm-id { display: block; margin-top: .8rem; font-size: .82rem; color: var(--ui-text); }
.rm-text-input {
  display: block; width: 100%; margin-top: .35rem; padding: .55rem .7rem; border-radius: var(--ui-radius);
  font-family: var(--ui-font); font-size: 13px; background: var(--ui-surface); color: var(--ui-text);
  border: 1px solid var(--ui-control);
}
.rm-text-input:focus { outline: none; border-color: var(--ui-control); }
.rm-link {
  background: none; border: none; padding: 0; color: var(--ui-link); text-decoration: underline;
  cursor: pointer; font-size: inherit;
}
</style>
