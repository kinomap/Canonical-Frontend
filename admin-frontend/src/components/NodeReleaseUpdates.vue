<script setup lang="ts">
// 0.5.0 — updates of kinomap-node and its built-in libtorrent for the whole fleet.
// Pipeline: CI (kinomap/node node-release.yml) bumps libtorrent, runs unit + engine
// integrity tests, merges to main and signs node-v<version>; VPS 1 (host updater)
// verifies the signature with the pinned key and downloads the release only on an
// explicit «Скачать на VPS 1». Nodes are switched by the owner with Redeploy.
// Contract: lib/nodeReleases.ts (Canonical-Backend application/node_release_updates.py).
import { computed, onMounted, onUnmounted, ref } from 'vue'
import axios from 'axios'
import { addToast } from '../toast'
import {
  errorText, fmtTime, installResultText, libtorrentSourceText, profileText, readyReleases,
  safeRunUrl, shortCommit, stepText, summary, compareVersions, type NodeUpdatesView,
} from '../lib/nodeReleases'

// nodeId (StreamNode.node_id): highlight this node and offer its Redeploy.
const props = defineProps<{ nodeId?: string | null; redeployable?: boolean }>()
const emit = defineEmits<{ (e: 'redeploy'): void }>()

const BASE = '/api/v1/admin/media/node-updates'
const view = ref<NodeUpdatesView | null>(null)
const loading = ref(true)
const loadError = ref<string | null>(null)
const checking = ref(false)
const installing = ref<string | null>(null)
const confirmVersion = ref<string | null>(null)
const help = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false
// Admin cookie session (httpClient drops the marker); never 'Bearer null'.
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token') || 'cookie-session'}` } })

const status = computed(() => summary(view.value))
const ready = computed(() => readyReleases(view.value))
const result = computed(() => installResultText(view.value?.install_result ?? null))
const busy = computed(() => !!view.value?.check_pending || !!view.value?.install_pending)
const thisNode = computed(() => props.nodeId ? view.value?.nodes.find(n => n.node_id === props.nodeId) ?? null : null)
const thisBehind = computed(() => !!props.nodeId && !!view.value?.redeploy_pending.includes(props.nodeId))
const releases = computed(() => [...(view.value?.releases || [])].sort((a, b) => compareVersions(b.version, a.version)))
const staleCheck = computed(() => view.value?.check_ok === false && !!view.value?.check_error)

function schedule() {
  if (disposed) return
  if (timer) clearTimeout(timer)
  // The host updater picks requests up within ~1 min: poll faster while one is pending.
  timer = setTimeout(load, busy.value ? 5000 : 30000)
}

async function load() {
  try {
    const resp = await axios.get(BASE, auth())
    view.value = resp.data
    loadError.value = null
  } catch {
    loadError.value = 'Не удалось получить состояние обновлений нод.'
  } finally {
    loading.value = false
    schedule()
  }
}

async function check() {
  if (checking.value || view.value?.check_pending) return
  checking.value = true
  try {
    await axios.post(`${BASE}/check`, {}, auth())
    if (view.value) view.value = { ...view.value, check_pending: true }
    addToast('Проверка запрошена. VPS 1 сверит GitHub и PyPI в течение минуты.', 'success')
  } catch {
    addToast('Не удалось запросить проверку обновлений', 'error')
  } finally {
    checking.value = false
    schedule()
  }
}

async function install(version: string) {
  if (installing.value || view.value?.install_pending) return
  installing.value = version
  try {
    await axios.post(`${BASE}/install`, { version }, auth())
    if (view.value) view.value = { ...view.value, install_pending: version, install_result: null }
    confirmVersion.value = null
    addToast(`Скачивание ${version} на VPS 1 запрошено. Ноды не перезапускаются до Redeploy.`, 'success')
  } catch (err: any) {
    const code = err?.response?.data?.detail?.code
    addToast(typeof code === 'string' ? errorText(code) : 'Не удалось запросить скачивание релиза', 'error')
  } finally {
    installing.value = null
    schedule()
  }
}

