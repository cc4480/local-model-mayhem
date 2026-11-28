import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import styles from './App.module.css'
import MessageThread from './components/MessageThread'
import JumpToLatest from './components/JumpToLatest'
import PromptSuggestions from './components/PromptSuggestions'
import ModelSwitcher from './components/ModelSwitcher'
import type { ModelChoice } from './components/ModelSwitcher'
import EngineStudio from './components/EngineStudio'
import {
  sanitizeOllamaModel,
  ollamaModelError,
  ollamaStatusText,
  hfFormError,
  normalizeLocalDir,
  jobBadge,
  isTerminalStatus,
} from './app-utils'

/* ================= types ================= */

type AttKind = 'text' | 'image' | 'video' | 'file'
type AttMeta = { id: string; name: string; kind: AttKind; size: number }
type Attachment = AttMeta & {
  file: File // handle — content is read on demand, never all at once
  url?: string // object URL for image/video preview
}
type Msg = {
  role: 'user' | 'assistant'
  kind?: 'chat' | 'toolcall' | 'tool'
  toolName?: string
  content: string
  reasoning?: string
  attachments?: AttMeta[]
  time: string
  error?: boolean
}
type Conversation = {
  id: string
  title: string
  groupId: string | null
  createdAt: number
  updatedAt: number
  messages: Msg[]
}
type Group = { id: string; name: string }
type ModelInfo = { id: string; engine: string; up: boolean }

function errText(e: unknown): string {
  return typeof e === 'string' ? e : e instanceof Error ? e.message : String(e);
}
type View = 'chat' | 'tools' | 'models' | 'mcp' | 'settings'
type KvType = 'f16' | 'f8_e4m3' | 'q8_0' | 'q4_0'
type ToolName = 'list_files' | 'read_file' | 'search'
type AppSettings = {
  kvCacheType: KvType
  systemBrief: string
  toolToggles: Record<ToolName, boolean>
  maxToolRounds: number
  engineExe: string
  engineModel: string
  engineArgs: string
  enginePort: number
  engineCtx: number
  engineRuntime?: 'windows' | 'wsl' | 'ollama' | 'external' | 'cloud'
  engineProvider?: string
  engineWslBin?: string
  engineBaseUrl?: string
  engineThreads?: number
  engineGpuLayers?: number
  mcpProxyCmd?: string
  mcpBridgeCmd?: string
}
type EngineProps = Record<string, unknown> | null
type BridgeHealth = { up: boolean; tools: number | null; note?: string } | null
type McpStatus = {
  enabled: boolean
  proxyUp: boolean
  tools: number | null
  detail?: string
  proxyUrl?: string
  listener?: boolean
  port?: number
  toolNames?: string[]
  commandConfigured?: boolean
} | null
type McpToolInfo = { name: string; description: string }

const APP_VERSION = '4.0.0'

/* ================= constants ================= */

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'xml', 'html', 'css',
  'js', 'jsx', 'ts', 'tsx', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'sh',
  'yml', 'yaml', 'toml', 'ini', 'sql',
])
const AUTO_INJECT_MAX = 4000 // tiny text files go straight into the prompt
const SLICE_MAX_TOKENS = 10000 // Carlos's spec 2026-11-21: 10k tokens per data slice
const CHARS_PER_TOKEN = 4 // planning estimate for English/code text
const READ_MAX = SLICE_MAX_TOKENS * CHARS_PER_TOKEN // 40,000 chars per read_file call
const INVENTORY_CAP = 300
const STORE_KEY = 'local-models-v4-store'

const TOOL_DEFS: { name: ToolName; sig: string; desc: string }[] = [
  { name: 'list_files', sig: 'list_files {}', desc: 'List every attached file with sizes.' },
  {
    name: 'read_file',
    sig: 'read_file {"path": string, "start": number, "tokens": number}',
    desc: 'Read a slice of a text file (max 10,000 tokens per call, ~40,000 chars; page through big files with start).',
  },
  { name: 'search', sig: 'search {"query": string}', desc: 'Find lines containing the text across all attached text files.' },
]

// PC tools (MCP3): model-facing names are prefixed pc_* so they never collide
// with the browser tools above; each maps to an upstream AlterEgo tool reached
// through the mcpn-proxy via POST /api/mcp/call. Read-only, real PC paths.
const PC_TOOL_DEFS: { name: string; upstream: string; sig: string; desc: string }[] = [
  {
    name: 'pc_list_dir',
    upstream: 'list_dir',
    sig: 'pc_list_dir {"path": string, "offset"?: number, "limit"?: number}',
    desc: 'List a folder at a real path on this PC. List a folder first, then read the files inside it.',
  },
  {
    name: 'pc_read_file',
    upstream: 'read_file',
    sig: 'pc_read_file {"path": string, "start_line"?: number}',
    desc: 'Read a text file at a real path on this PC (results capped at 10,000 tokens per call; page through a long file with start_line).',
  },
  {
    name: 'pc_search_files',
    upstream: 'search_files',
    sig: 'pc_search_files {"pattern": string, "path": string, "file_pattern"?: string}',
    desc: 'Search file contents under a real folder path on this PC.',
  },
  {
    name: 'pc_file_info',
    upstream: 'file_info',
    sig: 'pc_file_info {"path": string}',
    desc: 'Get size/type info for a file or folder at a real path on this PC.',
  },
]
const PC_UPSTREAM: Record<string, string> = Object.fromEntries(PC_TOOL_DEFS.map((t) => [t.name, t.upstream]))
// Phrases that mean "the model gave up on files" — triggers the one nudge
// round in send() while the PC tools are up.
const CANT_ACCESS_RE = /can't access|cannot access|can not access|unable to (read|access)|don't have access|do not have access|no access to/i
// Upstream names that may arrive unprefixed in a call and route to the PC
// dispatch. Bare "read_file" is deliberately NOT here: in the app's TOOL:
// format it is the browser tool. Native <tool_call> read_file is mapped to
// pc_read_file by parseToolCall before runTool ever sees it.
const PC_ALIAS: Record<string, string> = {
  list_dir: 'pc_list_dir',
  read_file_range: 'pc_read_file',
  search_files: 'pc_search_files',
  file_info: 'pc_file_info',
}

// Fallback used only until /api/settings answers (the server is the source of truth).
const FALLBACK_BRIEF = [
  "You are a local assistant running on the user's own machine. Answer directly and usefully.",
  '',
  'When files are attached, you have READ-ONLY tools to inspect them — you cannot modify anything.',
  'To call a tool, end your reply with exactly one line in this form and nothing after it (your native <tool_call> format is also accepted):',
  'TOOL: read_file {"path": "src/auth.ts", "start": 0, "tokens": 10000}',
  'Rules: never invent file contents — read first, then answer from what you read, naming the files you used. If a file is not text, say you cannot read its contents.',
].join('\n')

const FALLBACK_SETTINGS: AppSettings = {
  kvCacheType: 'f16',
  systemBrief: FALLBACK_BRIEF,
  toolToggles: { list_files: true, read_file: true, search: true },
  maxToolRounds: 6,
  engineExe: 'C:\\Users\\One\\Desktop\\LLAMA.CPPUPGRADE_ALL\\implementation\\vendor\\llama-b12810\\llama-server.exe',
  engineModel: 'C:\\Users\\One\\Desktop\\LLAMA.CPPUPGRADE_ALL\\models\\qwen2.5-0.5b-instruct-q4_k_m.gguf',
  engineArgs: '',
  enginePort: 8080,
  engineCtx: 32768, // 10k-token input slices + uncapped output room (Carlos, 2026-11-21)
  engineRuntime: 'windows',
  engineProvider: 'llamacpp',
  engineWslBin: '/home/one/src/loop9b-work/master/build/bin/llama-server',
  engineBaseUrl: 'http://127.0.0.1:8081',
  engineThreads: 4,
  engineGpuLayers: 0,
  mcpProxyCmd: '',
  mcpBridgeCmd: '',
}

const KV_OPTIONS: { value: KvType; label: string; note: string }[] = [
  { value: 'f16', label: 'F16 — full precision (default)', note: 'Full-precision KV cache. Largest memory use.' },
  { value: 'f8_e4m3', label: 'FP8 (f8_e4m3) — halves KV memory', note: 'FP8 KV cache: about half the KV memory of F16, near-identical quality.' },
  { value: 'q8_0', label: 'Q8_0 — ~half KV memory, integer quant', note: '8-bit integer KV cache. Similar footprint to FP8.' },
  { value: 'q4_0', label: 'Q4_0 — quarter KV memory', note: '4-bit KV cache. Smallest footprint; some quality loss on long contexts.' },
]

/* ================= small helpers ================= */

function nowTime() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
function fmtSize(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
function kindOf(f: File): AttKind {
  if (f.type.startsWith('image/')) return 'image'
  if (f.type.startsWith('video/')) return 'video'
  const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
  if (f.type.startsWith('text/') || TEXT_EXT.has(ext)) return 'text'
  return 'file'
}
let seq = 0
function uid(prefix: string) {
  return `${prefix}${Date.now().toString(36)}${(++seq).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
}

function toAttachment(f: File, path: string): Attachment {
  const kind = kindOf(f)
  const a: Attachment = { id: uid('a'), name: path, kind, size: f.size, file: f }
  if (kind === 'image' || kind === 'video') a.url = URL.createObjectURL(f)
  return a
}
const toMeta = (a: Attachment): AttMeta => ({ id: a.id, name: a.name, kind: a.kind, size: a.size })

async function filesFromDataTransfer(dt: DataTransfer): Promise<{ file: File; path: string }[]> {
  const out: { file: File; path: string }[] = []
  const items = Array.from(dt.items).filter((i) => i.kind === 'file')
  async function walk(entry: FileSystemEntry | null, path: string): Promise<void> {
    if (!entry) return
    if (entry.isFile) {
      await new Promise<void>((resolve) => {
        ;(entry as FileSystemFileEntry).file((f) => {
          out.push({ file: f, path: path + f.name })
          resolve()
        }, () => resolve())
      })
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const entries = await new Promise<FileSystemEntry[]>((resolve) =>
        reader.readEntries(resolve, () => resolve([])),
      )
      for (const e of entries) await walk(e, path + entry.name + '/')
    }
  }
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.() ?? null
    if (entry) await walk(entry, '')
    else {
      const f = item.getAsFile()
      if (f) out.push({ file: f, path: f.name })
    }
  }
  return out
}

/* ================= conversation store (localStorage) ================= */

type Store = { conversations: Conversation[]; groups: Group[]; activeId: string | null }

function loadStore(): Store {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return { conversations: [], groups: [], activeId: null }
    const j = JSON.parse(raw) as Store
    return {
      conversations: Array.isArray(j.conversations) ? j.conversations : [],
      groups: Array.isArray(j.groups) ? j.groups : [],
      activeId: typeof j.activeId === 'string' ? j.activeId : null,
    }
  } catch {
    return { conversations: [], groups: [], activeId: null }
  }
}

/* ================= read-only tools over the attached files ================= */

// The live MCP registry plus proxy status decide which pc_* tools exist in a
// chat session. An empty registry means no PC tools are advertised at all.
function availablePcTools(mcp: McpStatus, registry: string[]): string[] {
  if (!mcp?.proxyUp) return []
  return PC_TOOL_DEFS.filter((t) => registry.includes(t.name)).map((t) => t.name)
}

function buildSystemMessage(settings: AppSettings, registry: Attachment[], mcp: McpStatus, pcAvailable: string[] = []): string {
  let s = settings.systemBrief
  if (registry.length > 0) {
    const enabled = TOOL_DEFS.filter((t) => settings.toolToggles[t.name])
    if (enabled.length > 0) {
      s += '\n\nTools available:\n' + enabled.map((t) => `- ${t.sig} — ${t.desc}`).join('\n')
    } else {
      s += '\n\n(All file tools are currently disabled in the MCP page settings — you cannot read the attached files in this chat.)'
    }
    const lines = registry
      .slice(0, INVENTORY_CAP)
      .map((a) => `- ${a.name} (${a.kind}, ${fmtSize(a.size)})`)
      .join('\n')
    const more =
      registry.length > INVENTORY_CAP
        ? `\n…and ${registry.length - INVENTORY_CAP} more files — use search or list_files to find them.`
        : ''
    s += '\n\nAttached files:\n' + lines + more
  }
  // PC tools (MCP3) — only advertised when the proxy is actually up, so the
  // model is never told about tools that would fail. These read REAL paths
  // on this PC, folders included; no attachment is needed.
  const pc = availablePcTools(mcp, pcAvailable)
  if (pc.length > 0) {
    const defs = PC_TOOL_DEFS.filter((t) => pc.includes(t.name))
    s +=
      '\n\nPC tools (read real files and folders on this PC — no attachment needed):\n' +
      defs.map((t) => `- ${t.sig} — ${t.desc}`).join('\n') +
      '\nResults are capped at 10,000 tokens per call. To read a folder, pc_list_dir it first, then pc_read_file the files inside.'
  }
  return s
}

// One PC tool call through the app server → mcpn-proxy → AlterEgo.
// The result text is already capped server-side (~10k tokens); the guard
// here keeps that promise even if the server changes.
async function callPcTool(pcName: string, args: Record<string, unknown>): Promise<string> {
  let upstream = PC_UPSTREAM[pcName]
  if (!upstream) return `Error: unknown PC tool "${pcName}". Available: ${PC_TOOL_DEFS.map((t) => t.name).join(', ')}.`
  const outArgs: Record<string, unknown> = { ...args }
  if (pcName === 'pc_read_file' && outArgs.start_line != null) {
    // A start_line means a ranged read; upstream read_file_range also needs
    // an end_line — give it a window and let the result cap do the rest.
    upstream = 'read_file_range'
    if (outArgs.end_line == null) outArgs.end_line = (Number(outArgs.start_line) || 1) + 400
  }
  try {
    const r = await fetch('/api/mcp/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: upstream, args: outArgs }),
    })
    const d = (await r.json().catch(() => null)) as {
      ok?: boolean
      result?: unknown
      truncated?: boolean
      error?: string
      detail?: string
    } | null
    if (!d) return `Error: the PC tool ${upstream} returned nothing through the MCP3 proxy. Tell the user the PC tools may be down.`
    if (d.ok === false || !r.ok) {
      return `Error: PC tool ${upstream} failed${d.error ?? d.detail ? `: ${d.error ?? d.detail}` : ''}. Tell the user exactly that.`
    }
    let text = typeof d.result === 'string' ? d.result : JSON.stringify(d.result ?? '')
    if (text.length > READ_MAX) text = text.slice(0, READ_MAX) + '\n[truncated by the app at 10,000 tokens]'
    if (d.truncated) text += '\n[result capped at 10,000 tokens by the app server — page with start_line or narrow the path to read more]'
    return text || '(empty result)'
  } catch {
    return 'Error: could not reach the MCP3 proxy through the app server (/api/mcp/call). Tell the user the PC tools are unavailable right now.'
  }
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  registry: Attachment[],
  toggles: Record<ToolName, boolean>,
  pcAvailable: string[] = [],
): Promise<string> {
  // PC tools (pc_* names, plus upstream names mapped to them) dispatch
  // through the MCP3 proxy; browser tools below are untouched. The live
  // registry/status decides availability, not the process state alone.
  const pcName = name.startsWith('pc_') ? name : PC_ALIAS[name]
  if (pcName) {
    if (!pcAvailable.includes(pcName)) {
      return `Error: PC tool "${pcName}" is unavailable — the MCP3 proxy is down or the tool is not in the reported registry. Tell the user it cannot be used right now.`
    }
    return callPcTool(pcName, args)
  }
  if ((name === 'list_files' || name === 'read_file' || name === 'search') && !toggles[name as ToolName]) {
    return `Error: the ${name} tool is disabled in this app's MCP settings. Tell the user it is turned off.`
  }
  if (name === 'list_files') {
    return registry.map((a) => `${a.name} (${a.kind}, ${fmtSize(a.size)})`).join('\n') || '(no files attached)'
  }
  if (name === 'read_file') {
    const path = String(args.path ?? '')
    const att = registry.find((a) => a.name === path) ?? registry.find((a) => a.name.endsWith(path))
    if (!att) return `Error: no attached file matches "${path}". Use list_files to see exact paths.`
    if (att.kind !== 'text') return `Error: ${att.name} is a ${att.kind} file — its contents are not readable as text.`
    const start = Math.max(0, Number(args.start ?? 0) || 0)
    // Slice size is specified in TOKENS (Carlos's spec: 10k tokens per slice).
    // "tokens" is preferred; a legacy "chars" arg is converted at ~4 chars/token.
    const reqTokens = Number(args.tokens ?? 0) || (Number(args.chars ?? 0) ? Number(args.chars) / CHARS_PER_TOKEN : SLICE_MAX_TOKENS)
    const tokens = Math.min(SLICE_MAX_TOKENS, Math.max(250, reqTokens))
    const chars = Math.min(READ_MAX, Math.round(tokens * CHARS_PER_TOKEN))
    const slice = att.file.slice(start, start + chars)
    const text = await slice.text()
    const total = att.size
    const estTokens = Math.ceil(text.length / CHARS_PER_TOKEN)
    return `--- ${att.name} [chars ${start}–${start + text.length} of ~${total} bytes, ~${estTokens} tokens] ---\n${text}${start + text.length < total ? '\n[more available — call read_file with a larger start]' : '\n[end of file]'}`
  }
  if (name === 'search') {
    const q = String(args.query ?? '')
    if (!q) return 'Error: search needs a query.'
    const hits: string[] = []
    for (const att of registry) {
      if (hits.length >= 25) break
      if (att.kind !== 'text' || att.size > 2_000_000) continue
      try {
        const text = await att.file.text()
        const ls = text.split('\n')
        for (let i = 0; i < ls.length && hits.length < 25; i++) {
          if (ls[i].toLowerCase().includes(q.toLowerCase())) {
            hits.push(`${att.name}:${i + 1}: ${ls[i].trim().slice(0, 200)}`)
          }
        }
      } catch {
        /* unreadable — skip */
      }
    }
    return hits.length ? hits.join('\n') : `No matches for "${q}".`
  }
  return `Error: unknown tool "${name}". Available: list_files, read_file, search.`
}

