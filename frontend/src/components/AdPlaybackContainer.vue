<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { adRequest } from '@/api/client'
import { pendingCues, resolvedCues, type Cue } from '@/utils/adTimeline'
import { isMobileBrowser } from '@/lib/browserCodecs'
import { exitFilmFullscreen, type StageVeil } from '@/lib/stageVeil'
// iOS 15 has no AbortSignal.timeout (Safari 16+): it threw before the first ad request (TZ Block 1).
import { timeoutSignal } from '@/lib/mobileCompat'
// TZ «unified mobile player» Блок Б п.2 (phones): the ad's sound fades in / out through the stage GainNode.
// iOS / iPadOS WebKit phones (0.5.7.11): routeThroughGain refuses there (no MediaElementAudioSourceNode): the ad plays
// its own sound natively, its soft start / end are baked into the file by the Media Node (kinomap-node 2.5.1 afade).
import { AD_FADE_IN_MS, AD_FADE_OUT_MS, fadeMedia, iosStagePhone, releasePlaybackSession, resumeFilmFaded, routeThroughGain } from '@/lib/mobileAudioFade'
import { stageLog } from '@/lib/mobileStageLog'
/**
 * surface: where this playback happens (Ad Studio «Среды показа»); the plan holds only ads enabled there.
 * Smart TV players pass tv_telegram / tv_torrent. Creatives always come straight from a Media Node.
 * Torrent streams have no catalogue id: torrentKind + tmdbId (+ season / episode) name the title.
 * requested=false holds the pre-roll (e.g. while the prestart intro plays): Intro → Pre-roll → film.
 * hostStarts: the host player starts the film itself; the container then resumes `main` only after it
 * actually paused it for an ad, and never plays or pauses it on its own otherwise. A host-started
 * container fetches the plan as soon as it mounts (at the Play click), before `main` exists.
 * `settled` fires once the opening phase is over: the pre-roll ended / was skipped, or the plan
 * is empty, failed or timed out (5 s) — the host may start the film with sound only then.
 * Sound: an ad is a commercial and always starts WITH sound at full volume (the «Смотреть» click is the
 * user gesture), never inheriting the muted warm-up state of the film. Only a NotAllowedError from a
 * strict autoplay policy falls back to muted playback with an «Включить звук» button.
 * Warm-up: the prepared pre-roll is rendered (opacity, never visibility:hidden, so the browser decodes
 * its frames) and `preroll` turns 'ready' only once it can play (canplay / readyState >= 3).
 * `playing` (and the `started` event) mark the real start of the ad picture: a host intro dissolves on it.
 * covered: a host intro is above the container; no «Загрузка рекламы…» caption then.
 * veil (phones only, TZ «mobile player redesign» Blocks В/Г): the host's black transition veil. An ad break
 * then runs strictly in sequence like the Smart TV player: the creative is resolved while the film still
 * plays, the system fullscreen of the film is left, the film (or the previous ad) fades into black, the
 * stage switches under the veil, the veil lifts on the ad's first frame (`playing`), and after the last ad
 * the layer fades into black again before the film comes back (lifted on the film's first frame).
 * Desktop and Smart TV never pass a veil: their flow is unchanged.
 * prepareAllowed (phones, TZ «unified mobile player» Блок Б п.3): `/ads/prepare` (it writes an `ad_deliveries` row) is
 * held back while false — the plan may be read, but no delivery is created before ▶ was tapped and the stream was
 * not refused (no idle delivery with started_at NULL). Default true: desktop / TV are unchanged.
 * manual (phones, TorrentPlayer): the container never starts on its own; the host calls restart() inside the ▶ tap
 * and halt() on stop, so the SAME pre-mounted ad <video> (unlocked in the tap) serves every viewing.
 */
