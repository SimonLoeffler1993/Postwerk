import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const API = process.env.POSTWERK_API ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectRegister: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,webmanifest}'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      },
      devOptions: { enabled: false, type: 'module' },
      manifest: {
        name: 'Postwerk Mail',
        short_name: 'Postwerk',
        description: 'Selbst gehosteter Web-Mailer für IMAP, SMTP und JMAP',
        lang: 'de',
        start_url: '/mail',
        scope: '/',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        background_color: '#f4f5f7',
        theme_color: '#0F6E78',
        categories: ['productivity', 'business'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml' },
        ],
        // mailto:-Links; als Standard muss der Nutzer Postwerk im Betriebssystem selbst wählen
        protocol_handlers: [{ protocol: 'mailto', url: '/mail?mailto=%s' }],
        shortcuts: [{ name: 'Neue E-Mail', short_name: 'Neu', url: '/mail?compose=new' }],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      '/api/ws': { target: API.replace(/^http/, 'ws'), ws: true },
      '/api': { target: API, changeOrigin: false },
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/](@tiptap|prosemirror|orderedmap|rope-sequence|w3c-keyname|linkifyjs)/.test(id)) return 'editor';
          if (/[\\/](react|react-dom|scheduler|react-router|@tanstack)[\\/]/.test(id)) return 'react';
          return 'vendor';
        },
      },
    },
  },
});
