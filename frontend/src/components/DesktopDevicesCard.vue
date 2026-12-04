<script setup lang="ts">
/** Profile -> Security: the computers (KINOSOTA Player) bound to this account; one slot for every plan. */
import { onMounted, ref } from 'vue'
import { Monitor } from 'lucide-vue-next'
import { language, tr } from '../i18n'
import { DESKTOP_DEVICE_LIMIT, desktopDevicesApi, type DesktopDevice } from '@/lib/desktopDevices'

const devices = ref<DesktopDevice[]>([])
const limit = ref(DESKTOP_DEVICE_LIMIT)
const loaded = ref(false)
const busyId = ref('')
const error = ref('')
const message = ref('')

function when(value: string | null): string {
  return value ? new Date(value).toLocaleString(language.value === 'ru' ? 'ru-RU' : 'en-US') : '—'
}

async function load() {
  try {
    const list = await desktopDevicesApi.list()
    devices.value = Array.isArray(list?.devices) ? list.devices : []
    limit.value = typeof list?.limit === 'number' ? list.limit : DESKTOP_DEVICE_LIMIT
    loaded.value = true
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : ''
  }
}

async function revoke(device: DesktopDevice) {
  if (busyId.value) return
  if (!window.confirm(tr(`Отвязать «${device.name}»? Плеер на этом компьютере сразу выйдет из аккаунта, а место освободится для другого компьютера.`, `Unlink “${device.name}”? The player on that computer is signed out at once and the slot is freed for another computer.`))) return
  busyId.value = device.id
  message.value = ''
  error.value = ''
  try {
    await desktopDevicesApi.revoke(device.id)
    message.value = tr('Компьютер отвязан. Теперь можно войти в плеер на другом компьютере.', 'Computer unlinked. You can now sign in to the player on another computer.')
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
  <section class="desktop-devices-card" data-testid="desktop-devices">
    <div class="desktop-devices-head">
      <span class="desktop-devices-symbol" aria-hidden="true"><Monitor :size="26" /></span>
      <div>
        <p class="desktop-devices-eyebrow">{{ tr('КОМПЬЮТЕРЫ', 'COMPUTERS') }}</p>
        <h2 data-testid="desktop-devices-title">{{ tr('Компьютеры', 'Computers') }} ({{ devices.length }} {{ tr('из', 'of') }} {{ limit }})</h2>
      </div>
    </div>
    <p class="desktop-devices-muted">{{ tr('KINOSOTA Player можно использовать на ' + limit + ' компьютере (одинаково для всех тарифов). Вход на ПК сохраняется 365 дней, выход в браузере его не завершает. Чтобы войти на другом компьютере, отвяжите текущий.', 'KINOSOTA Player works on ' + limit + ' computer per account, the same for every plan. The PC stays signed in for 365 days and a browser logout does not end it. To sign in on another computer, unlink the current one.') }}</p>
    <p v-if="error" role="alert" class="desktop-devices-error" data-testid="desktop-devices-error">{{ error }}</p>
    <p v-if="message" role="status" class="desktop-devices-ok" data-testid="desktop-devices-message">{{ message }}</p>
    <p v-if="loaded && !devices.length" class="desktop-devices-muted" data-testid="desktop-devices-empty">{{ tr('Привязанных компьютеров нет. Компьютер привяжется при первом входе в KINOSOTA Player.', 'No computers linked yet. A computer is linked on the first sign-in to KINOSOTA Player.') }}</p>
    <ul class="desktop-devices-list">
      <li v-for="device in devices" :key="device.id" data-testid="desktop-device-row">
        <div>
          <strong>{{ device.name }}</strong><span v-if="device.current" class="desktop-device-current">{{ tr('этот компьютер', 'this computer') }}</span>
          <small>{{ tr('Привязан', 'Linked') }} · {{ when(device.created_at) }}</small>
          <small>{{ tr('Последняя активность', 'Last activity') }} · {{ when(device.last_seen_at) }}</small>
        </div>
        <button type="button" class="desktop-unlink" :disabled="busyId === device.id" data-testid="desktop-device-unlink" @click="revoke(device)">{{ tr('Отвязать', 'Unlink') }}</button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.desktop-devices-card{position:relative;border:1px solid #273f59;border-radius:12px;padding:26px;background:radial-gradient(ellipse at top right,#12376850,transparent 70%),linear-gradient(145deg,#0b1829,#08121c);color:#f2f6ff;min-width:0}
.desktop-devices-head{display:flex;gap:16px;align-items:flex-start;margin-bottom:14px}.desktop-devices-head>div{min-width:0}
.desktop-devices-symbol{width:54px;height:54px;display:flex;align-items:center;justify-content:center;border:1px solid #234f9e;border-radius:12px;background:linear-gradient(135deg,#0a3880,#082856);color:#80c8ff;flex-shrink:0}
.desktop-devices-eyebrow{color:#59b5ff;font-size:14px;letter-spacing:.08em;margin:3px 0 8px}h2{font-size:22px;margin:0;letter-spacing:-.025em}
.desktop-devices-muted{color:#b7c8dc;line-height:1.6;font-size:15px}.desktop-devices-error{color:#ff8ba3}.desktop-devices-ok{color:#6ce6c7}
.desktop-devices-list{list-style:none;padding:0;margin:14px 0 0;border-top:1px solid #273e54}.desktop-devices-list li{display:flex;gap:14px;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid #273e54}
.desktop-devices-list li>div{min-width:0}.desktop-devices-list small{display:block;color:#b7c8dc;font-size:14px;overflow-wrap:anywhere}.desktop-devices-list strong{overflow-wrap:anywhere}
.desktop-device-current{display:inline-block;margin-left:10px;padding:2px 10px;border-radius:24px;background:#0b352e;color:#6ce6c7;font-size:13px}
.desktop-unlink{border:1px solid #f06883;border-radius:8px;padding:10px 16px;background:#0c1520;color:#ff8ba3;font:inherit;font-size:14px;font-weight:600;cursor:pointer;flex-shrink:0}.desktop-unlink:disabled{opacity:.5;cursor:wait}.desktop-unlink:hover:not(:disabled){background:#321c2a}
.desktop-unlink:focus-visible{outline:2px solid #9ed8ff;outline-offset:4px}
@media(max-width:640px){.desktop-devices-card{padding:20px}.desktop-devices-list li{flex-wrap:wrap}}
</style>
