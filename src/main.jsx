import React from 'react'
import ReactDOM from 'react-dom/client'

import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'

import './index.css'
import App from './app'

// Load fonts with a short fallback so a rejected or slow font load never blocks rendering.
async function loadFonts() {
  await Promise.race([
    Promise.allSettled([
      document.fonts.load('16px "Inter Variable"'),
      document.fonts.load('16px "JetBrains Mono Variable"'),
    ]),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ])
}

loadFonts().catch(() => {}).finally(() => {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
