import { useRef } from 'react'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import s from './ChatEnhancements.module.css'
import ThinkingIndicator from './ThinkingIndicator'
import MessageActions from './MessageActions'

// Structural props only — no import from App (keeps this module standalone).
type ThreadKind = 'text' | 'image' | 'video' | 'file'
export type ThreadMsg = {
  role: 'user' | 'assistant'
  kind?: 'chat' | 'toolcall' | 'tool'
  toolName?: string
  content: string
  reasoning?: string
  attachments?: { id: string; name: string; kind: ThreadKind; size: number }[]
  time: string
  error?: boolean
}
type AttLike = { id: string; name: string; kind: ThreadKind; size: number; url?: string }
type Props = {
  messages: ThreadMsg[]
  convId: string
  modelName: string
  streaming: boolean
  highlightIndex?: number | null
  live: AttLike[]
  renderMarkdown: (text: string) => ReactNode
  renderAttachments?: (list: NonNullable<ThreadMsg['attachments']>, live: AttLike[]) => ReactNode
}

const HUES = [142, 210, 38, 265, 188, 340] // green, blue, amber, violet, cyan, rose

export function threadHue(convId: string): number {
  let h = 0
  for (let i = 0; i < convId.length; i++) h = (h * 31 + convId.charCodeAt(i)) >>> 0
  return HUES[h % HUES.length]
}

function Chevron() {
  return (
    <svg className={s.chevron} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// The freshly appended slice gets its own short fade so streamed tokens do not
// appear as one instant block. Capped to ~32 chars to avoid re-animating history.
function splitFresh(content: string, streaming: boolean) {
  if (!streaming) return { stable: content, fresh: '' }
  const cut = Math.max(0, content.length - 32)
  return { stable: content.slice(0, cut), fresh: content.slice(cut) }
}

export default function MessageThread({
  messages, convId, modelName, streaming, highlightIndex, live, renderMarkdown, renderAttachments,
}: Props) {
  const backdrop = useRef<HTMLDivElement | null>(null)
  const last = messages[messages.length - 1]
  const activeAssistant = streaming && last?.role === 'assistant' && last.kind !== 'tool'
  const streamedChars = activeAssistant ? last.content.length : 0

  // Decorative parallax only — never transforms text or controls.
  function onPointerMove(e: MouseEvent<HTMLDivElement>) {
    const el = backdrop.current
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const r = e.currentTarget.getBoundingClientRect()
    const x = ((e.clientX - r.left) / Math.max(1, r.width) - 0.5) * 56
    const y = ((e.clientY - r.top) / Math.max(1, r.height) - 0.5) * 36
    el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`
  }
  function onPointerLeave() {
    if (backdrop.current) backdrop.current.style.transform = 'translate3d(0,0,0)'
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-msg-index]'))
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (idx < 0) return
    e.preventDefault()
    const next = e.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1)
    items[next]?.focus()
  }

  return (
    <div
      className={s.root}
      style={{ ['--thread-hue' as string]: String(threadHue(convId)) }}
      onMouseMove={onPointerMove}
      onMouseLeave={onPointerLeave}
      onKeyDown={onKeyDown}
    >
      <div ref={backdrop} className={s.backdrop} aria-hidden="true" />
      <div className={s.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {activeAssistant ? `Streaming response, ${streamedChars} characters received` : ''}
      </div>
      {activeAssistant && (
        <div
          className={s.liveProgress}
          role="progressbar"
          aria-label="Response streaming progress"
          aria-valuetext={`${streamedChars} characters streamed`}
        >
          <span />
        </div>
      )}

      {messages.map((m, i) => {
        const isUser = m.role === 'user'
        const isLast = i === messages.length - 1
        const highlighted = highlightIndex === i
        const roleClass = m.error ? s.roleError : m.kind === 'tool' ? s.roleTool : isUser ? s.roleUser : s.roleAssistant
        const itemClass = [s.item, roleClass, highlighted ? s.highlighted : ''].filter(Boolean).join(' ')
        const { stable, fresh } = splitFresh(m.content, activeAssistant && isLast)

        if (m.kind === 'toolcall') {
          const reqLine = m.content.split('\n').find((l) => l.trim().startsWith('TOOL:')) ?? ''
          const before = m.content.slice(0, m.content.indexOf(reqLine)).trim()
          return (
            <div key={i} data-msg-index={i} tabIndex={0} className={itemClass}>
              <span className={s.avatar} aria-hidden="true">LM</span>
              <div className={s.main}>
                <div className={s.labelRow}>
                  <span className={`${s.label} ${s.roleTool}`}>{modelName}</span>
                  <span className={s.time}>{m.time}</span>
                  <Chevron />
                </div>
                {before && <div className={s.body}>{before}</div>}
                <div className={s.toolLine}>TOOL · {reqLine.trim()}</div>
              </div>
            </div>
          )
        }
        if (m.kind === 'tool') {
          return (
            <div key={i} data-msg-index={i} tabIndex={0} className={itemClass}>
              <span className={s.avatar} aria-hidden="true">TOOL</span>
              <div className={s.main}>
                <div className={s.labelRow}>
                  <span className={`${s.label} ${s.roleTool}`}>Tool result · {m.toolName}</span>
                  <span className={s.time}>{m.time}</span>
                  <Chevron />
                </div>
                <div className={s.toolResult}>{m.content}</div>
              </div>
            </div>
          )
        }
        return (
          <div key={i} data-msg-index={i} tabIndex={0} className={itemClass}>
            <span className={s.avatar} aria-hidden="true">{isUser ? 'YOU' : 'LM'}</span>
            <div className={s.main}>
              <div className={s.labelRow}>
                <span className={`${s.label} ${roleClass}`}>{m.error ? 'Error' : isUser ? 'You' : modelName}</span>
                <span className={s.time}>{m.time}</span>
                <MessageActions text={m.content} label={isUser ? 'message' : 'response'} />
                <Chevron />
              </div>
              {m.reasoning && (
                <details className={s.reasoning} open={!m.content}>
                  <summary className={s.reasoningSummary}>Thinking</summary>
                  <div className={s.reasoningBody}>{m.reasoning}</div>
                </details>
              )}
              <div className={[s.bubble, isUser ? s.userBubble : '', m.error ? s.errorBubble : '', activeAssistant && isLast ? s.streamingBubble : ''].filter(Boolean).join(' ')}>
                {isUser ? (
                  <>
                    {m.content}
                    {m.attachments && m.attachments.length > 0 && renderAttachments?.(m.attachments, live)}
                  </>
                ) : (
                  <>
                    {!m.content && activeAssistant && isLast && <ThinkingIndicator />}
                    {stable && renderMarkdown(stable)}
                    {fresh && <span key={m.content.length} className={s.freshToken}>{renderMarkdown(fresh)}</span>}
                    {activeAssistant && isLast && (m.content || m.reasoning) && <span className={s.caret} aria-hidden="true" />}
                  </>
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
