import { useState } from 'react'
import type { MouseEvent } from 'react'
import s from './ChatExtras.module.css'

// Hover/focus-revealed copy control for one message.
export default function MessageActions({ text, label = 'message' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  if (!text.trim()) return null
  async function copy(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard blocked by the browser */
    }
  }
  return (
    <span className={s.actions}>
      <button type="button" className={s.actionBtn} onClick={copy} aria-label={`Copy ${label}`}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </span>
  )
}
