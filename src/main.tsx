// Renderer entry: installs window.ghostAPI over the Tauri commands before
// the app renders. The
// screenshot crop overlay is a second window with the same page; it renders
// only the selection view.
import React from 'react'
import ReactDOM from 'react-dom/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { installTauriGhostAPI } from './platform/tauri'
import { installLocalCopy } from './platform/localCopy'
import { blockSystemLookup } from './platform/systemLookup'
import { CropOverlay } from './platform/CropOverlay'
import App from './App'
import './styles/globals.css'

blockSystemLookup()

const isCropWindow = getCurrentWindow().label === 'crop'
if (!isCropWindow) {
  installTauriGhostAPI()
  installLocalCopy(window.ghostAPI.copyText)
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isCropWindow ? <CropOverlay /> : <App />}
  </React.StrictMode>,
)
