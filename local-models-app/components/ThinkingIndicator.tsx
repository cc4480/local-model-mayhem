import s from './ChatEnhancements.module.css'

// Three staggered dots. Decorative: the accessible announcement lives in
// MessageThread's aria-live region, so this subtree stays out of the a11y tree.
export default function ThinkingIndicator() {
  return (
    <span className={s.thinking} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  )
}
