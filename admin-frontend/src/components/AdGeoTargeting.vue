<script setup lang="ts">
// 0.4.6 server-side geo targeting: «Везде» or selected countries / regions / cities.
// Search results are always shown as «Город · Область · Страна» so same-named places
// (e.g. several «Александровка») are never confused. Viewer location is resolved on the
// Backend from an offline DB-IP City Lite database (CC BY 4.0) — nothing leaves the stack.
// «Проверить IP» asks the same Backend resolver (POST /admin/ads/geo/resolve) where an
// address is located and whether the current selection would show the ad to that viewer.
import {ref,computed,watch,onMounted,onBeforeUnmount} from 'vue'
import axios from 'axios'
const props=defineProps<{modelValue:any,disabled?:boolean}>()
const emit=defineEmits<{(e:'update:modelValue',v:any):void}>()
const base='/api/v1/admin/ads/geo',headers=()=>({Authorization:'Bearer '+(localStorage.getItem('admin_token')||'cookie-session')})
const query=ref(''),results=ref<any[]>([]),searching=ref(false),searchError=ref(''),labels=ref<Record<string,any>>({}),attribution=ref<any[]>([]),geoipReady=ref<boolean|null>(null)
// Several editors can be on one page (Ad Studio + «История расписаний»): radio groups stay separate.
const group='geo-mode-'+Math.random().toString(36).slice(2,10)
const probeIp=ref(''),probing=ref(false),probe=ref<any>(null),probeError=ref('')
let timer:ReturnType<typeof setTimeout>|null=null,seq=0
const geo=()=>props.modelValue&&typeof props.modelValue==='object'?props.modelValue:{mode:'everywhere',places:[]}
function update(v:any){emit('update:modelValue',v)}
function setMode(mode:'everywhere'|'selected'){update({mode,places:mode==='everywhere'?[]:[...(geo().places||[])]})}
function add(item:any){labels.value={...labels.value,[item.id]:item};const places=[...new Set([...(geo().places||[]),item.id])];update({mode:'selected',places});query.value='';results.value=[]}
function remove(id:string){const places=(geo().places||[]).filter((p:string)=>p!==id);update({mode:'selected',places})}
async function describe(ids:string[]){const missing=ids.filter(i=>!labels.value[i]);if(!missing.length)return;try{const r=await axios.get(base+'/places',{params:{ids:missing.join(',')},headers:headers()});const next={...labels.value};for(const it of r.data.items||[])next[it.id]=it;labels.value=next}catch{/* chips fall back to ids */}}
async function search(){const q=query.value.trim();const my=++seq;if(q.length<2){results.value=[];searchError.value='';return}searching.value=true;searchError.value='';try{const r=await axios.get(base+'/search',{params:{q,limit:20},headers:headers()});if(my===seq)results.value=r.data.items||[]}catch(e:any){if(my===seq){results.value=[];searchError.value=e?.response?.data?.detail||'Поиск мест недоступен'}}finally{if(my===seq)searching.value=false}}
watch(query,()=>{if(timer)clearTimeout(timer);timer=setTimeout(search,250)})
watch(()=>geo().places,(p:string[])=>describe(p||[]),{immediate:true})
const probePlace=computed(()=>{const p=probe.value;return p?.resolved?(p.city||p.region||p.country)?.label||'':''})
const probeMatch=computed(()=>{const p=probe.value;if(!p)return null;const g=geo();if(g.mode!=='selected')return true;if(!p.resolved)return false;return [p.country?.id,p.region?.id,p.city?.id].some((id:string|undefined)=>!!id&&(g.places||[]).includes(id))})
async function checkIp(){const ip=probeIp.value.trim();if(!ip||probing.value)return;probing.value=true;probeError.value='';probe.value=null;try{const r=await axios.post(base+'/resolve',{ip},{headers:headers()});probe.value=r.data}catch(e:any){const d=e?.response?.data?.detail;probeError.value=typeof d==='string'?d:'Проверка IP недоступна'}finally{probing.value=false}}
onMounted(async()=>{try{const r=await axios.get(base+'/status',{headers:headers()});attribution.value=r.data.attribution||[];geoipReady.value=r.data.geoip?.ready??r.data.geoip?.loaded??null}catch{attribution.value=[{text:'IP Geolocation by DB-IP',url:'https://db-ip.com',license:'CC BY 4.0'},{text:'GeoNames',url:'https://www.geonames.org',license:'CC BY 4.0'}]}})
onBeforeUnmount(()=>{if(timer)clearTimeout(timer)})
</script>
<template>
  <section class="panel geo-targeting" aria-label="Гео-таргетинг" data-testid="ad-geo">
    <p class="eyebrow">Гео-таргетинг</p><h2>Где показывать по местоположению зрителя</h2>
    <p class="muted">Местоположение определяется на сервере по IP зрителя. «Везде» — показ всем, включая зрителей с неопределённым местоположением.</p>
    <div class="row" role="radiogroup" aria-label="Режим гео-таргетинга">
      <label class="check"><input type="radio" :name="group" :checked="geo().mode!=='selected'" :disabled="disabled" data-testid="ad-geo-everywhere" @change="setMode('everywhere')" />Везде</label>
      <label class="check"><input type="radio" :name="group" :checked="geo().mode==='selected'" :disabled="disabled" data-testid="ad-geo-selected" @change="setMode('selected')" />Только выбранные страны, области и города</label>
    </div>
    <template v-if="geo().mode==='selected'">
      <ul class="geo-chips" aria-label="Выбранные места">
        <li v-for="id in geo().places" :key="id" class="chip" :data-testid="'ad-geo-chip-'+id"><span>{{labels[id]?.label||id}}</span><small v-if="labels[id]">{{labels[id].type_label}}</small><button type="button" :disabled="disabled" :aria-label="'Убрать '+(labels[id]?.label||id)" @click="remove(id)">×</button></li>
      </ul>
      <p v-if="!geo().places?.length" class="error" role="alert">Выберите хотя бы одну страну, область или город либо режим «Везде»</p>
      <label class="geo-search">Найти город, область или страну<input v-model="query" type="search" autocomplete="off" maxlength="80" :disabled="disabled" placeholder="Например: Александровка" data-testid="ad-geo-search" @keydown.enter.prevent /></label>
      <p v-if="searching" class="muted" role="status">Поиск…</p>
      <p v-else-if="searchError" class="error" role="alert">{{searchError}}</p>
      <ul v-if="results.length" class="geo-results" role="listbox" aria-label="Найденные места">
        <li v-for="item in results" :key="item.id" role="option" :aria-selected="geo().places?.includes(item.id)"><button type="button" :disabled="disabled||geo().places?.includes(item.id)" :data-testid="'ad-geo-result-'+item.id" @click="add(item)"><strong>{{item.label}}</strong><small>{{item.type_label}}<template v-if="item.population"> · {{Number(item.population).toLocaleString('ru-RU')}} чел.</template></small></button></li>
      </ul>
      <p v-else-if="query.trim().length>=2&&!searching&&!searchError" class="muted">Ничего не найдено</p>
    </template>
    <p v-if="geoipReady===false" class="error" role="status">База GeoIP не загружена на сервере: выбранные места не совпадут ни с одним зрителем, пока база не будет доставлена.</p>
    <details class="geo-probe" data-testid="ad-geo-probe">
      <summary>Проверить IP-адрес зрителя</summary>
      <div class="row"><input v-model="probeIp" maxlength="64" autocomplete="off" spellcheck="false" placeholder="Например: 203.0.113.7" aria-label="IP-адрес для проверки" data-testid="ad-geo-probe-ip" @keydown.enter.prevent="checkIp" /><button type="button" :disabled="probing||!probeIp.trim()" data-testid="ad-geo-probe-check" @click="checkIp">Проверить</button></div>
      <p v-if="probing" class="muted" role="status">Проверка…</p>
      <p v-else-if="probeError" class="error" role="alert">{{probeError}}</p>
      <template v-else-if="probe">
        <p role="status" data-testid="ad-geo-probe-result">{{probe.ip}}: {{probe.resolved?probePlace:'местоположение не определено'}}</p>
        <p :class="probeMatch?'notice':'error'">{{probeMatch?'✓ Зритель с этого адреса увидит ролик при текущих гео-настройках':'✗ Зритель с этого адреса не увидит ролик при текущих гео-настройках'}}</p>
      </template>
    </details>
    <p class="geo-attribution muted" data-testid="ad-geo-attribution">Данные о местоположении: <template v-for="(a,i) in attribution" :key="a.url"><a :href="a.url" target="_blank" rel="noopener noreferrer">{{a.text}}</a> ({{a.license}})<template v-if="i<attribution.length-1">, </template></template>. Лицензия <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>.</p>
  </section>
</template>
<style scoped>
.geo-chips{display:flex;flex-wrap:wrap;gap:.4rem;list-style:none;padding:0;margin:.6rem 0}
.chip{display:inline-flex;align-items:center;gap:.4rem;padding:.25rem .5rem;border-radius:999px;border:1px solid currentColor;font-size:.9rem}
.chip small{opacity:.7}
.chip button{border:0;background:none;cursor:pointer;font-size:1rem;line-height:1;padding:0 .2rem}
.geo-search{display:flex;flex-direction:column;gap:.3rem;margin-top:.4rem}
.geo-results{list-style:none;padding:0;margin:.4rem 0;max-height:16rem;overflow:auto}
.geo-results button{display:flex;justify-content:space-between;gap:1rem;width:100%;text-align:left;padding:.4rem .5rem;cursor:pointer}
.geo-results small{opacity:.7;white-space:nowrap}
.geo-attribution{font-size:.8rem;margin-top:.8rem}
.geo-probe{margin-top:.6rem}
.geo-probe input{flex:1;min-width:10rem}
</style>
