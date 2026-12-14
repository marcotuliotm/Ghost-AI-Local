import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// Renderer build for the Tauri app (src-tauri/). Same React UI as Electron,
// with src/main.tauri.tsx as entry. Tauri sets the CSP (tauri.conf.json).
function tauriEntry(): Plugin {
  return {
    name: 'ghost-tauri-entry',
    // 'pre': before Vite reads the entry script from the HTML
    transformIndexHtml: { order: 'pre', handler: html => html.replace('/src/main.tsx', '/src/main.tauri.tsx') },
  }
}

export default defineConfig({
  plugins: [tauriEntry(), react()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  clearScreen: false,
  server: { port: 5174, strictPort: true, host: '127.0.0.1' },
  build: { outDir: 'dist-tauri', emptyOutDir: true, target: 'safari15' },
})
