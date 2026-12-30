import './utils/safeStorage' // first: pages read localStorage as they load
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { Analytics } from '@vercel/analytics/react'
import './index.css'
import App from './App.tsx'
import { HOSTED } from './config/api'

// Posters need a local image model, which the public demo does not have.
if (HOSTED) document.head.insertAdjacentHTML('beforeend', '<style>a[href="/posters"]{display:none!important}</style>')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
      <Analytics />
    </BrowserRouter>
  </StrictMode>,
)
