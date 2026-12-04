import { describe, expect, it, vi } from 'vitest'
import contract from '../../../desktop-player/contracts/audio-track-labels.json'
import { cleanTrackTitle } from '@/lib/audioTrackLabel'
import { cleanTrackTitle as reExported } from '@/composables/useTorrentWatch'
import { HOLD_WARM_CHUNK, holdWarm, warmBytes } from '@/lib/cinemaIntro'

describe('0.4.4 audio label contract (one source of truth for Web + TV Modern)', () => {
  it.each(contract.cases)('$title | $language', (c) => {
    expect(cleanTrackTitle(c.title, c.language, c.index)).toBe(c.label)
  })

  it('useTorrentWatch re-exports the same sanitizer, not a copy', () => {
    expect(reExported).toBe(cleanTrackTitle)
  })
})

describe('0.4.4 continuous background buffer of the held film', () => {
  it('warmBytes reads an arbitrary range', async () => {
    const seen: Array<RequestInit | undefined> = []
    const fetcher = (async (_url: string, init?: RequestInit) => {
      seen.push(init)
      return new Response(new Uint8Array(4))
    }) as unknown as typeof fetch
    expect(await warmBytes('https://n/stream/t', 4, { start: 8, fetcher })).toBe('done')
    expect(seen[0]).toMatchObject({ headers: { Range: 'bytes=8-11' } })
  })

  it('holdWarm reads ahead chunk by chunk until the limit and stops on abort', async () => {
    const ranges: string[] = []
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      ranges.push((init?.headers as Record<string, string>).Range)
      return new Response(new Uint8Array(2))
    }) as unknown as typeof fetch
    const done = await holdWarm('https://n/stream/t', { signal: new AbortController().signal, fetcher, chunk: 2, limit: 6 })
    expect(done).toBe(6)
    expect(ranges).toEqual(['bytes=0-1', 'bytes=2-3', 'bytes=4-5'])
    const controller = new AbortController()
    controller.abort()
    expect(await holdWarm('https://n/stream/t', { signal: controller.signal, fetcher })).toBe(0)
    expect(HOLD_WARM_CHUNK).toBe(8 * 1024 * 1024)
  })
})
