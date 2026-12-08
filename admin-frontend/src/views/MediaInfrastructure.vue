<script setup lang="ts">
import TorrentServices from '../components/TorrentServices.vue'
import NodeReleaseUpdates from '../components/NodeReleaseUpdates.vue'
import JackettSettings from '../components/JackettSettings.vue'
import JackettCapacity from '../components/JackettCapacity.vue'
import { ref, onMounted, onUnmounted, computed } from 'vue'
import axios from 'axios'

// ── Types ─────────────────────────────────────────────────────────────────

interface HealthDomain {
  name: string
  status: string
  detail: string
}

interface Overview {
  total_nodes: number
  healthy_nodes: number
  active_nodes: number
  total_viewers: number
  total_streams: number
  total_egress_mbps: number
  total_ingress_mbps: number
  total_sessions: number
  active_sessions: number
  healthy_sessions: number
  global_capacity_percent: number
  global_status: string
  global_headroom_mbps: number | null
  alert_count: number
  recommendation_count: number
}

interface Alert {
  severity: string
  category: string
  node_id: string | null
  session_id: string | null
  message: string
  timestamp: string
}

interface Recommendation {
  type: string
  severity: string
  node_id: string | null
  message: string
  details: Record<string, any>
}

interface ObservabilityData {
  overview: Overview
  scaling_required: boolean
  scaling_reason: string
  safe_threshold_percent: number
  health_domains: HealthDomain[]
  alerts: Alert[]
  recommendations: Recommendation[]
  channel_sync_running: boolean
  reconciliation_running: boolean
  media_sessions_connected: number
  media_sessions_assigned: number
  media_sessions_unassigned: number
  media_sessions_required: number
  media_sessions_additional: number
  media_sessions_healthy: number
  node_bandwidth_mbps: number
  target_utilization: number
  target_node_egress_mbps: number
  streams_per_session: number
  planning_bitrate_mbps: number
  last_updated: string
}

interface ScaleSignal {
  state: string
  cluster_utilization: number
  total_streams: number
  total_capacity: number
  remaining_capacity: number
  recommended_sessions: number
  recommended_nodes: number
  reasons: string[]
}

// ── State ─────────────────────────────────────────────────────────────────

const data = ref<ObservabilityData | null>(null)
// Instance lists of the Jackett settings follow Admin add/remove jobs.
const jackettSettings = ref<{ reloadInstances: () => Promise<void> } | null>(null)
function jackettInstancesChanged() { return jackettSettings.value?.reloadInstances() }
const torrentNodes = ref<any[]>([])
const torrentNodesError = ref(false)
const scaleSignal = ref<ScaleSignal | null>(null)
const loading = ref(true)
const error = ref('')
const lastFetchedAt = ref<Date | null>(null)
const secondsSinceUpdate = ref(0)
let refreshInterval: number | null = null
let tickInterval: number | null = null