onMounted(load)
onUnmounted(() => { disposed = true; if (timer) clearTimeout(timer) })
</script>

<template>
  <section class="nru" aria-label="Обновления kinomap-node и libtorrent" data-test="node-release-updates">
    <header class="nru-head">
      <div>
        <h2>Обновления kinomap-node и libtorrent</h2>
        <p class="nru-sub">Проверенные CI и подписанные релизы · скачиваются на VPS 1 по кнопке · ноды переходят на них через Redeploy</p>
      </div>
      <div class="nru-actions">
        <button type="button" class="nru-q" :aria-expanded="help" aria-label="Как работают обновления" @click="help = !help">?</button>
        <button type="button" class="nru-btn" data-test="node-updates-check" :disabled="checking || !!view?.check_pending" @click="check">
          {{ view?.check_pending ? 'Проверяем…' : checking ? 'Запрос…' : 'Проверить обновления' }}
        </button>
      </div>
    </header>
    <div v-if="help" class="nru-pop" role="note">
      <p>Раз в сутки CI репозитория ноды сравнивает libtorrent на PyPI с закреплённой версией. Новая версия собирается в отдельной ветке, проходит unit-тесты
        и тест целостности движка (SHA-1 байт, seek, ZERO MEDIA); только при 100 % зелёных тестах она вливается в main и получает подписанный тег <code>node-v…</code>.
        Если тесты упали — релиза нет, ноды остаются на текущей версии, а здесь появляется «нужен ручной разбор».</p>
      <p>«Проверить обновления» — VPS 1 сразу сверяет GitHub и PyPI (иначе раз в 6 ч). «Скачать на VPS 1» — VPS 1 проверяет подпись закреплённым ключом,
        совпадение манифеста с git и кладёт релиз рядом с прежними. Работающие ноды при этом не меняются: переход — <strong>Redeploy</strong> каждой ноды
        (кэш на NVMe, fast-resume и профиль сохраняются). До Redeploy Security Center (SC-015) показывает, какие ноды отстают.</p>
    </div>

    <div v-if="loading" class="nru-muted" role="status">Загрузка состояния обновлений…</div>
    <p v-else-if="loadError && !view" class="nru-bad" role="alert">{{ loadError }}</p>

    <template v-else-if="view">
      <div :class="['nru-status', 'nru-' + status.tone]" data-test="node-updates-status" role="status">
        <strong>{{ status.title }}</strong>
        <span>{{ status.text }}</span>
      </div>
      <p v-if="staleCheck" class="nru-warn" data-test="node-updates-check-error" role="alert">
        Последняя проверка не удалась: {{ errorText(view.check_error) }}
        <template v-if="view.verified_at"> Показаны данные проверки от {{ fmtTime(view.verified_at) }}.</template>
      </p>
      <p v-if="result" :class="'nru-' + result.tone" data-test="node-updates-install-result">{{ result.text }}</p>

      <div class="nru-grid">
        <article data-test="node-updates-versions">
          <h3>Версии</h3>
          <span>Релиз на VPS 1: <b>{{ view.current || '—' }}</b> <small>{{ shortCommit(view.current_commit) }}</small></span>
          <span>libtorrent в нём: <b>{{ view.current_libtorrent || '—' }}</b> <small>{{ libtorrentSourceText(view.current_libtorrent_source) }}</small></span>
          <span>libtorrent на PyPI: <b>{{ view.upstream_libtorrent || '—' }}</b></span>
          <span>Проверено: {{ fmtTime(view.checked_at) }}<template v-if="view.check_pending"> · ждём VPS 1…</template></span>
          <span v-if="view.installed.length > 1" class="nru-muted">Хранятся на VPS 1: {{ view.installed.join(', ') }}</span>
        </article>
        <article v-if="thisNode" data-test="node-updates-this-node">
          <h3>Эта нода</h3>
          <span>kinomap-node: <b>{{ thisNode.version || '—' }}</b> <small>{{ shortCommit(thisNode.commit) }}</small></span>
          <span v-if="thisNode.profile === 'torrent'">libtorrent: <b>{{ thisNode.libtorrent || 'нет данных' }}</b></span>
          <span v-if="thisBehind" class="nru-warn">Нода не на релизе {{ view.current }} — нужен Redeploy.</span>
          <span v-else class="nru-ok">Нода на последнем релизе VPS 1.</span>
          <button v-if="thisBehind && redeployable" type="button" class="nru-btn" data-test="node-updates-redeploy" @click="emit('redeploy')">Redeploy ноды</button>
        </article>
      </div>

      <!-- Verified releases offered by CI (signed node-v<version>) -->
      <h3 class="nru-h3">Проверенные релизы</h3>
      <p v-if="!releases.length" class="nru-muted">Подписанных релизов CI пока нет.</p>
      <ul v-else class="nru-list" data-test="node-updates-releases">
        <li v-for="rel in releases" :key="rel.version" :class="{ 'nru-ready': ready.includes(rel) }">
          <div>
            <strong>{{ rel.version }}</strong> · libtorrent {{ rel.libtorrent }} · <small>{{ shortCommit(rel.commit) }}</small>
            <span v-if="rel.installed" class="nru-badge">на VPS 1</span>
            <span v-else-if="!rel.compatible" class="nru-badge nru-bad">несовместим — ручной разбор</span>
            <span v-else-if="!rel.newer" class="nru-badge nru-muted">старее текущего</span>
            <div class="nru-muted">
              Тесты: unit {{ rel.tests?.unit || '—' }}, целостность движка {{ rel.tests?.integrity || '—' }} · {{ fmtTime(rel.created_at) }}
              <a v-if="safeRunUrl(rel.tests?.run_url)" :href="safeRunUrl(rel.tests?.run_url)!" target="_blank" rel="noopener noreferrer">CI</a>
            </div>
          </div>
          <template v-if="ready.includes(rel)">
            <button v-if="confirmVersion !== rel.version" type="button" class="nru-btn" :data-test="'node-updates-install-' + rel.version"
                    :disabled="!!view.install_pending || !!installing" @click="confirmVersion = rel.version">
              {{ view.install_pending === rel.version ? 'Скачивается…' : 'Скачать на VPS 1' }}
            </button>
            <div v-else class="nru-confirm" role="alertdialog" :aria-label="'Подтверждение скачивания ' + rel.version">
              <span>Скачать {{ rel.version }} на VPS 1? Ноды не изменятся до Redeploy.</span>
              <button type="button" class="nru-btn" :disabled="!!installing" data-test="node-updates-install-confirm" @click="install(rel.version)">{{ installing ? 'Запрос…' : 'Да, скачать' }}</button>
              <button type="button" class="nru-link" @click="confirmVersion = null">Отмена</button>
            </div>
          </template>
        </li>
      </ul>

      <!-- CI attempts that did not produce a release -->
      <template v-if="view.failed.length">
        <h3 class="nru-h3">Не прошли проверку CI</h3>
        <ul class="nru-list" data-test="node-updates-failed">
          <li v-for="f in view.failed" :key="f.libtorrent">
            <div>
              <strong class="nru-bad">libtorrent {{ f.libtorrent }}</strong> — {{ stepText(f.step) }} · {{ fmtTime(f.at) }}
              <a v-if="safeRunUrl(f.run_url)" :href="safeRunUrl(f.run_url)!" target="_blank" rel="noopener noreferrer">CI</a>
              <div class="nru-muted">Релиз не выпущен, ноды на прежней версии. Нужен ручной разбор совместимости.</div>
            </div>
          </li>
        </ul>
      </template>

      <!-- Fleet: what each node actually runs (heartbeat) -->
      <h3 class="nru-h3">Ноды</h3>
      <table v-if="view.nodes.length" class="nru-table" data-test="node-updates-nodes">
        <thead><tr><th>Нода</th><th>Профиль</th><th>kinomap-node</th><th>libtorrent</th><th>Статус</th></tr></thead>
        <tbody>
          <tr v-for="n in view.nodes" :key="n.node_id" :class="{ 'nru-this': n.node_id === nodeId }">
            <td>{{ n.node_id }}</td>
            <td>{{ profileText(n.profile) }}</td>
            <td>{{ n.version || '—' }} <small>{{ shortCommit(n.commit) }}</small></td>
            <td>{{ n.profile === 'torrent' ? (n.libtorrent || 'нет данных') : '—' }}</td>
            <td :class="view.redeploy_pending.includes(n.node_id) ? 'nru-warn' : 'nru-ok'">{{ view.redeploy_pending.includes(n.node_id) ? 'нужен Redeploy' : 'актуально' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="nru-muted">Активных нод нет.</p>
    </template>
  </section>
</template>

<style scoped>
.nru { border: 1px solid var(--ui-border, #454545); border-radius: 12px; padding: 24px; margin: 24px 0; color: var(--ui-text, #eee); }
.nru-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; flex-wrap: wrap; }
.nru-head h2 { font-size: 20px; line-height: 28px; margin: 0; }
.nru-sub, .nru-muted { font-size: 14px; line-height: 22px; color: var(--ui-text-muted, #bdbdbd); margin: 4px 0; }
.nru-actions { display: flex; gap: 8px; align-items: center; }
.nru-q { width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--ui-border, #666); background: transparent; color: inherit; font-size: 12px; cursor: pointer; padding: 0; line-height: 20px; }
.nru-pop { font-size: 13px; line-height: 20px; color: var(--ui-text-muted, #bdbdbd); background: var(--ui-surface-2, #2a2a2a); border: 1px solid var(--ui-border, #454545); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
.nru-pop p { margin: 4px 0; }
.nru-status { display: flex; flex-direction: column; gap: 2px; border: 1px solid currentColor; border-radius: 8px; padding: 12px 16px; margin: 12px 0; font-size: 14px; line-height: 21px; }
.nru-status span { color: var(--ui-text, #eee); }
.nru-ok { color: #3fb950; } .nru-warn { color: #d4a72c; } .nru-crit, .nru-bad { color: #e5534b; } .nru-status.nru-muted { color: #9e9e9e; }
.nru-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin: 12px 0; }
.nru-grid article { background: var(--ui-surface, #202020); border: 1px solid var(--ui-border, #454545); border-radius: 8px; padding: 16px; font-size: 14px; line-height: 22px; display: flex; flex-direction: column; gap: 6px; }
.nru-grid h3 { font-size: 15px; margin: 0 0 4px; }
.nru-grid small, .nru-list small, .nru-table small { color: var(--ui-text-muted, #bdbdbd); font-family: monospace; }
.nru-h3 { font-size: 16px; margin: 20px 0 8px; }
.nru-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
.nru-list li { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--ui-border, #454545); border-radius: 8px; font-size: 14px; line-height: 21px; }
.nru-list li.nru-ready { border-color: var(--ui-accent, #58a6ff); }
.nru-list a { color: var(--ui-accent, #58a6ff); margin-left: 6px; }
.nru-badge { font-size: 12px; font-weight: 600; border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; margin-left: 8px; color: var(--ui-accent, #58a6ff); }
.nru-btn { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--ui-accent, #58a6ff); background: transparent; color: var(--ui-accent, #58a6ff); font-weight: 600; cursor: pointer; align-self: flex-start; }
.nru-btn:disabled { opacity: .5; cursor: default; }
.nru-link { background: none; border: none; color: var(--ui-accent, #58a6ff); cursor: pointer; font-size: 14px; padding: 4px; }
.nru-confirm { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.nru-table { width: 100%; border-collapse: collapse; font-size: 14px; }
.nru-table th, .nru-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--ui-border, #3a3a3a); }
.nru-table th { color: var(--ui-text-muted, #bdbdbd); font-weight: 600; }
.nru-this td { background: rgba(88, 166, 255, .08); }
@media (max-width: 600px) { .nru { padding: 16px; } .nru-table { display: block; overflow-x: auto; } }
</style>
