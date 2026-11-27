import s from './ChatExtras.module.css'

export default function JumpToLatest({ show, onClick }: { show: boolean; onClick: () => void }) {
  if (!show) return null
  return (
    <button type="button" className={s.jumpBtn} onClick={onClick} aria-label="Jump to the latest message">
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M8 3v9M4.5 8.5L8 12l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>Latest</span>
      <span className={s.jumpPulse} aria-hidden="true" />
    </button>
  )
}
