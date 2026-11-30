import { describe, it, expect } from 'vitest'

describe('/tv route', () => {
  it('is a lazy route chunk marked as the TV layer', async () => {
    const { default: appRouter } = await import('@/router')
    const route = appRouter.getRoutes().find(r => r.path === '/tv')
    expect(route).toBeTruthy()
    expect(route!.meta.tvLayer).toBe(true)
    expect(typeof route!.components?.default).toBe('function')
    expect(String(route!.components?.default)).toContain('TvHomeView')
  })

  it.each(['/tv/lite', '/tv/lite/', '/tv/lite/anything/else'])('redirects the retired %s portal to /tv', async (path) => {
    const { default: appRouter } = await import('@/router')
    const resolved = appRouter.resolve(path)
    expect(resolved.matched.length).toBeGreaterThan(0)
    await appRouter.push(path)
    await appRouter.isReady()
    expect(appRouter.currentRoute.value.path).toBe('/tv')
    expect(appRouter.currentRoute.value.meta.tvLayer).toBe(true)
  })
})
