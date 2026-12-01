/** Public constants for the KINOSOTA TV entry point (header "ТВ" menu, TvConnectModal, future /tv layer). */
export const TV_DEVICE_LIMIT = 2
/** Value the user types into Media Station X: Settings -> Start Parameter. One short host for every TV (no `/`, no `:`); MSX adds /msx/start.json itself. */
export const MSX_START_PARAMETER = 'www.kinosota.devs.surf'
/** Route of the TV layer on the same storefront domain. */
export const TV_ENTRY_PATH = '/tv'
export const MSX_PLATFORMS = ['Samsung Tizen', 'LG webOS', 'Android TV', 'Hisense VIDAA'] as const
