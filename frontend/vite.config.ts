/// <reference types="vitest" />
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import fileURLToPath from 'node:url'
import path from 'node:path'
import type { Plugin } from 'vite'

const __filename = fileURLToPath.fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/** Fail the production build if hls.js stops being an isolated dynamic chunk. */
function verifyLazyHlsChunk(): Plugin {
  return {
    name: 'verify-lazy-hls-chunk',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((file) => file.type === 'chunk')
      const hlsChunks = chunks.filter((chunk) => Object.keys(chunk.modules).some((id) => /(?:^|\/)node_modules\/hls\.js\//.test(id)))
      if (!hlsChunks.length) this.error('hls.js was not emitted as its own dynamic chunk')
      const entries = chunks.filter((chunk) => chunk.isEntry)
      if (!entries.length) this.error('No production entry chunk was emitted')
      if (entries.some((chunk) => Object.keys(chunk.modules).some((id) => /(?:^|\/)node_modules\/hls\.js\//.test(id))))
        this.error('hls.js code is present in a production entry chunk')
      if (!hlsChunks.some((chunk) => chunk.isDynamicEntry))
        this.error('hls.js is not emitted as a dynamic entry chunk')
    },
  }
}

export default defineConfig({
  plugins: [vue(), verifyLazyHlsChunk()],
  build: {
    target: 'chrome64',
    cssTarget: 'chrome64'
  },
  resolve: {
    dedupe: ['vue'],
    alias: {
      'vue': path.resolve(__dirname, './node_modules/vue/dist/vue.runtime.esm-bundler.js'),
      '@': path.resolve(__dirname, './src')
    }
  },
  server: {
    fs: { allow: ['..'] },
    host: '0.0.0.0',
    hmr: process.env.ENVIRONMENT === 'local' ? {clientPort: 8888, path: '/hmr-public'} : undefined,
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8888',
        changeOrigin: true
      },
      '/media': {
        target: 'http://127.0.0.1:8888',
        changeOrigin: true
      }
    }
  },
  test: {
    globals: true,
    setupFiles: ['./src/tests/localeSetup.ts'],
    environment: 'jsdom'
  }
})
