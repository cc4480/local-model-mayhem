import { useEffect, useRef } from 'react'
import s from './ModelSwitcher.module.css'

export type ModelChoice = { name: string; path: string; size?: string; architecture?: string }

type Props = {
  open: boolean
  onClose: () => void
  models: ModelChoice[]
  currentPath: string
  busy: boolean
  note: string | null
  onSelect: (model: ModelChoice) => void
  onRefresh: () => void
}

export default function ModelSwitcher({
  open, onClose, models, currentPath, busy, note, onSelect, onRefresh,
}: Props) {
  const closeRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, busy, onClose])

  if (!open) return null

  return (
    <div
      className={s.overlay}
      role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <div className={s.panel} role="dialog" aria-modal="true" aria-labelledby="model-switch-title">
        <div className={s.head}>
          <div>
            <h2 id="model-switch-title">Switch model</h2>
            <p>Pick a GGUF from this PC. llama.cpp restarts and reloads the weights into RAM.</p>
          </div>
          <button ref={closeRef} className={s.close} onClick={onClose} disabled={busy} aria-label="Close model switcher">×</button>
        </div>

        <div className={s.toolbar}>
          <span className={s.count}>{models.length} local GGUF{models.length === 1 ? '' : 's'}</span>
          <button className={s.refresh} onClick={onRefresh} disabled={busy}>Refresh</button>
        </div>

        {busy && (
          <div className={s.progress} role="status" aria-live="polite">
            <span />
            <p>{note ?? 'Restarting llama.cpp and loading weights…'}</p>
          </div>
        )}

        <div className={s.list}>
          {models.length === 0 ? (
            <p className={s.empty}>No GGUF models found. Add one to the Models tab, then Refresh.</p>
          ) : models.map((m) => {
            const current = m.path === currentPath
            return (
              <button
                key={m.path}
                type="button"
                className={`${s.row} ${current ? s.rowCurrent : ''}`}
                onClick={() => onSelect(m)}
                disabled={busy || current}
              >
                <span className={s.dot} aria-hidden="true" />
                <span className={s.meta}>
                  <span className={s.name}>{m.name}</span>
                  <span className={s.path}>{m.path}</span>
                </span>
                <span className={s.size}>{current ? 'Loaded' : m.size ?? ''}</span>
                <span className={s.chevron} aria-hidden="true">›</span>
              </button>
            )
          })}
        </div>

        <div className={s.foot}>
          <span>{note && !busy ? note : 'Switching replaces the running model; current chats stay in place.'}</span>
        </div>
      </div>
    </div>
  )
}
