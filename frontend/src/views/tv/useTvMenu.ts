/** Shared behaviour of the TV left menu on every TV screen: routing, «active» entry, launcher exit. */
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { TV_MENU_ITEMS, tvMenuIdForRoute, tvMenuIndex, tvMenuTarget } from './tvMenu'
import { exitToLauncher } from './tvLauncher'
import { portalMode, setPortalMode, syncPortalMode } from './tvPortalMode'

export function useTvMenu(_showNotice: (text: string) => void = () => {}) {
  const router = useRouter()
  const route = useRoute()
  // The screen's own address decides the mode first (deep links, back navigation).
  syncPortalMode(route.path, route.query)

  const activeIndex = computed(() => {
    const id = tvMenuIdForRoute(route.path, route.query)
    return id ? tvMenuIndex(id) : -1
  })

  /** Runs a menu entry. Returns false when it stayed on the current screen. */
  function open(index: number): boolean {
    const item = TV_MENU_ITEMS[index]
    if (!item) return false
    if (item.id === 'exit') { exitToLauncher(); return true }
    // «Главная» / «Торренты» switch the mode; every other entry stays inside the active one.
    if (item.id === 'home') setPortalMode('tg')
    else if (item.id === 'torrents') setPortalMode('torrents')
    const to = tvMenuTarget(item.id, portalMode.value)
    if (!to) return false
    if (router.currentRoute.value.fullPath === to) return false
    void router.push(to)
    return true
  }

  return { items: TV_MENU_ITEMS, activeIndex, open, mode: portalMode }
}
