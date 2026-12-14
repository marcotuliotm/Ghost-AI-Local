// Renderer entry for the Tauri app: installs window.ghostAPI over Tauri
// commands before the app renders (Electron's preload does this there).
import React from 'react'
import ReactDOM from 'react-dom/client'
import { installTauriGhostAPI } from './platform/tauri'
import App from './App'
import './styles/globals.css'

installTauriGhostAPI()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