type AdSurface='telegram_browser'|'torrent_browser'|'tv_telegram'|'tv_torrent'
const props=withDefaults(defineProps<{main:HTMLVideoElement|null; targetId?:string; targetType?:'movie'|'episode'; source:string;requested?:boolean;surface?:AdSurface;torrentKind?:'movie'|'tv';tmdbId?:number;season?:number;episode?:number;hostStarts?:boolean;covered?:boolean;veil?:StageVeil|null;beforeBreak?:(()=>Promise<void>|void|undefined)|null;prepareAllowed?:boolean;manual?:boolean}>(),{requested:true,hostStarts:false,covered:false,surface:'telegram_browser',targetId:undefined,targetType:undefined,torrentKind:undefined,tmdbId:undefined,season:undefined,episode:undefined,veil:null,beforeBreak:null,prepareAllowed:true,manual:false})
const planPath=computed(()=>{
 const surface='surface='+encodeURIComponent(props.surface)
 if(props.torrentKind&&props.tmdbId){const extra=props.season!=null&&props.episode!=null?'&season='+props.season+'&episode='+props.episode:'';return '/ads/plan/torrent/'+props.torrentKind+'/'+props.tmdbId+'?'+surface+extra}
 return props.targetId?'/ads/plan/'+(props.targetType||'movie')+'/'+props.targetId+'?'+surface:''
})
type Ad={cache_ttl_ms?:number;delivery_id:string;media_url:string;duration_sec:number;skip_after:number|null;cta_url:string;cta_text:string}
const media=ref<HTMLVideoElement|null>(null), active=ref(false), loading=ref(false), ad=ref<Ad|null>(null), elapsed=ref(0), blocked=ref(false)
/** The ad's own sound state: false (with sound) unless the browser refused an audible start. */
const adMuted=ref(false)
/** The ad picture is really moving (its `playing` event fired). */
const playing=ref(false)
/** While `requested` is false (the intro plays): is a pre-roll prepared ('ready'), or is there none ('none')? */
const preroll=ref<'pending'|'ready'|'none'>('pending')
/** A pre-roll that never reports canplay is still offered after this long (the host keeps its intro over it until `playing`). */
const WARM_TIMEOUT_MS=8000
let warmingPre:string|null=null, warmTimer:ReturnType<typeof setTimeout>|undefined
const emit=defineEmits<{settled:[];started:[]}>()
const requested=computed(()=>props.requested!==false)
let settledSent=false
function settle(g:number){if(g!==generation||disposed||settledSent)return;settledSent=true;emit('settled')}
const busy=computed(()=>active.value||loading.value)
const remaining=computed(()=>Math.max(0,Math.ceil((ad.value?.duration_sec||0)-elapsed.value)))
const canSkip=computed(()=>ad.value?.skip_after!=null&&elapsed.value>=ad.value.skip_after)
let cues:Cue[]=[], token='', played=new Set<string>(), generation=0, disposed=false, finish:(()=>void)|null=null, watchdog:ReturnType<typeof setTimeout>|null=null, started=false
let initialReady:Promise<void>=Promise.resolve(),preStarted=false,retried=false
let running:Promise<unknown>=Promise.resolve()
let prepared:{id:string;at:number;maxAge:number;value:Promise<Ad|null>}|null=null
function clearTimer(){if(watchdog)clearTimeout(watchdog);watchdog=null}
function arm(ms = 20000){clearTimer();watchdog=setTimeout(()=>complete('error'),ms)}
/** 0.6.0 phones (manual torrent host): cap pre-playing ad start wait at 10 s instead of 20 s black screen. */
const START_WATCHDOG_MS=10000
let telemetry:Promise<void>=Promise.resolve()
function event(kind:string){const id=ad.value?.delivery_id;if(!id)return Promise.resolve();telemetry=telemetry.then(async()=>{try{await adRequest('/ads/events/'+id,{method:'POST',body:JSON.stringify({event:kind}),signal:timeoutSignal(5000)})}catch{/* Never fake completion or interrupt the movie on telemetry failure. */}});return telemetry}
/** Phones: resolves once `/ads/prepare` may run (prepareAllowed); at once on desktop / TV. */
let allowWaiters:(()=>void)[]=[]
function allowed():Promise<void>{if(props.prepareAllowed!==false)return Promise.resolve();return new Promise<void>(resolve=>{allowWaiters.push(resolve)})}
watch(()=>props.prepareAllowed,(on)=>{if(on===false)return;const waiting=allowWaiters;allowWaiters=[];waiting.forEach(resolve=>resolve())})
function prepare(cue:Cue):Promise<Ad|null>{
 if(!prepared||prepared.id!==cue.id||Date.now()-prepared.at>=prepared.maxAge){
  const t=token,g=generation,held=props.prepareAllowed===false
  if(held&&mobile)stageLog('ad:prepare-held',{cue:cue.kind})
  prepared={id:cue.id,at:Date.now(),maxAge:held?Number.POSITIVE_INFINITY:30000,value:allowed().then(()=>{
   // A start that was stopped / restarted while the prepare was held never creates a delivery.
   if(g!==generation||disposed)return null
   if(prepared?.id===cue.id){prepared.at=Date.now();prepared.maxAge=30000}
   if(mobile)stageLog('ad:prepare',{cue:cue.kind})
   return adRequest<{ad:Ad|null}>('/ads/prepare',{method:'POST',body:JSON.stringify({plan_token:t,cue_id:cue.id}),signal:timeoutSignal(6000)}).then(x=>{if(prepared?.id===cue.id)prepared.maxAge=Math.max(1,Math.min(30000,x.ad?.cache_ttl_ms??30000));return x.ad}).catch(()=>null)
  })}
 }
 return prepared.value
}
async function preload(cue:Cue){const g=generation;const value=await prepare(cue);if(g!==generation||busy.value)return;ad.value=value;await nextTick()
 /* Phones: the src binding already starts the load; a second load() outside the tap would abort a play() that
    began meanwhile (AbortError) and reset the element the tap unlocked. Desktop keeps its explicit load(). */
 if(mobile)return
 try{media.value?.load()}catch{/* jsdom */}}
