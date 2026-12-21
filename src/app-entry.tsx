import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'

import { BrowserRouter } from 'react-router-dom'
import { ThemeProvider, preloadActiveSkinTheme } from './contexts/ThemeContext'
import { ErrorBoundary } from './components/common/ErrorBoundary'
import { RouteScrollReset } from './components/common/RouteScrollReset'
import App from './App'
import './index.css'
import { registerServiceWorker, initInstallPrompt } from './lib/pwa'

initInstallPrompt()
registerServiceWorker()

void preloadActiveSkinTheme().then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <RouteScrollReset />
      <ThemeProvider>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </ThemeProvider>
    </BrowserRouter>
  </StrictMode>
))
