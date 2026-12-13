<script setup lang="ts">
// 0.4.9: how to pick / upgrade a VPS for a torrent node (kinomap-node >= 2.0.0,
// embedded libtorrent + NVMe cache). No MTProto / Telegram here: those apply to
// Telegram media nodes only (MediaVpsGuide). Notes codes are explained with the
// same texts the node detail page uses (lib/torrentTuning.ts NOTE_TEXT).
import { computed } from 'vue'
import { NOTE_TEXT } from '../lib/torrentTuning'

const props = defineProps<{ notes?: string[] }>()
const active = computed(() => new Set(props.notes || []))
const codes = Object.keys(NOTE_TEXT)
</script>

<template>
  <aside class="tvg" aria-label="Памятка: VPS для торрент-ноды">
    <h3>Памятка: VPS для торрент-ноды (libtorrent + NVMe)</h3>
    <p class="tvg-lead">
      Торрент-нода качает раздачу у пиров встроенным движком libtorrent, проверяет каждый кусок по SHA-1 и отдаёт
      плееру только проверенные байты. Скорость старта и перемотки определяют диск и память; Telegram-сессии и MTProto
      этой ноде не нужны.
    </p>

    <h4>Что выбрать</h4>
    <dl>
      <div><dt>CPU</dt><dd>2–4 vCPU. Хеширование кусков и TLS лёгкие; больше ядер — больше одновременных торрентов в Mid/Max.</dd></div>
      <div><dt>RAM</dt><dd>Минимум 4 ГиБ (Min), комфортно 8 ГиБ (Mid/Max). Меньше ~3.5 ГиБ — только безопасный режим. Префлайт установки откажет при MemTotal &lt; 3 ГиБ (3072 МиБ) или, на чистом VPS, при свободной RAM &lt; 2,25 ГиБ; тариф «4 ГБ» (ОС видит ~3,8 ГиБ) проходит, «2 ГБ» — нет. При Redeploy память, занятая самой нодой, не мешает. Ошибка префлайта показывает реально измеренные CPU / RAM / диск.</dd></div>
      <div><dt>Диск</dt><dd><strong>NVMe</strong> 80–200 ГиБ и больше: кэш хранит уже просмотренные релизы, повторный старт — с диска за доли секунды. SSD допустим, HDD не рекомендуется (мало IOPS).</dd></div>
      <div><dt>Сеть</dt><dd>1 Гбит/с, безлимит или 10–30 ТБ/мес. Входящий торрент-трафик тоже считается провайдером.</dd></div>
      <div><dt>ОС</dt><dd>Ubuntu 22.04 / 24.04 LTS, виртуализация KVM (не OpenVZ/LXC). Docker и WireGuard ставятся при установке ноды.</dd></div>
    </dl>

    <h4>Как считаются Min / Mid / Max</h4>
    <ul>
      <li>Резерв ОС: <strong>max(1 ГиБ, 15 % RAM)</strong>; сервисы ноды (nginx, реклама): <strong>384 МиБ</strong> — вне контейнера движка.</li>
      <li>Лимит контейнера worker = RAM − резерв ОС − сервисы; из него 192 МиБ на сам worker, остальное — потолок движка.</li>
      <li>RAM-бюджет движка: 60 % / 75 % / 85 % потолка — никогда 100 %.</li>
      <li>Квота NVMe: 25 % / 50 % / 80 % от (свободно + уже в кэше − резерв ФС <strong>max(5 ГиБ, 10 % тома)</strong>).</li>
      <li>Сервер пересчитывает цифры под реальное железо этой ноды после каждого heartbeat; переключение применяется без SSH за ≤ 15 с.</li>
    </ul>

    <h4>Апгрейд VPS</h4>
    <ul>
      <li><strong>Добавили RAM</strong> — выполните <strong>Redeploy</strong>: лимит контейнера задаётся при развёртывании (подсказка «RAM увеличена — нужен Redeploy»). Кэш и профиль сохраняются.</li>
      <li><strong>Расширили диск</strong> — Redeploy не нужен: квота пересчитается по свободному месту автоматически.</li>
      <li><strong>Поменяли тариф на HDD → NVMe</strong> — переустановите ноду на новом VPS; старый удаляйте через «Удалить ноду».</li>
    </ul>

    <h4>Расшифровка подсказок ноды</h4>
    <dl class="tvg-notes">
      <div v-for="code in codes" :key="code" :class="['tvg-note', 'tvg-' + NOTE_TEXT[code].level, { 'tvg-active': active.has(code) }]">
        <dt><code>{{ code }}</code> — {{ NOTE_TEXT[code].title }}<span v-if="active.has(code)" class="tvg-now">сейчас у этой ноды</span></dt>
        <dd>{{ NOTE_TEXT[code].text }}</dd>
      </div>
    </dl>
  </aside>
</template>

<style scoped>
.tvg { border: 1px solid var(--ui-border, #454545); border-radius: 12px; padding: 20px; background: var(--ui-surface, #202020); color: var(--ui-text, #eee); }
.tvg h3 { font-size: 18px; line-height: 26px; margin: 0 0 8px; }
.tvg h4 { font-size: 15px; margin: 20px 0 8px; }
.tvg-lead, .tvg li, .tvg dd { font-size: 14px; line-height: 22px; color: var(--ui-text-muted, #bdbdbd); }
.tvg-lead { margin: 0; }
.tvg ul { margin: 0; padding-left: 20px; }
.tvg dl { margin: 0; }
.tvg dl div { display: grid; grid-template-columns: 80px 1fr; gap: 12px; margin: 8px 0; }
.tvg dt { font-weight: 600; font-size: 14px; }
.tvg dd { margin: 0; }
.tvg-notes div { grid-template-columns: 1fr; gap: 4px; padding: 10px 12px; border-radius: 8px; border: 1px solid transparent; }
.tvg-note.tvg-active { border-color: var(--ui-warning, #d4a72c); background: rgba(212, 167, 44, .08); }
.tvg-crit.tvg-active { border-color: var(--ui-danger, #e5534b); background: rgba(229, 83, 75, .08); }
.tvg-now { margin-left: 8px; font-size: 12px; font-weight: 600; color: var(--ui-warning, #d4a72c); }
.tvg code { font-size: 12px; }
@media (max-width: 480px) { .tvg dl div { grid-template-columns: 1fr; gap: 4px; } .tvg { padding: 16px; } }
</style>