/** The pre-roll counts as ready only once its first frames are decoded, so the intro hands over to a moving picture. */
function markWarm(g:number){
 if(g!==generation)return
 if(!ad.value){warmingPre=null;preroll.value='none';return}
 /* Phones: iOS WebKit never buffers a paused, never-played <video> (preload is ignored), so readyState >= 3
    would only come from the 8 s timer: a prepared creative is offered at once (the host keeps its intro /
    veil over it until the ad really plays). */
 if(mobile||(media.value?.readyState??0)>=3)return warmed()
 clearTimeout(warmTimer);warmTimer=setTimeout(()=>{if(g===generation)warmed()},WARM_TIMEOUT_MS)
}
function warmed(){clearTimeout(warmTimer);if(!warmingPre)return;warmingPre=null;if(preroll.value==='pending'&&ad.value)preroll.value='ready'}
function onCanPlay(){if(warmingPre&&ad.value&&!active.value)warmed()}
function onMediaError(){
 // Phones keep a source-less element between ads: its reset is never an ad failure.
 if(!ad.value)return
 // A creative that fails while warming up is dropped: no pre-roll, and it is never tried over the film later.
 if(warmingPre&&!active.value){played.add(warmingPre);warmingPre=null;clearTimeout(warmTimer);if(preroll.value==='pending')preroll.value='none';return}
 complete('error')
}
/** Starts the ad with sound; a refused audible start (NotAllowedError) falls back to muted + «Включить звук». */
function start(){
 const m=media.value
 if(!m)return
 m.muted=adMuted.value
 try{m.volume=1}catch{/* read-only volume (iOS) */}
 // Phones: routed through the stage GainNode (CORS creative) and started at gain 0; `playing` fades it in.
 if(mobile){const route=routeThroughGain(m,'ad');if(route)route.set(0)}
 const refused=()=>{blocked.value=true;clearTimer();props.veil?.lift()}
 let p:Promise<void>|undefined
 try{p=m.play() as Promise<void>|undefined}catch{return}
 p?.catch?.((e:DOMException)=>{
  /* Phones: an AbortError (a load restarted under the play, a system interruption) is not a broken creative:
     the same ad is started once more before it may count as failed. */
  if(e?.name==='AbortError'&&mobile&&!retried&&active.value){retried=true;setTimeout(()=>{if(active.value&&media.value===m&&m.paused)start()},150);return}
  if(e?.name!=='NotAllowedError')return complete('error')
  if(m.muted)return refused()
  adMuted.value=true;m.muted=true
  try{(m.play() as Promise<void>|undefined)?.catch?.(refused)}catch{refused()}
 })
}
/** «Включить звук»: the tap is a user gesture, the ad sound comes in at full volume. */
function unmute(){const m=media.value;adMuted.value=false;if(!m)return;m.muted=false;try{m.volume=1}catch{/* iOS */}if(m.paused)play()}
/** Plays the listed cues; true when it paused `main` for them (so the caller must resume it). */
async function run(list:Cue[],g:number):Promise<boolean>{
 if(!list.length)return false
 if(mobile&&props.veil)return runVeiled(list,g,props.veil)
 loading.value=true;props.main?.pause()
 for(const cue of list){
  if(disposed||g!==generation)break
  played.add(cue.id)
  const value=await prepare(cue)
  if(disposed||g!==generation)break
  if(!value)continue
  ad.value=value;elapsed.value=0;started=false;retried=false;blocked.value=false;playing.value=false;active.value=true;loading.value=false
  await nextTick()
  await new Promise<void>(resolve=>{finish=resolve;arm(props.manual?START_WATCHDOG_MS:20000);start()})
  if(g!==generation)break
  active.value=false;playing.value=false;ad.value=null;prepared=null;loading.value=true
 }
 if(g===generation){loading.value=false;active.value=false}
 return true
}
/**
 * Phones with a host veil: the strictly sequential break (see `veil` above). The film keeps playing while the
 * creative is resolved; it is paused only under the black veil, right before the ad starts. True when it
 * paused `main` (the caller resumes it and lifts the veil on its first frame).
 */
