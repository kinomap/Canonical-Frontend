import type { LibraryClient } from '@/api/library'
import { isMobileBrowser } from '@/lib/browserCodecs'
import { isSmartTvClient } from '@/lib/tvClient'

/**
 * 0.6.3 paired sources: a phone browser (never a Smart TV, a PC or the desktop player) tells the server
 * `client: 'mobile'` when it adds a torrent title, so the first preparation of a new title loads the light phone
 * release first and the rich PC / TV release next in the background. PC / TV send nothing: the rich release first,
 * its light phone pair next. 0.6.3.1: one hint for every way to add — «Смотреть» (useTorrentWatch), the bookmark
 * (LibraryButton) and the save right after a guest signs in (library.save).
 */
export function libraryClientHint(mobile = isMobileBrowser(), tv = isSmartTvClient()): LibraryClient | undefined {
  return mobile && !tv ? 'mobile' : undefined
}
