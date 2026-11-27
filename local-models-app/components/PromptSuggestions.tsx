import s from './ChatExtras.module.css'

const SUGGESTIONS = [
  {
    title: 'Explain this repo',
    body: 'Summarize the project structure and what each top-level folder does.',
  },
  {
    title: 'Find a file',
    body: 'Use pc_list_dir and pc_read_file to inspect the LocalModelMayhem repo, then summarize README.md.',
  },
  {
    title: 'Check the engine',
    body: 'Explain how this app talks to llama.cpp and what happens if the engine is down.',
  },
]

export default function PromptSuggestions({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className={s.suggestions} aria-label="Suggested prompts">
      {SUGGESTIONS.map((item) => (
        <button
          key={item.title}
          type="button"
          className={s.suggestion}
          onClick={() => onPick(item.body)}
        >
          <span className={s.suggestionTitle}>{item.title}</span>
          <span className={s.suggestionBody}>{item.body}</span>
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      ))}
    </div>
  )
}
