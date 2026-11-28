// Pure, dependency-free helpers shared by the React form/state logic.
// Kept in a small module so the logic can be unit-tested with plain Node.

export const DEFAULT_LOCAL_DIR = 'C:/Users/One/.local/models'
export const OLLAMA_DAEMON_MSG = 'Ollama daemon not running on 127.0.0.1:11434'
const OLLAMA_PULL_RE = /^\s*ollama\s+pull\s+/i

/** Strip one or more leading "ollama pull " prefixes and surrounding whitespace. */
export function sanitizeOllamaModel(raw: string): string {
  let s = String(raw ?? '').trim()
  // Guard bounds the loop even for absurd input; never prepend anything.
  for (let i = 0; i < 12 && OLLAMA_PULL_RE.test(s); i++) s = s.replace(OLLAMA_PULL_RE, '').trim()
  return s
}

/** Ollama names: name or name:tag, no spaces, slashes or shell metacharacters. */
export function isValidOllamaModel(name: string): boolean {
  return /^[a-zA-Z0-9._-]+(:[a-zA-Z0-9._-]+)?$/.test(name)
}

/** Inline form error, or null when the sanitized model is usable. */
export function ollamaModelError(raw: string): string | null {
  const clean = sanitizeOllamaModel(raw)
  if (!clean) return 'Enter a model name, e.g. qwen2.5 or llama3.2:latest.'
  if (!isValidOllamaModel(clean)) {
    return 'Use letters, numbers, dot, dash, underscore and one optional :tag (no spaces or paths).'
  }
  return null
}

/** True for transport-level failures that mean the daemon is not reachable. */
export function isOllamaDaemonError(text: unknown): boolean {
  return /timeout|timed out|TimeoutError|fetch failed|ECONNREFUSED|network_error|not reachable|unreachable|Failed to fetch/i.test(String(text ?? ''))
}

/** Human status line: never leak a raw TimeoutError into the UI. */
export function ollamaStatusText(d: { up?: boolean; status?: string; detail?: string } | null | undefined): string {
  if (!d) return ''
  if (d.up) return ''
  const raw = `${d.status ?? ''} ${d.detail ?? ''}`
  if (isOllamaDaemonError(raw)) return OLLAMA_DAEMON_MSG
  return `Ollama is offline (${d.status ?? 'unknown'})${d.detail ? `: ${d.detail}` : ''}`
}

/** HF repo: owner/name with word chars, dots and dashes; no path traversal. */
export function validateRepoId(repo: string): boolean {
  const s = String(repo ?? '').trim()
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) return false
  if (s.includes('..') || s.startsWith('.') || s.split('/').some((part) => part.startsWith('.'))) return false
  return true
}

/** HF single-file downloads must be a model weight file. */
export function validateHfFilename(filename: string): boolean {
  return /\.(gguf|safetensors)$/i.test(String(filename ?? '').trim())
}

export function hfFormError(repo: string, filename: string): string | null {
  if (!validateRepoId(repo)) return 'Repo ID must look like owner/name (letters, digits, . _ -).'
  if (filename.trim() && !validateHfFilename(filename)) return 'Filename must end in .gguf or .safetensors (or leave it blank to pull the whole repo).'
  return null
}

export function normalizeLocalDir(dir: string): string {
  return String(dir ?? '').trim() || DEFAULT_LOCAL_DIR
}

export type JobLike = { status?: string; error?: string; state?: string }
const TERMINAL = new Set(['done', 'complete', 'completed', 'succeeded', 'success', 'failed', 'error', 'cancelled', 'canceled'])

/** One badge per job. Failed/error collapse to a single "failed" badge. */
export function jobBadge(j: JobLike): string {
  const s = String(j.status ?? j.state ?? 'unknown').toLowerCase()
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'running') return 'running'
  if (TERMINAL.has(s)) return s === 'cancelled' || s === 'canceled' ? 'cancelled' : 'done'
  return s
}

export function isTerminalStatus(status: string): boolean {
  return TERMINAL.has(String(status ?? '').toLowerCase())
}