async function runVeiled(list:Cue[],g:number,veil:StageVeil):Promise<boolean>{
 let paused=false
 for(const cue of list){
  if(disposed||g!==generation)break
  played.add(cue.id)
  loading.value=true
  const value=await prepare(cue)
  if(disposed||g!==generation)break
  if(!value)continue
  // Never behind the system fullscreen of the film: the ad layer would be invisible there.
  exitFilmFullscreen(props.main)
  await Promise.all([veil.cover(paused?null:props.main),paused?undefined:props.beforeBreak?.()]) // the OUTGOING layer fades (intro hook / playing film)
  if(disposed||g!==generation)break
  if(!paused){props.main?.pause();paused=true}
  ad.value=value;elapsed.value=0;started=false;retried=false;blocked.value=false;playing.value=false;active.value=true;loading.value=false
  await nextTick()
  await new Promise<void>(resolve=>{finish=resolve;arm(props.manual?START_WATCHDOG_MS:20000);start()})
  if(disposed||g!==generation)break
  // The ad fades into black before whatever comes next (another ad, the film, the end screen).
  await veil.cover()
  if(g!==generation)break
  active.value=false;playing.value=false;ad.value=null;prepared=null;loading.value=true
 }
 if(g===generation){loading.value=false;active.value=false}
 return paused
}
/** Resumes `main`; phones after an ad break (the veiled run paused it): its sound fades in (Блок Б п.2), desktop unchanged. */
function resumeMain(afterBreak:boolean){if(mobile&&afterBreak){resumeFilmFaded(props.main)?.catch?.(()=>{});return}props.main?.play()?.catch(()=>{})}
/** The film is resumed by this container after a break: the veil lifts on its first frame. */
function resumed(){if(props.veil&&props.main)props.veil.liftOn(props.main)}
async function initialize(){
 const g=++generation;preStarted=false;settledSent=false;clearTimer();finish?.();finish=null;played=new Set();cues=[];token='';prepared=null;ad.value=null;active.value=false;playing.value=false;adMuted.value=false;warmingPre=null;clearTimeout(warmTimer);preroll.value='pending'
 const path=planPath.value
 if(!path){loading.value=false;preroll.value='none';settle(g);return}
 loading.value=requested.value;if(!props.hostStarts)props.main?.pause()
 try{
  const p=await adRequest<{cue_points:Cue[];plan_token:string|null}>(path,{signal:timeoutSignal(5000)})
  if(g!==generation||disposed)return
  cues=p.cue_points;token=p.plan_token||''
  if(requested.value)await startInitial(g)
  else {const first=cues.find(c=>c.kind==='pre');if(first){warmingPre=first.id;await preload(first)}markWarm(g)}
 }catch{/* Ad service failure must not take down main playback. */if(g===generation)preroll.value='none';settle(g)}
 if(g===generation&&!disposed){loading.value=false;if(props.source&&requested.value&&!props.hostStarts)props.main?.play()?.catch(()=>{})}
}
async function startInitial(g:number){
 if(preStarted||g!==generation||disposed||!requested.value)return
 preStarted=true
 let paused=false
 await (running=run(cues.filter(c=>c.kind==='pre'&&!played.has(c.id)),g).then(x=>{paused=x}))
 if(g===generation&&!disposed&&requested.value){loading.value=false;if(props.source&&(paused||!props.hostStarts)){resumeMain(paused);if(!props.hostStarts&&(paused||props.veil?.shown.value))resumed()}}
 settle(g)
}
function tick(){
 if(!requested.value||!props.main||busy.value)return
 const time=props.main.currentTime,duration=props.main.duration
 const due=pendingCues(cues,played,time,duration)
 if(due.length){void (running=run(due,generation)).then((paused)=>{if(!disposed&&!busy.value&&props.source){resumeMain(paused);if(paused)resumed()}});return}
 const next=resolvedCues(cues,duration).filter(c=>c.kind==='mid'&&!played.has(c.id)&&c.at_sec>time&&c.at_sec-time<=15&&(!Number.isFinite(duration)||c.at_sec<duration)).sort((a,b)=>a.at_sec-b.at_sec)[0]
 if(next&&prepared?.id!==next.id)void preload(next)
}
async function end(){await running;if(disposed)return;const duration=props.main?.duration||Infinity;await (running=run([...pendingCues(cues,played,duration,duration),...cues.filter(c=>c.kind==='post'&&!played.has(c.id))],generation))}
function onPlaying(){blocked.value=false;if(!active.value)return;playing.value=true;arm();props.veil?.lift();if(mobile){const ios=iosStagePhone();if(ios)releasePlaybackSession('ad-playing');stageLog('ad:playing',{fadeInMs:AD_FADE_IN_MS,path:ios?'native':'gain',baked:ios});void fadeMedia(media.value,1,AD_FADE_IN_MS,'ad')}if(!started){started=true;void event('impression');emit('started')}}
/** Phones: the sound starts fading out over the last AD_FADE_OUT_MS of the creative (never cut at 100 %). */
let tailFade=false
function progress(){elapsed.value=media.value?.currentTime||0;if(!media.value?.paused)arm()
 const m=media.value,d=ad.value?.duration_sec||0
 if(mobile&&m&&active.value&&!tailFade&&d>0&&d-elapsed.value<=AD_FADE_OUT_MS/1000){tailFade=true;void fadeMedia(m,0,AD_FADE_OUT_MS,'ad')}}
