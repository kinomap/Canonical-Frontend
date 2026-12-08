<script setup lang="ts">
// Torrent engine of a torrent node.
//  * kinomap-node >= 2.0.0: built-in libtorrent (hash-pinned wheel inside the node
//    release). No third-party TorrServer, no ServiceVersion updater: the engine is
//    updated by a node Redeploy only. Facts come from the node heartbeat
//    (torrent_services.services.libtorrent) and GET /admin/services/versions `engines`.
//  * 1.x nodes (until Redeploy): TorrServer card + its ServiceVersion updater (fallback).
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import axios from 'axios'
import ServiceVersion from './ServiceVersion.vue'
import { isLibtorrentNode } from '../lib/torrentTuning'

type ServiceFacts = { status: string; version: string | null; latency_ms: number | null; saved_torrents?: number | null; loaded?: number | null; disk_pressure?: boolean | null }
const props = defineProps<{ nodeId?: string; nodeVersion?: string | null; redeployable?: boolean; observation?: { observed_at: string; services: Record<string, ServiceFacts>; cache?: Record<string, any> | null } | null }>()
const emit = defineEmits<{ (e: 'redeploy'): void }>()
const now = ref(Date.now()); let timer: ReturnType<typeof setInterval> | undefined
const engine = ref<Record<string, any> | null>(null)
onMounted(() => { timer = setInterval(() => { now.value = Date.now() }, 1000); loadEngine() })
onUnmounted(() => { if (timer) clearInterval(timer) })
const age = computed(() => props.observation ? Math.floor((now.value - Date.parse(props.observation.observed_at)) / 1000) : null)
const fresh = computed(() => age.value !== null && Number.isFinite(age.value) && age.value >= -10 && age.value <= 90)
const libtorrent = computed(() => isLibtorrentNode(props.nodeVersion, props.observation?.services))
const lt = computed<ServiceFacts | null>(() => props.observation?.services?.libtorrent ?? null)
const ltVersion = computed(() => lt.value?.version || engine.value?.engine_version || null)
const ltTorrents = computed(() => lt.value?.saved_torrents ?? engine.value?.torrents ?? null)
const ltLoaded = computed(() => lt.value?.loaded ?? engine.value?.loaded ?? null)
const cacheUsed = computed(() => {
  const used = props.observation?.cache?.used_bytes
  return typeof used === 'number' ? `${(used / 1024 ** 3).toFixed(1)} ГиБ` : null
})
const ltStatus = computed(() => !fresh.value ? 'Не подтверждено' : lt.value?.status === 'healthy' ? 'Работает' : 'Недоступен')

