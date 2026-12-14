// Renderer entry for the Tauri app: installs window.ghostAPI over Tauri
// commands before the app renders (Electron's preload does this there). The
// screenshot crop overlay is a second window with the same page; it renders
// only the selection view.
import React from 'react'
import ReactDOM from 'react-dom/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { installTauriGhostAPI } from './platform/tauri'
import { CropOverlay } from './platform/CropOverlay'
import App from './App'
import './styles/globals.css'

const isCropWindow = getCurrentWindow().label === 'crop'
if (!isCropWindow) installTauriGhostAPI()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isCropWindow ? <CropOverlay /> : <App />}
  </React.StrictMode>,
)