function complete(kind:'completion'|'skip'|'error'){
 if(kind==='skip'&&!canSkip.value)return
 /* Phones (Блок Б п.2): sound and picture go to 0 together (gain fade + black veil) BEFORE pause() — never a pause
    at full volume. Desktop keeps its immediate pause. */
 if(mobile){
  const done=finish;if(!done)return
  finish=null;clearTimer();if(kind!=='error'&&started)void event(kind)
  const m=media.value
  stageLog('ad:fade-out',{kind,ms:AD_FADE_OUT_MS})
  void Promise.all([fadeMedia(m,0,AD_FADE_OUT_MS,'ad'),props.veil?.cover()]).catch(()=>{}).finally(()=>{try{m?.pause()}catch{/* jsdom */}tailFade=false;stageLog('ad:paused',{kind});done()})
  return
 }
 clearTimer();media.value?.pause();if(kind!=='error'&&started)void event(kind)
 const done=finish;finish=null;done?.()
}
function play(){try{void (media.value?.play() as Promise<void>|undefined)?.catch?.(()=>{blocked.value=true})}catch{blocked.value=true}}
// Main URL is resolved independently; changing it must not restart pre-roll.
// A host-started film may mount later than the plan: the plan is requested at once and `main` is read lazily.
watch(()=>[planPath.value,props.hostStarts?null:props.main],()=>{if(props.manual)return;if(props.main||props.hostStarts)initialReady=initialize()},{immediate:true,flush:'post'})
watch(()=>props.source,()=>{if(props.source&&requested.value&&!busy.value&&!props.hostStarts)props.main?.play()?.catch(()=>{})},{flush:'post'})
watch(requested,value=>{if(!value){media.value?.pause();props.main?.pause();return}if(active.value){start();return}if(preStarted&&props.source){if(!props.hostStarts)props.main?.play()?.catch(()=>{});return}void initialReady.then(()=>startInitial(generation))},{flush:'post'})
onBeforeUnmount(()=>{disposed=true;generation++;clearTimer();clearTimeout(warmTimer);finish?.();media.value?.pause();const waiting=allowWaiters;allowWaiters=[];waiting.forEach(resolve=>resolve())})
/** Phones (manual host): a fresh plan for a new viewing on the same, already unlocked element. */
function restart(){halt();initialReady=initialize()}
/** Phones (manual host): the viewing stopped — nothing of it survives, nothing is prepared afterwards. */
function halt(){generation++;preStarted=false;settledSent=false;clearTimer();const done=finish;finish=null;done?.();cues=[];token='';prepared=null;played=new Set();ad.value=null;active.value=false;loading.value=false;playing.value=false;blocked.value=false;adMuted.value=false;warmingPre=null;clearTimeout(warmTimer);preroll.value='pending';tailFade=false;try{media.value?.pause();if(media.value)media.value.currentTime=0}catch{/* jsdom */}}
/**
 * Phones: the ad <video> exists from the mount on (source-less until /ads/prepare answers), so the
 * viewer's Play tap can unlock it: `load()` under a user gesture lifts the element's «gesture
 * required» restriction (WebKit, Android WebView) and the pre-roll later starts with sound from a
 * timer. Source-less, `load()` only resets the element: no request, no `error` event, no picture.
 * Desktop keeps the element mounted only with an ad (unchanged DOM) and never calls this.
 */
