import { describe, it, expect } from 'vitest'
import { ApiError } from '@/api/client'
import { failText } from '@/views/tv/tvPlayError'

const err = (status: number, code?: string) => new ApiError(status, 'x', code ? { code, message: 'server' } : undefined)

describe('TV playback error texts', () => {
  it('TV slot and stream limit errors are explained, never as a subscription or a loading video', () => {
    const cases: [ApiError, RegExp][] = [
      [err(403, 'TV_PAIRING_REQUIRED'), /не привязан к аккаунту/],
      [err(409, 'TV_DEVICE_LIMIT_REACHED'), /уже привязано 2 телевизора/],
      [err(409, 'CONCURRENT_STREAM_LIMIT'), /одновременных просмотров/],
      [err(401, 'TV_DEVICE_REVOKED'), /отвязан от аккаунта/],
    ]
    for (const [error, pattern] of cases) {
      const text = failText(error)
      expect(text).toMatch(pattern)
      expect(text).not.toMatch(/PRO|готовится|Войдите в аккаунт:/)
    }
  })

  it('the old generic answers stay for the old causes', () => {
    expect(failText(err(401))).toContain('Войдите в аккаунт')
    expect(failText(err(403))).toContain('PRO')
    expect(failText(err(409))).toContain('готовится')
    expect(failText(err(409, 'TV_MEDIA_UNSUPPORTED'))).toContain('не поддерживается')
    expect(failText(new Error('boom'))).toContain('повторить')
  })
})
