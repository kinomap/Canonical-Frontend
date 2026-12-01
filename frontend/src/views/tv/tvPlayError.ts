import { ApiError } from '@/api/client'

/** Why a TV playback start failed, in words a viewer on the sofa can act on. */
export function failText(error: unknown): string {
  const code = error instanceof ApiError ? error.status : 0
  const slot = error instanceof ApiError && error.detail && typeof error.detail === 'object' ? String((error.detail as { code?: unknown }).code ?? '') : ''
  if (slot === 'TV_PAIRING_REQUIRED') return 'Этот телевизор не привязан к аккаунту. Выйдите и войдите заново: «Профиль» в меню ТВ.'
  if (slot === 'TV_DEVICE_LIMIT_REACHED') return 'К аккаунту уже привязано 2 телевизора. Отвяжите один в Профиле или в KINOSOTA Player.'
  if (slot === 'CONCURRENT_STREAM_LIMIT') return 'Превышен лимит одновременных просмотров на аккаунте. Остановите просмотр на другом устройстве и нажмите OK.'
  if (slot === 'TV_DEVICE_REVOKED') return 'Этот телевизор отвязан от аккаунта. Войдите заново: «Профиль» в меню ТВ.'
  if (code === 401) return 'Войдите в аккаунт: «Профиль» в меню ТВ.'
  if (code === 403) return 'Просмотр доступен по подписке PRO. Оформите её в профиле на сайте.'
  if (code === 409 && error instanceof ApiError && error.detail?.code === 'TV_MEDIA_UNSUPPORTED') {
    return 'Этот файл не поддерживается телевизором. Выберите другой источник в карточке фильма.'
  }
  if (code === 404 || code === 409 || code === 425) return 'Видео ещё готовится. Попробуйте чуть позже.'
  return 'Не удалось запустить видео. Нажмите OK, чтобы повторить.'
}
