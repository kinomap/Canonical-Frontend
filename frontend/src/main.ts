import '../../design-system/password-visibility.css'
import { installPasswordVisibility } from '../../design-system/password-visibility.js'
import '../../design-system/tokens.css'
import '../../design-system/foundation.css'
import './browserAuth'
import { createApp } from 'vue'
import App from './App.vue'
import router, { getPendingNavigation } from './router'
import { handleChunkLoadError } from './router/chunkReload'
import { installTvDebugConsole } from './views/tv/tvDebugConsole'
import { installScrollbarGutterVar } from './lib/scrollbarGutter'
import { installMobileCompat } from './lib/mobileCompat'
import { upgradeToHttps } from './lib/httpsUpgrade'
import './style.css'
import './styles/pageFrame.css'
import './styles/showcase.css'
import './styles/cinema-interior.css'

// A public page opened over http leaves for https and never mounts (Secure cookies). /tv stays on http.
const leavingForHttps = upgradeToHttps()

// Vite reports failed preloads of lazy chunks/CSS here (stale build after redeploy).
// During a route navigation the error is left to propagate to router.onError, which
// knows the navigation target and reloads that URL; otherwise reload the current URL.
window.addEventListener('vite:preloadError', (event) => {
  if (getPendingNavigation() !== null) return
  const err = (event as Event & { payload?: unknown }).payload
  if (handleChunkLoadError(err ?? new Error('Unable to preload CSS'), window.location.pathname + window.location.search)) {
    event.preventDefault()
  }
})

// iOS 15.0-15.3 lacks Array.prototype.at & co. (Safari 15.4): polyfilled where missing, never on /tv.
installMobileCompat()

// Rail posters size from 100vw minus a classic scrollbar, exactly like the catalog grids (showcase.css).
installScrollbarGutterVar()

// /tv portal: on-screen diagnostics console (?debug=1, Info, 3x Red/Blue, auto-open on fatal playback errors).
if (window.location.pathname === '/tv' || window.location.pathname.startsWith('/tv/')) installTvDebugConsole()

// frontend/index.html flags TVs that cannot run this bundle (Orsay / NetCast / no ES modules or Proxy / Chrome < 64):
// they keep the static "use the KINOSOTA Player TV bridge" notice and never mount the SPA.
if (!leavingForHttps && !(window as unknown as { __KINOSOTA_TV_LEGACY__?: boolean }).__KINOSOTA_TV_LEGACY__) {
  const app = createApp(App)
  app.use(router)
  app.mount('#app')
  installPasswordVisibility()
}

// Bounded first-touch attribution, no raw URL/referrer/query persistence.
try {
 const source=new URLSearchParams(location.search).get('utm_source')
 if(source && /^[A-Za-z0-9_.:/-]{1,128}$/.test(source) && !sessionStorage.getItem('acquisition_source')) sessionStorage.setItem('acquisition_source',source)
} catch { /* storage may be unavailable */ }
