import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// The React UI, loaded by the Tauri app (src-tauri/). Tauri sets the
// Content-Security-Policy (tauri.conf.json > app.security.csp).
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  clearScreen: false,
  server: { port: 5174, strictPort: true, host: '127.0.0.1' },
  // WKWebView on macOS 13+
  build: { outDir: 'dist', emptyOutDir: true, target: 'safari15' },
})
