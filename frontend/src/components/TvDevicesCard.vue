<script setup lang="ts">
/** Profile -> Security: the TVs bound to this account (the limit is the same for every account). */
import { onMounted, ref } from 'vue'
import { Tv } from 'lucide-vue-next'
import { language, tr } from '../i18n'
import { tvDevicesApi, type TvDevice } from '@/lib/tvDevice'
import { TV_DEVICE_LIMIT } from '@/lib/tvConnect'

const devices = ref<TvDevice[]>([])
const limit = ref(TV_DEVICE_LIMIT)
const loaded = ref(false)
const busyId = ref('')
const error = ref('')
const message = ref('')

const KIND_LABELS: Record<string, [string, string]> = {
  tv_web: ['Smart TV (/tv)', 'Smart TV (/tv)'],
  msx: ['Media Station X', 'Media Station X'],
  tv_bridge: ['Старый ТВ через ПК-мост', 'Older TV via PC bridge'],
}

function kind(device: TvDevice): string {
  const label = KIND_LABELS[device.kind]
  return label ? tr(label[0], label[1]) : device.kind
}

function when(value: string | null): string {
  return value ? new Date(value).toLocaleString(language.value === 'ru' ? 'ru-RU' : 'en-US') : '—'
}

async function load() {
  try {
    const list = await tvDevicesApi.list()
    devices.value = Array.isArray(list?.devices) ? list.devices : []
    limit.value = typeof list?.limit === 'number' ? list.limit : TV_DEVICE_LIMIT
    loaded.value = true
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : ''
  }
}

async function revoke(device: TvDevice) {
  if (busyId.value) return
  if (!window.confirm(tr(`Отвязать «${device.name}»? Телевизор потеряет доступ сразу.`, `Unlink “${device.name}”? The TV loses access immediately.`))) return
  busyId.value = device.id
  message.value = ''
  try {
    await tvDevicesApi.revoke(device.id)
    message.value = tr('Телевизор отвязан.', 'TV unlinked.')
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : ''
  } finally {
    busyId.value = ''
  }
}

onMounted(load)
</script>

<template>
  <section class="tv-devices-card" data-testid="tv-devices">
    <div class="tv-devices-head">
      <span class="tv-devices-symbol" aria-hidden="true"><Tv :size="26" /></span>
      <div>
        <p class="tv-devices-eyebrow">{{ tr('ТЕЛЕВИЗОРЫ', 'TELEVISIONS') }}</p>
        <h2 data-testid="tv-devices-title">{{ tr('Телевизоры', 'TVs') }} ({{ devices.length }} {{ tr('из', 'of') }} {{ limit }})</h2>
      </div>
    </div>
    <p class="tv-devices-muted">{{ tr('К аккаунту можно привязать не более ' + limit + ' телевизоров (одинаково для всех тарифов). Браузер место не занимает, компьютеры учитываются отдельно (см. «Компьютеры»).', 'Up to ' + limit + ' TVs per account, the same for every plan. A browser takes no slot; computers have their own limit (see “Computers”).') }}</p>
    <p v-if="error" role="alert" class="tv-devices-error" data-testid="tv-devices-error">{{ error }}</p>
    <p v-if="message" role="status" class="tv-devices-ok">{{ message }}</p>
    <p v-if="loaded && !devices.length" class="tv-devices-muted" data-testid="tv-devices-empty">{{ tr('Привязанных телевизоров нет.', 'No TVs linked yet.') }}</p>
    <ul class="tv-devices-list">
      <li v-for="device in devices" :key="device.id" data-testid="tv-device-row">
        <div>
          <strong>{{ device.name }}</strong>
          <small>{{ kind(device) }}</small>
          <small>{{ tr('Последняя активность', 'Last activity') }} · {{ when(device.last_seen_at) }}</small>
        </div>
        <button type="button" class="tv-unlink" :disabled="busyId === device.id" data-testid="tv-device-unlink" @click="revoke(device)">{{ tr('Отвязать', 'Unlink') }}</button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.tv-devices-card{position:relative;border:1px solid #273f59;border-radius:12px;padding:26px;background:radial-gradient(ellipse at top right,#12376850,transparent 70%),linear-gradient(145deg,#0b1829,#08121c);color:#f2f6ff;min-width:0}
.tv-devices-head{display:flex;gap:16px;align-items:flex-start;margin-bottom:14px}.tv-devices-head>div{min-width:0}
.tv-devices-symbol{width:54px;height:54px;display:flex;align-items:center;justify-content:center;border:1px solid #234f9e;border-radius:12px;background:linear-gradient(135deg,#0a3880,#082856);color:#80c8ff;flex-shrink:0}
.tv-devices-eyebrow{color:#59b5ff;font-size:14px;letter-spacing:.08em;margin:3px 0 8px}h2{font-size:22px;margin:0;letter-spacing:-.025em}
.tv-devices-muted{color:#b7c8dc;line-height:1.6;font-size:15px}.tv-devices-error{color:#ff8ba3}.tv-devices-ok{color:#6ce6c7}
.tv-devices-list{list-style:none;padding:0;margin:14px 0 0;border-top:1px solid #273e54}.tv-devices-list li{display:flex;gap:14px;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid #273e54}
.tv-devices-list li>div{min-width:0}.tv-devices-list small{display:block;color:#b7c8dc;font-size:14px;overflow-wrap:anywhere}
.tv-unlink{border:1px solid #f06883;border-radius:8px;padding:10px 16px;background:#0c1520;color:#ff8ba3;font:inherit;font-size:14px;font-weight:600;cursor:pointer}.tv-unlink:disabled{opacity:.5;cursor:wait}.tv-unlink:hover:not(:disabled){background:#321c2a}
@media(max-width:640px){.tv-devices-card{padding:20px}.tv-devices-list li{flex-wrap:wrap}}
</style>
