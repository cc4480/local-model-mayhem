import { createRoot } from 'react-dom/client'
import App from './App'
import './global.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')
createRoot(root).render(<App />)

// The boot overlay is removed after the first paint, not before.
requestAnimationFrame(() => {
  const boot = document.getElementById('boot')
  if (!boot) return
  requestAnimationFrame(() => {
    boot.classList.add('done')
    boot.addEventListener('transitionend', () => boot.remove(), { once: true })
    window.setTimeout(() => boot.remove(), 600)
  })
})

// Decorative-only parallax. Never registers a listener under reduced motion,
// and never applies transforms to text, controls, cards' contents or the shell.
if (window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
  const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[class*="toolsGrid"] > div'))
  window.addEventListener(
    'pointermove',
    (e) => {
      const nx = e.clientX / window.innerWidth - 0.5
      const ny = e.clientY / window.innerHeight - 0.5
      document.documentElement.style.setProperty('--parallax-x', `${(nx * 60).toFixed(1)}px`)
      document.documentElement.style.setProperty('--parallax-y', `${(ny * 60).toFixed(1)}px`)
      for (const card of cards()) {
        const r = card.getBoundingClientRect()
        const dx = (e.clientX - (r.left + r.width / 2)) / r.width
        const dy = (e.clientY - (r.top + r.height / 2)) / r.height
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          card.style.setProperty('--tilt-x', '0deg')
          card.style.setProperty('--tilt-y', '0deg')
          continue
        }
        card.style.setProperty('--tilt-x', `${(-dy * 1.2).toFixed(2)}deg`)
        card.style.setProperty('--tilt-y', `${(dx * 1.2).toFixed(2)}deg`)
      }
    },
    { passive: true },
  )
}
