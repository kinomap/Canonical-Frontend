import { describe, expect, it, vi } from 'vitest'
import { httpsUpgradeTarget, upgradeToHttps } from '@/lib/httpsUpgrade'

function page(href: string) {
  const { protocol, hostname, port, pathname, search, hash } = new URL(href)
  return { protocol, hostname, port, pathname, search, hash, replace: vi.fn() }
}

describe('0.6.2 http -> https guard', () => {
  it('keeps path, query and hash of a public http page', () => {
    const current = page('http://watch.scenrix.com/login?next=%2Fprofile#form')
    expect(upgradeToHttps(current)).toBe(true)
    expect(current.replace).toHaveBeenCalledWith('https://watch.scenrix.com/login?next=%2Fprofile#form')
  })

  it.each(['http://watch.scenrix.com/', 'http://watch.scenrix.com/tvshows'])('upgrades %s', (href) => {
    expect(httpsUpgradeTarget(page(href))).toBe(href.replace('http:', 'https:'))
  })

  it.each([
    'https://watch.scenrix.com/login', 'http://watch.scenrix.com/tv', 'http://watch.scenrix.com/tv/auth',
    'http://localhost/login', 'http://localhost:5173/', 'http://app.localhost/', 'http://127.0.0.1/', 'http://[::1]/',
    'http://10.8.0.1/', 'http://172.16.0.4/', 'http://192.168.1.20/login', 'http://mediabox/', 'http://mediabox.local/',
    'http://watch.scenrix.com:8080/',
  ])('leaves %s alone', (href) => {
    const current = page(href)
    expect(upgradeToHttps(current)).toBe(false)
    expect(current.replace).not.toHaveBeenCalled()
  })
})
