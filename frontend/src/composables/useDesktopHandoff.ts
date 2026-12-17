/**
 * «Продолжить в KINOSOTA Player» for a film the browser cannot play: the
 * server issues a short-lived launch, the kinosota:// link starts the installed
 * app (nothing to open by hand on the PC) and the app plays the same film with
 * the viewer's own session. When no app picks the link up, the install dialog
 * is offered; a PRO-less account sees the honest subscription requirement.
 */
import { onBeforeUnmount, reactive, ref } from 'vue'
import { apiClient } from '@/api/client'
import type { DesktopLaunch } from '@/api/torrents'
import { LAUNCH_PHASE_TEXT, driveLaunch, openDeepLink, reusableLaunch } from '@/lib/desktopLaunch'
import { isMobileBrowser } from '@/lib/browserCodecs'
import { hideCinemaPrestart, isCinemaPrestartCompact, showCinemaPrestart } from '@/composables/useCinemaPrestart'

export const HANDOFF_OPENED = 'Фильм открыт в KINOSOTA Player'
export const HANDOFF_OPENING = 'Открываем KINOSOTA Player…'

export function useDesktopHandoff(create: (signal?: AbortSignal) => Promise<DesktopLaunch>, onOpened?: () => void) {
  const busy = ref(false)
  const status = ref('')
  const error = ref('')
  const installPrompt = ref(false)
  /** KINOSOTA Player answered on this PC before but not now: retry / reinstall dialog. */
  const playerSilent = ref(false)
  /** null: not checked yet; false: KINOSOTA Player needs PRO for this account. */
  const pro = ref<boolean | null>(null)
  let controller: AbortController | null = null
  /** The last launch: «Повторить» re-opens this same unused link (cold retry). */
  let lastLaunch: DesktopLaunch | null = null

  async function checkAccess() {
    if (pro.value !== null) return
    try {
      const result = await apiClient.getTorrentPlaybackAccess()
      if (pro.value === null && typeof result?.allowed === 'boolean') pro.value = result.allowed
    } catch { /* unknown: the launch itself answers 403 */ }
  }

  async function launch(reuse = false): Promise<boolean> {
    // A phone has no desktop player: never `kinosota://`, never the install/«silent» modal.
    if (isMobileBrowser()) return false
    if (busy.value) return false
    controller?.abort()
    const ctl = new AbortController()
    controller = ctl
    busy.value = true
    error.value = ''
    status.value = HANDOFF_OPENING
    installPrompt.value = false
    playerSilent.value = false
    try {
      let res: DesktopLaunch | null = null
      let since = 0
      if (reuse && lastLaunch) {
        const base = await reusableLaunch(lastLaunch.launch_id, lastLaunch.expires_at, ctl.signal)
        if (ctl.signal.aborted) return false
        if (base !== null) { res = lastLaunch; since = base }
      }
      if (!res) res = await create(ctl.signal)
      if (ctl.signal.aborted) return false
      lastLaunch = res
      let link = res.deep_link
      if (isCinemaPrestartCompact()) {
        link += (link.includes('?') ? '&' : '?') + 'mode=compact'
      }
      openDeepLink(link)
      const current = res
      const done = () => {
        hideCinemaPrestart()
        installPrompt.value = false
        playerSilent.value = false
        error.value = ''
        status.value = HANDOFF_OPENED
        if (lastLaunch === current) lastLaunch = null
        onOpened?.()
      }
      return await driveLaunch(res.launch_id, {
        phase: (phase) => { if (!ctl.signal.aborted) status.value = LAUNCH_PHASE_TEXT[phase] },
        opened: done,
        failed: (code, text) => {
          hideCinemaPrestart()
          status.value = ''
          if (code === 'paid_required') pro.value = false
          else error.value = text
        },
        missing: () => { hideCinemaPrestart(); status.value = ''; installPrompt.value = true },
        silent: () => { hideCinemaPrestart(); status.value = ''; playerSilent.value = true },
        dismiss: () => { installPrompt.value = false; playerSilent.value = false },
      }, { signal: ctl.signal, sinceAttempts: since })
    } catch (e) {
      hideCinemaPrestart()
      if (ctl.signal.aborted) return false
      const code = (e as { status?: number } | null)?.status
      if (code === 403) {
        pro.value = false
        return false
      }
      error.value = typeof code === 'number' && code < 500 && e instanceof Error && e.message
        ? e.message
        : 'Не удалось открыть KINOSOTA Player. Повторите попытку.'
      return false
    } finally {
      if (controller === ctl) busy.value = false
    }
  }

  /** «Повторить» in the "не ответил" dialog. */
  function retry() {
    installPrompt.value = false
    playerSilent.value = false
    return launch(true)
  }

  function closeInstall() {
    installPrompt.value = false
    playerSilent.value = false
  }

  function reset() {
    controller?.abort()
    controller = null
    busy.value = false
    status.value = ''
    error.value = ''
    installPrompt.value = false
    playerSilent.value = false
    lastLaunch = null
    hideCinemaPrestart()
  }

  onBeforeUnmount(reset)
  return reactive({ busy, status, error, installPrompt, playerSilent, pro, checkAccess, launch: () => launch(), retry, closeInstall, reset, cancelLaunch: reset })
}

export type DesktopHandoff = ReturnType<typeof useDesktopHandoff>
