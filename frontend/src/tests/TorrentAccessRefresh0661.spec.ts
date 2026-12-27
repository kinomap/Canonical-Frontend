import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import View from '@/views/TorrentCatalogView.vue'
import { torrentsApi, torrentPlaybackApi } from '@/api/torrents'
import { renewBrowserSessionOutcome } from '@/browserAuth'
import { useAuthStore } from '@/stores/auth'

vi.mock('@/api/torrents', async (original) => ({
  ...await original<any>(),
  torrentsApi: { access: vi.fn(), list: vi.fn(), genres: vi.fn(), detail: vi.fn() },
  torrentPlaybackApi: {
    sources: vi.fn(), prepareSource: vi.fn(), discover: vi.fn(), rebuild: vi.fn(),
    desktopLaunch: vi.fn(), launchStatus: vi.fn(), playbackTicket: vi.fn(), preparationStatus: vi.fn(),
  },
}))
vi.mock('@/browserAuth', () => ({ renewBrowserSessionOutcome: vi.fn() }))

const show = {
  tmdb_id: 259909, kind: 'tv', title: 'Декстер: Воскрешение', year: 2025,
  original_title: 'Dexter: Resurrection', rating: 8.6, overview: '',
  poster: null, backdrop: null, playback_available: false,
  season_list: [{ season: 1, episodes: 10 }],
} as const
const readyView = {
  allowed: true, in_library: true, discovering: false, selected_source_id: 's1',
  status: { status: 'playable', playable: true, progress: 100, start_ms: 400 },
  sources: [{
    source_id: 's1', title: 'Release 1080p WEB-DL', quality: '1080p', source_type: 'WEB-DL',
    languages: ['ru'], seeders: 40, size_bytes: 6e9, state: 'ready', progress: 100,
    start_ms: 400, default: true, episodes: [{ season: 1, episode: 1 }], file_count: 1,
  }],
  qualities: [{ value: '1080p', available: true }], languages: [{ value: 'ru', available: true }],
  episodes: [{ season: 1, episode: 1, available: true, size_mb: 600, source_id: 's1' }],
}
const mounted: any[] = []

afterEach(() => {
  mounted.splice(0).forEach((w) => w.unmount())
  useAuthStore().setToken(null)
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(torrentsApi.detail).mockResolvedValue(show as any)
  vi.mocked(torrentPlaybackApi.sources).mockResolvedValue(readyView as any)
})

async function openShow() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/torrents/:kind/:id', component: View }, { path: '/:any(.*)', component: { template: '<p />' } }],
  })
  await router.push('/torrents/tv/259909')
  await router.isReady()
  const w = mount(View, { global: { plugins: [router] } })
  mounted.push(w)
  await flushPromises()
  return w
}

describe('0.6.6.1: expired 12 h session cookie never flashes false "Оформить PRO"', () => {
  it('renews silently and re-checks access when a signed-in viewer hits an evicted session cookie', async () => {
    useAuthStore().setToken('cookie-session')
    vi.mocked(torrentsApi.access)
      .mockResolvedValueOnce({ allowed: false, requirement: 'free', signed_in: false, reason: 'sign_in', playback_available: false })
      .mockResolvedValueOnce({ allowed: true, requirement: 'free', signed_in: true, reason: 'ok', playback_available: false })
    vi.mocked(renewBrowserSessionOutcome).mockResolvedValue('renewed')

    const w = await openShow()

    expect(renewBrowserSessionOutcome).toHaveBeenCalledTimes(1)
    expect(torrentsApi.access).toHaveBeenCalledTimes(2)
    expect(w.get('[data-testid="watch-button"]').text()).toBe('Смотреть')
    expect(w.text()).not.toContain('Оформить PRO')
    expect(w.text()).not.toContain('Торренты доступны по подписке PRO')
  })

  it('shows sign-in invite (never PRO) when refresh is genuinely rejected', async () => {
    useAuthStore().setToken('cookie-session')
    vi.mocked(torrentsApi.access).mockResolvedValue({
      allowed: false, requirement: 'free', signed_in: false, reason: 'sign_in', playback_available: false,
    })
    vi.mocked(renewBrowserSessionOutcome).mockResolvedValue('signed_out')

    const w = await openShow()

    expect(renewBrowserSessionOutcome).toHaveBeenCalledTimes(1)
    expect(w.get('[data-testid="watch-button"]').text()).toBe('Смотреть')
    expect(w.get('[data-testid="watch-hint"]').text()).toContain('Войдите, чтобы смотреть')
    expect(w.text()).not.toContain('Оформить PRO')
    expect(w.text()).not.toContain('Торренты доступны по подписке PRO')
  })

  it('shows retry (never PRO) when session renewal fails transiently', async () => {
    useAuthStore().setToken('cookie-session')
    vi.mocked(torrentsApi.access).mockResolvedValue({
      allowed: false, requirement: 'free', signed_in: false, reason: 'sign_in', playback_available: false,
    })
    vi.mocked(renewBrowserSessionOutcome).mockResolvedValue('unavailable')

    const w = await openShow()

    expect(w.get('[data-testid="watch-button"]').text()).toContain('Повторить')
    expect(w.text()).not.toContain('Оформить PRO')
  })

  it('shows PRO button only when the server actually returns reason=pro for a signed-in user', async () => {
    useAuthStore().setToken('cookie-session')
    vi.mocked(torrentsApi.access).mockResolvedValue({
      allowed: false, requirement: 'pro', signed_in: true, reason: 'pro', playback_available: false,
    })

    const w = await openShow()

    expect(renewBrowserSessionOutcome).not.toHaveBeenCalled()
    expect(w.get('[data-testid="watch-button"]').text()).toContain('Оформить PRO')
    expect(w.get('[data-testid="watch-hint"]').text()).toContain('Торренты доступны по подписке PRO')
  })
})