function parseArgsLoose(jsonText: string): Record<string, unknown> {
  try {
    return JSON.parse(jsonText) as Record<string, unknown>
  } catch {
    // Models often emit Windows paths with single backslashes — invalid JSON.
    // Escape any backslash that is not part of a valid JSON escape and retry.
    try {
      return JSON.parse(jsonText.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')) as Record<string, unknown>
    } catch {
      return {}
    }
  }
}

// Native (<tool_call>) calls carry upstream MCP names — map them to the
// model-facing names: upstream file tools route to the PC dispatch (pc_*),
// while the browser tools keep their names. Prefixed pc_* names pass through.
function mapNativeName(name: string): string {
  if (name.startsWith('pc_')) return name
  if (name === 'read_file') return 'pc_read_file'
  return PC_ALIAS[name] ?? name
}

function parseToolCall(text: string): { name: string; args: Record<string, unknown> } | null {
  // Format 1 — the app's strict line: TOOL: name {json}
  const m = text.match(/TOOL:\s*(\w+)\s*(\{[\s\S]*\})\s*$/)
  if (m) {
    return { name: m[1], args: parseArgsLoose(m[2]) }
  }
  // Format 2 — llama.cpp native (--jinja) tool calling, seen live 2026-11-21 16:59 CST:
  // <tool_call><function=read_file>{"path": "..."}</parameter></function></tool_call>
  // The engine is launched with --jinja, so the model prefers this format; the app
  // must understand it or the turn dies with the raw XML as the "answer".
  const f = text.match(/<tool_call>\s*<function=(\w+)>\s*(\{[\s\S]*?\})\s*(?:<\/parameter>|<\/function>|<\/tool_call>)/)
  if (f) {
    return { name: mapNativeName(f[1]), args: parseArgsLoose(f[2]) }
  }
  // Format 3 — native JSON style: <tool_call>{"name": "read_file", "arguments": {...}}</tool_call>
  const j = text.match(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/)
  if (j) {
    try {
      const o = JSON.parse(j[1]) as { name?: string; arguments?: Record<string, unknown> }
      if (o.name) return { name: mapNativeName(o.name), args: o.arguments ?? {} }
    } catch {
      /* not this format */
    }
  }
  return null
}

/* ================= minimal markdown (no dependencies) =================
   Builds React nodes only — never innerHTML — so model text cannot inject
   markup. Handles fenced code, headings, lists, quotes, rules, and inline
   code/bold/italic/links. Used for assistant messages and the composer
   preview. */

function renderInline(text: string, kp: string): ReactNode[] {
  const parts: ReactNode[] = []
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\((https?:[^)\s]+)\))/g
  let last = 0
  let m: RegExpExecArray | null
  let k = 0
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    if (m[1]) parts.push(<code key={`${kp}c${k++}`} className={styles.inlineCode}>{m[1].slice(1, -1)}</code>)
    else if (m[2]) parts.push(<strong key={`${kp}b${k++}`}>{m[2].slice(2, -2)}</strong>)
    else if (m[3]) parts.push(<em key={`${kp}i${k++}`}>{m[3].slice(1, -1)}</em>)
    else if (m[5]) {
      const label = m[5].slice(1, m[5].indexOf(']'))
      parts.push(
        <a key={`${kp}a${k++}`} href={m[6]} target="_blank" rel="noreferrer">
          {label}
        </a>,
      )
    }
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function renderMarkdown(text: string): ReactNode {
  const lines = text.split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0
  const isBlockStart = (l: string) =>
    /^```/.test(l) || /^(#{1,3})\s/.test(l) || /^\s*[-*]\s+/.test(l) || /^\s*\d+[.)]\s+/.test(l) || /^>\s?/.test(l)
  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line)) {
      const buf: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      i++ // closing fence or EOF
      blocks.push(
        <pre key={key++} className={styles.codeBlock}>
          {buf.join('\n')}
        </pre>,
      )
      continue
    }
    if (/^\s*$/.test(line)) {
      i++
      continue
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/)
    if (h) {
      const Tag = (['h3', 'h4', 'h5'] as const)[h[1].length - 1]
      blocks.push(
        <Tag key={key++} className={styles.mdH}>
          {renderInline(h[2], `h${key}`)}
        </Tag>,
      )
      i++
      continue
    }
    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      blocks.push(<hr key={key++} className={styles.mdHr} />)
      i++
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
        i++
      }
      blocks.push(
        <ul key={key++} className={styles.mdList}>
          {items.map((it, j) => (
            <li key={j}>{renderInline(it, `li${key}-${j}`)}</li>
          ))}
        </ul>,
      )
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''))
        i++
      }
      blocks.push(
        <ol key={key++} className={styles.mdList}>
          {items.map((it, j) => (
            <li key={j}>{renderInline(it, `ol${key}-${j}`)}</li>
          ))}
        </ol>,
      )
      continue
    }
    if (/^>\s?/.test(line)) {
      const buf: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote key={key++} className={styles.mdQuote}>
          {renderInline(buf.join('\n'), `q${key}`)}
        </blockquote>,
      )
      continue
    }
    const buf = [line]
    i++
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !isBlockStart(lines[i])) {
      buf.push(lines[i])
      i++
    }
    blocks.push(
      <p key={key++} className={styles.mdP}>
        {renderInline(buf.join('\n'), `p${key}`)}
      </p>,
    )
  }
  return <div className={styles.md}>{blocks}</div>
}

/* ================= icons ================= */

function Diamond() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2 L22 12 L12 22 L2 12 Z" stroke="currentColor" strokeWidth="2" />
      <path d="M12 7 L17 12 L12 17 L7 12 Z" fill="currentColor" opacity="0.55" />
    </svg>
  )
}
function ClipIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M21 12.5l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8L13 4.9a3.7 3.7 0 0 1 5.2 5.2l-8.2 8.2a1.85 1.85 0 0 1-2.6-2.6l7.4-7.4"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  )
}
function FolderIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"
        stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"
      />
    </svg>
  )
}
function PlusIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}
function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
      <path d="M20 20l-3.8-3.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}
function PanelIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.8" />
      <path d="M9.5 4v16" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  )
}
function DotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  )
}

/* ================= props helpers ================= */

function propsGet(props: EngineProps, path: string[]): unknown {
  let cur: unknown = props
  for (const p of path) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p]
    } else return undefined
  }
  return cur
}
function propsCtx(props: EngineProps): number | null {
  const v = propsGet(props, ['n_ctx']) ?? propsGet(props, ['default_generation_settings', 'n_ctx'])
  return typeof v === 'number' ? v : null
}
function propsBuild(props: EngineProps): string | null {
  const v = propsGet(props, ['build_info'])
  return typeof v === 'string' && v ? v : null
}
function propsModelPath(props: EngineProps): string | null {
  const v = propsGet(props, ['model_path'])
  return typeof v === 'string' && v ? v : null
}
function propsKv(props: EngineProps): string | null {
  // llama.cpp does not consistently report KV types via /props; look anywhere
  // plausible before falling back to the app setting (labeled as such in UI).
  const candidates: unknown[] = [
    propsGet(props, ['cache_type_k']),
    propsGet(props, ['cache_type_v']),
    propsGet(props, ['default_generation_settings', 'cache_type_k']),
    propsGet(props, ['default_generation_settings', 'cache_type_v']),
  ]
  const found = candidates.find((c) => typeof c === 'string' && c)
  return typeof found === 'string' ? found : null
}

/* ================= the app ================= */

export default function App() {
  const [store0] = useState<Store>(loadStore)
  const [conversations, setConversations] = useState<Conversation[]>(store0.conversations)
  const [groups, setGroups] = useState<Group[]>(store0.groups)
  const [activeId, setActiveId] = useState<string | null>(
    store0.activeId && store0.conversations.some((c) => c.id === store0.activeId)
      ? store0.activeId
      : (store0.conversations[0]?.id ?? null),
  )
  const [view, setView] = useState<View>('chat')
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth > 760,
  )
  const [models, setModels] = useState<ModelInfo[]>([])
  const [engineUp, setEngineUp] = useState<boolean | null>(null)
  const [engineBase, setEngineBase] = useState('http://127.0.0.1:8080')
  const [props, setProps] = useState<EngineProps>(null)
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS)
  const [providers, setProviders] = useState<any[]>([])
  const [mcpStatus, setMcpStatus] = useState<McpStatus>(null)
  const [pcToolNames, setPcToolNames] = useState<string[]>([])
  const [registry, setRegistry] = useState<Attachment[]>([])
  const [input, setInput] = useState('')
  const [previewOn, setPreviewOn] = useState(false)
  const [pending, setPending] = useState<Attachment[]>([])
  const [busy, setBusy] = useState(false)
  const [tps, setTps] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [modelSwitchOpen, setModelSwitchOpen] = useState(false)
  const [modelChoices, setModelChoices] = useState<ModelChoice[]>([])
  const [switchBusy, setSwitchBusy] = useState(false)
  const [switchNote, setSwitchNote] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [highlight, setHighlight] = useState<{ convId: string; msgIndex: number } | null>(null)
  const [renameId, setRenameId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [renameGroupId, setRenameGroupId] = useState<string | null>(null)
  const [renameGroupText, setRenameGroupText] = useState('')
  const [menu, setMenu] = useState<{ convId: string; x: number; y: number; stage: 'main' | 'group' } | null>(null)
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pinRef = useRef(true)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const folderRef = useRef<HTMLInputElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const regMapRef = useRef(new Map<string, Attachment[]>())
  const activeIdRef = useRef<string | null>(activeId)
  activeIdRef.current = activeId

  const activeConv = conversations.find((c) => c.id === activeId) ?? null
  const messages: Msg[] = activeConv?.messages ?? []

  /* ---------- persistence ---------- */
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const store: Store = { conversations, groups, activeId }
        localStorage.setItem(STORE_KEY, JSON.stringify(store))
      } catch {
        /* storage full/blocked — the app keeps working in-memory */
      }
    }, 350)
    return () => clearTimeout(t)
  }, [conversations, groups, activeId])

  /* ---------- server data ---------- */
  async function loadModels() {
    try {
      const r = await fetch('/api/models')
      const d = await r.json()
      setModels(d.models ?? [])
      setEngineUp(!!d.up)
      if (typeof d.base === 'string') setEngineBase(d.base)
    } catch {
      setEngineUp(false)
    }
  }
  async function loadProps() {
    try {
      const r = await fetch('/api/engine/props')
      const d = await r.json()
      setProps(d.up ? (d.props as EngineProps) : null)
    } catch {
      setProps(null)
    }
  }
  async function refreshModelChoices() {
    try {
      const r = await fetch('/api/panel/api/models')
      const d = await r.json()
      const local = Array.isArray(d.local) ? d.local : []
      const choices: ModelChoice[] = local
        .filter((m: any) => String(m.path || '').toLowerCase().endsWith('.gguf'))
        .filter((m: any) => !/(mmproj|vocab|tokenizer)/i.test(String(m.name || '')))
        .map((m: any) => ({
          name: String(m.name || m.path),
          path: String(m.path),
          size: m.size ? String(m.size) : undefined,
          architecture: String(m.metadata?.architecture || ''),
        }))
      const current = settings.engineModel
      if (current && !choices.some((m) => m.path === current)) {
        choices.unshift({ name: current.split(/[\\/]/).pop() || current, path: current, size: 'configured' })
      }
      setModelChoices(choices)
    } catch {
      setModelChoices([])
    }
  }

  async function switchModel(model: ModelChoice) {
    if (switchBusy || model.path === settings.engineModel) return
    setSwitchBusy(true)
    setSwitchNote('Saving model setting…')
    try {
      const runtime = model.architecture === 'loop9b' || /loop|sensenova/i.test(model.path) ? 'wsl' : 'windows'
      const provider = runtime === 'wsl' ? 'loop9b' : 'llamacpp'
      const save = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engineModel: model.path, engineRuntime: runtime, engineProvider: provider }),
      })
      if (!save.ok) throw new Error('could not save engineModel')
      setSettings((prev) => ({ ...prev, engineModel: model.path, engineRuntime: runtime, engineProvider: provider }))
      setSwitchNote('Restarting llama.cpp and loading weights into RAM…')
      const r = await fetch('/api/engine/restart', { method: 'POST' })
      const d = await r.json()
      if (!d.ok) throw new Error(d.error || 'engine restart failed')
      await loadModels()
      await loadProps()
      setSwitchNote(`Loaded ${model.name}`)
      window.setTimeout(() => {
        setModelSwitchOpen(false)
        setSwitchNote(null)
        setSwitchBusy(false)
      }, 700)
    } catch (e: any) {
      setSwitchNote('Switch failed: ' + String(e?.message ?? e))
      setSwitchBusy(false)
    }
  }

  async function loadProviders() {
    try {
      const r = await fetch('/api/providers')
      const d = await r.json()
      setProviders(Array.isArray(d.providers) ? d.providers : [])
    } catch {
      setProviders([])
    }
  }

  async function loadSettings() {
    try {
      const r = await fetch('/api/settings')
      if (r.ok) setSettings((await r.json()) as AppSettings)
    } catch {
      /* keep fallback settings */
    }
  }
  async function loadMcpStatus(): Promise<McpStatus> {
    try {
      const r = await fetch('/api/mcp/status')
      const d = await r.json()
      const st: McpStatus = {
        enabled: !!d.enabled,
        proxyUp: !!d.proxyUp,
        tools: typeof d.tools === 'number' ? d.tools : null,
        detail: typeof d.detail === 'string' ? d.detail : undefined,
        proxyUrl: typeof d.proxyUrl === 'string' ? d.proxyUrl : undefined,
        listener: typeof d.listener === 'boolean' ? d.listener : undefined,
        port: typeof d.port === 'number' ? d.port : undefined,
        toolNames: Array.isArray(d.toolNames) ? d.toolNames.map(String) : [],
        commandConfigured: typeof d.commandConfigured === 'boolean' ? d.commandConfigured : undefined,
      }
      setPcToolNames(st.toolNames ?? [])
      setMcpStatus(st)
      return st
    } catch {
      const st: McpStatus = { enabled: false, proxyUp: false, tools: null, toolNames: [] }
      setPcToolNames([])
      setMcpStatus(st)
      return st
    }
  }
  useEffect(() => {
    loadModels()
    loadProps()
    loadProviders()
    loadSettings()
    loadMcpStatus()
    const t = setInterval(() => {
      loadModels()
      loadProps()
    }, 15000)
    return () => clearInterval(t)
  }, [])

  async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const next = { ...settings, ...patch, toolToggles: { ...settings.toolToggles, ...(patch.toolToggles ?? {}) } }
    setSettings(next)
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      })
      if (r.ok) {
        const saved = (await r.json()) as AppSettings
        setSettings(saved)
        return saved
      }
    } catch {
      /* settings stay applied locally; the server write failed */
    }
    return next
  }

  /* ---------- scrolling / composer sizing ---------- */
  useEffect(() => {
    const el = scrollRef.current
    if (el && pinRef.current && !highlight) {
      el.scrollTop = el.scrollHeight
      setAtBottom(true)
    }
  }, [messages, pending, highlight])

  function jumpToLatest() {
    const el = scrollRef.current
    if (!el) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? 'auto' : 'smooth' })
    pinRef.current = true
    setAtBottom(true)
  }

  useEffect(() => {
    const el = inputRef.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(el.scrollHeight, 160) + 'px'
    }
  }, [input, previewOn])

  useEffect(() => {
    if (!highlight) return
    const t = setTimeout(() => {
      const el = scrollRef.current?.querySelector(`[data-msg-index="${highlight.msgIndex}"]`)
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 60)
    const clear = setTimeout(() => setHighlight(null), 2600)
    return () => {
      clearTimeout(t)
      clearTimeout(clear)
    }
  }, [highlight])

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') setMenu(null)
    })
    return () => window.removeEventListener('click', close)
  }, [menu])

  /* ---------- conversation management ---------- */
  function updateMessages(convId: string, fn: (msgs: Msg[]) => Msg[]) {
    setConversations((prev) =>
      prev.map((c) => (c.id === convId ? { ...c, messages: fn(c.messages), updatedAt: Date.now() } : c)),
    )
  }

  function stashRegistry(id: string | null, reg: Attachment[]) {
    if (id) regMapRef.current.set(id, reg)
  }

  function openConversation(id: string) {
    stashRegistry(activeIdRef.current, registry)
    loadMcpStatus() // PC tools may have come up since the last chat opened
    setActiveId(id)
    setRegistry(regMapRef.current.get(id) ?? [])
    setPending([])
    setView('chat')
    pinRef.current = true
    if (typeof window !== 'undefined' && window.innerWidth <= 760) setSidebarOpen(false)
  }

  function newChat() {
    const empty = conversations.find((c) => c.messages.length === 0)
    if (empty) {
      openConversation(empty.id)
      return
    }
    const conv: Conversation = {
      id: uid('c'),
      title: 'New chat',
      groupId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    }
    stashRegistry(activeIdRef.current, registry)
    loadMcpStatus()
    setConversations((prev) => [conv, ...prev])
    setActiveId(conv.id)
    setRegistry([])
    setPending([])
    setView('chat')
    pinRef.current = true
  }

  function deleteConversation(id: string) {
    regMapRef.current.delete(id)
    setConversations((prev) => {
      const next = prev.filter((c) => c.id !== id)
      if (activeIdRef.current === id) {
        const fallback = next[0]?.id ?? null
        setActiveId(fallback)
        setRegistry(fallback ? (regMapRef.current.get(fallback) ?? []) : [])
      }
      return next
    })
    setMenu(null)
  }

  function renameConversation(id: string, title: string) {
    const t = title.trim()
    if (t) setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, title: t } : c)))
    setRenameId(null)
  }

  function moveConversation(id: string, groupId: string | null) {
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, groupId } : c)))
    setMenu(null)
  }

  function createGroup() {
    const g: Group = { id: uid('g'), name: 'New group' }
    setGroups((prev) => [...prev, g])
    setRenameGroupId(g.id)
    setRenameGroupText(g.name)
  }

  function renameGroup(id: string, name: string) {
    const t = name.trim()
    if (t) setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, name: t } : g)))
    setRenameGroupId(null)
  }

  function deleteGroup(id: string) {
    setGroups((prev) => prev.filter((g) => g.id !== id))
    setConversations((prev) => prev.map((c) => (c.groupId === id ? { ...c, groupId: null } : c)))
    setConfirmDeleteGroup(null)
  }

  /* ---------- attachments ---------- */
  function addFiles(list: { file: File; path: string }[]) {
    const made = list.map(({ file, path }) => toAttachment(file, path))
    setPending((prev) => [...prev, ...made])
  }

  /* ---------- chat engine (v3 contract, error-label fixed) ---------- */
  async function streamRound(
    convId: string,
    history: { role: string; content: string }[],
    ctl: AbortController,
  ): Promise<{ content: string; reasoning: string }> {
    const r = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: models[0]?.id, messages: history, stream: true }),
      signal: ctl.signal,
    })
    if (!r.ok || !r.body) throw new Error('chat request failed')
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let content = ''
    let reasoning = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const s = line.trim()
        if (!s.startsWith('data:')) continue
        const p = s.slice(5).trim()
        if (p === '[DONE]') continue
        try {
          const j = JSON.parse(p)
          const delta: string = j.choices?.[0]?.delta?.content ?? ''
          const rDelta: string = j.choices?.[0]?.delta?.reasoning_content ?? j.choices?.[0]?.delta?.reasoning ?? ''
          if (j.timings?.predicted_per_second) setTps(j.timings.predicted_per_second)
          if (delta || rDelta) {
            content += delta
            reasoning += rDelta
            const snapshot = content
            const snapReasoning = reasoning
            updateMessages(convId, (msgs) => {
              const copy = [...msgs]
              const last = { ...copy[copy.length - 1] }
              last.content = snapshot
              last.reasoning = snapReasoning || undefined
              copy[copy.length - 1] = last
              return copy
            })
          }
        } catch {
          /* partial JSON — wait for more */
        }
      }
    }
    return { content, reasoning }
  }

  async function send() {
    const text = input.trim()
    if ((!text && pending.length === 0) || busy) return
    // Ensure there is an active conversation.
    let convId = activeIdRef.current
    if (!convId || !conversations.some((c) => c.id === convId)) {
      const conv: Conversation = {
        id: uid('c'),
        title: 'New chat',
        groupId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      }
      convId = conv.id
      setConversations((prev) => [conv, ...prev])
      setActiveId(convId)
    }
    const targetId: string = convId
    const sentAtts = pending
    const newRegistry = [...registry, ...sentAtts]
    setRegistry(newRegistry)
    regMapRef.current.set(targetId, newRegistry)
    const userMsg: Msg = {
      role: 'user',
      kind: 'chat',
      content: text,
      attachments: sentAtts.map(toMeta),
      time: nowTime(),
    }
    const baseThread: Msg[] = [...(conversations.find((c) => c.id === targetId)?.messages ?? []), userMsg]
    updateMessages(targetId, () => baseThread)
    setConversations((prev) =>
      prev.map((c) =>
        c.id === targetId && c.title === 'New chat' && text
          ? { ...c, title: text.slice(0, 42) + (text.length > 42 ? '…' : '') }
          : c,
      ),
    )
    setInput('')
    setPreviewOn(false)
    setPending([])
    setBusy(true)
    setTps(null)
    pinRef.current = true
    const ctl = new AbortController()
    abortRef.current = ctl

    // Fresh MCP3 status for this turn: it decides the PC-tools brief
    // section, the path pre-fetch, and the nudge round below.
    const mcp = await loadMcpStatus()
    // Registry/status drives availability for every active conversation.
    const pc = availablePcTools(mcp, mcp?.toolNames ?? pcToolNames)

    // Build the model-facing history.
    const history: { role: string; content: string }[] = [
      { role: 'system', content: buildSystemMessage(settings, newRegistry, mcp, pc) },
    ]
    for (const m of baseThread) {
      if (m.error) continue
      if (m.kind === 'tool') {
        history.push({ role: 'user', content: `[tool result: ${m.toolName}]\n${m.content}` })
      } else if (m.kind === 'toolcall') {
        history.push({ role: 'assistant', content: m.content })
      } else if (m.role === 'user') {
        let c = m.content
        for (const meta of m.attachments ?? []) {
          const live = newRegistry.find((a) => a.id === meta.id)
          if (!live) continue // restored from a previous session — file handle is gone
          if (live.kind === 'text' && live.size <= AUTO_INJECT_MAX) {
            try {
              c += `\n\n--- attached file: ${live.name} ---\n${await live.file.text()}\n--- end of ${live.name} ---`
            } catch { /* ignore */ }
          } else if (live.kind === 'image' || live.kind === 'video') {
            c += `\n\n[attached ${live.kind}: ${live.name} (${fmtSize(live.size)}). You are text-only and cannot view it.]`
          }
        }
        if (c) history.push({ role: 'user', content: c })
      } else if (m.content) {
        history.push({ role: 'assistant', content: m.content })
      }
    }

    // Path pre-fetch (model support): if the user's message names an
    // absolute Windows path and the PC tools are up, fetch it BEFORE the
    // model's first reply and inject the result as a tool round — the
    // model starts oriented without having to call anything itself.
    if (pc.length > 0 && text) {
      const pm = text.match(/[A-Za-z]:\\[^\s"]+/)
      if (pm) {
        const p = pm[0].replace(/[.,;]+$/, '')
        const preName = /\.[A-Za-z0-9]{1,10}$/.test(p) ? 'pc_file_info' : 'pc_list_dir'
        const preArgs: Record<string, unknown> = { path: p }
        const preResult = await runTool(preName, preArgs, newRegistry, settings.toolToggles, pc)
        const preShown =
          preResult.length > 900
            ? preResult.slice(0, 900) + '\n… [shown truncated — the model received it in full]'
            : preResult
        updateMessages(targetId, (msgs) => [
          ...msgs,
          {
            role: 'assistant',
            kind: 'toolcall',
            toolName: preName,
            content: `Fetched by the app from the path in your message, before the model's first reply:\nTOOL: ${preName} ${JSON.stringify(preArgs)}`,
            time: nowTime(),
          },
          { role: 'assistant', kind: 'tool', toolName: preName, content: preShown, time: nowTime() },
        ])
        history.push({ role: 'assistant', content: `TOOL: ${preName} ${JSON.stringify(preArgs)}` })
        history.push({
          role: 'user',
          content: `[tool result: ${preName} — fetched by the app from the path in the user's message]\n${preResult}`,
        })
      }
    }

    const maxRounds = settings.maxToolRounds
    let nudged = false
    try {
      for (let round = 0; round <= maxRounds; round++) {
        updateMessages(targetId, (msgs) => [
          ...msgs,
          { role: 'assistant', kind: 'chat', content: '', time: nowTime() },
        ])
        const { content } = await streamRound(targetId, history, ctl)
        // Parse tool calls even with nothing attached: runTool then returns a
        // plain "no files attached" error the model can relay, instead of the
        // turn ending with raw tool-call markup as the visible answer.
        const call = parseToolCall(content)
        if (!call) {
          // Nudge round (model support, once per user message): if the model
          // claims it cannot access files while the PC tools are up, remind
          // it once and give it another round instead of letting the claim
          // stand as the final answer.
          if (!nudged && pc.length > 0 && content && CANT_ACCESS_RE.test(content)) {
            nudged = true
            history.push({ role: 'assistant', content })
            history.push({
              role: 'user',
              content:
                '[app reminder] You DO have tools that read real paths on this PC: pc_list_dir, pc_read_file, pc_search_files, pc_file_info — folders included (pc_list_dir first, then read the files inside). Any app-fetched tool result above is already in your context. Use the tools or the fetched data and answer the user; do not say you cannot access files.',
            })
            continue
          }
          if (!content) {
            updateMessages(targetId, (msgs) => {
              const copy = [...msgs]
              const last = copy[copy.length - 1]
              if (last && last.role === 'assistant' && !last.content) {
                copy[copy.length - 1] = {
                  ...last,
                  content: 'The model finished without a visible answer. Try asking again.',
                }
              }
              return copy
            })
          }
          break
        }
        // Mark the assistant message as a tool call, run the tool read-only, feed it back.
        updateMessages(targetId, (msgs) => {
          const copy = [...msgs]
          const last = copy[copy.length - 1]
          if (last) copy[copy.length - 1] = { ...last, kind: 'toolcall', toolName: call.name, content }
          return copy
        })
        history.push({ role: 'assistant', content })
        const result = await runTool(call.name, call.args, newRegistry, settings.toolToggles, pc)
        const shown = result.length > 900 ? result.slice(0, 900) + '\n… [shown truncated — the model received it in full]' : result
        updateMessages(targetId, (msgs) => [
          ...msgs,
          { role: 'assistant', kind: 'tool', toolName: call.name, content: shown, time: nowTime() },
        ])
        history.push({ role: 'user', content: `[tool result: ${call.name}]\n${result}` })
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        updateMessages(targetId, (msgs) => {
          const copy = [...msgs]
          const last = copy[copy.length - 1]
          if (last && last.role === 'assistant' && last.kind === 'chat') {
            // v4 FIX: a message is an error only when NO content arrived.
            // If tokens made it to the screen before the failure, keep them
            // as a normal (partial) answer instead of mislabeling it.
            copy[copy.length - 1] = last.content
              ? { ...last, error: false }
              : {
                  ...last,
                  error: true,
                  content: 'The local engine did not answer. Check that llama.cpp is running, then try again.',
                }
          }
          return copy
        })
      }
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  const modelName = models[0]?.id?.split(/[\\/]/).pop() ?? 'no model loaded'
  const shortModel = modelName.replace(/\.gguf$/i, '')

  /* ---------- search ---------- */
  type SearchHit = { conv: Conversation; msgIndex: number; snippet: string; inTitle: boolean }
  const searchHits: SearchHit[] = (() => {
    const q = searchQuery.trim().toLowerCase()
    if (!searchOpen || q.length < 2) return []
    const hits: SearchHit[] = []
    for (const conv of conversations) {
      if (conv.title.toLowerCase().includes(q)) {
        hits.push({ conv, msgIndex: -1, snippet: conv.title, inTitle: true })
      }
      conv.messages.forEach((m, idx) => {
        const pos = m.content.toLowerCase().indexOf(q)
        if (pos >= 0 && hits.length < 60) {
          const start = Math.max(0, pos - 36)
          hits.push({
            conv,
            msgIndex: idx,
            snippet: (start > 0 ? '…' : '') + m.content.slice(start, pos + q.length + 48).replace(/\s+/g, ' ') + '…',
            inTitle: false,
          })
        }
      })
    }
    return hits.slice(0, 60)
  })()

  function jumpToHit(hit: SearchHit) {
    openConversation(hit.conv.id)
    if (hit.msgIndex >= 0) {
      pinRef.current = false
      setHighlight({ convId: hit.conv.id, msgIndex: hit.msgIndex })
    }
  }

  /* ---------- sidebar rendering ---------- */
  const sortedConvs = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)

  function renderConvRow(conv: Conversation) {
    const isActive = conv.id === activeId && view === 'chat'
    return (
      <div
        key={conv.id}
        className={`${styles.convRow} ${isActive ? styles.convRowActive : ''}`}
        onClick={() => openConversation(conv.id)}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu({ convId: conv.id, x: e.clientX, y: e.clientY, stage: 'main' })
        }}
      >
        {renameId === conv.id ? (
          <input
            className={styles.renameInput}
            value={renameText}
            autoFocus
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setRenameText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') renameConversation(conv.id, renameText)
              if (e.key === 'Escape') setRenameId(null)
            }}
            onBlur={() => renameConversation(conv.id, renameText)}
            aria-label="Rename conversation"
          />
        ) : (
          <span className={styles.convTitle}>{conv.title}</span>
        )}
        <button
          className={styles.rowMenuBtn}
          aria-label={`Actions for ${conv.title}`}
          onClick={(e) => {
            e.stopPropagation()
            const r = e.currentTarget.getBoundingClientRect()
            setMenu({ convId: conv.id, x: r.left, y: r.bottom + 4, stage: 'main' })
          }}
        >
          <DotsIcon />
        </button>
      </div>
    )
  }

  function renderSidebarList() {
    if (searchOpen && searchQuery.trim().length >= 2) {
      if (searchHits.length === 0) {
        return <div className={styles.sideEmpty}>No matches in your conversations.</div>
      }
      return searchHits.map((hit, i) => (
        <button key={i} className={styles.searchHit} onClick={() => jumpToHit(hit)}>
          <span className={styles.searchHitTitle}>{hit.conv.title}</span>
          <span className={styles.searchHitSnippet}>{hit.snippet}</span>
        </button>
      ))
    }
    if (conversations.length === 0) {
      return <div className={styles.sideEmpty}>No conversations yet. Start a new chat — it will live here.</div>
    }
    const inGroup = (gid: string) => sortedConvs.filter((c) => c.groupId === gid)
    const ungrouped = sortedConvs.filter((c) => !c.groupId || !groups.some((g) => g.id === c.groupId))
    return (
      <>
        {groups.map((g) => (
          <div key={g.id} className={styles.groupBlock}>
            <div className={styles.groupHead}>
              {renameGroupId === g.id ? (
                <input
                  className={styles.renameInput}
                  value={renameGroupText}
                  autoFocus
                  onChange={(e) => setRenameGroupText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') renameGroup(g.id, renameGroupText)
                    if (e.key === 'Escape') setRenameGroupId(null)
                  }}
                  onBlur={() => renameGroup(g.id, renameGroupText)}
                  aria-label="Rename group"
                />
              ) : (
                <span className={styles.groupName}>{g.name}</span>
              )}
              <span className={styles.groupCount}>{inGroup(g.id).length}</span>
              <button
                className={styles.groupBtn}
                aria-label={`Rename group ${g.name}`}
                onClick={() => {
                  setRenameGroupId(g.id)
                  setRenameGroupText(g.name)
                }}
              >
                              Rename
                            </button>
              {confirmDeleteGroup === g.id ? (
                <span className={styles.groupConfirm}>
                  <button className={styles.groupBtnDanger} onClick={() => deleteGroup(g.id)}>
                    Delete
                  </button>
                  <button className={styles.groupBtn} onClick={() => setConfirmDeleteGroup(null)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button
                  className={styles.groupBtn}
                  aria-label={`Delete group ${g.name}`}
                  onClick={() => setConfirmDeleteGroup(g.id)}
                >
                  ×
                </button>
              )}
            </div>
            {inGroup(g.id).map(renderConvRow)}
            {inGroup(g.id).length === 0 && <div className={styles.sideEmptySmall}>No chats in this group yet.</div>}
          </div>
        ))}
        {groups.length > 0 && ungrouped.length > 0 && <div className={styles.groupHeadPlain}>Recent</div>}
        {ungrouped.map(renderConvRow)}
      </>
    )
  }

  return (
    <>
      <div className="backdrop" />
      <div className="noise" />
      <div className={styles.shell}>
        {/* ---------- sidebar (plane 1) ---------- */}
        {sidebarOpen && (
          <aside className={`${styles.sidebar} glass-fallback`}>
            <div className={styles.sideBrand}>
              <div className={styles.brandTile}>
                <Diamond />
              </div>
              <div className={styles.sideBrandText}>
                <div className={styles.title}>LOCAL MODELS</div>
                <div className={styles.sideBrandSub}>on this PC only</div>
              </div>
            </div>
            <button className={styles.navBtn} onClick={newChat}>
              <PlusIcon /> New chat
            </button>
            <button
              className={`${styles.navBtn} ${searchOpen ? styles.navBtnActive : ''}`}
              onClick={() => {
                setSearchOpen((v) => !v)
                if (searchOpen) setSearchQuery('')
              }}
              aria-expanded={searchOpen}
            >
              <SearchIcon /> Search
            </button>
            {searchOpen && (
              <input
                ref={searchRef}
                className={styles.searchInput}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search titles and messages…"
                aria-label="Search conversations"
              />
            )}
            <div className={styles.convList}>{renderSidebarList()}</div>
            <button className={styles.newGroupBtn} onClick={createGroup}>
              <PlusIcon /> New group
            </button>
            <div className={styles.sideFoot}>
              <button
                className={`${styles.footBtn} ${view === 'tools' ? styles.footBtnActive : ''}`}
                onClick={() => setView('tools')}
                aria-pressed={view === 'tools'}
              >
                Tools
              </button>
              <button
                className={`${styles.footBtn} ${view === 'models' ? styles.footBtnActive : ''}`}
                onClick={() => setView('models')}
                aria-pressed={view === 'models'}
              >
                Models
              </button>
              <button
                className={`${styles.footBtn} ${view === 'mcp' ? styles.footBtnActive : ''}`}
                onClick={() => setView('mcp')}
              >
                MCP
              </button>
              <button
                className={`${styles.footBtn} ${view === 'settings' ? styles.footBtnActive : ''}`}
                onClick={() => setView('settings')}
              >
                Settings
              </button>
            </div>
          </aside>
        )}

        {/* ---------- main column ---------- */}
        <div className={styles.mainCol}>
          <header className={`${styles.header} glass-fallback`}>
            <button
              className={styles.btn}
              onClick={() => setSidebarOpen((v) => !v)}
              aria-label={sidebarOpen ? 'Collapse sidebar' : 'Open sidebar'}
              title={sidebarOpen ? 'Collapse sidebar' : 'Open sidebar'}
            >
              <PanelIcon />
            </button>
            <div className={styles.titleBlock}>
              <div className={styles.title}>
                {view === 'chat' ? 'LOCAL MODELS' : view === 'tools' ? 'TOOLS' : view === 'models' ? 'MODEL & ENGINE' : view === 'mcp' ? 'MCP' : 'SETTINGS'}
              </div>
              <button
                type="button"
                className={styles.modelSwitchBtn}
                onClick={() => { setModelSwitchOpen(true); setSwitchNote(null); void refreshModelChoices() }}
                title="Switch the loaded GGUF model"
                aria-haspopup="dialog"
              >
                <span>{models[0]?.id ?? '—'}</span>
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
            {registry.length > 0 && (
              <div className={styles.chip}>
                {registry.length} file{registry.length === 1 ? '' : 's'} attached
              </div>
            )}
            {tps !== null && <div className={styles.chip}>{tps.toFixed(1)} tok/s</div>}
            {busy && <div className={styles.streamBar} role="progressbar" aria-label="Streaming response"><span /></div>}
            <div className={styles.status} role="status">
              <span className={`${styles.dot} ${engineUp === null ? '' : engineUp ? styles.dotUp : styles.dotDown}`} />
              {engineUp === null ? 'checking…' : engineUp ? 'llama.cpp live' : 'engine down'}
            </div>
            <button
              className={styles.btn}
              onClick={() => { setModelSwitchOpen(true); setSwitchNote(null); void refreshModelChoices() }}
              title="Switch the loaded GGUF model"
              aria-haspopup="dialog"
            >
              Switch
            </button>
            <button className={styles.btn} onClick={newChat}>
              New chat
            </button>
          </header>

          {view === 'chat' && (
            <section
              className={`${styles.threadPanel} glass-fallback`}
              onDragOver={(e) => {
                e.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={async (e) => {
                e.preventDefault()
                setDragOver(false)
                const files = await filesFromDataTransfer(e.dataTransfer)
                if (files.length) addFiles(files)
              }}
            >
              <div
                ref={scrollRef}
                className={styles.thread}
                onScroll={(e) => {
                  const el = e.currentTarget
                  const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
                  pinRef.current = bottom
                  setAtBottom(bottom)
                }}
              >
                <div className={styles.threadInner}>
                  {messages.length === 0 && (
                    <div className={styles.hero}>
                      <div className={styles.heroTitle}>Your models. Your machine.</div>
                      <p className={styles.heroSub}>
                        This app talks only to llama.cpp running on this PC — nothing leaves the machine.
                        Attach a folder, even a huge one: the model gets read-only tools and pulls the
                        files it needs, a piece at a time, instead of drowning in the whole thing.
                      </p>
                      <PromptSuggestions
                        onPick={(prompt) => {
                          setInput(prompt)
                          requestAnimationFrame(() => inputRef.current?.focus())
                        }}
                      />
                    </div>
                  )}
                  <MessageThread
                    messages={messages}
                    convId={activeId ?? 'new'}
                    modelName={shortModel}
                    streaming={busy}
                    highlightIndex={highlight?.convId === activeId ? highlight.msgIndex : null}
                    live={registry}
                    renderMarkdown={renderMarkdown}
                    renderAttachments={(list, live) => <AttCards list={list} live={live} />}
                  />
                </div>
              </div>

              <JumpToLatest show={!atBottom && messages.length > 0} onClick={jumpToLatest} />

              {dragOver && (
                <div className={styles.dropOverlay} aria-hidden="true">
                  <div className={styles.dropOverlayInner}>
                    <span>Drop files to attach</span>
                    <small>They stay on this PC</small>
                  </div>
                </div>
              )}

              <div className={styles.composerWrap}>
                {pending.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                    {pending.slice(0, 12).map((a) => (
                      <span key={a.id} className={styles.chip} style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                        {a.kind === 'image' ? 'IMG' : a.kind === 'video' ? 'VID' : 'DOC'} · {a.name} · {fmtSize(a.size)}
                        <button
                          aria-label={`Remove ${a.name}`}
                          onClick={() => setPending((prev) => prev.filter((x) => x.id !== a.id))}
                          style={{ background: 'none', border: 'none', color: 'var(--fg-muted)', cursor: 'pointer', padding: 0, fontSize: 13 }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    {pending.length > 12 && <span className={styles.chip}>+{pending.length - 12} more files</span>}
                    <button
                      className={styles.chip}
                      onClick={() => setPending([])}
                      style={{ cursor: 'pointer', color: 'var(--fg-muted)' }}
                    >
                      clear all
                    </button>
                  </div>
                )}
                <div className={styles.composer}>
                  <input
                    ref={fileRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      if (e.target.files) {
                        addFiles(Array.from(e.target.files).map((f) => ({ file: f, path: f.name })))
                      }
                      e.target.value = ''
                    }}
                  />
                  <input
                    ref={folderRef}
                    type="file"
                    hidden
                    webkitdirectory=""
                    onChange={(e) => {
                      if (e.target.files) {
                        addFiles(
                          Array.from(e.target.files).map((f) => ({
                            file: f,
                            path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
                          })),
                        )
                      }
                      e.target.value = ''
                    }}
                  />
                  <button className={styles.btn} onClick={() => fileRef.current?.click()} aria-label="Attach files" title="Attach documents, images, or videos">
                    <ClipIcon /> Files
                  </button>
                  <button className={styles.btn} onClick={() => folderRef.current?.click()} aria-label="Attach a folder" title="Attach a whole folder">
                    <FolderIcon /> Folder
                  </button>
                  {previewOn ? (
                    <div className={styles.previewBox} aria-label="Message preview">
                      {input.trim() ? renderMarkdown(input) : <span className={styles.previewEmpty}>Nothing to preview yet.</span>}
                    </div>
                  ) : (
                    <textarea
                      ref={inputRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault()
                          send()
                        }
                      }}
                      rows={1}
                      placeholder={engineUp ? 'Message the local model…' : 'Waiting for the llama.cpp engine…'}
                      className={styles.input}
                      aria-label="Message the local model"
                    />
                  )}
                  <button
                    className={`${styles.btn} ${previewOn ? styles.btnActive : ''}`}
                    onClick={() => setPreviewOn((v) => !v)}
                    aria-pressed={previewOn}
                    title="Preview the message rendered as markdown"
                  >
                    Preview
                  </button>
                  {busy ? (
                    <button className={styles.stopBtn} onClick={() => abortRef.current?.abort()}>
                      Stop
                    </button>
                  ) : (
                    <button
                      className={styles.sendBtn}
                      onClick={send}
                      disabled={(!input.trim() && pending.length === 0) || engineUp === false}
                    >
                      Send
                    </button>
                  )}
                </div>
                <div className={styles.composerHint}>
                  <span>Enter to send · Shift+Enter for a new line</span>
                  <span>
                    {input.trim()
                      ? `${input.length} chars · ~${Math.ceil(input.length / 4)} tokens`
                      : 'Local only'}
                  </span>
                </div>
                <div className={styles.footNote}>
                  Engine: llama.cpp on this PC · Attached files stay on this machine — the model reads them
                  through read-only tools, in pieces it asks for. Images and videos attach for reference;
                  the current model is text-only.
                </div>
              </div>
            </section>
          )}

          {view === 'tools' && <ToolsPage />}
          {view === 'models' && (
            <ModelsPage
              settings={settings}
              onSaveSettings={saveSettings}
              providers={providers}
              engineUp={engineUp}
              onRefresh={() => {
                loadModels()
                loadProps()
                loadProviders()
              }}
            />
          )}
          {view === 'mcp' && (
            <McpPage
              settings={settings}
              onSaveSettings={saveSettings}
              onMcpRegistry={setPcToolNames}
              onMcpStatusChanged={() => { loadMcpStatus() }}
            />
          )}
          {view === 'settings' && (
            <SettingsPage
              settings={settings}
              engineProps={props}
              engineBase={engineBase}
              onSaveSettings={saveSettings}
              onEngineRestarted={() => {
                loadModels()
                loadProps()
              }}
            />
          )}
        </div>
      </div>

      <ModelSwitcher
        open={modelSwitchOpen}
        onClose={() => { if (!switchBusy) { setModelSwitchOpen(false); setSwitchNote(null) } }}
        models={modelChoices}
        currentPath={settings.engineModel}
        busy={switchBusy}
        note={switchNote}
        onSelect={switchModel}
        onRefresh={() => { void refreshModelChoices() }}
      />

      {/* ---------- conversation context menu (plane 3) ---------- */}
      {menu && (
        <div
          className={styles.menu}
          style={{ left: Math.min(menu.x, window.innerWidth - 240), top: Math.min(menu.y, window.innerHeight - 320) }}
          onClick={(e) => e.stopPropagation()}
          role="menu"
        >
          {menu.stage === 'main' ? (
            <>
              <button
                className={styles.menuItem}
                onClick={() => {
                  setRenameId(menu.convId)
                  setRenameText(conversations.find((c) => c.id === menu.convId)?.title ?? '')
                  setMenu(null)
                }}
              >
                Rename
              </button>
              <button className={styles.menuItem} onClick={() => setMenu({ ...menu, stage: 'group' })}>
                Move to group →
              </button>
              <button
                className={`${styles.menuItem} ${styles.menuItemDanger}`}
                onClick={() => deleteConversation(menu.convId)}
              >
                Delete chat
              </button>
            </>
          ) : (
            <>
              <button className={styles.menuItem} onClick={() => setMenu({ ...menu, stage: 'main' })}>
                ← Back
              </button>
              <button className={styles.menuItem} onClick={() => moveConversation(menu.convId, null)}>
                No group
              </button>
              {groups.map((g) => (
                <button key={g.id} className={styles.menuItem} onClick={() => moveConversation(menu.convId, g.id)}>
                  {g.name}
                </button>
              ))}
              {groups.length === 0 && <div className={styles.menuNote}>No groups yet — create one in the sidebar.</div>}
            </>
          )}
        </div>
      )}
    </>
  )
}

/* ================= Models page ================= */

function ModelsPage({
  onRefresh, settings, onSaveSettings, providers, engineUp,
}: {
  onRefresh: () => void
  settings: AppSettings
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  providers: any[]
  engineUp: boolean | null
}) {
  const [catalog, setCatalog] = useState<any>(null)
  const [jobs, setJobs] = useState<any[]>([])
  const [job, setJob] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [dl, setDl] = useState({ source: 'hf', repo_id: '', filename: '', local_dir: '' })
  const [ollamaModel, setOllamaModel] = useState('')

  const [ollamaBase, setOllamaBase] = useState('http://127.0.0.1:11434')
  const [ollamaStatus, setOllamaStatus] = useState<any>(null)
  const [ollamaBusy, setOllamaBusy] = useState(false)
  const [clearSupported, setClearSupported] = useState<boolean | null>(null)
  const prevStatus = useRef<Map<string, string>>(new Map())

  /* ---------- catalog + job helper (single source of truth for badges) ---------- */
  function applyDownloads(list: any[]) {
    setJobs(list)
    const before = prevStatus.current
    const next = new Map<string, string>()
    let completed = false
    for (const j of list) {
      const st = String(j.status ?? 'unknown')
      const was = before.get(String(j.id))
      if (was && was !== st && isTerminalStatus(st) && !isTerminalStatus(was)) completed = true
      next.set(String(j.id), st)
    }
    prevStatus.current = next
    if (completed) {
      // A finished job changes the local catalog — refresh it automatically.
      refreshCatalog()
      onRefresh()
    }
  }

  async function refreshCatalog() {
    try {
      const r = await fetch('/api/panel/api/models')
      const d = await r.json()
      setCatalog(d)
      applyDownloads(d.downloads ?? [])
    } catch {
      setCatalog((c: any) => c ?? { local: [], ollama: [] })
    }
  }

  useEffect(() => {
    (async () => {
      try {
        const r = await fetch('/api/panel/api/ollama/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base: ollamaBase }),
        })
        const d = await r.json()
        setOllamaStatus(d)
        const status = ollamaStatusText(d)
        if (status) setNote(status)
      } catch {
        const fallback = { up: false, status: 'network_error', detail: 'Could not reach the panel API.' }
        setOllamaStatus(fallback)
        setNote(ollamaStatusText(fallback))
      }
    })()
    refreshCatalog()
  }, [])

  async function refreshJobs() {
    try {
      const r = await fetch('/api/panel/api/model/downloads')
      const d = await r.json()
      applyDownloads(d.downloads ?? [])
    } catch { /* keep last known jobs */ }
  }

  useEffect(() => {
    const id = setInterval(refreshJobs, 4000)
    return () => clearInterval(id)
  }, [])

  /* ---------- model download helpers ---------- */
  const ollamaError = ollamaModelError(ollamaModel)
  const hfError = hfFormError(dl.repo_id, dl.filename)

  async function startDownload(kind: 'hf' | 'ollama') {
    let payload: Record<string, unknown>
    if (kind === 'ollama') {
      if (ollamaError) { setNote(ollamaError); return }
      payload = { source: 'ollama', model: sanitizeOllamaModel(ollamaModel) }
    } else {
      if (hfError) { setNote(hfError); return }
      payload = {
        source: 'hf',
        repo_id: dl.repo_id.trim(),
        filename: dl.filename.trim(),
        local_dir: normalizeLocalDir(dl.local_dir),
      }
    }
    setBusy(true)
    setNote('Starting download…')
    try {
      const r = await fetch('/api/panel/api/model/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) {
        const msg = typeof d?.detail === 'string' ? d.detail : typeof d?.error === 'string' ? d.error : `HTTP ${r.status}`
        setNote(ollamaStatusText({ up: false, status: 'error', detail: msg }) || msg)
      } else {
        setJob(d)
        setNote(null)
        refreshCatalog()
        refreshJobs()
      }
    } catch (e: any) {
      const msg = e?.message ?? String(e)
      setNote(ollamaStatusText({ up: false, status: 'error', detail: msg }) || `Download failed: ${msg}`)
    } finally {
      setBusy(false)
    }
  }

  async function clearDownload(id: string) {
    if (clearSupported === false || !id) return
    try {
      const r = await fetch('/api/panel/api/model/downloads/' + encodeURIComponent(id), { method: 'DELETE' })
      if (r.status === 404 || r.status === 405) {
        setClearSupported(false)
        setNote('Clear endpoint is not available on this panel — Clear controls are hidden.')
        return
      }
      if (!r.ok) {
        const d = await r.json().catch(() => ({}))
        setNote(`Clear failed: ${d?.error ?? 'HTTP ' + r.status}`)
        return
      }
      setClearSupported(true)
      setJobs((prev) => prev.filter((j: any) => String(j.id) !== String(id)))
      const after = prevStatus.current
      after.delete(String(id))
      prevStatus.current = after
      setNote('Download record cleared.')
      refreshCatalog()
    } catch {
      setNote('Clear failed: the panel API did not answer.')
    }
  }

  async function removeModel(path: string) {
    setBusy(true)
    setNote('Removing model…')
    try {
      const r = await fetch('/api/panel/api/model/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      const d = await r.json()
      if (r.ok) setNote(`Removed ${path}`)
      else setNote('Remove failed: ' + (d?.error ?? 'unknown'))
      refreshJobs()
      setCatalog((c: any) => ({ ...c, local: c.local.filter((m: any) => m.path !== path) }))
    } catch (e: any) {
      setNote('Remove failed: ' + (e?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  const isRunning = (j: any) => String(j.status ?? '').toLowerCase() === 'running'


  return (
    <section className={`${styles.pagePanel} glass-fallback`}>
      <div className={styles.pageScroll}>
        <div className={styles.pageInner}>
          {note && <p className={styles.pageNote} role="status" style={{ marginTop: 0 }}>{note}</p>}
          <EngineStudio
            settings={settings}
            models={catalog?.local ?? []}
            ollama={catalog?.ollama ?? []}
            providers={providers}
            engineUp={engineUp}
            onSaveSettings={onSaveSettings}
            onEngineRestarted={onRefresh}
            onRefresh={onRefresh}
          />
          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>Model catalog</span>
              <button className={styles.btn} onClick={onRefresh}>
                Refresh
              </button>
            </div>

            {!catalog ? (
              <p className={styles.pageNote}>Checking local models…</p>
            ) : (
              <div className={styles.modelCatalog}>
                {/* Local files */}
                <div className={styles.modelSection}>
                  <div className={styles.cardHead}>
                    <span className={styles.cardTitle}>Local files</span>
                    <span className={`${styles.chip} ${styles.chipQuiet}`}>{catalog.local.length} found</span>
                  </div>
                  {catalog.local.length === 0 ? (
                    <p className={styles.pageNote}>No local models found.</p>
                  ) : (
                    <div className={styles.modelList}>
                      {catalog.local.map((m: any) => (
                        <div key={m.path} className={`${styles.modelRow} ${styles.modelFile}`}>
                          <span className={styles.modelName} title={m.path}>{m.name}</span>
                          {m.metadata?.architecture && (
                            <span className={`${styles.chip} ${styles.chipQuiet}`}>{m.metadata.architecture}</span>
                          )}
                          {m.metadata?.quant && (
                            <span className={`${styles.chip} ${styles.chipQuiet}`}>{m.metadata.quant}</span>
                          )}
                          <span className={`${styles.chip} ${styles.chipQuiet}`}>{m.size}</span>
                          <span className={`${styles.chip} ${styles.chipQuiet}`}>{m.modified ? new Date(m.modified).toLocaleDateString() : ''}</span>
                          <button
                            className={styles.btn}
                            onClick={() => removeModel(m.path)}
                            disabled={isRunning(m.path)}
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Ollama */}
                <div className={styles.modelSection}>
                  <div className={styles.cardHead}>
                    <span className={styles.cardTitle}>Ollama</span>
                    <span className={`${styles.chip} ${styles.chipQuiet}`}>{catalog.ollama.length} found</span>
                  </div>
                  {catalog.ollama.length === 0 ? (
                    <p className={styles.pageNote}>Ollama is offline or has no models.</p>
                  ) : (
                    <div className={styles.modelList}>
                      {catalog.ollama.map((m: any) => (
                        <div key={m.name} className={`${styles.modelRow} ${styles.modelFile}`}>
                          <span className={styles.modelName}>{m.name}</span>
                          <span className={`${styles.chip} ${styles.chipQuiet}`}>ollama</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className={styles.modelFieldSet}>
                    <label className={styles.fieldLabel} htmlFor="ollama-pull">Ollama pull model</label>
                    <input
                      id="ollama-pull"
                      className={styles.textInput}
                      placeholder="qwen2.5 or llama3.2:latest"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      aria-invalid={!!ollamaError && ollamaModel.length > 0}
                      aria-describedby="ollama-pull-help"
                    />
                    <div className={styles.modelRow}>
                      <button
                        className={styles.btn}
                        onClick={() => startDownload('ollama')}
                        disabled={!!ollamaError || busy}
                      >
                        Pull
                      </button>
                    </div>
                    <p id="ollama-pull-help" className={ollamaError && ollamaModel ? styles.errorNote : styles.pageNote}>
                      {ollamaModel && !ollamaError
                        ? `Will pull: ${sanitizeOllamaModel(ollamaModel)}`
                        : (ollamaModel ? ollamaError : 'Paste a model name or an “ollama pull name” command — the prefix is removed automatically.')}
                    </p>
                  </div>
                </div>

                {/* Ollama connection diagnostics + retry */}
                <div className={styles.modelSection}>
                  <div className={styles.cardHead}>
                    <span className={styles.cardTitle}>Ollama status</span>
                    <span className={`${styles.chip} ${ollamaStatus?.up ? styles.chipOk : styles.chipErr}`}>{ollamaStatus?.up ? 'connected' : 'offline'}</span>
                  </div>
                  <div className={styles.modelFieldSet}>
                    <label className={styles.fieldLabel}>Ollama base URL</label>
                    <input
                      className={styles.textInput}
                      placeholder="http://127.0.0.1:11434"
                      value={ollamaBase}
                      onChange={(e) => setOllamaBase(e.target.value)}
                    />
                    <div className={styles.modelRow}>
                      <button className={styles.btn} onClick={async () => {
                        setOllamaBusy(true)
                        try {
                          const r = await fetch('/api/panel/api/ollama/test', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ base: ollamaBase }),
                          })
                          const d = await r.json()
                          setOllamaStatus(d)
                          setNote(ollamaStatusText(d) || `Ollama connected (${d.models_count ?? 0} models)`)
                        } catch (e: any) {
                          const fallback = { up: false, status: 'error', detail: e?.message ?? String(e) }
                          setOllamaStatus(fallback)
                          setNote(ollamaStatusText(fallback))
                        } finally {
                          setOllamaBusy(false)
                        }
                      }}>{ollamaBusy ? 'Testing…' : 'Connect/Ollama'}</button>
                    </div>
                    <p className={styles.pageNote}>{ollamaStatusText(ollamaStatus) || ollamaStatus?.detail}</p>
                  </div>
                </div>

                {/* HuggingFace */}
                <div className={styles.modelSection}>
                  <div className={styles.cardHead}>
                    <span className={styles.cardTitle}>Hugging Face</span>
                  </div>
                  <div className={styles.modelFieldSet}>
                    <label className={styles.fieldLabel} htmlFor="hf-repo">Repo ID</label>
                    <input id="hf-repo" className={styles.textInput} placeholder="Qwen/Qwen3.5-0.5B-Instruct-GGUF" value={dl.repo_id} onChange={(e) => setDl(d => ({ ...d, repo_id: e.target.value }))} aria-invalid={!!hfError && dl.repo_id.length > 0} />
                    <label className={styles.fieldLabel} htmlFor="hf-file">Filename (optional)</label>
                    <input id="hf-file" className={styles.textInput} placeholder="Qwen3.5-0.5B-Instruct-Q4_K_M.gguf — blank pulls the whole repo" value={dl.filename} onChange={(e) => setDl(d => ({ ...d, filename: e.target.value }))} aria-invalid={!!hfError && dl.filename.length > 0} />
                    <p className={styles.pageNote}>Leave blank to download every .gguf / .safetensors file in the repo.</p>
                    <label className={styles.fieldLabel} htmlFor="hf-dir">Local dir</label>
                    <input id="hf-dir" className={styles.textInput} placeholder="C:/Users/One/.local/models" value={dl.local_dir} onChange={(e) => setDl(d => ({ ...d, local_dir: e.target.value }))} />
                    {(hfError || !dl.local_dir) && (
                      <p className={styles.errorNote}>{hfError ?? `Local dir defaults to ${normalizeLocalDir('')}`}</p>
                    )}
                    <div className={styles.modelRow}>
                      <button className={styles.btn} onClick={() => startDownload('hf')} disabled={!!hfError || busy}>
                        {busy ? 'Starting…' : 'Download from HF'}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Active downloads */}
                {jobs.length > 0 && (
                  <div className={styles.modelSection}>
                    <div className={styles.cardHead}>
                      <span className={styles.cardTitle}>Downloads</span>
                    </div>
                    <div className={styles.modelList}>
                      {jobs.map((j: any) => {
                        const badge = jobBadge(j)
                        const badgeClass = badge === 'failed' ? styles.chipErr : badge === 'done' ? styles.chipOk : styles.chipQuiet
                        return (
                          <div key={j.id} className={`${styles.modelRow} ${styles.jobLogRow}`}>
                            <div className={`${styles.chip} ${styles.chipQuiet}`}>{j.title}</div>
                            <div className={`${styles.chip} ${badgeClass}`} role="status">{badge}</div>
                            <div className={styles.modelLogPreview}>{j.logs?.[j.logs.length - 1] ?? ''}</div>
                            {isRunning(j) && <button className={styles.btn} onClick={() => refreshJobs()}>Refresh</button>}
                            {clearSupported !== false && j.id && (
                              <button
                                className={styles.btn}
                                aria-label={`Clear download ${j.title ?? j.id}`}
                                onClick={() => clearDownload(String(j.id))}
                              >
                                Clear
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}


/* ================= MCP page ================= */

function McpPage({
  settings,
  onSaveSettings,
  onMcpRegistry,
  onMcpStatusChanged,
}: {
  settings: AppSettings
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  onMcpRegistry: (names: string[]) => void
  onMcpStatusChanged: () => void
}) {
  const [bridge, setBridge] = useState<BridgeHealth>(null)
  const [bridgeCheckedAt, setBridgeCheckedAt] = useState<string | null>(null)
  const [bridgeChecking, setBridgeChecking] = useState(false)
  const [mcp, setMcp] = useState<McpStatus>(null)
  const [mcpTools, setMcpTools] = useState<McpToolInfo[]>([])
  const [mcpCheckedAt, setMcpCheckedAt] = useState<string | null>(null)
  const [mcpChecking, setMcpChecking] = useState(false)
  const [busyTarget, setBusyTarget] = useState<string | null>(null)
  const [controlNote, setControlNote] = useState<string | null>(null)
  const [proxyCmd, setProxyCmd] = useState(settings.mcpProxyCmd ?? '')
  const [bridgeCmd, setBridgeCmd] = useState(settings.mcpBridgeCmd ?? '')

  useEffect(() => {
    setProxyCmd(settings.mcpProxyCmd ?? '')
    setBridgeCmd(settings.mcpBridgeCmd ?? '')
  }, [settings.mcpProxyCmd, settings.mcpBridgeCmd])

  async function checkBridge() {
    setBridgeChecking(true)
    try {
      const r = await fetch('/api/bridge/health')
      const d = await r.json()
      setBridge({ up: !!d.up, tools: typeof d.tools === 'number' ? d.tools : null, note: d.note })
    } catch {
      setBridge({ up: false, tools: null, note: 'no listener on 127.0.0.1:8765' })
    } finally {
      setBridgeCheckedAt(nowTime())
      setBridgeChecking(false)
    }
  }

  // The status call is the source of truth for which PC tools exist. It is
  // refreshed on every Refresh/Start and pushed into all active chats.
  async function checkMcp() {
    setMcpChecking(true)
    let nextTools: McpToolInfo[] = []
    try {
      const r = await fetch('/api/mcp/status')
      const d = await r.json()
      const st: McpStatus = {
        enabled: !!d.enabled,
        proxyUp: !!d.proxyUp,
        tools: typeof d.tools === 'number' ? d.tools : null,
        detail: typeof d.detail === 'string' ? d.detail : undefined,
        proxyUrl: typeof d.proxyUrl === 'string' ? d.proxyUrl : undefined,
        listener: typeof d.listener === 'boolean' ? d.listener : undefined,
        port: typeof d.port === 'number' ? d.port : undefined,
        toolNames: Array.isArray(d.toolNames) ? d.toolNames.map(String) : [],
        commandConfigured: typeof d.commandConfigured === 'boolean' ? d.commandConfigured : undefined,
      }
      setMcp(st)
      // Populate from the reported upstream names immediately; the tools call
      // enriches descriptions when the proxy is actually answering.
      if (d.proxyUp && Array.isArray(d.toolNames)) {
        nextTools = d.toolNames
          .map((name: string) => {
            const def = PC_TOOL_DEFS.find((t) => t.upstream === name)
            return def ? { name, description: def.desc } : null
          })
          .filter((t: McpToolInfo | null): t is McpToolInfo => !!t)
      }
      onMcpRegistry(d.proxyUp ? PC_TOOL_DEFS.filter((t) => (d.toolNames ?? []).includes(t.upstream)).map((t) => t.name) : [])
    } catch {
      setMcp({ enabled: false, proxyUp: false, tools: null, toolNames: [] })
      onMcpRegistry([])
    }
    try {
      const r = await fetch('/api/mcp/tools')
      const d = await r.json()
      const fromProxy: McpToolInfo[] = Array.isArray(d.tools)
        ? d.tools.map((t: { name?: unknown; description?: unknown }) => ({
            name: String(t.name ?? ''),
            description: String(t.description ?? ''),
          }))
        : []
      if (fromProxy.length) nextTools = fromProxy
    } catch { /* keep the descriptors derived from status */ }
    setMcpTools(nextTools)
    setMcpCheckedAt(nowTime())
    setMcpChecking(false)
  }

  async function controlMcp(target: 'bridge' | 'proxy', action: 'start' | 'stop') {
    const key = target + ':' + action
    setBusyTarget(key)
    setControlNote(`${action === 'start' ? 'Starting' : 'Stopping'} ${target === 'bridge' ? 'AlterEgo bridge' : 'mcpn-proxy'}…`)
    try {
      const r = await fetch('/api/mcp/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      })
      const d = await r.json()
      setControlNote(d.error ?? d.detail ?? `${target} ${action} finished.`)
    } catch (e) {
      setControlNote(`Could not reach the app server to ${action} ${target}: ${errText(e)}`)
    } finally {
      setBusyTarget(null)
      if (target === 'bridge') await checkBridge()
      else await checkMcp()
      onMcpStatusChanged()
    }
  }

  useEffect(() => {
    checkBridge()
    checkMcp()
    const t = setInterval(() => { checkBridge(); checkMcp() }, 20000)
    return () => clearInterval(t)
  }, [])

  return (
    <section className={`${styles.pagePanel} glass-fallback`}>
      <div className={styles.pageScroll}>
        <div className={styles.pageInner}>
          {controlNote && <p className={styles.pageNote} role="status" style={{ marginTop: 0 }}>{controlNote}</p>}
          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>Built-in tools</span>
            </div>
            <p className={styles.pageNote}>
              These are this app's own read-only file tools. Turning one off removes it from the brief sent
              to the model and blocks it if the model tries to call it anyway.
            </p>
            {TOOL_DEFS.map((t) => {
              const on = settings.toolToggles[t.name]
              return (
                <div key={t.name} className={styles.toolRow}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className={styles.mono} style={{ fontSize: 13 }}>
                      {t.name}
                    </div>
                    <div className={styles.pageNote} style={{ margin: 0 }}>
                      {t.desc}
                    </div>
                  </div>
                  <button
                    className={`${styles.toggle} ${on ? styles.toggleOn : ''}`}
                    role="switch"
                    aria-checked={on}
                    aria-label={`Toggle ${t.name}`}
                    onClick={() =>
                      onSaveSettings({ toolToggles: { ...settings.toolToggles, [t.name]: !on } })
                    }
                  >
                    <span className={styles.toggleKnob} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>AlterEgo Bridge</span>
              <div className={styles.btnRow}>
                <button className={styles.btn} onClick={checkBridge} disabled={bridgeChecking}>
                  {bridgeChecking ? 'Checking…' : 'Refresh'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('bridge', 'start')} disabled={!!busyTarget}>
                  {busyTarget === 'bridge:start' ? 'Starting…' : 'Start'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('bridge', 'start')} disabled={!!busyTarget}>
                  {busyTarget === 'bridge:start' ? 'Restarting…' : 'Restart'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('bridge', 'stop')} disabled={!!busyTarget}>
                  {busyTarget === 'bridge:stop' ? 'Stopping…' : 'Stop'}
                </button>
              </div>
            </div>
            {bridge === null ? (
              <p className={styles.pageNote}>Checking the bridge on this PC (127.0.0.1:8765)…</p>
            ) : (
              <>
                <dl className={styles.kvList}>
                  <div className={styles.kvRow}>
                    <dt>Status</dt>
                    <dd>
                      <span className={`${styles.pill} ${bridge.up ? styles.pillUp : styles.pillDown}`}>
                        {bridge.up ? 'UP' : 'DOWN'}
                      </span>
                    </dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Tools</dt>
                    <dd className={styles.mono}>
                      {bridge.tools !== null ? `${bridge.tools} tools reported` : bridge.up ? 'served via MCP3 proxy' : '—'}
                    </dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Last checked</dt>
                    <dd className={styles.mono}>{bridgeCheckedAt ?? '—'}</dd>
                  </div>
                </dl>
                {bridge.note && <p className={styles.pageNote}>{bridge.note}</p>}
                {!bridge.up && (
                  <p className={styles.pageNote}>
                    No bridge answered on 127.0.0.1:8765 — this is a live check, not a cached state.
                  </p>
                )}
                <div className={styles.modelFieldSet}>
                  <label className={styles.fieldLabel} htmlFor="bridge-cmd">Start command (saved in Settings)</label>
                  <input
                    id="bridge-cmd"
                    className={styles.textInput}
                    placeholder="C:/path/to/alterego-bridge.exe"
                    value={bridgeCmd}
                    onChange={(e) => setBridgeCmd(e.target.value)}
                    spellCheck={false}
                  />
                  {bridgeCmd ? (
                    <p className={styles.pageNote}>
                      Configured: <code>{bridgeCmd}</code>. Use Start/Restart to launch it.
                    </p>
                  ) : (
                    <p className={styles.pageNote}>
                      No bridge command configured. Set the full path here to enable Start/Restart.
                    </p>
                  )}
                  <button className={styles.btn} onClick={() => onSaveSettings({ mcpBridgeCmd: bridgeCmd })}>
                    Save command
                  </button>
                </div>
              </>
            )}
          </div>

          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>MCP3 proxy</span>
              <div className={styles.btnRow}>
                <button className={styles.btn} onClick={checkMcp} disabled={mcpChecking}>
                  {mcpChecking ? 'Checking…' : 'Refresh'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('proxy', 'start')} disabled={!!busyTarget}>
                  {busyTarget === 'proxy:start' ? 'Starting…' : 'Start'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('proxy', 'start')} disabled={!!busyTarget}>
                  {busyTarget === 'proxy:start' ? 'Restarting…' : 'Restart'}
                </button>
                <button className={styles.btn} onClick={() => controlMcp('proxy', 'stop')} disabled={!!busyTarget}>
                  {busyTarget === 'proxy:stop' ? 'Stopping…' : 'Stop'}
                </button>
              </div>
            </div>
            <p className={styles.pageNote}>
              The model's PC tools (pc_list_dir, pc_read_file, pc_search_files, pc_file_info) reach this PC
              through the MCP3 proxy in front of the bridge. Every call through the proxy is receipt-signed
              by MCP3 — authenticated, scope-checked, and recorded.
            </p>
            {mcp === null ? (
              <p className={styles.pageNote}>Checking the MCP3 proxy…</p>
            ) : (
              <>
                <dl className={styles.kvList}>
                  <div className={styles.kvRow}>
                    <dt>Status</dt>
                    <dd>
                      <span className={`${styles.pill} ${mcp.proxyUp ? styles.pillUp : styles.pillDown}`}>
                        {mcp.proxyUp ? 'UP' : 'DOWN'}
                      </span>
                    </dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Port listener</dt>
                    <dd className={styles.mono}>{mcp.listener === undefined ? '—' : mcp.listener ? `yes (${mcp.port ?? 8090})` : `no listener (${mcp.port ?? 8090})`}</dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Proxy URL</dt>
                    <dd className={styles.mono}>{mcp.proxyUrl ?? 'http://127.0.0.1:8090'}</dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Enabled</dt>
                    <dd className={styles.mono}>{mcp.enabled ? 'yes' : 'no'}</dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Tools</dt>
                    <dd className={styles.mono}>
                      {mcp.tools !== null ? `${mcp.tools} enabled` : mcp.proxyUp ? 'not reported by the status call' : '—'}
                    </dd>
                  </div>
                  <div className={styles.kvRow}>
                    <dt>Last checked</dt>
                    <dd className={styles.mono}>{mcpCheckedAt ?? '—'}</dd>
                  </div>
                </dl>
                {mcp.detail && <p className={styles.pageNote}>{mcp.detail}</p>}
                {mcpTools.length > 0 && (
                  <>
                    <p className={styles.pageNote} style={{ marginBottom: 4 }}>
                      Enabled tools (as the model calls them):
                    </p>
                    {mcpTools.map((t) => {
                      const def = PC_TOOL_DEFS.find((d) => d.upstream === t.name)
                      return (
                        <div key={t.name} className={styles.toolRow}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className={styles.mono} style={{ fontSize: 13 }}>
                              {def ? def.name : t.name}
                              {def && <span style={{ opacity: 0.6 }}> → {t.name}</span>}
                            </div>
                            <div className={styles.pageNote} style={{ margin: 0 }}>
                              {t.description || def?.desc || ''}
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </>
                )}
                {!mcp.proxyUp && (
                  <p className={styles.pageNote}>
                    The proxy did not answer just now — this is a live check, not a cached state. While it is
                    down, the PC tools are not offered to the model.
                  </p>
                )}
                <div className={styles.modelFieldSet}>
                  <label className={styles.fieldLabel} htmlFor="proxy-cmd">Start command (saved in Settings)</label>
                  <input
                    id="proxy-cmd"
                    className={styles.textInput}
                    placeholder="C:/path/to/mcpn-proxy.exe"
                    value={proxyCmd}
                    onChange={(e) => setProxyCmd(e.target.value)}
                    spellCheck={false}
                  />
                  {proxyCmd ? (
                    <p className={styles.pageNote}>
                      Configured: <code>{proxyCmd}</code>. Use Start/Restart to launch it.
                    </p>
                  ) : (
                    <p className={styles.pageNote}>
                      No mcpn-proxy command configured. Set the full path here to enable Start/Restart.
                    </p>
                  )}
                  <button className={styles.btn} onClick={() => onSaveSettings({ mcpProxyCmd: proxyCmd })}>
                    Save command
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

/* ================= Settings page ================= */

function SettingsPage({
  settings,
  engineProps,
  engineBase,
  onSaveSettings,
  onEngineRestarted,
}: {
  settings: AppSettings
  engineProps: EngineProps
  engineBase: string
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>
  onEngineRestarted: () => void
}) {
  const [form, setForm] = useState<AppSettings>(settings)
  const [dirty, setDirty] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [restartState, setRestartState] = useState<
    | { phase: 'idle' }
    | { phase: 'working'; msg: string }
    | { phase: 'done'; ok: boolean; msg: string }
  >({ phase: 'idle' })

  useEffect(() => {
    if (!dirty) setForm(settings)
  }, [settings, dirty])

  function edit<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    setForm((f) => ({ ...f, [key]: value }))
    setDirty(true)
    setSavedNote(null)
  }

  async function save() {
    await onSaveSettings(form)
    setDirty(false)
    setSavedNote(`Saved at ${nowTime()}.`)
  }

  async function applyAndRestart() {
    await onSaveSettings(form)
    setDirty(false)
    setRestartState({
      phase: 'working',
      msg: 'Stopping the current engine and relaunching with the selected KV cache type. Loading the model can take a minute or more…',
    })
    try {
      const r = await fetch('/api/engine/restart', { method: 'POST' })
      const d = await r.json()
      if (d.ok) {
        setRestartState({
          phase: 'done',
          ok: true,
          msg: `Engine restarted with KV cache type ${d.kvCacheType}${d.pid ? ` (pid ${d.pid})` : ''} and is answering again.`,
        })
        onEngineRestarted()
      } else {
        setRestartState({ phase: 'done', ok: false, msg: `Restart failed: ${d.error ?? 'unknown error'}` })
      }
    } catch {
      setRestartState({
        phase: 'done',
        ok: false,
        msg: 'Restart failed: the app server did not answer the restart request.',
      })
    }
  }

  const build = propsBuild(engineProps)

  return (
    <section className={`${styles.pagePanel} glass-fallback`}>
      <div className={styles.pageScroll}>
        <div className={styles.pageInner}>
          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>Engine</span>
              {savedNote && <span className={styles.pageNote} style={{ margin: 0 }}>{savedNote}</span>}
            </div>
            <label className={styles.fieldLabel} htmlFor="kv-select">
              KV cache type
            </label>
            <select
              id="kv-select"
              className={styles.select}
              value={form.kvCacheType}
              onChange={(e) => edit('kvCacheType', e.target.value as KvType)}
            >
              {KV_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <p className={styles.pageNote}>{KV_OPTIONS.find((o) => o.value === form.kvCacheType)?.note}</p>
            <p className={styles.pageNote}>
              KV cache type is a llama-server launch flag (<span className={styles.mono}>-ctk / -ctv</span>).
              Changing it here does nothing until the engine restarts — use “Apply &amp; restart engine”.
            </p>
            <label className={styles.fieldLabel} htmlFor="engine-exe">
              Engine executable
            </label>
            <input
              id="engine-exe"
              className={styles.textInput}
              value={form.engineExe}
              onChange={(e) => edit('engineExe', e.target.value)}
              spellCheck={false}
            />
            <label className={styles.fieldLabel} htmlFor="engine-model">
              Model file
            </label>
            <input
              id="engine-model"
              className={styles.textInput}
              value={form.engineModel}
              onChange={(e) => edit('engineModel', e.target.value)}
              spellCheck={false}
            />
            <div className={styles.fieldRow}>
              <div style={{ flex: 1 }}>
                <label className={styles.fieldLabel} htmlFor="engine-port">
                  Port
                </label>
                <input
                  id="engine-port"
                  className={styles.textInput}
                  type="number"
                  value={form.enginePort}
                  onChange={(e) => edit('enginePort', Number(e.target.value) || 8080)}
                />
              </div>
              <div style={{ flex: 1 }}>
                <label className={styles.fieldLabel} htmlFor="engine-ctx">
                  Context size
                </label>
                <input
                  id="engine-ctx"
                  className={styles.textInput}
                  type="number"
                  value={form.engineCtx}
                  onChange={(e) => edit('engineCtx', Number(e.target.value) || 32768)}
                />
              </div>
            </div>
            <label className={styles.fieldLabel} htmlFor="engine-args">
              Extra launch arguments (optional)
            </label>
            <input
              id="engine-args"
              className={styles.textInput}
              value={form.engineArgs}
              onChange={(e) => edit('engineArgs', e.target.value)}
              placeholder="e.g. -ngl 0 --threads 4"
              spellCheck={false}
            />
            <div className={styles.btnRow}>
              <button className={styles.btn} onClick={save} disabled={!dirty}>
                Save engine settings
              </button>
              <button
                className={styles.sendBtn}
                onClick={applyAndRestart}
                disabled={restartState.phase === 'working'}
              >
                {restartState.phase === 'working' ? 'Restarting…' : 'Apply & restart engine'}
              </button>
            </div>
            {restartState.phase !== 'idle' && (
              <p className={`${styles.pageNote} ${restartState.phase === 'done' && !restartState.ok ? styles.errorNote : ''}`}>
                {restartState.phase === 'working' ? restartState.msg : restartState.msg}
              </p>
            )}
          </div>

          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>MCP start commands</span>
            </div>
            <p className={styles.pageNote}>
              Neither mcpn-proxy nor an AlterEgo bridge executable was found on this host. Paste a full local
              path here to enable Start/Restart on the MCP page; the server launches it only on 127.0.0.1.
            </p>
            <label className={styles.fieldLabel} htmlFor="settings-proxy-cmd">mcpn-proxy command (port 8090)</label>
            <input
              id="settings-proxy-cmd"
              className={styles.textInput}
              value={form.mcpProxyCmd ?? ''}
              onChange={(e) => edit('mcpProxyCmd', e.target.value)}
              placeholder="C:/path/to/mcpn-proxy.exe"
              spellCheck={false}
            />
            <label className={styles.fieldLabel} htmlFor="settings-bridge-cmd">AlterEgo bridge command (port 8765)</label>
            <input
              id="settings-bridge-cmd"
              className={styles.textInput}
              value={form.mcpBridgeCmd ?? ''}
              onChange={(e) => edit('mcpBridgeCmd', e.target.value)}
              placeholder="C:/path/to/alterego-bridge.exe"
              spellCheck={false}
            />
            <div className={styles.btnRow}>
              <button className={styles.btn} onClick={save} disabled={!dirty}>
                Save MCP commands
              </button>
            </div>
          </div>

          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>Chat</span>
            </div>
            <label className={styles.fieldLabel} htmlFor="brief">
              Standing system brief (sent at the start of every conversation; the available-tools list and
              attached-file inventory are appended automatically)
            </label>
            <textarea
              id="brief"
              className={styles.briefArea}
              value={form.systemBrief}
              onChange={(e) => edit('systemBrief', e.target.value)}
              rows={10}
              spellCheck={false}
            />
            <label className={styles.fieldLabel} htmlFor="rounds">
              Max tool rounds per message
            </label>
            <input
              id="rounds"
              className={styles.textInput}
              type="number"
              min={0}
              max={12}
              style={{ maxWidth: 120 }}
              value={form.maxToolRounds}
              onChange={(e) => edit('maxToolRounds', Math.min(12, Math.max(0, Number(e.target.value) || 0)))}
            />
            <div className={styles.btnRow}>
              <button className={styles.btn} onClick={save} disabled={!dirty}>
                Save chat settings
              </button>
            </div>
          </div>

          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>About</span>
            </div>
            <dl className={styles.kvList}>
              <div className={styles.kvRow}>
                <dt>App version</dt>
                <dd className={styles.mono}>Local Models {APP_VERSION}</dd>
              </div>
              <div className={styles.kvRow}>
                <dt>Engine endpoint</dt>
                <dd className={styles.mono}>{engineBase}</dd>
              </div>
              <div className={styles.kvRow}>
                <dt>Server version / build</dt>
                <dd className={styles.mono}>{build ?? 'engine not answering'}</dd>
              </div>
            </dl>
          </div>
        </div>
      </div>
    </section>
  )
}

/* ================= attachment cards ================= */

function AttCards({ list, live }: { list: AttMeta[]; live: { id: string; url?: string }[] }) {
  const shown = list.slice(0, 20)
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: list.length ? 8 : 0 }}>
      {shown.map((a) => {
        const liveAtt = live.find((x) => x.id === a.id)
        const url = liveAtt?.url
        return (
          <div
            key={a.id}
            style={{
              border: '1px solid var(--glass-line)',
              borderRadius: 10,
              padding: 6,
              background: 'rgba(0,0,0,0.25)',
              maxWidth: 240,
            }}
          >
            {a.kind === 'image' && url && (
              <img src={url} alt={a.name} style={{ maxWidth: 224, maxHeight: 160, borderRadius: 6, display: 'block' }} />
            )}
            {a.kind === 'video' && url && (
              <video src={url} controls style={{ maxWidth: 224, maxHeight: 160, borderRadius: 6, display: 'block' }} />
            )}
            {(a.kind === 'image' || a.kind === 'video') && !url && (
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--fg-faint)', padding: '4px 2px' }}>
                {a.kind} preview unavailable — attached in an earlier session
              </div>
            )}
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--fg-muted)', marginTop: 5, wordBreak: 'break-all' }}>
              {a.name} · {fmtSize(a.size)}
            </div>
          </div>
        )
      })}
      {list.length > shown.length && (
        <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--fg-muted)', alignSelf: 'center' }}>
          +{list.length - shown.length} more files
        </div>
      )}
    </div>
  )
}

/* ---------- Tools: React shell driving the internal Flask API via /api/panel ---------- */

async function panelApi<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch('/api/panel' + path, init)
  let data: any
  try {
    data = await r.json()
  } catch {
    data = { error: `HTTP ${r.status}: panel returned a non-JSON response` }
  }
  if (!r.ok || data?.error) throw new Error(String(data?.error ?? `HTTP ${r.status}`))
  return data as T
}

function PanelField({
  spec,
  value,
  onChange,
}: {
  spec: any
  value: unknown
  onChange: (v: any) => void
}) {
  const name = String(spec?.name ?? spec?.n ?? '')
  const label = String(spec?.label ?? spec?.help ?? name)
  const type = String(spec?.type ?? 'text')
  if (type === 'flag') {
    return (
      <label className={styles.checkField}>
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
        <span>{label}</span>
      </label>
    )
  }
  if (type === 'select') {
    const options: unknown[] = spec?.choices ?? spec?.options ?? []
    return (
      <label className={styles.fieldBlock}>
        <span className={styles.fieldLabel}>{label}</span>
        <select className={styles.select} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
          <option value="">unset</option>
          {options.map((o) => (
            <option key={String(o)} value={String(o)}>{String(o) || 'unset'}</option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <label className={styles.fieldBlock}>
      <span className={styles.fieldLabel}>{label}</span>
      <input
        className={styles.textInput}
        type={type === 'number' ? 'number' : 'text'}
        value={String(value ?? '')}
        placeholder={spec?.placeholder ? String(spec.placeholder) : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}

function ToolsPage() {
  const [info, setInfo] = useState<any>(null)
  const [panelError, setPanelError] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [jobs, setJobs] = useState<any[]>([])
  const [selectedJob, setSelectedJob] = useState<string | null>(null)
  const [job, setJob] = useState<any>(null)
  const [services, setServices] = useState<any[]>([])
  const [engine, setEngine] = useState<'airllm' | 'gguf'>('airllm')
  const [infer, setInfer] = useState<Record<string, string>>({
    model: 'hf-internal-testing/tiny-random-LlamaForCausalLM',
    device: '',
    dtype: 'auto',
    max_seq_len: '512',
    compression: '',
    prompt: '',
    max_new_tokens: '32',
    gguf_model: '',
    ctx_size: '4096',
    n_gpu_layers: '0',
  })
  const [coliCmd, setColiCmd] = useState('')
  const [coliFields, setColiFields] = useState<Record<string, string | boolean>>({})
  const [coliPos, setColiPos] = useState('')
  const [coliExtra, setColiExtra] = useState('')
  const [loopCmd, setLoopCmd] = useState('')
  const [loopFields, setLoopFields] = useState<Record<string, string>>({})
  const [loopExtra, setLoopExtra] = useState('')
  const [docName, setDocName] = useState('README.md')
  const [docText, setDocText] = useState('')
  const [svcKind, setSvcKind] = useState('llama')
  const [svc, setSvc] = useState<Record<string, string>>({
    colibri_model: '',
    model: '',
    sensenova_model: '',
    host: '127.0.0.1',
    port: '8000',
    ctx: '4096',
    threads: '4',
    n_gpu_layers: '0',
    model_id: '',
    extra_args: '',
  })
  const [selectedSvc, setSelectedSvc] = useState<string | null>(null)
  const [chatPrompt, setChatPrompt] = useState('')
  const [chatHistory, setChatHistory] = useState<{ role: string; content: string }[]>([])
  const pendingChatRef = useRef<string | null>(null)

  const ggufs: any[] = Array.isArray(info?.gguf_models) ? info.gguf_models : []
  const coliCommands: Record<string, any> = info?.colibri?.commands ?? {}
  const loopCommands: Record<string, any> = info?.loop9b?.commands ?? {}
  const coliSpec = coliCommands[coliCmd]
  const loopSpec = loopCommands[loopCmd]

  async function refreshLists() {
    try {
      const [jd, sd] = await Promise.all([
        panelApi<any>('/api/jobs').catch(() => []),
        panelApi<any>('/api/services').catch(() => []),
      ])
      setJobs(Array.isArray(jd) ? jd : jd?.jobs ?? [])
      setServices(Array.isArray(sd) ? sd : [])
    } catch {
      /* individual failures are swallowed above; the banner reports the real cause */
    }
  }

  useEffect(() => {
    let alive = true
    async function load() {
      try {
        const d = await panelApi<any>('/api/info')
        if (!alive) return
        setInfo(d)
        setPanelError(null)
        const ck = Object.keys(d?.colibri?.commands ?? {})
        const lk = Object.keys(d?.loop9b?.commands ?? {})
        setColiCmd((prev) => prev || ck[0] || '')
        setLoopCmd((prev) => prev || lk[0] || '')
        const first = d?.gguf_models?.[0]?.path ?? ''
        setInfer((prev) => ({ ...prev, gguf_model: prev.gguf_model || first }))
        setSvc((prev) => ({ ...prev, model: prev.model || first }))
      } catch (e: any) {
        if (alive) setPanelError(errText(e))
      } finally {
        if (alive) setChecking(false)
      }
      await refreshLists()
    }
    load()
    const timer = setInterval(refreshLists, 3000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!selectedJob) return
    let alive = true
    async function loadJob() {
      try {
        const d = await panelApi<any>('/api/job/' + encodeURIComponent(selectedJob!))
        if (!alive) return
        setJob(d)
        if (pendingChatRef.current && (d?.status === 'done' || d?.status === 'error')) {
          const result = d?.result
          const text =
            typeof result === 'string'
              ? result
              : typeof result?.content === 'string'
                ? result.content
                : typeof result?.reply === 'string'
                  ? result.reply
                  : JSON.stringify(result ?? d?.error ?? '', null, 2)
          setChatHistory((h) => [...h, { role: 'assistant', content: text }])
          pendingChatRef.current = null
        }
      } catch {
        /* a transient poll failure should not blank the log */
      }
    }
    loadJob()
    const timer = setInterval(loadJob, 1200)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [selectedJob])

  useEffect(() => {
    if (!docName || !loopCommands[docName]) return
    panelApi<any>('/api/loop9b/doc?name=' + encodeURIComponent(docName))
      .then((d) => setDocText(String(d?.text ?? d?.error ?? '')))
      .catch((e) => setDocText(errText(e)))
  }, [docName, loopCommands])

  async function launch(path: string, payload: unknown, label: string) {
    setBusy(true)
    setNote('Starting ' + label + '…')
    try {
      const d = await panelApi<any>(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      setSelectedJob(String(d?.id ?? ''))
      setNote(label + ' started · job ' + String(d?.id ?? 'unknown'))
      await refreshLists()
    } catch (e: any) {
      setNote('Could not start ' + label + ': ' + errText(e))
    } finally {
      setBusy(false)
    }
  }

  async function serviceAction(path: string, method: 'POST' | 'DELETE', payload: unknown, label: string) {
    setBusy(true)
    try {
      await panelApi(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
      })
      setNote(label + ' done.')
      await refreshLists()
    } catch (e: any) {
      setNote(label + ' failed: ' + String(e?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  const jobLogs = Array.isArray(job?.logs) ? job.logs.join('\n') : String(job?.logs ?? '')
  const svcLogs = Array.isArray(job?.logs) ? job.logs.join('\n') : ''

  return (
    <section className={`${styles.pagePanel} glass-fallback`}>
      <div className={styles.pageScroll}>
        <div className={styles.pageInner}>
          <div className={`${styles.card} ${panelError ? styles.panelBannerError : styles.panelBanner} ${panelError ? 'shake' : ''}`}>
            <div className={styles.cardHead}>
              <span className={styles.cardTitle}>Internal tools API · 127.0.0.1:8770</span>
              <span className={`${styles.pill} ${panelError ? styles.pillDown : info ? styles.pillUp : ''}`}>
                {panelError ? 'OFFLINE' : checking ? 'CHECKING' : 'ONLINE'}
              </span>
              <button className={styles.btn} onClick={() => { setChecking(true); panelApi<any>('/api/info').then((d) => { setInfo(d); setPanelError(null); setChecking(false) }).catch((e) => { setPanelError(errText(e)); setChecking(false) }) }}>
                Refresh
              </button>
            </div>
            <p className={styles.pageNote}>
              {panelError
                ? `The internal API service is not running (${panelError}). Nothing is simulated here — start the Flask service on 8770 to enable these controls. Local Models chat still works.`
                : 'Flask is an internal API service only. Every request below goes through this app server at /api/panel/*; the UI stays in this React shell.'}
            </p>
            {checking && !panelError && (
              <div aria-label="Loading panel information">
                <div className="skeleton skeleton-line" />
                <div className="skeleton skeleton-line" />
                <div className="skeleton skeleton-line" />
              </div>
            )}
          </div>

          {note && <p className={styles.pageNote} role="status">{note}</p>}

          <div className={styles.toolsGrid}>
            {/* ---------- inference ---------- */}
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <span className={styles.cardTitle}>Inference · AirLLM / GGUF</span>
                <span className={styles.mono}>{ggufs.length} GGUF found</span>
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Engine</span>
                <select className={styles.select} value={engine} onChange={(e) => setEngine(e.target.value as 'airllm' | 'gguf')}>
                  <option value="airllm">AirLLM (Hugging Face / sharded)</option>
                  <option value="gguf">GGUF via llama.cpp</option>
                </select>
              </label>
              {engine === 'airllm' ? (
                <>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>Model repo ID or local path</span>
                    <input className={styles.textInput} value={infer.model} onChange={(e) => setInfer({ ...infer, model: e.target.value })} />
                  </label>
                  <div className={styles.toolFields}>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Device</span>
                      <input className={styles.textInput} placeholder="blank = auto" value={infer.device} onChange={(e) => setInfer({ ...infer, device: e.target.value })} />
                    </label>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Runtime dtype</span>
                      <select className={styles.select} value={infer.dtype} onChange={(e) => setInfer({ ...infer, dtype: e.target.value })}>
                        <option value="auto">auto</option><option value="float32">float32</option>
                        <option value="float16">float16</option><option value="bfloat16">bfloat16</option>
                      </select>
                    </label>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Compression</span>
                      <select className={styles.select} value={infer.compression} onChange={(e) => setInfer({ ...infer, compression: e.target.value })}>
                        <option value="">none</option><option value="4bit">4bit (NF4)</option><option value="8bit">8bit</option>
                      </select>
                    </label>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Max sequence length</span>
                      <input className={styles.textInput} type="number" min="1" value={infer.max_seq_len} onChange={(e) => setInfer({ ...infer, max_seq_len: e.target.value })} />
                    </label>
                  </div>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>Prompt</span>
                    <textarea className={styles.briefArea} rows={3} value={infer.prompt} onChange={(e) => setInfer({ ...infer, prompt: e.target.value })} />
                  </label>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>Max new tokens</span>
                    <input className={styles.textInput} type="number" min="1" value={infer.max_new_tokens} onChange={(e) => setInfer({ ...infer, max_new_tokens: e.target.value })} />
                  </label>
                  <div className={styles.btnRow}>
                    <button className={styles.sendBtn} disabled={busy || !!panelError || !infer.model.trim()} onClick={() => launch('/api/job/infer', { ...infer, prefetching: true, use_cache: true, skip_special_tokens: true }, 'AirLLM inference')}>
                      Run AirLLM inference
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>GGUF model</span>
                    <select className={styles.select} value={infer.gguf_model} onChange={(e) => setInfer({ ...infer, gguf_model: e.target.value })}>
                      <option value="">{ggufs.length ? 'Choose a discovered model' : 'No GGUF discovered'}</option>
                      {ggufs.map((m, i) => <option key={i} value={String(m.path ?? '')}>{String(m.name ?? m.path)}</option>)}
                    </select>
                  </label>
                  <div className={styles.toolFields}>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Context (-c)</span>
                      <input className={styles.textInput} type="number" value={infer.ctx_size} onChange={(e) => setInfer({ ...infer, ctx_size: e.target.value })} />
                    </label>
                    <label className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>GPU layers (-ngl)</span>
                      <input className={styles.textInput} type="number" value={infer.n_gpu_layers} onChange={(e) => setInfer({ ...infer, n_gpu_layers: e.target.value })} />
                    </label>
                  </div>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>Prompt</span>
                    <textarea className={styles.briefArea} rows={3} value={infer.prompt} onChange={(e) => setInfer({ ...infer, prompt: e.target.value })} />
                  </label>
                  <div className={styles.btnRow}>
                    <button className={styles.sendBtn} disabled={busy || !!panelError || !infer.gguf_model} onClick={() => launch('/api/job/gguf', { gguf_model: infer.gguf_model, prompt: infer.prompt, ctx_size: infer.ctx_size, n_gpu_layers: infer.n_gpu_layers, max_new_tokens: infer.max_new_tokens, threads: '4' }, 'GGUF inference')}>
                      Run GGUF inference
                    </button>
                  </div>
                </>
              )}
              <p className={styles.pageNote}>Jobs run through the panel API on this machine. Open the Jobs card below for live logs.</p>
            </div>

            {/* ---------- colibri ---------- */}
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <span className={styles.cardTitle}>Colibri commands</span>
                <span className={styles.mono}>{String(info?.colibri?.version ?? 'version unknown')}</span>
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Subcommand</span>
                <select className={styles.select} value={coliCmd} onChange={(e) => {
                  const v = e.target.value
                  setColiCmd(v)
                  const fields: Record<string, string | boolean> = {}
                  for (const s of coliCommands[v]?.args ?? []) {
                    if (s?.name === '--help') continue
                    fields[s.name] = s.type === 'flag' ? !!s.default : String(s.default ?? '')
                  }
                  setColiFields(fields)
                }}>
                  <option value="">{Object.keys(coliCommands).length ? 'Choose a command' : 'No commands reported'}</option>
                  {Object.keys(coliCommands).map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </label>
              <div className={styles.toolFields}>
                {(coliSpec?.args ?? []).filter((s: any) => s?.name !== '--help').map((s: any) => (
                  <PanelField key={String(s.name)} spec={{ ...s, label: s.name + (s.default ? ' = ' + s.default : '') }} value={coliFields[s.name]} onChange={(v) => setColiFields({ ...coliFields, [s.name]: v })} />
                ))}
              </div>
              <div className={styles.toolFields}>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Positional argument</span>
                  <input className={styles.textInput} value={coliPos} onChange={(e) => setColiPos(e.target.value)} />
                </label>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Extra arguments</span>
                  <input className={styles.textInput} value={coliExtra} onChange={(e) => setColiExtra(e.target.value)} />
                </label>
              </div>
              <div className={styles.btnRow}>
                <button className={styles.sendBtn} disabled={busy || !!panelError || !coliCmd} onClick={() => launch('/api/job/colibri', { subcommand: coliCmd, fields: coliFields, positional: coliPos, extra_args: coliExtra, help_only: false }, `colibri ${coliCmd}`)}>
                  Run command
                </button>
                <button className={styles.btn} disabled={busy || !!panelError || !coliCmd} onClick={() => launch('/api/job/colibri', { subcommand: coliCmd, fields: coliFields, positional: coliPos, extra_args: coliExtra, help_only: true }, `colibri ${coliCmd} --help`)}>
                  Show --help
                </button>
              </div>
              <p className={styles.pageNote}>{String(info?.colibri?.repo ?? 'No colibri repository reported by the panel.')}</p>
            </div>

            {/* ---------- loop9b ---------- */}
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <span className={styles.cardTitle}>loop9b commands</span>
                <span className={styles.mono}>{String(info?.loop9b?.repo ?? 'private repo')}</span>
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Command</span>
                <select className={styles.select} value={loopCmd} onChange={(e) => {
                  const v = e.target.value
                  setLoopCmd(v)
                  const fields: Record<string, string> = {}
                  for (const f of loopCommands[v]?.fields ?? []) fields[f.n] = String(f.default ?? '')
                  setLoopFields(fields)
                }}>
                  <option value="">{Object.keys(loopCommands).length ? 'Choose a command' : 'No commands reported'}</option>
                  {Object.entries(loopCommands).map(([k, v]: [string, any]) => <option key={k} value={k}>{String(v?.label ?? k)}</option>)}
                </select>
              </label>
              <div className={styles.toolFields}>
                {(loopSpec?.fields ?? []).map((f: any) => (
                  <PanelField key={String(f.n)} spec={{ name: f.n, label: String(f.label ?? f.n) + (f.mode === 'env' ? ' [env]' : ' [arg]'), type: f.type, options: f.options, placeholder: f.placeholder }} value={loopFields[f.n]} onChange={(v) => setLoopFields({ ...loopFields, [f.n]: v })} />
                ))}
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Extra arguments</span>
                <input className={styles.textInput} value={loopExtra} onChange={(e) => setLoopExtra(e.target.value)} />
              </label>
              <div className={styles.btnRow}>
                <button className={styles.sendBtn} disabled={busy || !!panelError || !loopCmd} onClick={() => launch('/api/job/loop9b', { command: loopCmd, fields: loopFields, extra_args: loopExtra }, `loop9b ${loopCmd}`)}>
                  Run loop9b command
                </button>
              </div>
              {!!(info?.loop9b?.docs ?? []).length && (
                <>
                  <label className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>Documentation</span>
                    <select className={styles.select} value={docName} onChange={(e) => setDocName(e.target.value)}>
                      {(info.loop9b.docs ?? []).map((d: string) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </label>
                  <pre className={styles.docBox}>{docText || 'Loading documentation…'}</pre>
                </>
              )}
              <p className={styles.pageNote}>{String(loopSpec?.note ?? '')}</p>
            </div>

            {/* ---------- services + chat ---------- */}
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <span className={styles.cardTitle}>Service start &amp; chat</span>
                <span className={styles.pill}>{services.length} running</span>
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Server kind</span>
                <select className={styles.select} value={svcKind} onChange={(e) => setSvcKind(e.target.value)}>
                  <option value="llama">llama-server (GGUF)</option>
                  <option value="colibri">colibri serve</option>
                  <option value="sensenova">SenseNova Loop-9B (WSL)</option>
                </select>
              </label>
              <div className={styles.toolFields}>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Host</span>
                  <input className={styles.textInput} value={svc.host} onChange={(e) => setSvc({ ...svc, host: e.target.value })} />
                </label>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Port</span>
                  <input className={styles.textInput} type="number" value={svc.port} onChange={(e) => setSvc({ ...svc, port: e.target.value })} />
                </label>
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>{svcKind === 'colibri' ? 'Model repo/path' : svcKind === 'sensenova' ? 'GGUF path (Windows or WSL)' : 'GGUF model'}</span>
                {svcKind === 'llama' ? (
                  <select className={styles.select} value={svc.model} onChange={(e) => setSvc({ ...svc, model: e.target.value })}>
                    <option value="">{ggufs.length ? 'Choose a discovered model' : 'No GGUF discovered'}</option>
                    {ggufs.map((m, i) => <option key={i} value={String(m.path ?? '')}>{String(m.name ?? m.path)}</option>)}
                  </select>
                ) : (
                  <input className={styles.textInput} value={svcKind === 'colibri' ? svc.colibri_model : svc.sensenova_model} onChange={(e) => setSvc({ ...svc, [svcKind === 'colibri' ? 'colibri_model' : 'sensenova_model']: e.target.value })} />
                )}
              </label>
              <div className={styles.toolFields}>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Context</span>
                  <input className={styles.textInput} type="number" value={svc.ctx} onChange={(e) => setSvc({ ...svc, ctx: e.target.value })} />
                </label>
                <label className={styles.fieldBlock}>
                  <span className={styles.fieldLabel}>Threads</span>
                  <input className={styles.textInput} type="number" value={svc.threads} onChange={(e) => setSvc({ ...svc, threads: e.target.value })} />
                </label>
              </div>
              <div className={styles.btnRow}>
                <button className={styles.sendBtn} disabled={busy || !!panelError} onClick={() => serviceAction('/api/services/start', 'POST', {
                  kind: svcKind,
                  host: svc.host,
                  port: svc.port,
                  ctx: svc.ctx,
                  threads: svc.threads,
                  n_gpu_layers: svc.n_gpu_layers,
                  model_id: svc.model_id,
                  extra_args: svc.extra_args,
                  model: svcKind === 'llama' ? svc.model : svcKind === 'sensenova' ? svc.sensenova_model : '',
                  fields: svcKind === 'colibri' && svc.colibri_model ? { '--model': svc.colibri_model, '--ctx': svc.ctx } : {},
                }, 'Start server')}>
                  Start server
                </button>
              </div>
              <div className={styles.serviceList}>
                {services.length === 0 && <p className={styles.pageNote}>No servers started on the panel.</p>}
                {services.map((s: any) => (
                  <div key={String(s.id)} className={`${styles.serviceRow} ${selectedSvc === s.id ? styles.serviceRowActive : ''}`}>
                    <button className={styles.serviceSelect} onClick={() => setSelectedSvc(String(s.id))} aria-pressed={selectedSvc === s.id}>
                      <span className={styles.mono}>{String(s.kind ?? 'service')} · {String(s.host ?? '')}:{String(s.port ?? '')}</span>
                      <span className={`${styles.pill} ${s.status === 'running' ? styles.pillUp : styles.pillDown}`}>{String(s.status ?? 'unknown')}</span>
                    </button>
                    <div className={styles.btnRow}>
                      <button className={styles.btn} disabled={busy || !!panelError} onClick={() => serviceAction('/api/services/' + encodeURIComponent(s.id) + '/stop', 'POST', {}, 'Stop')}>Stop</button>
                      <button className={styles.btn} disabled={busy || !!panelError} onClick={() => serviceAction('/api/services/' + encodeURIComponent(s.id), 'DELETE', null, 'Remove')}>Remove</button>
                    </div>
                    <pre className={styles.serviceLogs}>{(s.logs ?? []).slice(-10).join('\n') || 'No log output yet.'}</pre>
                  </div>
                ))}
              </div>
              <label className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Chat via API {selectedSvc ? `· ${selectedSvc}` : '· select a server above'}</span>
                <textarea className={styles.briefArea} rows={2} value={chatPrompt} onChange={(e) => setChatPrompt(e.target.value)} />
              </label>
              <div className={styles.btnRow}>
                <button className={styles.sendBtn} disabled={busy || !!panelError || !selectedSvc || !chatPrompt.trim()} onClick={() => {
                  setChatHistory((h) => [...h, { role: 'user', content: chatPrompt }])
                  pendingChatRef.current = chatPrompt
                  launch('/api/job/service-chat', {
                    sid: selectedSvc,
                    prompt: chatPrompt,
                    system: '',
                    max_tokens: '128',
                    temperature: '0',
                    history: JSON.stringify(chatHistory),
                  }, 'server chat')
                  setChatPrompt('')
                }}>
                  Send to server
                </button>
                <button className={styles.btn} onClick={() => setChatHistory([])}>Clear chat</button>
              </div>
              <pre className={styles.chatTranscript}>
                {chatHistory.length ? chatHistory.map((m, i) => `${m.role === 'user' ? 'YOU' : 'SERVER'}: ${m.content}`).join('\n\n') : 'No messages yet.'}
              </pre>
            </div>

            {/* ---------- jobs ---------- */}
            <div className={styles.card}>
              <div className={styles.cardHead}>
                <span className={styles.cardTitle}>Jobs</span>
                <button className={styles.btn} onClick={refreshLists}>Refresh</button>
              </div>
              <div className={styles.jobList}>
                {jobs.length === 0 && <p className={styles.pageNote}>No panel jobs recorded yet.</p>}
                {jobs.map((j: any) => (
                  <button key={String(j.id)} className={`${styles.jobRow} ${selectedJob === j.id ? styles.jobRowActive : ''}`} onClick={() => setSelectedJob(String(j.id))}>
                    <span className={styles.mono}>{String(j.id).slice(0, 10)}</span>
                    <span className={styles.convTitle}>{String(j.title ?? j.kind ?? 'job')}</span>
                    <span className={`${styles.pill} ${j.status === 'error' ? styles.pillDown : j.status === 'done' ? styles.pillUp : ''}`}>{String(j.status ?? 'unknown')}</span>
                  </button>
                ))}
              </div>
              {selectedJob && (
                <>
                  <p className={styles.pageNote}>Live log · job {selectedJob} {job?.status ? `· ${String(job.status)}` : ''}</p>
                  <pre className={styles.jobLog}>{jobLogs || 'Waiting for output…'}</pre>
                  <div className={styles.btnRow}>
                    <button className={styles.btn} disabled={busy || !!panelError} onClick={() => serviceAction('/api/job/' + encodeURIComponent(selectedJob) + '/stop', 'POST', {}, 'Stop job')}>Stop job</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
