/**
 * Detects whether the app is currently running inside a Smart TV portal context
 * (/tv* on Tizen, webOS or Android Smart TV; Orsay / NetCast are served by the KINOSOTA Player TV bridge). Playback requests then send
 * `tv: true`, which only selects TV error codes (409 TV_MEDIA_UNSUPPORTED, no Desktop Player
 * advice). It never changes where media comes from: every client streams directly from the
 * Media Node (https://<node>/...), and it never caps the resolution (4K TVs keep 2160p).
 */
/** The TV platforms of the portal Launcher (Launcher/index.html): Samsung, LG, Android TV / Google TV / Fire TV, Bravia, Philips, VIDAA, HbbTV. */
const SMART_TV_UA = /tizen|webos|web0s|smarttv|smart-tv|android tv|googletv|google tv|\baft[a-z0-9]{1,6}\b|bravia|philips|vidaa|hisense|hbbtv|netrange|tpvision|sonydtv|mibox|mitv|androidtv|crkey|shield android tv/i
/** Objects only a TV runtime injects (Tizen, Samsung AVPlay, LG webOS, Philips / Hisense interaction plugins). */
function hasTvBridge(): boolean {
  const win = window as unknown as Record<string, unknown>
  const webapis = win.webapis as { avplay?: unknown } | undefined
  return Boolean(win.tizen || webapis?.avplay || win.webOSSystem || win.webOS || win.TVXInteractionPlugin)
}

export function isSmartTvClient(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (!window.location.pathname.startsWith('/tv')) return false
  return SMART_TV_UA.test(navigator.userAgent || '') || hasTvBridge()
}
