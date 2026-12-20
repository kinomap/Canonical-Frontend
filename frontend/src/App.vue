<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { RouterView, useRouter, useRoute } from 'vue-router'
import AppHeader from '@/components/AppHeader.vue'
import CinemaFooter from '@/components/CinemaFooter.vue'
import {toastMessage} from '@/lib/toast'
import {warmCatalogLink} from '@/router/catalogViews'
import DesktopAuthorizeModal from '@/components/DesktopAuthorizeModal.vue'
import SessionExpiredModal from '@/components/SessionExpiredModal.vue'
import CinemaPrestartOverlay from '@/components/CinemaPrestartOverlay.vue'
import { loadIntroConfig } from '@/lib/cinemaIntro'
import { cancelCinemaPrestart, useCinemaPrestart } from '@/composables/useCinemaPrestart'
import { useAuthStore } from '@/stores/auth'
import { mobileStageEnabled } from '@/lib/mobileStageLog'

const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()
const cinemaPrestart = useCinemaPrestart()
// The TV layer (/tv) draws its own full-screen chrome: no site header, skip link or footer.
const tvLayer = computed(() => route.meta.tvLayer === true)
/**
 * Phones (0.5.7.9b, owner: a yellow «Перейти к содержимому» bar stuck at the top in iOS Safari): Safari gives the
 * first link of the page programmatic / touch focus (after the system video fullscreen, a removed tapped element), and
 * the design-system rule shows the skip link on any :focus. On phones it now shows for keyboard focus only.
 */
const phoneSkip = mobileStageEnabled()

// Modal state — shown when auth:expired fires
const sessionExpiredVisible = ref(false)
// Captures the page the user was on when the session expired
const sessionReturnUrl = ref('/')

function handleAuthExpired() {
  // Only act if there is actually an active session to expire
  if (authStore.token.value) {
    // Snapshot current path before clearing auth state
    sessionReturnUrl.value = route.fullPath
    // Do NOT redirect yet — show the friendly modal first
    sessionExpiredVisible.value = true
  }
}

function handleSessionConfirm() {
  sessionExpiredVisible.value = false
  // The form has established a new cookie session; keep the current page.
  window.dispatchEvent(new CustomEvent('auth:restored'))
  router.go(0)

}

// Register before RouterView children mount and start their first account request.
window.addEventListener('auth:expired', handleAuthExpired)

// Current admin intro targets as soon as the site opens (each player start revalidates again).
onMounted(() => { void loadIntroConfig() })

onUnmounted(() => {
  window.removeEventListener('auth:expired', handleAuthExpired)
})
</script>

<template>
  <div class="app-wrapper" @pointerover="warmCatalogLink" @focusin="warmCatalogLink" @touchstart.passive="warmCatalogLink">
    <a v-if="!tvLayer" class="skip-link" :class="{ 'is-phone': phoneSkip }" href="#main-content">Перейти к содержимому</a>
    <AppHeader v-if="!tvLayer" />
    <p v-if="toastMessage" class="global-toast" role="status" aria-live="polite">{{toastMessage}}</p>
    <main id="main-content" tabindex="-1" class="app-main">
      <RouterView />
    </main>
    <CinemaFooter v-if="!tvLayer && !['/profile','/login','/register'].includes(route.path) && !route.path.startsWith('/torrents')" />

    <DesktopAuthorizeModal />
    <CinemaPrestartOverlay :show="cinemaPrestart.visible" @cancel="cancelCinemaPrestart" />
    <!-- Global session-expired modal — rendered above everything -->
    <SessionExpiredModal
      :visible="sessionExpiredVisible"
      :return-url="sessionReturnUrl"
      @confirm="handleSessionConfirm"
    />
  </div>
</template>

<style scoped>
.global-toast{position:fixed;z-index:10000;bottom:24px;left:50%;transform:translateX(-50%);width:min(620px,calc(100vw - 48px));box-sizing:border-box;margin:0;padding:16px 20px;border:1px solid var(--ui-control);border-radius:var(--ui-radius);background:var(--ui-raised);color:var(--ui-text);box-shadow:0 12px 40px #0006;line-height:1.5;font-size:14px}

.app-wrapper {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  width: 100%;
}

.app-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  width: 100%;
}
</style>

<style>
/* Phones: the skip link is transparent (also when the iOS rubber-band scroll reveals the area above the page, where it
   waits translated off-screen) and shows for keyboard focus only - never for a stray touch / programmatic focus.
   Desktop keeps the design-system rule (foundation.css) unchanged. */
.skip-link.is-phone{opacity:0;pointer-events:none}
.skip-link.is-phone:focus:not(:focus-visible){transform:translateY(-150%)}
.skip-link.is-phone:focus-visible{opacity:1;pointer-events:auto;transform:none}

/* All desktop account tabs share one shell and one navigation rail. */
@media(min-width:1024px){.app-wrapper:has(.account-page.account-shell)>.app-header{display:none}}
</style>
