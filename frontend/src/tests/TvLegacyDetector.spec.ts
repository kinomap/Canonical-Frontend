import { describe, it, expect } from 'vitest'
import indexHtml from '../../index.html?raw'

// The strict ES5 detector inlined in frontend/index.html (twin of Launcher/index.html).
const begin = indexHtml.indexOf('KINOSOTA-TV-DETECTOR-BEGIN')
const end = indexHtml.indexOf('KINOSOTA-TV-DETECTOR-END')
const detectorSource = indexHtml.slice(indexHtml.indexOf('\n', begin), end)

interface Env { noProxy?: boolean; noModule?: boolean; curWidget?: boolean; appVersion?: string }

function isLegacy(userAgent: string, env: Env = {}): boolean {
  const win: Record<string, unknown> = { navigator: { userAgent, appVersion: env.appVersion || '' } }
  if (!env.noProxy) win.Proxy = function Proxy() { /* present */ }
  if (env.curWidget) win.curWidget = {}
  const doc = { createElement: () => (env.noModule ? {} : { noModule: false }) }
  // eslint-disable-next-line no-new-func
  return new Function('window', 'document', `${detectorSource}\nreturn isUnsupportedLegacyTv()`)(win, doc) as boolean
}

const ORSAY = 'Mozilla/5.0 (SmartHub; SMART-TV; U; Linux/SmartTV; Maple2012) AppleWebKit/534.7 (KHTML, like Gecko) SmartTV Safari/534.7'
const NETCAST = 'Mozilla/5.0 (DirectFB; U; Linux armv7l; en) AppleWebKit/534.26+ (KHTML, like Gecko) Version/5.0 Safari/534.26+ LG Browser/5.00.00(+mouse+3D+SCREEN+TUNER; LGE; GLOBAL-PLAT4; 04.10.10; 0x00000001;); LG NetCast.TV-2012 0'
const tizen = (chrome: string) => `Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36 (KHTML, like Gecko) ${chrome} TV Safari/537.36`

describe('frontend/index.html legacy TV detector', () => {
  it('exists, is strict-ES5 parseable and shares the Launcher markers', () => {
    expect(begin).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(begin)
    expect(detectorSource).not.toMatch(/=>|\blet\s|\bconst\s|`/)
  })

  it.each([
    ['Samsung Orsay Maple2012', ORSAY, {}],
    ['Orsay by curWidget', 'Mozilla/5.0 AppleWebKit/537.36 Chrome/80 Safari/537.36', { curWidget: true }],
    ['LG NetCast', NETCAST, {}],
    ['no Proxy', tizen('Chrome/76.0.3809.146'), { noProxy: true }],
    ['no ES modules (noModule)', tizen('Chrome/76.0.3809.146'), { noModule: true }],
    ['Chrome 63', tizen('Chrome/63.0.3239.0'), {}],
  ])('blocks %s', (_name, ua, env) => {
    expect(isLegacy(ua, env)).toBe(true)
  })

  it.each([
    ['Tizen Chrome/64', tizen('Chrome/64.0.3282.0')],
    ['Tizen Chrome/69', tizen('Chrome/69.0.3497.106')],
    ['Tizen Chrome/76', tizen('Chrome/76.0.3809.146')],
    ['Tizen Chrome/85 (no CSS inset)', tizen('Chrome/85.0.4183.93')],
    ['Tizen UA with bare 76.0.3809.146/6.0 TV token', 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36'],
    ['Tizen UA with bare 69.0.3497.106.1/5.0 TV token', 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36 (KHTML, like Gecko) 69.0.3497.106.1/5.0 TV Safari/537.36'],
    ['webOS Chrome/79', 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager'],
    ['Android TV', 'Mozilla/5.0 (Linux; Android 11; BRAVIA 4K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.4896.127 Safari/537.36'],
  ])('lets %s through to /tv', (_name, ua) => {
    expect(isLegacy(ua)).toBe(false)
  })

  it('has no redirect to /tv/lite, no engine override and mentions the KINOSOTA Player bridge', () => {
    expect(indexHtml).not.toContain('/tv/lite')
    expect(indexHtml).not.toContain('engine=nextgen')
    expect(indexHtml).not.toContain('kinosota:tv-engine')
    expect(indexHtml).not.toMatch(/isTvUa/)
    expect(indexHtml).toContain('KINOSOTA Player')
    expect(indexHtml).toContain('ТВ-мост')
    expect(indexHtml).toContain('$WEBAPIS/webapis/webapis.js')
    expect(indexHtml).toContain('__KINOSOTA_TV_LEGACY__')
  })
})