const mobile=isMobileBrowser()
/** Phones: the page's slot right under the 16:9 stage; the PRO offer is shown there, never over the ad picture. */
const proSlot=ref<HTMLElement|null>(null)
function findProSlot(){if(mobile&&!proSlot.value&&typeof document!=='undefined')proSlot.value=document.querySelector<HTMLElement>('[data-ad-pro-slot]')}
onMounted(findProSlot)
watch(active,on=>{if(on)findProSlot()})
function unlock(){const el=media.value;if(!el)return;try{el.load()}catch{/* jsdom */}
 /* WebKit: a MediaElementAudioSource created right before play() (start()) stalled the first pre-roll for the whole
    watchdog (~20 s, then «error»). Route the still source-less element in the tap itself, at gain 0; start() reuses it. */
 if(mobile){const route=routeThroughGain(el,'ad');if(route)route.set(0)}}
/** Phones with a veil: the layer shows only with an ad on (or a break loading under the black veil); it fades (opacity), never jumps. */
const layerOn=computed(()=>mobile&&props.veil?active.value||(loading.value&&props.veil.shown.value):busy.value)
defineExpose({busy,active,playing,blocked,adMuted,preroll,tick,end,unlock,restart,halt})
</script>
<template>
 <div class="ad-playback-container" :class="{visible:layerOn,'is-mobile':mobile}" :aria-hidden="!layerOn" @click.stop>
  <video v-if="ad || mobile" ref="media" :src="ad?.media_url || undefined" :crossorigin="mobile ? 'anonymous' : undefined" preload="auto" playsinline :muted="adMuted" :volume="1" :class="{preload:!active}" data-testid="ad-media" @canplay="onCanPlay" @canplaythrough="onCanPlay" @playing="onPlaying" @timeupdate="progress" @waiting="() => arm()" @error="onMediaError" @ended="complete('completion')"></video>
  <div v-if="loading && !covered" class="ad-loading">Загрузка рекламы…</div>
  <div v-if="active" class="ad-label" role="status">Реклама · <span class="ad-wide">осталось </span>{{remaining}} сек</div>
  <button v-if="blocked" class="ad-play" @click="play">Продолжить просмотр рекламы</button>
  <button v-if="active && adMuted && !blocked" class="ad-sound" data-testid="ad-sound" aria-label="Включить звук" @click="unmute"><span class="ad-wide">Включить </span>звук</button>
  <div v-if="active" class="ad-actions">
   <a v-if="ad?.cta_url && ad?.cta_text" :href="ad.cta_url" target="_blank" rel="noopener noreferrer" @click="event('click')">{{ad.cta_text}}</a>
   <button v-if="ad?.skip_after!=null" :disabled="!canSkip" @click="complete('skip')">{{canSkip?'Пропустить':`Пропустить через ${Math.ceil((ad?.skip_after||0)-elapsed)} сек`}}</button>
   <a v-if="!(mobile&&proSlot)" href="/profile?tab=subscription" target="_blank" rel="noopener noreferrer">Отключить рекламу с PRO</a>
  </div>
  <Teleport v-if="mobile&&proSlot" :to="proSlot"><a v-if="active" class="ad-pro-below" data-testid="ad-pro-below" href="/profile?tab=subscription" target="_blank" rel="noopener noreferrer">Отключить рекламу с PRO</a></Teleport>
 </div>
