/**
 * The one audio-track label sanitizer of the web app (Web + TV Modern) - 0.4.4.
 *
 * The Control Plane already sends clean `title`s (mkv_tracks.clean_track_title); this is the
 * defensive client pass for cached / older payloads. KINOSOTA Player (Python) and TV Lite (ES5)
 * implement the same contract and are tested against the same fixture:
 * `desktop-player/contracts/audio-track-labels.json`. ES5-safe regexes only (no lookbehind: WebKit 537).
 */
export const TRACK_LANG_FALLBACK: Record<string, string> = {
  ru: 'Русская озвучка',
  uk: 'Украинская озвучка',
  en: 'Английская дорожка',
}
const TECH_CORE_PAREN = /\(\s*core\s*:[^)]*\)|\[\s*core\s*:[^\]]*\]/gi
const TECH_TAIL_GROUP = /\s*[~@]\s*[A-Za-z0-9._-]+$/
const TECH_STREAM_TOKENS =
  /(^|[^0-9a-zа-яё])(?:\d+(?:[.,]\d+)?\s*(?:kbps|kbit\/s|kbit|mbps|bps|khz|hz|кгц|гц|кбит\/с|кб\/с|ch|кан(?:ал\w*)?)|(?:16|24|32)\s*-?\s*(?:bit|бит)|dolby\s+(?:atmos|truehd|digital(?:\s+plus)?)|atmos|(?:ddpa?|dd\+|dd|e-?ac-?3|ac-?3|dts(?:-?hd(?:\s*(?:ma|hra|hr))?|:x)?|truehd|mlp|lpcm|pcm|aac(?:-?lc)?|he-?aac|flac|opus|vorbis|mp3|mp2)(?:\s*\d(?:\.\d){1,2})?|core\s*:|(?:7\.1(?:\.\d)?|5\.1(?:\.\d)?|2\.0|1\.0)|\d{2,}\s*k)(?=$|[^0-9a-zа-яё])/gi
const ORG_SOURCE_TAG = /(^|[^0-9a-zа-яё])org\.?(?:\s+(?:amzn|nf|dsnp|atvp|hmax|it|web-?dl))?(?=$|[^0-9a-zа-яё])/gi
const BARE_SOURCE_TAG = /^(?:amzn|nf|dsnp|atvp|hmax|rus|ru|eng|en|ukr|uk|ua)$/i

/** Clean raw MKV audio track titles into readable viewer labels without bitrates or encoder tags. */
export function cleanTrackTitle(title?: string | null, language?: string | null, index?: number | null): string {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim()
  const lang = String(language ?? '').toLowerCase()
  const normLang = lang === 'rus' ? 'ru' : lang === 'ukr' || lang === 'ua' ? 'uk' : lang === 'eng' ? 'en' : lang
  const hadOrg = ORG_SOURCE_TAG.test(raw)
  ORG_SOURCE_TAG.lastIndex = 0
  let cleaned = raw.replace(TECH_CORE_PAREN, ' ').replace(TECH_TAIL_GROUP, '')
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned.replace(TECH_STREAM_TOKENS, '$1 ')
  }
  if (cleaned !== raw && ORG_SOURCE_TAG.test(cleaned)) {
    ORG_SOURCE_TAG.lastIndex = 0
    cleaned = cleaned.replace(ORG_SOURCE_TAG, '$1 ')
  }
  for (let i = 0; i < 3; i++) cleaned = cleaned.replace(/\(\s*[,/+|·\s-]*\s*\)|\[\s*[,/+|·\s-]*\s*\]/g, ' ')
  cleaned = cleaned
    .replace(/\s*[/|·]+\s*/g, ' / ')
    .replace(/^(?:\s*[/|·,+:@-]+\s*)+|(?:\s*[/|·,+:@-]+\s*)+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || BARE_SOURCE_TAG.test(cleaned)) {
    if (hadOrg && !(normLang in TRACK_LANG_FALLBACK)) return 'Оригинал'
    if (normLang in TRACK_LANG_FALLBACK) return TRACK_LANG_FALLBACK[normLang]
    if (hadOrg) return 'Оригинал'
    return typeof index === 'number' && index > 0 ? `Аудио ${index}` : 'Аудио'
  }
  return cleaned
}
