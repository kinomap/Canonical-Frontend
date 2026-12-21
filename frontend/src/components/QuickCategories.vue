<script setup lang="ts">
import { computed } from 'vue'
import { NEW_RELEASES_URL } from '@/router/catalogSections'
import { TORRENT_GENRES_URL, TORRENT_NEW_RELEASES_URL } from '@/utils/torrentGenres'
import { Star, Flame, Film, Tv, Gamepad2, Drama, Orbit, Skull, ScanSearch, Grid2X2 } from 'lucide-vue-next'
// 0.5.7.14: the same chips under the hero of both catalogues; every target stays inside the ACTIVE catalogue.
const props = withDefaults(defineProps<{ mode?: 'catalog' | 'torrents' }>(), { mode: 'catalog' })
const catalog = [
 {name:'Новинки',to:NEW_RELEASES_URL,icon:Star}, {name:'Популярное',to:'/movies?sort=popular',icon:Flame},
 {name:'Фильмы',to:'/movies',icon:Film}, {name:'Сериалы',to:'/series',icon:Tv},
 {name:'Боевик',to:'/genres?genre=boevik',icon:Gamepad2}, {name:'Комедия',to:'/genres?genre=komedija',icon:Drama},
 {name:'Фантастика',to:'/genres?genre=fantastika',icon:Orbit}, {name:'Ужасы',to:'/genres?genre=uzhasy',icon:Skull},
 {name:'Триллер',to:'/genres?genre=triller',icon:ScanSearch}, {name:'Все жанры',to:'/genres',icon:Grid2X2}
]
/** Torrent catalogue: the TMDB catalogue is popularity-ordered, so «Популярное» and «Фильмы» are the same list (TMDB genre ids). */
const torrents = [
 {name:'Новинки',to:TORRENT_NEW_RELEASES_URL,icon:Star}, {name:'Популярное',to:'/torrents?kind=movie',icon:Flame},
 {name:'Фильмы',to:'/torrents?kind=movie',icon:Film}, {name:'Сериалы',to:'/torrents?kind=tv',icon:Tv},
 {name:'Боевик',to:'/torrents?kind=movie&genre=28',icon:Gamepad2}, {name:'Комедия',to:'/torrents?kind=movie&genre=35',icon:Drama},
 {name:'Фантастика',to:'/torrents?kind=movie&genre=878',icon:Orbit}, {name:'Ужасы',to:'/torrents?kind=movie&genre=27',icon:Skull},
 {name:'Триллер',to:'/torrents?kind=movie&genre=53',icon:ScanSearch}, {name:'Все жанры',to:TORRENT_GENRES_URL,icon:Grid2X2}
]
const categories = computed(() => props.mode === 'torrents' ? torrents : catalog)
</script>
<template><nav class="quick-categories" aria-label="Быстрые категории" :data-mode="mode"><router-link v-for="category in categories" :key="category.name" :to="category.to"><component :is="category.icon" :size="22" aria-hidden="true" />{{category.name}}</router-link></nav></template>