// `engines` of GET /admin/services/versions: same facts as seen by the server
// (freshness, node version); read-only, never an update action.
async function loadEngine() {
  if (!props.nodeId || !libtorrent.value) return
  try {
    const resp = await axios.get('/api/v1/admin/services/versions', { headers: { Authorization: `Bearer ${localStorage.getItem('admin_token') || 'cookie-session'}` } })
    const rows = Array.isArray(resp.data?.engines) ? resp.data.engines : []
    engine.value = rows.find((row: any) => row?.target === props.nodeId) || null
  } catch { engine.value = null }
}
watch(libtorrent, value => { if (value) loadEngine() })
</script>
<template>
  <section class="ts-panel" aria-label="Torrent services">
    <h2>Торрент-сервисы</h2>
    <p v-if="!observation" role="status">Телеметрия ещё не получена. Состояние сервисов не подтверждено.</p>
    <p v-else>{{ fresh ? 'Подтверждено нодой' : 'Данные устарели — текущее состояние неизвестно' }} · {{ age }} с назад</p>

    <template v-if="libtorrent">
      <div class="ts-grid" data-test="libtorrent-engine"><article>
        <h3>Встроенный движок libtorrent</h3>
        <strong>{{ ltStatus }}</strong>
        <span>Версия libtorrent: {{ ltVersion || 'не получена' }}</span>
        <span>Нода: {{ engine?.node_version || nodeVersion || '—' }}</span>
        <span>Загружено в сессию: {{ fresh ? (ltLoaded ?? 'нет данных') : 'нет актуальных данных' }}</span>
        <span>Релизов в кэше: {{ fresh ? (ltTorrents ?? 'нет данных') : 'нет актуальных данных' }}<template v-if="fresh && cacheUsed"> · {{ cacheUsed }}</template></span>
        <span v-if="fresh && lt?.disk_pressure" class="ts-bad">Мало места на томе кэша</span>
        <span>Отклик: {{ lt?.latency_ms ?? '—' }} мс</span>
      </article><article>
        <h3>Обновление движка</h3>
        <span>libtorrent входит в релиз kinomap-node (закреплённая по хэшу сборка) — отдельного сервиса и образа TorrServer больше нет.</span>
        <span>Новые версии libtorrent CI проверяет сам (unit + тест целостности движка) и выпускает подписанный релиз ноды; в карточке «Обновления kinomap-node и libtorrent» его можно проверить и скачать на VPS 1.</span>
        <span>На ноду релиз попадает только через <strong>Redeploy</strong>: кэш на NVMe, fast-resume и профиль сохраняются.</span>
        <button v-if="redeployable" type="button" class="ts-btn" data-test="engine-redeploy" @click="emit('redeploy')">Redeploy ноды</button>
      </article></div>
      <p>Движок закрыт от браузера: плеер получает только проверенные по SHA-1 байты через nginx ноды. Jackett — общий сервис поиска вне пакета ноды; его состояние здесь не измеряется. Работа движка не подтверждает готовность конкретного фильма.</p>
    </template>

    <template v-else>
      <div class="ts-grid"><article v-for="name in ['torrserver']" :key="name">
        <h3>TorrServer</h3>
        <strong>{{ !fresh ? 'Не подтверждено' : observation?.services[name]?.status === 'healthy' ? 'Работает' : 'Недоступен' }}</strong>
        <span v-if="!nodeId">Версия: {{ observation?.services[name]?.version || 'не получена' }}</span>
        <span>Отклик: {{ observation?.services[name]?.latency_ms ?? '—' }} мс</span>
        <span>Сохранено в TorrServer: {{ fresh ? (observation?.services[name]?.saved_torrents ?? 'нет данных') : 'нет актуальных данных' }}</span>
      </article></div>
      <ServiceVersion v-if="nodeId" service="torrserver" :target="nodeId" />
      <p class="ts-hint" data-test="torrserver-legacy">Нода на версии 1.x. С kinomap-node 2.0.0 TorrServer заменён встроенным libtorrent с NVMe-кэшем: выполните Redeploy — старый контейнер, образ и тома TorrServer будут удалены.</p>
      <p>TorrServer закрыт от браузера. Jackett — общий сервис поиска вне пакета ноды; его состояние здесь не измеряется. Работа TorrServer не подтверждает готовность фильма. Сетевой показатель worker не включает весь трафик TorrServer и пиров; ёмкость торрент-ноды ещё не измерена. Автообновление TorrServer по умолчанию выключено и включается отдельно чекбоксом «Автообновление» в карточке версии; ручное обновление — кнопкой «Обновить сервис» с автоматическим откатом.</p>
    </template>
  </section>
</template>
<style scoped>
.ts-panel{border:1px solid var(--ui-border,#454545);border-radius:12px;padding:24px;margin:24px 0;color:var(--ui-text,#eee)}.ts-panel h2{font-size:20px;line-height:28px;margin:0 0 12px}.ts-panel p{font-size:14px;line-height:22px;color:var(--ui-text-muted,#bdbdbd);margin:12px 0}.ts-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.ts-grid article{display:flex;flex-direction:column;gap:8px;padding:16px;background:var(--ui-surface,#202020);border:1px solid var(--ui-border,#454545);border-radius:8px;font-size:14px;line-height:22px}.ts-grid h3{font-size:16px;margin:0}.ts-grid span{overflow-wrap:anywhere}.ts-bad{color:#e5534b}.ts-btn{align-self:flex-start;padding:8px 14px;border-radius:8px;border:1px solid var(--ui-accent,#58a6ff);background:transparent;color:var(--ui-accent,#58a6ff);font-weight:600;cursor:pointer}@media(max-width:600px){.ts-panel{padding:16px}.ts-grid{grid-template-columns:minmax(0,1fr)}}
</style>
