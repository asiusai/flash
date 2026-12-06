import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { 'import.meta.env.VITE_PUBLIC_GIT_SHA': JSON.stringify(process.env.VITE_PUBLIC_GIT_SHA || execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim()) },
  // Loopback only. Tailscale Serve can publish the same port as https://<machine>.ts.net:5173.
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    allowedHosts: ['.ts.net'],
    proxy: { '/__updates': { target: 'https://dist.asius.ai', changeOrigin: true, rewrite: path => path.replace(/^\/__updates/, '') } },
  },
  build: { target: 'esnext' },
  test: { environment: 'node' },
})