</template>
<style scoped>
.ad-playback-container{position:absolute;inset:0;z-index:30;background:var(--ui-bg);visibility:hidden;pointer-events:none}.ad-playback-container.visible{visibility:visible;pointer-events:auto}.ad-playback-container video{width:100%;height:100%;object-fit:contain}
/* Warm-up: rendered (so the GPU decodes its first frames) but practically transparent; never visibility:hidden. */
.ad-playback-container video.preload{visibility:visible;opacity:.001;pointer-events:none}
/* Phones (0.5.7.9, TZ «iPhone TG seek»): no warm-up render there (a prepared creative is offered at once, see markWarm).
   Outside a break the source-less / finished ad <video> is no longer a near-transparent VISIBLE video layer over the
   film's inline native controls (iOS 15/16 compositing / hit-testing of the scrubber); it stays mounted (the element
   unlocked in the ▶ tap serves every break) and shows the moment a break makes it active. */
.ad-playback-container.is-mobile video.preload{visibility:hidden;opacity:0}
.ad-sound{position:absolute;top:20px;right:20px;border:1px solid var(--ui-control);border-radius:var(--ui-radius);background:var(--ui-raised);color:white;padding:8px 12px;font:14px var(--ui-font);cursor:pointer}
.ad-label{position:absolute;top:20px;left:20px;border-radius:var(--ui-radius);padding:8px 12px;background:#111c;color:white;font:14px var(--ui-font)}.ad-actions{position:absolute;bottom:24px;right:20px;left:20px;display:flex;justify-content:flex-end;gap:12px;flex-wrap:wrap}.ad-actions a,.ad-actions button,.ad-play{border:1px solid var(--ui-control);border-radius:var(--ui-radius);background:var(--ui-raised);color:white;padding:10px 14px;text-decoration:none;font:14px var(--ui-font);cursor:pointer}.ad-actions button:disabled{opacity:.6;cursor:default}.ad-loading,.ad-play{position:absolute;top:45%;left:50%;transform:translate(-50%,-50%);color:var(--ui-text)}
/* Phones: the PRO offer under the stage (owner, release mobile-unified-player-20261218: it covered the ad), smaller. */
.ad-pro-below{display:block;width:max-content;max-width:calc(100% - 24px);margin:6px 12px 0 auto;padding:2px 0;font:11px/1.4 var(--ui-font);color:#ffffffb3;text-decoration:underline;text-underline-offset:2px;box-sizing:border-box}
/* Phones: the layer fades in / out (opacity) instead of jumping between hidden and visible. */
.ad-playback-container.is-mobile{opacity:0;transition:opacity .5s ease,visibility 0s linear .5s}.ad-playback-container.is-mobile.visible{opacity:1;transition:opacity .5s ease,visibility 0s}
@media (prefers-reduced-motion:reduce){.ad-playback-container.is-mobile,.ad-playback-container.is-mobile.visible{transition:none}}
/* Phones (<= 480px): the label (left) and «Включить звук» (right) share the top row without overlapping. */
@media (max-width:480px){.ad-wide{display:none}.ad-sound:before{content:'🔊 '}.ad-label{top:12px;left:12px;max-width:calc(100% - 140px);padding:6px 8px;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}.ad-sound{top:12px;right:12px;padding:6px 10px;font-size:12px}.ad-actions{bottom:12px;left:12px;right:12px;gap:6px}.ad-actions a,.ad-actions button{flex:0 0 auto;white-space:nowrap;padding:6px 10px;font-size:12px;line-height:1.25}}
</style>
