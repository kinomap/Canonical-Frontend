import { ref } from 'vue'

/**
 * 0.5.8 (Block 2): one sign-in / sign-up window for the whole site, mounted once in App.vue.
 *
 * A guest who taps an action that needs an account (torrent «Смотреть», «🔖 В кинотеку», a comment, a reaction…)
 * gets this window over the SAME page; × / Esc / a tap outside leaves them exactly where they were. After a
 * successful sign-in or sign-up (and, for a new e-mail account, its code) the window closes by itself and the
 * interrupted action runs at once.
 */
export type AuthTab = 'login' | 'register'
export interface AuthModalState {
  open: boolean
  tab: AuthTab
  /** A short line under the title: why the window opened ("Войдите, чтобы добавить фильм в кинотеку"). */
  reason: string
  /** The account's session ended (not a guest's first sign-in). */
  expired: boolean
  /** A signed-in e-mail account whose address is not confirmed yet: the 6-digit code step. */
  verify: boolean
}

const state = ref<AuthModalState>({ open: false, tab: 'login', reason: '', expired: false, verify: false })
let pending: (() => unknown) | null = null
let dismissed: (() => unknown) | null = null

export interface OpenOptions {
  tab?: AuthTab
  reason?: string
  expired?: boolean
  verify?: boolean
  /** Runs right after a successful sign-in / sign-up (the interrupted action). */
  then?: () => unknown
  /** Runs when the viewer closes the window without signing in. */
  onDismiss?: () => unknown
}

export function openAuthModal(options: OpenOptions = {}) {
  pending = options.then || null
  dismissed = options.onDismiss || null
  state.value = {
    open: true,
    tab: options.tab || 'login',
    reason: options.reason || '',
    expired: !!options.expired,
    verify: !!options.verify,
  }
}

export function closeAuthModal() {
  const run = dismissed
  pending = null
  dismissed = null
  state.value = { ...state.value, open: false, verify: false }
  if (run) void run()
}

/** Called by the window after the account is confirmed by /auth/me: close and continue the interrupted action. */
export async function completeAuthModal() {
  const run = pending
  pending = null
  dismissed = null
  state.value = { ...state.value, open: false, verify: false }
  window.dispatchEvent(new CustomEvent('auth:restored'))
  if (run) await run()
}

export function setAuthTab(tab: AuthTab) {
  state.value = { ...state.value, tab }
}

export function showVerifyStep() {
  state.value = { ...state.value, open: true, verify: true }
}

function signedIn(): boolean {
  return localStorage.getItem('tg_stream_access_token') === 'cookie-session'
}

/** Run the action now for a signed-in viewer; a guest first gets the window and the action runs right after. */
export function requireAuth(action: () => unknown, options: Omit<OpenOptions, 'then'> = {}) {
  if (signedIn()) return action()
  openAuthModal({ ...options, then: action })
}

export function useAuthModal() {
  return { state, openAuthModal, closeAuthModal, completeAuthModal, setAuthTab, showVerifyStep, requireAuth }
}