const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` } })

const fetchData = async () => {
  try {
    const [obsResp, scaleResp] = await Promise.all([
      axios.get('/api/v1/admin/telemetry/observability', auth()),
      axios.get('/api/v1/admin/telemetry/scale-signal', auth()).catch(() => null),
    ])
    data.value = obsResp.data
    if (scaleResp) scaleSignal.value = scaleResp.data
    try {
      const nodes=await axios.get('/api/v1/admin/media/nodes',auth())
      torrentNodes.value=nodes.data.filter((n:any)=>n.profile==='torrent');torrentNodesError.value=false
    } catch { torrentNodesError.value=true }
    lastFetchedAt.value = new Date()
    secondsSinceUpdate.value = 0
    error.value = ''
  } catch (err: any) {
    error.value = err.response?.data?.detail || 'Failed to load observability data'
  } finally {
    loading.value = false
  }
}

const statusClass = (s: string) => {
  const map: Record<string, string> = {
    HEALTHY: 'status-healthy', ELEVATED: 'status-elevated',
    WARNING: 'status-warning', CRITICAL: 'status-critical',
    DEGRADED: 'status-warning', STALE: 'status-warning',
    ERROR: 'status-critical', UNKNOWN: 'status-unknown',
  }
  return map[s] || 'status-unknown'
}

const statusIcon = (s: string) => {
  const map: Record<string, string> = {
    HEALTHY: '✓', ELEVATED: '▲', WARNING: '⚠', CRITICAL: '✕',
    DEGRADED: '▲', STALE: '◷', ERROR: '✕', UNKNOWN: '?',
  }
  return map[s] || '?'
}

const capacityColor = computed(() => {
  if (!data.value) return 'var(--ui-muted)'
  const p = data.value.overview.global_capacity_percent
  if (p <= 60) return 'var(--ui-success)'
  if (p <= 75) return 'var(--ui-warning)'
  if (p <= 85) return 'var(--ui-warning)'
  return 'var(--ui-danger)'
})

const formatMbps = (v: number | null) => {
  if (v === null || v === undefined) return '—'
  if (v >= 1000) return `${(v / 1000).toFixed(1)} Gbps`
  return `${v.toFixed(1)} Mbps`
}

onMounted(() => {
  fetchData()
  refreshInterval = window.setInterval(fetchData, 10000)
  tickInterval = window.setInterval(() => { secondsSinceUpdate.value++ }, 1000)
})

onUnmounted(() => {
  if (refreshInterval) clearInterval(refreshInterval)
  if (tickInterval) clearInterval(tickInterval)
})
</script>

<template>
  <div class="obs-page">
    <div class="obs-header">
      <h1 class="obs-title">
        <svg class="obs-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
        Observability
      </h1>
      <div class="obs-refresh">
        <span class="obs-refresh-text">Updated {{ secondsSinceUpdate }}s ago</span>
        <button class="obs-refresh-btn" @click="fetchData" :disabled="loading">↻ Refresh</button>
      </div>
    </div>

    <JackettCapacity @instances-changed="jackettInstancesChanged" />
    <JackettSettings ref="jackettSettings" />

    <div v-if="loading && !data" class="obs-loading">
      <div class="obs-spinner"></div>
      <span>Loading telemetry...</span>
    </div>

    <div v-else-if="error && !data" class="obs-error">
      <span>{{ error }}</span>
      <button @click="fetchData">Retry</button>
    </div>

    <template v-if="data">
      <section aria-label="Торрент-ноды">
        <p v-if="torrentNodesError" role="alert">Не удалось обновить состояние torrent-нод. Последние данные не подтверждены.</p>
        <p v-else-if="!torrentNodes.length">Torrent-ноды ещё не подключены. Добавьте VPS в Media Nodes с профилем «Торренты».</p>
        <div v-for="node in torrentNodes" :key="node.id"><router-link :to="`/media-nodes/${node.id}`">{{ node.name }} · Торренты</router-link><TorrentServices :node-id="node.node_id" :node-version="node.node_version" :observation="node.torrent_services" /></div>
      </section>
      <!-- 0.5.0: verified kinomap-node / libtorrent releases for the whole fleet -->
      <NodeReleaseUpdates />
      <!-- ── Capacity Overview ───────────────────────── -->
      <section class="obs-section">
        <h2 class="obs-section-title">Capacity Overview</h2>
        <div class="obs-metrics-grid">
          <div class="obs-metric-card">
            <div class="obs-metric-label">Overall Capacity</div>
            <div class="obs-metric-value" :style="{ color: capacityColor }">
              {{ data.overview.global_capacity_percent.toFixed(0) }}%
            </div>
            <div class="obs-capacity-bar">
              <div class="obs-capacity-fill" :style="{ width: Math.min(data.overview.global_capacity_percent, 100) + '%', backgroundColor: capacityColor }"></div>
              <div class="obs-capacity-threshold" :style="{ left: data.safe_threshold_percent + '%' }"></div>
            </div>
            <span class="obs-badge" :class="statusClass(data.overview.global_status)">{{ data.overview.global_status }}</span>
          </div>

          <div class="obs-metric-card">
            <div class="obs-metric-label">Active Streams</div>
            <div class="obs-metric-value">{{ data.overview.total_streams }}</div>
            <div class="obs-metric-sub">{{ data.overview.total_viewers }} viewers</div>
          </div>

          <div class="obs-metric-card">
            <div class="obs-metric-label">Nodes</div>
            <div class="obs-metric-value">{{ data.overview.healthy_nodes }} / {{ data.overview.total_nodes }}</div>
            <div class="obs-metric-sub">{{ data.overview.active_nodes }} active</div>
          </div>

          <div class="obs-metric-card">
            <div class="obs-metric-label">Sessions</div>
            <div class="obs-metric-value" :class="data.media_sessions_additional > 0 ? 'text-warning' : ''">
              {{ data.media_sessions_assigned ?? data.media_sessions_connected }} / {{ data.media_sessions_required }}
            </div>
            <div class="obs-metric-sub">{{ data.media_sessions_healthy }} healthy<template v-if="data.media_sessions_unassigned > 0"> · <span class="text-warning">{{ data.media_sessions_unassigned }} unassigned</span></template></div>
          </div>

          <div class="obs-metric-card">
            <div class="obs-metric-label">Network Egress</div>
            <div class="obs-metric-value">{{ formatMbps(data.overview.total_egress_mbps) }}</div>
            <div class="obs-metric-sub">Headroom: {{ formatMbps(data.overview.global_headroom_mbps) }}</div>
          </div>

          <div class="obs-metric-card">
            <div class="obs-metric-label">Alerts</div>
            <div class="obs-metric-value" :class="data.overview.alert_count > 0 ? 'text-warning' : ''">{{ data.overview.alert_count }}</div>
            <div class="obs-metric-sub">{{ data.overview.recommendation_count }} recommendations</div>
          </div>
        </div>
      </section>

      <!-- ── Scaling Advisor (only when action required) ── -->
      <section class="obs-section" v-if="(scaleSignal && scaleSignal.state !== 'HEALTHY') || data.scaling_required">
        <h2 class="obs-section-title">Scaling Advisor</h2>
        <div class="obs-scaling-card obs-scaling-required">
          <div class="obs-scaling-icon">⚠</div>
          <div class="obs-scaling-info">
            <div class="obs-scaling-status">
              {{ scaleSignal ? scaleSignal.state : 'SCALING REQUIRED' }}
            </div>
            <div class="obs-scaling-detail" v-if="scaleSignal">
              Streams: {{ scaleSignal.total_streams }}/{{ scaleSignal.total_capacity }}
              ({{ scaleSignal.remaining_capacity }} remaining)
            </div>
            <div class="obs-scaling-detail" v-else-if="data.scaling_required">{{ data.scaling_reason }}</div>
            <!-- Recommendations -->
            <div v-if="scaleSignal && (scaleSignal.recommended_sessions > 0 || scaleSignal.recommended_nodes > 0)" class="obs-scaling-recs">
              <span v-if="scaleSignal.recommended_sessions > 0" class="obs-rec-badge rec-session">
                + {{ scaleSignal.recommended_sessions }} session{{ scaleSignal.recommended_sessions > 1 ? 's' : '' }}
              </span>
              <span v-if="scaleSignal.recommended_nodes > 0" class="obs-rec-badge rec-node">
                + {{ scaleSignal.recommended_nodes }} node{{ scaleSignal.recommended_nodes > 1 ? 's' : '' }}
              </span>
            </div>
            <!-- Reasons -->
            <div v-if="scaleSignal && scaleSignal.reasons.length > 0" class="obs-scaling-reasons">
              <div v-for="(reason, i) in scaleSignal.reasons" :key="i" class="obs-reason">• {{ reason }}</div>
            </div>
          </div>
        </div>
      </section>

      <!-- ── Media Session Capacity ────────────────── -->
      <section class="obs-section" v-if="data.media_sessions_required > 0">
        <h2 class="obs-section-title">Media Session Capacity · Workers only</h2>
        <p>Master не участвует в медиатрафике. Цель ёмкости — план масштабирования, не минимальное число сессий для запуска видео. Отключённые и неподтверждённые сессии не считаются готовыми.</p>
        <div class="obs-session-capacity">
          <div class="obs-cap-row">
            <span class="obs-cap-label">Capacity target</span>
            <span class="obs-cap-value">{{ data.media_sessions_required }} sessions</span>
          </div>
          <div class="obs-cap-row">
            <span class="obs-cap-label">Healthy Workers (fresh heartbeat)</span>
            <span class="obs-cap-value" :class="data.media_sessions_additional > 0 ? 'obs-cap-warn' : 'obs-cap-ok'">{{ data.media_sessions_healthy }} sessions</span>
          </div>
          <div class="obs-cap-row" v-if="data.media_sessions_unassigned > 0">
            <span class="obs-cap-label">Unassigned</span>
            <span class="obs-cap-value obs-cap-warn">{{ data.media_sessions_unassigned }} sessions</span>
          </div>
          <div class="obs-cap-row" v-if="data.media_sessions_additional > 0">
            <span class="obs-cap-label">Additional Needed</span>
            <span class="obs-cap-value obs-cap-warn">+{{ data.media_sessions_additional }} sessions</span>
          </div>
          <div class="obs-cap-row">
            <span class="obs-cap-label">Planning Bitrate</span>
            <span class="obs-cap-value obs-cap-dim">{{ data.planning_bitrate_mbps }} Mbps/stream</span>
          </div>
          <div class="obs-cap-row">
            <span class="obs-cap-label">Streams/Session</span>
            <span class="obs-cap-value obs-cap-dim">{{ data.streams_per_session }}</span>
          </div>
          <div class="obs-cap-row">
            <span class="obs-cap-label">Node Bandwidth</span>
            <span class="obs-cap-value obs-cap-dim">{{ data.node_bandwidth_mbps }} Mbps</span>
          </div>
          <div class="obs-cap-row">
            <span class="obs-cap-label">Target Egress ({{ (data.target_utilization * 100).toFixed(0) }}%)</span>
            <span class="obs-cap-value obs-cap-dim">{{ data.target_node_egress_mbps }} Mbps</span>
          </div>
          <div class="obs-formula">
            <span class="obs-formula-label">Formula</span>
            <code class="obs-formula-code">
              ceil(({{ data.node_bandwidth_mbps }} × {{ data.target_utilization }}) / {{ data.planning_bitrate_mbps }} / {{ data.streams_per_session }})
              = ceil({{ ((data.node_bandwidth_mbps * data.target_utilization) / data.planning_bitrate_mbps / data.streams_per_session).toFixed(1) }})
              = {{ data.media_sessions_required }} sessions
            </code>
          </div>
          <div v-if="data.media_sessions_additional > 0" class="obs-scale-alert">
            ⚠ Scale Required — Add {{ data.media_sessions_additional }} more session{{ data.media_sessions_additional > 1 ? 's' : '' }} to meet capacity targets
          </div>
        </div>
      </section>

      <!-- ── Health Domains ──────────────────────────── -->
      <section class="obs-section">
        <h2 class="obs-section-title">System Health</h2>
        <div class="obs-health-grid">
          <div v-for="domain in data.health_domains" :key="domain.name" class="obs-health-card">
            <div class="obs-health-icon" :class="statusClass(domain.status)">{{ statusIcon(domain.status) }}</div>
            <div class="obs-health-info">
              <div class="obs-health-name">{{ domain.name }}</div>
              <div class="obs-health-detail">{{ domain.detail }}</div>
            </div>
            <span class="obs-badge-sm" :class="statusClass(domain.status)">{{ domain.status }}</span>
          </div>
        </div>
      </section>

      <!-- ── Alerts ──────────────────────────────────── -->
      <section v-if="data.alerts.length > 0" class="obs-section">
        <h2 class="obs-section-title">Active Alerts ({{ data.alerts.length }})</h2>
        <div class="obs-alerts-list">
          <div v-for="(alert, i) in data.alerts" :key="i" class="obs-alert-item" :class="'obs-alert-' + alert.severity.toLowerCase()">
            <span class="obs-alert-severity">{{ alert.severity }}</span>
            <span class="obs-alert-category">{{ alert.category }}</span>
            <span class="obs-alert-message">{{ alert.message }}</span>
            <span class="obs-alert-node" v-if="alert.node_id">{{ alert.node_id }}</span>
          </div>
        </div>
      </section>

      <!-- ── Recommendations ─────────────────────────── -->
      <section v-if="data.recommendations.length > 0" class="obs-section">
        <h2 class="obs-section-title">Recommendations ({{ data.recommendations.length }})</h2>
        <div class="obs-recs-list">
          <div v-for="(rec, i) in data.recommendations" :key="i" class="obs-rec-item">
            <span class="obs-rec-type">{{ rec.type }}</span>
            <span class="obs-rec-message">{{ rec.message }}</span>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.obs-page { padding: 1.5rem 2rem; max-width: 1400px; }

.obs-header {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 1.5rem; flex-wrap: wrap; gap: 1rem;
}
.obs-title {
  display: flex; align-items: center; gap: 0.6rem;
  font-size: 1.5rem; font-weight: 700; color: var(--ui-text); margin: 0;
}
.obs-title-icon { width: 24px; height: 24px; color: var(--ui-link); }

.obs-refresh {
  display: flex; align-items: center; gap: 0.75rem;
}
.obs-refresh-text { font-size: 0.8rem; color: var(--ui-link); }
.obs-refresh-btn {
  padding: 0.4rem 0.9rem; border-radius: var(--ui-radius); font-size: 0.8rem; font-weight: 500;
  background: var(--ui-raised); color: var(--ui-link); border: 1px solid var(--ui-border);
  cursor: pointer; transition: all 0.2s;
}
.obs-refresh-btn:hover { background: var(--ui-raised); }
.obs-refresh-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.obs-loading, .obs-error {
  display: flex; align-items: center; gap: 1rem; justify-content: center;
  padding: 3rem; color: var(--ui-link); font-size: 0.9rem;
}
.obs-error { color: var(--ui-danger); }
.obs-error button {
  padding: 0.4rem 1rem; border-radius: var(--ui-radius); background: var(--ui-danger-bg);
  color: var(--ui-danger); border: 1px solid var(--ui-danger-bg); cursor: pointer;
}
.obs-spinner {
  width: 20px; height: 20px; border: 2px solid var(--ui-border);
  border-top-color: var(--ui-control); border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ── Section ── */
.obs-section { margin-bottom: 2rem; }
.obs-section-title {
  font-size: 1rem; font-weight: 600; color: var(--ui-secondary);
  margin-bottom: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em;
}

/* ── Metrics Grid ── */
.obs-metrics-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 1rem;
}
.obs-metric-card {
  background: var(--ui-surface); border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); padding: 1.2rem; display: flex; flex-direction: column; gap: 0.3rem;
}
.obs-metric-label { font-size: 12px; color: var(--ui-link); text-transform: uppercase; letter-spacing: 0.04em; }
.obs-metric-value { font-size: 1.6rem; font-weight: 700; color: var(--ui-text); }
.obs-metric-sub { font-size: 12px; color: var(--ui-link); }

/* ── Capacity Bar ── */
.obs-capacity-bar {
  position: relative; height: 6px; background: var(--ui-raised);
  border-radius: 3px; margin-top: 0.5rem; overflow: visible;
}
.obs-capacity-fill {
  height: 100%; border-radius: 3px; transition: width 0.6s ease;
}
.obs-capacity-threshold {
  position: absolute; top: -3px; width: 2px; height: 12px;
  background: rgba(251,191,36,0.7); border-radius: 1px;
}

/* ── Badges ── */
.obs-badge, .obs-badge-sm {
  display: inline-block; padding: 0.15rem 0.5rem; border-radius: 4px;
  font-size: 12px; font-weight: 600; text-transform: uppercase;
  letter-spacing: 0.04em; width: fit-content;
}
.obs-badge-sm { font-size: 12px; padding: 0.1rem 0.4rem; }

.status-healthy { background: var(--ui-success-bg); color: var(--ui-success); }
.status-elevated { background: var(--ui-warning-bg); color: var(--ui-warning); }
.status-warning { background: var(--ui-danger-bg); color: var(--ui-warning); }
.status-critical { background: var(--ui-danger-bg); color: var(--ui-danger); }
.status-unknown { background: var(--ui-raised); color: var(--ui-link); }

.text-warning { color: var(--ui-warning) !important; }

/* ── Scaling ── */
.obs-scaling-card {
  display: flex; align-items: center; gap: 1rem; padding: 1.2rem 1.5rem;
  border-radius: var(--ui-radius); border: 1px solid;
}
.obs-scaling-ok {
  background: var(--ui-success-bg); border-color: var(--ui-success-bg);
}
.obs-scaling-required {
  background: var(--ui-danger-bg); border-color: var(--ui-danger-bg);
}
.obs-scaling-icon { font-size: 1.5rem; }
.obs-scaling-status { font-weight: 700; font-size: 0.9rem; color: var(--ui-text); }
.obs-scaling-detail { font-size: 0.8rem; color: var(--ui-link); margin-top: 0.2rem; }

/* ── Health Grid ── */
.obs-health-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.75rem;
}
.obs-health-card {
  display: flex; align-items: center; gap: 0.75rem;
  background: var(--ui-surface); border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); padding: 0.8rem 1rem;
}
.obs-health-icon {
  width: 28px; height: 28px; border-radius: var(--ui-radius);
  display: flex; align-items: center; justify-content: center;
  font-size: 0.85rem; font-weight: 700; flex-shrink: 0;
}
.obs-health-info { flex: 1; min-width: 0; }
.obs-health-name { font-size: 0.85rem; font-weight: 600; color: var(--ui-text); }
.obs-health-detail { font-size: 12px; color: var(--ui-link); }

/* ── Alerts ── */
.obs-alerts-list { display: flex; flex-direction: column; gap: 0.5rem; }
.obs-alert-item {
  display: flex; align-items: center; gap: 0.75rem;
  padding: 0.7rem 1rem; border-radius: var(--ui-radius); font-size: 0.82rem;
  background: var(--ui-surface); border: 1px solid var(--ui-border);
}
.obs-alert-warning { border-left: 3px solid var(--ui-warning); }
.obs-alert-critical { border-left: 3px solid var(--ui-danger); }
.obs-alert-severity {
  font-weight: 700; font-size: 12px; padding: 0.1rem 0.4rem;
  border-radius: 3px; text-transform: uppercase;
}
.obs-alert-warning .obs-alert-severity { background: var(--ui-warning-bg); color: var(--ui-warning); }
.obs-alert-critical .obs-alert-severity { background: var(--ui-danger-bg); color: var(--ui-danger); }
.obs-alert-category { color: var(--ui-link); font-size: 12px; text-transform: uppercase; }
.obs-alert-message { color: var(--ui-secondary); flex: 1; }
.obs-alert-node { color: var(--ui-link); font-size: 12px; font-family:var(--ui-font); }

/* ── Recommendations ── */
.obs-recs-list { display: flex; flex-direction: column; gap: 0.5rem; }
.obs-rec-item {
  display: flex; align-items: center; gap: 0.75rem;
  padding: 0.7rem 1rem; border-radius: var(--ui-radius); font-size: 0.82rem;
  background: var(--ui-surface); border: 1px solid var(--ui-border);
  border-left: 3px solid var(--ui-control);
}
.obs-rec-type {
  font-weight: 600; font-size: 12px; padding: 0.1rem 0.4rem;
  border-radius: 3px; background: var(--ui-raised); color: var(--ui-link);
  text-transform: uppercase;
}
.obs-rec-message { color: var(--ui-secondary); flex: 1; }

/* ── Scale Signal Recommendations ── */
.obs-scaling-recs {
  display: flex; gap: 0.5rem; margin-top: 0.5rem; flex-wrap: wrap;
}
.obs-rec-badge {
  padding: 0.25rem 0.6rem; border-radius: var(--ui-radius); font-size: 12px;
  font-weight: 600; letter-spacing: 0.02em;
}
.rec-session { background: var(--ui-raised); color: var(--ui-link); border: 1px solid var(--ui-border); }
.rec-node { background: var(--ui-warning-bg); color: var(--ui-warning); border: 1px solid var(--ui-warning-bg); }
.obs-scaling-reasons { margin-top: 0.5rem; }
.obs-reason { color: var(--ui-link); font-size: 12px; line-height: 1.5; }

/* ── Media Session Capacity ── */
.obs-session-capacity {
  background: var(--ui-surface); border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); padding: 1rem 1.2rem;
}
.obs-cap-row {
  display: flex; justify-content: space-between; align-items: center;
  padding: 0.45rem 0; border-bottom: 1px solid var(--ui-border);
}
.obs-cap-row:last-of-type { border-bottom: none; }
.obs-cap-label { font-size: 0.82rem; color: var(--ui-link); }
.obs-cap-value { font-size: 0.85rem; font-weight: 600; color: var(--ui-text); }
.obs-cap-ok { color: var(--ui-success); }
.obs-cap-warn { color: var(--ui-warning); }
.obs-cap-dim { color: var(--ui-link); font-weight: 400; }
.obs-scale-alert {
  margin-top: 0.75rem; padding: 0.5rem 0.8rem; border-radius: var(--ui-radius);
  background: var(--ui-danger-bg); border: 1px solid var(--ui-danger-bg);
  font-size: 12px; color: var(--ui-warning); font-weight: 500;
}
.obs-formula {
  margin-top: 0.5rem; padding: 0.6rem 0.8rem; border-radius: var(--ui-radius);
  background: var(--ui-raised); border: 1px solid var(--ui-border);
}
.obs-formula-label {
  font-size: 12px; color: var(--ui-link); text-transform: uppercase;
  letter-spacing: 0.04em; display: block; margin-bottom: 0.3rem;
}
.obs-formula-code {
  font-family: 'JetBrains Mono', monospace; font-size: 12px;
  color: var(--ui-link); line-height: 1.6; white-space: pre-wrap;
}
</style>
